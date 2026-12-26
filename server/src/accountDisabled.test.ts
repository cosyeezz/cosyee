// 账号停用：存储清洗与读写、effectiveDefaultAccount 跳过停用、Claude 账号 list / validateTarget / switchTo / resolve 闸门、
// POST /api/account-disabled 与 /api/delegate-default-account 拒绝停用账号、委派候选池（/api/subagents）不含停用账号。
// 全部用临时目录与假 claude 路径，不碰真实的 ~/.claude。
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DelegateAccountGroup } from '@cosyee/shared';
import { CodexAccounts } from './accounts/codex.js';
import { AccountService } from './accounts/account-service.js';
import { Scheduler } from './scheduler/engine.js';
import { Accounts, DEFAULT_ID } from './accounts/index.js';
import { createHandler, type HttpDeps } from './http.js';
import { setActiveConfigDir } from './paths.js';
import { Mailbox } from './collab/mailbox.js';
import { CollabPeers } from './collab/peers.js';
import { ComponentUpdater } from './components/updater.js';
import { CodexCli } from './delegate/codexCli.js';
import { KiroCli } from './delegate/kirocliCli.js';
import * as proxyRuntime from './proxy/runtime.js';
import { ProxyService } from './proxy/service.js';
import { SessionStore } from './session/store.js';
import { startServer } from './server.js';
import { TransferService } from './tailnet/transfer.js';
import { NetworkService } from './tailnet/watch.js';
import { VaultService } from './vault/index.js';
import { effectiveDefaultAccount, sanitize, sanitizeDisabledAccounts, StateStore, Workspaces } from './workspaces.js';

let tmp: string;
let base: string;
let root: string;
const stores: StateStore[] = [];
let instance: Accounts | undefined;
let codex: CodexAccounts | undefined;
let snapshots: AccountService | undefined;
let scheduler: Scheduler | undefined;

function makeSnapshots(store: StateStore) {
  scheduler = new Scheduler(); // 不启动调度器或采集任务，只订阅本地 SQL 提交。
  const source = { supportsSnapshotRefresh: () => false, refreshSnapshot: async () => false, isLoggingIn: () => false };
  const state = { installed: true, duplicates: 0, login: null };
  snapshots = new AccountService({
    db: store.accountDb, scheduler,
    sources: {
      claude: { isLoggingIn: () => false, observeStatus: async () => false },
      agy: source, codex: source, pi: source, dsh: source, codebuddy: source,
    },
    families: () => ({ claude: state, agy: state, codex: state, pi: state, dsh: state,
      codebuddy: { ...state, localImport: { available: false, added: false, nickname: null } } }),
    running: () => 0, occupied: () => false, broadcast: () => {},
    usage: async () => null, balance: async () => null, record: () => {}, cleanupKiro: async () => 'retry',
  });
  return snapshots;
}

async function openStore() {
  const store = new StateStore(path.join(tmp, 'state.json'));
  stores.push(store);
  await store.load();
  return store;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-acc-disabled-'));
  base = path.join(tmp, 'claude');
  root = path.join(tmp, 'accounts');
  fs.mkdirSync(base, { recursive: true });
  for (const key of [
    'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'COSYEE_HOME', 'CLAUDE_SECURESTORAGE_CONFIG_DIR',
    'CODEX_HOME', 'DSH_HOME', 'AGY_HOME', 'GEMINI_CLI_HOME', 'ANTIGRAVITY_HOME', 'CODEBUDDY_HOME', 'CODEBUDDY_CONFIG_DIR',
    'KIRO_HOME', 'KIRO_CLI_HOME', 'AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE', 'PI_HOME', 'PI_CODING_AGENT_DIR',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
    'COSYEE_SUBAGENT_ACCOUNTS_DIR', 'COSYEE_AGY_ACCOUNTS_DIR', 'COSYEE_CODEX_ACCOUNTS_DIR',
    'COSYEE_CODEBUDDY_ACCOUNTS_DIR', 'COSYEE_DSH_ACCOUNTS_DIR', 'COSYEE_PI_ACCOUNTS_DIR', 'COSYEE_KIROCLI_DIR',
  ]) vi.stubEnv(key, path.join(tmp, key));
  vi.stubEnv('CLAUDE_CONFIG_DIR', base);
  vi.stubEnv('COSYEE_ACCOUNTS_DIR', root);
  setActiveConfigDir(null);
});

