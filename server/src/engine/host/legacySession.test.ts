import { testDual, testSessionStore } from '../testing/testDual.js';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { EngineQueueItem, EngineTurn } from '@cosyee/shared';
import { emptyFields } from '../../accounts/account-migration.js';
import { accountUseCount, acquireAccountUse } from '../../accounts/account-purge.js';
import { AccountDatabase } from '../../accounts/database.js';
import { Manager } from '../../claude/manager.js';
import { testSessionPorts } from '../../session/sessionFixture.js';
import { SessionStore, CORRUPT_BINDING_ERROR, UNREADABLE_BINDING_ERROR } from '../../session/store.js';
import { DotState } from '../../state.js';
import { StateStore } from '../../workspaces.js';
import type { BackendResult, BackendRunOptions } from '../../delegate/backend.js';
import { SqliteSchedulerPersist } from '../../scheduler/db.js';
import { Scheduler } from '../../scheduler/engine.js';
import { specInput } from '../../scheduler/fixtures.js';
import { createLegacyAgent, type LegacyTurnRequest } from '../../scheduler/legacySession.js';
import { ScheduleService } from '../../scheduler/tasks.js';
import { Store } from '../runtime/store.js';
import { createScheduledAgent } from './automation.js';
import { createLegacySessionPort, type LegacySessionDeps } from './legacySession.js';

// test-setup 为每个测试文件分配并清理独立的 COSYEE_HOME。
const stores: Store[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  const root = resolve(tmpdir());
  for (const d of dirs.splice(0)) {
    const abs = resolve(d);
    if (abs.startsWith(root) && abs.includes('cosyee-')) rmSync(abs, { recursive: true, force: true });
  }
});

function setup(cancelTimeoutMs?: number) {
  const store = new Store(join(process.env.COSYEE_HOME!, `cosyee-legacy-${randomUUID()}.sqlite`));
  stores.push(store);
  store.save({ sessionId: 's', kind: 'chat', account: { type: 'fake', machine: 'm', accountId: 'a' }, cwd: '/work',
    model: 'one', revision: 0, createdAt: 1, lastActiveAt: 1 } as Parameters<Store['save']>[0]);
  const listeners = new Set<() => void>();
  const record = { sessionId: 's', cwd: '/work' } as Parameters<Store['user']>[0];
  const item = (id: string): EngineQueueItem => ({ messageId: id, at: 1, mode: 'queue', source: 'system',
    content: [{ type: 'text', text: id }], meta: { auto: true } });
  /** 模拟会话收下消息、开轮、结束 */
  const engine = {
    accept(id: string) { store.enqueue('s', item(id)); },
    start(id: string, t = 't-' + id) {
      store.acknowledge('s', id);
      store.user(record, t, item(id), 'start');
      const turn: EngineTurn = { turnId: t, messageIds: [id], startedBy: 'message', startedAt: 1 };
      store.start('s', turn);
      return turn;
    },
    end(turn: EngineTurn, outcome: 'ok' | 'interrupted' | 'error', text?: string) {
      store.end('s', turn, { outcome, ...(text !== undefined && { text }),
        ...(outcome === 'error' && { error: { code: 'INTERNAL', message: '模型报错', retryable: false } }) }, 2);
      for (const fn of listeners) fn();
    },
  };
  const released: string[] = [];
  const cancelScheduledMessage = vi.fn(async (_sessionId: string, _messageId: string) => {});
  const coordinator: LegacySessionDeps['manager']['coordinator'] = { async run(cmd, by) {
    if (cmd.type !== 'stop' || !cmd.messageId || by.by !== 'schedule') throw new Error('定时撤回缺少消息编号');
    await cancelScheduledMessage(cmd.sessionId, cmd.messageId);
    return { status: 'done', stopped: 'unqueued' };
  } };
  const manager = {
    entries: { scheduled: vi.fn(async (p: { runId: string }): Promise<Awaited<ReturnType<LegacySessionDeps['manager']['entries']['scheduled']>>> => {
      engine.accept(p.runId);
      return { state: 'sent', accountId: 'acc', release: () => released.push(p.runId) };
    }) },
    coordinator, cancelScheduledMessage,
    onTurnEnd: vi.fn((_s: string, cb: () => void) => { listeners.add(cb); return () => listeners.delete(cb); }),
  };
  const runs: BackendRunOptions[] = [];
  let busy = false;
  let runImpl: (o: BackendRunOptions) => Promise<BackendResult> = async o => {
    const turn = engine.start((engine.accept(o.messageId!), o.messageId!));
    o.onSession?.('s', 'd-acc');
    engine.end(turn, 'ok', '委派完成');
    return { stopReason: 'end_turn', response: '委派完成', sessionId: 's', accountId: 'd-acc', toolCalls: 0 };
  };
  const backend = {
    isBusy: vi.fn(() => busy),
    run: vi.fn(async (o: BackendRunOptions) => { runs.push(o); return runImpl(o); }),
  };
  const port = createLegacySessionPort({
    store, manager, pollMs: 5, cancelTimeoutMs,
    backendFor: () => backend as unknown as NonNullable<ReturnType<LegacySessionDeps['backendFor']>>,
  });
  const accepted: (string | undefined)[] = [];
  const request = (o: Partial<LegacyTurnRequest> = {}): LegacyTurnRequest => ({
    sessionId: 's', engine: 'claude', cwd: '/work', runId: 'run-1', prompt: '跑一下',
    signal: new AbortController().signal, onAccepted: id => accepted.push(id), ...o,
  });
  return { store, engine, manager, backend, runs, port, request, accepted, released,
    setBusy(v: boolean) { busy = v; }, setRun(fn: typeof runImpl) { runImpl = fn; } };
}

