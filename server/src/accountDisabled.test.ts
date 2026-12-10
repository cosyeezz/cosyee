// 账号停用：存储清洗与读写、effectiveDefaultAccount 跳过停用、Claude 账号 list / validateTarget / switchTo / resolve 闸门、
// POST /api/account-disabled 与 /api/delegate-default-account 拒绝停用账号、委派候选池（/api/subagents）不含停用账号。
// 全部用临时目录与假 claude 路径，不碰真实的 ~/.claude。
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DelegateAccountGroup } from '@cosyee/shared';
import { Accounts, DEFAULT_ID } from './accounts/index.js';
import { createHandler, type HttpDeps } from './http.js';
import { setActiveConfigDir } from './paths.js';
import { startServer } from './server.js';
import { effectiveDefaultAccount, sanitizeDisabledAccounts, StateStore, Workspaces } from './workspaces.js';

let tmp: string;
let base: string;
let root: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-acc-disabled-'));
  base = path.join(tmp, 'claude');
  root = path.join(tmp, 'accounts');
  fs.mkdirSync(base, { recursive: true });
  for (const k of ['CLAUDE_CONFIG_DIR', 'COSYEE_ACCOUNTS_DIR', 'COSYEE_SUBAGENT_ACCOUNTS_DIR', 'COSYEE_HOME']) saved[k] = process.env[k];
  process.env.CLAUDE_CONFIG_DIR = base;
  process.env.COSYEE_ACCOUNTS_DIR = root;
  process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR = path.join(tmp, 'subagents');
  process.env.COSYEE_HOME = path.join(tmp, 'home');
  setActiveConfigDir(null);
});

afterEach(() => {
  setActiveConfigDir(null);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  // 账号落盘是异步的，删目录遇 ENOTEMPTY 重试
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const writeJson = (f: string, j: unknown) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(j));
};

function loginFiles(dir: string, uuid: string, name: string) {
  writeJson(path.join(dir, '.credentials.json'), { claudeAiOauth: { accessToken: 'a', refreshToken: 'r', subscriptionType: 'pro' } });
  writeJson(path.join(dir, '.claude.json'), { oauthAccount: { accountUuid: uuid, displayName: name, emailAddress: `${name}@x.test` } });
}

/** 默认账号 + 两个已登录的 Claude 订阅账号（w1 / w2） */
function makeAccounts() {
  loginFiles(base, 'u-default', 'Main');
  const store = new StateStore(path.join(tmp, 'state.json'));
  for (const [id, n] of [['work0001', 1], ['work0002', 2]] as const) {
    const dir = path.join(root, id);
    loginFiles(dir, `u-${id}`, `W${n}`);
    store.state.accounts.list.push({ id, label: '', dir, createdAt: n });
  }
  const accounts = new Accounts({
    store,
    running: () => 0,
    processes: () => 0,
    stop: async () => {},
    onChanged: () => {},
    spawnLogin: () => {
      throw new Error('不应登录');
    },
  });
  accounts.init();
  return { store, accounts };
}

describe('存储：disabledAccounts 清洗与读写', () => {
  it('sanitize 只留合法族与合法 id 并去重；setAccountDisabled 落盘，clearAccountDisabled 不落盘', async () => {
    const file = path.join(tmp, 'state.json');
    writeJson(file, {
      disabledAccounts: {
        claude: ['default', 'abcd1234', 'abcd1234', 'BAD!', 3],
        agy: 'abcd1234',
        bogus: ['abcd1234'],
        codex: [],
        pi: ['pppp1111'],
      },
    });
    const store = new StateStore(file);
    expect(store.state.disabledAccounts).toEqual({ claude: ['default', 'abcd1234'], pi: ['pppp1111'] });
    expect(sanitizeDisabledAccounts(null)).toEqual({});
    expect(new StateStore(path.join(tmp, 'none.json')).state.disabledAccounts).toEqual({});

    expect(store.isAccountDisabled('claude', 'abcd1234')).toBe(true);
    expect(store.isAccountDisabled('agy', 'abcd1234')).toBe(false);
    expect(store.setAccountDisabled('agy', 'gggg1111', true)).toBe(true);
    expect(store.setAccountDisabled('agy', 'gggg1111', true)).toBe(false);
    expect(store.setAccountDisabled('pi', 'pppp1111', false)).toBe(true);
    expect(store.state.disabledAccounts.pi).toBeUndefined();
    await store.idle();
    const reloaded = new StateStore(file);
    expect(reloaded.state.disabledAccounts).toEqual({ claude: ['default', 'abcd1234'], agy: ['gggg1111'] });

    expect(reloaded.clearAccountDisabled('agy', 'gggg1111')).toBe(true);
    expect(reloaded.clearAccountDisabled('agy', 'gggg1111')).toBe(false);
    expect(reloaded.state.disabledAccounts.agy).toBeUndefined();
  });

  it('effectiveDefaultAccount：配置的默认停用了不认，回退跳过停用账号，全停用返回 null', () => {
    const items = [
      { id: 'a', loggedIn: true, disabled: true },
      { id: 'b', loggedIn: false },
      { id: 'c', loggedIn: true },
    ];
    expect(effectiveDefaultAccount('a', items)).toBe('c');
    expect(effectiveDefaultAccount(undefined, items)).toBe('c');
    expect(effectiveDefaultAccount('b', items)).toBe('b');
    expect(effectiveDefaultAccount('a', [{ id: 'a', disabled: true }])).toBeNull();
  });
});