afterEach(async () => {
  snapshots?.stop();
  snapshots = undefined;
  await scheduler?.shutdown();
  scheduler = undefined;
  codex?.dispose();
  codex = undefined;
  instance?.dispose();
  instance = undefined;
  for (const store of stores.splice(0)) {
    try { await store.idle(); } finally { store.closeAccounts(); }
  }
  setActiveConfigDir(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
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
async function seedAccounts() {
  const store = await openStore();
  // 生产启动时先给已有账号填运行位置再建账号管理器；没有位置的账号不会成为当前账号。
  store.accountDb.setPlace({ family: 'claude', id: DEFAULT_ID }, 'host');
  loginFiles(base, 'u-default', 'Main');
  for (const [id, n] of [['work0001', 1], ['work0002', 2]] as const) {
    const dir = path.join(root, id);
    loginFiles(dir, `u-${id}`, `W${n}`);
    store.accountDb.write([{ op: 'add', family: 'claude', account: { id, label: '', dir, createdAt: n } }]);
  }
  for (const id of [DEFAULT_ID, 'work0001', 'work0002']) {
    const key = { family: 'claude' as const, id };
    store.accountDb.write([{ op: 'observe', key, generation: store.accountDb.get(key)!.generation,
      value: { at: Date.now(), login: { status: 'loggedIn' } } }]);
  }
  return store;
}

async function makeAccounts() {
  const store = await seedAccounts();
  const sessionStore = new SessionStore({ state: store, enginesFile: path.join(tmp, 'session-engines.json') });
  const accounts = new Accounts({
    store,
    running: () => 0,
    processes: () => 0,
    stop: async () => {},
    onChanged: () => {},
    spawnLogin: () => {
      throw new Error('不应登录');
    },
    boundAccount: (id) => sessionStore.boundClaudeAccount(id),
    boundClaudeAccountIds: () => sessionStore.boundClaudeAccountIds(),
  });
  sessionStore.setClaudeAccountChecker((id) => accounts.isAccountAvailable(id));
  instance = accounts;
  accounts.init();
  return { store, accounts, sessionStore };
}

describe('存储：disabledAccounts 清洗与读写', () => {
  it('sanitize 只留合法族与合法 id 并去重；setAccountDisabled 落盘，clearAccountDisabled 幂等', async () => {
    const legacy = sanitize({
      disabledAccounts: {
        claude: ['default', 'abcd1234', 'abcd1234', 'BAD!', 3],
        agy: 'abcd1234',
        bogus: ['abcd1234'],
        codex: [],
        pi: ['pppp1111'],
      },
    });
    expect(legacy.disabledAccounts).toEqual({ claude: ['default', 'abcd1234'], pi: ['pppp1111'] });
    expect(sanitizeDisabledAccounts(null)).toEqual({});
    const store = await openStore();
    expect(store.accountDb.legacyFields().disabledAccounts).toEqual({});
    store.accountDb.write([
      { op: 'add', family: 'claude', account: { id: 'abcd1234', label: '', dir: path.join(root, 'abcd1234'), createdAt: 1 } },
      { op: 'add', family: 'agy', account: { id: 'gggg1111', label: '', dir: path.join(tmp, 'gggg1111'), createdAt: 2 } },
      { op: 'add', family: 'pi', account: { id: 'pppp1111', label: '', dir: path.join(tmp, 'pppp1111'), createdAt: 3, provider: 'test', authType: 'oauth' } },
      { op: 'patch', key: { family: 'claude', id: DEFAULT_ID }, patch: { disabled: true } },
      { op: 'patch', key: { family: 'claude', id: 'abcd1234' }, patch: { disabled: true } },
      { op: 'patch', key: { family: 'pi', id: 'pppp1111' }, patch: { disabled: true } },
    ]);

    expect(store.isAccountDisabled('claude', 'abcd1234')).toBe(true);
    expect(store.isAccountDisabled('agy', 'abcd1234')).toBe(false);
    expect(store.setAccountDisabled('agy', 'gggg1111', true)).toBe(true);
    expect(store.setAccountDisabled('agy', 'gggg1111', true)).toBe(false);
    expect(store.setAccountDisabled('pi', 'pppp1111', false)).toBe(true);
    expect(store.accountDb.legacyFields().disabledAccounts.pi).toBeUndefined();
    await store.idle();
    store.closeAccounts();
    const reloaded = await openStore();
    expect(reloaded.accountDb.legacyFields().disabledAccounts).toEqual({ claude: ['default', 'abcd1234'].sort(), agy: ['gggg1111'] });

    expect(reloaded.clearAccountDisabled('agy', 'gggg1111')).toBe(true);
    expect(reloaded.clearAccountDisabled('agy', 'gggg1111')).toBe(false);
    expect(reloaded.accountDb.legacyFields().disabledAccounts.agy).toBeUndefined();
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
  it('list 带 disabled 且不当委派默认；validateTarget / setDefaultAccount / setSubagentClaude 拒绝；失效绑定拒绝执行，未绑定会话跟随 active；移除清停用记录', async () => {
    const { store, accounts, sessionStore } = await makeAccounts();
    sessionStore.bind('s-bound', { engine: 'claude', accountId: 'work0001' });
    expect(accounts.resolve('s-bound').id).toBe('work0001');
    store.accountDb.write([
      { op: 'delegate', group: 'claude', id: 'work0001' },
      { op: 'patch', key: { family: 'claude', id: 'work0001' }, patch: { disabled: true } },
    ]);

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

    // 只有未绑定会话可跟随 active；停用不能悄悄把已有绑定切到其他身份。
    expect(() => sessionStore.bind('s-bound', { engine: 'claude', accountId: 'work0001' })).toThrow('会话账号不可用，请重新选择账号');
    expect(() => accounts.resolve('s-bound')).toThrow('会话账号不可用，请重新选择账号');
    expect(accounts.sessionAccountState('s-bound')).toEqual({ id: 'work0001', missing: true });
    expect(accounts.resolve('s-free').id).toBe(DEFAULT_ID);
    sessionStore.bind('s-ok', { engine: 'claude', accountId: 'work0002' });
    expect(accounts.resolve('s-ok').id).toBe('work0002');

    await accounts.remove('work0001');
    expect(accounts.boundAccount('s-bound')).toBe('work0001');
    expect(() => accounts.resolve('s-bound')).toThrow('会话账号不可用，请重新选择账号');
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
      accountSnapshots: makeSnapshots(deps.store),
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
    const { store, accounts } = await makeAccounts();
    store.accountDb.write([
      { op: 'delegate', group: 'claude', id: 'work0001' },
      { op: 'add', family: 'agy', account: { id: 'agy00001', label: 'A1', dir: path.join(tmp, 'agy00001'), createdAt: 1 } },
      { op: 'active', family: 'agy', id: 'agy00001' },
    ]);
    const key = { family: 'agy' as const, id: 'agy00001' };
    store.accountDb.write([{ op: 'observe', key, generation: store.accountDb.get(key)!.generation,
      value: { at: Date.now(), login: { status: 'loggedIn' } } }]);
    const broadcasts: DelegateAccountGroup[] = [];
    const { req, close } = await serve({
      store,
      accounts,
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
      const agy = await post({ family: 'agy', id: 'agy00001', disabled: true });
      expect(agy.status).toBe(409);
      expect(agy.json.error).toBe(cur.json.error);
      expect(store.accountDb.legacyFields().disabledAccounts).toEqual({});
      expect(store.accountDb.snapshot().delegateDefaults.claude).toBe('work0001');

      const ok = await post({ family: 'claude', id: 'work0001', disabled: true });
      expect(ok.status).toBe(200);
      expect(ok.json).toEqual({ ok: true });
      expect(store.isAccountDisabled('claude', 'work0001')).toBe(true);
      expect(store.accountDb.snapshot().delegateDefaults.claude).toBeUndefined();
      expect(broadcasts).toEqual(['claude']);

      const l = await req('GET', '/api/accounts');
      const rows = l.json.list as { id: string; disabled?: boolean; delegateDefault?: boolean }[];
      expect(rows.find((a) => a.id === 'work0001')).toMatchObject({ disabled: true });
      expect(rows.find((a) => a.id === 'work0001')!.delegateDefault).toBeUndefined();

      const def = await req('POST', '/api/delegate-default-account', { group: 'claude', accountId: 'work0001' });
      expect(def.status).toBe(400);
      expect(def.json.error).toBe('账号已停用');
      expect(store.accountDb.snapshot().delegateDefaults.claude).toBeUndefined();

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

  it('GET /api/account-usage：Codex 从快照取当前账号和委派默认，下一候选跳过未登录账号', async () => {
    const { store } = await makeAccounts();
    const db = store.accountDb;
    for (const id of ['cdx00001', 'cdx00002', 'cdx00003']) {
      const key = { family: 'codex' as const, id };
      db.write([{ op: 'add', family: 'codex', account: { id, label: '', dir: path.join(tmp, 'codex', id), createdAt: 1 } }]);
      db.write([{ op: 'observe', key, generation: db.get(key)!.generation,
        value: { at: Date.now(), login: { status: id === 'cdx00002' ? 'loggedOut' : 'loggedIn' } } }]);
    }
    db.write([{ op: 'active', family: 'codex', id: 'cdx00001' }, { op: 'delegate', group: 'codex', id: 'cdx00001' }]);
    codex = new CodexAccounts({ store, running: () => 2, resolveCodex: () => null });
    const { req, close } = await serve({ store, codexAccounts: codex });
    try {
      // 显式默认和清除后的生效回落都指向第一个已登录账号。
      const me = await req('GET', '/api/account-usage?family=codex&id=cdx00001');
      expect(me.json).toEqual({ running: 2, boundSessions: 0, isDefault: true, nextDefault: 'cdx00003', delegateDefault: ['codex'] });
      const other = await req('GET', '/api/account-usage?family=codex&id=cdx00003');
      expect(other.json).toEqual({ running: 2, boundSessions: 0, isDefault: false, delegateDefault: [] });
      db.write([{ op: 'delegate', group: 'codex', id: null }]);
      expect((await req('GET', '/api/account-usage?family=codex&id=cdx00001')).json).toEqual(me.json);
    } finally {
      await close();
    }
  });
});

describe('委派候选池不含停用账号', () => {
  it('GET /api/subagents 的 accounts 里没有停用的 Claude 账号', async () => {
    const store = await seedAccounts();
    store.accountDb.write([{ op: 'patch', key: { family: 'claude', id: 'work0001' }, patch: { disabled: true } }]);
    await store.idle();
    store.closeAccounts();

    // 保留真实候选池与 HTTP 组装，不启动网关、自动任务、跨机同步或 CLI 版本探测。
    vi.stubEnv('PATH', tmp);
    vi.spyOn(Accounts.prototype, 'observeStatus').mockResolvedValue(false);
    vi.spyOn(CodexAccounts.prototype, 'observeLocalLogin').mockResolvedValue(undefined);
    vi.spyOn(ProxyService.prototype, 'start').mockResolvedValue(undefined);
    vi.spyOn(ProxyService.prototype, 'stop').mockResolvedValue(undefined);
    vi.spyOn(proxyRuntime, 'waitProxyReady').mockReturnValue(new Promise<void>(() => {}));
    vi.spyOn(VaultService.prototype, 'start').mockResolvedValue(undefined);
    vi.spyOn(NetworkService.prototype, 'start').mockImplementation(() => {});
    vi.spyOn(TransferService.prototype, 'start').mockImplementation(() => {});
    vi.spyOn(CollabPeers.prototype, 'start').mockImplementation(() => {});
    vi.spyOn(Mailbox.prototype, 'start').mockImplementation(() => {});
    vi.spyOn(CodexCli.prototype, 'prefetchVersion').mockImplementation(() => {});
    vi.spyOn(KiroCli.prototype, 'prefetchVersion').mockImplementation(() => {});
    vi.spyOn(ComponentUpdater.prototype, 'list').mockResolvedValue({ list: [] });
    const srv = await startServer({
      host: '127.0.0.1', port: 0, webDist: null, stateFile: path.join(tmp, 'state.json'),
      claudePath: path.join(tmp, 'no-such-claude'), cliModels: false, fetchCliModels: async () => null,
    });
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
