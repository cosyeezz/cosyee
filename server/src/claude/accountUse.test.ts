import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Accounts, type AccountsDeps } from '../accounts/index.js';
import { AccountDatabase, type AccountKey } from '../accounts/database.js';
import { emptyFields } from '../accounts/account-migration.js';
import { acquireAccountUse, accountUseCount, createAccountPurge } from '../accounts/account-purge.js';
import { migrateSession } from '../engine/host/migrateCodex.js';
import { Manager, type ManagerOptions } from './manager.js';
import { executeAgent, type AgentDeps } from '../scheduler/executors/agent.js';
import type { DelegateBackend } from '../delegate/backend.js';
import { SessionStore } from '../session/store.js';
import { StopStore } from '../stops.js';
import { StateStore } from '../workspaces.js';
import { delegateQuota } from '../delegate/quota.js';
import { setClaudeRateLimitListener } from '../ledger/collect/claudeSnapshots.js';
import { setLedgerSink } from '../ledger/sink.js';
import { fakeMainHost, type FakeMain, type FakeMainHost } from '../engine/testing/fakeMain.js';

/** 主会话每次拉起时调用；用例让它抛错表示没拉起来 */
const spawn = vi.fn();
/** 已拉起的主会话。收到关闭只停止接收消息，用例调用 exit 才算退出 */
const children: FakeMain[] = [];
let host: FakeMainHost;

function launchable(runner: FakeMain) {
  runner.holdExit = true;
  const launch = () => {
    if (runner.alive || runner.holdingForRestart) return;
    try { spawn(); } catch (error) { runner.holdExit = false; throw error; }
    children.push(runner);
  };
  const start = runner.start.bind(runner), send = runner.send.bind(runner), inject = runner.inject.bind(runner);
  runner.start = () => { launch(); start(); };
  runner.send = (...args) => { launch(); send(...args); };
  runner.inject = (...args) => { launch(); inject(...args); };
}

vi.mock('../engine/host/migrateCodex.js', () => ({ migrateSession: vi.fn() }));