async function until(check: () => boolean) {
  for (let i = 0; i < 400 && !check(); i++) await new Promise(r => setTimeout(r, 5));
  expect(check()).toBe(true);
}

it('Claude：投递一次，按消息所在回合取结果，重复调用不再投递', async () => {
  const t = setup();
  const pending = t.port.run(t.request());
  await until(() => t.store.seen('s', 'run-1'));
  expect(t.store.intents('schedule', 's').map(r => r.id)).toEqual(['run-1']);
  const turn = t.engine.start('run-1');
  t.engine.end(turn, 'ok', '结果');
  await expect(pending).resolves.toEqual({ state: 'done', text: '结果', accountId: 'acc' });
  expect(t.accepted).toEqual(['acc']);
  expect(t.released).toEqual(['run-1']);
  expect(t.manager.entries.scheduled).toHaveBeenCalledTimes(1);
  expect(t.manager.entries.scheduled.mock.calls[0][0]).toMatchObject({ sessionId: 's', runId: 'run-1', text: '跑一下' });

  // 同一 runId 再来（含重启后）直接返回原结果
  await expect(t.port.run(t.request())).resolves.toEqual({ state: 'done', text: '结果' });
  expect(t.manager.entries.scheduled).toHaveBeenCalledTimes(1);
});

it.each(['回读', 'onAccepted', 'onTurnEnd', '已中止时读回执'])('Claude：投递后%s抛错仍归还一次，保留标记且不重投', async step => {
  const t = setup();
  const error = new Error(step);
  const fail = () => { throw error; };
  const ac = new AbortController();
  const release = vi.fn();
  t.manager.entries.scheduled.mockImplementationOnce(async () => {
    if (step === '回读') vi.spyOn(t.store, 'turnOfMessage').mockImplementationOnce(fail);
    return { state: 'sent', accountId: 'acc', release };
  });
  if (step === 'onTurnEnd') t.manager.onTurnEnd.mockImplementationOnce(fail);
  if (step === '已中止时读回执') t.manager.onTurnEnd.mockImplementationOnce(() => {
    vi.spyOn(t.store.receipts, 'stateOf').mockImplementationOnce(fail);
    return () => true;
  });
  const pending = t.port.run(t.request({ signal: ac.signal, onAccepted() {
    if (step === 'onAccepted') fail();
  } }));
  if (step === '已中止时读回执') ac.abort();
  const result = await pending.catch(e => e);
  expect(t.store.intents('schedule', 's').map(row => row.id)).toEqual(['run-1']);
  await expect(t.port.run(t.request())).resolves.toMatchObject({ state: 'unknown' });
  expect(t.manager.entries.scheduled).toHaveBeenCalledTimes(1);
  expect(release).toHaveBeenCalledTimes(1);
  if (step === '已中止时读回执') expect(result).toMatchObject({ state: 'unknown', reason: expect.stringContaining('撤回') });
  else expect(result).toBe(error);
});

async function checkUnhandled(run: () => Promise<void>) {
  const errors: unknown[] = [];
  const uncaught = (error: unknown) => { errors.push({ uncaughtException: error }); };
  const rejected = (error: unknown) => { errors.push({ unhandledRejection: error }); };
  process.on('uncaughtException', uncaught);
  process.on('unhandledRejection', rejected);
  try {
    await run();
  } finally {
    await new Promise<void>(resolve => setImmediate(resolve));
    process.off('uncaughtException', uncaught);
    process.off('unhandledRejection', rejected);
    expect(errors).toEqual([]);
  }
}

it('Claude：等待途中中止读回执抛错，无未捕获异常或拒绝，撤回未确认', () => checkUnhandled(async () => {
  const t = setup();
  const ac = new AbortController();
  const pending = t.port.run(t.request({ signal: ac.signal }));
  await until(() => t.accepted.length === 1);
  vi.spyOn(t.store.receipts, 'stateOf').mockImplementationOnce(() => { throw new Error('中止读回执失败'); });
  ac.abort();
  const result = await pending;
  expect(t.released).toEqual(['run-1']);
  expect(result).toMatchObject({ state: 'unknown', reason: expect.stringContaining('撤回') });
  expect(t.manager.cancelScheduledMessage).not.toHaveBeenCalled();
}));

