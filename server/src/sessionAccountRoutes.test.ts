// 会话级切换账号：HTTP 路由、按账号分段用量、额度汇总缓存、accountOf 两种模式、StopInfo.suggest、WS 广播与 sendToRunner 等待旧进程退出
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import {
  BUILTIN_PRICES,
  type KiroBalance,
  type ServerMsg,
  type SessionConfig,
  type UsageInfo,
} from '@cosyee/shared';
import { AccountService } from './accounts/account-service.js';
import { Scheduler } from './scheduler/engine.js';
import { setActiveConfigDir } from './paths.js';
import { Accounts, DEFAULT_ID } from './accounts/index.js';
import { writeApiConfig } from './accounts/api-config.js';
import { AccountSwitchLog } from './accounts/switchLog.js';
import { Manager, type AccountSwitchEvent, type Client } from './claude/manager.js';
import type { RunnerStopInfo } from './claude/runnerTypes.js';
import { createHandler, type HttpDeps, type KiroBalanceSource } from './http.js';
import { buildAccountUsageSegments } from './ledger/service.js';
import type { LedgerRequest } from './ledger/sink.js';
import { createReferenceLedger } from './usageService/reference.fixture.ts';
import { Pins } from './pins.js';
import { Previews } from './preview.js';
import { suggestAccountFromQuota } from './server.js';
import { SessionStore } from './session/store.js';
import { Sessions } from './sessions.js';
import { DotState } from './state.js';
import { StopStore } from './stops.js';
import { Trash } from './trash.js';
import { UsageProvider } from './usage.js';
import { HttpError, StateStore, Workspaces } from './workspaces.js';
import { testDual, testSessionStore } from './engine/testing/testDual.js';

const temps: string[] = [];
const stores: StateStore[] = [];
const sessionStores: Sessions[] = [];
const disposables: (Pins | Accounts)[] = [];
let snapshots: AccountService | undefined;
let scheduler: Scheduler | undefined;

function makeSnapshots(store: StateStore) {
  scheduler = new Scheduler(); // 只用提交订阅与真实索引，不启动采集或调度。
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

async function openStore(tmp: string) {
  const store = new StateStore(path.join(tmp, 'state.json'));
  stores.push(store);
  await store.load();
  store.accountDb.seedPlaces([{ key: { family: 'claude', id: 'default' }, place: 'host' }]);
  return store;
}

async function fixture(prefix: string) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(tmp);
  const claudeDir = path.join(tmp, 'claude');
  for (const key of [
    'HOME', 'USERPROFILE', 'COSYEE_HOME', 'CODEX_HOME', 'DSH_HOME', 'PI_CODING_AGENT_DIR',
    'APPDATA', 'LOCALAPPDATA', 'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'AGY_HOME', 'GEMINI_CLI_HOME', 'ANTIGRAVITY_HOME',
    'CODEBUDDY_HOME', 'CODEBUDDY_CONFIG_DIR', 'KIRO_HOME', 'KIRO_CLI_HOME', 'PI_HOME',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
    'COSYEE_SUBAGENT_ACCOUNTS_DIR', 'COSYEE_AGY_ACCOUNTS_DIR', 'COSYEE_CODEX_ACCOUNTS_DIR',
    'COSYEE_CODEBUDDY_ACCOUNTS_DIR', 'COSYEE_DSH_ACCOUNTS_DIR', 'COSYEE_PI_ACCOUNTS_DIR', 'COSYEE_KIROCLI_DIR',
  ]) vi.stubEnv(key, path.join(tmp, key));
  vi.stubEnv('CLAUDE_CONFIG_DIR', claudeDir);
  vi.stubEnv('COSYEE_ACCOUNTS_DIR', path.join(tmp, 'accounts'));
  // 先完成新装，再写模拟凭据；非空账号根目录不能当作新装。
  const store = await openStore(tmp);
  const sessionStore = new SessionStore({ state: store, enginesFile: path.join(tmp, 'session-engines.json') });
  const dots = new DotState(store);
  const sessions = new Sessions(dots);
  sessionStores.push(sessions);
  return { tmp, claudeDir, store, sessionStore, dots, sessions };
}

function makePins(store: StateStore) {
  const pins = new Pins(store);
  disposables.push(pins);
  return pins;
}

function makeAccounts(store: StateStore, sessionStore?: SessionStore) {
  const ss = sessionStore ?? new SessionStore({ state: store, enginesFile: path.join(os.tmpdir(), `cosyee-sar-${Math.random().toString(36).slice(2)}.json`) });
  const accounts = new Accounts({
    store,
    running: () => 0,
    stop: async () => {},
    onChanged: () => {},
    boundAccount: (id) => ss.boundClaudeAccount(id),
    boundClaudeAccountIds: () => ss.boundClaudeAccountIds(),
  });
  ss.setClaudeAccountChecker((id) => accounts.isAccountAvailable(id));
  disposables.push(accounts);
  return accounts;
}

function writeCreds(dir: string, token = 'tok'): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: 'ref' } }),
    'utf8',
  );
}

function encodeCwd(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

function writeSessionJsonl(claudeDir: string, cwd: string, sessionId: string, text = 'hello'): void {
  const projDir = path.join(claudeDir, 'projects', encodeCwd(cwd));
  fs.mkdirSync(projDir, { recursive: true });
  const lines = [
    JSON.stringify({
      type: 'user',
      cwd,
      sessionId,
      uuid: 'u-1',
      timestamp: '2026-12-01T00:00:00.000Z',
      message: { role: 'user', content: text },
    }),
    JSON.stringify({
      type: 'assistant',
      cwd,
      sessionId,
      uuid: 'a-1',
      timestamp: '2026-12-01T00:00:01.000Z',
      message: { id: 'msg-1', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'hi' }] },
    }),
  ];
  fs.writeFileSync(path.join(projDir, `${sessionId}.jsonl`), lines.join('\n') + '\n', 'utf8');
}

async function startTestHttp(deps: HttpDeps): Promise<{ base: string; close: () => Promise<void> }> {
  let port = 0;
  const handler = createHandler({ ...deps, port: () => port });
  const srv = http.createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  port = (srv.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        srv.closeAllConnections?.();
        srv.close(() => resolve());
      }),
  };
}