let dir: string;
let db: AccountDatabase;
let other: AccountDatabase;
let manager: Manager;
const key = (id: string, family: AccountKey['family'] = 'claude') => ({ family, id });
const count = (id: string, family?: AccountKey['family']) => accountUseCount(other, key(id, family), 'operation');
const useAccount = (account: AccountKey) => acquireAccountUse(db, account);
const ids = ['original', 'next'];

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.mocked(migrateSession).mockReset();
  spawn.mockReset();
  host = fakeMainHost({ prepare: launchable });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-use-'));
  const file = path.join(dir, 'accounts.sqlite');
  const fields = emptyFields();
  db = new AccountDatabase({ file, legacy: { raw: fields, sanitized: fields, groupsFile: null } });
  other = new AccountDatabase({ file, requireMigrated: true });
  for (const family of ['claude', 'agy', 'codex', 'pi'] as const) for (const id of ids) {
    const home = path.join(dir, family, id);
    fs.mkdirSync(home, { recursive: true });
    const account = { id, dir: home, label: id, createdAt: 1 };
    db.write([{ op: 'add', family, account: family === 'pi'
      ? { ...account, provider: 'mock', authType: 'oauth' } : account }]);
  }
});
afterEach(async () => {
  await manager?.shutdown(0);
  for (const child of children.splice(0)) child.exit();
  other?.close();
  db?.close();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(family: 'claude' | 'codex' = 'claude', extra: Partial<ManagerOptions> = {}) {
  let bound = 'original';
  const bind = vi.fn((_: string, id: string) => { bound = id; });
  const engineAccount = vi.fn((_: string, id = 'original') => ({ id, dir: path.join(dir, family, id) }));
  const state = new StateStore(path.join(dir, `state-${Math.random().toString(36).slice(2)}.json`), { groupsFile: null });
  const sessionStore = extra.sessionStore ?? new SessionStore({ state, enginesFile: path.join(dir, `engines-${Math.random().toString(36).slice(2)}.json`) });
  if (!extra.sessionStore) {
    if (family === 'codex') {
      sessionStore.bind('session', { engine: family, accountId: bound, nativeId: 'saved' });
      sessionStore.setConfig('session', { model: 'model', effort: 'medium' });
    } else {
      sessionStore.bind('session', { engine: 'claude', accountId: bound });
    }
    const origBind = sessionStore.bind.bind(sessionStore);
    vi.spyOn(sessionStore, 'bind').mockImplementation((sid, input) => {
      if (input.accountId) bind(sid, input.accountId);
      origBind(sid, input);
    });
  }
  manager = new Manager({
    dual: host.dual,
    deferRecover: true, useAccount, engineAccount,
    sessionStore,
    dots: {
      stateDir: dir, takeInflight: () => [], allInflight: () => ({}),
      getInflight: () => null, setBackground: vi.fn(), markInflight: vi.fn(), clearInflight: vi.fn(), setStop: vi.fn(),
      setRunning: vi.fn(), setWaiting: vi.fn(), isRunning: () => false, turnFinished: vi.fn(),
    } as unknown as ManagerOptions['dots'],
    sessions: { findCwd: async () => dir, locate: async () => ({}), locateSync: () => ({}) } as unknown as ManagerOptions['sessions'],
    accounts: {
      resolve: () => { throw new Error('不应重新选择来源'); }, prepare: vi.fn(),
      boundAccount: () => bound, validateTarget: () => ({ ok: true, dir: null }),
    },
    ...extra,
  });
  vi.spyOn(manager.coordinator.recovery, 'resumeSession').mockResolvedValue();
  vi.spyOn(manager.coordinator, 'drainSession').mockResolvedValue('idle');
  vi.spyOn(manager, 'awaitRunnerExit').mockResolvedValue();
  vi.spyOn(manager, 'hasPendingPrompt').mockReturnValue(false);
  return { bind, engineAccount, sessionStore, start: () => manager.switchSessionAccount('session', 'next') };
}

async function assertBusy(id: string) {
  const account = key(id);
  const store = { accountDb: other, state: { accounts: { list: [other.get(account)] } } } as unknown as AccountsDeps['store'];
  const accounts = new Accounts({
    store, running: () => 0, stop: vi.fn(), onChanged: vi.fn(), resolveClaude: () => null,
  });
  try {
    await expect(accounts.remove(id)).rejects.toMatchObject({ status: 409 });
    expect(other.get(account)?.removedAt).toBeNull();
  } finally {
    accounts.dispose();
  }
  const inspect = vi.fn(() => { throw new Error('不应进入清理'); });
  await expect(createAccountPurge(other, { inspect })({ ...account, confirm: 'purge' })).rejects.toThrow('占用');
  expect(inspect).not.toHaveBeenCalled();
}

it('查找目录、排空和退出期间跨连接挡住移除及清理，绑定后释放', async () => {
  const h = fixture();
  const exit = deferred<void>();
  vi.mocked(manager.awaitRunnerExit).mockReturnValue(exit.promise);
  const result = h.start();
  expect(ids.map(id => count(id))).toEqual([1, 1]);
  await vi.waitFor(() => expect(manager.awaitRunnerExit).toHaveBeenCalled());
  try {
    for (const id of ids) await assertBusy(id);
    expect(h.bind).not.toHaveBeenCalled();
  } finally {
    exit.resolve();
  }
  expect(await result).toEqual({ ok: true });
  expect(h.bind).toHaveBeenCalledWith('session', 'next');
  expect(ids.map(id => count(id))).toEqual([0, 0]);
});

it.each(['original', 'next'])('等待退出时 %s 停用不改绑', async id => {
  const h = fixture();
  vi.mocked(manager.awaitRunnerExit).mockImplementationOnce(async () => {
    other.write([{ op: 'patch', key: key(id), patch: { disabled: true } }]);
  });
  expect((await h.start()).ok).toBe(false);
  expect(h.bind).not.toHaveBeenCalled();
  expect(ids.map(id => count(id))).toEqual([0, 0]);
});

it('取消排空后等任务退场再释放两端', async () => {
  const h = fixture();
  const wait = deferred<'idle'>();
  vi.mocked(manager.coordinator.drainSession).mockReturnValue(wait.promise);
  const result = h.start();
  await vi.waitFor(() => expect(manager.coordinator.drainSession).toHaveBeenCalled());
  expect(manager.cancelSessionSwitch('session')).toBe(true);
  expect(ids.map(id => count(id))).toEqual([1, 1]);
  wait.resolve('idle');
  expect((await result).ok).toBe(false);
  expect(h.bind).not.toHaveBeenCalled();
  expect(ids.map(id => count(id))).toEqual([0, 0]);
});

it('已停用的来源允许显式改绑，继续保留历史', async () => {
  const h = fixture();
  db.write([{ op: 'patch', key: key('original'), patch: { disabled: true } }]);
  expect(await h.start()).toEqual({ ok: true });
  expect(h.bind).toHaveBeenCalledWith('session', 'next');
  expect(other.get(key('original'))?.disabled).toBe(true);
  expect(count('next')).toBe(0);
});

it('目标失效在排空前拒绝，不动来源', async () => {
  const h = fixture();
  db.write([{ op: 'remove', key: key('next'), at: 2 }]);
  expect((await h.start()).ok).toBe(false);
  expect(manager.coordinator.drainSession).not.toHaveBeenCalled();
  expect(h.bind).not.toHaveBeenCalled();
  expect(ids.map(id => count(id))).toEqual([0, 0]);
});

it('额度重置自动换号不能绕过失效的原绑定', async () => {
  const h = fixture('claude', {
    stops: { get: () => ({ state: 'waiting', onReset: 'switch' }), onChange: vi.fn() } as unknown as ManagerOptions['stops'],
  });
  db.write([{ op: 'remove', key: key('original'), at: 2 }]);
  expect((await manager.switchSessionAccount('session', 'next', { run: true })).ok).toBe(false);
  expect(h.bind).not.toHaveBeenCalled();
  expect(manager.coordinator.drainSession).not.toHaveBeenCalled();
  expect(count('next')).toBe(0);
});

const config = { model: 'sonnet', effort: 'medium' } as const;
function mainSession(extra: Partial<ManagerOptions> = {}) {
  const h = fixture('claude', { claudePath: 'mock-claude', ...extra });
  const accounts = manager['accounts']!;
  vi.spyOn(accounts, 'resolve').mockImplementation(sid => {
    const id = accounts.boundAccount!(sid) ?? 'original';
    return { id, dir: path.join(dir, 'claude', id) };
  });
  const idle = vi.fn();
  accounts.onProcessesIdle = idle;
  return {
    ...h, accounts, idle,
    probe: () => manager['startProbe']('session', dir),
    send: async () => {
      await manager.coordinator.recovery.startRecovery();
      return manager['sendInternal']('session', dir, 'hello', config);
    },
  };
}

function scheduled(bound: string | null, existing: boolean) {
  const bind = vi.fn((_: string, id: string) => { bound = id; });
  const h = mainSession({ accounts: {
    resolve: () => ({ id: bound ?? 'original', dir: null }),
    boundAccount: () => bound, prepare: vi.fn(),
    sessionAccountState: () => ({ id: bound ?? 'original', missing: false }),
    validateTarget: () => ({ ok: true, dir: null }),
  } });
  const sessionStore = manager['sessionStore']!;
  const origBind = sessionStore.bind.bind(sessionStore);
  vi.spyOn(sessionStore, 'bind').mockImplementation((sid, input) => {
    if (input.accountId) bind(sid, input.accountId);
    origBind(sid, input);
  });
  const find = vi.spyOn(manager['sessions'], 'findCwd').mockResolvedValue(existing ? dir : null);
  const defaults = vi.spyOn(manager, 'defaultConfigForAccount');
  const deliver = vi.spyOn(manager, 'deliverSessionMessage');
  const id = '12345678-1234-4123-8234-123456789abc';
  const onSession = vi.fn((sid: string) => {
    for (const cb of manager['turnEndListeners'].get(sid) ?? []) cb({ ok: true, msgId: id });
  });
  const run = { id, onSession, number: 1, taskName: 'test', signal: new AbortController().signal };
  const deps: AgentDeps = {
    manager, backendFor: vi.fn(), toolkitCommand: 'fake', defaultClaudeAccount: vi.fn(() => 'original'),
  };
  const execute = (account?: string, signal = run.signal) => executeAgent({
    kind: 'agent', backend: 'claude', cwd: dir, prompt: 'test', account,
    session: existing ? 'reuse' : 'new', sessionId: existing ? 'session' : undefined,
  }, { ...run, signal }, deps);
  return { ...h, bind, find, defaults, deliver, onSession, execute, run, deps };
}

it.each(['停用', '移除', '不存在', '登录中'])('计划任务指定账号%s，新建和无绑定续接都不能启动默认号', async mode => {
  const h = scheduled(null, false);
  if (mode === '停用') db.write([{ op: 'patch', key: key('next'), patch: { disabled: true } }]);
  if (mode === '移除') db.write([{ op: 'remove', key: key('next'), at: 2 }]);
  if (mode === '登录中') h.accounts.validateTarget = () => ({ ok: false, code: 400, error: 'private-error' });
  const account = mode === '不存在' ? 'absent' : 'next';
  for (const session of ['new', 'reuse'] as const) {
    const result = await executeAgent({
      kind: 'agent', backend: 'claude', session, sessionId: session === 'reuse' ? 'session' : undefined,
      cwd: dir, prompt: 'test', account,
    }, h.run, h.deps);
    expect(result).toEqual({ status: 'fail', summary: expect.stringContaining('账号不可用') });
    expect(result.summary).not.toContain('private-error');
  }
  for (const fn of [h.defaults, h.deps.defaultClaudeAccount, h.onSession, h.bind, h.deliver, spawn]) expect(fn).not.toHaveBeenCalled();
  expect(count('next')).toBe(0);
});

it.each(['原绑定缺失', '解析到别的号', '读取异常'])('计划任务%s，拒绝投递且不泄露内部原因', async mode => {
  const h = scheduled('next', true);
  if (mode === '原绑定缺失') h.accounts.sessionAccountState = () => ({ id: 'next', missing: true });
  if (mode === '解析到别的号') vi.mocked(h.accounts.resolve).mockReturnValue({ id: 'original', dir: null });
  if (mode === '读取异常') h.accounts.validateTarget = () => { throw new Error('private-error'); };
  const result = await h.execute();
  expect(result).toEqual({ status: 'fail', summary: expect.stringContaining('账号不可用') });
  expect(result.summary).not.toContain('private-error');
  for (const fn of [h.defaults, h.onSession, h.bind, h.deliver, spawn]) expect(fn).not.toHaveBeenCalled();
  expect(count('next')).toBe(0);
});

it('计划任务拒绝冲突、失效原绑定，显式切换后允许复用', async () => {
  const h = scheduled('original', true);
  await manager.coordinator.recovery.startRecovery();
  expect(await h.execute('next')).toMatchObject({ status: 'fail', summary: expect.stringContaining('显式切换') });
  db.write([{ op: 'patch', key: key('original'), patch: { disabled: true } }]);
  expect((await h.execute()).status).toBe('fail');
  expect((await h.execute('next')).status).toBe('fail');
  for (const fn of [h.defaults, h.onSession, h.bind, h.deliver, spawn]) expect(fn).not.toHaveBeenCalled();
  expect(await h.start()).toEqual({ ok: true });
  expect((await h.execute('next')).status).toBe('ok');
  expect(manager.runnerAccount('session')).toBe('next');
  expect(spawn).toHaveBeenCalledOnce();
  expect(count('next')).toBe(1);
  children[0]!.exit();
  expect(count('next')).toBe(0);
});

it.each([
  [false, null, 'next', 'next'], [true, null, 'next', 'next'],
  [false, null, undefined, 'original'], [true, null, undefined, 'original'],
  [true, 'next', undefined, 'next'],
] as const)('计划任务 existing=%s 原绑定=%s 指定=%s，实际启动 %s', async (existing, bound, account, expected) => {
  const h = scheduled(bound, existing);
  await manager.coordinator.recovery.startRecovery();
  const result = await h.execute(account);
  expect(result.status).toBe('ok');
  expect(h.defaults).toHaveBeenCalledWith(result.sessionId, expected);
  expect(h.onSession).toHaveBeenCalledWith(result.sessionId);
  expect(manager.runnerAccount(result.sessionId!)).toBe(expected);
  expect(h.accounts.boundAccount!(result.sessionId!)).toBe(expected);
  expect(spawn).toHaveBeenCalledOnce();
  expect(count(expected)).toBe(1);
  children[0]!.exit();
  expect(count(expected)).toBe(0);
});

it.each(['停用', '换代', '改绑', '交接校验失败', '取消'])('计划任务查找目录期间%s，不回落或改写会话', async mode => {
  const h = scheduled(null, false);
  const wait = deferred<string | null>();
  h.find.mockReturnValue(wait.promise);
  const controller = new AbortController();
  const result = h.execute('next', controller.signal);
  expect(count('next')).toBe(1);
  expect(h.find).toHaveBeenCalledOnce();
  if (mode === '停用' || mode === '换代') {
    other.write([{ op: 'patch', key: key('next'), patch: { disabled: true } }]);
    if (mode === '换代') other.write([{ op: 'patch', key: key('next'), patch: { disabled: false } }]);
  }
  if (mode === '改绑') h.accounts.boundAccount = () => 'original';
  if (mode === '交接校验失败') vi.spyOn(manager, 'modelAvailableOnAccount').mockReturnValue(false);
  if (mode === '取消') controller.abort(new Error('取消'));
  wait.resolve(null);
  if (mode === '取消') await expect(result).rejects.toThrow('取消');
  else expect(await result).toMatchObject({ status: 'fail', summary: expect.stringContaining('账号不可用') });
  expect(h.onSession).not.toHaveBeenCalled();
  expect(h.bind).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
  expect(count('next')).toBe(0);
});

it('计划任务 Kiro CLI 不可使用同名的非 Kiro 主账号', async () => {
  const h = scheduled(null, false);
  h.accounts.isKiro = () => false;
  const failed = await executeAgent({
    kind: 'agent', backend: 'kirocli', session: 'new', cwd: dir, prompt: 'test', account: 'next',
  }, h.run, h.deps);
  expect(failed.status).toBe('fail');
  expect(h.deps.backendFor).not.toHaveBeenCalled();
  expect(count('next')).toBe(0);
});

it.each(['codex', 'agy', 'pi', 'kirocli'] as const)('计划任务 %s 按真实族和原绑定持有占用，取消后等后端退出', async backend => {
  const h = scheduled(null, false);
  const family = backend === 'kirocli' ? 'claude' : backend;
  h.accounts.isKiro = id => id === 'original';
  const wait = deferred<void>();
  const controller = new AbortController();
  const run = vi.fn<DelegateBackend['run']>(async o => {
    await wait.promise;
    o.signal.throwIfAborted();
    return { response: '', sessionId: 'session', stopReason: 'end_turn', toolCalls: 0 };
  });
  const backendFor = vi.fn(() => ({ id: backend, label: backend, available: () => true, models: vi.fn(), run }));
  const execute = () => executeAgent({
    kind: 'agent', backend, session: 'reuse', sessionId: 'session', cwd: dir, prompt: 'test', account: 'next',
  }, { ...h.run, signal: controller.signal, backendAccount: 'original' }, { ...h.deps, backendFor });
  const otherFamily = family === 'claude' ? 'pi' : 'claude';
  db.write([{ op: 'patch', key: key('original', otherFamily), patch: { disabled: true } }]);
  const result = execute();
  expect(run).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'original', routeAccountId: 'next' }));
  expect(count('original', family)).toBe(1);
  expect(count('original', otherFamily)).toBe(0);
  expect(count('next', family)).toBe(0);
  controller.abort(new Error('超时'));
  expect(count('original', family)).toBe(1);
  wait.resolve();
  await expect(result).rejects.toThrow('超时');
  expect(count('original', family)).toBe(0);
  db.write([{ op: 'remove', key: key('original', family), at: 2 }]);
  const failed = await executeAgent({
    kind: 'agent', backend, session: 'reuse', sessionId: 'session', cwd: dir, prompt: 'test', account: 'next',
  }, { ...h.run, backendAccount: 'original' }, { ...h.deps, backendFor });
  expect(failed.status).toBe('fail');
  expect(backendFor).toHaveBeenCalledOnce();
  expect(h.onSession).not.toHaveBeenCalled();
});

