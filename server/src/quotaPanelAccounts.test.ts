// 额度面板账号显示：存储清洗与读写、各 family 列表条目的 showInQuota、POST /api/quota-panel-account。
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Accounts, DEFAULT_ID } from './accounts/index.js';
import { createHandler, type HttpDeps } from './http.js';
import { setActiveConfigDir } from './paths.js';
import { sanitizeQuotaPanelAccounts, StateStore, Workspaces } from './workspaces.js';

let tmp: string;
let base: string;
let root: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-quota-panel-'));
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
  fs.rmSync(tmp, { recursive: true, force: true });
});

const writeJson = (f: string, j: unknown) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(j));
};

function loginFiles(dir: string, uuid: string, name: string) {
  writeJson(path.join(dir, '.credentials.json'), { claudeAiOauth: { accessToken: 'a', refreshToken: 'r', subscriptionType: 'pro' } });
  writeJson(path.join(dir, '.claude.json'), { oauthAccount: { accountUuid: uuid, displayName: name, emailAddress: `${name}@x.test` } });
}

function addAccount(store: StateStore, id: string, n: number) {
  const dir = path.join(root, id);
  loginFiles(dir, `u-${id}`, `W${n}`);
  store.state.accounts.list.push({ id, label: '', dir, createdAt: n });
}

function makeAccounts() {
  loginFiles(base, 'u-default', 'Main');
  const store = new StateStore(path.join(tmp, 'state.json'));
  addAccount(store, 'work0001', 1);
  addAccount(store, 'work0002', 2);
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

describe('存储：quotaPanelAccounts', () => {
  it('sanitize 非数组为 undefined，丢弃非法元素并去重', () => {
    expect(sanitizeQuotaPanelAccounts(undefined)).toBeUndefined();
    expect(sanitizeQuotaPanelAccounts('claude:a')).toBeUndefined();
    expect(sanitizeQuotaPanelAccounts({})).toBeUndefined();
    expect(sanitizeQuotaPanelAccounts(['claude:default', 'claude:default', 'bogus:x', 'codex', 'codex:', 3, null, 'pi:pppp1111'])).toEqual([
      'claude:default',
      'pi:pppp1111',
    ]);
    const file = path.join(tmp, 'state.json');
    writeJson(file, { quotaPanelAccounts: ['claude:default', 'nope:1', 5] });
    expect(new StateStore(file).state.quotaPanelAccounts).toEqual(['claude:default']);
    writeJson(file, { quotaPanelAccounts: 'x' });
    expect(new StateStore(file).state.quotaPanelAccounts).toBeUndefined();
  });

  it('未设置全部显示；首次设置按 allKeys 初始化；落盘后可重载', async () => {
    const file = path.join(tmp, 'state.json');
    const store = new StateStore(file);
    expect(store.isShownInQuota('codex', 'abcd1234')).toBe(true);
    expect(store.setShownInQuota('codex', 'abcd1234', false, ['codex:abcd1234', 'pi:pppp1111'])).toBe(true);
    expect(store.state.quotaPanelAccounts).toEqual(['pi:pppp1111']);
    expect(store.isShownInQuota('pi', 'pppp1111')).toBe(true);
    expect(store.isShownInQuota('codex', 'abcd1234')).toBe(false);
    expect(store.isShownInQuota('pi', 'new00001')).toBe(false);
    expect(store.setShownInQuota('codex', 'abcd1234', false, [])).toBe(false);
    expect(store.setShownInQuota('codex', 'abcd1234', true, [])).toBe(true);
    await store.idle();
    expect(new StateStore(file).state.quotaPanelAccounts).toEqual(['pi:pppp1111', 'codex:abcd1234']);
  });
});

describe('HTTP /api/quota-panel-account', () => {
  async function serve(deps: Partial<HttpDeps> & { store: StateStore }) {
    const token = 'test-token-quota';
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

  it('默认全显示；首次关闭一个其余仍显示；新增账号默认不显示；可重新打开；非法 body 400', async () => {
    const { store, accounts } = makeAccounts();
    const agyList = [{ id: 'agy00001', label: 'A1', plan: null, loggedIn: true, active: true, isDefault: false, running: 0 }];
    const { req, close } = await serve({
      store,
      accounts,
      agyAccounts: { list: () => ({ installed: true, list: agyList, login: null }) } as unknown as HttpDeps['agyAccounts'],
    });
    const post = (body: unknown) => req('POST', '/api/quota-panel-account', body);
    const shownOf = async () => {
      const rows = (await req('GET', '/api/accounts')).json.list as { id: string; showInQuota?: boolean }[];
      return Object.fromEntries(rows.map((a) => [a.id, a.showInQuota]));
    };
    try {
      expect(store.state.quotaPanelAccounts).toBeUndefined();
      expect(await shownOf()).toEqual({ [DEFAULT_ID]: true, work0001: true, work0002: true });
      expect(agyList.every((a) => store.isShownInQuota('agy', a.id))).toBe(true);

      expect((await post({ family: 'nope', id: 'work0001', shown: false })).status).toBe(400);
      expect((await post({ family: 'claude', id: 'BAD!', shown: false })).status).toBe(400);
      expect((await post({ family: 'claude', id: 'work0001', shown: 'no' })).status).toBe(400);
      expect((await post({ family: 'claude', id: 'gone0001', shown: false })).status).toBe(404);
      expect(store.state.quotaPanelAccounts).toBeUndefined();

      const ok = await post({ family: 'claude', id: 'work0001', shown: false });
      expect(ok.status).toBe(200);
      expect(ok.json).toEqual({ ok: true });
      expect(await shownOf()).toEqual({ [DEFAULT_ID]: true, work0001: false, work0002: true });
      expect(store.isShownInQuota('agy', 'agy00001')).toBe(true);
      expect(store.state.quotaPanelAccounts).toContain('agy:agy00001');

      addAccount(store, 'work0003', 3);
      accounts.init();
      expect((await shownOf()).work0003).toBe(false);

      expect((await post({ family: 'claude', id: 'work0001', shown: true })).status).toBe(200);
      expect((await shownOf()).work0001).toBe(true);
    } finally {
      await close();
    }
  });
});