it('Claude：真实 Manager 归还定时占用后，运行器退出前账号仍在使用', async () => {
  const dir = process.env.COSYEE_HOME!;
  const sessionId = randomUUID();
  const key = { family: 'claude', id: 'worker' } as const;
  const account = { id: key.id, dir, label: 'worker', createdAt: 1 };
  const fields = emptyFields();
  const db = new AccountDatabase({ file: join(dir, `${sessionId}.sqlite`), legacy: { raw: fields, sanitized: fields, groupsFile: null } });
  db.write([{ op: 'add', family: key.family, account }]);
  const count = () => accountUseCount(db, key, 'operation');
  const dots = new DotState(new StateStore(join(dir, `${sessionId}.json`)));
  const dual = testDual();
  // 只截住运行器打开底层会话的边界，投递、运行器和两份租约均走真实实现。
  let stop!: () => void;
  const open = vi.fn(() => new Promise<never>((_, reject) => { stop = () => reject(new Error('测试结束')); }));
  const manager = new Manager({ sessionStore: testSessionStore(), dual, dots, ...testSessionPorts(dots), deferRecover: true, retryPollMs: 0,
    accounts: { resolve: () => account, prepare: vi.fn(), boundAccount: () => key.id },
    useAccount: k => acquireAccountUse(db, k) });
  manager['cwdOf'].set(sessionId, dir);
  try {
    vi.spyOn(dual.local, 'open').mockImplementation(open);
    await manager.coordinator.recovery.startRecovery();
    expect(count()).toBe(0);
    const sent = await manager.entries.scheduled({ sessionId, runId: randomUUID(), accountId: key.id,
      text: '检查', signal: new AbortController().signal });
    if (sent.state !== 'sent') throw new Error(sent.cause);
    try {
      await until(() => open.mock.calls.length === 1);
      expect(count()).toBe(2);
    } finally { sent.release(); }
    const runner = manager['runners'].get(sessionId)!;
    expect(runner.alive).toBe(true);
    expect(count()).toBe(1);
    stop();
    await until(() => runner.exited);
    expect(count()).toBe(0);
  } finally {
    stop?.();
    await manager.shutdown();
    await dual.dispose();
    db.close();
  }
});

it.each(['无绑定指定 B', '无绑定未指定时默认从 A 改为 B', '绑定 B 后换代', '绑定 B 后改绑 A', '绑定 A 指定 B', '绑定 B 指定 B'])(
  'Claude：定时复用旧会话的实际执行账号：%s', async scenario => {
    const dir = process.env.COSYEE_HOME!;
    const sessionId = randomUUID();
    const runId = randomUUID();
    const fields = emptyFields();
    const db = new AccountDatabase({ file: join(dir, `${sessionId}.sqlite`), legacy: { raw: fields, sanitized: fields, groupsFile: null } });
    const a = 'workera', b = 'workerb';
    const accountDirs = new Map<string, string>();
    for (const id of [a, b]) {
      const path = mkdtempSync(join(dir, id));
      accountDirs.set(id, path);
      db.write([{ op: 'add', family: 'claude', account: { id, dir: path, label: id, createdAt: 1 } }]);
    }
    const counts = () => [a, b].map(id => accountUseCount(db, { family: 'claude', id }, 'operation'));
    const state = new StateStore(join(dir, `${sessionId}.json`));
    const sessionStore = new SessionStore({ state, enginesFile: join(dir, `${sessionId}-engines.json`) });
    const boundAccount = (id: string) => sessionStore.binding(id).accountId ?? null;
    const bind = (accountId: string) => sessionStore.bind(sessionId, { engine: 'claude', accountId });
    const conflict = scenario === '绑定 A 指定 B';
    const unbound = scenario.startsWith('无绑定');
    if (!unbound) bind(conflict ? a : b);
    const requested = scenario === '无绑定未指定时默认从 A 改为 B' ? undefined : b;
    let active = a, generation = 1;
    const dots = new DotState(state);
    const ports = testSessionPorts(dots);
    const dual = testDual();
    const manager = new Manager({ sessionStore, dual, dots, ...ports, deferRecover: true, retryPollMs: 0,
      accounts: { boundAccount, activeId: () => active, prepare: vi.fn(), resolve(id) {
        const account = boundAccount(id) ?? active;
        return { id: account, dir: accountDirs.get(account)! };
      } },
      useAccount(key) {
        const lease = acquireAccountUse(db, key);
        return lease && { generation, release: () => lease.release() };
      } });
    manager['cwdOf'].set(sessionId, dir);
    const { store, mailbox, registry } = dual.local;
    const toolkitCommand = 'cosyee-toolkit';
    const run = createScheduledAgent({ engine: { registry, toolkitCommand }, supports: () => true,
      owns: id => store.get(id)?.kind === 'automation',
      legacy: createLegacyAgent(createLegacySessionPort({ store, manager, backendFor: () => null, pollMs: 5 }), { toolkitCommand }) });
    const ac = new AbortController();
    const onSession = vi.fn();
    let resume!: () => void, stop!: () => void;
    let pending: ReturnType<typeof run> | undefined;
    try {
      await manager.coordinator.recovery.startRecovery();
      vi.spyOn(ports.sessions, 'historyModel').mockImplementationOnce(() => new Promise(resolve => { resume = () => resolve(undefined); }));
      const open = vi.spyOn(dual.local, 'open').mockImplementation(() => new Promise<never>((_, reject) => {
        stop = () => reject(new Error('测试结束'));
      }));
      const accept = vi.spyOn(mailbox, 'accept');
      let finished = false;
      pending = run({ kind: 'agent', prompt: '检查', cwd: dir, backend: 'claude', session: 'reuse', sessionId, account: requested },
        { id: runId, taskName: '检查', number: 1, signal: ac.signal, onSession }).finally(() => { finished = true; });
      await until(() => finished || Boolean(resume));
      if (!conflict) {
        expect(resume).toBeDefined();
        expect(counts()).toEqual(requested ? [0, 1] : [1, 0]);
        if (scenario === '绑定 B 后换代') generation++;
        if (scenario === '绑定 B 后改绑 A') bind(a);
        if (!requested) active = b;
        resume();
        await until(() => finished || (open.mock.calls.length > 0 && onSession.mock.calls.length > 0));
      }
      if (scenario !== '绑定 B 指定 B') {
        expect(finished).toBe(true);
        await expect(pending).resolves.toEqual({ status: 'fail', summary: '任务绑定会话的账号不可用，或与任务指定的账号不一致。任务已保留' });
        expect(accept).not.toHaveBeenCalled();
        expect(open).not.toHaveBeenCalled();
        expect(onSession).not.toHaveBeenCalled();
        expect(store.seen(sessionId, runId)).toBe(false);
        expect(store.intents('schedule', sessionId)).toEqual([]);
      } else {
        expect(finished).toBe(false);
        const runner = manager['runners'].get(sessionId)!;
        const actual = { reported: onSession.mock.calls[0][1], runner: runner.accountId, open: open.mock.calls[0][0].accountId, leasesAB: counts() };
        expect(actual).toEqual({ reported: b, runner: b, open: b, leasesAB: [0, 2] });
        ac.abort();
        await expect(pending).rejects.toBe(ac.signal.reason);
        expect(counts()).toEqual([0, 1]);
        stop();
        await until(() => runner.exited);
      }
      expect(counts()).toEqual([0, 0]);
      expect(boundAccount(sessionId)).toBe(unbound ? null : conflict || scenario === '绑定 B 后改绑 A' ? a : b);
    } finally {
      ac.abort();
      resume?.();
      stop?.();
      await pending?.catch(() => {});
      await manager.shutdown();
      await dual.dispose();
      state.closeAccounts();
      db.close();
    }
  });