describe('Claude 账号：停用闸门', () => {
  it('list 带 disabled 且不当委派默认；validateTarget / setDefaultAccount / setSubagentClaude 拒绝；会话绑定停用账号回落 active；移除清停用记录', async () => {
    const { store, accounts } = makeAccounts();
    store.state.delegateDefaultAccounts.claude = 'work0001';
    store.setAccountDisabled('claude', 'work0001', true);

    const l = accounts.list().list;
    expect(l.map((a) => a.id)).toEqual([DEFAULT_ID, 'work0001', 'work0002']);
    expect(l.find((a) => a.id === 'work0001')).toMatchObject({ disabled: true, loggedIn: true });
    expect(l.find((a) => a.id === 'work0001')!.delegateDefault).toBeUndefined();
    expect(l.find((a) => a.id === DEFAULT_ID)!.delegateDefault).toBe(true);
    expect((await accounts.listAsync()).list.find((a) => a.id === 'work0001')!.disabled).toBe(true);

    expect(accounts.validateTarget('work0001')).toEqual({ ok: false, code: 400, error: '该账号已停用' });
    expect(accounts.validateTarget('work0002').ok).toBe(true);
    expect(() => accounts.setDefaultAccount('work0001')).toThrow('该账号已停用');
    expect(accounts.activeId()).toBe(DEFAULT_ID);
    expect(() => accounts.setSubagentClaude('work0001')).toThrow('账号已停用');

    // 绑定到停用账号：resolve 忽略绑定，回落 active
    accounts.bind('s-bound', 'work0001');
    accounts.bind('s-ok', 'work0002');
    expect(accounts.resolve('s-bound').id).toBe(DEFAULT_ID);
    expect(accounts.resolve('s-ok').id).toBe('work0002');

    await accounts.remove('work0001');
    expect(store.isAccountDisabled('claude', 'work0001')).toBe(false);
  });
});