afterEach(async () => {
  snapshots?.stop();
  snapshots = undefined;
  await scheduler?.shutdown();
  scheduler = undefined;
  setActiveConfigDir(null);
  vi.restoreAllMocks();
  for (const item of disposables.splice(0)) item.dispose();
  for (const sessions of sessionStores.splice(0)) sessions.titles.close();
  for (const store of stores.splice(0)) {
    try { await store.idle(); } finally { store.closeAccounts(); }
  }
  vi.unstubAllEnvs();
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

describe('HTTP 路由：单会话切换 / 取消 / 强停 / 已删路由 / quota / by-account', () => {
  it('覆盖 400 / 404 / 200（同账号） / 202（异步切号） / 409（并发冲突）与取消、强停，旧模式 / unpin / force-switch 路由已删', async () => {
    const { tmp, claudeDir, store, dots, sessions } = await fixture('cosyee-acc-http-');
    const accA = path.join(tmp, 'accounts', 'acca');
    const accNoLogin = path.join(tmp, 'accounts', 'nologin1');
    const cwd = path.join(tmp, 'proj');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(accNoLogin, { recursive: true });
    writeCreds(claudeDir, 'tok-default');
    writeCreds(accA, 'tok-a');

    const sid = '11111111-1111-4111-8111-111111111111';
    writeSessionJsonl(claudeDir, cwd, sid);

    store.accountDb.write([
      { op: 'add', family: 'claude', account: { id: 'acca', label: 'A', dir: accA, createdAt: 1 } },
      { op: 'add', family: 'claude', account: { id: 'nologin1', label: 'NoLogin', dir: accNoLogin, createdAt: 2 } },
      { op: 'add', family: 'codex', account: { id: 'acca', label: 'Codex A', dir: path.join(tmp, 'codex', 'acca'), createdAt: 3 } },
    ]);
    for (const id of [DEFAULT_ID, 'acca', 'nologin1']) {
      const key = { family: 'claude' as const, id };
      store.accountDb.write([{ op: 'observe', key, generation: store.accountDb.get(key)!.generation,
        value: { at: Date.now(), login: { status: id === 'nologin1' ? 'loggedOut' : 'loggedIn' } } }]);
    }
    const accountSnapshots = makeSnapshots(store);
    const workspaces = new Workspaces(store);
    const pins = makePins(store);
    const trash = new Trash(store, dots, pins);
    const previews = new Previews();
    const switchLog = new AccountSwitchLog(tmp);

    let accounts!: Accounts;
    let releaseDrain!: () => void;
    const drainGate = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });

    const manager = new Manager({
      dual: testDual(),
      dots,
      sessions,
      pins,
      switchLog,
      sessionStore: new SessionStore({ state: store, enginesFile: path.join(tmp, 'session-engines.json') }),
      accounts: {
        resolve: (id) => accounts.resolve(id),
        activeDir: () => accounts.activeDir(),
        prepare: () => {},
        validateTarget: (id) => accounts.validateTarget(id),
        boundAccount: (s) => accounts.boundAccount(s),
      },
    });

    // 模拟排空挂起，验证 HTTP 立即返回 202 且期间并发切换返回 409
    const drainSpy = vi.spyOn(manager, 'drainSession').mockImplementation(async (_id, opts) => {
      if (opts?.force) {
        releaseDrain();
        return 'forced';
      }
      await drainGate;
      return 'idle';
    });
    vi.spyOn(manager, 'resumeSession').mockResolvedValue(undefined);

    accounts = makeAccounts(store);

    const { base, close } = await startTestHttp({
      port: () => 0,
      version: '0.1.0-test',
      webDist: null,
      workspaces,
      sessions,
      manager,
      accountSnapshots,
      codexAccounts: { runningCount: () => 0 } as never,
      account: { get: async () => null },
      accounts,
      usage: { get: async () => null },
      store,
      previews,
      pins,
      trash,
      pricing: { table: () => BUILTIN_PRICES },
    });

    try {
      const post = (p: string, body: unknown) =>
        fetch(`${base}${p}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });

      // 400：缺 account / run 非布尔 / model 空串 / effort 非字符串
      expect((await post(`/api/sessions/${sid}/account`, {})).status).toBe(400);
      expect((await post(`/api/sessions/${sid}/account`, { account: 'acca', run: 'yes' })).status).toBe(400);
      expect((await post(`/api/sessions/${sid}/account`, { account: 'acca', model: '' })).status).toBe(400);
      expect((await post(`/api/sessions/${sid}/account`, { account: 'acca', effort: 5 })).status).toBe(400);

      // 404：目标账号不存在
      expect((await post(`/api/sessions/${sid}/account`, { account: 'nope' })).status).toBe(404);

      // 400：目标账号未登录
      expect((await post(`/api/sessions/${sid}/account`, { account: 'nologin1' })).status).toBe(400);

      // 404：会话不存在
      expect((await post('/api/sessions/22222222-2222-4222-8222-222222222222/account', { account: 'acca' })).status).toBe(404);

      // 200：同账号直接成功（写绑定，不排空）
      const sameRes = await post(`/api/sessions/${sid}/account`, { account: DEFAULT_ID });
      expect(sameRes.status).toBe(200);
      expect(await sameRes.json()).toEqual({ ok: true });
      expect(accounts.boundAccount(sid)).toBe(DEFAULT_ID);
      expect(drainSpy).not.toHaveBeenCalled();

      // 已删除的旧路由不再可用
      for (const p of ['/api/accounts/switch', '/api/accounts/mode', '/api/accounts/auto-switch', '/api/accounts/force-switch', `/api/sessions/${sid}/account/unpin`]) {
        expect((await post(p, {})).status, p).toBe(404);
      }

      // 202：切到不同账号，不阻塞等待安全点
      const swRes = await post(`/api/sessions/${sid}/account`, { account: 'acca' });
      expect(swRes.status).toBe(202);
      expect(await swRes.json()).toEqual({ ok: true, pending: true });

      // 等待 switchSessionAccount 进入 waiting 状态
      await vi.waitFor(() => {
        expect(manager.pendingAccountSwitch(sid)?.to).toBe('acca');
      });

      // 409：进行中再切另一个账号
      const conflictRes = await post(`/api/sessions/${sid}/account`, { account: DEFAULT_ID });
      expect(conflictRes.status).toBe(409);

      // 202：进行中再切同一账号幂等返回 202
      const samePendingRes = await post(`/api/sessions/${sid}/account`, { account: 'acca' });
      expect(samePendingRes.status).toBe(202);

      // DELETE：取消等待中的切换
      const cancelRes = await fetch(`${base}/api/sessions/${sid}/account`, { method: 'DELETE' });
      expect(cancelRes.status).toBe(200);
      expect(await cancelRes.json()).toEqual({ ok: true, cancelled: true });
      releaseDrain();
      await vi.waitFor(() => {
        expect(manager.pendingAccountSwitch(sid)).toBeNull();
      });

      // 再次发起切换并通过 POST /force 强制中断
      let releaseDrain2!: () => void;
      const drainGate2 = new Promise<void>((resolve) => {
        releaseDrain2 = resolve;
      });
      drainSpy.mockImplementation(async (_id, opts) => {
        if (opts?.force) {
          releaseDrain2();
          return 'forced';
        }
        await drainGate2;
        return 'forced';
      });
      const sw2 = await post(`/api/sessions/${sid}/account`, { account: 'acca' });
      expect(sw2.status).toBe(202);
      await vi.waitFor(() => {
        expect(manager.pendingAccountSwitch(sid)?.to).toBe('acca');
      });
      const forceRes = await post(`/api/sessions/${sid}/account/force`, {});
      expect(forceRes.status).toBe(200);
      expect(await forceRes.json()).toEqual({ ok: true, forced: true });
      await vi.waitFor(() => {
        expect(manager.pendingAccountSwitch(sid)).toBeNull();
      });
      expect(accounts.boundAccount(sid)).toBe('acca');

      // GET /api/account-usage：返回 running / boundSessions / isDefault / nextDefault / delegateDefault
      store.accountDb.write([{ op: 'delegate', group: 'claude', id: DEFAULT_ID }]);
      const usageRes = await fetch(`${base}/api/account-usage?family=claude&id=${DEFAULT_ID}`);
      expect(usageRes.status).toBe(200);
      expect(await usageRes.json()).toEqual({
        running: 0,
        boundSessions: 0,
        isDefault: true,
        nextDefault: 'acca',
        delegateDefault: ['claude'],
      });
      const accaUsage = await (await fetch(`${base}/api/account-usage?family=claude&id=acca`)).json();
      expect(accaUsage).toEqual({
        running: 0,
        boundSessions: 1,
        isDefault: false,
        delegateDefault: [],
      });
      // 软删除账号不应抹掉显式绑定，回收站只影响计数，恢复后重新计入。
      const usageOf = async (family: string) => {
        const response = await fetch(`${base}/api/account-usage?family=${family}&id=acca`);
        expect(response.status).toBe(200);
        return response.json();
      };
      expect(accountSnapshots.ledgerName({ family: 'claude', id: 'acca' })).toBe('A');
      expect(accountSnapshots.ledgerName({ family: 'codex', id: 'acca' })).toBe('Codex A');
      expect((await usageOf('codex')).boundSessions).toBe(0);
      await accounts.remove('acca');
      expect(store.accountDb.get({ family: 'claude', id: 'acca' })?.removedAt).toBeGreaterThan(0);
      expect(accountSnapshots.ledgerName({ family: 'claude', id: 'acca' })).toBe('A');
      expect(accountSnapshots.ledgerName({ family: 'codex', id: 'acca' })).toBe('Codex A');
      expect(await usageOf('claude')).toEqual(accaUsage);
      expect(trash.softDelete(sid, cwd, 'test')).toEqual([sid]);
      expect(accounts.boundAccount(sid)).toBe('acca');
      expect((await usageOf('claude')).boundSessions).toBe(0);
      trash.restore(sid);
      expect(accounts.boundAccount(sid)).toBe('acca');
      expect(await usageOf('claude')).toEqual(accaUsage);
      // 非法 family / 缺参数 400
      expect((await fetch(`${base}/api/account-usage?family=bad&id=acca`)).status).toBe(400);
      expect((await fetch(`${base}/api/account-usage?family=claude`)).status).toBe(400);
    } finally {
      await close();
    }
  });

  it('wait: true 等切换完成再返回 200，失败按错误码返回', async () => {
    const { tmp, claudeDir, store, dots, sessions } = await fixture('cosyee-acc-wait-');
    const accA = path.join(tmp, 'accounts', 'acca');
    const cwd = path.join(tmp, 'proj');
    fs.mkdirSync(cwd, { recursive: true });
    writeCreds(claudeDir, 'tok-default');
    writeCreds(accA, 'tok-a');
    const sid = '11111111-1111-4111-8111-111111111111';
    writeSessionJsonl(claudeDir, cwd, sid);
    store.accountDb.write([{ op: 'add', family: 'claude', account: { id: 'acca', label: 'A', dir: accA, createdAt: 1 } }]);
    const pins = makePins(store);
    const accounts = makeAccounts(store);
    const manager = new Manager({
      dual: testDual(),
      dots,
      sessions,
      pins,
      sessionStore: new SessionStore({ state: store, enginesFile: path.join(tmp, 'session-engines.json') }),
      accounts: {
        resolve: (id) => accounts.resolve(id),
        prepare: () => {},
        validateTarget: (id) => accounts.validateTarget(id),
      },
    });
    let release!: (r: { ok: true } | { ok: false; error: string; code: 409 }) => void;
    const switchSpy = vi.spyOn(manager, 'switchSessionAccount').mockImplementation(
      () => new Promise((resolve) => { release = resolve; }),
    );
    const sidebarSpy = vi.spyOn(manager, 'notifySidebar');
    const { base, close } = await startTestHttp({
      port: () => 0,
      version: '0.1.0-test',
      webDist: null,
      workspaces: new Workspaces(store),
      sessions,
      manager,
      account: { get: async () => null },
      accounts,
      usage: { get: async () => null },
      store,
      previews: new Previews(),
      pins,
      trash: new Trash(store, dots, pins),
      pricing: { table: () => BUILTIN_PRICES },
    });
    try {
      const post = (body: unknown) =>
        fetch(`${base}/api/sessions/${sid}/account`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      let done = false;
      const resP = post({ account: 'acca', wait: true }).then((r) => { done = true; return r; });
      await vi.waitFor(() => expect(switchSpy).toHaveBeenCalledTimes(1));
      expect(switchSpy).toHaveBeenCalledWith(sid, 'acca', { force: false });
      await new Promise((r) => setTimeout(r, 30));
      expect(done).toBe(false);
      release({ ok: true });
      const res = await resP;
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(sidebarSpy).toHaveBeenCalled();

      const failP = post({ account: 'acca', wait: true });
      await vi.waitFor(() => expect(switchSpy).toHaveBeenCalledTimes(2));
      release({ ok: false, error: '已取消', code: 409 });
      const fail = await failP;
      expect(fail.status).toBe(409);
      expect(await fail.json()).toEqual({ error: '已取消' });
    } finally {
      await close();
    }
  });

  it('GET /api/accounts/quota：汇总各账号额度、命中缓存且 API/未登录账号为 null', async () => {
    const { tmp, claudeDir, store, dots, sessions } = await fixture('cosyee-quota-http-');
    const accSub = path.join(tmp, 'accounts', 'sub1');
    const accApi = path.join(tmp, 'accounts', 'api1');
    const accOff = path.join(tmp, 'accounts', 'off1');
    writeCreds(claudeDir, 'tok-def');
    writeCreds(accSub, 'tok-sub');
    fs.mkdirSync(accApi, { recursive: true });
    writeApiConfig(accApi, { baseUrl: 'https://api.example.com', apiKey: 'sk-test', authType: 'apiKey' });
    fs.mkdirSync(accOff, { recursive: true });
    store.accountDb.write([
      { op: 'add', family: 'claude', account: { id: 'sub1', label: 'Sub', dir: accSub, createdAt: 1 } },
      { op: 'add', family: 'claude', account: { id: 'api1', label: 'Api', dir: accApi, createdAt: 2 },
        api: { kind: 'api', authType: 'apiKey', origin: 'https://api.example.com' } },
      { op: 'add', family: 'claude', account: { id: 'off1', label: 'Off', dir: accOff, createdAt: 3 } },
    ]);
    const workspaces = new Workspaces(store);
    const pins = makePins(store);
    const trash = new Trash(store, dots, pins);
    const previews = new Previews();
    const manager = new Manager({ sessionStore: testSessionStore(), dual: testDual(), dots, sessions, pins });
    const accounts = makeAccounts(store);

    const fetchCount: Record<string, number> = {};
    const providers = new Map<string, UsageProvider>();
    const usage = {
      get: (refresh: boolean, _session?: string | null, accountId?: string | null) => {
        const id = accountId ?? DEFAULT_ID;
        let p = providers.get(id);
        if (!p) {
          p = new UsageProvider(async () => {
            fetchCount[id] = (fetchCount[id] ?? 0) + 1;
            const pct = id === 'sub1' ? 25 : 60;
            return { limits: [{ kind: 'session', percent: pct, severity: 'normal', resetsAt: 2_000_000_000_000 }], at: 1000 };
          });
          providers.set(id, p);
        }
        return p.get(refresh);
      },
    };

    const { base, close } = await startTestHttp({
      port: () => 0,
      version: '0.1.0-test',
      webDist: null,
      workspaces,
      sessions,
      manager,
      account: { get: async () => null },
      accounts,
      usage,
      store,
      previews,
      pins,
      trash,
      pricing: { table: () => BUILTIN_PRICES },
    });

    try {
      const r1 = await fetch(`${base}/api/accounts/quota`);
      expect(r1.status).toBe(200);
      const q1 = (await r1.json()) as Record<string, UsageInfo | null>;
      expect(q1[DEFAULT_ID]?.limits[0]?.percent).toBe(60);
      expect(q1.sub1?.limits[0]?.percent).toBe(25);
      expect(q1.api1).toBeNull();
      expect(q1.off1).toBeNull();

      // 二次请求命中 UsageProvider 缓存，不再重复拉远端
      const r2 = await fetch(`${base}/api/accounts/quota`);
      expect(r2.status).toBe(200);
      const q2 = (await r2.json()) as Record<string, UsageInfo | null>;
      expect(q2).toEqual(q1);
      expect(fetchCount).toEqual({ [DEFAULT_ID]: 1, sub1: 1 });
    } finally {
      await close();
    }
  });

  it('GET /api/sessions/:id/usage/by-account：按 ledger 与 switchLog 连续分段并计算 tokens 与 cost', async () => {
    const { tmp, store, dots, sessions } = await fixture('cosyee-byacc-http-');
    const workspaces = new Workspaces(store);
    const pins = makePins(store);
    const trash = new Trash(store, dots, pins);
    const previews = new Previews();
    const switchLog = new AccountSwitchLog(tmp);
    const manager = new Manager({ sessionStore: testSessionStore(), dual: testDual(), dots, sessions, pins, switchLog });

    const ledger = createReferenceLedger({
      path: ':memory:',
      prices: () => BUILTIN_PRICES,
      accountInfo: () => null,
    });

    const sid = '33333333-3333-4333-8333-333333333333';
    const baseReq = (id: string, at: number, account: string, session: string, input: number, output: number): LedgerRequest => ({
      backend: 'claude',
      id,
      at,
      account,
      accountKind: 'subscription',
      session,
      layer: 'main',
      agent: null,
      toolUseId: null,
      model: 'claude-sonnet-4-6',
      effort: null,
      input,
      create5m: 0,
      create1h: 0,
      read: 0,
      output,
      reasoning: 0,
      fast: false,
      usGeo: false,
      estimated: false,
    });

    // 目标会话的 4 条请求 + 其它会话的干扰请求
    ledger.sink.record(baseReq('m1', 1000, 'default', sid, 1000, 500));
    ledger.sink.record(baseReq('m2', 2000, 'default', sid, 2000, 500));
    ledger.sink.record(baseReq('other', 2500, 'accB', 'other-session', 9999, 9999));
    switchLog.append({ sessionId: sid, at: 3000, from: 'default', to: 'accA', forced: false });
    ledger.sink.record(baseReq('m3', 3500, 'accA', sid, 4000, 1000));
    switchLog.append({ sessionId: sid, at: 5000, from: 'accA', to: 'accB', forced: true });
    ledger.sink.record(baseReq('m4', 5500, 'accB', sid, 1000, 1000));

    const { base, close } = await startTestHttp({
      port: () => 0,
      version: '0.1.0-test',
      webDist: null,
      workspaces,
      sessions,
      manager,
      account: { get: async () => null },
      usage: { get: async () => null },
      ledger: {
        list: async filter => ledger.list(filter),
        detail: async id => ledger.detail(id),
        summary: async range => ledger.summary(range),
        sessionRequests: async id => ledger.sessionRequests(id),
      },
      store,
      previews,
      pins,
      trash,
      pricing: { table: () => BUILTIN_PRICES },
    });

    try {
      const r = await fetch(`${base}/api/sessions/${sid}/usage/by-account`);
      expect(r.status).toBe(200);
      const data = (await r.json()) as {
        segments: Array<{
          account: string;
          from: number;
          to: number | null;
          tokens: number;
          cost: number;
          switch?: { forced: boolean };
        }>;
      };
      expect(data.segments).toHaveLength(3);
      expect(data.segments[0]).toMatchObject({
        account: 'default',
        from: 1000,
        to: 3000,
        tokens: 4000,
      });
      expect(data.segments[0]!.switch).toBeUndefined();
      expect(data.segments[0]!.cost).toBeGreaterThan(0);

      expect(data.segments[1]).toMatchObject({
        account: 'accA',
        from: 3000,
        to: 5000,
        tokens: 5000,
        switch: { forced: false },
      });
      expect(data.segments[1]!.cost).toBeGreaterThan(0);

      expect(data.segments[2]).toMatchObject({
        account: 'accB',
        from: 5000,
        to: null,
        tokens: 2000,
        switch: { forced: true },
      });
      expect(data.segments[2]!.cost).toBeGreaterThan(0);

      // 异步账本故障不能被误报为零用量或不存在的窗口。
      const unavailable = (): never => { throw new Error('private-ledger-path'); };
      for (const key of ['summary', 'list', 'detail', 'sessionRequests'] as const) {
        vi.spyOn(ledger, key).mockImplementation(unavailable);
      }
      for (const route of ['ledger/summary', 'ledger/windows', 'ledger/windows/example', `sessions/${sid}/usage/by-account`]) {
        const response = await fetch(`${base}/api/${route}`);
        expect(response.status, route).toBe(503);
        expect(await response.text()).not.toContain('private-ledger-path');
      }
    } finally {
      ledger.close();
      await close();
    }
  });
});

describe('GET /api/accounts/quota：Kiro / CodeBuddy / 订阅 / API 各类账号的换算', () => {
  type StubAcc = { id: string; loggedIn: boolean; api?: object; kiro?: object; codebuddy?: { accountId: string; loggedIn: boolean } };

  async function startQuota(opts: {
    list: StubAcc[];
    apiIds?: string[];
    kiro?: KiroBalanceSource;
    codebuddyList?: (o: { refresh?: boolean }) => { list: unknown[] };
    usageGet?: (refresh: boolean, session: string | null, accountId: string | null) => Promise<UsageInfo | null>;
  }) {
    const { store, dots, sessions } = await fixture('cosyee-quota-kinds-');
    const pins = makePins(store);
    const manager = new Manager({ sessionStore: testSessionStore(), dual: testDual(), dots, sessions, pins });
    const accounts = {
      list: () => ({ list: opts.list }),
      isApi: (id: string) => (opts.apiIds ?? []).includes(id),
      isVmKiroAccount: () => false,
    };
    const srv = await startTestHttp({
      port: () => 0,
      version: '0.1.0-test',
      webDist: null,
      workspaces: new Workspaces(store),
      sessions,
      manager,
      account: { get: async () => null },
      accounts: accounts as unknown as Accounts,
      usage: { get: opts.usageGet ?? (async () => null) },
      ...(opts.kiro ? { kiro: opts.kiro as unknown as NonNullable<HttpDeps['kiro']> } : {}),
      ...(opts.codebuddyList ? { codebuddyAccounts: { list: opts.codebuddyList } as unknown as NonNullable<HttpDeps['codebuddyAccounts']> } : {}),
      store,
      previews: new Previews(),
      pins,
      trash: new Trash(store, dots, pins),
      pricing: { table: () => BUILTIN_PRICES },
    });
    return srv;
  }

  const FUTURE = Date.now() + 3_600_000 * 24 * 365;
  const getQuota = async (base: string, refresh = false) =>
    (await (await fetch(`${base}/api/accounts/quota${refresh ? '?refresh=1' : ''}`)).json()) as Record<string, UsageInfo | null>;

  it('Kiro：有缓存用缓存、无缓存走 balance、balance 抛错为 null、refresh=1 调 balance', async () => {
    const bal = { subscription: 'Pro', used: 25, limit: 100, resetsAt: FUTURE };
    const cached = vi.fn((id: string) => (id === 'k-cached' ? bal : null));
    const balance = vi.fn(async (id: string) => {
      if (id === 'k-err') throw new Error('boom');
      return { subscription: 'Pro', used: 150, limit: 100, resetsAt: FUTURE };
    });
    const { base, close } = await startQuota({
      list: [
        { id: 'k-cached', loggedIn: true, kiro: {} },
        { id: 'k-fresh', loggedIn: true, kiro: {} },
        { id: 'k-err', loggedIn: true, kiro: {} },
      ],
      kiro: { cachedBalance: cached, balance },
    });
    try {
      const q = await getQuota(base);
      expect(q['k-cached']?.limits).toEqual([{ kind: 'scoped', model: '本月', percent: 25, severity: 'normal', resetsAt: FUTURE }]);
      // 无缓存走 balance；用量超限额夹到 100
      expect(q['k-fresh']?.limits[0]).toMatchObject({ kind: 'scoped', model: '本月', percent: 100, resetsAt: FUTURE });
      expect(q['k-err']).toBeNull();
      expect(balance).toHaveBeenCalledTimes(2);
      expect(balance).not.toHaveBeenCalledWith('k-cached');

      balance.mockClear();
      const q2 = await getQuota(base, true);
      expect(balance).toHaveBeenCalledWith('k-cached');
      expect(q2['k-cached']?.limits[0]).toMatchObject({ percent: 100 });
      // refresh 时 balance 失败回落缓存（k-err 无缓存仍为 null）
      expect(q2['k-err']).toBeNull();
    } finally {
      await close();
    }
  });

  it('Kiro：额度沿用当前记录的采集时间，缓存未命中或强刷后再核实，失败不回读历史', async () => {
    const id = 'kiro-current';
    const old = { subscription: 'Pro', used: 12, limit: 100, resetsAt: FUTURE };
    const fresh = { ...old, used: 40 };
    const fetchedAt = Date.now() - 120_000;
    const cachedBalance = vi.fn(() => old);
    let current: { value: typeof old; fetchedAt: number } | null = { value: old, fetchedAt };
    const currentBalance = vi.fn((_id: string) => current);
    const balance = vi.fn(async (_id: string) => {
      current = { value: fresh, fetchedAt: fetchedAt + 1000 };
      return fresh;
    });
    const { base, close } = await startQuota({
      list: [{ id, loggedIn: true, kiro: {} }, { id: 'other', loggedIn: false, kiro: {} }],
      kiro: { currentBalance, cachedBalance, balance },
    });
    try {
      expect((await getQuota(base))[id]).toMatchObject({ at: fetchedAt, limits: [{ percent: 12 }] });
      expect(balance).not.toHaveBeenCalled();
      current = null;
      expect((await getQuota(base))[id]).toMatchObject({ at: fetchedAt + 1000, limits: [{ percent: 40 }] });
      expect(balance.mock.calls).toEqual([[id]]);
      balance.mockRejectedValueOnce(new HttpError(502, 'synthetic-upstream'));
      expect((await getQuota(base, true))[id]).toBeNull();
      balance.mockImplementationOnce(async () => {
        current = null; // 请求完成前代理已停，查询返回值不能代替当前记录。
        return fresh;
      });
      expect((await getQuota(base, true))[id]).toBeNull();
      expect(balance.mock.calls).toEqual([[id], [id], [id]]);
      expect(currentBalance.mock.calls).toEqual([[id], [id], [id], [id]]);
      expect(cachedBalance).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it('Kiro：cached=1 仅返回同代同轮有效余额，停机、失败、超时和已重置都返回 null', async () => {
    const id = 'kiro-current';
    const value: KiroBalance = { subscription: 'Pro', used: 10, limit: 100, resetsAt: null };
    const cachedBalance = vi.fn(() => value);
    const balance = vi.fn(async (_id: string) => value);
    const now = Date.now();
    const state = { ready: true, generation: 1, epoch: 1, failed: false };
    const currentBalance = vi.fn((target: string) => target === id && state.ready && state.generation === 1
      && state.epoch === 1 && !state.failed ? { value: { ...value, internal: 'synthetic' }, fetchedAt: now } : null);
    const { base, close } = await startQuota({ list: [], kiro: { currentBalance, cachedBalance, balance } });
    const url = base + '/api/kiro/balance?account=' + id;
    const cached = async () => {
      const response = await fetch(url + '&cached=1');
      expect(response.status).toBe(200);
      return response.json();
    };
    try {
      expect(await cached()).toEqual(value);
      for (const change of [{ ready: false }, { generation: 2 }, { epoch: 2 }, { failed: true }]) {
        const previous = { ...state };
        Object.assign(state, change);
        expect(await cached()).toBeNull();
        Object.assign(state, previous);
      }
      for (const fetchedAt of [now - 900_000, now + 60_000, 0]) {
        currentBalance.mockReturnValueOnce({ value: { ...value, internal: 'synthetic' }, fetchedAt });
        expect(await cached()).toBeNull();
      }
      currentBalance.mockReturnValueOnce({ value: { ...value, internal: 'synthetic', resetsAt: now }, fetchedAt: now });
      expect(await cached()).toBeNull();
      expect(balance).not.toHaveBeenCalled();
      expect(cachedBalance).not.toHaveBeenCalled();
      expect(await (await fetch(url)).json()).toEqual(value);
      state.ready = false;
      expect((await fetch(url)).status).toBe(503);
      expect(balance.mock.calls).toEqual([[id], [id]]);
      expect(currentBalance.mock.calls.every(([target]) => target === id)).toBe(true);
      expect(cachedBalance).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it('Kiro：余额接口保留失效与重新登录提示，代理及上游异常仅保留状态码', async () => {
    const id = 'kiro-errors';
    const cachedBalance = vi.fn(() => null);
    const currentBalance = vi.fn(() => null);
    const balance = vi.fn<KiroBalanceSource['balance']>();
    const { base, close } = await startQuota({ list: [], kiro: { currentBalance, cachedBalance, balance } });
    const url = base + '/api/kiro/balance?account=' + id;
    const marker = 'synthetic-private-detail';
    try {
      for (const message of ['这是旧版的 Kiro 账号，请重新登录', '服务里没有该账号对应的凭据，请重新登录', '登录已失效，请重新登录']) {
        balance.mockRejectedValueOnce(new HttpError(409, message));
        const response = await fetch(url);
        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ error: message });
      }
      for (const status of [409, 500, 502, 504]) {
        const message = '登录已失效，请重新登录' + marker;
        balance.mockRejectedValueOnce(status === 500 ? new Error(message) : new HttpError(status, message));
        const response = await fetch(url);
        expect(response.status).toBe(status);
        expect(await response.json()).toEqual({ error: 'Kiro 额度查询失败' });
      }
      expect(currentBalance).not.toHaveBeenCalled();
      expect(cachedBalance).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it('CodeBuddy：积分窗口（今日切片优先 / 否则积分）+ 未过期的按模型额度，过期窗口被去掉', async () => {
    const list = vi.fn((_o: { refresh?: boolean }) => ({
      list: [
        {
          id: 'cb-acc-1',
          credits: {
            credits: 50,
            total: 100,
            used: 50,
            at: 1,
            groups: [
              { kind: 'base', name: '基础', total: 100, used: 50, remain: 50 },
              { kind: 'slice-today', name: '今日', total: 20, used: 5, remain: 15, resetsAt: FUTURE },
            ],
          },
          quota: [
            { model: 'glm-live', percent: 30, resetAt: FUTURE },
            { model: 'glm-old', percent: 90, resetAt: 1 },
          ],
        },
        { id: 'cb-acc-2', credits: { credits: 60, total: 100, used: 40, at: 1, groups: [] } },
      ],
    }));
    const { base, close } = await startQuota({
      list: [
        { id: 'cb1', loggedIn: true, codebuddy: { accountId: 'cb-acc-1', loggedIn: true } },
        { id: 'cb2', loggedIn: true, codebuddy: { accountId: 'cb-acc-2', loggedIn: true } },
      ],
      codebuddyList: list,
    });
    try {
      const q = await getQuota(base);
      expect(q.cb1?.limits).toEqual([
        { kind: 'scoped', model: '今日', percent: 25, severity: 'normal', resetsAt: FUTURE },
        { kind: 'scoped', model: 'glm-live', percent: 30, severity: 'normal', resetsAt: FUTURE },
      ]);
      expect(q.cb2?.limits).toEqual([{ kind: 'scoped', model: '积分', percent: 40, severity: 'normal', resetsAt: null }]);
      expect(list).toHaveBeenLastCalledWith({ refresh: false });
      await getQuota(base, true);
      expect(list).toHaveBeenLastCalledWith({ refresh: true });
    } finally {
      await close();
    }
  });

  it('订阅账号：refresh=1 时 usage.get 第一个参数为 true，过期窗口被去掉；API 账号与未登录为 null', async () => {
    const usageGet = vi.fn(async (_refresh: boolean, _session: string | null, _acc: string | null): Promise<UsageInfo | null> => ({
      limits: [
        { kind: 'session', percent: 10, severity: 'normal', resetsAt: 1 },
        { kind: 'weekly', percent: 20, severity: 'normal', resetsAt: FUTURE },
      ],
      at: 1,
    }));
    const { base, close } = await startQuota({
      list: [
        { id: 'sub1', loggedIn: true },
        { id: 'api1', loggedIn: true, api: {} },
        { id: 'api2', loggedIn: true },
        { id: 'off1', loggedIn: false },
      ],
      apiIds: ['api2'],
      usageGet,
    });
    try {
      const q = await getQuota(base);
      expect(usageGet).toHaveBeenCalledTimes(1);
      expect(usageGet.mock.calls[0]).toEqual([false, null, 'sub1']);
      expect(q.sub1?.limits).toEqual([{ kind: 'weekly', percent: 20, severity: 'normal', resetsAt: FUTURE }]);
      expect(q.api1).toBeNull();
      expect(q.api2).toBeNull();
      expect(q.off1).toBeNull();

      usageGet.mockClear();
      await getQuota(base, true);
      expect(usageGet.mock.calls[0]![0]).toBe(true);
    } finally {
      await close();
    }
  });
});

describe('HTTP 换号：model / effort / run 校验与执行', () => {
  const sid = '11111111-1111-4111-8111-111111111111';

  async function setup() {
    const { tmp, claudeDir, store, dots, sessions } = await fixture('cosyee-acc-run-');
    const accA = path.join(tmp, 'accounts', 'acca');
    const cwd = path.join(tmp, 'proj');
    fs.mkdirSync(cwd, { recursive: true });
    writeCreds(claudeDir, 'tok-default');
    writeCreds(accA, 'tok-a');
    writeSessionJsonl(claudeDir, cwd, sid);
    store.accountDb.write([{ op: 'add', family: 'claude', account: { id: 'acca', label: 'A', dir: accA, createdAt: 1 } }]);
    const pins = makePins(store);
    const stops = new StopStore(store);
    const sessionStore = new SessionStore({ state: store, enginesFile: path.join(tmp, 'session-engines.json') });
    sessionStore.setConfig(sid, { model: 'sonnet', effort: 'medium' });
    const accounts = makeAccounts(store, sessionStore);
    const manager = new Manager({
      dual: testDual(),
      dots,
      sessions,
      pins,
      stops,
      sessionStore,
      accounts: {
        resolve: (id) => accounts.resolve(id),
        activeDir: () => accounts.activeDir(),
        prepare: () => {},
        validateTarget: (id) => accounts.validateTarget(id),
        boundAccount: (s) => accounts.boundAccount(s),
      },
    });
    vi.spyOn(manager, 'drainSession').mockResolvedValue('idle');
    vi.spyOn(manager, 'resumeSession').mockResolvedValue(undefined);
    const retrySpy = vi
      .spyOn(manager as unknown as { executeRetry: (...a: unknown[]) => Promise<{ ok: boolean }> }, 'executeRetry')
      .mockResolvedValue({ ok: true });
    const recv: ServerMsg[] = [];
    manager.addClient({ send: (m) => recv.push(m) });
    const srv = await startTestHttp({
      port: () => 0,
      version: '0.1.0-test',
      webDist: null,
      workspaces: new Workspaces(store),
      sessions,
      manager,
      account: { get: async () => null },
      accounts,
      usage: { get: async () => null },
      store,
      previews: new Previews(),
      pins,
      trash: new Trash(store, dots, pins),
      pricing: { table: () => BUILTIN_PRICES },
    });
    const post = (body: unknown) =>
      fetch(`${srv.base}/api/sessions/${sid}/account`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const setStop = () =>
      stops.set(sid, { kind: 'rate_limit', reason: '已达额度上限', attempts: 0, state: 'waiting', retryAt: Date.now() + 3_600_000, cwd, at: Date.now() });
    const cfgMap = { get: (id: string) => sessionStore.configOf(id) };
    return { srv, post, manager, accounts, cfgMap, retrySpy, recv, setStop };
  }

  it('model 在目标账号不可用返回 400 且文案含「该账号不支持模型」，绑定不变', async () => {
    const t = await setup();
    try {
      const res = await t.post({ account: 'acca', model: 'glm-4.6', wait: true });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain('该账号不支持模型');
      expect(t.accounts.boundAccount(sid)).toBeNull();
    } finally {
      await t.srv.close();
    }
  });

  it('model / effort 可用时写入会话配置并广播 session.config', async () => {
    const t = await setup();
    try {
      const res = await t.post({ account: 'acca', model: 'opus', effort: 'high', wait: true });
      expect(res.status).toBe(200);
      expect(t.cfgMap.get(sid)).toMatchObject({ model: 'opus', effort: 'high' });
      expect(t.recv).toContainEqual(
        expect.objectContaining({ t: 'session.config', sessionId: sid, account: 'acca', config: expect.objectContaining({ model: 'opus', effort: 'high' }) }),
      );
      expect(t.accounts.boundAccount(sid)).toBe('acca');
    } finally {
      await t.srv.close();
    }
  });

  it('run 非布尔 400；run:true 无停止记录 400；run:true 会话执行中 400', async () => {
    const t = await setup();
    try {
      expect((await t.post({ account: 'acca', run: 'true' })).status).toBe(400);

      const noStop = await t.post({ account: 'acca', run: true, wait: true });
      expect(noStop.status).toBe(400);
      expect(t.accounts.boundAccount(sid)).toBeNull();

      t.setStop();
      const runners = (t.manager as unknown as { runners: Map<string, unknown> }).runners;
      runners.set(sid, { sessionId: sid, status: 'running', alive: true, exited: false, accountId: 'default', config: { model: 'sonnet', effort: 'medium' } });
      const running = await t.post({ account: 'acca', run: true, wait: true });
      expect(running.status).toBe(400);
      expect(((await running.json()) as { error: string }).error).toContain('执行中');
      runners.delete(sid);
      expect(t.retrySpy).not.toHaveBeenCalled();
    } finally {
      await t.srv.close();
    }
  });

  it('空闲且没给 run：只改绑定，不重试；run:true 且有停止记录：重试', async () => {
    const t = await setup();
    try {
      t.setStop();
      const noRun = await t.post({ account: 'acca', wait: true });
      expect(noRun.status).toBe(200);
      expect(t.accounts.boundAccount(sid)).toBe('acca');
      expect(t.retrySpy).not.toHaveBeenCalled();

      const run = await t.post({ account: DEFAULT_ID, run: true, wait: true });
      expect(run.status).toBe(200);
      expect(t.accounts.boundAccount(sid)).toBe(DEFAULT_ID);
      await vi.waitFor(() => expect(t.retrySpy).toHaveBeenCalledTimes(1));
    } finally {
      await t.srv.close();
    }
  });
});

describe('buildAccountUsageSegments 边界行为', () => {
  it('无切换日志时按账号变化拆段（不带 switch），同时间戳且目标匹配时归入切换后新段', () => {
    const req = (id: string, at: number, account: string): LedgerRequest => ({
      backend: 'claude',
      id,
      at,
      account,
      accountKind: 'subscription',
      session: 's1',
      layer: 'main',
      agent: null,
      toolUseId: null,
      model: 'claude-sonnet-4-6',
      effort: null,
      input: 100,
      create5m: 0,
      create1h: 0,
      read: 0,
      output: 50,
      reasoning: 0,
      fast: false,
      usGeo: false,
      estimated: false,
    });
    const segs = buildAccountUsageSegments(
      [req('r1', 100, 'default'), req('r2', 200, 'accA'), req('r3', 300, 'accB')],
      [{ sessionId: 's1', at: 300, from: 'accA', to: 'accB', forced: false }],
      BUILTIN_PRICES,
    );
    expect(segs).toHaveLength(3);
    expect(segs[0]).toMatchObject({ account: 'default', from: 100, to: 200, tokens: 150 });
    expect(segs[1]).toMatchObject({ account: 'accA', from: 200, to: 300, tokens: 150 });
    expect(segs[1]!.switch).toBeUndefined();
    expect(segs[2]).toMatchObject({ account: 'accB', from: 300, to: null, tokens: 150, switch: { forced: false } });

    // 委派请求（记在父会话名下、用委派自己的账号或其它后端）不计入轨迹，不会把主会话切成碎段
    const mixed = buildAccountUsageSegments(
      [
        req('m1', 100, 'default'),
        { ...req('d1', 150, 'dlg-acc'), layer: 'delegate', agent: 'research' },
        { ...req('d2', 160, 'codex-acc'), backend: 'codex', layer: 'delegate' },
        { ...req('n1', 170, 'default'), layer: 'native' },
        req('m2', 200, 'default'),
      ],
      [],
      BUILTIN_PRICES,
    );
    expect(mixed).toHaveLength(1);
    expect(mixed[0]).toMatchObject({ account: 'default', from: 100, to: null, tokens: 450 });
  });
});

describe('accountOf 会话绑定与 accountSwitching', () => {
  it('未绑定回落默认账号、绑定后返回绑定账号 id，并填实时 accountSwitching', async () => {
    const { tmp, claudeDir, store, sessions } = await fixture('cosyee-accof-');
    const accA = path.join(tmp, 'accounts', 'acca');
    const cwd = path.join(tmp, 'proj');
    fs.mkdirSync(cwd, { recursive: true });
    writeCreds(claudeDir, 'tok-def');
    writeCreds(accA, 'tok-a');

    const sid = '44444444-4444-4444-8444-444444444444';
    writeSessionJsonl(claudeDir, cwd, sid);

    store.accountDb.write([{ op: 'add', family: 'claude', account: { id: 'acca', label: '工作', dir: accA, createdAt: 1 } }]);
    const accounts = makeAccounts(store);
    let pendingSwitch: { to: string; since: number } | null = null;

    sessions.setFlags({
      isDeleted: () => false,
      pinKind: () => null,
      accountOf: (id) => accounts.resolve(id).id,
      accountSwitchingOf: () => pendingSwitch,
    });

    // 未绑定：返回全局默认账号
    const s1 = await sessions.get(sid, cwd);
    expect(s1?.account).toBe(DEFAULT_ID);
    expect(s1?.accountSwitching).toBeNull();
    expect(accounts.boundAccount(sid)).toBeNull();

    // 绑定到 acca
    const sessionStore = new SessionStore({ state: store, enginesFile: path.join(tmp, 'session-engines.json') });
    sessionStore.setClaudeAccountChecker((id) => accounts.isAccountAvailable(id));
    sessionStore.bind(sid, { engine: 'claude', accountId: 'acca' });
    pendingSwitch = { to: 'acca', since: 12345 };
    expect(accounts.boundAccount(sid)).toBe('acca');
    expect(store.state.accounts.sessions[sid]).toBeTruthy();
    const s2 = await sessions.get(sid, cwd);
    expect(s2?.account).toBe('acca');
    expect(s2?.accountSwitching).toEqual({ to: 'acca', since: 12345 });

    // SessionDetail 实时附带 accountSwitching（且不污染缓存）
    const d1 = await sessions.detail(sid, cwd);
    expect(d1.accountSwitching).toEqual({ to: 'acca', since: 12345 });
    pendingSwitch = null;
    const d2 = await sessions.detail(sid, cwd);
    expect(d2.accountSwitching).toBeNull();

    // 解绑后回落默认账号；setDefaultAccount 改的是新会话默认账号，未绑定会话跟随
    sessionStore.unbind(sid);
    expect(accounts.boundAccount(sid)).toBeNull();
    expect((await sessions.get(sid, cwd))?.account).toBe(DEFAULT_ID);
    accounts.setDefaultAccount('acca');
    expect(accounts.resolve(sid).id).toBe('acca');
  });
});

describe('StopInfo.account 与 StopInfo.suggest 选择', () => {
  it('suggestAccountFromQuota 排除限流账号/未登录/API/无缓存/已满账号，选剩余百分比最多者', () => {
    const mkUsage = (percents: number[]): UsageInfo => ({
      limits: percents.map((percent, i) => ({
        kind: i === 0 ? 'session' : 'weekly',
        percent,
        severity: percent >= 100 ? 'critical' : percent >= 80 ? 'warning' : 'normal',
        resetsAt: 2_000_000_000_000,
      })),
      at: 1000,
    });

    const picked = suggestAccountFromQuota('default', [
      { id: 'default', loggedIn: true, usage: mkUsage([10]) }, // excluded
      { id: 'a_api', loggedIn: true, isApi: true, usage: mkUsage([0]) }, // API ignored
      { id: 'a_off', loggedIn: false, usage: mkUsage([0]) }, // not logged in
      { id: 'a_nocache', loggedIn: true, usage: null }, // no cache
      { id: 'a_full', loggedIn: true, usage: mkUsage([30, 100]) }, // remain = 0
      { id: 'a_mid', loggedIn: true, usage: mkUsage([65, 40]) }, // remain = 35
      { id: 'a_best', loggedIn: true, usage: mkUsage([20, 30]) }, // remain = 70
    ]);
    expect(picked).toEqual({ account: 'a_best', remainPct: 70 });

    // 无可用候选返回 null
    const none = suggestAccountFromQuota('default', [
      { id: 'default', loggedIn: true, usage: mkUsage([99]) },
      { id: 'a_full', loggedIn: true, usage: mkUsage([100]) },
      { id: 'a_nocache', loggedIn: true, usage: null },
    ]);
    expect(none).toBeNull();
  });

  it('Manager onRunnerStopped 在 rate_limit 时记录 account 与 suggest，且 StopStore 落盘恢复后保留', async () => {
    const { tmp, store: store1, dots, sessions } = await fixture('cosyee-stop-suggest-');
    const stops1 = new StopStore(store1, { now: () => 10_000 });
    const suggestSpy = vi.fn((exclude: string) => (exclude === 'acc1' ? { account: 'acc2', remainPct: 82 } : null));

    const manager = new Manager({ sessionStore: testSessionStore(),
      dual: testDual(),
      dots,
      sessions,
      stops: stops1,
      now: () => 10_000,
      accounts: {
        resolve: () => ({ id: 'acc1', dir: null }),
        activeDir: () => null,
        prepare: () => {},
      },
      suggestAccount: suggestSpy,
    });

    const sid = '55555555-5555-4555-8555-555555555555';
    const ev: RunnerStopInfo = { kind: 'rate_limit', reason: 'rate limit reached', resetsAt: 2_000_000 };
    (manager as unknown as { onRunnerStopped(id: string, e: RunnerStopInfo): void }).onRunnerStopped(sid, ev);

    expect(suggestSpy).toHaveBeenCalledWith('acc1');
    const saved = stops1.get(sid);
    expect(saved?.account).toBe('acc1');
    expect(saved?.suggest).toEqual({ account: 'acc2', remainPct: 82 });

    // 重新从磁盘加载 StateStore，account 与 suggest 不丢失
    await store1.idle();
    store1.closeAccounts();
    const store2 = await openStore(tmp);
    const stops2 = new StopStore(store2, { now: () => 10_000 });
    expect(stops2.get(sid)?.account).toBe('acc1');
    expect(stops2.get(sid)?.suggest).toEqual({ account: 'acc2', remainPct: 82 });
  });
});

describe('WS account-switch 事件推送与 sendToRunner 等待旧进程退出', () => {
  it('account-switch 事件只推给该会话的订阅者，不再有全局 "*" 广播', async () => {
    const { dots, sessions } = await fixture('cosyee-ws-acc-');
    const onSwitch = vi.fn();
    const manager = new Manager({ sessionStore: testSessionStore(), dual: testDual(), dots, sessions, onAccountSwitch: onSwitch });

    const recvA: ServerMsg[] = [];
    const recvB: ServerMsg[] = [];
    const recvC: ServerMsg[] = [];
    const clientA: Client = { send: (m) => recvA.push(m) };
    const clientB: Client = { send: (m) => recvB.push(m) };
    const clientC: Client = { send: (m) => recvC.push(m) };
    manager.addClient(clientA);
    manager.addClient(clientB);
    manager.addClient(clientC);
    manager.handle(clientA, { t: 'subscribe', sessionId: 's1' });
    manager.handle(clientB, { t: 'subscribe', sessionId: 's2' });
    // clientC 未订阅任何会话

    recvA.length = 0;
    recvB.length = 0;
    recvC.length = 0;

    const singleEv: AccountSwitchEvent = {
      sessionId: 's1',
      state: 'waiting',
      from: 'default',
      to: 'accA',
      phase: 'tool-running',
    };
    manager.emitAccountSwitch(singleEv);

    expect(recvA).toEqual([{ t: 'account-switch', ...singleEv }]);
    expect(recvB).toEqual([]);
    expect(recvC).toEqual([]);

    // 不再有全局广播：sessionId 为 '*' 时没有订阅者，谁也收不到
    manager.emitAccountSwitch({ sessionId: '*', state: 'waiting', from: 'default', to: 'accA' });
    expect(recvA).toEqual([{ t: 'account-switch', ...singleEv }]);
    expect(recvB).toEqual([]);
    expect(recvC).toEqual([]);
    expect(onSwitch).toHaveBeenCalledTimes(2);
  });

  it('sendToRunner 遇到空闲进程账号不符时，先 shutdown 并等待旧进程真正退出再 createRunner', async () => {
    const { tmp, dots, sessions } = await fixture('cosyee-send-wait-');
    let resolvedAccount = 'default';
    const manager = new Manager({ sessionStore: testSessionStore(),
      dual: testDual(),
      dots,
      sessions,
      accounts: {
        resolve: () => ({ id: resolvedAccount, dir: null }),
        activeDir: () => null,
        prepare: () => {},
      },
    });

    const sid = '66666666-6666-4666-8666-666666666666';
    const order: string[] = [];
    const oldRunner = {
      sessionId: sid,
      cwd: tmp,
      accountId: 'accA',
      profileId: null,
      status: 'idle' as const,
      alive: true,
      exited: false,
      shutdown: vi.fn(() => {
        order.push('old.shutdown');
        setTimeout(() => {
          oldRunner.exited = true;
          oldRunner.alive = false;
          order.push('old.exited');
        }, 80);
      }),
      killSync: vi.fn(),
      send: vi.fn(),
    };
    const newRunner = {
      sessionId: sid,
      cwd: tmp,
      accountId: 'default',
      profileId: null,
      status: 'idle' as const,
      alive: true,
      exited: false,
      send: vi.fn(() => {
        order.push('new.send');
      }),
    };

    const runnersMap = (manager as unknown as { runners: Map<string, unknown> }).runners;
    runnersMap.set(sid, oldRunner);
    const createSpy = vi
      .spyOn(manager as unknown as { createRunner: (...args: unknown[]) => unknown }, 'createRunner')
      .mockImplementation(() => {
        order.push('createRunner');
        return newRunner;
      });

    const cfg: SessionConfig = { model: 'sonnet', effort: 'medium', permissionMode: 'auto' };
    (manager as unknown as { sendToRunner: (...args: unknown[]) => void }).sendToRunner(sid, tmp, 'hello after switch', cfg, {});

    // 同步阶段：旧进程尚未退出，不应立即 createRunner
    expect(oldRunner.shutdown).toHaveBeenCalledTimes(1);
    expect(createSpy).not.toHaveBeenCalled();

    // 等旧进程真正退出后，才 createRunner 并发送
    await vi.waitFor(() => {
      expect(newRunner.send).toHaveBeenCalledTimes(1);
    });
    expect(order).toEqual(['old.shutdown', 'old.exited', 'createRunner', 'new.send']);
  });
});