it('Claude：中止时终态已落库但没有通知，不等撤回就返回并归还账号', async () => {
  const t = setup();
  const ac = new AbortController();
  t.manager.cancelScheduledMessage.mockReturnValueOnce(new Promise<void>(() => {}));
  const pending = t.port.run(t.request({ signal: ac.signal }));
  await until(() => t.accepted.length === 1);
  t.store.end('s', t.engine.start('run-1'), { outcome: 'ok', text: '完成' }, 2);
  ac.abort();
  const result = await Promise.race([pending, new Promise(resolve => setImmediate(() => resolve('未返回')))]);
  expect(result).toEqual({ state: 'done', text: '完成', accountId: 'acc' });
  expect(t.released).toEqual(['run-1']);
  expect(t.manager.cancelScheduledMessage).toHaveBeenCalledTimes(1);
});

it.each(['已结束', '未结束', '再查抛错', '会话撤回抛错', '会话未命中'])('Claude：撤回后核对结果：%s', async step => {
  const t = setup();
  const ac = new AbortController();
  const session = { unqueue: vi.fn(async () => {
    if (step === '会话撤回抛错') throw new Error('会话撤回失败');
    return false;
  }), state: () => ({}) };
  const port = createLegacySessionPort({ store: t.store, manager: t.manager, backendFor: () => null });
  t.manager.cancelScheduledMessage.mockImplementationOnce(async () => {
    await session.unqueue();
    if (step.startsWith('会话')) return;
    if (step === '已结束') t.engine.end(t.engine.start('run-1'), 'ok', '完成');
    if (step === '再查抛错') vi.spyOn(t.store, 'turnOfMessage').mockImplementationOnce(() => { throw new Error('读库失败'); });
    throw new Error('宿主撤回失败');
  });
  const pending = port.run(t.request({ signal: ac.signal }));
  await until(() => t.accepted.length === 1);
  ac.abort();
  const result = await pending;
  expect(session.unqueue).toHaveBeenCalledTimes(1);
  expect(t.manager.cancelScheduledMessage).toHaveBeenCalledTimes(1);
  expect(t.released).toEqual(['run-1']);
  if (step === '已结束') expect(result).toEqual({ state: 'done', text: '完成', accountId: 'acc' });
  else if (step === '会话未命中') expect(result).toEqual({ state: 'cancelled' });
  else expect(result).toMatchObject({ state: 'unknown', reason: expect.stringContaining('撤回') });
});