it('替换先解绑，旧进程关闭前两连接仍拒绝移除和清理，随后只占用新账号', async () => {
  const h = mainSession();
  const prepared: number[] = [];
  vi.mocked(h.accounts.prepare).mockImplementation(id => { prepared.push(count(id)); });
  const first = await h.probe();
  expect(await h.probe()).toBe(first);
  expect(count('original')).toBe(1);
  expect(count('original', 'codex')).toBe(0);
  expect(manager.processCount('original')).toBe(1);
  h.bind('session', 'next');
  await h.send();
  expect(manager.runnerCount).toBe(0);
  expect(manager.processCount('original')).toBe(1);
  expect(first.alive).toBe(false);
  expect(first.exited).toBe(false);
  await assertBusy('original');
  children[0].exit();
  await host.dual.local.mailbox.whenIdle('session');
  expect(prepared).toEqual([1, 1]);
  expect(h.idle).toHaveBeenCalledWith('original');
  expect(manager.runnerAccount('session')).toBe('next');
  expect(ids.map(id => count(id))).toEqual([0, 1]);
  await assertBusy('next');
  children[1].exit();
  expect(count('next')).toBe(0);
});

it.each(['stopAccounts', 'awaitRunnerExit', 'shutdown'] as const)('%s 强杀后仍未退出不能提前释放，迟到退出只释放原实例', async action => {
  const h = mainSession();
  const first = await h.probe();
  const old = children[0];
  if (action === 'stopAccounts') await expect(manager.stopAccounts(id => id === 'original', 0)).rejects.toThrow('已保留原账号占用');
  if (action === 'awaitRunnerExit') {
    vi.mocked(manager.awaitRunnerExit).mockRestore();
    await expect(manager.awaitRunnerExit('session', 0)).rejects.toThrow('已保留原账号占用');
  }
  if (action === 'shutdown') await manager.shutdown(0);
  expect(first.exited).toBe(false);
  expect(count('original')).toBe(1);
  await assertBusy('original');
  const second = await h.probe();
  expect(second).not.toBe(first);
  expect(count('original')).toBe(2);
  expect(manager.processCount('original')).toBe(2);
  old.exit();
  old.hooks.onExit();
  expect(manager['runners'].get('session')).toBe(second);
  expect(count('original')).toBe(1);
  expect(h.idle).not.toHaveBeenCalled();
  children[1].exit();
  expect(count('original')).toBe(0);
  // 服务关停后不再通知账号管理
  expect(h.idle.mock.calls).toEqual(action === 'shutdown' ? [] : [['original']]);
});

