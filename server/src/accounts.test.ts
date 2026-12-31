// 多账号：共享链接、MCP 三方同步、切换 / 登录流程。全部用临时目录，不碰真实的 ~/.claude。
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loginFacade } from './accounts/managerLoginTestHelper.js';
import { KiroAttempt } from './kiro/loginAttempt.js';
import { discardStagingDirSync } from './accounts/loginStaging.js';
import type { ApiModelMap, UsageInfo } from '@cosyee/shared';
import { AccountService } from './accounts/account-service.js';
import { AccountSnapshotIndex } from './accounts/account-snapshot.js';
import { Scheduler } from './scheduler/engine.js';
import { Accounts, DEFAULT_ID, findLoginUrl, stripAnsi, type AccountsDeps } from './accounts/index.js';
import { readApiConfig, writeApiConfig } from './accounts/api-config.js';
import { accountUseCount, acquireAccountUse, purgeAccount } from './accounts/account-purge.js';
import { DEFAULT_CODEBUDDY_MODEL_MAP } from './codebuddy/anthropic.js';
import { ensureLinks, unlinkShared } from './accounts/links.js';
import { syncMcp } from './accounts/mcp-sync.js';
import { claudeEnv, setClaudeApiResolver } from './claude/bin.js';
import { activeConfigDir, projectsDir, setActiveConfigDir } from './paths.js';
import { SessionStore } from './session/store.js';
import { StateStore } from './workspaces.js';

vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const reject = () => { throw new Error('单测禁止启动真实命令'); };
  const methods = { spawn: reject, exec: reject, execFile: reject, spawnSync: reject, execSync: reject, execFileSync: reject, fork: reject };
  return { ...original, ...methods, default: { ...original, ...methods } };
});

let tmp: string;
let base: string;
let root: string;
const saved: Record<string, string | undefined> = {};
const stores: StateStore[] = [];
const instances: Accounts[] = [];

function openStore(file: string) {
  // 临时目录还包含模拟的账号文件，显式提供旧状态，避免被当作丢失状态文件的安装。
  if (!fs.existsSync(file)) writeJson(file, { accounts: { list: [], active: null, sessions: {} } });
  const store = new StateStore(file, { file: file + '.sqlite' });
  stores.push(store);
  return store;
}

beforeEach(() => {
  vi.stubGlobal('fetch', async () => { throw new Error('单测禁止外网'); });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-acc-'));
  base = path.join(tmp, 'claude');
  root = path.join(tmp, 'accounts');
  fs.mkdirSync(base, { recursive: true });
  for (const k of ['CLAUDE_CONFIG_DIR', 'COSYEE_ACCOUNTS_DIR', 'COSYEE_SUBAGENT_ACCOUNTS_DIR']) saved[k] = process.env[k];
  process.env.CLAUDE_CONFIG_DIR = base;
  process.env.COSYEE_ACCOUNTS_DIR = root;
  process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR = path.join(tmp, 'subagents');
  setActiveConfigDir(null);
});

const logins: ReturnType<typeof loginFacade<'claude'>>[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const h of logins.splice(0)) await h.facade.dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setClaudeApiResolver(null);
  for (const accounts of instances.splice(0)) accounts.dispose();
  for (const store of stores.splice(0)) {
    try { await store.idle(); } finally { store.closeAccounts(); }
  }
  setActiveConfigDir(null);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  if (path.dirname(tmp) !== os.tmpdir() || !path.basename(tmp).startsWith('cosyee-acc-')) throw new Error('测试目录越界');
  fs.rmSync(tmp, { recursive: true, force: true });
});

const writeJson = (f: string, j: unknown) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(j));
};
const readJson = (f: string) => JSON.parse(fs.readFileSync(f, 'utf8'));

function loginFiles(dir: string, uuid: string, name: string, plan = 'pro') {
  writeJson(path.join(dir, '.credentials.json'), { claudeAiOauth: { accessToken: 'a', refreshToken: 'r', subscriptionType: plan } });
  writeJson(path.join(dir, '.claude.json'), { oauthAccount: { accountUuid: uuid, displayName: name, emailAddress: `${name}@x.test` } });
}

describe('links', () => {
  it('共享目录与文件链接到基础目录，私有文件不共享', () => {
    fs.mkdirSync(path.join(base, 'projects', 'p1'), { recursive: true });
    fs.writeFileSync(path.join(base, 'settings.json'), '{"a":1}');
    const dir = path.join(root, 'acc1');
    expect(ensureLinks(base, dir)).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'projects', 'p1'))).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).toBe('{"a":1}');
    // 写账号目录里的共享文件 = 写基础目录
    fs.appendFileSync(path.join(dir, 'history.jsonl'), 'x\n');
    expect(fs.readFileSync(path.join(base, 'history.jsonl'), 'utf8')).toBe('x\n');
    fs.writeFileSync(path.join(dir, '.credentials.json'), 'secret');
    expect(fs.existsSync(path.join(base, '.credentials.json'))).toBe(false);
    // 再调用一次不出错、不变
    expect(ensureLinks(base, dir)).toEqual([]);
  });

  it('链接被换成真实目录 / 文件时合并回基础目录并重新链接', () => {
    const dir = path.join(root, 'acc1');
    ensureLinks(base, dir);
    unlinkShared(dir);
    fs.mkdirSync(path.join(dir, 'skills', 'mine'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'skills', 'mine', 'SKILL.md'), 'hi');
    fs.writeFileSync(path.join(base, 'settings.json'), '{"old":1}');
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(base, 'settings.json'), past, past);
    fs.writeFileSync(path.join(dir, 'settings.json'), '{"new":1}');
    expect(ensureLinks(base, dir)).toEqual([]);
    expect(fs.readFileSync(path.join(base, 'skills', 'mine', 'SKILL.md'), 'utf8')).toBe('hi');
    expect(fs.lstatSync(path.join(dir, 'skills')).isSymbolicLink()).toBe(true);
    expect(readJson(path.join(base, 'settings.json'))).toEqual({ new: 1 });
    expect(fs.readdirSync(base).some((n) => n.startsWith('settings.json.cosyee-bak-'))).toBe(true);
  });

  it('解除链接后删除账号目录不影响基础目录', () => {
    fs.mkdirSync(path.join(base, 'projects', 'p1'), { recursive: true });
    const dir = path.join(root, 'acc1');
    ensureLinks(base, dir);
    expect(unlinkShared(dir)).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
    expect(fs.existsSync(path.join(base, 'projects', 'p1'))).toBe(true);
    expect(fs.existsSync(path.join(base, 'settings.json'))).toBe(true);
  });
});

describe('mcp sync', () => {
  it('第一次只拉；之后账号里的改动推回主文件，主文件的改动拉进账号', () => {
    const master = path.join(tmp, 'master.json');
    const acc = path.join(tmp, 'acc.json');
    const snap = path.join(tmp, 'snap.json');
    writeJson(master, { mcpServers: { a: { command: 'a' } }, projects: { P: { mcpServers: {}, disabledMcpServers: ['x'], lastCost: 1 } }, numStartups: 5 });
    writeJson(acc, { oauthAccount: { displayName: 'B' }, projects: { P: { lastCost: 9, allowedTools: ['local'] } } });
    syncMcp(master, acc, snap);
    let a = readJson(acc);
    expect(a.mcpServers).toEqual({ a: { command: 'a' } });
    expect(a.projects.P.disabledMcpServers).toEqual(['x']);
    expect(a.projects.P.allowedTools).toBeUndefined(); // 第一次以主文件为准
    expect(a.projects.P.lastCost).toBe(9); // 其它字段不动
    expect(a.oauthAccount).toEqual({ displayName: 'B' });

    // 账号期间：禁用了另一个服务器、加了用户级 MCP
    a.projects.P.disabledMcpServers = ['x', 'y'];
    a.mcpServers.b = { command: 'b' };
    writeJson(acc, a);
    // 主文件同时被别处改了另一个项目
    const m0 = readJson(master);
    m0.projects.Q = { hasTrustDialogAccepted: true };
    writeJson(master, m0);
    syncMcp(master, acc, snap);
    const m = readJson(master);
    expect(m.projects.P.disabledMcpServers).toEqual(['x', 'y']);
    expect(m.mcpServers.b).toEqual({ command: 'b' });
    expect(m.numStartups).toBe(5);
    expect(m.oauthAccount).toBeUndefined(); // 登录信息绝不进主文件
    a = readJson(acc);
    expect(a.projects.Q.hasTrustDialogAccepted).toBe(true);
  });

  it('文件不是合法 JSON 时什么都不做', () => {
    const master = path.join(tmp, 'master.json');
    const acc = path.join(tmp, 'acc.json');
    fs.writeFileSync(master, '{bad');
    writeJson(acc, { a: 1 });
    expect(syncMcp(master, acc, path.join(tmp, 'snap.json'))).toBeNull();
    expect(readJson(acc)).toEqual({ a: 1 });
  });
});

class FakeProc extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: string | null = null;
  pid = undefined;
  written = '';
  exit(code: number) {
    this.exitCode = code;
    this.emit('close', code);
  }
  kill() {
    this.exit(1);
    return true;
  }
  constructor() {
    super();
    this.stdin.on('data', (d: Buffer) => (this.written += d.toString()));
  }
}

type UsageReader = (dir?: string | null, signal?: AbortSignal) => Promise<UsageInfo | null>;
function makeAccounts(opts: { unbound?: boolean; running?: number | Record<string, number>; extraDeps?: Partial<AccountsDeps> & { fetchUsage?: UsageReader } } = {}) {
  const { fetchUsage, ...deps } = opts.extraDeps ?? {};
  const store = openStore(path.join(tmp, 'state.json'));
  store.accountDb.seedPlaces([{ key: { family: 'claude', id: 'default' }, place: 'host' }]);
  const sessionStore = new SessionStore({ state: store, enginesFile: path.join(tmp, 'session-engines.json') });
  const events: string[] = [];
  /** 最近一次部分停止的匹配函数 */
  let stopMatch: ((id: string | null) => boolean) | null = null;
  let proc: FakeProc | null = null;
  let env: NodeJS.ProcessEnv | null = null;
  const running = (id?: string) => {
    const r = opts.running ?? 0;
    if (typeof r === 'number') return id === undefined ? r : 0;
    return id === undefined ? Object.values(r).reduce((a, b) => a + b, 0) : (r[id] ?? 0);
  };
  const accounts = new Accounts({
    store,
    running,
    processes: (id) => running(id),
    stop: async (match) => {
      events.push(match ? 'stop-some' : 'stop');
      stopMatch = match ?? null;
    },
    onChanged: (e) => {
      if (e.reset) events.push(`reset:${e.reset}`);
      if (e.notify) events.push(e.notify);
    },
    resolveClaude: () => 'fake-claude',
    fetchCliModels: async () => null,
    runTest: async () => { throw new Error('未注入诊断模拟进程'); },
    spawnLogin: (e) => {
      env = e;
      proc = new FakeProc();
      return proc as unknown as ChildProcess;
    },
    boundAccount: (id) => sessionStore.boundClaudeAccount(id),
    boundClaudeAccountIds: () => sessionStore.boundClaudeAccountIds(),
    ...deps,
  });
  sessionStore.setClaudeAccountChecker((id) => accounts.isAccountAvailable(id));
  instances.push(accounts);
  setClaudeApiResolver((id, dir) => accounts.resolveApi(id, dir));
  accounts.init();
  if (!opts.unbound) accounts.bindQuotaRunner(async (id, generation, signal) => {
    const key = { family: 'claude', id } as const;
    const row = store.accountDb.get(key);
    if (!fetchUsage || !row || row.generation !== generation) return false;
    const info = await fetchUsage(id === DEFAULT_ID ? null : row.dir, signal);
    if (!info || signal?.aborted || accounts.currentUsageGeneration(id) !== generation) return false;
    store.accountDb.write([{ op: 'observe', key, generation, value: { at: info.at, quota: { kind: 'claude', info } } }]);
    return true;
  });
  const h = loginFacade('claude', accounts, store.accountDb);
  logins.push(h);
  const launch = async (accountId?: string, label?: string) => {
    const previous = proc;
    const flow = h.start({ method: 'oauth', accountId, label });
    await vi.waitFor(() => {
      expect(proc, h.facade.getLogin(flow)?.error ?? '等待启动').not.toBe(previous);
    }, { interval: 5 });
    return flow;
  };
  return { store, sessionStore, accounts, events, h, launch, proc: () => proc!, env: () => env!, stopMatch: () => stopMatch };
}

it.each(['fetchCliModels', 'fetchUsage'] as const)('连通性测试取消传到 %s，最后一个等待者离开才停止', async stage => {
  const pending = vi.fn((_dir?: string | null, signal?: AbortSignal) => new Promise<null>(resolve => {
    signal?.addEventListener('abort', () => resolve(null), { once: true });
  }));
  const a = makeAccounts({ extraDeps: { [stage]: pending, runTest: async () => ({ ok: true, ms: 1, model: 'm' }) } });
  const { id } = await addAccount(a, 'test-user', 'Test');
  const first = new AbortController(), second = new AbortController();
  const one = a.accounts.testAccount(id, first.signal);
  const two = a.accounts.testAccount(id, second.signal);
  await vi.waitFor(() => expect(pending).toHaveBeenCalledOnce());
  const signal = pending.mock.calls[0][1];
  first.abort();
  expect(signal?.aborted).toBe(false);
  await expect(one).rejects.toMatchObject({ name: 'AbortError' });
  second.abort();
  await expect(two).rejects.toMatchObject({ name: 'AbortError' });
  expect(signal?.aborted).toBe(true);
});

it('最后一个等待者离开、旧诊断还没收尾时，新请求等它结束后重新测试并成功', async () => {
  let settle!: () => void;
  const fetchCliModels = vi.fn((_dir?: string | null, _signal?: AbortSignal) => Promise.resolve(null))
    .mockImplementationOnce(() => new Promise<null>(r => { settle = () => r(null); }));
  const a = makeAccounts({ extraDeps: { fetchCliModels, runTest: async () => ({ ok: true, ms: 1, model: 'm' }) } });
  const { id } = await addAccount(a, 'test-user', 'Test');
  const first = new AbortController(), quit = new AbortController();
  const one = a.accounts.testAccount(id, first.signal).catch(e => e);
  await vi.waitFor(() => expect(fetchCliModels).toHaveBeenCalledOnce());
  first.abort();
  expect(await one).toMatchObject({ name: 'AbortError' });
  const next = [a.accounts.testAccount(id, new AbortController().signal), a.accounts.testAccount(id)];
  const left = a.accounts.testAccount(id, quit.signal).catch(e => e);
  quit.abort();
  expect(await left).toMatchObject({ name: 'AbortError' });
  expect(fetchCliModels).toHaveBeenCalledOnce();
  settle();
  expect(await Promise.all(next)).toMatchObject([{ ok: true }, { ok: true }]);
  expect(fetchCliModels).toHaveBeenCalledTimes(2);
});

it('首个请求断开，复用测试的第二个请求仍取得成功结果', async () => {
  let finish!: () => void;
  const fetchCliModels = vi.fn(() => new Promise<null>(r => { finish = () => r(null); }));
  const a = makeAccounts({ extraDeps: { fetchCliModels, runTest: async () => ({ ok: true, ms: 1, model: 'm' }) } });
  const { id } = await addAccount(a, 'test-user', 'Test');
  const first = new AbortController();
  const one = a.accounts.testAccount(id, first.signal).catch(() => null);
  const two = a.accounts.testAccount(id);
  first.abort();
  finish();
  await expect(two).resolves.toMatchObject({ ok: true });
  expect(await one).toBeNull();
  expect(fetchCliModels).toHaveBeenCalledOnce();
});

// 用真实执行句柄控制提交时机，服务侧写入和回滚另由 kiro.test 覆盖。
async function kiroAttempt(store: StateStore, id: string, dir: string, label?: string, models?: ApiModelMap, changed = () => {}) {
  const attempt = new KiroAttempt({ kind: 'kiro', mode: 'relogin', flowId: 'test', accountId: id, dir, label,
    route: { place: 'host' }, signal: new AbortController().signal, onWaiting: () => {} }, store.accountDb, changed);
  const end = attempt.prepare(readApiConfig(dir)!.kiro!, () => {}).then(() => attempt.commit(models)).catch(() => {});
  const handle = attempt.handle(end, () => {}, () => null);
  const outcome = await handle.done;
  return { handle, outcome, commit: async () => {
    await outcome.swapCredentials!(() => outcome.commitAccount({ id, dir, label: label ?? '', place: 'host',
      identityHash: outcome.identityHash ?? null, replaces: [] }));
    await outcome.afterCommit?.();
  } };
}

function seedBuddy(store: StateStore, id = 'buddy001') {
  store.accountDb.write([{ op: 'add', directoryPlace: 'host', family: 'codebuddy', account: {
    id, label: '', dir: path.join(tmp, id), createdAt: 1, source: 'browser',
  } }]);
  return id;
}

/** 添加一个已登录的账号，返回 id 和目录 */
async function addAccount(a: ReturnType<typeof makeAccounts>, uuid: string, name: string, label = '') {
  const login = await a.launch(undefined, label);
  const dir = a.env().CLAUDE_CONFIG_DIR!;
  loginFiles(dir, uuid, name);
  a.proc().exit(0);
  return { id: (await a.h.wait(login, 'done')).accountId!, dir };
}

function subscriptionService(a: ReturnType<typeof makeAccounts>, usage: ConstructorParameters<typeof AccountService>[0]['usage']) {
  const db = a.store.accountDb;
  const scheduler = new Scheduler({ now: Date.now });
  const source = { isLoggingIn: () => false, supportsSnapshotRefresh: () => false, refreshSnapshot: async () => false };
  const record = vi.fn();
  const service = new AccountService({ db, scheduler, running: () => 0, occupied: () => false, broadcast: () => {},
    families: () => new AccountSnapshotIndex(db.snapshot()).snapshot().families,
    sources: { claude: a.accounts, agy: source, codex: source, pi: source, codebuddy: source, dsh: source },
    usage, record, balance: async () => null, cleanupKiro: async () => 'retry' });
  service.start();
  return { service, scheduler, record, close: async () => { service.stop(); await scheduler.shutdown(); } };
}

function sessionWindow(at: number): UsageInfo {
  return { at, limits: [{ kind: 'session', percent: 0, severity: 'normal', resetsAt: at + 100_000 }] };
}