it.each(['不返回', '终态已落库', '已撤回', '查库抛错', '迟到成功', '迟到失败'])('Claude：撤回等待有上限：%s', step => checkUnhandled(async () => {
  const limit = step === '不返回' ? 5000 : 25;
  const t = setup(step === '不返回' ? undefined : limit);
  const ac = new AbortController();
  let succeed!: () => void, fail!: (error: Error) => void;
  t.manager.cancelScheduledMessage.mockReturnValueOnce(new Promise<void>((resolve, reject) => {
    succeed = resolve;
    fail = reject;
  }));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const pending = t.port.run(t.request({ signal: ac.signal }));
    await vi.advanceTimersByTimeAsync(0);
    ac.abort();
    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(t.released).toEqual([]);
    if (step === '终态已落库') t.store.end('s', t.engine.start('run-1'), { outcome: 'ok', text: '完成' }, 2);
    if (step === '已撤回') expect(t.store.receipts.withdraw('s', 'run-1')).toBe(true);
    if (step === '查库抛错') vi.spyOn(t.store, 'turnOfMessage').mockImplementationOnce(() => { throw new Error('读库失败'); });
    await vi.advanceTimersByTimeAsync(1);
    expect(t.released).toEqual(['run-1']);
    expect(vi.getTimerCount()).toBe(0);
    const result = await pending;
    if (step === '终态已落库') expect(result).toEqual({ state: 'done', text: '完成', accountId: 'acc' });
    else if (step === '已撤回') expect(result).toEqual({ state: 'cancelled' });
    else if (step === '查库抛错') expect(result).toEqual({ state: 'unknown', reason: '撤回后无法核实消息状态' });
    else expect(result).toEqual({ state: 'unknown', reason: '撤回未在时限内完成' });
    if (step === '迟到成功') succeed();
    if (step === '迟到失败') fail(new Error('撤回迟到失败'));
    await vi.advanceTimersByTimeAsync(0);
    if (step === '不返回') {
      const again = t.port.run(t.request());
      t.engine.end(t.engine.start('run-1'), 'ok', '后续结束');
      await expect(again).resolves.toMatchObject({ state: 'done', text: '后续结束' });
    }
    expect(t.manager.entries.scheduled).toHaveBeenCalledTimes(1);
    expect(t.manager.cancelScheduledMessage).toHaveBeenCalledTimes(1);
    expect(t.released).toEqual(['run-1']);
  } finally { vi.useRealTimers(); }
}));

it.each(['抛错', '不返回'])('ScheduleService：Claude 超时撤回%s仍记录 timeout 和原摘要，无未捕获异常或拒绝', step => checkUnhandled(async () => {
  const t = setup(step === '不返回' ? 25 : undefined);
  if (step === '不返回') t.manager.cancelScheduledMessage.mockReturnValueOnce(new Promise<void>(() => {}));
  else t.manager.cancelScheduledMessage.mockRejectedValueOnce(new Error('宿主撤回失败'));
  const engine = new Scheduler();
  const options = { toolkitCommand: 'cosyee-toolkit' };
  const service = new ScheduleService({
    db: new SqliteSchedulerPersist(':memory:'), engine, ...options,
    notice: { sendNotice: async () => true }, vault: { revealParam: () => null },
    workspaces: { list: () => ({ list: [] }) } as never, peers: { selfName: () => 'me' },
    broadcast: () => {},
    runAgent: createLegacyAgent(t.port, options) as never,
  });
  try {
    service.start();
    const { id } = service.create(specInput({ timeoutMs: 50, payload: { kind: 'agent', prompt: '检查', cwd: '/work',
      backend: 'claude', session: 'reuse', sessionId: 's', account: 'acc' } }));
    await engine.runNow('user:' + id);
    await until(() => t.released.length === 1);
    expect(t.manager.cancelScheduledMessage).toHaveBeenCalledTimes(1);
    expect(service.runs(id, 10)).toMatchObject([{ status: 'timeout', summary: '定时任务执行超时' }]);
  } finally { service.close(); }
}));

it('Claude：回合没有正文时从回合帧取顶层回答', async () => {
  const t = setup();
  const pending = t.port.run(t.request());
  await until(() => t.store.seen('s', 'run-1'));
  const turn = t.engine.start('run-1');
  t.store.frame({ sessionId: 's', cwd: '/work' } as Parameters<Store['frame']>[0], turn.turnId,
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '帧里的回答' }] } }, 2);
  t.engine.end(turn, 'ok');
  await expect(pending).resolves.toMatchObject({ state: 'done', text: '帧里的回答' });
});

it('Claude：有投递标记但库里查不到消息，返回不明，不补发', async () => {
  const t = setup();
  t.store.intent('s', 'schedule', 'sent', { at: Date.now() }, 'run-1');
  await expect(t.port.run(t.request())).resolves.toMatchObject({ state: 'unknown' });
  expect(t.manager.entries.scheduled).not.toHaveBeenCalled();
});