async function expectUnsent(h: ReturnType<typeof mainSession>, reason: string) {
  const send = vi.fn();
  manager['subs'].set('session', new Set([{ send }]));
  const before = host.runners.flatMap(r => r.sends);
  await h.send();
  const { mailbox } = host.dual.local;
  await mailbox.whenIdle('session');
  expect(host.runners.flatMap(r => r.sends)).toEqual(before);
  expect(mailbox.queue('session')).toEqual([expect.objectContaining({ text: 'hello' })]);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ t: 'error', message: expect.stringContaining(reason) }));
}

it.each(['send', 'probe', 'rewind'])('%s 同步启动失败立即释放未产生进程的占用', async action => {
  const h = mainSession();
  spawn.mockImplementationOnce(() => { throw new Error('fake spawn failed'); });
  if (action === 'send') await expectUnsent(h, 'fake spawn failed');
  if (action === 'probe') await expect(h.probe()).rejects.toThrow('fake spawn failed');
  if (action === 'rewind') await expect(manager.rewindSession('session', dir, 'target', config)).rejects.toThrow('fake spawn failed');
  expect(count('original')).toBe(0);
  expect(manager.runnerCount).toBe(0);
});

it('启动后才失败退出立即释放，重复退出不影响新实例', async () => {
  const h = mainSession();
  await h.probe();
  children[0].exit();
  expect(count('original')).toBe(0);
  await h.probe();
  children[0].hooks.onExit();
  expect(count('original')).toBe(1);
});