describe('HTTP /api/account-disabled', () => {
  async function serve(deps: Partial<HttpDeps> & { store: StateStore }) {
    const token = 'test-token-disabled';
    let port = 0;
    const handler = createHandler({
      port: () => port,
      version: '0.0.0',
      webDist: null,
      workspaces: new Workspaces(deps.store),
      sessions: {} as HttpDeps['sessions'],
      manager: { runningCount: () => 0, notifySubagents: () => {} } as unknown as HttpDeps['manager'],
      account: { get: async () => null },
      usage: { get: async () => null },
      previews: {} as HttpDeps['previews'],
      pins: {} as HttpDeps['pins'],
      trash: {} as HttpDeps['trash'],
      pricing: { table: () => ({ source: 'builtin', updatedAt: '', fetchedAt: 0, models: [] }) },
      authToken: token,
      ...deps,
    });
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

  it('校验参数、404、当前账号 409；停用清掉委派默认并广播；委派默认 / setDefaultAccount 拒绝停用账号；可再启用', async () => {
    const { store, accounts } = makeAccounts();
    store.state.delegateDefaultAccounts.claude = 'work0001';
    const agyList = [{ id: 'agy00001', label: 'A1', plan: null, loggedIn: true, active: true, isDefault: false, running: 0 }];
    const broadcasts: DelegateAccountGroup[] = [];
    const { req, close } = await serve({
      store,
      accounts,
      agyAccounts: { list: () => ({ installed: true, list: agyList, login: null }) } as unknown as HttpDeps['agyAccounts'],
      onDelegateDefaultChanged: (g) => broadcasts.push(g),
    });
    const post = (body: unknown) => req('POST', '/api/account-disabled', body);
    try {
      expect((await post({ family: 'nope', id: 'work0001', disabled: true })).status).toBe(400);
      expect((await post({ family: 'claude', id: 'BAD!', disabled: true })).status).toBe(400);
      expect((await post({ family: 'claude', id: 'work0001', disabled: 'yes' })).status).toBe(400);
      expect((await post({ family: 'claude', id: 'gone0001', disabled: true })).status).toBe(404);
      expect((await post({ family: 'codex', id: 'work0001', disabled: true })).status).toBe(404);

      const cur = await post({ family: 'claude', id: DEFAULT_ID, disabled: true });
      expect(cur.status).toBe(409);
      expect(cur.json.error).toBe('这是当前账号，先切换到其他账号再停用');
      expect((await post({ family: 'agy', id: 'agy00001', disabled: true })).status).toBe(409);
      expect(store.state.disabledAccounts).toEqual({});

      const ok = await post({ family: 'claude', id: 'work0001', disabled: true });
      expect(ok.status).toBe(200);
      expect(ok.json).toEqual({ ok: true });
      expect(store.isAccountDisabled('claude', 'work0001')).toBe(true);
      expect(store.state.delegateDefaultAccounts.claude).toBeUndefined();
      expect(broadcasts).toEqual(['claude']);

      const l = await req('GET', '/api/accounts');
      const rows = l.json.list as { id: string; disabled?: boolean; delegateDefault?: boolean }[];
      expect(rows.find((a) => a.id === 'work0001')).toMatchObject({ disabled: true });
      expect(rows.find((a) => a.id === 'work0001')!.delegateDefault).toBeUndefined();

      const def = await req('POST', '/api/delegate-default-account', { group: 'claude', accountId: 'work0001' });
      expect(def.status).toBe(400);
      expect(def.json.error).toBe('账号已停用');
      expect(store.state.delegateDefaultAccounts.claude).toBeUndefined();

      expect(() => accounts.setDefaultAccount('work0001')).toThrow('该账号已停用');
      expect(accounts.activeId()).toBe(DEFAULT_ID);

      const on = await post({ family: 'claude', id: 'work0001', disabled: false });
      expect(on.status).toBe(200);
      expect(store.isAccountDisabled('claude', 'work0001')).toBe(false);
      expect((await req('POST', '/api/delegate-default-account', { group: 'claude', accountId: 'work0001' })).status).toBe(200);
    } finally {
      await close();
    }
  });

  it('GET /api/account-usage：非 Claude 族按列表的 active / delegateDefault 报当前账号与委派默认（含生效回落）', async () => {
    const { store } = makeAccounts();
    const codexList = [
      { id: 'cdx00001', label: '', loggedIn: true, active: true, isDefault: false, running: 0, delegateDefault: true },
      { id: 'cdx00002', label: '', loggedIn: false, active: false, isDefault: false, running: 0 },
      { id: 'cdx00003', label: '', loggedIn: true, active: false, isDefault: false, running: 0 },
    ];
    const { req, close } = await serve({
      store,
      codexAccounts: { list: () => ({ installed: true, list: codexList, login: null }), runningCount: () => 2 } as unknown as HttpDeps['codexAccounts'],
    });
    try {
      // 委派默认没有显式存（生效回落到它），也要报出来；移除后的当前账号跳过未登录的
      const me = await req('GET', '/api/account-usage?family=codex&id=cdx00001');
      expect(me.json).toEqual({ running: 2, boundSessions: 0, isDefault: true, nextDefault: 'cdx00003', delegateDefault: ['codex'] });
      const other = await req('GET', '/api/account-usage?family=codex&id=cdx00003');
      expect(other.json).toEqual({ running: 2, boundSessions: 0, isDefault: false, delegateDefault: [] });
    } finally {
      await close();
    }
  });
});

describe('委派候选池不含停用账号', () => {
  it('GET /api/subagents 的 accounts 里没有停用的 Claude 账号', async () => {
    loginFiles(base, 'u-default', 'Main');
    const accountsList = (['work0001', 'work0002'] as const).map((id, i) => {
      const dir = path.join(root, id);
      loginFiles(dir, `u-${id}`, `W${i + 1}`);
      return { id, label: '', dir, createdAt: i + 1 };
    });
    const stateFile = path.join(tmp, 'state.json');
    writeJson(stateFile, {
      accounts: { list: accountsList, active: null, sessions: {} },
      disabledAccounts: { claude: ['work0001'] },
    });
    const srv = await startServer({ port: 0, webDist: null, stateFile, claudePath: path.join(tmp, 'no-such-claude') });
    try {
      const r = await fetch(`http://127.0.0.1:${srv.port}/api/subagents`);
      expect(r.status).toBe(200);
      const st = (await r.json()) as { accounts: { id: string; group?: string }[] };
      const claudeIds = st.accounts.filter((a) => a.group === 'claude').map((a) => a.id);
      expect(claudeIds).toContain('work0002');
      expect(claudeIds).not.toContain('work0001');
    } finally {
      await srv.stop();
    }
  }, 30_000);
});
