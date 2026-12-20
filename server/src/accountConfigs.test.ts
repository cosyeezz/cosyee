// 按账号记忆模型配置与上次新会话账号：state.json 清洗、bootstrap 下发、POST /api/defaults 带 account、
// POST /api/sessions/:id/draft-account 成功后记下 lastDraftAccount。全部用临时目录，不碰真实的 ~/.cosyee。
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHandler, type HttpDeps } from './http.js';
import { StateStore, Workspaces } from './workspaces.js';

let tmp: string;
const stores: StateStore[] = [];

async function openStore(file: string) {
  const store = new StateStore(file, { file: `${file}.sqlite` });
  stores.push(store);
  await store.load();
  return store;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-acc-configs-'));
  for (const key of ['HOME', 'USERPROFILE', 'COSYEE_HOME', 'CLAUDE_CONFIG_DIR', 'COSYEE_ACCOUNTS_DIR', 'COSYEE_SUBAGENT_ACCOUNTS_DIR']) {
    vi.stubEnv(key, path.join(tmp, key));
  }
});

afterEach(async () => {
  for (const store of stores.splice(0)) {
    try { await store.idle(); } finally { store.closeAccounts(); }
  }
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

describe('存储：accountConfigs / lastDraftAccount 清洗', () => {
  it('只留合法账号 id、合法模型与强度；lastDraftAccount 不合法时丢弃', async () => {
    const file = path.join(tmp, 'state.json');
    fs.writeFileSync(file, JSON.stringify({
      accountConfigs: {
        default: { model: 'opus', effort: 'high', ultracode: true },
        abcd1234: { model: 'deepseek-v3.2', effort: 'low' },
        'BAD!': { model: 'opus', effort: 'high' },
        efgh5678: { model: 'opus', effort: 'nope' },
        ijkl9012: { model: 'bad model', effort: 'high' },
      },
      lastDraftAccount: 'abcd1234',
    }));
    const store = await openStore(file);
    expect(store.state.accountConfigs).toEqual({
      default: { model: 'opus', effort: 'high' },
      abcd1234: { model: 'deepseek-v3.2', effort: 'low' },
    });
    expect(store.state.lastDraftAccount).toBe('abcd1234');

    const badFile = path.join(tmp, 'bad.json');
    fs.writeFileSync(badFile, JSON.stringify({ accountConfigs: [1], lastDraftAccount: '../x' }));
    const bad = await openStore(badFile);
    expect(bad.state.accountConfigs).toEqual({});
    expect(bad.state.lastDraftAccount).toBeUndefined();
    expect(bad.state.lastDraftAccounts).toBeUndefined();
    expect(bad.state.lastDraftEngine).toBeUndefined();
  });

  it('清洗 lastDraftEngine 与 lastDraftAccounts，并兼容同步 lastDraftAccount', async () => {
    const file = path.join(tmp, 'state.json');
    fs.writeFileSync(file, JSON.stringify({
      lastDraftEngine: 'agy',
      lastDraftAccounts: {
        claude: 'abcd1234',
        agy: 'agy00001',
        pi: 'default',
        codex: '../bad',
        unknown: 'efgh5678',
      },
    }));
    const store = await openStore(file);
    expect(store.state.lastDraftEngine).toBe('agy');
    expect(store.state.lastDraftAccount).toBe('abcd1234');
    expect(store.state.lastDraftAccounts).toEqual({
      claude: 'abcd1234',
      agy: 'agy00001',
      pi: 'default',
    });

    // 旧文件只有 lastDraftAccount：加载时自动补齐 lastDraftAccounts.claude
    const legacyFile = path.join(tmp, 'legacy.json');
    fs.writeFileSync(legacyFile, JSON.stringify({ lastDraftAccount: 'efgh5678', lastDraftEngine: 'invalid' }));
    const legacy = await openStore(legacyFile);
    expect(legacy.state.lastDraftEngine).toBeUndefined();
    expect(legacy.state.lastDraftAccount).toBe('efgh5678');
    expect(legacy.state.lastDraftAccounts).toEqual({ claude: 'efgh5678' });
  });
});

describe('HTTP：按账号记忆', () => {
  async function serve(store: StateStore, setDraftAccount: (id: string, cwd: string, account: string | null) => Promise<unknown>) {
    const token = 'test-token-acc-configs';
    let port = 0;
    const handler = createHandler({
      port: () => port,
      version: '0.0.0',
      webDist: null,
      workspaces: new Workspaces(store),
      store,
      sessions: {} as HttpDeps['sessions'],
      manager: { runningCount: () => 0, setDraftAccount } as unknown as HttpDeps['manager'],
      account: { get: async () => null },
      usage: { get: async () => null },
      previews: {} as HttpDeps['previews'],
      pins: {} as HttpDeps['pins'],
      trash: {} as HttpDeps['trash'],
      pricing: { table: () => ({ source: 'builtin', updatedAt: '', fetchedAt: 0, models: [] }) },
      authToken: token,
    } as HttpDeps);
    const srv = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    port = (srv.address() as AddressInfo).port;
    const req = async (method: string, urlPath: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
        method,
        headers: { 'x-cosyee-token': token, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: r.status, json: (await r.json()) as Record<string, unknown> };
    };
    return { req, close: () => new Promise<void>((r) => srv.close(() => r())) };
  }

  it('defaults 带 account 时写入该账号记忆并经 bootstrap 下发；不合法 account 400；draft-account 成功才记 lastDraftAccount', async () => {
    const file = path.join(tmp, 'state.json');
    const store = await openStore(file);
    let fail = false;
    const calls: (string | null)[] = [];
    const { req, close } = await serve(store, async (_id, _cwd, account) => {
      calls.push(account);
      if (fail) throw Object.assign(new Error('账号不可用'), { status: 409 });
      return null;
    });
    try {
      let b = await req('GET', '/api/bootstrap');
      expect(b.json.accountConfigs).toEqual({});
      expect(b.json.lastDraftAccount).toBeNull();

      expect((await req('POST', '/api/defaults', { model: 'opus', effort: 'high' })).status).toBe(200);
      expect(store.state.accountConfigs).toEqual({});
      expect((await req('POST', '/api/defaults', { model: 'deepseek-v3.2', effort: 'low', account: 'abcd1234' })).status).toBe(200);
      expect((await req('POST', '/api/defaults', { model: 'sonnet', effort: 'medium', account: 'default' })).status).toBe(200);
      expect((await req('POST', '/api/defaults', { model: 'sonnet', effort: 'medium', account: 'BAD!' })).status).toBe(400);
      expect(store.state.defaults).toEqual({ model: 'sonnet', effort: 'medium' });

      expect((await req('POST', '/api/sessions/draft-1/draft-account', { cwd: tmp, account: 'abcd1234' })).status).toBe(200);
      expect(store.state.lastDraftAccount).toBe('abcd1234');
      fail = true;
      expect((await req('POST', '/api/sessions/draft-1/draft-account', { cwd: tmp, account: 'efgh5678' })).status).not.toBe(200);
      expect(store.state.lastDraftAccount).toBe('abcd1234');
      fail = false;

      b = await req('GET', '/api/bootstrap');
      expect(b.json.accountConfigs).toEqual({
        abcd1234: { model: 'deepseek-v3.2', effort: 'low' },
        default: { model: 'sonnet', effort: 'medium' },
      });
      expect(b.json.lastDraftAccount).toBe('abcd1234');

      // 清掉选择：下次新会话回落全局当前账号
      expect((await req('POST', '/api/sessions/draft-1/draft-account', { cwd: tmp, account: null })).status).toBe(200);
      expect(store.state.lastDraftAccount).toBeUndefined();
      expect(calls).toEqual(['abcd1234', 'efgh5678', null]);

      await store.idle();
      store.closeAccounts();
      const reloaded = await openStore(file);
      expect(reloaded.state.accountConfigs.abcd1234).toEqual({ model: 'deepseek-v3.2', effort: 'low' });
      expect(reloaded.state.lastDraftAccount).toBeUndefined();
    } finally {
      await close();
    }
  });

  it('POST /api/draft-prefs 记住主代理类型与各类型账号，分别记忆并经 bootstrap 下发', async () => {
    const file = path.join(tmp, 'state.json');
    const store = await openStore(file);
    const { req, close } = await serve(store, async () => null);
    try {
      let b = await req('GET', '/api/bootstrap');
      expect(b.json.lastDraftEngine).toBe('claude');
      expect(b.json.lastDraftAccounts).toEqual({});

      expect((await req('POST', '/api/draft-prefs', {})).status).toBe(400);
      expect((await req('POST', '/api/draft-prefs', { lastDraftEngine: 'nope' })).status).toBe(400);
      expect((await req('POST', '/api/draft-prefs', { account: { engine: 'agy', id: 'BAD!' } })).status).toBe(400);
      expect((await req('POST', '/api/draft-prefs', { account: { engine: 'nope', id: 'agy00001' } })).status).toBe(400);

      expect((await req('POST', '/api/draft-prefs', { lastDraftEngine: 'agy' })).status).toBe(200);
      expect((await req('POST', '/api/draft-prefs', { account: { engine: 'agy', id: 'agy00001' } })).status).toBe(200);
      expect((await req('POST', '/api/draft-prefs', { account: { engine: 'codex', id: 'cdx00001' } })).status).toBe(200);
      expect((await req('POST', '/api/sessions/draft-1/draft-account', { cwd: tmp, account: 'abcd1234' })).status).toBe(200);

      b = await req('GET', '/api/bootstrap');
      expect(b.json.lastDraftEngine).toBe('agy');
      expect(b.json.lastDraftAccount).toBe('abcd1234');
      expect(b.json.lastDraftAccounts).toEqual({
        claude: 'abcd1234',
        agy: 'agy00001',
        codex: 'cdx00001',
      });

      // 清掉 agy 账号不影响 claude / codex
      expect((await req('POST', '/api/draft-prefs', { account: { engine: 'agy', id: null } })).status).toBe(200);
      await store.idle();
      store.closeAccounts();
      const reloaded = await openStore(file);
      expect(reloaded.state.lastDraftEngine).toBe('agy');
      expect(reloaded.state.lastDraftAccount).toBe('abcd1234');
      expect(reloaded.state.lastDraftAccounts).toEqual({
        claude: 'abcd1234',
        codex: 'cdx00001',
      });
    } finally {
      await close();
    }
  });
});