it('恢复通知启动失败不确认送达，下一次成功启动持有到退出', async () => {
  mainSession();
  const jobs = manager['jobsFor']('session');
  const n = {
    conversationId: 'conversation', toolUseId: 'task', status: 'done' as const,
    description: 'test', resultId: 'result', result: 'ok',
  };
  jobs['notifications'].enqueue(n, true);
  const notify = () => manager['deliverNotification']('session', n, { allowSpawn: true });
  spawn.mockImplementationOnce(() => { throw new Error('fake spawn failed'); });
  expect(await notify()).toBe(false);
  expect(spawn).toHaveBeenCalledOnce();
  expect(jobs.pendingNotifications()).toEqual([{ n, fromRestart: true }]);
  expect(count('original')).toBe(0);

  await manager['flushPending']('session', { allowSpawn: true });
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(children[0].injected).toHaveLength(1);
  expect(jobs.pendingNotifications()).toEqual([]);
  expect(count('original')).toBe(1);
  children[0].exit();
  expect(count('original')).toBe(0);

  // 迟到的投递仍持有同一通知，但已确认送达，不得再启动或注入。
  expect(await notify()).toBe(true);
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(children[0].injected).toHaveLength(1);
  expect(count('original')).toBe(0);
});

it('重启暂存时占用跟随主会话，退出后不遗留', async () => {
  const h = mainSession();
  manager.coordinator.setHoldForRestart(true);
  await h.send();
  expect(spawn).not.toHaveBeenCalled();
  expect(host.dual.local.mailbox.queue('session')).toEqual([expect.objectContaining({ text: 'hello', held: 'restart' })]);
  expect(count('original')).toBe(0);
  manager.coordinator.cancelDrainSessions();
  await host.dual.local.mailbox.whenIdle('session');
  expect(host.last().sends.map(s => s.text)).toEqual(['hello']);
  expect(count('original')).toBe(1);
  host.last().exit();
  expect(count('original')).toBe(0);
});

it('准备后构造失败立即释放', async () => {
  const h = mainSession();
  vi.spyOn(manager['sessions'], 'locateSync').mockImplementationOnce(() => { throw new Error('fake lookup failed'); });
  await expect(h.probe()).rejects.toThrow('fake lookup failed');
  expect(h.accounts.prepare).toHaveBeenCalledTimes(1);
  expect(spawn).not.toHaveBeenCalled();
  expect(count('original')).toBe(0);
});

it('spawn 成功后的初始化异常必须等真实退出，即使收尾钩子也失败', async () => {
  const h = mainSession();
  vi.mocked(manager['dots'].markInflight).mockImplementationOnce(() => { throw new Error('fake init failed'); });
  await expectUnsent(h, 'fake init failed');
  expect(children).toHaveLength(1);
  expect(count('original')).toBe(1);
  await assertBusy('original');
  vi.mocked(manager['dots'].clearInflight).mockImplementationOnce(() => { throw new Error('fake cleanup failed'); });
  expect(() => children[0].exit()).toThrow('fake cleanup failed');
  expect(count('original')).toBe(0);
  expect(manager.runnerCount).toBe(0);
});

it('无账号管理和占用注入时仍能启动旧会话', async () => {
  fixture('claude', { claudePath: 'mock-claude', accounts: undefined, useAccount: undefined });
  const runner = await manager['startProbe']('session', dir);
  expect(runner.alive).toBe(true);
  expect(runner.accountId).toBe('default');
  expect(spawn).toHaveBeenCalledTimes(1);
});

it('无账号管理但已注入占用时不能绕过隐藏的 default', async () => {
  fixture('claude', { claudePath: 'mock-claude', accounts: undefined });
  db.write([{ op: 'hideLocal', family: 'claude', identity: 'synthetic' }]);
  await expect(manager['startProbe']('session', dir)).rejects.toThrow('会话账号不可用');
  expect(spawn).not.toHaveBeenCalled();
  expect(count('default')).toBe(0);
});