describe('Accounts', () => {
  it.each(['停用', '换代', '关闭开关', '关停'])('绑定前开启后%s，不恢复旧计划', async mode => {
    const a = makeAccounts({ unbound: true, extraDeps: { setTimer: vi.fn() } });
    const { id } = await addAccount(a, 'probe', 'Probe');
    a.accounts.setResetProbe(id, true);
    if (mode === '停用') a.store.setAccountDisabled('claude', id, true);
    if (mode === '换代') a.store.accountDb.write([{ op: 'invalidate', key: { family: 'claude', id } }]);
    if (mode === '关闭开关') a.accounts.setResetProbe(id, false);
    if (mode === '关停') a.accounts.dispose();
    const runner = vi.fn(async () => false);
    a.accounts.bindQuotaRunner(runner);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(runner).not.toHaveBeenCalled();
  });

  it('Claude 重置复查合并等待期间取消，不再补采', async () => {
    const a = makeAccounts({ unbound: true });
    const { id } = await addAccount(a, 'probe', 'Probe');
    let alive = true;
    const runner = vi.fn(async () => { alive = false; return false; });
    a.accounts.bindQuotaRunner(runner);
    expect(await a.accounts['refreshUsage'](id, undefined, undefined, () => alive)).toBeNull();
    expect(runner).toHaveBeenCalledOnce();
  });

  it('Claude 重置复查经服务自行采集失败，不重复请求上游', async () => {
    const a = makeAccounts({ unbound: true });
    const { id } = await addAccount(a, 'probe', 'Probe');
    const usage = vi.fn(async () => null);
    const { close } = subscriptionService(a, usage);
    try {
      expect(await a.accounts['refreshUsage'](id, undefined, undefined, () => true)).toBeNull();
      expect(usage).toHaveBeenCalledOnce();
    } finally { await close(); }
  });

  it('服务周期采集被暂停后，共享的即时查询仍完成写库', async () => {
    const a = makeAccounts();
    const { id } = await addAccount(a, 'shared', 'Shared');
    const key = { family: 'claude', id } as const;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const usage = vi.fn(async () => { await gate; return sessionWindow(Date.now()); });
    const { scheduler, service, close } = subscriptionService(a, usage);
    scheduler.start();
    try {
      const jobs = scheduler.snapshot();
      const running = jobs.map(job => scheduler.runNow(job.id));
      await vi.waitFor(() => expect(usage).toHaveBeenCalledOnce());
      const joined = service.collectQuota(key, a.store.accountDb.get(key)!.generation, false);
      for (const job of jobs) scheduler.pause(job.id);
      release();
      expect(await joined).toBe(true);
      await Promise.all(running);
      expect(usage).toHaveBeenCalledOnce();
      expect(a.store.accountDb.get(key)?.observation?.quota.status).toBe('ok');
    } finally { release(); await close(); }
  });

  it('Claude 恢复写库失败只重试当前账号，不阻断其他计划', async () => {
    const timers: (() => void)[] = [];
    const a = makeAccounts({ unbound: true, extraDeps: { setTimer: fn => timers.push(fn), clearTimer: () => {} } });
    const first = await addAccount(a, 'probe1', 'First');
    const second = await addAccount(a, 'probe2', 'Second');
    for (const account of [first, second]) a.accounts.setResetProbe(account.id, true);
    const usage = vi.fn(async () => sessionWindow(Date.now()));
    const db = a.store.accountDb;
    const write = db.write.bind(db);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const spy = vi.spyOn(db, 'write').mockImplementation((changes, ...rest) => {
      if (changes.some(c => c.op === 'observe' && c.key.id === first.id && c.value.resetProbe)) throw Error('private-detail');
      return write(changes, ...rest);
    });
    try {
      const { close } = subscriptionService(a, usage);
      try {
        expect(warn).toHaveBeenCalled();
        expect(JSON.stringify(warn.mock.calls)).not.toContain('private-detail');
        await vi.waitFor(() => expect(usage).toHaveBeenCalledOnce());
        spy.mockRestore();
        timers[0]();
        await vi.waitFor(() => expect(usage).toHaveBeenCalledTimes(2));
      } finally { await close(); }
    } finally { spy.mockRestore(); warn.mockRestore(); a.accounts.dispose(); }
  });

  it('绑定前开启只登记，绑定后恢复一次', async () => {
    const runTest = vi.fn(async () => ({ ok: true, model: 'test', ms: 1 }));
    const a = makeAccounts({ unbound: true, extraDeps: { runTest, setTimer: vi.fn() } });
    const { id } = await addAccount(a, 'probe', 'Probe');
    a.accounts.setResetProbe(id, true);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(runTest).not.toHaveBeenCalled();
    const usage = vi.fn(async () => sessionWindow(Date.now()));
    const { close } = subscriptionService(a, usage);
    try { await vi.waitFor(() => expect(usage).toHaveBeenCalledOnce()); } finally { await close(); }
  });

  it.each([true, false])('取消测试补采只退出自身等待，手动加入 %s', async joined => {
    const a = makeAccounts({ extraDeps: { runTest: async () => ({ ok: true, model: 'test', ms: 1 }) } });
    const { id } = await addAccount(a, 'probe', 'Probe');
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const usage = vi.fn(async () => { await gate; return sessionWindow(Date.now()); });
    const { service, record, close } = subscriptionService(a, usage);
    const caller = new AbortController();
    try {
      const test = a.accounts.testAccount(id, caller.signal).catch(e => e);
      await vi.waitFor(() => expect(usage).toHaveBeenCalledOnce());
      const manual = joined && service.refresh({ family: 'claude', id });
      caller.abort();
      expect(await test).toMatchObject({ name: 'AbortError' });
      finish();
      expect(await manual).toBe(joined);
      await vi.waitFor(() => expect(accountUseCount(a.store.accountDb, { family: 'claude', id }, 'collection')).toBe(0));
      expect(record).toHaveBeenCalledTimes(joined ? 1 : 0);
    } finally { finish(); await close(); }
  });

  it.each(['列表', '重置', '测试'])('%s先发时，列表、重置回读和测试补采共用一次完整查询', async first => {
    const runTest = vi.fn(async () => ({ ok: true, model: 'test', ms: 1 }));
    const a = makeAccounts({ extraDeps: { runTest, setTimer: vi.fn() } });
    const { id } = await addAccount(a, 'probe', 'Probe');
    const key = { family: 'claude', id } as const;
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const usage = vi.fn(async () => { await gate; return sessionWindow(Date.now()); });
    const { service, record, close } = subscriptionService(a, usage);
    try {
      const list = first === '列表' ? service.refresh(key) : undefined;
      const test = first === '测试' ? a.accounts.testAccount(id) : undefined;
      if (first === '重置') a.accounts.setResetProbe(id, true);
      await vi.waitFor(() => expect(usage).toHaveBeenCalledTimes(1));
      if (first !== '重置') a.accounts.setResetProbe(id, true);
      const all = Promise.all([list ?? service.refresh(key), test ?? a.accounts.testAccount(id)]);
      await vi.waitFor(() => expect(runTest).toHaveBeenCalledTimes(1));
      await new Promise<void>(resolve => setImmediate(resolve));
      finish();
      expect(await all).toMatchObject([true, { ok: true }]);
      expect(usage).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledTimes(1);
      expect(a.store.accountDb.get(key)?.observation?.quota.value).toMatchObject({ info: { limits: [{ percent: 0 }] } });
    } finally { finish(); await close(); }
  });

  it('订阅采集入口拒绝同族 Kiro、API 和停用账号，不发官方请求', async () => {
    const a = makeAccounts();
    const { id } = await addAccount(a, 'probe', 'Probe');
    a.store.setAccountDisabled('claude', id, true);
    const api = await a.accounts.saveApi({ baseUrl: '', apiKey: 'mock' });
    const kiro = a.accounts.allocateKiroDir();
    writeApiConfig(kiro.dir, { baseUrl: '', authType: 'apiKey', apiKey: 'mock', kiro: { method: 'builderId', legacyPort: 3002 } });
    a.accounts.commitNewKiro(kiro.id, kiro.dir, 'Legacy', undefined, undefined, 'host');
    const bind = vi.spyOn(a.accounts, 'bindQuotaRunner');
    const usage = vi.fn(async () => null);
    const { close } = subscriptionService(a, usage);
    try {
      const [run] = bind.mock.calls[0];
      for (const target of [id, api, kiro.id]) {
        const row = a.store.accountDb.get({ family: 'claude', id: target })!;
        expect(await run(target, row.generation)).toBe(false);
      }
      expect(usage).not.toHaveBeenCalled();
    } finally { await close(); }
  });

  it.each(['换代', '停用', '删除', '关停', '失败'])('重置回读途中%s不提交迟到额度', async mode => {
    const runTest = vi.fn(async () => ({ ok: false, model: 'test', ms: 1 }));
    const a = makeAccounts({ extraDeps: { setTimer: vi.fn(), runTest } });
    const { id } = await addAccount(a, 'probe', 'Probe');
    const key = { family: 'claude', id } as const;
    const db = a.store.accountDb;
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const usage = vi.fn(async () => { await gate; return mode === '失败' ? null : sessionWindow(Date.now()); });
    const { service, record, close } = subscriptionService(a, usage);
    try {
      a.accounts.setResetProbe(id, true);
      await vi.waitFor(() => expect(usage).toHaveBeenCalledTimes(1));
      if (mode === '换代') db.write([{ op: 'invalidate', key }, { op: 'observe', key, generation: 2,
        value: { at: Date.now(), login: { status: 'loggedIn' } } }]);
      if (mode === '停用') a.store.setAccountDisabled('claude', id, true);
      if (mode === '删除') await a.accounts.remove(id);
      if (mode === '关停') service.stop();
      const before = db.get(key)?.observation?.quota;
      finish();
      await vi.waitFor(() => expect(accountUseCount(db, key, 'collection')).toBe(0));
      expect(record).not.toHaveBeenCalled();
      if (mode === '失败') expect(db.get(key)?.observation?.quota).toMatchObject({ status: 'failed', value: null });
      else {
        expect(db.get(key)?.observation?.quota).toEqual(before);
        expect(runTest).not.toHaveBeenCalled();
      }
    } finally { finish(); await close(); }
  });

  it('重启从数据库恢复真实零窗口，不主动取数；只有局部更新不能冒充重置回读', async () => {
    const a = makeAccounts();
    const { id, dir } = await addAccount(a, 'probe', 'Probe');
    const key = { family: 'claude', id } as const;
    const db = a.store.accountDb;
    const at = Date.now();
    db.write([{ op: 'observe', key, generation: 1, value: { at, login: { status: 'loggedIn' },
      quota: { kind: 'claude', info: sessionWindow(at) } } }]);
    writeJson(path.join(dir, 'cosyee-reset-probe.json'), { enabled: true });
    a.accounts.dispose();
    const fetchUsage = vi.fn(async () => null);
    const runTest = vi.fn(async () => ({ ok: true, model: 'test', ms: 1 }));
    const setTimer = vi.fn();
    const b = makeAccounts({ extraDeps: { fetchUsage, runTest, setTimer, clearTimer: vi.fn() } });
    expect(setTimer).toHaveBeenCalledOnce();
    expect(fetchUsage).not.toHaveBeenCalled();
    expect(runTest).not.toHaveBeenCalled();
    const runner = vi.fn(async () => {
      db.write([{ op: 'observe', key, generation: 1, value: { at: at + 1, partialQuota: true,
        quota: { kind: 'claude', info: sessionWindow(at + 1) } } }]);
      return true;
    });
    b.accounts.bindQuotaRunner(runner);
    const probe = vi.spyOn(b.accounts['resetProbe'], 'noteManualTest');
    expect((await b.accounts.testAccount(id)).ok).toBe(true);
    expect(runner).toHaveBeenCalledOnce();
    expect(probe).toHaveBeenCalledWith(id, expect.objectContaining({ usage: null }));
    expect(db.get(key)?.observation?.quota.fullAt).toBe(at);
  });
  it('续接只返回进行中的独立登录状态，写入回执按需读取旧列表', async () => {
    const a = makeAccounts();
    const { accounts, store } = a;
    const list = vi.spyOn(accounts, 'list');
    const { facade } = a.h;
    expect(facade.listLogins()).toEqual([]);
    const login = await a.launch();
    expect(facade.listLogins()).toMatchObject([{ flowId: login }]);
    a.proc().stdout.write('https://login.test/oauth/authorize?state=mock\n');
    const waiting = await a.h.wait(login, 'waiting');
    expect(waiting.waiting?.url).toBe('https://login.test/oauth/authorize?state=mock');
    waiting.status = 'done';
    expect(facade.getLogin(login)?.status).toBe('waiting');
    await facade.cancelLogin(login);
    expect(facade.listLogins()).toEqual([]);
    const { id } = await addAccount(a, 'test', 'Test');
    expect(facade.listLogins()).toEqual([]);
    const snapshot = vi.spyOn(store.accountDb, 'snapshot');
    const receipt = accounts.setSubagentClaude(id);
    accounts.setResetProbe(id, false);
    expect(await accounts.dedupe()).toEqual({ removed: 0, skipped: 0 });
    expect(list).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
    expect(JSON.parse(JSON.stringify(receipt))).toMatchObject({ list: [{ id }], subagent: { claude: id } });
    expect(receipt.list).toHaveLength(1);
    expect(JSON.parse(JSON.stringify(receipt)).list).toHaveLength(1);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('重置探测开关立即提交目标增量，同毫秒自动状态单调且不改实测时间，旧回执按需生成一次', async () => {
    let now = 1000;
    const runTest = vi.fn(async () => { throw new Error('private-error'); });
    const a = makeAccounts({ extraDeps: {
      now: () => now, runTest, onChanged: () => { throw new Error('private-listener'); },
    } });
    const { accounts, store } = a;
    const { id, dir } = await addAccount(a, 'first', 'First');
    const other = await addAccount(a, 'other', 'Other');
    const db = store.accountDb;
    const key = { family: 'claude' as const, id };
    const observation = () => db.get(key)!.observation!;
    const list = vi.spyOn(accounts, 'list');
    const snapshot = vi.spyOn(db, 'snapshot');
    const reads = vi.spyOn(fs, 'readFileSync');
    const commits: string[][] = [];
    const states: string[] = [];
    const times: number[] = [];
    const unsubscribe = db.subscribe(event => {
      commits.push(event.keys.map(k => k.family + ':' + k.id));
      const sample = observation();
      if (sample.resetProbeAt !== undefined && sample.resetProbeAt !== times.at(-1)) {
        times.push(sample.resetProbeAt);
        states.push(sample.resetProbe!.state);
      }
    });
    now++;
    const before = db.revision;
    const receipt = accounts.setResetProbe(id, true);
    expect(db.revision).toBe(before + 1);
    expect(readJson(path.join(dir, 'cosyee-reset-probe.json')).enabled).toBe(true);
    expect(observation().resetProbe).toMatchObject({ enabled: true, state: 'waiting' });
    accounts.setResetProbe(id, true);
    expect(db.revision).toBe(before + 1);
    await vi.waitFor(() => expect(observation().resetProbe?.state).toBe('warn'));
    expect(states).toEqual(['waiting', 'sending', 'warn']);
    expect(times).toEqual([now, now + 1, now + 2]);
    expect(observation().lastTest?.at).toBe(now);
    expect(JSON.stringify(observation())).not.toMatch(/private-|warning|error/);
    await accounts.observeStatus(id, 1, new AbortController().signal);
    expect(observation().login.checkedAt).toBe(now);
    expect(observation().resetProbeAt).toBe(now + 2);
    accounts.setResetProbe(id, false);
    const disabled = db.revision;
    expect(observation().resetProbe).toMatchObject({ enabled: false, state: 'idle' });
    expect(observation().resetProbeAt).toBe(now + 3);
    accounts.setResetProbe(id, false);
    expect(db.revision).toBe(disabled);
    expect(accounts.runResetProbe(id).state).toBe('sending');
    expect(observation().resetProbe).toMatchObject({ enabled: false, state: 'sending' });
    await vi.waitFor(() => expect(observation().resetProbe?.state).toBe('idle'));
    expect(runTest).toHaveBeenCalledTimes(2);
    expect(commits.every(keys => keys.length === 1 && keys[0] === 'claude:' + id)).toBe(true);
    unsubscribe();
    expect(list).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
    expect(reads.mock.calls.some(([file]) => path.dirname(String(file)) === other.dir)).toBe(false);
    expect(JSON.parse(JSON.stringify(receipt)).list).toHaveLength(2);
    expect(receipt.list).toHaveLength(2);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('重置探测写文件失败不更改投影或启动调度，停用、已移除及关闭后拒绝执行', async () => {
    const fetchUsage = vi.fn(async () => null);
    const a = makeAccounts({ extraDeps: { fetchUsage } });
    const { accounts, store } = a;
    const { id, dir } = await addAccount(a, 'probe', 'Probe');
    const file = path.join(dir, 'cosyee-reset-probe.json');
    fs.mkdirSync(file);
    const revision = store.accountDb.revision;
    for (const enabled of [true, false]) {
      expect(() => accounts.setResetProbe(id, enabled)).toThrow(/^无法保存重置探测开关$/);
    }
    expect(store.accountDb.revision).toBe(revision);
    fs.rmdirSync(file);
    const reject = () => {
      expect(() => accounts.setResetProbe(id, true)).toThrow();
      expect(() => accounts.runResetProbe(id)).toThrow();
      expect(fs.existsSync(file)).toBe(false);
    };
    store.setAccountDisabled('claude', id, true);
    reject();
    await accounts.remove(id);
    reject();
    accounts.dispose();
    reject();
    expect(fetchUsage).not.toHaveBeenCalled();
  });

  it('重置探测等待窗口期间代次失效，不再发测试或覆盖新代状态', async () => {
    let finish!: () => void;
    const fetchUsage = vi.fn(() => new Promise<null>(resolve => { finish = () => resolve(null); }));
    const runTest = vi.fn(async () => { throw new Error('意外启动'); });
    const a = makeAccounts({ extraDeps: { fetchUsage, runTest } });
    const { id } = await addAccount(a, 'probe', 'Probe');
    a.accounts.setResetProbe(id, true);
    expect(fetchUsage).toHaveBeenCalledTimes(1);
    a.store.setAccountDisabled('claude', id, true);
    a.store.setAccountDisabled('claude', id, false);
    a.accounts.setResetProbe(id, false);
    const revision = a.store.accountDb.revision;
    finish();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(runTest).not.toHaveBeenCalled();
    expect(a.store.accountDb.revision).toBe(revision);
    const key = { family: 'claude' as const, id };
    expect(a.store.accountDb.get(key)?.observation?.resetProbe).toMatchObject({ enabled: false, state: 'idle' });
    expect(accountUseCount(a.store.accountDb, key)).toBe(0);
  });

  it('重启只读观测按原文件显示 idle，明确开启的计划由启动恢复，展示不触发探测', async () => {
    let now = 1000;
    const fetchUsage = vi.fn(async () => null);
    const a = makeAccounts({ extraDeps: { now: () => ++now, fetchUsage } });
    const { id, dir } = await addAccount(a, 'probe', 'Probe');
    const key = { family: 'claude' as const, id };
    const db = a.store.accountDb;
    const file = path.join(dir, 'cosyee-reset-probe.json');
    writeJson(file, { enabled: true });
    db.write([{ op: 'observe', key, generation: 1, value: {
      at: ++now, resetProbe: { enabled: true, state: 'checking', window: '5h', checks: 2, nextAt: now + 500 },
    } }]);
    const observe = () => a.accounts.observeStatus(id, 1, new AbortController().signal);
    await observe();
    expect(db.get(key)?.observation?.resetProbe).toEqual({ enabled: true, state: 'idle', window: '5h' });
    const at = db.get(key)?.observation?.resetProbeAt;
    await observe();
    expect(db.get(key)?.observation?.resetProbeAt).toBe(at);
    expect(fetchUsage).not.toHaveBeenCalled();
    a.accounts.dispose();
    const setTimer = vi.fn(() => 1);
    const b = makeAccounts({ extraDeps: {
      now: () => ++now, setTimer, clearTimer: () => {},
      fetchUsage: async () => ({ at: now, limits: [{ kind: 'session', percent: 1, severity: 'normal', resetsAt: now + 100000 }] }),
    } });
    await vi.waitFor(() => expect(setTimer).toHaveBeenCalledTimes(1));
    expect(db.get(key)?.observation?.resetProbe).toMatchObject({ enabled: true, state: 'waiting' });
    b.accounts.dispose();
    fs.rmSync(file);
    const c = makeAccounts({ extraDeps: { now: () => ++now, fetchUsage } });
    expect(c.store.accountDb.get(key)?.observation?.resetProbe).toEqual({ enabled: false, state: 'idle', window: '5h' });
    expect(fetchUsage).not.toHaveBeenCalled();
  });

  it('重启恢复明确开启的本机计划，首次身份采集不会取消新定时器，关库后迟到定时器不执行', async () => {
    loginFiles(base, 'local', 'Local');
    writeJson(path.join(base, 'cosyee-reset-probe.json'), { enabled: true });
    let now = 1000;
    let fire!: () => void;
    const setTimer = vi.fn((fn: () => void) => { fire = fn; return 1; });
    const clearTimer = vi.fn();
    const runTest = vi.fn(async () => { throw new Error('意外启动'); });
    const a = makeAccounts({ extraDeps: {
      now: () => ++now, setTimer, clearTimer, runTest,
      fetchUsage: async () => ({ at: now, limits: [{ kind: 'session', percent: 1, severity: 'normal', resetsAt: now + 100000 }] }),
    } });
    await vi.waitFor(() => expect(setTimer).toHaveBeenCalledTimes(1));
    const key = { family: 'claude' as const, id: DEFAULT_ID };
    const row = () => a.store.accountDb.get(key)!;
    const generation = row().generation;
    const status = row().observation?.resetProbe;
    expect(status).toMatchObject({ enabled: true, state: 'waiting' });
    await a.accounts.observeStatus(DEFAULT_ID, generation, new AbortController().signal);
    expect(row().generation).toBe(generation);
    expect(row().observation?.resetProbe).toEqual(status);
    expect(clearTimer).not.toHaveBeenCalled();
    expect(setTimer).toHaveBeenCalledTimes(1);
    a.store.closeAccounts();
    fire();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(runTest).not.toHaveBeenCalled();
  });

  it('旧官方空地址用 null 查重，显式官方域名独立，省略地址只可用于编辑', async () => {
    const id = 'legacy01';
    const dir = path.join(root, id);
    const apiKey = 'mock-key';
    writeJson(path.join(dir, 'cosyee-api.json'), { baseUrl: null, apiKey });
    writeJson(path.join(tmp, 'state.json'), { accounts: { list: [{ id, dir, label: '', createdAt: 1 }], active: null } });
    const { accounts, store } = makeAccounts();
    const origin = vi.spyOn(store.accountDb, 'byApiOrigin');
    await expect(accounts.saveApi({ apiKey })).rejects.toMatchObject({ status: 400 });
    expect(origin).not.toHaveBeenCalled();
    await expect(accounts.saveApi({ baseUrl: '', apiKey })).rejects.toMatchObject({ status: 409 });
    expect(origin).toHaveBeenLastCalledWith(null);
    const baseUrl = 'https://api.anthropic.com';
    const explicit = await accounts.saveApi({ baseUrl, apiKey });
    expect(origin).toHaveBeenLastCalledWith(baseUrl);
    await expect(accounts.saveApi({ id: explicit, baseUrl: '' })).rejects.toMatchObject({ status: 400 });
    await expect(accounts.saveApi({ id: explicit, baseUrl: '', apiKey })).rejects.toMatchObject({ status: 409 });
    expect(origin).toHaveBeenLastCalledWith(null);
    await accounts.saveApi({ id, apiKey: 'updated' });
    expect(readApiConfig(dir)?.baseUrl).toBe('');
    await expect(accounts.saveApi({ baseUrl: '', apiKey: 'updated' })).rejects.toMatchObject({ status: 409 });
    expect(accounts.resolveApi(explicit, accounts.dirFor(explicit)!)?.baseUrl).toBe(baseUrl);
  });

  it('API 只读同源普通候选，在原址比对完整路径和密钥，停用仍占用而移除后释放', async () => {
    const origin = 'https://gateway.test';
    const baseUrl = origin + '/private-a';
    const apiKey = 'synthetic';
    let idle: string | undefined;
    const a = makeAccounts({ extraDeps: { processes: id => id === idle ? 1 : 0, codebuddyBaseUrl: () => baseUrl } });
    const { accounts, store, events } = a;
    const source = seedBuddy(store);
    const buddy = await accounts.addCodeBuddyMain(source, 'Buddy', apiKey, DEFAULT_CODEBUDDY_MODEL_MAP);
    const kiro = accounts.allocateKiroDir();
    writeApiConfig(kiro.dir, { baseUrl, apiKey, authType: 'apiKey', kiro: { method: 'builderId', credentialId: 1, keyId: 2 } });
    accounts.commitNewKiro(kiro.id, kiro.dir, 'Kiro', undefined, undefined, 'host');
    const other = await accounts.saveApi({ baseUrl: 'https://other.test/private-a', apiKey });
    const unrelated = [accounts.dirFor(other), accounts.dirFor(buddy), kiro.dir];
    const list = vi.spyOn(accounts, 'list');
    const snapshot = vi.spyOn(store.accountDb, 'snapshot');
    const byOrigin = vi.spyOn(store.accountDb, 'byApiOrigin');
    const reads = vi.spyOn(fs, 'readFileSync');
    const first = await accounts.saveApi({ baseUrl, apiKey });
    const second = await accounts.saveApi({ baseUrl: origin + '/private-b', apiKey });
    const third = await accounts.saveApi({ baseUrl, apiKey: 'different' });
    idle = second;
    expect(new Set([first, second, third]).size).toBe(3);
    store.setAccountDisabled('claude', first, true);
    await expect(accounts.saveApi({ id: second, baseUrl: baseUrl + '/', apiKey })).rejects.toMatchObject({ status: 409 });
    expect(events).not.toContain('stop-some');
    await expect(accounts.saveApi({ baseUrl, apiKey })).rejects.toMatchObject({ status: 409 });
    await accounts.saveApi({ id: second, baseUrl: origin + '/private-c', apiKey });
    expect(events).toContain('stop-some');
    expect(byOrigin.mock.calls).toEqual(Array(6).fill([origin]));
    expect(reads.mock.calls.some(([f]) => unrelated.includes(path.dirname(String(f))))).toBe(false);
    expect(list).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
    reads.mockRestore();
    await accounts.remove(first);
    await expect(accounts.saveApi({ baseUrl, apiKey })).resolves.not.toBe(first);
  });

  it('等待停止期间另一连接登记同一 API，两个账号各自保存', async () => {
    const next = { baseUrl: 'https://example.test/alternate', apiKey: 'second' };
    let otherId = '';
    const a = makeAccounts({ extraDeps: { processes: () => 1, stop: async () => {
      otherId = await other.accounts.saveApi(next);
    } } });
    const id = await a.accounts.saveApi({ baseUrl: 'https://example.test/original', apiKey: 'first' });
    const other = makeAccounts();
    await expect(a.accounts.saveApi({ id, ...next })).resolves.toBe(id);
    expect(otherId).not.toBe(id);
    for (const saved of [id, otherId]) {
      expect(readApiConfig(a.store.accountDb.get({ family: 'claude', id: saved })!.dir)).toMatchObject(next);
    }
  });

  it('旧 API 账号省略地址时沿用文件中的完整路径，模型列表及账号列表不回显路径', async () => {
    const id = 'legacy01';
    const dir = path.join(root, id);
    const baseUrl = 'https://proxy.test/private-path/v1';
    writeJson(path.join(dir, 'cosyee-api.json'), { baseUrl, apiKey: 'mock-credential', authType: 'authToken' });
    writeJson(path.join(tmp, 'state.json'), { accounts: { list: [{ id, dir, label: '', createdAt: 1 }], active: null } });
    const { accounts } = makeAccounts();
    const request = vi.fn(async (_url: string, _init: RequestInit) => Response.json({
      data: [{ id: 'test-model' }, { id: baseUrl + '/models' }, { id: 'mock-credential' }],
    }));
    vi.stubGlobal('fetch', request);
    const result = await accounts.modelList({ id });
    expect(result).toEqual({ url: 'https://proxy.test', models: ['test-model'] });
    expect(request).toHaveBeenCalledWith(baseUrl + '/models', expect.objectContaining({
      redirect: 'error', headers: expect.objectContaining({ authorization: 'Bearer mock-credential' }),
    }));
    expect(JSON.stringify([accounts.list(), await accounts.listAsync(), result])).not.toMatch(/private-path|mock-credential/);
    await accounts.saveApi({ id, label: '新备注', apiKey: 'replacement' });
    expect(readApiConfig(dir)).toMatchObject({ baseUrl, authType: 'authToken', apiKey: 'replacement' });
    await accounts.modelList({ id, baseUrl: baseUrl + '/', apiKey: '' });
    expect(request.mock.calls[1]?.[1].headers).toMatchObject({ authorization: 'Bearer replacement' });
  });

  it('新目标不能沿用旧密钥，省略地址只允许编辑原账号', async () => {
    const { accounts, store } = makeAccounts();
    const baseUrl = 'https://proxy.test/private-path';
    const id = await accounts.saveApi({ baseUrl, apiKey: 'original-key' });
    const request = vi.fn(async (_url: string, _init: RequestInit) => Response.json(['test-model']));
    vi.stubGlobal('fetch', request);
    const revision = store.accountDb.revision;
    for (const input of [
      { apiKey: 'provided' }, { baseUrl: null, apiKey: 'provided' },
      { id, baseUrl: '' }, { id, baseUrl: null }, { id, baseUrl: 'https://proxy.test' },
      { id, baseUrl: 'https://proxy.test/another', apiKey: ' ' },
      { id, baseUrl: 'https://elsewhere.test', apiKey: 'bad key' },
      { id, baseUrl: 'https://elsewhere.test', apiKey: '' },
    ]) {
      await expect(accounts.modelList(input)).rejects.toMatchObject({ status: 400 });
      await expect(accounts.saveApi(input)).rejects.toMatchObject({ status: 400 });
    }
    expect(request).not.toHaveBeenCalled();
    expect(store.accountDb.revision).toBe(revision);
    expect(readApiConfig(accounts.dirFor(id))).toMatchObject({ baseUrl, apiKey: 'original-key' });
    await accounts.modelList({ id, baseUrl: 'https://elsewhere.test', apiKey: 'new-key' });
    expect(request.mock.calls[0]?.[1].headers).toMatchObject({ 'x-api-key': 'new-key' });
    expect(JSON.stringify(request.mock.calls)).not.toContain('original-key');
    await accounts.modelList({ baseUrl: '', apiKey: 'provided' });
    expect(request.mock.calls[1]?.[0]).toBe('https://api.anthropic.com/v1/models');
  });

  it('拒绝已移除、其它族、订阅和托管账号，模型请求失败不暴露原始错误', async () => {
    const a = makeAccounts();
    const { accounts, store } = a;
    const id = await accounts.saveApi({ baseUrl: 'https://proxy.test/private', apiKey: 'original-key' });
    const request = vi.fn(async () => { throw new Error('original-key https://proxy.test/private'); });
    vi.stubGlobal('fetch', request);
    await expect(accounts.modelList({ id })).rejects.toMatchObject({ status: 502, message: '拉取模型列表失败' });
    request.mockClear();
    await accounts.remove(id);
    const dir = path.join(tmp, 'other');
    writeApiConfig(dir, { baseUrl: 'https://other.test', apiKey: 'other-key', authType: 'apiKey' });
    store.accountDb.write([{ op: 'add', family: 'codex', account: { id: 'other01', dir, label: '', createdAt: 1 } }]);
    const sub = await addAccount(a, 'u-sub', 'Sub');
    const kiro = accounts.allocateKiroDir();
    writeApiConfig(kiro.dir, {
      baseUrl: 'http://127.0.0.1:3010/path', apiKey: 'internal-key', authType: 'apiKey',
      kiro: { method: 'builderId', credentialId: 1, keyId: 2 },
    });
    accounts.commitNewKiro(kiro.id, kiro.dir, 'Kiro', undefined, undefined, 'host');
    for (const target of [id, 'other01', DEFAULT_ID, sub.id, kiro.id]) {
      await expect(accounts.modelList({ id: target })).rejects.toThrow();
      await expect(accounts.modelList({ id: target, baseUrl: 'https://other.test', apiKey: 'provided' })).rejects.toThrow();
      await expect(accounts.saveApi({ id: target, apiKey: 'provided' })).rejects.toThrow();
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('普通 API 文件暂不可读时保留观测，地址漂移或缺失时拒绝回退到残留订阅', async () => {
    let now = 100;
    const { accounts, sessionStore, store } = makeAccounts({ extraDeps: { now: () => ++now } });
    const id = await accounts.saveApi({ baseUrl: 'https://example.test/private', apiKey: 'fake-value' });
    const key = { family: 'claude' as const, id };
    const row = () => store.accountDb.get(key)!;
    const dir = accounts.dirFor(id)!;
    const file = path.join(dir, 'cosyee-api.json');
    const observe = () => accounts.observeStatus(id, row().generation, new AbortController().signal);
    loginFiles(dir, 'stale', 'Stale');
    sessionStore.bind('s', { engine: 'claude', accountId: id });
    await observe();
    const original = row();
    expect(original.observation?.login.status).toBe('loggedIn');
    fs.writeFileSync(file, '{');
    expect(await observe()).toBe(false);
    expect(row()).toEqual(original);
    writeApiConfig(dir, { baseUrl: 'https://changed.test', apiKey: 'fake-value', authType: 'apiKey' });
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    await expect(accounts.modelList({ id })).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    expect(accounts.resolveApi(id, dir)).toBeNull();
    expect(() => accounts.resolve('s')).toThrow();
    fs.rmSync(file);
    expect(await observe()).toBe(true);
    expect(row().observation?.login.status).toBe('loggedOut');
    expect(JSON.stringify(row())).not.toMatch(/Stale|private|fake-value/);
  });

  it.each(['同步', '异步'])('%s列表拒绝未在 SQL 绑定的 API 文件，不回退到残留订阅', async mode => {
    loginFiles(base, 'local', 'Local');
    const a = makeAccounts();
    const { accounts, store } = a;
    const { id, dir } = await addAccount(a, 'stored', 'Stored');
    const bound = await accounts.saveApi({ baseUrl: 'https://bound.test', apiKey: 'mock-bound' });
    expect(store.accountDb.get({ family: 'claude', id })?.api).toBeUndefined();
    a.sessionStore.bind('session', { engine: 'claude', accountId: id });
    const list = async () => (mode === '同步' ? accounts.list() : await accounts.listAsync()).list;
    const file = path.join(dir, 'cosyee-api.json');
    const boundFile = path.join(accounts.dirFor(bound)!, 'cosyee-api.json');
    const credentials = path.join(dir, '.credentials.json');
    const profile = path.join(dir, '.claude.json');
    const stray = { baseUrl: 'https://unbound.test/private-path', apiKey: 'mock-unbound', authType: 'apiKey' as const };
    writeApiConfig(base, stray);
    writeApiConfig(dir, stray);
    const revision = store.accountDb.revision;
    const sync = vi.spyOn(fs, 'readFileSync');
    const asyncRead = vi.spyOn(fs.promises, 'readFile');
    for (const hasCredentials of [true, false]) {
      if (!hasCredentials) fs.rmSync(credentials);
      sync.mockClear();
      asyncRead.mockClear();
      const entries = await list();
      const reads = [...sync.mock.calls, ...asyncRead.mock.calls].map(([file]) => file);
      const entry = entries.find(e => e.id === id);
      expect(entry).toMatchObject({ loggedIn: false, plan: null, name: null });
      expect(reads.filter(f => f === file)).toHaveLength(1);
      expect(reads.filter(f => f === boundFile)).toHaveLength(1);
      expect(reads.some(f => f === credentials || f === profile)).toBe(false);
      expect(entry).not.toHaveProperty('api');
      expect(entry).not.toHaveProperty('apiTag');
      expect(JSON.stringify(entries)).not.toMatch(/unbound|private-path/);
      const local = entries.find(e => e.id === DEFAULT_ID);
      expect(local).toMatchObject({ loggedIn: true, plan: 'Pro', name: 'Local' });
      expect(local).not.toHaveProperty('api');
      expect(entries.find(e => e.id === bound)).toMatchObject({ loggedIn: true, plan: 'API', api: { authType: 'apiKey' } });
      expect(accounts.validateTarget(id)).toMatchObject({ ok: false, code: 400 });
      expect(accounts.resolveApi(id, dir)).toBeNull();
      expect(() => accounts.resolve('session')).toThrow(/不可用/);
      expect(() => accounts.resolveForFork('session')).toThrow(/不可用/);
    }
    fs.rmSync(file);
    fs.rmSync(profile);
    expect((await list()).find(e => e.id === id)).toMatchObject({ loggedIn: false, plan: null });
    loginFiles(dir, 'stored', 'Stored');
    expect((await list()).find(e => e.id === id)).toMatchObject({ loggedIn: true, plan: 'Pro', name: 'Stored' });
    expect(accounts.resolve('session').id).toBe(id);
    // 与运行时相同，只有能解析的 API 配置才会阻止订阅登录。
    fs.writeFileSync(file, '{');
    expect((await list()).find(e => e.id === id)?.loggedIn).toBe(true);
    expect(accounts.resolve('session').id).toBe(id);
    expect(store.accountDb.revision).toBe(revision);
  });

  it('拉取模型期间账号被移除时不再用原密钥尝试下一端点', async () => {
    const { accounts } = makeAccounts();
    const id = await accounts.saveApi({ baseUrl: 'https://proxy.test/private', apiKey: 'mock-key' });
    const request = vi.fn(async () => {
      await accounts.remove(id);
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', request);
    await expect(accounts.modelList({ id })).rejects.toMatchObject({ status: 409 });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('单账号采集只提交当前代，重登、停用、取消均拦截迟到结果', async () => {
    let now = 1_000;
    const a = makeAccounts({ extraDeps: { now: () => ++now } });
    const { accounts, store } = a;
    const { id, dir } = await addAccount(a, 'u-one', 'One');
    const key = { family: 'claude' as const, id };
    const row = () => store.accountDb.get(key)!;
    const generation = row().generation;
    expect(row().observation?.login.lastLoginAt).toBeTypeOf('number');
    accounts.setLabel(id, '工作');
    accounts.setSubagentClaude(id);
    expect(row()).toMatchObject({ label: '工作', generation });
    expect(store.accountDb.snapshot().delegateDefaults.claude).toBe(id);
    writeJson(path.join(dir, '.credentials.json'), {
      claudeAiOauth: { accessToken: 'private-token', refreshTokenExpiresAt: 123456 },
    });
    const controller = new AbortController();
    const observe = () => accounts.observeStatus(id, generation, controller.signal);
    expect(await observe()).toBe(true);
    expect(row().observation).toMatchObject({
      name: 'One', login: { status: 'loggedIn', expiresAt: 123456 }, resetProbe: { enabled: false },
    });
    expect(JSON.stringify(row())).not.toContain('private-token');
    const revision = store.accountDb.revision;
    const late = observe();
    controller.abort();
    expect(await late).toBe(false);
    await accounts.listAsync();
    expect(store.accountDb.revision).toBe(revision);
    const signal = new AbortController().signal;
    const prior = accounts.observeStatus(id, generation, signal);
    const job = await a.launch(id);
    expect(accounts.isLoggingIn(id)).toBe(true);
    expect(await accounts.observeStatus(id, generation, signal)).toBe(false);
    await expect(accounts.remove(id, { force: true })).rejects.toMatchObject({ status: 409 });
    loginFiles(dir, 'u-one', 'Two');
    a.proc().exit(0);
    expect((await a.h.wait(job, 'done')).accountId).toBe(id);
    expect(accounts.isLoggingIn(id)).toBe(false);
    expect(await prior).toBe(false);
    expect(row()).toMatchObject({ generation: generation + 1, observation: { name: 'Two' } });
    const stale = accounts.observeStatus(id, row().generation, signal);
    store.setAccountDisabled('claude', id, true);
    store.setAccountDisabled('claude', id, false);
    expect(await stale).toBe(false);
    expect(store.accountDb.snapshot().delegateDefaults.claude).toBeUndefined();
  });

  it('订阅采集确认孤立 API 配置时清除旧身份和额度，近期实测不能兜底，移走后恢复', async () => {
    let at = 1000;
    const fetchUsage = vi.fn(async () => null);
    const a = makeAccounts({ extraDeps: { now: () => ++at, fetchUsage } });
    const { accounts, store } = a;
    const { id, dir } = await addAccount(a, 'before-conflict', 'Stored');
    const db = store.accountDb;
    const key = { family: 'claude' as const, id };
    const row = () => db.get(key)!;
    const observe = (generation = row().generation) => accounts.observeStatus(id, generation, new AbortController().signal);
    const file = path.join(dir, 'cosyee-api.json');
    const creds = path.join(dir, '.credentials.json');
    const profile = path.join(dir, '.claude.json');
    const stats = vi.spyOn(fs.promises, 'lstat');
    const reads = vi.spyOn(fs.promises, 'readFile');
    expect(await observe()).toBe(true);
    const initialChecks = stats.mock.calls.filter(([f]) => f === file).length;
    expect(reads.mock.calls.some(([f]) => f === file)).toBe(false);
    const generation = row().generation;
    db.write([{ op: 'observe', key, generation, value: {
      at: ++at, login: { status: 'loggedIn', lastLoginAt: at },
      quota: { kind: 'claude', info: { at, limits: [{ kind: 'session', severity: 'normal', percent: 41, resetsAt: null }] } },
      lastTest: { ok: true, model: 'mock', at, ms: 1 },
    } }]);
    const before = row();
    expect(before.api).toBeUndefined();
    expect(before.identityHash).toBeTruthy();
    expect(before.observation?.lastTest?.ok).toBe(true);
    writeApiConfig(dir, { baseUrl: 'https://unbound.test/private-path', apiKey: 'mock-unbound', authType: 'apiKey' });
    const files = [file, creds, profile];
    const original = files.map(f => fs.readFileSync(f));
    const sync = vi.spyOn(fs, 'readFileSync');
    const revision = db.revision;
    stats.mockClear();
    reads.mockClear();
    db.snapshot();
    expect(stats).not.toHaveBeenCalled();
    expect(reads).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    expect(db.revision).toBe(revision);
    const snapshots = vi.spyOn(db, 'snapshot');
    const list = vi.spyOn(accounts, 'list');
    expect(await observe()).toBe(true);
    expect(db.revision).toBe(revision + 1);
    const conflict = row();
    expect(conflict.observation?.login.status).toBe('loggedOut');
    expect(initialChecks).toBe(1);
    expect(conflict.generation).toBe(generation + 1);
    expect(conflict.api).toBeUndefined();
    expect(conflict.identityHash).toBeUndefined();
    expect(conflict.observation).toMatchObject({
      login: { status: 'loggedOut', lastLoginAt: null }, quota: { value: null, fetchedAt: null },
    });
    expect(conflict.observation?.lastTest).toBeUndefined();
    expect(accounts.currentUsageGeneration(id)).toBeUndefined();
    expect(JSON.stringify(conflict)).not.toMatch(/unbound|private-path/);
    expect(await observe(generation)).toBe(false);
    // 再次观察时已无身份可清，近期实测也不能让冲突账号恢复登录。
    db.write([{ op: 'observe', key, generation: conflict.generation, value: {
      at: ++at, lastTest: { ok: true, model: 'mock', at, ms: 1 },
    } }]);
    expect(row().observation?.lastTest?.ok).toBe(true);
    expect(await observe()).toBe(true);
    expect(row().generation).toBe(conflict.generation);
    expect(row().observation?.login.status).toBe('loggedOut');
    expect(stats.mock.calls.map(([f]) => f === file)).toEqual([true, true]);
    expect(reads.mock.calls.map(([f]) => f === file)).toEqual([true, true]);
    expect(sync.mock.calls.some(([f]) => files.some(path => path === f))).toBe(false);
    expect(files.every((f, i) => fs.readFileSync(f).equals(original[i]))).toBe(true);
    fs.rmSync(file);
    expect(await observe()).toBe(true);
    expect(row().identityHash).toBe(before.identityHash);
    expect(row().generation).toBe(conflict.generation + 1);
    expect(row().observation?.login.status).toBe('loggedIn');
    expect(row().observation?.quota.value).toBeNull();
    expect(fetchUsage).not.toHaveBeenCalled();
    expect(snapshots).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it('订阅采集遇到 API 文件检查失败、链接、目录和读取异常时保留观测，不读订阅凭据', async () => {
    let at = 1000;
    const a = makeAccounts({ extraDeps: { now: () => ++at } });
    const { id, dir } = await addAccount(a, 'unconfirmed', 'Stored');
    const file = path.join(dir, 'cosyee-api.json');
    const db = a.store.accountDb;
    const row = () => db.get({ family: 'claude', id })!;
    const before = row();
    const revision = db.revision;
    const observe = () => a.accounts.observeStatus(id, before.generation, new AbortController().signal);
    const reads = vi.spyOn(fs.promises, 'readFile');
    const stats = vi.spyOn(fs.promises, 'lstat');
    stats.mockRejectedValueOnce(Object.assign(new Error('模拟检查失败'), { code: 'EACCES' }));
    expect(await observe()).toBe(false);
    fs.mkdirSync(file);
    expect(await observe()).toBe(false);
    fs.rmdirSync(file);
    fs.symlinkSync(base, file, 'junction');
    expect(await observe()).toBe(false);
    expect(reads).not.toHaveBeenCalled();
    fs.unlinkSync(file);
    writeApiConfig(dir, { baseUrl: '', apiKey: 'mock', authType: 'apiKey' });
    for (const code of ['EIO', 'ENOENT']) {
      reads.mockRejectedValueOnce(Object.assign(new Error('模拟读取失败'), { code }));
      expect(await observe()).toBe(false);
    }
    fs.writeFileSync(file, '{');
    expect(await observe()).toBe(false);
    expect(reads.mock.calls.map(([f]) => f === file)).toEqual([true, true, true]);
    expect(row()).toEqual(before);
    expect(db.revision).toBe(revision);
  });

  it('订阅采集只检查有效的非本机目标，取消或代次变动不回写冲突', async () => {
    let at = 1000;
    loginFiles(base, 'local', 'Local');
    const a = makeAccounts({ extraDeps: { now: () => ++at } });
    const { accounts, store } = a;
    const { id, dir } = await addAccount(a, 'delayed', 'Stored');
    const api = await accounts.saveApi({ baseUrl: '', apiKey: 'mock-bound' });
    const db = store.accountDb;
    const row = (target: string) => db.get({ family: 'claude', id: target })!;
    const observe = (target: string, generation: number, signal = new AbortController().signal) =>
      accounts.observeStatus(target, generation, signal);
    for (const target of [base, dir]) {
      writeApiConfig(target, { baseUrl: '', apiKey: 'mock-unbound', authType: 'apiKey' });
    }
    const stats = vi.spyOn(fs.promises, 'lstat');
    await observe(DEFAULT_ID, row(DEFAULT_ID).generation);
    await observe(api, row(api).generation);
    expect(row(DEFAULT_ID).observation?.login.status).toBe('loggedIn');
    expect(row(api).observation?.login.status).toBe('loggedIn');
    const before = row(id);
    const revision = db.revision;
    expect(await observe('missing', 1)).toBe(false);
    expect(await observe(id, before.generation + 1)).toBe(false);
    expect(stats).not.toHaveBeenCalled();
    const reads = vi.spyOn(fs.promises, 'readFile');
    const controller = new AbortController();
    const cancelled = observe(id, before.generation, controller.signal);
    controller.abort();
    expect(await cancelled).toBe(false);
    expect(db.revision).toBe(revision);
    const stale = observe(id, before.generation);
    store.setAccountDisabled('claude', id, true);
    store.setAccountDisabled('claude', id, false);
    const current = row(id);
    expect(await stale).toBe(false);
    expect(row(id)).toEqual(current);
    expect(current.identityHash).toBe(before.identityHash);
    expect(current.observation).toEqual(before.observation);
    expect(stats.mock.calls.map(([f]) => f === path.join(dir, 'cosyee-api.json'))).toEqual([true, true]);
    expect(reads).not.toHaveBeenCalled();
  });

  it('不能从本机联网时：测试、重置探测、重新登录和拉模型都报原因且不发请求，新增账号不受影响', async () => {
    let blocked: string | undefined;
    const runTest = vi.fn(async () => ({ ok: true, model: 'claude-haiku-4-5', ms: 10, reply: 'ok' }));
    const a = makeAccounts({ extraDeps: { runTest, hostBlocked: () => blocked } });
    const { id } = await addAccount(a, 'gate-1', 'Gate');
    const api = await a.accounts.saveApi({ baseUrl: 'https://proxy.test', apiKey: 'mock-key' });
    const request = vi.fn(async () => Response.json({ data: [{ id: 'm1' }] }));
    vi.stubGlobal('fetch', request);
    blocked = '这个账号选了节点';
    const login = a.proc();
    const denied = { status: 409, message: blocked };
    await expect(a.accounts.testAccount(id)).rejects.toMatchObject(denied);
    await expect(a.accounts.modelList({ id: api })).rejects.toMatchObject(denied);
    expect(() => a.accounts.runResetProbe(id)).toThrow(blocked);
    expect(() => a.accounts.setResetProbe(id, true)).toThrow(blocked);
    a.accounts.setResetProbe(id, false);
    expect((await a.h.wait(a.h.start({ accountId: id }), 'failed')).error).toBe(blocked);
    expect(a.proc()).toBe(login);
    expect(runTest).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    await addAccount(a, 'gate-2', 'Other');
    expect(await a.accounts.modelList({ baseUrl: 'https://proxy.test', apiKey: 'mock-key' })).toMatchObject({ models: ['m1'] });
    blocked = undefined;
    expect((await a.accounts.testAccount(id)).ok).toBe(true);
    expect(await a.accounts.modelList({ id: api })).toMatchObject({ models: ['m1'] });
  });

  it('实测成功优先于瞬时凭据缺失，不保存回复和原始错误', async () => {
    let at = 1_000;
    const a = makeAccounts({ extraDeps: {
      now: () => ++at,
      resolveClaude: () => 'fake-claude',
      fetchCliModels: async () => null, fetchUsage: async () => null,
      runTest: async () => ({ ok: true, model: 'claude-haiku-4-5', ms: 10, reply: 'private-reply' }),
    } });
    const { id, dir } = await addAccount(a, 'verified', 'Verified');
    const row = () => a.store.accountDb.get({ family: 'claude', id })!;
    expect((await a.accounts.testAccount(id)).ok).toBe(true);
    fs.rmSync(path.join(dir, '.credentials.json'));
    await a.accounts.observeStatus(id, row().generation, new AbortController().signal);
    expect(row().observation).toMatchObject({ login: { status: 'loggedIn' }, lastTest: { ok: true } });
    expect(JSON.stringify(row())).not.toContain('private-reply');
  });

  it('重登途中停用时恢复旧凭据，不能把迟到登录提交给新代次', async () => {
    const a = makeAccounts();
    const { id, dir } = await addAccount(a, 'original', 'Original');
    const job = await a.launch(id);
    loginFiles(dir, 'replacement', 'Replacement');
    a.store.setAccountDisabled('claude', id, true);
    const revision = a.store.accountDb.revision;
    a.proc().exit(0);
    await a.h.wait(job, 'failed');
    expect(a.store.accountDb.revision).toBe(revision);
    expect(readJson(path.join(dir, '.claude.json')).oauthAccount.displayName).toBe('Original');
  });

  it.each(['非零退出', '子进程错误', '取消', '超时', '关闭', '未登录', '登记失败', '写入截断'])(
    '重登部分写入后%s，恢复原登录并保留并发配置', async reason => {
      if (reason === '超时') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const a = makeAccounts();
      const { id, dir } = await addAccount(a, 'before', 'Before');
      const key = { family: 'claude' as const, id };
      const db = a.store.accountDb;
      const before = db.get(key);
      const cred = path.join(dir, '.credentials.json');
      const meta = path.join(dir, '.claude.json');
      const job = await a.launch(id);
      writeJson(cred, { keep: 2, ...(reason === '未登录' ? {} : { claudeAiOauth: { accessToken: 'replacement' } }) });
      writeJson(meta, { keep: 3, oauthAccount: { accountUuid: reason === '登记失败' ? 'before' : 'replacement' } });
      if (reason === '写入截断') fs.writeFileSync(cred, '{');
      if (reason === '登记失败') vi.spyOn(db, 'write').mockImplementationOnce(() => { throw new Error('private-error'); });
      if (reason === '关闭') a.accounts.dispose();
      else if (reason === '取消') await a.h.facade.cancelLogin(job);
      else if (reason === '超时') vi.advanceTimersByTime(600_001);
      else if (reason === '子进程错误') a.proc().emit('error', new Error('private-error'));
      else a.proc().exit(reason === '非零退出' ? 1 : 0);
      const result = await a.h.wait(job, 'failed');
      expect(result.status).toBe('failed');
      expect(result.error).not.toMatch(/private-error|replacement/);
      if (reason === '登记失败') expect(result.error).toBe('账号登记失败');
      expect(readJson(cred).claudeAiOauth.accessToken).toBe('a');
      if (reason !== '写入截断') expect(readJson(cred).keep).toBe(2);
      expect(readJson(meta)).toMatchObject({ keep: 3, oauthAccount: { displayName: 'Before' } });
      expect(db.get(key)).toEqual(before);
      expect(accountUseCount(db, key)).toBe(0);
    },
  );

  it('备份无法读取时不启动，恢复失败明确脱敏且独立恢复另一份文件', async () => {
    const a = makeAccounts();
    const { id, dir } = await addAccount(a, 'first', 'First');
    const first = a.proc();
    const meta = path.join(dir, '.claude.json');
    const cred = path.join(dir, '.credentials.json');
    fs.writeFileSync(meta, '{');
    expect((await a.h.wait(a.h.start({ accountId: id }), 'failed')).error).toBe('无法备份原登录状态');
    expect(a.proc()).toBe(first);
    loginFiles(dir, 'first', 'First');
    const job = await a.launch(id);
    fs.rmSync(cred);
    fs.mkdirSync(cred);
    writeJson(meta, { oauthAccount: { accountUuid: 'replacement' } });
    a.proc().exit(1);
    expect((await a.h.wait(job, 'failed')).error).toBe('登录失败，恢复原登录状态失败');
    expect(readJson(meta).oauthAccount.displayName).toBe('First');
  });

  it('关闭后数据库先释放，进程随后关闭仍恢复登录并释放跨经理占用', async () => {
    const a = makeAccounts();
    const { id, dir } = await addAccount(a, 'old', 'Old');
    const b = makeAccounts();
    const job = await a.launch(id);
    a.proc().kill = () => true;
    a.accounts.dispose();
    await a.store.idle();
    a.store.closeAccounts();
    loginFiles(dir, 'late', 'Late');
    a.proc().exit(0);
    await a.h.wait(job, 'failed');
    expect(readJson(path.join(dir, '.claude.json')).oauthAccount.displayName).toBe('Old');
    expect(b.accounts.isLoggingIn(id)).toBe(false);
    expect(accountUseCount(b.store.accountDb, { family: 'claude', id })).toBe(0);
  });

  it('启动抛错和模拟钥匙串失败都不覆盖旧登录，钥匙串非登录字段保留', async () => {
    loginFiles(base, 'old', 'Old');
    let data = JSON.stringify({ claudeAiOauth: { accessToken: 'original' }, other: 1 });
    const read = vi.fn(() => data);
    const spawnLogin = vi.fn(() => {
      data = JSON.stringify({ claudeAiOauth: { accessToken: 'replacement' }, other: 2 });
      loginFiles(base, 'new', 'New');
      throw new Error('private-error');
    });
    const { h, store } = makeAccounts({ extraDeps: {
      spawnLogin, subagentSpace: { platform: 'darwin', keychain: { read, write: (_service, value) => { data = value; } } },
    } });
    expect(read).not.toHaveBeenCalled();
    expect((await h.wait(h.start({ accountId: DEFAULT_ID }), 'failed')).error).toBe('无法启动 Claude 登录');
    expect(JSON.parse(data)).toEqual({ claudeAiOauth: { accessToken: 'original' }, other: 2 });
    expect(readJson(path.join(base, '.claude.json')).oauthAccount.displayName).toBe('Old');
    read.mockImplementationOnce(() => { throw new Error('private-error'); });
    expect((await h.wait(h.start({ accountId: DEFAULT_ID }), 'failed')).error).toBe('无法备份原登录状态');
    expect(spawnLogin).toHaveBeenCalledTimes(1);
    expect(accountUseCount(store.accountDb, { family: 'claude', id: DEFAULT_ID })).toBe(0);
  });

  it.each(['历史绑定', '运行中', '进程占用', '读取抛错', '失败', '取消'])('新登录目录保护：%s，流程结束和启动清理一致', async mode => {
    const running: Record<string, number> = {};
    let processId: string | undefined;
    const processes = (id?: string | null) => Number(!!id && id === processId);
    const a = makeAccounts({ running, extraDeps: { processes } });
    const { h } = a;
    const flow = await a.launch();
    const dir = a.env().CLAUDE_CONFIG_DIR!;
    const id = path.basename(dir);
    if (mode === '历史绑定') a.store.state.accounts.sessions.history = id;
    if (mode === '运行中') running[id] = 1;
    if (mode === '进程占用') processId = id;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    if (mode === '读取抛错') vi.spyOn(a.sessionStore, 'boundClaudeAccountIds').mockImplementation(() => { throw new Error('private-error'); });
    loginFiles(dir, 'new', 'New');
    const file = path.join(dir, '.claude.json');
    const original = fs.readFileSync(file);
    if (mode === '取消') await h.facade.cancelLogin(flow);
    else a.proc().exit(mode === '失败' || mode === '读取抛错' ? 1 : 0);
    await h.wait(flow, 'failed');
    await h.facade.dispose();
    expect(a.store.accountDb.get({ family: 'claude', id })).toBeUndefined();
    const verify = () => {
      if (mode === '失败' || mode === '取消') expect(fs.existsSync(dir)).toBe(false);
      else {
        expect(fs.existsSync(dir)).toBe(true);
        expect(fs.readFileSync(file).equals(original)).toBe(true);
      }
    };
    verify();
    a.accounts.dispose();
    const restarted = new Accounts({ store: a.store, processes, running: key => key ? running[key] ?? 0 : 0,
      boundClaudeAccountIds: () => a.sessionStore.boundClaudeAccountIds(), stop: async () => {}, onChanged: () => {} });
    instances.push(restarted);
    restarted.init();
    verify();
    if (mode === '读取抛错') {
      expect(warn).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('private-error');
    }
  });

  it('原登录字段和文件缺失时，撤销新字段并保留新增非登录设置', async () => {
    const a = makeAccounts();
    const { id, dir } = await addAccount(a, 'first', 'First');
    const meta = path.join(dir, '.claude.json');
    const cred = path.join(dir, '.credentials.json');
    fs.rmSync(cred);
    writeJson(meta, { setting: 1 });
    const job = await a.launch(id);
    loginFiles(dir, 'other', 'Other');
    writeJson(meta, { ...readJson(meta), setting: 2 });
    await a.h.facade.cancelLogin(job);
    expect(fs.existsSync(cred)).toBe(false);
    expect(readJson(meta)).toEqual({ setting: 2 });
  });

  it.each(['已取消', '登录超时'])('%s 立即停止续接，延迟关闭期间仍独占并恢复原登录', async reason => {
    const a = makeAccounts();
    const { id, dir } = await addAccount(a, 'original', 'Original');
    const key = { family: 'claude' as const, id };
    const db = a.store.accountDb;
    const before = db.get(key);
    if (reason === '登录超时') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const flow = await a.launch(id);
    const p = a.proc();
    p.kill = () => true;
    p.stdout.write('https://login.test/oauth/authorize?state=waiting\n');
    await a.h.wait(flow, 'waiting');
    const cancel = reason === '已取消' ? a.h.facade.cancelLogin(flow) : undefined;
    if (!cancel) vi.advanceTimersByTime(600_001);
    const canResume = a.h.facade.getLogin(flow)?.waiting !== undefined;
    const showsPrompt = a.h.facade.listLogins().some(item => item.flowId === flow && item.hasWaitingPrompt);
    await expect(a.h.facade.submitLoginCode(flow, 'late')).rejects.toThrow();
    await expect(a.accounts.beginClaudeLogin({ kind: 'claude', route: { place: 'host' }, mode: 'add', flowId: 'late',
      accountId: 'late', dir, signal: new AbortController().signal, onWaiting() {} })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(() => a.h.start({ accountId: id })).toThrow();
    expect(a.accounts.isLoggingIn(id)).toBe(true);
    expect(accountUseCount(db, key, 'operation')).toBe(1);
    await expect(a.accounts.remove(id, { force: true })).rejects.toMatchObject({ status: 409 });
    p.stderr.write('https://login.test/oauth/authorize?state=late\n');
    p.emit('error', new Error('private-error'));
    expect(a.h.facade.getLogin(flow)?.waiting?.url?.includes('state=late') ?? false).toBe(false);
    loginFiles(dir, 'late', 'Late');
    p.exit(0);
    await cancel;
    const failed = await a.h.wait(flow, 'failed');
    expect({ canResume, showsPrompt }).toEqual({ canResume: false, showsPrompt: false });
    expect(failed.error).toContain(reason);
    expect(failed.targetAccountId).toBe(id);
    expect(failed.waiting).toBeUndefined();
    expect(a.h.facade.listLogins()).toEqual([]);
    expect(a.accounts.isLoggingIn(id)).toBe(false);
    expect(accountUseCount(db, key, 'operation')).toBe(0);
    expect(db.get(key)).toEqual(before);
    expect(readJson(path.join(dir, '.claude.json')).oauthAccount.displayName).toBe('Original');
  });

  it('取消后等实际关闭再恢复，跨经理阻止重登，旧回调不污染成功的新代次', async () => {
    const a = makeAccounts();
    const { id, dir } = await addAccount(a, 'first', 'First');
    const other = makeAccounts();
    const job = await a.launch(id);
    const p = a.proc();
    p.kill = () => true;
    const cancel = a.h.facade.cancelLogin(job);
    expect(other.accounts.isLoggingIn(id)).toBe(true);
    await expect(other.accounts.beginClaudeLogin({ kind: 'claude', route: { place: 'host' }, mode: 'relogin', flowId: 'other',
      accountId: id, dir, signal: new AbortController().signal, onWaiting() {} })).rejects.toThrow();
    await expect(other.accounts.remove(id)).rejects.toMatchObject({ status: 409 });
    loginFiles(dir, 'late', 'Late');
    p.exit(0);
    expect(readJson(path.join(dir, '.claude.json')).oauthAccount.displayName).toBe('First');
    await cancel;
    const next = await other.launch(id);
    loginFiles(dir, 'first', 'Second');
    other.proc().exit(0);
    expect((await other.h.wait(next, 'done')).accountId).toBe(id);
    p.exit(1);
    expect(readJson(path.join(dir, '.claude.json')).oauthAccount.displayName).toBe('Second');
    expect(a.store.accountDb.get({ family: 'claude', id })?.generation).toBe(2);
  });

  it('停用账号只允许手动诊断，跨经理占用覆盖网络以及测试过程', async () => {
    let finishTest!: () => void;
    const runTest = vi.fn(() => new Promise<{ ok: boolean; model: string; ms: number; reply: string }>(resolve => {
      finishTest = () => resolve({ ok: true, model: 'claude-haiku-4-5', ms: 10, reply: 'ok' });
    }));
    let finish!: () => void;
    const fetchUsage = vi.fn(() => new Promise<null>(resolve => { finish = () => resolve(null); }));
    const a = makeAccounts({ extraDeps: { runTest, fetchUsage } });
    const { id } = await addAccount(a, 'diag', 'Diag');
    const key = { family: 'claude' as const, id };
    a.store.setAccountDisabled('claude', id, true);
    const b = makeAccounts();
    const db = b.store.accountDb;
    expect(acquireAccountUse(db, key)).toBeNull();
    const test = a.accounts.testAccount(id);
    const duplicate = a.accounts.testAccount(id);
    await vi.waitFor(() => expect(runTest).toHaveBeenCalledTimes(1));
    expect(accountUseCount(db, key, 'operation')).toBe(1);
    finishTest();
    await vi.waitFor(() => expect(fetchUsage).toHaveBeenCalledTimes(1));
    await expect(b.accounts.remove(id)).rejects.toMatchObject({ status: 409 });
    finish();
    expect((await test).ok).toBe(true);
    expect((await duplicate).ok).toBe(true);
    expect(accountUseCount(db, key)).toBe(0);
    b.store.setAccountDisabled('claude', id, false);
    const collection = acquireAccountUse(db, key, 'collection')!;
    try {
      expect(collection).toBeTruthy();
      await b.accounts.remove(id);
      await expect(a.accounts.testAccount(id)).rejects.toThrow();
    } finally { collection.release(); }
    expect(accountUseCount(db, key)).toBe(0);
  });

  it('诊断早期失败释放占用，旧代次测试结束不发布原错或回写新观测', async () => {
    let rejectTest!: (e: Error) => void;
    const runTest = vi.fn(() => new Promise<never>((_r, reject) => { rejectTest = reject; }));
    const a = makeAccounts({ extraDeps: { runTest } });
    const { id, dir } = await addAccount(a, 'diag', 'Diag');
    const key = { family: 'claude' as const, id };
    const db = a.store.accountDb;
    fs.rmSync(path.join(dir, '.credentials.json'));
    await expect(a.accounts.testAccount(id)).rejects.toThrow();
    expect(accountUseCount(db, key)).toBe(0);
    loginFiles(dir, 'diag', 'Diag');
    const pending = a.accounts.testAccount(id);
    await vi.waitFor(() => expect(runTest).toHaveBeenCalledTimes(1));
    db.write([{ op: 'invalidate', key }]);
    rejectTest(new Error('private-error'));
    expect((await pending).error).toBe('Claude 连通性测试失败');
    expect(db.get(key)?.observation?.lastTest).toBeUndefined();
    expect(accountUseCount(db, key)).toBe(0);
  });

  it('CodeBuddy 来源绑定不能被文件改写，主账号墓碑仍保护来源', async () => {
    const { store, accounts } = makeAccounts({ extraDeps: {
      codebuddyBaseUrl: () => 'http://127.0.0.1:1234/codebuddy',
      codebuddyInfo: () => ({ name: 'Buddy', loggedIn: true }),
    } });
    const source = 'buddy001';
    store.accountDb.write([{ op: 'add', directoryPlace: 'host', family: 'codebuddy', account: {
      id: source, label: '', dir: path.join(tmp, 'buddy'), createdAt: 1, source: 'browser',
    } }]);
    const id = await accounts.addCodeBuddyMain(source, '', 'gateway-key', DEFAULT_CODEBUDDY_MODEL_MAP);
    const dir = accounts.dirFor(id)!;
    const cfg = readApiConfig(dir)!;
    writeApiConfig(dir, { ...cfg, codebuddy: { accountId: 'buddy002' } });
    expect(accounts.resolveApi(id, dir)).toBeNull();
    expect(accounts.codebuddyMainAccounts()).toEqual([]);
    expect(accounts.validateTarget(id).ok).toBe(false);
    writeApiConfig(dir, cfg);
    await accounts.remove(id);
    expect(store.accountDb.hasCodeBuddyReference(source)).toBe(true);
    expect(store.accountDb.get({ family: 'claude', id })?.api?.codebuddyAccountId).toBe(source);
  });

  it('已有桥接引用的 CodeBuddy 来源转为虚拟机后不再列出，也不同步网关地址', async () => {
    let gateway = 'http://127.0.0.1:3000/mock';
    const { accounts, store } = makeAccounts({ extraDeps: { codebuddyBaseUrl: () => gateway } });
    const id = seedBuddy(store);
    const main = await accounts.addCodeBuddyMain(id, 'Buddy', 'mock', DEFAULT_CODEBUDDY_MODEL_MAP);
    const dir = accounts.dirFor(main)!;
    const original = gateway;
    expect(accounts.codebuddyMainAccounts()).toEqual([{ id: main, dir }]);
    store.accountDb.write([{ op: 'place', key: { family: 'codebuddy', id }, place: 'vm' }]);
    expect(store.accountDb.hasCodeBuddyReference(id)).toBe(true);
    gateway = 'http://127.0.0.1:3001/changed';
    accounts.syncCodeBuddyBaseUrl(dir);
    expect.soft(readApiConfig(dir)?.baseUrl).toBe(original);
    expect(accounts.codebuddyMainAccounts()).toEqual([]);
  });

  it('虚拟机 CodeBuddy 来源不能绑定到本机桥接主账号', async () => {
    const { accounts, store } = makeAccounts({ extraDeps: { codebuddyBaseUrl: () => 'http://127.0.0.1:1/codebuddy' } });
    const id = seedBuddy(store);
    store.accountDb.write([{ op: 'place', key: { family: 'codebuddy', id }, place: 'vm' }]);
    await expect(accounts.addCodeBuddyMain(id, '', 'synthetic', DEFAULT_CODEBUDDY_MODEL_MAP)).rejects.toThrow('来源账号不可用');
    const main = accounts.allocateKiroDir();
    writeApiConfig(main.dir, { baseUrl: '', apiKey: 'synthetic', authType: 'apiKey', codebuddy: { accountId: id } });
    expect(() => accounts.commitNewKiro(main.id, main.dir, 'direct')).toThrow('来源账号不可用');
    expect(store.accountDb.hasCodeBuddyReference(id)).toBe(false);
  });

  it('来源在排队和提交之间失效时拒绝登记，不能借同 ID 的其他族', async () => {
    const a = makeAccounts({ extraDeps: { codebuddyBaseUrl: () => 'http://127.0.0.1:1/codebuddy' } });
    const { store, accounts } = a;
    const source = seedBuddy(store);
    const add = () => accounts.addCodeBuddyMain(source, '', 'fake-key', DEFAULT_CODEBUDDY_MODEL_MAP);
    const pending = add();
    store.setAccountDisabled('codebuddy', source, true);
    await expect(pending).rejects.toThrow();
    store.setAccountDisabled('codebuddy', source, false);
    const { id, dir } = accounts.allocateKiroDir();
    writeApiConfig(dir, { baseUrl: '', apiKey: 'fake-key', authType: 'apiKey', codebuddy: { accountId: source } });
    store.accountDb.write([{ op: 'remove', key: { family: 'codebuddy', id: source }, at: Date.now() },
      { op: 'add', family: 'codex', account: { id: source, dir: path.join(tmp, 'other'), label: '', createdAt: 2 } }]);
    expect(() => accounts.commitNewKiro(id, dir, 'direct')).toThrow();
    await expect(add()).rejects.toThrow();
    expect(store.accountDb.hasCodeBuddyReference(source)).toBe(false);
  });

  it('CodeBuddy 登记前再次验证来源代次，回调期间停用再启用也拒绝', async () => {
    const a = makeAccounts({ extraDeps: {
      codebuddyBaseUrl: () => 'http://127.0.0.1:1/codebuddy',
      codebuddyInfo: id => {
        a.store.setAccountDisabled('codebuddy', id, true);
        a.store.setAccountDisabled('codebuddy', id, false);
        return { name: 'Buddy', loggedIn: true };
      },
    } });
    const id = seedBuddy(a.store);
    await expect(a.accounts.addCodeBuddyMain(id, '', 'fake-key', DEFAULT_CODEBUDDY_MODEL_MAP)).rejects.toThrow();
    expect(a.store.accountDb.hasCodeBuddyReference(id)).toBe(false);
  });

  it('Kiro 配置观测复用唯一的目标读取，区分新版和旧版，SQL 未变时仍可播种', async () => {
    const noteKiroConfig = vi.fn<NonNullable<AccountsDeps['noteKiroConfig']>>();
    const kiroState = vi.fn(() => { throw new Error('不应查询服务状态'); });
    const fetchUsage = vi.fn(async () => null);
    const resolveClaude = vi.fn(() => null);
    const { accounts, store } = makeAccounts({ extraDeps: {
      now: () => 1000, noteKiroConfig, kiroState, fetchUsage, resolveClaude,
    } });
    const current = accounts.allocateKiroDir();
    const legacy = accounts.allocateKiroDir();
    const cfg = { baseUrl: 'http://127.0.0.1:3001/mock', authType: 'apiKey' as const, apiKey: 'mock' };
    writeApiConfig(current.dir, { ...cfg, kiro: { method: 'builderId', credentialId: 1, keyId: 2, email: 'demo@x.test' } });
    writeApiConfig(legacy.dir, { ...cfg, kiro: { method: 'builderId', legacyPort: 3002 } });
    accounts.commitNewKiro(current.id, current.dir, 'Current', { fallback: 'test-model' }, undefined, 'host');
    accounts.commitNewKiro(legacy.id, legacy.dir, 'Legacy', undefined, undefined, 'host');
    const apiId = await accounts.saveApi({ baseUrl: '', apiKey: 'mock' });
    const db = store.accountDb;
    const key = { family: 'claude' as const, id: current.id };
    db.write([{ op: 'observe', key, generation: 1, value: {
      at: 900, quota: { kind: 'kiro', info: { subscription: 'test', used: 1, limit: 5, resetsAt: null } },
    } }]);
    const before = db.get(key)!;
    expect(before.observation?.quota.value).toMatchObject({ kind: 'kiro' });
    expect(before.api).toMatchObject({ kiroEmail: 'demo@x.test', models: { fallback: 'test-model' } });
    const snapshot = vi.spyOn(db, 'snapshot');
    const list = vi.spyOn(accounts, 'list');
    const sync = vi.spyOn(fs, 'readFileSync');
    const reads = vi.spyOn(fs.promises, 'readFile');
    const observe = (id: string) => accounts.observeStatus(id, 1, new AbortController().signal);
    expect(await observe(current.id)).toBe(true);
    const revision = db.revision;
    expect(await observe(current.id)).toBe(false);
    expect(db.revision).toBe(revision);
    expect(await observe(legacy.id)).toBe(true);
    const expected = [current, current, legacy];
    expect(reads).toHaveBeenCalledTimes(expected.length);
    expect(expected.map(({ dir }, i) => reads.mock.calls[i]?.[0] === path.join(dir, 'cosyee-api.json')))
      .toEqual([true, true, true]);
    expect(sync.mock.calls.some(([file]) => path.basename(String(file)) === 'cosyee-api.json')).toBe(false);
    await observe(apiId);
    expect(noteKiroConfig.mock.calls.map(([id, dir, generation, old], i) =>
      [id === expected[i]?.id, dir === expected[i]?.dir, generation, old])).toEqual([
      [true, true, 1, false], [true, true, 1, false], [true, true, 1, true],
    ]);
    expect(db.get(key)?.observation?.login.status).toBe('loggedIn');
    expect(db.get(key)?.observation?.quota).toEqual(before.observation?.quota);
    expect(db.get(key)?.api).toEqual(before.api);
    expect(list).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
    expect(kiroState).not.toHaveBeenCalled();
    expect(fetchUsage).not.toHaveBeenCalled();
    expect(resolveClaude).not.toHaveBeenCalled();
  });

  it('Kiro 配置观测仅在确认缺失或来源失效时通知 undefined，临时读错保留原观测', async () => {
    let at = 1000;
    const noteKiroConfig = vi.fn<NonNullable<AccountsDeps['noteKiroConfig']>>();
    const { accounts, store } = makeAccounts({ extraDeps: { now: () => ++at, noteKiroConfig } });
    const { id, dir } = accounts.allocateKiroDir();
    const file = path.join(dir, 'cosyee-api.json');
    const cfg = { baseUrl: '', authType: 'apiKey' as const, apiKey: 'mock' };
    writeApiConfig(dir, { ...cfg, kiro: { method: 'builderId', credentialId: 1, keyId: 2 } });
    accounts.commitNewKiro(id, dir, 'Kiro', undefined, undefined, 'host');
    const observe = () => accounts.observeStatus(id, 1, new AbortController().signal);
    const row = () => store.accountDb.get({ family: 'claude', id })!;
    noteKiroConfig.mockImplementationOnce(() => { throw new Error('private-listener'); });
    expect(await observe()).toBe(true);
    const before = row();
    noteKiroConfig.mockClear();
    const reads = vi.spyOn(fs.promises, 'readFile');
    reads.mockRejectedValueOnce(new Error('private-read'));
    expect(await observe()).toBe(false);
    fs.writeFileSync(file, '{');
    expect(await observe()).toBe(false);
    expect(noteKiroConfig).not.toHaveBeenCalled();
    expect(row()).toEqual(before);
    writeApiConfig(dir, cfg);
    expect(await observe()).toBe(true);
    expect(row().observation?.login.status).toBe('loggedOut');
    fs.rmSync(file);
    expect(await observe()).toBe(true);
    expect(reads).toHaveBeenCalledTimes(4);
    expect(noteKiroConfig.mock.calls.map(([target, root, generation, legacy]) =>
      [target === id, root === dir, generation, legacy])).toEqual([[true, true, 1, undefined], [true, true, 1, undefined]]);
    expect(row().api).toEqual(before.api);
    expect(JSON.stringify(row())).not.toContain('private-');
  });

  it('Kiro 余额确认的邮箱补全与校正只改目标邮箱，同代保留登录、额度和模型，重复回调不通知', () => {
    const onChanged = vi.fn();
    const { accounts, store } = makeAccounts({ extraDeps: { onChanged } });
    const { id, dir } = accounts.allocateKiroDir();
    const key = { family: 'claude' as const, id };
    const db = store.accountDb;
    const row = () => db.get(key)!;
    const write = (email?: string) => writeApiConfig(dir, { baseUrl: '', authType: 'apiKey', apiKey: 'mock',
      kiro: { method: 'builderId', credentialId: 1, keyId: 2, email } });
    write();
    accounts.commitNewKiro(id, dir, 'Kiro', { fallback: 'test-model' }, undefined, 'host');
    const initial = row();
    const { generation } = initial;
    const at = initial.createdAt + 100;
    db.write([{ op: 'observe', key, generation, value: {
      at, login: { status: 'loggedIn', lastLoginAt: at - 1 },
      quota: { kind: 'kiro', info: { used: 7, limit: 100, subscription: null, resetsAt: null } },
    } }]);
    const before = row();
    expect(before.api?.kiroEmail).toBeUndefined();
    expect(before.observation).toMatchObject({
      login: { status: 'loggedIn', lastLoginAt: at - 1 }, quota: { status: 'ok', fetchedAt: at },
    });
    const writes = vi.spyOn(db, 'write');
    const list = vi.spyOn(accounts, 'list');
    for (const email of ['first@example.test', 'corrected@example.test']) {
      write(email);
      const revision = db.revision;
      onChanged.mockClear();
      writes.mockClear();
      accounts.kiroInfoChanged(id, generation);
      expect(writes).toHaveBeenCalledWith([{ op: 'kiroEmail', key, generation, email }]);
      expect(row()).toEqual({ ...before, api: { ...before.api, kiroEmail: email } });
      expect(db.revision).toBe(revision + 1);
      accounts.kiroInfoChanged(id, generation);
      expect(writes).toHaveBeenCalledOnce();
      expect(db.revision).toBe(revision + 1);
      expect(onChanged.mock.calls).toEqual([[{ notify: 'refresh' }]]);
    }
    expect(list).not.toHaveBeenCalled();
  });

  it('Kiro 未确认邮箱和失效回调不能修改账号，旧式路径及真实重登仍按身份规则换代', async () => {
    let loggingIn = false;
    const onChanged = vi.fn();
    const { accounts, store } = makeAccounts({ extraDeps: { onChanged, kiroLoggingIn: () => loggingIn } });
    const { id, dir } = accounts.allocateKiroDir();
    const db = store.accountDb;
    const key = { family: 'claude' as const, id };
    const row = () => db.get(key)!;
    const write = (email: string, credentialId = 1) => writeApiConfig(dir, {
      baseUrl: '', authType: 'apiKey', apiKey: 'mock',
      kiro: { method: 'builderId', credentialId, keyId: 2, email },
    });
    write('original@example.test');
    accounts.commitNewKiro(id, dir, 'Kiro', undefined, undefined, 'host');
    const initial = row();
    const generation = initial.generation;
    const revision = db.revision;
    onChanged.mockClear();
    for (const email of ['', 'invalid', 'bad address@example.test']) {
      write(email);
      accounts.kiroInfoChanged(id, generation);
    }
    write('updated@example.test');
    loggingIn = true;
    accounts.kiroInfoChanged(id, generation);
    loggingIn = false;
    accounts.kiroInfoChanged(undefined, generation);
    accounts.kiroInfoChanged(id, generation + 1);
    expect(row()).toEqual(initial);
    expect(db.revision).toBe(revision);
    expect(onChanged).not.toHaveBeenCalled();

    // 未传原代次的旧来源没有同一绑定的保证，仍触发普通 API 身份变更。
    accounts.kiroInfoChanged(id);
    expect(row().generation).toBe(generation + 1);
    expect(row().api?.kiroEmail).toBe('updated@example.test');
    for (const email of ['updated@example.test', 'other@example.test']) {
      const prior = row().generation;
      write(email, prior + 1);
      await (await kiroAttempt(store, id, dir)).commit();
      expect(row().generation).toBe(prior + 1);
      expect(row().api?.kiroEmail).toBe(email);
      const committed = db.revision;
      onChanged.mockClear();
      write('late@example.test', prior + 1);
      accounts.kiroInfoChanged(id, prior);
      expect(db.revision).toBe(committed);
      expect(row().api?.kiroEmail).toBe(email);
      expect(onChanged).not.toHaveBeenCalled();
    }
    store.setAccountDisabled('claude', id, true);
    const disabled = db.revision;
    accounts.kiroInfoChanged(id, row().generation);
    expect(db.revision).toBe(disabled);
    store.setAccountDisabled('claude', id, false);
    const enabled = db.revision;
    accounts.dispose();
    accounts.kiroInfoChanged(id, row().generation);
    expect(db.revision).toBe(enabled);
  });

  it('Kiro 配置观测在读取途中或提交监听器内换代时丢弃旧证据，新代单独播种', async () => {
    let loggingIn = false;
    let at = 1000;
    const noteKiroConfig = vi.fn<NonNullable<AccountsDeps['noteKiroConfig']>>();
    const { accounts, store } = makeAccounts({ extraDeps: {
      now: () => ++at, noteKiroConfig, kiroLoggingIn: () => loggingIn,
    } });
    const { id, dir } = accounts.allocateKiroDir();
    writeApiConfig(dir, { baseUrl: '', authType: 'apiKey', apiKey: 'mock',
      kiro: { method: 'builderId', credentialId: 1, keyId: 2 } });
    accounts.commitNewKiro(id, dir, 'Kiro', undefined, undefined, 'host');
    const key = { family: 'claude' as const, id };
    const db = store.accountDb;
    const row = () => db.get(key)!;
    const observe = (generation: number, signal = new AbortController().signal) => accounts.observeStatus(id, generation, signal);
    const reads = vi.spyOn(fs.promises, 'readFile');
    const controller = new AbortController();
    const aborted = observe(1, controller.signal);
    controller.abort();
    expect(await aborted).toBe(false);
    const duringLogin = observe(1);
    loggingIn = true;
    expect(await duringLogin).toBe(false);
    loggingIn = false;
    const stale = observe(1);
    store.setAccountDisabled('claude', id, true);
    expect(await stale).toBe(false);
    expect(await observe(row().generation)).toBe(false);
    store.setAccountDisabled('claude', id, false);
    expect(await observe(1)).toBe(false);
    expect(reads).toHaveBeenCalledTimes(3);
    const generation = row().generation;
    const unsubscribe = db.subscribe(() => {
      unsubscribe();
      db.write([{ op: 'api', key, config: { ...row().api!, kiroEmail: 'observed@x.test' } }]);
    });
    expect(await observe(generation)).toBe(true);
    expect(row().generation).toBe(generation + 1);
    expect(noteKiroConfig).not.toHaveBeenCalled();
    expect(await observe(generation + 1)).toBe(true);
    expect(noteKiroConfig).toHaveBeenCalledTimes(1);
    expect(noteKiroConfig.mock.calls[0]?.slice(2)).toEqual([generation + 1, false]);
    expect(reads).toHaveBeenCalledTimes(5);
    const pending = observe(generation + 1);
    db.write([{ op: 'remove', key, at: ++at }]);
    expect(await pending).toBe(false);
    expect(noteKiroConfig).toHaveBeenCalledTimes(1);
  });

  it('Kiro 查重只读同类目录并保留 Unicode 大小写规则，CodeBuddy 按来源和目录反查', async () => {
    let gateway = 'http://127.0.0.1:3000/mock';
    const a = makeAccounts({ extraDeps: { codebuddyBaseUrl: () => gateway } });
    const { accounts, store } = a;
    const db = store.accountDb;
    const source = seedBuddy(store);
    await addAccount(a, 'sub', 'Sub');
    const api = await accounts.saveApi({ baseUrl: gateway, apiKey: 'test' });
    const apiDir = accounts.dirFor(api)!;
    const buddy = await accounts.addCodeBuddyMain(source, 'Buddy', 'mock', DEFAULT_CODEBUDDY_MODEL_MAP);
    const dir = accounts.dirFor(buddy)!;
    const kiro = accounts.allocateKiroDir();
    writeApiConfig(kiro.dir, { baseUrl: gateway, apiKey: 'mock', authType: 'apiKey',
      kiro: { method: 'builderId', credentialId: 1, keyId: 2, email: 'ÄBC@x.test' } });
    accounts.commitNewKiro(kiro.id, kiro.dir, 'Kiro', undefined, undefined, 'host');
    const byKind = vi.spyOn(db, 'byClaudeKind');
    const bySource = vi.spyOn(db, 'byCodeBuddyReference');
    const byDir = vi.spyOn(db, 'byDir');
    const list = vi.spyOn(accounts, 'list');
    const snapshot = vi.spyOn(db, 'snapshot');
    const reads = vi.spyOn(fs, 'readFileSync');
    const apiDirs = () => reads.mock.calls.map(([file]) => String(file))
      .filter(file => path.basename(file) === 'cosyee-api.json').map(file => path.dirname(file));
    const attempt = await kiroAttempt(store, kiro.id, kiro.dir);
    const cfg = readApiConfig(kiro.dir)!;
    writeApiConfig(kiro.dir, { ...cfg, kiro: { ...cfg.kiro!, email: '  äbc@X.TEST ' } });
    reads.mockClear();
    expect(attempt.outcome.sameIdentity(kiro.id)).toBe(true);
    expect(attempt.outcome.sameIdentity(buddy)).toBe(false);
    await attempt.handle.cancel();
    expect(accounts.listKiroAccounts().map(k => k.id)).toEqual([kiro.id]);
    expect(byKind.mock.calls).toEqual([['kiro']]);
    expect(apiDirs().map(d => d === kiro.dir)).toEqual([true, true]);
    reads.mockClear();
    expect(await accounts.addCodeBuddyMain(source, '', 'unused', DEFAULT_CODEBUDDY_MODEL_MAP)).toBe(buddy);
    expect(bySource).toHaveBeenCalledWith(source);
    gateway = 'http://127.0.0.1:3001/changed';
    accounts.syncCodeBuddyBaseUrl(apiDir);
    expect(apiDirs()).toEqual([]);
    accounts.syncCodeBuddyBaseUrl(dir);
    expect(byDir).toHaveBeenCalledTimes(2);
    expect(apiDirs().map(d => d === dir)).toEqual([true]);
    expect(readApiConfig(dir)?.baseUrl === gateway).toBe(true);
    expect(accounts.codebuddyMainAccounts().map(k => k.id)).toEqual([buddy]);
    expect(list).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
  });

  it('通知失败不回滚已提交的 Kiro 新增、重登和普通 API 更新，登记失败仍拒绝', async () => {
    const onChanged = vi.fn((_event: unknown) => { throw new Error('private-notification'); });
    const { accounts, store } = makeAccounts({ extraDeps: { onChanged } });
    const db = store.accountDb;
    const { id, dir } = accounts.allocateKiroDir();
    const key = { family: 'claude' as const, id };
    const cfg = {
      baseUrl: 'http://127.0.0.1:3001/private', authType: 'apiKey' as const, apiKey: 'first-key',
      kiro: { method: 'builderId' as const, credentialId: 1, keyId: 2 },
    };
    writeApiConfig(dir, cfg);
    accounts.commitNewKiro(id, dir, 'First', { fallback: 'first' }, undefined, 'host');
    expect(db.get(key)?.api?.models).toEqual({ fallback: 'first' });
    expect(readApiConfig(dir)).toEqual(cfg);
    const next = { ...cfg, apiKey: 'second-key', kiro: { ...cfg.kiro, credentialId: 3, keyId: 4 } };
    writeApiConfig(dir, next);
    const notify = () => onChanged({ reset: id, notify: 'refresh' });
    await expect((await kiroAttempt(store, id, dir, 'Second', { fallback: 'second' }, notify)).commit()).rejects.toThrow('private-notification');
    expect(db.get(key)).toMatchObject({ generation: 2, label: 'Second', api: { models: { fallback: 'second' } } });
    expect(readApiConfig(dir)).toEqual(next);
    expect(onChanged).toHaveBeenCalledWith({ reset: id, notify: 'refresh' });
    const baseUrl = 'https://example.test/private';
    const apiId = await accounts.saveApi({ baseUrl, apiKey: 'initial' });
    await expect(accounts.saveApi({ id: apiId, apiKey: 'replacement', tag: 'updated' })).resolves.toBe(apiId);
    expect(onChanged).toHaveBeenCalledWith({ reset: apiId, notify: 'refresh' });
    expect(accounts.resolveApi(apiId, accounts.dirFor(apiId)!)).toMatchObject({ baseUrl, apiKey: 'replacement', tag: 'updated' });
    const before = db.get(key);
    onChanged.mockClear();
    vi.spyOn(db, 'write').mockImplementationOnce(() => { throw new Error('synthetic SQL failure'); });
    await expect((await kiroAttempt(store, id, dir, 'Rejected', undefined, notify)).commit()).rejects.toThrow('Kiro 账号登记失败');
    expect(db.get(key)).toEqual(before);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('重登提交后异步监听器拒绝也不改变成功结果', async () => {
    const onChanged = vi.fn(async () => { throw new Error('private-notification'); });
    const a = makeAccounts({ extraDeps: { onChanged } });
    const { id, dir } = await addAccount(a, 'before', 'First');
    const job = await a.launch(id);
    loginFiles(dir, 'before', 'Second');
    a.proc().exit(0);
    const done = await a.h.wait(job, 'done');
    expect(onChanged).toHaveBeenCalledWith({ reset: id });
    expect(done.accountId).toBe(id);
    expect(done.error).toBeNull();
    expect(done.waiting).toBeUndefined();
    expect(a.store.accountDb.get({ family: 'claude', id })).toMatchObject({ generation: 2, observation: { name: 'Second' } });
    expect(readJson(path.join(dir, '.claude.json')).oauthAccount.displayName).toBe('Second');
  });

  it('配置投影只存 origin，模型和标签只改 SQL，凭据更新失败还原原文件', async () => {
    const { accounts, store } = makeAccounts();
    const baseUrl = 'https://gateway.test/private-path';
    const id = await accounts.saveApi({ apiKey: 'private-key', baseUrl, models: { fallback: 'one' } });
    const dir = accounts.dirFor(id)!;
    const file = path.join(dir, 'cosyee-api.json');
    const raw = fs.readFileSync(file, 'utf8');
    const key = { family: 'claude' as const, id };
    const row = () => store.accountDb.get(key)!;
    expect(raw).not.toMatch(/models|tag/);
    const generation = row().generation;
    accounts.setApiTag(id, 'manual');
    await accounts.saveApi({ id, models: { fallback: 'two' } });
    expect(fs.readFileSync(file, 'utf8')).toBe(raw);
    expect(row()).toMatchObject({ generation, api: { origin: 'https://gateway.test', tag: 'manual', models: { fallback: 'two' } } });
    expect(JSON.stringify(store.accountDb.snapshot())).not.toMatch(/private-key|private-path/);
    expect(accounts.resolveApi(id, dir)).toMatchObject({ baseUrl, apiKey: 'private-key' });
    expect(accounts.resolveApi(id, base)).toBeNull();
    const legacy = { ...readJson(file), other: 42, tag: 'ignored', models: { fallback: 'legacy' } };
    writeJson(file, legacy);
    const bytes = fs.readFileSync(file);
    const before = row();
    vi.spyOn(store.accountDb, 'write').mockImplementationOnce(() => { throw new Error('private-error'); });
    await expect(accounts.saveApi({ id, baseUrl: 'https://changed.test/next', apiKey: 'new-key', tag: 'new',
      models: { fallback: 'new' } })).rejects.toThrow(/^账号保存失败$/);
    expect(fs.readFileSync(file).equals(bytes)).toBe(true);
    expect(row()).toEqual(before);
    expect(accounts.resolveApi(id, dir)).toMatchObject({ tag: 'manual', models: { fallback: 'two' } });
    await expect(accounts.saveApi({ id, baseUrl, apiKey: 'changed', label: 'https://invalid.test' })).rejects.toThrow();
    expect(readApiConfig(dir)?.apiKey).toBe('private-key');
    await accounts.saveApi({ id, baseUrl, apiKey: 'changed' });
    expect(row().generation).toBe(generation + 1);
    await store.idle();
    expect(readJson(path.join(tmp, 'state.json')).accounts).toEqual({ sessions: {} });
  });

  it('Kiro 目录、动态地址和来源保留，旧代更新不能覆盖新映射，移除不清理外部资源', async () => {
    let cleanup = 0;
    const { accounts, store } = makeAccounts({ extraDeps: { removeKiroAccount: async () => { cleanup++; } } });
    const { id, dir } = accounts.allocateKiroDir();
    const cfg = {
      baseUrl: 'http://127.0.0.1:3010/path', apiKey: 'internal-key', authType: 'apiKey' as const,
      kiro: { method: 'builderId' as const, credentialId: 123, keyId: 456 },
    };
    writeApiConfig(dir, cfg);
    accounts.commitNewKiro(id, dir, 'Kiro', { fallback: 'old' }, undefined, 'host');
    const key = { family: 'claude' as const, id };
    const generation = store.accountDb.get(key)!.generation;
    expect(accounts.apiTagOf(id)).toBe('kiro');
    accounts.setApiTag(id, '');
    writeApiConfig(dir, { ...cfg, baseUrl: 'http://127.0.0.1:3011/new' });
    await (await kiroAttempt(store, id, dir, '新备注', { fallback: 'new' })).commit();
    accounts.kiroModelsChanged(id, { fallback: 'late' }, generation);
    expect(accounts.resolveApi(id, dir)).toMatchObject({ tag: '', models: { fallback: 'new' }, baseUrl: 'http://127.0.0.1:3011/new' });
    await accounts.remove(id, { force: true });
    expect(discardStagingDirSync({ dir, root: path.dirname(dir), family: 'claude', db: () => store.accountDb,
      isProtected: accountId => accounts.isDirProtected(accountId) })).toBe(false);
    accounts.init();
    expect(cleanup).toBe(0);
    expect(store.accountDb.hasReservedId(key)).toBe(true);
    expect(readApiConfig(dir)?.kiro).toEqual(cfg.kiro);
    expect(accounts.resolveApi(id, dir)).toBeNull();
  });

  it('登录添加账号、列表不含邮箱、设为默认账号后子进程带 CLAUDE_CONFIG_DIR，会话目录仍是基础目录', async () => {
    loginFiles(base, 'u-default', 'Main');
    const { accounts, events, proc, env, store, h } = makeAccounts();
    const login = h.start({ label: '工作' });
    expect(h.facade.getLogin(login)?.status).toBe('preparing');
    await vi.waitFor(() => expect(proc()).toBeTruthy());
    const dir = env().CLAUDE_CONFIG_DIR!;
    expect(path.dirname(dir)).toBe(root);
    proc().stdout.write('Opening browser...\n\x1b]8;;https://claude.com/cai/oauth/authorize?code=true&state=s\x07here\x1b]8;;\x07\n');
    await new Promise((r) => setImmediate(r));
    const st = await h.wait(login, 'waiting');
    expect(st.status).toBe('waiting');
    expect(st.waiting?.url).toBe('https://claude.com/cai/oauth/authorize?code=true&state=s');
    await h.facade.submitLoginCode(login, 'abc#def');
    expect(proc().written).toBe('abc#def\n');
    loginFiles(dir, 'u-work', 'Work', 'max');
    proc().exit(0);
    const done = await h.wait(login, 'done');
    expect(done.status).toBe('done');
    const id = done.accountId!;

    const list = accounts.list();
    expect(JSON.stringify(list)).not.toContain('@');
    expect(JSON.stringify(list)).not.toContain('u-work');
    expect(list.list.map((a) => [a.id, a.name, a.plan, a.active])).toEqual([
      [DEFAULT_ID, 'Main', 'Pro', true],
      [id, 'Work', 'Max', false],
    ]);
    expect(list.list[1]!.label).toBe('工作');

    expect(events.splice(0)).toEqual(['refresh']); // 门面提交后通知一次
    accounts.setDefaultAccount(id);
    expect(events).toEqual(['refresh']); // 不整页刷新
    expect(activeConfigDir()).toBe(dir);
    expect(claudeEnv().CLAUDE_CONFIG_DIR).toBe(dir);
    expect(projectsDir()).toBe(path.join(base, 'projects'));
    expect(store.state.accounts.active).toBe(id);

    // 当前账号可以直接移除并回落到剩余可用账号；切回默认账号后再移除也正常
    accounts.setDefaultAccount(DEFAULT_ID);
    expect(activeConfigDir()).toBeNull();
    expect(claudeEnv().CLAUDE_CONFIG_DIR).toBe(base); // 默认账号沿用外部环境
    await accounts.remove(id);
    expect(fs.existsSync(dir)).toBe(true);
    expect(accounts.has(id)).toBe(false);
    expect(fs.existsSync(path.join(base, 'projects'))).toBe(true);
    expect(fs.existsSync(path.join(base, 'settings.json'))).toBe(true);
  });

  it('设为默认账号：有执行中的会话也不排空、不停进程，只写 active 并通知刷新；已是默认账号什么都不做', async () => {
    loginFiles(base, 'u-default', 'Main');
    const a = makeAccounts({ running: { [DEFAULT_ID]: 2 } });
    const { accounts, events, store } = a;
    const work = await addAccount(a, 'u-work', 'Work', '工作');
    events.length = 0;

    accounts.setDefaultAccount(work.id);
    expect(events).toEqual(['refresh']); // 没有 stop / reload
    expect(store.state.accounts.active).toBe(work.id);
    expect(activeConfigDir()).toBe(work.dir);
    events.length = 0;
    accounts.setDefaultAccount(work.id);
    expect(events).toEqual([]);
    expect(() => accounts.setDefaultAccount('nope')).toThrow(/不存在/);
    // list() 不再带 mode / autoSwitch
    const l = accounts.list() as unknown as Record<string, unknown>;
    expect('mode' in l).toBe(false);
    expect('autoSwitch' in l).toBe(false);
  });

  it('本地分支仅对未绑定且无可用账号的历史返回空，运行解析仍严格拒绝', () => {
    const { accounts, store } = makeAccounts();
    expect(accounts.resolveForFork('history')).toBeNull();
    expect(accounts.boundAccount('history')).toBeNull();
    expect(() => accounts.resolve('history')).toThrow(/重新选择/);
    store.state.accounts.sessions.history = 'missing';
    expect(() => accounts.resolveForFork('history')).toThrow(/重新选择/);
    expect(accounts.boundAccount('history')).toBe('missing');
  });

  it('会话绑定账号：绑定的会话不随默认账号变；没绑定的跟默认账号', async () => {
    loginFiles(base, 'u-default', 'Main');
    const a = makeAccounts({ running: { [DEFAULT_ID]: 1 } });
    const { accounts, sessionStore, events, store } = a;
    const work = await addAccount(a, 'u-work', 'Work', '工作');

    expect(events.splice(0)).toEqual(['refresh']); // 门面提交后通知一次
    sessionStore.bind('s-old', { engine: 'claude', accountId: DEFAULT_ID });
    accounts.setDefaultAccount(work.id); // 默认账号有会话在跑也不拦
    expect(events).toEqual(['refresh']);
    expect(activeConfigDir()).toBe(work.dir);
    expect(accounts.resolve('s-old')).toEqual({ id: DEFAULT_ID, dir: null });
    expect(accounts.resolve('s-new')).toEqual({ id: work.id, dir: work.dir });
    expect(accounts.resolveForFork('s-old')).toEqual({ id: DEFAULT_ID, dir: null });
    expect(accounts.resolveForFork('s-new')).toEqual(work);
    expect(accounts.displayName(work.id)).toBe('工作');
    expect(accounts.displayName(DEFAULT_ID)).toBe('Main');
    expect(accounts.boundAccount('s-old')).toBe(DEFAULT_ID);
    expect(accounts.boundAccount('s-new')).toBeNull();

    // 去掉绑定后跟默认账号
    sessionStore.unbind('s-old');
    expect(accounts.resolve('s-old')).toEqual({ id: work.id, dir: work.dir });
    expect(store.state.accounts.sessions['s-old']).toBeUndefined();
  });

  it('resolve：绑定账号停用 / 未登录 / 目录没了都拒绝运行，不改绑定', async () => {
    loginFiles(base, 'u-default', 'Main');
    const a = makeAccounts();
    const { accounts, sessionStore, store } = a;
    const w1 = await addAccount(a, 'u-w1', 'W1');
    const w2 = await addAccount(a, 'u-w2', 'W2');
    accounts.setDefaultAccount(w2.id);
    sessionStore.bind('s1', { engine: 'claude', accountId: w1.id });
    expect(accounts.resolve('s1')).toEqual({ id: w1.id, dir: w1.dir });

    store.setAccountDisabled('claude', w1.id, true);
    expect(() => accounts.resolve('s1')).toThrow(/重新选择/);
    expect(() => accounts.resolveForFork('s1')).toThrow(/重新选择/);
    expect(accounts.sessionAccountState('s1')).toEqual({ id: w1.id, missing: true });
    store.setAccountDisabled('claude', w1.id, false);
    expect(accounts.resolve('s1').id).toBe(w1.id);

    accounts.invalidateLoginCache();
    fs.rmSync(path.join(w1.dir, '.credentials.json'));
    accounts.invalidateLoginCache();
    expect(() => accounts.resolve('s1')).toThrow(/重新选择/);
    loginFiles(w1.dir, 'u-w1', 'W1');
    accounts.invalidateLoginCache();
    expect(accounts.resolve('s1').id).toBe(w1.id);
    expect(store.state.accounts.sessions.s1).toBe(w1.id);

    fs.rmSync(w1.dir, { recursive: true, force: true });
    accounts.invalidateLoginCache();
    expect(() => accounts.resolve('s1')).toThrow(/重新选择/);
  });

  it('重复选择失效绑定明确失败，保留原绑定直到成功显式改选', async () => {
    const a = makeAccounts();
    const first = await addAccount(a, 'old', 'Old');
    const second = await addAccount(a, 'next', 'Next');
    a.sessionStore.bind('s', { engine: 'claude', accountId: first.id });
    a.store.setAccountDisabled('claude', first.id, true);
    expect(() => a.sessionStore.bind('s', { engine: 'claude', accountId: first.id })).toThrow(/重新选择/);
    expect(() => a.sessionStore.bind('s', { engine: 'claude', accountId: 'missing' })).toThrow(/重新选择/);
    expect(a.accounts.sessionAccountState('s')).toEqual({ id: first.id, missing: true });
    await a.accounts.remove(first.id);
    expect(() => a.sessionStore.bind('s', { engine: 'claude', accountId: first.id })).toThrow();
    expect(a.accounts.boundAccount('s')).toBe(first.id);
    a.sessionStore.bind('s', { engine: 'claude', accountId: second.id });
    expect(a.accounts.resolve('s')).toEqual(second);
  });

  it('有执行中会话的账号不能移除；移除后旧绑定不得改用当前账号', async () => {
    loginFiles(base, 'u-default', 'Main');
    const running: Record<string, number> = {};
    const a = makeAccounts({ running });
    const { accounts, sessionStore, events, store } = a;
    const two = await addAccount(a, 'u-2', 'Two');
    sessionStore.bind('s1', { engine: 'claude', accountId: two.id });
    expect(accounts.resolve('s1').id).toBe(two.id);
    running[two.id] = 1;
    await expect(accounts.remove(two.id)).rejects.toThrow(/正在执行/);
    running[two.id] = 0;
    events.length = 0;
    await accounts.remove(two.id);
    expect(events).toEqual([`reset:${two.id}`, 'refresh']);
    // 保留会话绑定，明确拒绝继续运行
    expect(store.state.accounts.sessions).toEqual({ s1: two.id });
    expect(accounts.sessionAccountState('s1')).toEqual({ id: two.id, missing: true });
    expect(() => accounts.resolve('s1')).toThrow(/重新选择/);
    expect(() => accounts.resolveForFork('s1')).toThrow(/重新选择/);
    expect(fs.existsSync(two.dir)).toBe(true);
    expect(store.accountDb.hasReservedDir(two.dir)).toBe(true);
    expect(store.accountDb.get({ family: 'claude', id: two.id })?.removedAt).toBeTypeOf('number');
  });

  it('显式登录只复核原生订阅，旧行缺哈希或哈希过期仍按当前身份判重，同名可共存', async () => {
    loginFiles(base, 'main', 'Shared');
    const a = makeAccounts({ extraDeps: { codebuddyBaseUrl: () => 'http://127.0.0.1:3000/mock' } });
    const { accounts, store } = a;
    const db = store.accountDb;
    const legacy = { id: 'legacy01', dir: path.join(root, 'legacy01'), label: '', createdAt: 1 };
    loginFiles(legacy.dir, 'legacy', 'Shared');
    db.write([{ op: 'add', directoryPlace: 'host', family: 'claude', account: legacy }]);
    expect(db.get({ family: 'claude', id: legacy.id })?.identityHash).toBeUndefined();
    const stale = await addAccount(a, 'formerly', 'Shared');
    const priorHash = db.get({ family: 'claude', id: stale.id })?.identityHash;
    expect(priorHash).toMatch(/^[0-9a-f]{64}$/);
    loginFiles(stale.dir, 'current', 'Shared');
    const api = await accounts.saveApi({ baseUrl: '', apiKey: 'mock' });
    const buddy = await accounts.addCodeBuddyMain(seedBuddy(store), 'Buddy', 'mock', DEFAULT_CODEBUDDY_MODEL_MAP);
    const kiro = accounts.allocateKiroDir();
    writeApiConfig(kiro.dir, { baseUrl: '', apiKey: 'mock', authType: 'apiKey',
      kiro: { method: 'builderId', credentialId: 1, keyId: 2 } });
    accounts.commitNewKiro(kiro.id, kiro.dir, 'Kiro', undefined, undefined, 'host');
    const forbidden = [accounts.dirFor(api), accounts.dirFor(buddy), kiro.dir];
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000);
    // 门面从数据库筛选同类行，不能调用管理器列表或打开其他类型的凭据。
    const list = vi.spyOn(accounts, 'list');
    const reads = vi.spyOn(fs, 'readFileSync');
    const fresh = await addAccount(a, 'formerly', 'Shared');
    expect(db.get({ family: 'claude', id: fresh.id })?.identityHash).toBe(priorHash);
    expect(reads.mock.calls.filter(([file]) => file === path.join(base, '.credentials.json'))).toHaveLength(1);
    for (const uuid of ['legacy', 'current', 'main']) {
      const job = await a.launch();
      loginFiles(a.env().CLAUDE_CONFIG_DIR!, uuid, 'Other');
      a.proc().exit(0);
      expect((await a.h.wait(job, 'failed')).error).toBe('这个账号已经添加过了');
    }
    expect(reads.mock.calls.some(([file]) => forbidden.includes(path.dirname(String(file))))).toBe(false);
    expect(list).not.toHaveBeenCalled();
  });

  it('重复添加同一账号失败并清理目录；取消登录也清理目录', async () => {
    loginFiles(base, 'u-default', 'Main');
    const { accounts, proc, env, h, launch } = makeAccounts();
    const l1 = await launch();
    const d1 = env().CLAUDE_CONFIG_DIR!;
    loginFiles(d1, 'u-default', 'Main');
    proc().exit(0);
    expect((await h.wait(l1, 'failed')).error).toBe('这个账号已经添加过了');
    expect(fs.existsSync(d1)).toBe(false);
    expect(fs.existsSync(path.join(base, 'projects'))).toBe(true);

    const l2 = await launch();
    const d2 = env().CLAUDE_CONFIG_DIR!;
    expect((await h.wait(h.start(), 'failed')).error).toMatch(/已有一个登录/);
    await h.facade.cancelLogin(l2);
    await h.wait(l2, 'failed');
    expect(fs.existsSync(d2)).toBe(false);
    expect(accounts.list().list).toHaveLength(1);
  });

  it('未登录的账号不能设为默认', async () => {
    const { accounts } = makeAccounts();
    expect(() => accounts.setDefaultAccount('nope')).toThrow(/不存在/);
  });

  it('API 账号：添加后列表不含密钥、切换后子进程带 API Key / Base URL，修改时留空密钥沿用原来的', async () => {
    loginFiles(base, 'u-default', 'Main');
    const saved = { key: process.env.ANTHROPIC_API_KEY, url: process.env.ANTHROPIC_BASE_URL };
    process.env.ANTHROPIC_API_KEY = 'outer-key';
    process.env.ANTHROPIC_BASE_URL = 'https://outer.test';
    try {
      const { accounts, events, store } = makeAccounts();
      await expect(accounts.saveApi({ baseUrl: 'ftp://x', apiKey: 'k' })).rejects.toThrow(/Base URL/);
      await expect(accounts.saveApi({ baseUrl: '' })).rejects.toThrow(/API Key/);
      const id = await accounts.saveApi({ label: '代理', baseUrl: ' https://proxy.test/api/ ', apiKey: 'sk-secret-123456', authType: 'authToken' });
      const other = await accounts.saveApi({ baseUrl: 'https://proxy.test/api', apiKey: 'sk-secret-123456' });
      expect(other).not.toBe(id);
      store.accountDb.seedPlaces([id, other].map(id => ({ key: { family: 'claude', id }, place: 'host' })));
      expect(accounts.dirFor(other)).not.toBe(accounts.dirFor(id));

      const list = accounts.list();
      expect(JSON.stringify(list)).not.toContain('sk-secret');
      expect(list.list.map(a => a.id)).toEqual(expect.arrayContaining([id, other]));
      const e = list.list.find((a) => a.id === id)!;
      expect(e).toMatchObject({ name: '代理', plan: 'API', loggedIn: true, api: { baseUrl: 'https://proxy.test', authType: 'authToken', keyHint: '3456' } });
      expect(accounts.displayName(id)).toBe('代理');
      await expect(accounts.beginClaudeLogin({ kind: 'claude', mode: 'relogin', accountId: id, dir: accounts.dirFor(id)!,
        route: { place: 'host' }, flowId: 'api', signal: new AbortController().signal, onWaiting() {} })).rejects.toThrow(/不需要登录/);

      accounts.setDefaultAccount(id);
      let env = claudeEnv();
      expect(env.ANTHROPIC_AUTH_TOKEN).toBe('sk-secret-123456');
      expect(env.ANTHROPIC_API_KEY).toBeUndefined(); // 外部环境的同名变量被去掉
      expect(env.ANTHROPIC_BASE_URL).toBe('https://proxy.test/api');

      // 修改：原地址可留空密钥，显式切回官方地址须重新提供密钥。
      await accounts.saveApi({ id, apiKey: '' });
      expect(claudeEnv().ANTHROPIC_AUTH_TOKEN).toBe('sk-secret-123456');
      events.length = 0;
      await accounts.saveApi({ id, baseUrl: '', apiKey: 'sk-secret-123456', authType: 'apiKey' });
      expect(events).toEqual([`reset:${id}`, 'refresh']);
      env = claudeEnv();
      expect(env.ANTHROPIC_API_KEY).toBe('sk-secret-123456');
      expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(accounts.list().list.find((a) => a.id === id)!.name).toBe('代理');

      // 默认账号 / OAuth 账号不受影响，也不能改成 API 账号
      accounts.setDefaultAccount(DEFAULT_ID);
      expect(claudeEnv().ANTHROPIC_API_KEY).toBe('outer-key');
      await expect(accounts.saveApi({ id: DEFAULT_ID, apiKey: 'x' })).rejects.toThrow(/默认账号/);
      await accounts.remove(id);
      expect(accounts.list().list.map(a => a.id)).toEqual([DEFAULT_ID, other]);
    } finally {
      if (saved.key === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = saved.key;
      if (saved.url === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = saved.url;
    }
  });

  it('API 账号：有执行中的会话时不能修改', async () => {
    const running: Record<string, number> = {};
    const { accounts } = makeAccounts({ running });
    const id = await accounts.saveApi({ baseUrl: '', apiKey: 'sk-1' });
    running[id] = 1;
    await expect(accounts.saveApi({ id, apiKey: 'sk-2' })).rejects.toThrow(/正在执行/);
  });

  it('uuid 缺失时用邮箱哈希兜底判重，且不泄露邮箱', async () => {
    // 默认账号只有 emailAddress，没有 accountUuid
    writeJson(path.join(base, '.credentials.json'), { claudeAiOauth: { accessToken: 'a', refreshToken: 'r', subscriptionType: 'pro' } });
    writeJson(path.join(base, '.claude.json'), { oauthAccount: { displayName: 'Main', emailAddress: 'Alice@Example.COM' } });

    const { accounts, proc, env, launch, h } = makeAccounts();
    // 新登录的账号带 accountUuid 且邮箱大小写/空格不同，仍应命中邮箱兜底判重
    const l1 = await launch();
    const d1 = env().CLAUDE_CONFIG_DIR!;
    writeJson(path.join(d1, '.credentials.json'), { claudeAiOauth: { accessToken: 'b', refreshToken: 'r2', subscriptionType: 'pro' } });
    writeJson(path.join(d1, '.claude.json'), { oauthAccount: { accountUuid: 'u-alice', displayName: 'Alice', emailAddress: ' alice@example.com ' } });
    proc().exit(0);

    const st1 = await h.wait(l1, 'failed');
    expect(st1).toMatchObject({ status: 'failed', error: '这个账号已经添加过了' });
    expect(JSON.stringify(st1)).not.toContain('alice');
    expect(fs.existsSync(d1)).toBe(false);
    expect(accounts.list().list).toHaveLength(1);
  });

  it('重新登录成另一个已存在账号时拒绝并回滚恢复原凭据，不产生重复条目', async () => {
    loginFiles(base, 'u-default', 'Main');
    const a = makeAccounts();
    const { accounts, proc, env, events } = a;
    const work = await addAccount(a, 'u-work', 'Work', '工作');
    // 在工作账号的 .claude.json 里放入自定义字段，验证回滚不破坏其它配置
    const workJsonPath = path.join(work.dir, '.claude.json');
    const workJson = readJson(workJsonPath);
    workJson.customKeep = 'stay';
    writeJson(workJsonPath, workJson);

    // 1) 非默认账号重新登录成了默认账号 -> 失败并恢复原凭据
    events.length = 0;
    const relogin = await a.launch(work.id);
    expect(env().CLAUDE_CONFIG_DIR).toBe(work.dir);
    // 模拟 CLI 覆盖了目录里的凭据与 oauthAccount
    writeJson(path.join(work.dir, '.credentials.json'), { claudeAiOauth: { accessToken: 'new-dup', refreshToken: 'r-dup', subscriptionType: 'max' } });
    writeJson(workJsonPath, { ...readJson(workJsonPath), oauthAccount: { accountUuid: 'u-default', displayName: 'Main', emailAddress: 'Main@x.test' } });
    proc().exit(0);

    const st = await a.h.wait(relogin, 'failed');
    expect(st).toMatchObject({ code: 'ACCOUNT_ALREADY_AUTHORIZED', details: { accountId: DEFAULT_ID } });
    // 原凭据与 oauthAccount 均已恢复，customKeep 保留
    expect(readJson(path.join(work.dir, '.credentials.json')).claudeAiOauth.accessToken).toBe('a');
    expect(readJson(workJsonPath).oauthAccount.accountUuid).toBe('u-work');
    expect(readJson(workJsonPath).customKeep).toBe('stay');
    expect(events).toEqual([]);
    expect(accounts.list().list).toHaveLength(2);

    // 2) 默认账号重新登录成了工作账号 -> 同样失败并恢复默认账号原凭据
    const defRelogin = await a.launch(DEFAULT_ID);
    writeJson(path.join(base, '.credentials.json'), { claudeAiOauth: { accessToken: 'hijack', refreshToken: 'r', subscriptionType: 'max' } });
    writeJson(path.join(base, '.claude.json'), { oauthAccount: { accountUuid: 'u-work', displayName: 'Work', emailAddress: 'Work@x.test' } });
    proc().exit(0);

    expect(await a.h.wait(defRelogin, 'failed')).toMatchObject({ code: 'ACCOUNT_ALREADY_AUTHORIZED', details: { accountId: work.id } });
    expect(readJson(path.join(base, '.credentials.json')).claudeAiOauth.accessToken).toBe('a');
    expect(readJson(path.join(base, '.claude.json')).oauthAccount.accountUuid).toBe('u-default');
    expect(accounts.list().list).toHaveLength(2);
  });

  it('历史重复条目在 list() 去重显示（当前 > 默认 > 最早），不静默删除目录且仍可移除', async () => {
    loginFiles(base, 'u-default', 'Main');
    const a = makeAccounts();
    const { accounts, store } = a;

    // 构造历史遗留的重复条目：dupDef 与默认账号同 uuid；dup1/dup2 互为重复；unauth1/unauth2 未登录
    const mkHist = (id: string, createdAt: number, label: string, uuid?: string) => {
      const dir = path.join(root, id);
      fs.mkdirSync(dir, { recursive: true });
      if (uuid) loginFiles(dir, uuid, label);
      store.accountDb.write([{ op: 'add', directoryPlace: 'host', family: 'claude', account: { id, label, dir, createdAt } }]);
      return dir;
    };
    const dirDupDef = mkHist('dupdef01', 100, '重复默认', 'u-default');
    const dirOld = mkHist('dupold01', 200, '早号', 'u-same');
    const dirNew = mkHist('dupnew01', 300, '晚号', 'u-same');
    mkHist('unauth01', 400, '未登1');
    mkHist('unauth02', 500, '未登2');

    // 默认账号是当前：保留 default（隐藏 dupdef01），保留最早的 dupold01（隐藏 dupnew01），两个未登录都保留
    expect(accounts.list().list.map((x) => x.id)).toEqual([DEFAULT_ID, 'dupold01', 'unauth01', 'unauth02']);
    // 不静默删除磁盘目录或底层列表
    expect(fs.existsSync(dirDupDef)).toBe(true);
    expect(fs.existsSync(dirNew)).toBe(true);
    expect(store.state.accounts.list).toHaveLength(5);

    // 若当前活跃账号切换到了 dupnew01：优先显示当前活跃的 dupnew01（隐藏 dupold01）
    accounts.setDefaultAccount('dupnew01');
    expect(accounts.list().list.map((x) => x.id)).toEqual([DEFAULT_ID, 'dupnew01', 'unauth01', 'unauth02']);
    expect(accounts.list().list.find((x) => x.id === 'dupnew01')?.active).toBe(true);

    // 隐藏的重复条目仍允许通过 remove 显式清理
    await accounts.remove('dupdef01');
    expect(fs.existsSync(dirDupDef)).toBe(true);
    expect(accounts.has('dupdef01')).toBe(false);
    expect(fs.existsSync(dirOld)).toBe(true);
  });

  it('API 账号：修改为与其它 API 账号相同的 Base URL + Key 时保留各自 ID', async () => {
    const { accounts } = makeAccounts();
    const id1 = await accounts.saveApi({ label: 'A', baseUrl: 'https://a.test', apiKey: 'sk-aaa' });
    const id2 = await accounts.saveApi({ label: 'B', baseUrl: 'https://b.test', apiKey: 'sk-bbb' });
    await expect(accounts.saveApi({ id: id2, baseUrl: 'https://a.test', apiKey: 'sk-aaa' })).resolves.toBe(id2);
    // 改自己的备注名不受影响
    await expect(accounts.saveApi({ id: id1, label: 'A2', baseUrl: 'https://a.test', apiKey: '' })).resolves.toBe(id1);
  });

  it('stripAnsi / findLoginUrl', () => {
    expect(stripAnsi('\x1b[1mA\x1b[0m')).toBe('A');
    expect(findLoginUrl('go http://evil/oauth/authorize?x')).toBeNull();
    expect(findLoginUrl('url: https://claude.com/cai/oauth/authorize?a=1&b=2 then')).toBe('https://claude.com/cai/oauth/authorize?a=1&b=2');
  });

  it('subscribedAt / loginExpiresAt：正常读取并下发，非法值 / API / 未登录不下发，不泄露令牌', async () => {
    const subIso = '2026-11-09T08:30:00.000Z';
    const expMs = 1_800_000_000_000;
    writeJson(path.join(base, '.credentials.json'), {
      claudeAiOauth: { accessToken: 'tok-secret-a', refreshToken: 'tok-secret-r', subscriptionType: 'pro', refreshTokenExpiresAt: expMs },
    });
    writeJson(path.join(base, '.claude.json'), {
      oauthAccount: { accountUuid: 'u-default', displayName: 'Main', emailAddress: 'main@x.test', subscriptionCreatedAt: subIso },
    });

    const a = makeAccounts();
    const { accounts, store } = a;

    // 非法时间值的已登录账号
    const badDir = path.join(root, 'bad01');
    fs.mkdirSync(badDir, { recursive: true });
    writeJson(path.join(badDir, '.credentials.json'), {
      claudeAiOauth: { accessToken: 'tok-b', refreshToken: 'tok-r', subscriptionType: 'max', refreshTokenExpiresAt: -5 },
    });
    writeJson(path.join(badDir, '.claude.json'), {
      oauthAccount: { accountUuid: 'u-bad', displayName: 'BadTime', subscriptionCreatedAt: 'not-a-date' },
    });
    store.accountDb.write([{ op: 'add', directoryPlace: 'host', family: 'claude', account: { id: 'bad01', label: '', dir: badDir, createdAt: 100 } }]);

    // 未登录但 .claude.json 里残留 subscriptionCreatedAt 的账号
    const unauthDir = path.join(root, 'unauth01');
    fs.mkdirSync(unauthDir, { recursive: true });
    writeJson(path.join(unauthDir, '.credentials.json'), { claudeAiOauth: { refreshTokenExpiresAt: expMs } });
    writeJson(path.join(unauthDir, '.claude.json'), { oauthAccount: { displayName: 'LoggedOut', subscriptionCreatedAt: subIso } });
    store.accountDb.write([{ op: 'add', directoryPlace: 'host', family: 'claude', account: { id: 'unauth01', label: '未登录', dir: unauthDir, createdAt: 200 } }]);

    // API 账号
    const apiId = await accounts.saveApi({ label: '代理', baseUrl: 'https://api.test', apiKey: 'sk-key-1234' });

    const res = accounts.list();
    expect(JSON.stringify(res)).not.toContain('tok-secret');
    const def = res.list.find((x) => x.id === DEFAULT_ID)!;
    expect(def.subscribedAt).toBe(Date.parse(subIso));
    expect(def.loginExpiresAt).toBe(expMs);

    const bad = res.list.find((x) => x.id === 'bad01')!;
    expect(bad.subscribedAt).toBeUndefined();
    expect(bad.loginExpiresAt).toBeUndefined();

    const unauth = res.list.find((x) => x.id === 'unauth01')!;
    expect(unauth.loggedIn).toBe(false);
    expect(unauth.subscribedAt).toBeUndefined();
    expect(unauth.loginExpiresAt).toBeUndefined();

    const apiAcc = res.list.find((x) => x.id === apiId)!;
    expect(apiAcc.subscribedAt).toBeUndefined();
    expect(apiAcc.loginExpiresAt).toBeUndefined();
  });

  it('duplicates 计数与 dedupe()：移除隐藏重复项但保留绑定和目录，跳过默认、登录中、有执行中会话的账号', async () => {
    loginFiles(base, 'u-default', 'Main');
    const running: Record<string, number> = {};
    const a = makeAccounts({ running });
    const { accounts, store, events } = a;

    // 无重复时省略 duplicates，dedupe 返回 0/0
    expect(accounts.list().duplicates).toBeUndefined();
    expect(await accounts.dedupe()).toEqual({ removed: 0, skipped: 0 });
    expect(events).toEqual([]);

    const mkHist = (id: string, createdAt: number, label: string, uuid: string) => {
      const dir = path.join(root, id);
      fs.mkdirSync(dir, { recursive: true });
      loginFiles(dir, uuid, label);
      store.accountDb.write([{ op: 'add', directoryPlace: 'host', family: 'claude', account: { id, label, dir, createdAt } }]);
      return dir;
    };
    // 1) 与默认账号重复的 dupdef01（设为当前活跃 -> 此时默认账号 default 被隐藏，dedupe 时默认账号不可删应计入 skipped）
    const dirDupDef = mkHist('dupdef01', 100, '同默认', 'u-default');
    // 2) u-same 组：保留最早的 keep0001；隐藏可删的 rm000001、执行中的 busy0001、登录中的 login001
    const dirKeep = mkHist('keep0001', 200, '保留早号', 'u-same');
    const dirRm = mkHist('rm000001', 300, '可删重复', 'u-same');
    const dirBusy = mkHist('busy0001', 400, '执行中重复', 'u-same');
    const dirLogin = mkHist('login001', 500, '登录中重复', 'u-same');

    accounts.setDefaultAccount('dupdef01');
    a.sessionStore.bind('s-bound', { engine: 'claude', accountId: 'rm000001' });
    running['busy0001'] = 1;
    const loginJob = await a.launch('login001');

    // 隐藏项：default、rm000001、busy0001、login001 共 4 个
    const before = accounts.list();
    expect(before.list.map((x) => x.id)).toEqual(['dupdef01', 'keep0001']);
    expect(before.duplicates).toBe(4);

    events.length = 0;
    const r1 = await accounts.dedupe();
    expect(r1).toEqual({ removed: 1, skipped: 3 });
    expect(fs.existsSync(dirRm)).toBe(true);
    expect(store.accountDb.hasReservedDir(dirRm)).toBe(true);
    expect(store.state.accounts.sessions['s-bound']).toBe('rm000001');
    expect(accounts.sessionAccountState('s-bound')).toEqual({ id: 'rm000001', missing: true });
    expect(() => accounts.resolve('s-bound')).toThrow(/重新选择/);
    expect(events).toEqual(['reset:rm000001', 'refresh']);
    // 保留显示的条目和被跳过的条目毫发无损
    expect(fs.existsSync(dirDupDef)).toBe(true);
    expect(fs.existsSync(dirKeep)).toBe(true);
    expect(fs.existsSync(dirBusy)).toBe(true);
    expect(fs.existsSync(dirLogin)).toBe(true);
    expect(accounts.list().duplicates).toBe(3);

    // 解除执行中与登录中，再切回默认账号后，剩余 3 个重复项（dupdef01 / busy0001 / login001）均可清掉
    running['busy0001'] = 0;
    await a.h.facade.cancelLogin(loginJob);
    accounts.setDefaultAccount(DEFAULT_ID);
    expect(accounts.list().duplicates).toBe(3);

    const r2 = await accounts.dedupe();
    expect(r2).toEqual({ removed: 3, skipped: 0 });
    expect(accounts.list().duplicates).toBeUndefined();
    expect(accounts.list().list.map((x) => x.id)).toEqual([DEFAULT_ID, 'keep0001']);
    expect(fs.existsSync(dirKeep)).toBe(true);
  });

  it('\u8fc1\u79fb\uff1a\u65e7 pins / mode \u5e76\u5165\u4f1a\u8bdd\u7ed1\u5b9a\uff08pin \u8986\u76d6\u3001once \u53ea\u8865\u7a7a\u7f3a\uff09\uff0c\u4e4b\u540e\u4e22\u5f03\u5b57\u6bb5\uff1b\u91cd\u590d\u8fc1\u79fb\u7ed3\u679c\u4e0d\u53d8\uff0c\u574f\u6570\u636e\u8fc7\u6ee4', () => {
    const accDir = path.join(root, 'acc1');
    fs.mkdirSync(accDir, { recursive: true });
    const stateFile = path.join(tmp, 'pins-state.json');
    const S = (n: number) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
    writeJson(stateFile, {
      autoSwitchAccount: false,
      accounts: {
        list: [{ id: 'acc1', label: 'A1', dir: accDir, createdAt: 100 }],
        active: null,
        mode: 'parallel',
        sessions: { [S(1)]: 'default', [S(2)]: 'default', [S(3)]: 'acc1' },
        pins: {
          [S(1)]: { account: 'acc1', kind: 'pin' }, // pin \u8986\u76d6\u5df2\u6709\u7ed1\u5b9a
          [S(2)]: { account: 'acc1', kind: 'once' }, // once \u4e0d\u8986\u76d6\u5df2\u6709\u7ed1\u5b9a
          [S(4)]: { account: 'acc1', kind: 'once' }, // once \u6ca1\u6709\u7ed1\u5b9a\u65f6\u5199\u5165
          [S(5)]: { account: 'default', kind: 'pin' },
          'bad-missing-acc': { account: 'nope', kind: 'pin' },
          'bad-kind': { account: 'acc1', kind: 'invalid' },
          'bad/id': { account: 'acc1', kind: 'pin' },
          'bad-val': 'not-an-object',
        },
      },
    });
    // 严格迁移不能静默丢弃非法 pin，原件保留供修复。
    const raw = readJson(stateFile);
    const bad = openStore(stateFile);
    expect(() => bad.accountDb).toThrow();
    expect(readJson(stateFile)).toEqual(raw);
    for (const sid of ['bad-missing-acc', 'bad-kind', 'bad/id', 'bad-val']) delete raw.accounts.pins[sid];
    writeJson(stateFile, raw);
    const store = openStore(stateFile);
    const expected = { [S(1)]: 'acc1', [S(2)]: 'default', [S(3)]: 'acc1', [S(4)]: 'acc1', [S(5)]: 'default' };
    expect(store.state.accounts.sessions).toEqual(expected);
    const acc = store.state.accounts as unknown as Record<string, unknown>;
    expect('pins' in acc).toBe(false);
    expect('mode' in acc).toBe(false);
    expect('autoSwitchAccount' in (store.state as unknown as Record<string, unknown>)).toBe(false);

    // \u5e42\u7b49\uff1a\u628a\u8fc1\u79fb\u540e\u7684\u72b6\u6001\u518d\u8bfb\u4e00\u904d\u7ed3\u679c\u4e0d\u53d8
    const again = path.join(tmp, 'pins-state2.json');
    writeJson(again, { accounts: store.state.accounts });
    expect(openStore(again).state.accounts).toEqual(store.state.accounts);
  });

  it('MCP \u540c\u6b65\uff1a\u9ed8\u8ba4\u8d26\u53f7\u6709\u8fdb\u7a0b\u65f6\u63a8\u8fdf\uff0c\u8fdb\u7a0b\u6570\u5f52\u96f6\u65f6\u8865\u505a\uff1b\u5176\u5b83\u8d26\u53f7\u5f52\u96f6\u65f6\u540c\u6b65\u81ea\u5df1', async () => {
    loginFiles(base, 'u-default', 'Main');
    const masterFile = path.join(base, '.claude.json');
    writeJson(masterFile, { oauthAccount: { accountUuid: 'u-default', displayName: 'Main' }, mcpServers: { a: { command: 'a' } } });
    const running: Record<string, number> = { [DEFAULT_ID]: 1 };
    const a = makeAccounts({ running });
    const { accounts } = a;
    const w = await addAccount(a, 'u-w', 'W'); // \u6dfb\u52a0\u65f6\u9ed8\u8ba4\u8d26\u53f7\u6709\u8fdb\u7a0b\uff1a\u540c\u6b65\u88ab\u63a8\u8fdf
    expect(readJson(path.join(w.dir, '.claude.json')).mcpServers).toBeUndefined();

    // \u9ed8\u8ba4\u8d26\u53f7\u8fd8\u6709\u8fdb\u7a0b\uff1a\u4ecd\u7136\u4e0d\u540c\u6b65
    accounts.onProcessesIdle(DEFAULT_ID);
    expect(readJson(path.join(w.dir, '.claude.json')).mcpServers).toBeUndefined();

    // \u9ed8\u8ba4\u8d26\u53f7\u8fdb\u7a0b\u6570\u5f52\u96f6\uff1a\u8865\u505a
    running[DEFAULT_ID] = 0;
    accounts.onProcessesIdle(DEFAULT_ID);
    expect(readJson(path.join(w.dir, '.claude.json')).mcpServers).toEqual({ a: { command: 'a' } });

    // \u5176\u5b83\u8d26\u53f7\uff1a\u4e3b\u6587\u4ef6\u6539\u4e86 MCP\uff0c\u8be5\u8d26\u53f7\u8fd8\u6709\u8fdb\u7a0b\u65f6\u4e0d\u540c\u6b65\uff0c\u5f52\u96f6\u540e\u540c\u6b65
    writeJson(masterFile, { ...readJson(masterFile), mcpServers: { a: { command: 'a' }, b: { command: 'b' } } });
    running[w.id] = 1;
    accounts.onProcessesIdle(w.id);
    expect(readJson(path.join(w.dir, '.claude.json')).mcpServers.b).toBeUndefined();
    running[w.id] = 0;
    accounts.onProcessesIdle(w.id);
    expect(readJson(path.join(w.dir, '.claude.json')).mcpServers.b).toEqual({ command: 'b' });
    // \u5f52\u96f6\u901a\u77e5\u4e0d\u8ba4\u8bc6\u7684\u8d26\u53f7\u4e0d\u62a5\u9519
    expect(() => accounts.onProcessesIdle('nope')).not.toThrow();
  });

  it('init\uff1a\u542f\u52a8\u65f6\u5bf9\u6240\u6709\u5f53\u524d\u6ca1\u6709\u8fdb\u7a0b\u7684\u8d26\u53f7\u8865\u94fe\u63a5\u5e76\u540c\u6b65 MCP\uff08\u4e0d\u53ea\u5f53\u524d\u8d26\u53f7\uff09\uff0c\u76ee\u5f55\u6ca1\u4e86\u7684\u8d26\u53f7\u4e0d\u91cd\u5efa', async () => {
    loginFiles(base, 'u-default', 'Main');
    writeJson(path.join(base, '.claude.json'), { oauthAccount: { accountUuid: 'u-default', displayName: 'Main' }, mcpServers: { a: { command: 'a' } } });
    const w1 = path.join(root, 'w1');
    const w2 = path.join(root, 'w2');
    const gone = path.join(root, 'gone');
    for (const [d, n] of [[w1, 'W1'], [w2, 'W2']] as const) loginFiles(d, `u-${n}`, n);
    writeJson(path.join(tmp, 'state.json'), {
      accounts: {
        list: [
          { id: 'ww01', label: '', dir: w1, createdAt: 1 },
          { id: 'ww02', label: '', dir: w2, createdAt: 2 },
          { id: 'gone', label: '', dir: gone, createdAt: 3 },
        ],
        active: null,
        sessions: {},
      },
    });
    const { store } = makeAccounts();
    await store.accountDb.directoriesReady();
    expect(readJson(path.join(w1, '.claude.json')).mcpServers).toEqual({ a: { command: 'a' } });
    expect(readJson(path.join(w2, '.claude.json')).mcpServers).toEqual({ a: { command: 'a' } });
    expect(fs.existsSync(gone)).toBe(false);
  });

  it('通用模型映射：CodeBuddy 主账号保存后 modelsCustom 读回 true、恢复默认写回常量', async () => {
    loginFiles(base, 'u-default', 'Main');
    const a = makeAccounts({ extraDeps: { codebuddyBaseUrl: () => 'http://127.0.0.1:1/codebuddy' } });
    const { accounts, store } = a;
    const plain = await addAccount(a, 'u-plain', 'Plain');
    const cbId = await accounts.addCodeBuddyMain(seedBuddy(store), '', 'cbk_test', DEFAULT_CODEBUDDY_MODEL_MAP);
    const cbDir = store.state.accounts.list.find((x) => x.id === cbId)!.dir;
    let listed: string[] = ['glm-5.2', 'kimi-k2'];
    accounts.registerModelMapSource({
      id: 'codebuddy',
      label: 'CodeBuddy 网关',
      autoUpdates: false,
      match: (c) => !!c.codebuddy,
      list: async () => listed,
      restore: (id) => accounts.replaceModelMap(id, DEFAULT_CODEBUDDY_MODEL_MAP),
    });
    expect(accounts.list().list.find((x) => x.id === cbId)!.modelMap).toEqual({ custom: false, autoUpdates: false, source: 'codebuddy' });
    expect(accounts.list().list.find((x) => x.id === plain.id)!.modelMap).toBeUndefined();

    const custom = { alias: { opus: { id: 'kimi-k2' } } };
    await accounts.saveModelMap(cbId, custom);
    expect(accounts.resolveApi(cbId, cbDir)).toMatchObject({ models: custom, modelsCustom: true });
    expect(accounts.list().list.find((x) => x.id === cbId)!.modelMap).toEqual({ custom: true, autoUpdates: false, source: 'codebuddy' });
    await expect(accounts.saveModelMap(cbId, {})).rejects.toMatchObject({ status: 400 });
    await expect(accounts.saveModelMap(plain.id, custom)).rejects.toMatchObject({ status: 400 });
    await expect(accounts.saveModelMap('nope', custom)).rejects.toMatchObject({ status: 404 });

    await accounts.saveModelMap(cbId, null);
    const back = accounts.resolveApi(cbId, cbDir)!;
    expect(back.modelsCustom).toBeUndefined();
    expect(back.models).toEqual(DEFAULT_CODEBUDDY_MODEL_MAP);
  });
  it('API 类型标签：旧数据按来源推断、手动改写、清空后不再推断、apiTagOf 与保存', async () => {
    loginFiles(base, 'u-default', 'Main');
    const a = makeAccounts({ extraDeps: { codebuddyBaseUrl: () => 'http://127.0.0.1:1/codebuddy', codebuddyInfo: () => ({ name: '我的 CB', loggedIn: true }) } });
    const { accounts, store } = a;
    const apiId = await accounts.saveApi({ baseUrl: 'https://x.test', apiKey: 'sk-aaaaaaaaaa', label: 'A' });
    const tagged = await accounts.saveApi({ baseUrl: 'https://y.test', apiKey: 'sk-bbbbbbbbbb', tag: ' WB ' });
    const cbId = await accounts.addCodeBuddyMain(seedBuddy(store), '', 'cbk_test', DEFAULT_CODEBUDDY_MODEL_MAP);
    const cbEntry = store.state.accounts.list.find((x) => x.id === cbId)!;
    // 主账号：备注取 CodeBuddy 账号名，tag = wb
    expect(cbEntry.label).toBe('我的 CB');
    expect(readApiConfig(cbEntry.dir)!.tag).toBeUndefined();
    expect(accounts.apiTagOf(apiId)).toBeNull();
    expect(accounts.apiTagOf(tagged)).toBe('wb');
    expect(accounts.apiTagOf(cbId)).toBe('wb');
    expect(accounts.apiTagOf('nope')).toBeNull();
    // 没有显式 tag 时按来源推断，磁盘上的过时映射和标签不参与计算。
    const raw = readJson(path.join(cbEntry.dir, 'cosyee-api.json'));
    writeJson(path.join(cbEntry.dir, 'cosyee-api.json'), { ...raw, tag: 'legacy', models: { fallback: 'old' } });
    expect(accounts.resolveApi(cbId, cbEntry.dir)?.models).toEqual(DEFAULT_CODEBUDDY_MODEL_MAP);
    expect(accounts.apiTagOf(cbId)).toBe('wb');
    // 只改类型：托管账号也行；空 = 清空且不再推断
    accounts.setApiTag(cbId, 'Team-1');
    expect(accounts.list().list.find((x) => x.id === cbId)!.apiTag).toBe('team-1');
    accounts.setApiTag(cbId, '');
    expect(accounts.apiTagOf(cbId)).toBeNull();
    expect(accounts.list().list.find((x) => x.id === cbId)!.apiTag).toBeUndefined();
    expect(() => accounts.setApiTag(cbId, 'bad tag!')).toThrow();
    expect(() => accounts.setApiTag(cbId, 'x'.repeat(17))).toThrow();
    expect(() => accounts.setApiTag('nope', 'a')).toThrow();
    // 重复生成主账号复用原账号，不覆盖用户改过的类型
    expect(await accounts.addCodeBuddyMain('buddy001', '', 'cbk_other', DEFAULT_CODEBUDDY_MODEL_MAP)).toBe(cbId);
    expect(accounts.apiTagOf(cbId)).toBeNull();
    // 普通 API 改配置不丢 tag，显式清空生效
    await accounts.saveApi({ id: tagged, baseUrl: 'https://y.test', label: 'B' });
    expect(accounts.apiTagOf(tagged)).toBe('wb');
    await accounts.saveApi({ id: tagged, baseUrl: 'https://y.test', tag: '' });
    expect(accounts.apiTagOf(tagged)).toBeNull();
  });

  it('类型组映射：账号单独配置 > 组映射 > 账号自身默认映射；env 与列表下发同一份，改组映射 / 改类型会停空闲进程、有执行中会话则拒绝', async () => {
    loginFiles(base, 'u-default', 'Main');
    const a = makeAccounts({ extraDeps: { codebuddyBaseUrl: () => 'http://127.0.0.1:1/codebuddy', codebuddyInfo: () => ({ name: 'CB', loggedIn: true }) } });
    const { accounts, store, events } = a;
    const own = { alias: { opus: { id: 'own-opus' } } };
    const grp = { alias: { opus: { id: 'group-opus' }, sonnet: { id: 'group-sonnet' } } };
    const dirOf = (id: string) => store.state.accounts.list.find((x) => x.id === id)!.dir;
    const plainFollow = await accounts.saveApi({ baseUrl: 'https://a.test', apiKey: 'sk-aaaaaaaaaa', tag: 'wb' });
    const plainOwn = await accounts.saveApi({ baseUrl: 'https://b.test', apiKey: 'sk-bbbbbbbbbb', tag: 'wb', models: own });
    const plainOther = await accounts.saveApi({ baseUrl: 'https://c.test', apiKey: 'sk-cccccccccc', tag: 'other' });
    const cbId = await accounts.addCodeBuddyMain(seedBuddy(store), '', 'cbk_test', DEFAULT_CODEBUDDY_MODEL_MAP);
    accounts.registerModelMapSource({
      id: 'codebuddy', label: 'CodeBuddy 网关', autoUpdates: false, match: (c) => !!c.codebuddy, list: async () => ['m1'],
      restore: (id) => accounts.replaceModelMap(id, DEFAULT_CODEBUDDY_MODEL_MAP),
    });
    const modelsOf = (id: string) => accounts.list().list.find((x) => x.id === id)!.api!.models;
    const envOf = (id: string) => claudeEnv(dirOf(id));

    // 没有组映射：各用各的；普通 API 自己配的映射视为单独配置
    expect(modelsOf(plainFollow)).toBeUndefined();
    expect(modelsOf(plainOwn)).toEqual(own);
    expect(modelsOf(cbId)).toEqual(DEFAULT_CODEBUDDY_MODEL_MAP);
    expect(accounts.resolveApi(plainOwn, dirOf(plainOwn))!.modelsCustom).toBe(true);

    events.length = 0;
    await accounts.saveApiGroupModelMap('wb', grp);
    expect(events).toContain('refresh');
    expect(accounts.list().list.find((x) => x.id === plainFollow)!.api!.models).toEqual(grp);
    expect(modelsOf(plainOwn)).toEqual(own);
    expect(modelsOf(plainOther)).toBeUndefined();
    expect(modelsOf(cbId)).toEqual(grp);
    expect(accounts.list().list.find((x) => x.id === cbId)!.modelMap).toMatchObject({ custom: false, followsGroup: true });
    expect(accounts.list().apiGroups).toEqual({ wb: { models: grp } });
    // env 与下发是同一份：组内跟随的用组映射，单独配置的用自己的，账号文件没被改写
    expect(envOf(plainFollow).ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('group-opus');
    expect(envOf(plainFollow).ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('group-sonnet');
    expect(envOf(cbId).ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('group-opus');
    expect(envOf(plainOwn).ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('own-opus');
    expect(envOf(plainOwn).ANTHROPIC_DEFAULT_SONNET_MODEL).toBeUndefined();
    expect(envOf(plainOther).ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
    expect(readApiConfig(dirOf(plainFollow))!.models).toBeUndefined();
    expect(readApiConfig(dirOf(cbId))!.models).toBeUndefined();
    expect(store.accountDb.get({ family: 'claude', id: cbId })!.api!.models).toEqual(DEFAULT_CODEBUDDY_MODEL_MAP);

    // CodeBuddy 主账号单独配置后优先于组映射；恢复默认（清单独配置）后重新跟随组
    await accounts.saveModelMap(cbId, own);
    expect(modelsOf(cbId)).toEqual(own);
    expect(envOf(cbId).ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('own-opus');
    await accounts.saveModelMap(cbId, null);
    expect(modelsOf(cbId)).toEqual(grp);

    // 改类型：换到没有组映射的类型 → 回到自身映射；有执行中的会话拒绝
    accounts.setApiTag(plainFollow, 'other');
    expect(modelsOf(plainFollow)).toBeUndefined();
    accounts.setApiTag(plainFollow, 'wb');
    expect(modelsOf(plainFollow)).toEqual(grp);

    // 清除组映射
    await accounts.saveApiGroupModelMap('wb', null);
    expect(accounts.list().apiGroups).toBeUndefined();
    expect(modelsOf(plainFollow)).toBeUndefined();
    expect(envOf(plainFollow).ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
    await expect(accounts.saveApiGroupModelMap('wb', {})).rejects.toMatchObject({ status: 400 });
    await expect(accounts.saveApiGroupModelMap('Bad Tag', grp)).rejects.toMatchObject({ status: 400 });
  });

  it('类型组映射：组内跟随的账号有执行中会话时拒绝修改；单独配置的账号不受影响', async () => {
    loginFiles(base, 'u-default', 'Main');
    const runningMap: Record<string, number> = {};
    const { accounts } = makeAccounts({ running: runningMap });
    const follow = await accounts.saveApi({ baseUrl: 'https://a.test', apiKey: 'sk-aaaaaaaaaa', tag: 'g1' });
    const own = await accounts.saveApi({ baseUrl: 'https://b.test', apiKey: 'sk-bbbbbbbbbb', tag: 'g1', models: { alias: { opus: { id: 'own' } } } });
    const grp = { alias: { opus: { id: 'x' } } };
    await accounts.saveApiGroupModelMap('g1', grp);
    expect(accounts.list().list.find((x) => x.id === follow)!.api!.models).toEqual(grp);
    runningMap[own] = 1; // 单独配置的账号不受组映射影响，运行中也不拦
    await accounts.saveApiGroupModelMap('g1', { alias: { opus: { id: 'y' } } });
    runningMap[follow] = 2;
    await expect(accounts.saveApiGroupModelMap('g1', null)).rejects.toMatchObject({ status: 409 });
    expect(() => accounts.setApiTag(follow, 'g2')).toThrow(/正在执行/);
  });

  it('占位默认账号：本机未登录时不插入 default；存在可用账号时 active 与 resolve 自动回落', async () => {
    const a = makeAccounts();
    const { accounts } = a;
    // 本机未登录且无其他账号：列表为空，但内部仍回落 default（由 CLI 自己提示登录）
    expect(accounts.list().list).toEqual([]);
    expect(accounts.has(DEFAULT_ID)).toBe(false);
    expect(accounts.activeId()).toBe(DEFAULT_ID);

    // 添加一个已登录账号后，active / resolve / subagent 自动回落到它
    const w1 = await addAccount(a, 'u-w1', 'Work1');
    expect(accounts.list().list.map((x) => [x.id, x.active])).toEqual([[w1.id, true]]);
    expect(accounts.activeId()).toBe(w1.id);
    expect(accounts.resolve('s-new')).toEqual({ id: w1.id, dir: w1.dir });
    expect(accounts.subagentClaudeId()).toBe(w1.id);
  });

  it.each(['本机', '独立目录'])('额度代次只读%s的公开身份，同大小同时间换号立即阻断，观测后只认新代', async kind => {
    let at = 1000;
    const resolveClaude = vi.fn(() => 'fake-claude');
    const fetchUsage = vi.fn(async () => null);
    if (kind === '本机') loginFiles(base, 'acct-one', 'Shared');
    const a = makeAccounts({ extraDeps: { now: () => ++at, resolveClaude, fetchUsage } });
    const { accounts, store } = a;
    const { id, dir } = kind === '本机' ? { id: DEFAULT_ID, dir: base } : await addAccount(a, 'acct-one', 'Shared');
    const db = store.accountDb;
    const key = { family: 'claude' as const, id };
    const row = () => db.get(key)!;
    const current = () => accounts.currentUsageGeneration(id);
    const observe = () => accounts.observeStatus(id, row().generation, new AbortController().signal);
    if (kind === '本机') {
      expect(current()).toBeUndefined();
      await observe();
    }
    const generation = row().generation;
    db.write([{ op: 'observe', key, generation, value: {
      at: ++at, quota: { kind: 'claude', info: { at, limits: [{ kind: 'session', severity: 'normal', percent: 41, resetsAt: null }] } },
    } }]);
    const before = row();
    expect(before.observation?.quota.value).toMatchObject({ info: { limits: [{ percent: 41 }] } });
    const revision = db.revision;
    const meta = path.join(dir, '.claude.json');
    const stamp = new Date(1700000000000);
    const writeIdentity = (accountUuid: string) => {
      writeJson(meta, { oauthAccount: { accountUuid, emailAddress: 'Shared@x.test' } });
      fs.utimesSync(meta, stamp, stamp);
    };
    setActiveConfigDir(path.join(tmp, 'unrelated'));
    const writes = vi.spyOn(db, 'write');
    const list = vi.spyOn(accounts, 'list');
    const snapshot = vi.spyOn(db, 'snapshot');
    const reads = vi.spyOn(fs, 'readFileSync');
    resolveClaude.mockClear();
    writeIdentity(' ACCT-ONE ');
    const original = fs.statSync(meta);
    expect(current()).toBe(generation);
    writeIdentity(' ACCT-TWO ');
    const changed = fs.statSync(meta);
    expect([changed.size, changed.mtimeMs]).toEqual([original.size, original.mtimeMs]);
    expect(current()).toBeUndefined();
    expect(reads.mock.calls.length).toBe(2);
    expect(reads.mock.calls.every(([file]) => file === meta)).toBe(true);
    writeJson(meta, { oauthAccount: { displayName: 'Shared' } });
    expect(current()).toBeUndefined();
    fs.writeFileSync(meta, '{');
    expect(current()).toBeUndefined();
    fs.rmSync(meta);
    expect(current()).toBeUndefined();
    writeIdentity('acct-one');
    reads.mockImplementationOnce(() => { throw new Error('模拟暂时不可读'); });
    expect(current()).toBeUndefined();
    expect(current()).toBe(generation);
    expect(reads.mock.calls.every(([file]) => file === meta)).toBe(true);
    expect(writes).not.toHaveBeenCalled();
    expect(db.revision).toBe(revision);
    expect(row()).toEqual(before);
    expect(list).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
    expect(resolveClaude).not.toHaveBeenCalled();
    expect(fetchUsage).not.toHaveBeenCalled();
    writeIdentity('acct-two');
    expect(current()).toBeUndefined();
    expect(await observe()).toBe(true);
    expect(current()).toBe(generation + 1);
    expect(row().observation?.quota.value).toBeNull();
    writeIdentity('acct-one');
    expect(current()).toBeUndefined();
  });

  it('额度代次拒绝未登记、登录中、清理锁、停用、移除和已关闭的账号', async () => {
    const a = makeAccounts();
    const { accounts, store } = a;
    const { id } = await addAccount(a, 'tracked', 'Tracked');
    const current = () => accounts.currentUsageGeneration(id);
    const db = store.accountDb;
    const generation = current();
    expect(generation).toBe(1);
    expect(accounts.currentUsageGeneration('missing')).toBeUndefined();
    const login = await a.launch(id);
    expect(current()).toBeUndefined();
    await a.h.facade.cancelLogin(login);
    expect(current()).toBe(generation);
    // 只在持有互斥时检查，拒绝取得清理租约，不执行任何清理。
    const blocked = vi.fn(() => { expect(current()).toBeUndefined(); return null; });
    const unexpected = () => { throw new Error('不应进入清理'); };
    await expect(purgeAccount({ family: 'claude', id, confirm: 'purge' }, {
      db, tryAcquire: blocked, read: unexpected, inspect: unexpected, completeAndReserveId: unexpected,
    })).rejects.toThrow('该账号仍被占用');
    expect(blocked).toHaveBeenCalledOnce();
    expect(current()).toBe(generation);
    store.setAccountDisabled('claude', id, true);
    expect(current()).toBeUndefined();
    store.setAccountDisabled('claude', id, false);
    expect(current()).toBe(3);
    await accounts.remove(id);
    expect(current()).toBeUndefined();
    const other = await addAccount(a, 'other', 'Other');
    expect(accounts.currentUsageGeneration(other.id)).toBe(1);
    accounts.dispose();
    expect(accounts.currentUsageGeneration(other.id)).toBeUndefined();
  });

  it('额度代次按 API、Kiro、CodeBuddy 原类型保护，不读取私有文件或采集订阅', async () => {
    const fetchUsage = vi.fn(async () => null);
    let loggingIn: string | undefined;
    const { accounts, store } = makeAccounts({ extraDeps: {
      codebuddyBaseUrl: () => 'http://127.0.0.1:1/mock', kiroLoggingIn: id => id === loggingIn, fetchUsage,
    } });
    const api = await accounts.saveApi({ baseUrl: '', apiKey: 'mock' });
    const buddy = await accounts.addCodeBuddyMain(seedBuddy(store), 'Buddy', 'mock', DEFAULT_CODEBUDDY_MODEL_MAP);
    const kiro = accounts.allocateKiroDir();
    writeApiConfig(kiro.dir, { baseUrl: '', apiKey: 'mock', authType: 'apiKey',
      kiro: { method: 'builderId', credentialId: 1, keyId: 2 } });
    accounts.commitNewKiro(kiro.id, kiro.dir, 'Kiro', undefined, undefined, 'host');
    const db = store.accountDb;
    const reads = vi.spyOn(fs, 'readFileSync');
    const revision = db.revision;
    for (const id of [api, buddy, kiro.id]) {
      const row = db.get({ family: 'claude', id })!;
      expect(accounts.currentUsageGeneration(id)).toBe(row.generation);
    }
    loggingIn = kiro.id;
    expect(accounts.currentUsageGeneration(kiro.id)).toBeUndefined();
    expect(db.revision).toBe(revision);
    expect(reads).not.toHaveBeenCalled();
    expect(fetchUsage).not.toHaveBeenCalled();
    store.setAccountDisabled('claude', api, true);
    expect(accounts.currentUsageGeneration(api)).toBeUndefined();
    await store.idle();
    store.closeAccounts();
    expect(accounts.currentUsageGeneration(buddy)).toBeUndefined();
  });

  it('本机只有邮箱证据时按规范化哈希识别，改显示名和短暂失读不换代', async () => {
    let now = 10;
    loginFiles(base, 'unused', 'Seed');
    const meta = path.join(base, '.claude.json');
    const write = (email: string, displayName: string) => writeJson(meta, { oauthAccount: { email, displayName } });
    write('Sample@example.test', 'First');
    const { accounts, store } = makeAccounts({ extraDeps: { now: () => ++now } });
    const row = () => store.accountDb.get({ family: 'claude', id: DEFAULT_ID })!;
    const observe = () => accounts.observeStatus(DEFAULT_ID, row().generation, new AbortController().signal);
    await observe();
    const initial = row();
    expect(initial.identityHash).toMatch(/^[0-9a-f]{64}$/);
    writeJson(meta, { oauthAccount: { emailAddress: ' SAMPLE@example.test ' } });
    expect(accounts.currentUsageGeneration(DEFAULT_ID)).toBe(initial.generation);
    write(' sample@example.test ', 'Renamed');
    expect(accounts.currentUsageGeneration(DEFAULT_ID)).toBe(initial.generation);
    await observe();
    expect(row().generation).toBe(initial.generation);
    expect(row().observation?.name).toBe('Renamed');
    const before = row();
    fs.rmSync(meta);
    expect(await observe()).toBe(false);
    expect(row()).toEqual(before);
    write('other@example.test', 'Renamed');
    expect(accounts.currentUsageGeneration(DEFAULT_ID)).toBeUndefined();
    await observe();
    expect(row().generation).toBe(initial.generation + 1);
    expect(accounts.currentUsageGeneration(DEFAULT_ID)).toBe(initial.generation + 1);
    expect(JSON.stringify(row())).not.toContain('@example.test');
  });

  it('非默认订阅外部换号和重登各只换一代，未知身份保持，旧资料和额度不复用', async () => {
    let at = 1000;
    const a = makeAccounts({ extraDeps: { now: () => ++at } });
    const { accounts, store } = a;
    const { id, dir } = await addAccount(a, 'initial-uuid', 'Shared');
    const key = { family: 'claude' as const, id };
    const db = store.accountDb;
    const row = () => db.get(key)!;
    const observe = (generation = row().generation) => accounts.observeStatus(id, generation, new AbortController().signal);
    const initial = row();
    expect(initial.generation).toBe(1);
    expect(initial.identityHash).toMatch(/^[a-f0-9]{64}$/);
    fs.rmSync(path.join(dir, '.credentials.json'));
    expect(await observe()).toBe(false);
    expect(row()).toEqual(initial);
    writeJson(path.join(dir, '.claude.json'), { oauthAccount: { displayName: 'Unknown' } });
    expect(await observe()).toBe(false);
    expect(row()).toEqual(initial);
    loginFiles(dir, 'initial-uuid', 'Shared');
    db.write([{ op: 'observe', key, generation: 1, value: {
      at: ++at, nickname: 'old-profile', login: { status: 'loggedIn', lastLoginAt: at },
      quota: { kind: 'claude', info: { at, limits: [{ kind: 'session', severity: 'normal', percent: 10, resetsAt: null }] } },
      lastTest: { ok: true, model: 'old-model', at, ms: 1 },
    } }]);
    await observe();
    expect(row().generation).toBe(1);
    expect(row().observation?.quota.value).toBeTruthy();
    const same = row();
    writeJson(path.join(dir, '.claude.json'), { oauthAccount: { displayName: 'Unknown' } });
    expect(await observe()).toBe(false);
    expect(row()).toEqual(same);
    loginFiles(dir, 'external-uuid', 'Shared');
    const revision = db.revision;
    expect(await observe()).toBe(true);
    expect(db.revision).toBe(revision + 1);
    const changed = row();
    expect(changed.generation).toBe(2);
    expect(changed.identityHash).toMatch(/^[a-f0-9]{64}$/);
    expect(changed.identityHash).not.toBe(initial.identityHash);
    expect(changed.observation).toMatchObject({ name: 'Shared', login: { status: 'loggedIn', lastLoginAt: null },
      quota: { value: null, checkedAt: null } });
    expect(changed.observation?.nickname).toBeUndefined();
    expect(changed.observation?.lastTest).toBeUndefined();
    expect(await observe(1)).toBe(false);
    expect(row()).toEqual(changed);
    for (const uuid of ['external-uuid', 'initial-uuid']) {
      const before = row();
      const login = await a.launch(id);
      loginFiles(dir, uuid, 'Shared');
      const revision = db.revision;
      a.proc().exit(0);
      if (uuid === 'initial-uuid') {
        expect((await a.h.wait(login, 'failed')).error).toBe('登录的不是同一个账号');
        expect(db.revision).toBe(revision);
        expect(row()).toEqual(before);
        expect(readJson(path.join(dir, '.claude.json')).oauthAccount.accountUuid).toBe('external-uuid');
        loginFiles(dir, uuid, 'Shared');
        expect(await observe(before.generation)).toBe(true);
      } else await a.h.wait(login, 'done');
      expect(db.revision).toBe(revision + 1);
      expect(row().generation).toBe(before.generation + 1);
      expect(row().identityHash).toBe(uuid === 'external-uuid' ? changed.identityHash : initial.identityHash);
      expect(row().observation?.login.lastLoginAt).toBe(uuid === 'external-uuid' ? at : null);
      expect(JSON.stringify(row())).not.toMatch(/-uuid|@x\.test/);
    }
  });

  it('本机换号、退出仅各换一代，隔离旧额度、资料和迟到采集，不推断登录时间', async () => {
    let at = 1000;
    loginFiles(base, 'local-one', 'One');
    const { accounts, store } = makeAccounts({ extraDeps: { now: () => ++at } });
    const db = store.accountDb;
    const key = { family: 'claude' as const, id: DEFAULT_ID };
    const row = () => db.get(key)!;
    const observe = (generation = row().generation) => accounts.observeStatus(DEFAULT_ID, generation, new AbortController().signal);
    const initial = row().generation;
    expect(await observe()).toBe(true);
    const generation = row().generation;
    expect(generation).toBe(initial + 1);
    const firstHash = row().identityHash;
    expect(firstHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(row())).not.toContain('local-one');
    db.write([{ op: 'observe', key, generation, value: {
      at: ++at, login: { status: 'loggedIn', lastLoginAt: at }, nickname: 'old-profile',
      quota: { kind: 'claude', info: { at, limits: [{ kind: 'session', severity: 'normal', percent: 10, resetsAt: null }] } },
      lastTest: { ok: true, model: 'old-model', at, ms: 1 },
    } }]);
    const cred = path.join(base, '.credentials.json');
    writeJson(cred, { claudeAiOauth: { accessToken: 'renewing', expiresAt: 1 } });
    await observe();
    expect(row().generation).toBe(generation);
    expect(row().observation?.quota.value).toBeTruthy();
    expect(row().observation?.login.lastLoginAt).toBeTruthy();
    const unchanged = row();
    fs.writeFileSync(cred, '{');
    expect(await observe()).toBe(false);
    expect(row()).toEqual(unchanged);
    loginFiles(base, 'local-two', 'Two');
    expect(await observe()).toBe(true);
    expect(row().generation).toBe(generation + 1);
    expect(row().identityHash).not.toBe(firstHash);
    expect(row().observation).toMatchObject({ name: 'Two', login: { status: 'loggedIn', lastLoginAt: null },
      quota: { value: null, checkedAt: null } });
    expect(row().observation?.nickname).toBeUndefined();
    expect(row().observation?.lastTest).toBeUndefined();
    expect(await observe(generation)).toBe(false);
    fs.rmSync(cred);
    fs.rmSync(path.join(base, '.claude.json'));
    await observe();
    await observe();
    expect(row().generation).toBe(generation + 2);
    expect(row().identityHash).toBeUndefined();
    expect(row().observation?.login.status).toBe('loggedOut');
  });

  it('隐藏的本机仅凭可信身份变化解除隐藏，原子写入新身份和新代登录', async () => {
    loginFiles(base, 'local-hidden', 'First');
    const { accounts, store } = makeAccounts();
    const row = () => store.accountDb.get({ family: 'claude', id: DEFAULT_ID })!;
    const observe = () => accounts.observeStatus(DEFAULT_ID, row().generation, new AbortController().signal);
    await observe();
    await accounts.remove(DEFAULT_ID);
    const hidden = row();
    expect(accounts.currentUsageGeneration(DEFAULT_ID)).toBeUndefined();
    expect(await observe()).toBe(false);
    const meta = path.join(base, '.claude.json');
    fs.writeFileSync(meta, '{');
    expect(await observe()).toBe(false);
    writeJson(meta, { oauthAccount: { displayName: 'Label' } });
    expect(await observe()).toBe(false);
    expect(accounts.has(DEFAULT_ID)).toBe(false);
    expect(row()).toEqual(hidden);
    loginFiles(base, 'local-after', 'After');
    expect(accounts.currentUsageGeneration(DEFAULT_ID)).toBeUndefined();
    const rev = store.accountDb.revision;
    expect(await observe()).toBe(true);
    expect(store.accountDb.revision).toBe(rev + 1);
    expect(row().generation).toBe(hidden.generation + 1);
    expect(accounts.currentUsageGeneration(DEFAULT_ID)).toBe(hidden.generation + 1);
    expect(row().hiddenIdentity).toBeUndefined();
    expect(row().identityHash).toMatch(/^[a-f0-9]{64}$/);
    expect(row().identityHash).not.toBe(hidden.identityHash);
    expect(row().observation?.name).toBe('After');
    await observe();
    expect(row().generation).toBe(hidden.generation + 1);
  });

  it('移除 default：不碰本机凭据，记入 hiddenLocalAccounts；token 刷新不复现，本机换号后自动重现；移除当前账号自动回落', async () => {
    loginFiles(base, 'u-local-1', 'Local1');
    const credPath = path.join(base, '.credentials.json');
    const metaPath = path.join(base, '.claude.json');
    const a = makeAccounts();
    const { accounts, store } = a;
    const w1 = await addAccount(a, 'u-w1', 'Work1');
    a.sessionStore.bind('s-def', { engine: 'claude', accountId: DEFAULT_ID });

    expect(accounts.list().list.map((x) => x.id)).toEqual([DEFAULT_ID, w1.id]);
    await accounts.remove(DEFAULT_ID);

    // 本机凭据完好无损
    expect(fs.existsSync(credPath)).toBe(true);
    expect(fs.existsSync(metaPath)).toBe(true);
    expect(store.getHiddenLocalAccount('claude')).toMatch(/^uuidHash:[0-9a-f]{64}$/);
    expect(store.getHiddenLocalAccount('claude')).not.toContain('u-local-1');
    // 列表中不再出现 default，且 active 自动回落到 w1
    expect(accounts.list().list.map((x) => [x.id, x.active])).toEqual([[w1.id, true]]);
    expect(accounts.activeId()).toBe(w1.id);
    expect(accounts.has(DEFAULT_ID)).toBe(false);
    // 绑定到 default 的会话标 accountMissing=true，禁止回落
    expect(accounts.sessionAccountState('s-def')).toEqual({ id: DEFAULT_ID, missing: true });
    expect(() => accounts.resolve('s-def')).toThrow(/重新选择/);

    // 同一账号 token 刷新不能导致重新出现
    writeJson(credPath, { claudeAiOauth: { accessToken: 'tok-refreshed-2', refreshToken: 'ref-2', subscriptionType: 'pro' } });
    expect(accounts.list().list.map((x) => x.id)).toEqual([w1.id]);

    // 本机登录换成另一个账号后，hidden 自动失效、default 重新出现
    loginFiles(base, 'u-local-2', 'Local2');
    expect(accounts.list().list.map((x) => x.id)).toEqual([DEFAULT_ID, w1.id]);
    expect(accounts.has(DEFAULT_ID)).toBe(true);
  });

  it('移除运行中账号：旧 force 不能绕过占用保护，空闲后只登记墓碑并切换 active', async () => {
    loginFiles(base, 'u-default', 'Main');
    const running: Record<string, number> = {};
    const stoppedDelegate: string[] = [];
    const stoppedMain: string[] = [];
    const store = openStore(path.join(tmp, 'state-force.json'));
    const accounts = new Accounts({
      store,
      running: (id) => (id ? running[id] ?? 0 : 0),
      stop: async (pred) => {
        for (const id of Object.keys(running)) {
          if (!pred || pred(id)) {
            stoppedMain.push(id);
            running[id] = 0;
          }
        }
      },
      stopDelegate: (id) => {
        stoppedDelegate.push(id);
      },
      onChanged: () => {},
    });
    instances.push(accounts);
    const dirW1 = path.join(root, 'w1force01');
    fs.mkdirSync(dirW1, { recursive: true });
    loginFiles(dirW1, 'u-w1', 'Work1');
    store.accountDb.write([{ op: 'add', directoryPlace: 'host', family: 'claude', account: { id: 'w1force01', label: 'Work1', dir: dirW1, createdAt: 100 } }]);
    accounts.setDefaultAccount('w1force01');
    running['w1force01'] = 2;

    await expect(accounts.remove('w1force01')).rejects.toMatchObject({ status: 409 });
    await expect(accounts.remove('w1force01', { force: true })).rejects.toMatchObject({ status: 409 });
    expect(stoppedDelegate).toEqual([]);
    expect(stoppedMain).toEqual([]);
    expect(accounts.activeId()).toBe('w1force01');
    running['w1force01'] = 0;
    await accounts.remove('w1force01');
    expect(fs.existsSync(dirW1)).toBe(true);
    expect(accounts.list().list.map((x) => x.id)).toEqual([DEFAULT_ID]);
    expect(accounts.activeId()).toBe(DEFAULT_ID);
  });

  it('isDefaultVisible 按文件状态缓存默认账号的重复读取，凭据变化后立即失效', () => {
    const { accounts } = makeAccounts();
    const cjFile = path.join(base, '.claude.json');
    const credsFile = path.join(base, '.credentials.json');
    const readSpy = vi.spyOn(fs, 'readFileSync');
    try {
      loginFiles(base, 'u-cache-1', 'Alice');
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000);
      expect(accounts.isDefaultVisible()).toBe(true);
      const readsAfterFirst = readSpy.mock.calls.filter((c) => String(c[0]) === cjFile || String(c[0]) === credsFile).length;
      expect(readsAfterFirst).toBe(2);

      expect(accounts.isDefaultVisible()).toBe(true);
      const readsAfterSecond = readSpy.mock.calls.filter((c) => String(c[0]) === cjFile || String(c[0]) === credsFile).length;
      expect(readsAfterSecond).toBe(2);

      fs.rmSync(credsFile);
      expect(accounts.isDefaultVisible()).toBe(false);
      const readsAfterRemove = readSpy.mock.calls.filter((c) => String(c[0]) === cjFile || String(c[0]) === credsFile).length;
      expect(readsAfterRemove).toBeGreaterThan(2);

      loginFiles(base, 'u-cache-2', 'Bob Updated');
      expect(accounts.isDefaultVisible()).toBe(true);
    } finally {
      readSpy.mockRestore();
    }
  });

  it('isDefaultVisible 不缓存登录文件被占用时读出的未登录结果，文件未变化也能恢复', () => {
    const { accounts } = makeAccounts();
    const credsFile = path.join(base, '.credentials.json');
    loginFiles(base, 'u-busy-1', 'Alice');
    const real = fs.readFileSync;
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (String(file) === credsFile) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return (real as (...a: unknown[]) => unknown)(file, ...rest);
    }) as typeof fs.readFileSync);
    try {
      expect(accounts.isDefaultVisible()).toBe(false);
    } finally {
      readSpy.mockRestore();
    }
    expect(accounts.isDefaultVisible()).toBe(true);
  });

  it('isDefaultVisible 在取登录文件状态持续失败期间换号，不沿用旧身份', async () => {
    const { accounts } = makeAccounts();
    loginFiles(base, 'u-stat-1', 'Alice');
    await accounts.remove(DEFAULT_ID);
    const busy = new Set(['.claude.json', '.credentials.json'].map((name) => path.join(base, name)));
    const real = fs.statSync;
    const statSpy = vi.spyOn(fs, 'statSync').mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => {
      if (busy.has(String(file))) throw Object.assign(new Error('denied'), { code: 'EPERM' });
      return (real as (...a: unknown[]) => unknown)(file, ...rest);
    }) as typeof fs.statSync);
    try {
      expect(accounts.isDefaultVisible()).toBe(false);
      loginFiles(base, 'u-stat-2', 'Bob');
      expect(accounts.isDefaultVisible()).toBe(true);
    } finally {
      statSpy.mockRestore();
    }
  });
});