it.each(['claude', 'codex'])('%s：只清掉本会话其他运行超过 30 天的标记，本次运行的标记再旧也不重投', async engine => {
  const t = setup();
  const day = 86_400_000;
  const mark = (id: string, days: number, s = 's') => t.store.intent(s, 'schedule', 'sent', { at: Date.now() - days * day }, id);
  mark('run-1', 31);
  mark('run-old', 31);
  mark('run-recent', 29);
  mark('run-other', 31, 's2');
  for (let i = 0; i < 2; i++) {
    await expect(t.port.run(t.request({ engine }))).resolves.toMatchObject({ state: 'unknown' });
    expect(t.store.intents('schedule', 's').map(r => r.id).sort()).toEqual(['run-1', 'run-recent']);
  }
  expect(t.store.intents('schedule', 's2').map(r => r.id)).toEqual(['run-other']);
  expect(t.manager.entries.scheduled).not.toHaveBeenCalled();
  expect(t.backend.run).not.toHaveBeenCalled();
});

it('Claude：投递前绑定文件不可读或损坏无法确认引擎时返回 unavailable，不报无法确认是否送达；投递后异常仍按不明处理', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cosyee-legacy-corrupt-'));
  dirs.push(dir);
  const sessionId = randomUUID();
  const enginesFile = join(dir, 'session-engines.json');
  writeFileSync(enginesFile, '{ broken-json', 'utf8');
  const state = new StateStore(join(dir, 'state.json'));
  const sessionStore = new SessionStore({
    state,
    enginesFile,
    readRetries: 0,
    log: () => {},
    hasClaudeTranscript: () => false,
  });
  const dots = new DotState(state);
  const dual = testDual();
  const dual2 = testDual();
  const manager = new Manager({
    sessionStore,
    dual,
    dots,
    ...testSessionPorts(dots),
    deferRecover: true,
    retryPollMs: 0,
    accounts: { resolve: () => ({ id: 'acc', dir }), prepare: vi.fn(), boundAccount: () => 'acc' },
  });
  manager['cwdOf'].set(sessionId, dir);
  const { store } = dual.local;
  const port = createLegacySessionPort({
    store,
    manager,
    backendFor: () => null,
  });
  const runAgent = createLegacyAgent(port, { toolkitCommand: 'cosyee-toolkit' });
  try {
    // 1. 损坏且无 Claude 转录：投递前直接拒绝，按 fail 计，不报「无法确认任务消息是否已送达」
    const res1 = await runAgent(
      { kind: 'agent', prompt: '检查', cwd: dir, backend: 'claude', session: 'reuse', sessionId },
      { id: randomUUID(), taskName: 't1', number: 1, signal: new AbortController().signal, onSession: vi.fn() },
    );
    expect(res1.status).toBe('fail');
    expect(res1.summary).toContain(CORRUPT_BINDING_ERROR);
    expect(res1.summary).not.toContain('无法确认任务消息是否已送达');
    expect(store.intents('schedule', sessionId)).toEqual([]);

    // 2. 绑定文件暂不可读：同样在投递前返回 unavailable -> fail
    let blocked = true;
    const enginesFile2 = join(dir, 'session-engines-locked.json');
    writeFileSync(enginesFile2, '{}', 'utf8');
    const sessionStore2 = new SessionStore({
      state,
      enginesFile: enginesFile2,
      readRetries: 0,
      log: () => {},
      fsOps: {
        readFileSync: (f) => {
          if (blocked && f === enginesFile2) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
          return readFileSync(f);
        },
      },
    });
    const manager2 = new Manager({
      sessionStore: sessionStore2,
      dual: dual2,
      dots,
      ...testSessionPorts(dots),
      deferRecover: true,
      retryPollMs: 0,
      accounts: { resolve: () => ({ id: 'acc', dir }), prepare: vi.fn(), boundAccount: () => 'acc' },
    });
    manager2['cwdOf'].set(sessionId, dir);
    const port2 = createLegacySessionPort({ store: dual2.local.store, manager: manager2, backendFor: () => null });
    const runAgent2 = createLegacyAgent(port2, { toolkitCommand: 'cosyee-toolkit' });
    const res2 = await runAgent2(
      { kind: 'agent', prompt: '检查', cwd: dir, backend: 'claude', session: 'reuse', sessionId },
      { id: randomUUID(), taskName: 't2', number: 1, signal: new AbortController().signal, onSession: vi.fn() },
    );
    expect(res2.status).toBe('fail');
    expect(res2.summary).toContain(UNREADABLE_BINDING_ERROR);
    expect(res2.summary).not.toContain('无法确认任务消息是否已送达');

    // 3. 绑定确认后，投递阶段抛错仍按不明（attention）处理
    blocked = false;
    vi.spyOn(manager2 as never, 'sendInternal' as never).mockImplementationOnce(() => { throw new Error('boom-after-check'); });
    const res3 = await runAgent2(
      { kind: 'agent', prompt: '检查', cwd: dir, backend: 'claude', session: 'reuse', sessionId },
      { id: randomUUID(), taskName: 't3', number: 1, signal: new AbortController().signal, onSession: vi.fn() },
    );
    expect(res3.status).toBe('attention');
    expect(res3.summary).toContain('无法确认任务消息是否已送达');
    expect(res3.summary).toContain('boom-after-check');
    await manager2.shutdown();
  } finally {
    await manager.shutdown();
    await dual.dispose();
    await dual2.dispose();
    state.closeAccounts();
  }
});