it('仅注入占用时显式锁定默认目录', async () => {
  fixture('claude', { claudePath: 'mock-claude', accounts: undefined });
  const runner = await manager['startProbe']('session', dir);
  expect(runner.accountId).toBe('default');
  expect(count('default')).toBe(1);
  expect(count('default', 'codex')).toBe(0);
  children[0].exit();
  expect(count('default')).toBe(0);
});

it('未绑定按解析账号启动，已移除绑定拒绝后可显式改绑', async () => {
  const h = mainSession();
  const boundAccount = h.accounts.boundAccount;
  h.accounts.boundAccount = () => null;
  const first = await h.probe();
  h.accounts.boundAccount = boundAccount;
  expect(first.accountId).toBe('original');
  children[0].exit();
  db.write([{ op: 'remove', key: key('original'), at: 2 }]);
  await expect(h.probe()).rejects.toThrow('会话账号不可用');
  expect(await h.start()).toEqual({ ok: true });
  expect((await h.probe()).accountId).toBe('next');
  expect(count('next')).toBe(1);
});

it.each(['停用', '移除', '拒绝', '异常'])('%s 时禁止准备、发送、恢复和回退，原绑定保留', async mode => {
  const h = mainSession({ useAccount: k => {
    if (mode === '异常') throw new Error('storage detail');
    return mode === '拒绝' ? null : useAccount(k);
  } });
  if (mode === '停用') db.write([{ op: 'patch', key: key('original'), patch: { disabled: true } }]);
  if (mode === '移除') db.write([{ op: 'remove', key: key('original'), at: 2 }]);
  await expectUnsent(h, '会话账号不可用');
  await expect(h.probe()).rejects.toThrow('会话账号不可用');
  await expect(manager.rewindSession('session', dir, 'target', config)).rejects.toThrow('会话账号不可用');
  expect(h.accounts.prepare).not.toHaveBeenCalled();
  expect(h.bind).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
  expect(count('original')).toBe(0);
});

it('探测转正复用同一占用，停止事件不释放，换代后禁止复用', async () => {
  const h = mainSession();
  const r = await h.probe();
  await h.send();
  expect(spawn).toHaveBeenCalledTimes(1);
  manager['onRunnerStopped']('session', { kind: 'rate_limit', reason: 'limit' }, r);
  expect(count('original')).toBe(1);
  other.write([{ op: 'invalidate', key: key('original') }]);
  host.last().finish();
  await expectUnsent(h, '会话账号不可用');
  expect(count('original')).toBe(1);
  children[0].exit();
  expect(count('original')).toBe(0);
});

const nativeFamilies = ['agy', 'codex', 'pi'] as const;
function nativeSession(engine: typeof nativeFamilies[number]) {
  const state = new StateStore(path.join(dir, 'native-state.json'), { groupsFile: null });
  const sessionStore = new SessionStore({ state, enginesFile: path.join(dir, 'engines.json') });
  sessionStore.bind('session', { engine, accountId: 'original', nativeId: path.join(dir, 'saved') });
  const engineAccount = vi.fn((family: string, id = 'original') => ({ id, dir: path.join(dir, family, id) }));
  fixture('claude', { sessionStore, engineAccount, accounts: undefined });
  const probe = async () => {
    const r = await manager['startProbe']('session', dir);
    if (r !== host.last('session') || r.engine !== engine) throw new Error('未创建原生引擎');
    return r as FakeMain;
  };
  return { sessionStore, engineAccount, probe };
}

it.each(nativeFamilies)('%s 复用与延迟退出按实例持有，跨连接和同名账号隔离', async engine => {
  const h = nativeSession(engine);
  const old = await h.probe();
  expect(await h.probe()).toBe(old);
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(count('original', engine)).toBe(1);
  expect(count('original')).toBe(0);
  for (const family of nativeFamilies) if (family !== engine) expect(count('original', family)).toBe(0);
  await expect(manager.stopAccounts(id => id === 'original', 0)).rejects.toThrow('已保留原账号占用');
  expect(old.alive).toBe(false);
  expect(old.exited).toBe(false);
  expect(manager.processCount('original', engine)).toBe(1);
  expect(count('original', engine)).toBe(1);
  const inspect = vi.fn(() => { throw new Error('不应进入清理'); });
  await expect(createAccountPurge(other, { inspect })({ ...key('original', engine), confirm: 'purge' })).rejects.toThrow('占用');
  expect(inspect).not.toHaveBeenCalled();
  const current = await h.probe();
  expect(count('original', engine)).toBe(2);
  old.exit();
  old.hooks.onExit();
  expect(manager['runners'].get('session')).toBe(current);
  expect(count('original', engine)).toBe(1);
  expect(manager.processCount('original', engine)).toBe(1);
  await manager.shutdown(0);
  expect(count('original', engine)).toBe(1);
  current.exit();
  expect(count('original', engine)).toBe(0);
});

it.each(nativeFamilies)('%s 空闲替换时旧实例脱离映射仍持有，退出后才用新账号发送', async engine => {
  const h = nativeSession(engine);
  const old = await h.probe();
  h.sessionStore.bind('session', { engine, accountId: 'next', nativeId: path.join(dir, 'target') });
  await manager.coordinator.recovery.startRecovery();
  await manager['sendInternal']('session', dir, 'hello', { ...config, model: 'provider/model' });
  expect(manager.runnerCount).toBe(0);
  expect(ids.map(id => count(id, engine))).toEqual([1, 0]);
  expect(host.runners).toEqual([old]);
  expect(old.sends).toEqual([]);
  old.exit();
  await host.dual.local.mailbox.whenIdle('session');
  const next = host.last('session');
  expect(manager['runners'].get('session')).toBe(next);
  expect(next.sends.map(s => s.text)).toEqual(['hello']);
  expect(next.accountId).toBe('next');
  expect(ids.map(id => count(id, engine))).toEqual([0, 1]);
  next.exit();
  expect(count('next', engine)).toBe(0);
});

it.each(nativeFamilies)('%s 代次变化禁止复用，失效绑定禁止新启动，显式换绑恢复', async engine => {
  const h = nativeSession(engine);
  const old = await h.probe();
  other.write([{ op: 'invalidate', key: key('original', engine) }]);
  await expect(h.probe()).rejects.toThrow('会话账号不可用');
  expect(count('original', engine)).toBe(1);
  old.exit();
  other.write([{ op: 'patch', key: key('original', engine), patch: { disabled: true } }]);
  await expect(h.probe()).rejects.toThrow('会话账号不可用');
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(h.sessionStore.binding('session').accountId).toBe('original');
  expect(await manager.switchSessionAccount('session', 'next')).toEqual({ ok: true });
  const next = await h.probe();
  expect(next.accountId).toBe('next');
  expect(ids.map(id => count(id, engine))).toEqual([0, 1]);
  next.exit();
  expect(count('next', engine)).toBe(0);
});

it.each(nativeFamilies)('%s 解析结果不得替代原绑定，未绑定按实际解析账号占用，Pi 必须先绑定', async engine => {
  const h = nativeSession(engine);
  h.engineAccount.mockReturnValue({ id: 'next', dir: path.join(dir, engine, 'next') });
  await expect(h.probe()).rejects.toThrow('引擎账号不可用');
  expect(host.runners).toEqual([]);
  expect(ids.map(id => count(id, engine))).toEqual([0, 0]);
  h.sessionStore.bind('session', { engine, nativeId: path.join(dir, 'saved') });
  if (engine === 'pi') {
    await expect(h.probe()).rejects.toThrow('Pi 会话缺少账号绑定');
    expect(ids.map(id => count(id, engine))).toEqual([0, 0]);
    return;
  }
  const r = await h.probe();
  expect(ids.map(id => count(id, engine))).toEqual([0, 1]);
  await expect(manager.stopAccounts(() => true, 0)).rejects.toThrow('已保留原账号占用');
  r.exit();
  expect(count('next', engine)).toBe(0);
});

it('Codex 显式切换等待旧实例退出，完成后只留下新实例的占用', async () => {
  const h = nativeSession('codex');
  const old = await h.probe();
  vi.mocked(manager.awaitRunnerExit).mockRestore();
  const loading = deferred<void>();
  vi.mocked(migrateSession).mockResolvedValueOnce({ ok: true, sessionId: path.join(dir, 'saved') });
  const load = vi.fn(() => loading.promise);
  const create = host.dual.create;
  host.dual.create = context => {
    const runner = create(context);
    runner.loadSession = () => { runner.start(); return load(); };
    return runner;
  };
  const switching = manager.switchSessionAccount('session', 'next');
  try {
    await vi.waitFor(() => expect(old.calls).toContain('shutdown'));
    expect(ids.map(id => count(id, 'codex'))).toEqual([2, 1]);
    expect(h.sessionStore.binding('session').accountId).toBe('original');
    old.exit();
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    expect(ids.map(id => count(id, 'codex'))).toEqual([1, 2]);
  } finally {
    loading.resolve();
  }
  expect(await switching).toEqual({ ok: true });
  expect(ids.map(id => count(id, 'codex'))).toEqual([0, 1]);
  const next = host.last('session');
  expect(manager['runners'].get('session')).toBe(next);
  expect(next.accountId).toBe('next');
  next.exit();
  expect(count('next', 'codex')).toBe(0);
});

it.each(nativeFamilies)('%s 构造、启动失败及重启暂存不遗留未启动占用', async engine => {
  const h = nativeSession(engine);
  const during: number[] = [];
  vi.spyOn(manager['sessions'], 'locateSync').mockImplementationOnce(() => {
    during.push(count('original', engine));
    throw new Error('fake build failure');
  });
  await expect(h.probe()).rejects.toThrow('fake build failure');
  expect(count('original', engine)).toBe(0);
  spawn.mockImplementationOnce(() => {
    during.push(count('original', engine));
    throw new Error('fake start failure');
  });
  await expect(h.probe()).rejects.toThrow('fake start failure');
  expect(during).toEqual([1, 1]);
  expect(count('original', engine)).toBe(0);
  manager.coordinator.setHoldForRestart(true);
  await manager.coordinator.recovery.startRecovery();
  await manager['sendInternal']('session', dir, 'hello', { ...config, model: 'provider/model' });
  expect(spawn).toHaveBeenCalledTimes(1);
  host.last().exit();
  expect(manager.runnerCount).toBe(0);
  expect(count('original', engine)).toBe(0);
});

it.each(nativeFamilies)('同名 %s 进程不阻止首个 Claude 进程准备账号', engine => {
  const state = new StateStore(path.join(dir, 'same-state.json'), { groupsFile: null });
  const sessionStore = new SessionStore({ state, enginesFile: path.join(dir, 'engines.json') });
  fixture('claude', { sessionStore, claudePath: 'mock-claude' });
  const accounts = manager['accounts']!;
  vi.spyOn(accounts, 'resolve').mockReturnValue({ id: 'original', dir: null });
  accounts.syncFromSubagent = vi.fn();
  const config = { model: 'sonnet', effort: 'medium' } as const;
  sessionStore.bind('other', { engine, accountId: 'original', nativeId: 'saved' });
  try {
    manager['runners'].set('other', manager['createEngine']('other', dir, false, config, true));
    expect(count('original', engine)).toBe(1);
    expect(manager.processCount('original', engine)).toBe(1);
    expect(manager.processCount('original')).toBe(0);
    manager['runners'].set('first', manager['createEngine']('first', dir, false, config, true));
    expect(accounts.prepare).toHaveBeenCalledWith('original');
    expect(accounts.syncFromSubagent).not.toHaveBeenCalled();
    expect(manager.processCount('original')).toBe(1);
    manager['createEngine']('second', dir, false, config, true);
    expect(accounts.prepare).toHaveBeenCalledTimes(1);
    expect(accounts.syncFromSubagent).toHaveBeenCalledWith('original');
    host.last('second').exit();
    host.last('first').exit();
    expect(count('original')).toBe(0);
    expect(count('original', engine)).toBe(1);
    host.last('other').exit();
    expect(count('original', engine)).toBe(0);
  } finally {
    manager['runners'].clear();
  }
});