it('Claude：会话拒收时删掉标记，之后可以重新投递', async () => {
  const t = setup();
  t.manager.entries.scheduled.mockResolvedValueOnce({ state: 'unavailable', cause: 'switching' });
  await expect(t.port.run(t.request())).resolves.toEqual({ state: 'unavailable', cause: 'switching' });
  expect(t.store.intents('schedule', 's')).toEqual([]);
  expect(t.accepted).toEqual([]);
  const pending = t.port.run(t.request());
  await until(() => t.store.seen('s', 'run-1'));
  t.engine.end(t.engine.start('run-1'), 'ok', '好');
  await expect(pending).resolves.toMatchObject({ state: 'done', text: '好' });
});

it('Claude：消息还暂扣在信箱时不重投，等它结束', async () => {
  const t = setup();
  t.store.enqueue('s', { messageId: 'run-1', at: 1, mode: 'queue', state: 'held', heldReason: 'restart',
    content: [{ type: 'text', text: 'run-1' }], meta: { holdReasons: ['restart'] } });
  const pending = t.port.run(t.request());
  await new Promise(r => setTimeout(r, 30));
  expect(t.manager.entries.scheduled).not.toHaveBeenCalled();
  expect(t.accepted).toEqual([undefined]);
  t.engine.end(t.engine.start('run-1'), 'ok', '好');
  await expect(pending).resolves.toMatchObject({ state: 'done' });
});

it('Claude：别人中断的回合算失败，模型报错带原因', async () => {
  const t = setup();
  let pending = t.port.run(t.request());
  await until(() => t.store.seen('s', 'run-1'));
  t.engine.end(t.engine.start('run-1'), 'interrupted', '一半');
  await expect(pending).resolves.toEqual({ state: 'failed', reason: '回合被中断', text: '一半', accountId: 'acc' });
  pending = t.port.run(t.request({ runId: 'run-2' }));
  await until(() => t.store.seen('s', 'run-2'));
  t.engine.end(t.engine.start('run-2'), 'error');
  await expect(pending).resolves.toMatchObject({ state: 'failed', reason: '模型报错' });
});

it('Claude：中止时只撤回或中断这条消息，并归还账号', async () => {
  const t = setup();
  const ac = new AbortController();
  const pending = t.port.run(t.request({ signal: ac.signal }));
  await until(() => t.store.seen('s', 'run-1'));
  ac.abort();
  await expect(pending).resolves.toEqual({ state: 'cancelled' });
  await until(() => t.manager.cancelScheduledMessage.mock.calls.length === 1);
  expect(t.manager.cancelScheduledMessage).toHaveBeenCalledWith('s', 'run-1');
  expect(t.released).toEqual(['run-1']);
});

it('Claude：消息已收下但尚未进入等待阶段时中止，仍会撤回消息并归还账号', async () => {
  const t = setup();
  const ac = new AbortController();
  const pending = t.port.run(t.request({ signal: ac.signal }));
  expect(t.store.seen('s', 'run-1')).toBe(true);
  ac.abort();
  await expect(pending).resolves.toEqual({ state: 'cancelled' });
  expect(t.manager.cancelScheduledMessage).toHaveBeenCalledTimes(1);
  expect(t.manager.cancelScheduledMessage).toHaveBeenCalledWith('s', 'run-1');
  expect(t.released).toEqual(['run-1']);
});

it('Claude：消息交给会话后一直找不到，宽限后返回不明', async () => {
  const t = setup();
  let clock = 1_000;
  const port = createLegacySessionPort({ store: t.store, manager: t.manager, pollMs: 5,
    backendFor: () => null, now: () => clock });
  t.manager.entries.scheduled.mockResolvedValueOnce({ state: 'sent', accountId: 'acc', release: () => {} });
  const pending = port.run(t.request());
  await new Promise(r => setTimeout(r, 30));
  clock += 15_000;
  await expect(pending).resolves.toMatchObject({ state: 'unknown' });
});

it('委派：用 runId 作消息编号续接原会话，带旧会话接管信息，等空闲后再跑', async () => {
  const t = setup();
  t.setBusy(true);
  const pending = t.port.run(t.request({ engine: 'codex', accountId: 'd-acc', model: 'gpt', readOnly: true }));
  await new Promise(r => setTimeout(r, 30));
  expect(t.backend.run).not.toHaveBeenCalled();
  t.setBusy(false);
  await expect(pending).resolves.toEqual({ state: 'done', text: '委派完成', accountId: 'd-acc' });
  expect(t.runs[0]).toMatchObject({
    cwd: '/work', cwdExplicit: true, sessionId: 's', accountId: 'd-acc', messageId: 'run-1', readOnly: true,
    resume: { model: 'gpt', effort: null }, legacy: { backend: 'codex', sessionId: 's', accountId: 'd-acc', cwd: '/work' },
  });
  expect(t.accepted).toEqual(['d-acc']);
  // 重复调用返回原结果
  await expect(t.port.run(t.request({ engine: 'codex' }))).resolves.toMatchObject({ state: 'done', text: '委派完成' });
  expect(t.backend.run).toHaveBeenCalledTimes(1);
});