it.each(['重登', '停用', '移除', '替换', '读取异常'])('主会话%s后只保留迟到的历史快照和正常停机处理', async mode => {
  let throws = false;
  const claudeGeneration = vi.fn((id: string) => {
    if (throws) throw new Error('unavailable');
    const row = db.get(key(id));
    return row && !row.disabled && row.removedAt === null ? row.generation : undefined;
  });
  const state = new StateStore(path.join(dir, 'quota', 'state.json'), { groupsFile: null });
  await state.load();
  const stops = new StopStore(state);
  const writes = vi.spyOn(stops, 'writeSnapshot');
  fixture('claude', { claudeGeneration, claudePath: 'mock-claude', stops });
  vi.spyOn(manager['accounts']!, 'resolve').mockReturnValue({ id: 'original', dir: null });
  const start = () => {
    manager['runners'].set('session', manager['createRunner']('session', dir, false, { model: 'sonnet', effort: 'medium' }, true));
    return host.last('session').hooks;
  };
  const listener = vi.fn(), snapshot = vi.fn();
  const failure = vi.spyOn(delegateQuota, 'noteFailure').mockReturnValue(null);
  const success = vi.spyOn(delegateQuota, 'noteSuccess').mockImplementation(() => {});
  const rate = vi.spyOn(delegateQuota, 'noteClaudeRateLimitEvent').mockReturnValue(null);
  const event = { type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', utilization: 0.4 } };
  const stop = { kind: 'rate_limit', reason: 'limit' } as const;
  setClaudeRateLimitListener(listener);
  setLedgerSink({ record: vi.fn(), snapshot });
  try {
    const old = start();
    expect(claudeGeneration).toHaveBeenCalledWith('original');
    other.write([{ op: 'invalidate', key: key('original', 'codex') }]);
    old.onEvent(event);
    old.onStopped!(stop);
    old.onTurnOk!();
    expect(success).toHaveBeenCalledWith('claude', 'original', null);
    old.onStopped!(stop);
    if (mode === '重登') other.write([{ op: 'invalidate', key: key('original') }]);
    if (mode === '停用') other.write([{ op: 'patch', key: key('original'), patch: { disabled: true } }]);
    if (mode === '移除') other.write([{ op: 'remove', key: key('original'), at: 3 }]);
    if (mode === '读取异常') throws = true;
    const replacement = mode === '替换' ? start() : undefined;
    old.onEvent(event);
    old.onStopped!(stop);
    old.onTurnOk!();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(rate).toHaveBeenCalledTimes(1);
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(failure).toHaveBeenCalledTimes(2);
    expect(success).toHaveBeenCalledTimes(1);
    expect(writes).toHaveBeenCalledTimes(replacement ? 2 : 3);
    if (replacement) {
      replacement.onTurnOk!();
      expect(success).toHaveBeenCalledTimes(1);
      replacement.onEvent(event);
      expect(listener).toHaveBeenCalledTimes(2);
    }
    old.onExit();
    replacement?.onExit();
    expect(count('original')).toBe(0);
  } finally {
    manager['runners'].clear();
    setClaudeRateLimitListener(null);
    setLedgerSink(null);
    try { await stops.idle(); } finally { state.closeAccounts(); }
  }
});

it('jobsFor 传递相同的占用接口，同名 default 按族隔离', () => {
  fixture();
  const jobs = manager['jobsFor']('session');
  const lease = jobs['routing']['acquireUse'](key('default', 'codex'));
  try {
    expect(count('default', 'codex')).toBe(1);
    expect(count('default')).toBe(0);
  } finally {
    lease.release();
  }
  expect(count('default', 'codex')).toBe(0);
});

it.each(['claude', 'codex'] as const)('显式重绑已移除的 %s 账号不访问旧目录', async family => {
  const h = fixture(family);
  db.write([{ op: 'remove', key: key('original', family), at: 2 }]);
  expect(await h.start()).toEqual({ ok: true });
  expect(h.bind).toHaveBeenCalledWith('session', 'next');
  expect(h.engineAccount).not.toHaveBeenCalledWith(family, 'original');
  expect(migrateSession).not.toHaveBeenCalled();
  expect(count('next', family)).toBe(0);
});

it('Codex 迁移只锁本族，异步返回后目标失效不能绑定', async () => {
  const h = fixture('codex');
  const copy = deferred<void>();
  vi.mocked(migrateSession).mockImplementationOnce(async () => {
    await copy.promise;
    return { ok: true, sessionId: 'saved' };
  });
  const result = h.start();
  try {
    await vi.waitFor(() => expect(migrateSession).toHaveBeenCalledOnce());
    expect(ids.map(id => count(id, 'codex'))).toEqual([1, 1]);
    expect(ids.map(id => count(id))).toEqual([0, 0]);
    other.write([{ op: 'patch', key: key('next', 'codex'), patch: { disabled: true } }]);
  } finally {
    copy.resolve();
  }
  expect((await result).ok).toBe(false);
  expect(h.bind).not.toHaveBeenCalled();
  expect(ids.map(id => count(id, 'codex'))).toEqual([0, 0]);
});