it('委派：续接旧 Kiro 会话不补 none 强度', async () => {
  const t = setup();
  await expect(t.port.run(t.request({ engine: 'kirocli', model: 'auto' }))).resolves.toMatchObject({ state: 'done' });
  expect(t.runs[0]).toMatchObject({ resume: { model: 'auto', effort: null }, defaults: { effort: null } });
});

it('委派：没投出去的报错返回不可用并删标记；投出去后的报错算失败', async () => {
  const t = setup();
  t.setRun(async () => { throw new Error('委派账号不可用'); });
  await expect(t.port.run(t.request({ engine: 'pi' }))).resolves.toMatchObject({ state: 'unavailable', cause: 'account' });
  expect(t.store.intents('schedule', 's')).toEqual([]);
  t.setRun(async () => { throw new Error('委派续接目录不一致'); });
  await expect(t.port.run(t.request({ engine: 'pi' }))).resolves.toMatchObject({ state: 'unavailable', cause: 'not-found' });
  t.setRun(async o => { t.engine.accept(o.messageId!); throw new Error('进程退出'); });
  await expect(t.port.run(t.request({ engine: 'pi' }))).resolves.toEqual({ state: 'failed', reason: '进程退出' });
  expect(t.runs[0].resume).toEqual({ model: null, effort: 'none' });
  // 重启后：消息在库里但没有结束的回合，不再跑
  await expect(t.port.run(t.request({ engine: 'pi' }))).resolves.toMatchObject({ state: 'unknown' });
  expect(t.backend.run).toHaveBeenCalledTimes(3);
});

it('委派：会话被别处占用时重试，不算不可用', async () => {
  const t = setup();
  let first = true;
  const base = t.backend.run.getMockImplementation()!;
  t.backend.run.mockImplementation(async o => {
    if (first) { first = false; throw new Error('该 conversation_id 正在执行中'); }
    return base(o);
  });
  await expect(t.port.run(t.request({ engine: 'codex' }))).resolves.toMatchObject({ state: 'done' });
  expect(t.backend.run).toHaveBeenCalledTimes(2);
});

it('委派：同一 runId 并发等后端空闲时只调用一次，并共享同一结果', async () => {
  const t = setup();
  t.setBusy(true);
  const pending = [1, 2].map(() => t.port.run(t.request({ engine: 'pi' })));
  await new Promise(r => setTimeout(r, 20));
  t.setBusy(false);
  const results = await Promise.all(pending);
  expect(t.backend.run).toHaveBeenCalledTimes(1);
  expect(results).toEqual([
    { state: 'done', text: '委派完成', accountId: 'd-acc' },
    { state: 'done', text: '委派完成', accountId: 'd-acc' },
  ]);
  expect(t.accepted).toEqual(['d-acc', 'd-acc']);
});

it('Claude：同号等待者只取消一个，不撤回另一方仍在等的消息', async () => {
  const t = setup();
  const ac = new AbortController();
  const first = t.port.run(t.request({ signal: ac.signal }));
  const second = t.port.run(t.request());
  await until(() => t.store.seen('s', 'run-1'));
  ac.abort();
  await expect(first).resolves.toEqual({ state: 'cancelled' });
  t.engine.end(t.engine.start('run-1'), 'ok', '完成');
  await expect(second).resolves.toMatchObject({ state: 'done', text: '完成' });
  expect(t.manager.cancelScheduledMessage).not.toHaveBeenCalled();
});

it('Claude：同一 runId 在投递挂起期间并发调用只投递一次，并共享同一结果', async () => {
  const t = setup();
  let finishDeliver!: () => void;
  t.manager.entries.scheduled.mockImplementationOnce(async p => {
    await new Promise<void>(r => { finishDeliver = r; });
    t.engine.accept(p.runId);
    return { state: 'sent', accountId: 'acc', release: () => t.released.push(p.runId) };
  });
  const pending = [1, 2].map(() => t.port.run(t.request()));
  await until(() => Boolean(finishDeliver));
  finishDeliver();
  await until(() => t.store.seen('s', 'run-1'));
  t.engine.end(t.engine.start('run-1'), 'ok', '并发结果');
  const results = await Promise.all(pending);
  expect(t.manager.entries.scheduled).toHaveBeenCalledTimes(1);
  expect(results).toEqual([
    { state: 'done', text: '并发结果', accountId: 'acc' },
    { state: 'done', text: '并发结果', accountId: 'acc' },
  ]);
});
