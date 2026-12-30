import { appendFileSync, existsSync, mkdtempSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { HandoffStore } from '../../session/coordinator/handoffStore.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Manager } from '../../claude/manager.js';
import { PLAN_APPROVED_NOTE } from '../shared/planReply.js';
import { seedLegacyQueue } from '../testing/legacyQueue.js';
import { testSessionPorts } from '../../session/sessionFixture.js';
import { scheduler } from '../../scheduler/index.js';
import { DotState } from '../../state.js';
import { Pins } from '../../pins.js';
import { Session } from '../runtime/session.js';
import { createV2MainEngine } from './mainEngine.js';
import { StopStore } from '../../stops.js';
import { Trash } from '../../trash.js';
import { StateStore } from '../../workspaces.js';
import { fault } from '../contract.js';
import { SessionStore } from '../../session/store.js';
import { Store } from '../runtime/store.js';
import { testDual } from '../testing/testDual.js';
import { DualApplication } from './application.js';
import type { LocalDualOptions } from './localTypes.js';
import { RuntimeGate } from '../runtime/index.js';

const id = '22222222-2222-4222-8222-222222222222';
const config = { model: 'sonnet', effort: 'medium' } as const;
function fixture(withConfig = false, openMailbox = false, now?: () => number, reopen?: string, withState = false) {
  const dir = reopen ?? mkdtempSync(join(tmpdir(), 'cosyee-host-'));
  vi.stubEnv('COSYEE_HOME', dir);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'claude'));
  const store = new StateStore(join(dir, 'state.json'));
  const sessionStore = new SessionStore({ state: store, enginesFile: join(dir, 'bindings.json') });
  if (withConfig) sessionStore.setConfig(id, { ...config });
  const engines = {
    get: (s: string) => sessionStore.binding(s),
    set: (s: string, b: { engine: any; accountId?: string; nativeId?: string }) => sessionStore.bind(s, b),
    has: (s: string) => sessionStore.hasEngineBinding(s),
    delete: (s: string) => sessionStore.unbind(s, 'engine'),
  };
  const dots = new DotState(store);
  const stops = new StopStore(store);
  const options = vi.fn(() => { throw new Error('unexpected runtime initialization'); });
  const database = join(dir, 'saved.sqlite');
  const dual = openMailbox ? testDual({ database }) : new DualApplication(options, undefined, database);
  const pins = now ? new Pins(store, { now, hasStatus: sid => !!dots.dot(sid), isPeer: sid => !!sessionStore.peer(sid) }) : undefined;
  const manager = new Manager({
    dual, sessionStore, dots, stops, pins, ...testSessionPorts(dots), ...(withState && { store }),
    engineAccount: (_, account = 'dev') => ({ id: account, dir }),
    deferRecover: true, retryPollMs: 0,
  });
  return { manager, dir, dual, database, engines, sessionStore, options, stops, dots, pins, state: store };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers(); });

it('订阅清除未读时即使没有置顶监听也通知对应会话', async () => {
  const { manager, dots, dual } = fixture(true, true);
  try {
    dots.markUnread(id);
    const change = vi.spyOn(manager.changes, 'session');
    await manager.handle({ send: vi.fn() }, { t: 'subscribe', sessionId: id });
    expect(change.mock.calls.map(([sid]) => sid)).toContain(id);
  } finally { await manager.shutdown(); await dual.dispose(); }
});

it('改名后标脏，关闭取消未发通知', async () => {
  const { manager, dir, dual } = fixture(true, true);
  const change = vi.spyOn(manager.changes, 'session');
  const publish = vi.fn();
  manager.addClient({ send: publish });
  try {
    await manager['autoTitle']!.manual(id, dir, '新标题');
    expect(change).toHaveBeenCalledWith(id, dir);
  } finally { await manager.shutdown(); await dual.dispose(); }
  manager.changes.flush();
  expect(publish.mock.calls.filter(([f]) => f.t === 'sessions.changed')).toEqual([]);
});

it('全局排空开始、撤销各刷新一次已列目录，仅 hold 不刷新', async () => {
  const { manager, dir, dual } = fixture(true, true);
  try {
    for (const cwd of [dir, dir, join(dir, 'other')]) await manager['sessions'].list(cwd);
    const change = vi.spyOn(manager.changes, 'structure');
    const scopes = vi.spyOn(manager.changes, 'scope');
    manager.coordinator.setHoldForRestart(true); manager.coordinator.cancelDrainSessions();
    expect(change).not.toHaveBeenCalled();
    await manager.coordinator.drainSessions();
    await manager.coordinator.drainSessions();
    manager.coordinator.cancelDrainSessions(); manager.coordinator.cancelDrainSessions();
    expect.soft(scopes.mock.calls).toEqual([['pins', 'stage'], ['pins', 'stage']]);
    expect(change.mock.calls).toEqual([[dir], [join(dir, 'other')], [dir], [join(dir, 'other')]]);
  } finally { await manager.shutdown(); await dual.dispose(); }
});

it('客户端 send.peer 不写来源、不改变自动置顶', async () => {
  const { manager, dir, dual, pins, sessionStore } = fixture(true, true, Date.now);
  try {
    pins!.autoPin(id, dir);
    const scope = vi.spyOn(manager.changes, 'scope');
    const submit = vi.spyOn(manager as any, 'sendInternal').mockResolvedValue(undefined);
    const msg = { t: 'send' as const, sessionId: id, isNew: false, cwd: dir, text: 'peer', id: '11111111-1111-4111-8111-111111111111',
      peer: { machine: 'remote', sessionId: id, title: 'origin' } };
    await manager.handle({ trustedUserInput: true, send: vi.fn() }, msg);
    expect(submit).toHaveBeenCalledOnce();
    expect(sessionStore.peer(id)).toBeUndefined();
    expect(pins!.kind(id)).toBe('auto');
    expect(scope).not.toHaveBeenCalledWith('pins');
  } finally { pins!.dispose(); await manager.shutdown(); await dual.dispose(); }
});

it('entries.peer 记录对端来源并通知自动置顶消失', async () => {
  const { manager, dir, dual, pins, sessionStore } = fixture(true, true, Date.now);
  try {
    const peer = { machine: 'remote', sessionId: id, title: 'origin' };
    const msgId = '11111111-1111-4111-8111-111111111111';
    const params = { sessionId: id, cwd: dir, text: 'peer', config, isNew: true, peer };
    pins!.autoPin(id, dir);
    const scope = vi.spyOn(manager.changes, 'scope');
    vi.spyOn(manager as any, 'sendInternal').mockResolvedValue(undefined);
    await manager.entries.peer({ ...params, msgId });
    expect(pins!.kind(id)).toBeNull();
    expect(sessionStore.peer(id)).toMatchObject(peer);
    expect(scope.mock.calls).toEqual([['pins']]);
  } finally { pins!.dispose(); await manager.shutdown(); await dual.dispose(); }
});

it('对端来源仅移除自动置顶，退回草稿只刷新一次置顶占位', async () => {
  const { manager, dir, dual, pins, sessionStore } = fixture(true, true, Date.now);
  try {
    const send = vi.fn();
    manager.addClient({ send });
    vi.spyOn(manager['sessions'], 'cachedSummary').mockImplementation(() => ({ verify: undefined,
      read: () => ({ id, cwd: dir, phase: 'idle', title: '', lastActiveAt: 0, dot: null, pinned: null, peer: sessionStore.peer(id) ?? undefined }) }));
    const scope = vi.spyOn(manager.changes, 'scope');
    pins!.autoPin(id, dir);
    const peer = { machine: 'remote', sessionId: id, title: 'origin' };
    const changed = vi.spyOn(manager.changes, 'session');
    manager['recordPeer'](id, dir, peer);
    await manager.changes.flush();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ t: 'sessions.changed', items: [expect.objectContaining({ id, peer })] }));
    expect(changed.mock.calls).toEqual([[id, dir]]);
    changed.mockClear();
    manager['recordPeer'](id, dir, { ...peer });
    expect(changed).not.toHaveBeenCalled();
    expect(scope.mock.calls).toEqual([['pins']]);
    pins!.pin(id, dir);
    manager['recordPeer'](id, dir, { ...peer, title: 'new' });
    expect(pins!.kind(id)).toBe('manual');
    expect(scope).toHaveBeenCalledTimes(1);
    manager['revertDraft'](id); manager['revertDraft'](id);
    expect(scope.mock.calls).toEqual([['pins'], ['pins']]);
  } finally { pins!.dispose(); await manager.shutdown(); await dual.dispose(); }
});

it('分叉与遗忘会话精确通知目录和集合', async () => {
  const { manager, dir, dual, pins } = fixture(true, true, Date.now);
  const child = '11111111-1111-4111-8111-111111111111';
  try {
    const publish = vi.fn();
    manager.addClient({ send: publish });
    manager['finishFork'](id, child, dir); manager.changes.flush();
    expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({ dirs: [dir], scopes: ['pins'] });
    manager.forgetSession(child); manager.changes.flush();
    expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({ dirs: [dir], scopes: ['pins', 'deleted'] });
  } finally { pins!.dispose(); await manager.shutdown(); await dual.dispose(); }
});

it('额度压缩释放即使停止记录已变也标脏', async () => {
  const { manager, dir, dual } = fixture(true, true);
  try {
    const runtime = { snapshot: {} } as Parameters<typeof manager['finishQuotaCompact']>[2];
    manager['quotaCompacts'].set(id, runtime);
    vi.spyOn(manager as any, 'restoreQuotaCompact').mockResolvedValue(undefined);
    const change = vi.spyOn(manager.changes, 'session');
    await manager['finishQuotaCompact'](id, { state: 'waiting', kind: 'rate_limit', reason: 'quota', attempts: 0, at: 1, cwd: dir }, runtime);
    expect(change.mock.calls.map(([s]) => s)).toEqual([id]);
  } finally { await manager.shutdown(); await dual.dispose(); }
});

it.each(['pending', 'compact', 'unknown'])('冷订阅在回放之后打开本地库，恢复队列和未决提示：%s', async scenario => {
  const { manager, dual, database, stops } = fixture(true, true);
  const store = new Store(database);
  const item = { messageId: 'saved', at: 1, mode: 'queue' as const, content: [{ type: 'text' as const, text: 'saved' }],
    ...(scenario === 'compact' ? { state: 'held' as const, heldReason: 'compact' as const } : {}) };
  store.enqueue(id, item);
  if (scenario === 'unknown') expect(store.receipts.reserve(id, 'attempt', [item])).toBeTruthy();
  store.close();
  const sent: any[] = [];
  const beforeOpen: string[] = [];
  manager['runners'].set(id, { status: 'starting', reportedStatus: 'idle', autoTurn: true,
    waitingDetail: () => ({ delegates: 1, awaited: 0, queued: 0 }), promptItems: () => [],
    snapshot: () => ({ events: [{ type: 'user' }], status: 'idle' }) } as never);
  try {
    expect(dual.opened).toBeUndefined();
    await manager['subscribe']({ send(msg) { sent.push(msg); if (!dual.opened) beforeOpen.push(msg.t); } }, id);
    expect(beforeOpen).toEqual(['status', 'mode', 'waiting', 'stop', 'handoff', 'replay']);
    expect(sent[0].status).toBe('starting');
    expect(sent.find(m => m.t === 'queue').items).toMatchObject([{ id: 'saved', ...(scenario === 'compact' && { held: 'compact' }) }]);
    expect(sent.some(m => m.t === 'error' && m.message === '上次投递尚未确认，队列已保留，不会自动重发')).toBe(scenario === 'unknown');
    // 停止记录已给出重发选择时不再重复提示；会话损坏的原因每次订阅都要送到。
    const errors = async () => {
      sent.length = 0;
      await manager['subscribe']({ send(msg) { sent.push(msg); } }, id);
      return sent.filter(m => m.t === 'error').map(m => m.message);
    };
    stops.set(id, { kind: 'interrupted', reason: '可能没有送达', attempts: 0, state: 'stopped', at: 1, undelivered: 'saved' });
    expect(await errors()).toEqual([]);
    dual.local.mailbox.isolate(id);
    expect(await errors()).toEqual(['会话数据损坏，已暂停投递，请修复后重启']);
  } finally { manager['runners'].delete(id); await manager.shutdown(); await dual.dispose(); }
});

it('引擎已先改状态，边沿按旧值比较且停下清除 waiting', async () => {
  const { manager, dual, dots } = fixture();
  try {
    let current: 'running' | 'idle' = 'running';
    dots.engineStatus = () => current;
    dots.onChange = vi.fn(); dots.onRunningChange = vi.fn();
    expect(dots.setRunning(id, true, 'idle')).toBe(true);
    expect(dots.onChange).toHaveBeenCalledOnce();
    expect(dots.onChange).toHaveBeenCalledWith(id, null, 'running');
    expect(dots.onRunningChange).toHaveBeenCalledOnce();
    dots.setWaiting(id, true);
    expect(dots.dot(id)).toBe('waiting');
    current = 'idle'; dots.setRunning(id, false, 'running');
    current = 'running'; dots.setRunning(id, true, 'idle');
    expect(dots.dot(id)).toBe('running');
  } finally { await manager.shutdown(); await dual.dispose(); }
});

it.each([false, true])('待答、重复上报、运行直接退出和关闭中探测替换，替换=%s', async replace => {
  const { manager, dir, dual, dots } = fixture(true, true);
  function make(probe: boolean) {
    return manager['buildRunner'](id, dir, true, config, probe, ({ hooks }) => {
      const r = { status: 'idle', get reportedStatus() { return this.status; }, alive: false,
        start() { this.status = 'running'; hooks.onStatus('running'); },
        idle() { this.status = 'idle'; hooks.onStatus('idle'); }, exit: hooks.onExit };
      return r as never;
    });
  }
  try {
    const runner = make(false);
    manager['runners'].set(id, runner);
    const edge = dots.onRunningChange = vi.fn();
    dots.onChange = vi.fn();
    runner.start(); runner.start();
    expect(dots.dot(id)).toBe('running');
    expect(edge).toHaveBeenCalledOnce();
    expect(dots.onChange).toHaveBeenCalledOnce();
    dots.setAttention(id, true);
    expect(manager.coordinator.state(id)).toBe('waiting-user');
    const changed = vi.spyOn(manager.changes, 'session');
    (runner as any).idle();
    expect(dots.dot(id)).toBe('attention');
    expect(changed).toHaveBeenCalledWith(id, dir);
    runner.start();
    dots.setAttention(id, false);
    if (replace) {
      manager['createEngine'] = () => make(true);
      const probe = await manager['startProbe'](id, dir, true);
      (runner as any).exit();
      expect(dots.dot(id)).toBe('running');
      edge.mockClear();
      (probe as any).idle();
    } else {
      edge.mockClear();
      (runner as any).exit();
    }
    expect(edge).toHaveBeenCalledOnce();
    expect(dots.dot(id)).toBeNull();
    expect(dots.isRunning(id)).toBe(false);
  } finally { manager['runners'].delete(id); await manager.shutdown(); await dual.dispose(); }
});

it.each(['reject', 'notice', 'twonotices', 'delegate'])('热进程等待开轮不产生运行点或永久置顶：%s', async scenario => {
  let clock = 100, seq = 0, delivering = false;
  const { manager, dir, dual, dots, pins } = fixture(true, true, () => clock);
  let send!: (event: unknown) => void;
  // 只替代底层驱动和持久化；开轮窗口由真实 Session.deliver 建立、撤销。
  const session = Object.create(Session.prototype);
  Object.defineProperties(session, { compactionRecord: { value: undefined }, busy: { value: false }, sessionId: { value: id } });
  Object.assign(session, { record: {}, registry: {
    mailbox: { finishCompact() {}, beginAttempt() { delivering = true; }, finishAttempt() { delivering = false; }, isDelivering: () => delivering },
    store: { transaction: (work: () => void) => work(), receipts: { release: () => true } },
  }, message: (x: unknown) => x, checkWritable() {}, close: async () => {},
  info: async () => ({ sessionId: id, cwd: dir, account: { type: 'claude', accountId: 'a' }, lastSeq: seq }),
  async *events(_: unknown, { signal }: { signal: AbortSignal }) {
    yield { kind: 'status', sessionId: id, seq: ++seq, data: { status: 'idle' } };
    while (!signal.aborted) {
      const event = await new Promise(resolve => { send = resolve; signal.addEventListener('abort', () => resolve(null), { once: true }); });
      if (!event) return;
      yield event;
    }
  } });
  const runner = manager['buildRunner'](id, dir, true, config, false, init => createV2MainEngine({
    init, accountId: 'a', engine: 'claude', open: async () => session, nativeId: () => undefined,
  }));
  manager['runners'].set(id, runner);
  try {
    await runner.initInfo!();
    clock += 901_000; pins!.sweep(false);
    expect(pins!.kind(id)).toBeNull();
    const jobs = manager['jobsFor'](id)['o'].onChange!;
    if (scenario === 'delegate') jobs([{ state: 'running' } as never]);
    const edges = dots.onChange = vi.fn(dots.onChange!);
    const statuses = vi.spyOn(dots, 'setRunning');
    let reject!: (error: Error) => void;
    const gate = new Promise<void>((_, fail) => { reject = fail; });
    Object.assign(session, { live: { prompt: () => gate }, check() {}, stream: { state: {} } });
    const delivery = session.deliver(session.live, { messageId: 'm' }, true, undefined, undefined, undefined, { attempt: 't' });
    expect(runner.status).toBe('starting');
    expect(manager.coordinator.state(id)).toBe('running');
    expect(runner.reportedStatus).toBe('idle');
    expect(dots.dot(id)).toBe(scenario === 'delegate' ? 'running' : null);
    if (scenario === 'delegate') jobs([]);
    const count = scenario === 'notice' ? 1 : scenario === 'twonotices' ? 2 : 0;
    for (let i = 0; i < count; i++) {
      send({ sessionId: id, seq: ++seq, kind: 'notice', data: { message: `warn${i}` } });
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    expect(statuses).toHaveBeenCalledTimes(count);
    reject(Error('validation'));
    await expect(delivery).rejects.toThrow('validation');
    expect(runner.status).toBe('idle');
    runner.shutdown(); await runner.whenClosed();
    clock += 901_000; pins!.sweep(false);
    expect(edges.mock.calls).toEqual(scenario === 'delegate' ? [[id, 'running', null], [id, null, 'unread']] : []);
    expect(dots.dot(id)).toBe(scenario === 'delegate' ? 'unread' : null);
    expect(pins!.kind(id)).toBe(scenario === 'delegate' ? 'auto' : null);
  } finally { runner.shutdown(); await runner.whenClosed(); pins!.dispose(); await manager.shutdown(); await dual.dispose(); }
});

it.each(['claude', 'codex'] as const)('subscribing to %s shows a persisted queue without starting a sender', async engine => {
  const { manager, dir, dual, engines } = fixture(false, true);
  const { store } = dual.local;
  const send = vi.fn();
  const deliver = vi.spyOn(dual.local.mailbox['delivery'], 'prepare');
  try {
    if (engine === 'codex') engines.set(id, { engine, accountId: 'dev' });
    seedLegacyQueue(dir, id, [{ id: 'old', text: 'old', createdAt: 1, state: 'held', heldReason: 'restart', mode: 'later' }]);
    await manager.coordinator.recovery.startRecovery();
    await manager['subscribe']({ send }, id);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ t: 'queue', items: [expect.objectContaining({ id: 'old' })] }));
    expect(deliver).not.toHaveBeenCalled();
    const item = { messageId: 'new', content: [{ type: 'text' as const, text: 'new' }], mode: 'queue' as const, at: 2 };
    store.enqueue(id, item);
    expect(store.receipts.reserve(id, 'attempt', [item])).toBeTruthy();
    await manager['subscribe']({ send }, id);
    expect(deliver).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ t: 'error', message: expect.stringContaining('未确认') }));
    expect(store.receipts.hasPending(id)).toBe(true);
    expect(dual.local.mailbox.entries(id).filter(q => q.id === 'old')).toHaveLength(1);
  } finally { await manager.shutdown(); await dual.dispose(); }
});

it('待答点不变时，后台开始和结束都通知对应目录；只在新增置顶时刷新集合', async () => {
  const { manager, dual, dir, dots, pins } = fixture(false, true, Date.now);
  const send = vi.fn();
  try {
    manager['cwdOf'].set(id, dir);
    manager.addClient({ send });
    dots.setAttention(id, true);
    manager.changes.flush();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ dirs: [dir], scopes: ['pins'] }));
    for (const count of [1, 0]) {
      send.mockClear();
      dots.setBackground(id, count, 'delegate');
      expect(dots.dot(id)).toBe('attention');
      manager.changes.flush();
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ t: 'sessions.changed', dirs: [dir], scopes: [] }));
    }
  } finally { pins!.dispose(); await manager.shutdown(); await dual.dispose(); }
});

it('压缩与交接开始、阶段变化和结束不依赖运行点通知', async () => {
  const { manager, dual, dir } = fixture(false, true);
  const send = vi.fn();
  try {
    manager['cwdOf'].set(id, dir);
    manager.addClient({ send });
    const check = (phase: string) => {
      expect(manager.coordinator.state(id)).toBe(phase);
      manager.changes.flush();
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ t: 'sessions.changed', dirs: [dir] }));
      send.mockClear();
    };
    manager['compression'].apply(id, { origin: 'manual', phase: 'compact', startedAt: 1 });
    check('compacting');
    manager['compression'].finish(id);
    check('idle');
    const active = { cwd: dir, jobs: { endWrapUp() {} }, info: { state: 'wrapping' } } as never;
    manager['activeHandoffs'].set(id, active);
    manager.handoffs.updateHandoff(id, active, { state: 'preparing' });
    check('handing-off');
    manager.handoffs.endHandoff(id, active);
    check('idle');
  } finally { await manager.shutdown(); await dual.dispose(); }
});

it('仅队列暂扣改变 phase，状态点不变也发布', async () => {
  const { manager, dual, dir, dots } = fixture(false, true);
  const { mailbox, store } = dual.local;
  const send = vi.fn();
  try {
    manager['cwdOf'].set(id, dir);
    store.enqueue(id, { messageId: 'pending', content: [], mode: 'queue', at: 1 });
    expect(manager.coordinator.state(id)).toBe('running');
    manager.changes.flush();
    manager.addClient({ send });
    const dot = dots.dot(id);
    await mailbox.hold(id, 'compact');
    expect(dots.dot(id)).toBe(dot);
    expect(manager.coordinator.state(id)).toBe('compacting');
    manager.changes.flush();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ t: 'sessions.changed', dirs: [dir] }));
  } finally { await manager.shutdown(); await dual.dispose(); }
});

it('hands restart messages to the runtime during an active compact, and refuses account switches', async () => {
  const { manager, dir, dual } = fixture(false, true);
  const { mailbox } = dual.local;
  const flows = manager['compactFlows'];
  const forward = vi.spyOn(mailbox['delivery'], 'prepare').mockResolvedValue({ status: 'busy' });
  await manager.coordinator.recovery.startRecovery();
  try {
    flows.add(id);
    manager['cwdOf'].set(id, dir);
    manager.coordinator.setHoldForRestart(true);
    await manager['sendInternal'](id, dir, 'two', config, { msgId: 'second', mode: 'next', source: 'peer' });
    expect(forward).not.toHaveBeenCalled();
    expect(mailbox.queue(id)).toMatchObject([{ id: 'second', held: 'restart' }]);
    manager.coordinator.cancelDrainSessions();
    await expect.poll(() => forward.mock.calls.length).toBe(1);
    expect(JSON.stringify(forward.mock.calls[0])).toContain('"second"');
    expect(manager.validateAccountSwitch(id, 'new')).toMatchObject({ ok: false, code: 409 });
    await expect(manager.switchSessionAccount(id, 'new')).resolves.toMatchObject({ ok: false, code: 409 });
  } finally { flows.delete(id); await manager.shutdown(); await dual.dispose(); }
});

it('recovers only an idle restart queue on boot and cancels a forgotten session before its timer fires', async () => {
  vi.useFakeTimers();
  const { manager, dir, dual, sessionStore } = fixture(true, true);
  const { store } = dual.local;
  const { mailbox } = dual.local;
  const resume = vi.spyOn(mailbox['delivery'], 'prepare').mockResolvedValue({ status: 'busy' });
  const ids = [id, ...['3', '4', '5', '6', '7', '8', '9', 'a'].map(c => c + id.slice(1))];
  const remote = ids[5]!, compacting = ids[6]!, stopped = ids[7]!, asking = ids[8]!;
  const msg = { id: 'held', text: 'text', createdAt: 42, mode: 'later', state: 'held', heldReason: 'restart' } as const;
  try {
    for (const sid of ids) {
      store.save({ sessionId: sid, kind: 'chat', model: config.model, cwd: dir, createdAt: 1, lastActiveAt: 1, revision: 0,
        account: { machine: sid === remote ? 'other' : 'local', type: 'claude', accountId: 'default' } });
      seedLegacyQueue(dir, sid, [msg]);
      sessionStore.setConfig(sid, { ...config });
    }
    const reserved = ids[2]!;
    const item = { messageId: msg.id, content: [{ type: 'text' as const, text: msg.text }], mode: 'queue' as const, at: 42 };
    store.enqueue(reserved, item);
    expect(store.receipts.reserve(reserved, 'uncertain', [item])).toBeTruthy();
    for (const sid of [ids[3]!, compacting, stopped, asking]) seedLegacyQueue(dir, sid, [{ ...msg, heldReason: 'compact' }]);
    for (const sid of [compacting, stopped, asking]) {
      store.writeCompaction(sid, { id: 'manual', origin: 'manual', stage: 'compact', attempt: 1, resume: false, startedAt: 1 });
    }
    const start = vi.fn();
    const runner = manager['recoveryRunner'].bind(manager);
    vi.spyOn(manager as never, 'recoveryRunner').mockImplementation(((...args: Parameters<typeof runner>) =>
      [compacting, stopped, asking].includes(args[0]) ? { start: () => start(args[0]) } : runner(...args)) as never);
    await Promise.all([manager.coordinator.recovery.startRecovery(), manager.coordinator.recovery.startRecovery()]);
    // 未决回执优先占用首个恢复名额，普通 restart 队列随后错峰。
    expect(resume).not.toHaveBeenCalled();
    expect(manager.coordinator.recovery.hasPendingResume(id)).toBe(true);
    expect(manager.coordinator.recovery.hasPendingResume(ids[1]!)).toBe(true);
    expect(manager.coordinator.recovery.hasPendingResume(reserved)).toBe(false);
    expect(manager.coordinator.recovery.hasPendingResume(ids[3]!)).toBe(true);
    // 压缩记录已落盘但没开轮：错峰打开会话接着压，暂扣留到压缩结束。
    for (const sid of [compacting, stopped, asking]) expect(manager.coordinator.recovery.hasPendingResume(sid)).toBe(true);
    expect(mailbox.holdReasons(compacting)).toEqual(['compact']);
    const scheduledRemote = manager.coordinator.recovery.hasPendingResume(remote);
    expect(() => manager.forgetSession(ids[1]!)).toThrow(/未完成/);
    expect(await mailbox.cancel(ids[1]!, msg.id)).toMatchObject({ ok: true });
    manager.forgetSession(ids[1]!);
    expect(manager.coordinator.recovery.hasPendingResume(ids[1]!)).toBe(false);
    expect(await mailbox.cancel(ids[4]!, msg.id)).toMatchObject({ ok: true });
    // 错峰等待期间用户停止或出现待回应，到点不能再打开会话。
    vi.spyOn(manager as never, 'hasPendingPrompt').mockImplementation(((sid: string) => sid === asking) as never);
    manager['stops']!.set(stopped, { kind: 'interrupted', reason: '用户停止', attempts: 0, state: 'stopped', at: 1 });
    await vi.advanceTimersByTimeAsync(9000);
    expect(scheduledRemote).toBe(false);
    expect(start.mock.calls).toEqual([[compacting]]);
    expect(mailbox.holdReasons(compacting)).toEqual(['compact']);
    expect(resume.mock.calls.map(([sid, q]) => [sid, q.messageId])).toEqual([[id, msg.id], [ids[3], msg.id]]);
    expect(store.receipts.hasPending(reserved)).toBe(true);
    expect(mailbox.queue(remote)).toMatchObject([{ id: msg.id, text: msg.text, held: 'restart' }]);
    expect(mailbox.entries(reserved)).toMatchObject([{ id: msg.id, text: msg.text, mode: msg.mode, at: msg.createdAt, state: 'unknown' }]);
  } finally { await manager.shutdown(); await dual.dispose(); }
});

it.each(['绑定', '模型', '待答', '写停再清', '停止', '远端', '实例', '有效'])('只兑现原启动许可：%s', async change => {
  const { manager, dir, dual, sessionStore, stops } = fixture(true, true);
  const { mailbox, store } = dual.local;
  const prepare = vi.spyOn(mailbox['delivery'], 'prepare').mockResolvedValue({ status: 'busy' });
  const sign = vi.spyOn(mailbox, 'recoveryPermit');
  try {
    store.save({ sessionId: id, kind: 'chat', model: 'sonnet', createdAt: 1, cwd: dir,
      account: { machine: change === '远端' ? 'remote' : 'local', type: 'claude', accountId: 'default' } } as never);
    seedLegacyQueue(dir, id, [{ id: 'old', text: '旧', createdAt: 1, mode: 'later', state: 'held', heldReason: 'restart' }]);
    const recovery = manager.coordinator.recovery;
    await recovery.openMailbox();
    expect(sign).toHaveBeenCalledTimes(change === '远端' ? 0 : 1);
    if (change === '绑定') sessionStore.bind(id, { engine: 'claude', accountId: 'other' });
    if (change === '模型') sessionStore.setConfig(id, { ...config, model: 'other' });
    if (change === '待答') vi.spyOn(manager, 'hasPendingPrompt').mockReturnValue(true);
    if (change === '写停再清') {
      stops.set(id, { kind: 'fatal', state: 'stopped', reason: '暂停', attempts: 0, at: 1 });
      stops.clear(id);
    }
    if (change === '停止') expect(manager.interruptSession(id)).toBe(true);
    if (change === '实例') manager['runners'].set(id, { promptItems: () => [] } as never);
    await recovery.startRecovery();
    await mailbox.whenIdle(id);
    expect(prepare).toHaveBeenCalledTimes(change === '有效' ? 1 : 0);
    expect(mailbox.entries(id)[0]?.heldReasons).toEqual(change === '有效' ? [] : ['restart']);
  } finally { manager['runners'].delete(id); await manager.shutdown(); await dual.dispose(); }
});

function legacyFixture(engine: 'claude' | 'codex' = 'codex') {
  const f = fixture(true, true, undefined, undefined, true);
  const { manager, dual, dir } = f;
  const { store, mailbox } = dual.local;
  const { recovery, retry } = manager.coordinator;
  const prompts = manager['promptStore']!;
  const card = () => prompts.upsertPrompt(id, { id: 'p', kind: 'plan', input: { plan: '旧方案' }, createdAt: 11 });
  const start = (turnId = 'old') => store.start(id, { turnId, startedAt: 10, startedBy: 'message', messageIds: ['first'] });
  const frame = (name: string, parent?: string) => ({ type: 'assistant', parent_tool_use_id: parent,
    message: { content: [{ type: 'tool_use', id: 'tool', name, input: {} }] } });
  store.save({ sessionId: id, model: 'sonnet', kind: 'chat', createdAt: 1, lastActiveAt: 10, revision: 1, cwd: dir,
    account: { machine: 'local', type: engine, accountId: 'default' } } as never);
  const close = async () => { manager['runners'].delete(id); await manager.shutdown(); await dual.dispose(); await f.state.idle(); };
  return { ...f, store, mailbox, recovery, retry, prompts, card, start, frame, close };
}

it.each(['EnterPlanMode', 'ExitPlanMode', 'mcp__cosyee__ExitPlanMode', 'enter_plan_mode'])('无卡崩溃只认同轮顶层调用：%s', async name => {
  const f = legacyFixture();
  try {
    f.start();
    f.store.frame(f.store.get(id)!, 'old', f.frame(name, 'child'), 11);
    f.prompts.addNote(id, PLAN_APPROVED_NOTE);
    expect(f.recovery.legacy.inspect(id).decision).toBe('allow');
    f.store.frame(f.store.get(id)!, 'old', f.frame(name), 12);
    await f.recovery.openMailbox();
    expect(f.store.legacyDecision(id)).toMatchObject({ decision: 'plan-hold', evidence: 'tool:tool' });
    const prior = f.store.legacyDecision(id)!;
    expect(f.store.saveLegacyDecision(id, 'stale', prior.target, 'review', 'wrong')).toBe(false);
    expect(f.store.legacyDecision(id)).toEqual(prior);
    expect(f.mailbox.isIsolated(id)).toBe(false);
    f.start('new');
    expect(f.recovery.legacy.inspect(id).decision).toBe('allow');
  } finally { await f.close(); }
});

it.each(['普通', '上一轮', '不明'])('Claude 原生历史没有回合外键：%s', async kind => {
  const f = legacyFixture('claude');
  try {
    f.start();
    const file = join(f.dir, 'native.jsonl');
    const trace = f.frame(kind === '普通' ? 'Read' : 'EnterPlanMode');
    writeFileSync(file, JSON.stringify({ ...trace, timestamp: new Date(kind === '上一轮' ? 5 : 15).toISOString() }) + '\n');
    vi.spyOn(f.manager['sessions'], 'locateSync').mockReturnValue({ file, dir: f.dir });
    await f.recovery.openMailbox();
    expect(f.recovery.legacy.inspect(id).decision).toBe(kind === '不明' ? 'review' : 'allow');
    expect(f.mailbox.isIsolated(id)).toBe(false);
  } finally { await f.close(); }
});

it.each(['pending', 'approved', 'prompt'] as const)('无引擎回合的旧状态点不被提前取走：%s', async status => {
  const f = legacyFixture();
  try {
    f.dots.markInflight(id, f.dir, 'generating');
    const dot = f.dots.getInflight(id);
    if (status !== 'prompt') f.state.state.plans[id] = [{ status, promptId: 'p', at: 11 }];
    if (status !== 'pending') f.card();
    await f.recovery.startRecovery();
    expect(f.dots.getInflight(id)).toEqual(dot);
    expect(f.store.legacyDecision(id)?.decision).toBe(status === 'prompt' ? 'plan-hold' : 'review');
    expect(f.mailbox.isIsolated(id)).toBe(false);
  } finally { await f.close(); }
});

it('许可签发后出现内部计划卡，不解扣；隐藏卡片后仍拒绝系统头和重试', async () => {
  const f = legacyFixture('claude');
  try {
    seedLegacyQueue(f.dir, id, [{ id: 'tail', text: '尾', createdAt: 1, mode: 'later', state: 'held', heldReason: 'restart' }]);
    await f.recovery.openMailbox();
    const permit = f.mailbox.recoveryPermit(id, () => f.manager);
    expect(permit).toBeTypeOf('function');
    f.card();
    expect(permit!()).toBe(false);
    f.prompts.removePrompt(id, 'p');
    expect(f.mailbox.recoveryPermit(id, () => f.manager)).toBeUndefined();
    const acquire = vi.spyOn(f.manager as never, 'recoveryRunner');
    f.stops.set(id, { kind: 'fatal', reason: '暂停', state: 'stopped', attempts: 0, at: 12, cwd: f.dir });
    expect((await f.retry.now(id)).ok).toBe(false);
    expect((await f.retry.execute(id, f.stops.get(id)!)).ok).toBe(false);
    expect(acquire).not.toHaveBeenCalled();
    expect(f.mailbox.entries(id)[0]?.heldReasons).toEqual(['restart']);
  } finally { await f.close(); }
});

it('旧规划仍核对回执，confirm 补建中断号后不续跑、不放行队尾', async () => {
  const f = legacyFixture('claude');
  try {
    await f.recovery.openMailbox();
    f.card();
    expect(f.recovery.legacy.inspect(id).decision).toBe('plan-hold');
    let blocked = true;
    vi.spyOn(f.mailbox, 'hasBlockedDelivery').mockImplementation(() => blocked);
    vi.spyOn(f.store.receipts, 'blocked').mockImplementation(() => blocked ?
      [{ attempt: 'a', item: { messageId: 'head' } } as never] : []);
    vi.spyOn(f.store.receipts, 'matchesBinding').mockReturnValue(true);
    vi.spyOn(f.store.receipts, 'turnOf').mockReturnValue({ turnId: 'adopted', steer: false } as never);
    vi.spyOn(f.store.receipts, 'resolve').mockImplementation(() => { blocked = false; return []; });
    vi.spyOn(f.dual.local, 'evidence').mockResolvedValue('present');
    const settleUnknown = vi.fn(async () => {
      f.prompts.removePrompt(id, 'p');
      return !!f.mailbox.settleAttempt(id, 'a', 'confirm', () => f.store.start(id,
        { turnId: 'adopted', startedAt: 10, startedBy: 'message', messageIds: ['head'] }, undefined, true));
    });
    const runner = { status: 'idle', promptItems: () => [], settleUnknown, resumeInterrupted: vi.fn() };
    vi.spyOn(f.recovery['p'], 'acquire').mockImplementation(() => {
      f.manager['runners'].set(id, runner as never);
      return runner as never;
    });
    const release = vi.spyOn(f.mailbox, 'allowSession');
    await f.recovery.resumeSession(id, 'generating', 'restart');
    expect(settleUnknown).toHaveBeenCalledWith('head', 'confirm');
    expect(blocked).toBe(false);
    expect(f.recovery.legacy.inspect(id).decision).toBe('plan-hold');
    expect(runner.resumeInterrupted).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it('原生文件增长后同一回合不复用阴性缓存', async () => {
  const f = legacyFixture('claude');
  try {
    f.start();
    const file = join(f.dir, 'trace.jsonl');
    const line = JSON.stringify(f.frame('Read')) + '\n';
    writeFileSync(file, line);
    vi.spyOn(f.manager['sessions'], 'locateSync').mockReturnValue({ file, dir: f.dir });
    expect(await f.recovery.legacy.native(id)).toBe(true);
    expect(f.recovery.legacy.native(id)).toBeUndefined();
    writeFileSync(file, line + JSON.stringify(f.frame('EnterPlanMode')) + '\n');
    expect(await f.recovery.legacy.native(id)).toBe(false);
    expect(f.store.legacyDecision(id)?.decision).toBe('review');
  } finally { await f.close(); }
});

it('纯 dot 原生历史不断变动时有限次退出，保留状态点且禁止续跑', async () => {
  const f = legacyFixture('claude');
  try {
    f.store.remove(id);
    f.dots.markInflight(id, f.dir, 'generating');
    const dot = f.dots.getInflight(id);
    const file = join(f.dir, 'moving.jsonl');
    const line = JSON.stringify(f.frame('Read')) + '\n';
    writeFileSync(file, line);
    const locate = vi.spyOn(f.manager['sessions'], 'locateSync').mockImplementation(() => {
      appendFileSync(file, line);
      return { file, dir: f.dir };
    });
    const send = vi.spyOn(f.recovery['p'], 'send');
    await f.recovery.startRecovery();
    expect(locate.mock.calls.length).toBeGreaterThanOrEqual(7);
    expect(f.dots.getInflight(id)).toEqual(dot);
    expect(f.recovery.legacy.inspect(id).decision).toBe('review');
    expect(f.store.legacyDecision(id)).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    locate.mockReturnValue({ file, dir: f.dir });
    expect(await f.recovery.legacy.native(id)).toBe(true);
    expect(f.recovery.legacy.inspect(id).decision).toBe('allow');
  } finally { await f.close(); }
});

it('开闸期间新建的运行点不能被取成旧中断；普通历史增长不拦下一轮', async () => {
  const f = legacyFixture('claude');
  try {
    const row = f.store.get(id)!;
    f.store.remove(id);
    const file = join(f.dir, 'live.jsonl');
    const locate = vi.spyOn(f.manager['sessions'], 'locateSync').mockReturnValue({ file, dir: f.dir });
    f.dots.markInflight(id, f.dir, 'generating', undefined, true);
    const legacy = f.recovery.legacy;
    expect(f.dots.takeInflight((_, key) => legacy.take(key))).toHaveLength(0);
    f.store.save(row);
    writeFileSync(file, JSON.stringify(f.frame('Read')) + '\n');
    f.dots.markInflight(id, f.dir, 'tool-running', 'live', true);
    expect(f.recovery.legacyTicket(id)()).toBe(true);
    f.dots.clearInflight(id);
    appendFileSync(file, JSON.stringify(f.frame('Read')) + '\n');
    expect(f.recovery.legacyTicket(id)()).toBe(true);
    expect(locate).not.toHaveBeenCalled();
    // 移除会话行，确保原生扫描只能从重启加载的旧点取得 cwd。
    f.store.remove(id);
    const old = { cwd: f.dir, at: 123456789, phase: 'tool-running', toolUseId: 'old' };
    const bytes = JSON.stringify({ [id]: old }, null, 2) + '\n';
    writeFileSync(f.dots.inflightPath, bytes);
    f.dots['loadAndMigrateInflight']();
    const nextCwd = join(f.dir, 'new');
    f.dots.markInflight(id, nextCwd, 'generating', undefined, true);
    expect(f.dots.isLiveInflight(id)).toBe(false);
    expect(f.dots.getInflight(id)).toEqual(old);
    expect(readFileSync(f.dots.inflightPath, 'utf8')).toBe(bytes);
    expect(f.recovery.legacyTicket(id)()).toBe(false);
    expect(await legacy.native(id)).toBe(true);
    expect(locate.mock.calls[0]?.[1]).toBe(old.cwd);
    expect(f.recovery.legacyTicket(id)()).toBe(true);
    expect(f.store.legacyDecision(id)).toBeUndefined();
    expect(f.dots.takeInflight((_, key) => legacy.take(key))).toEqual([{ id, ...old }]);
    expect(f.dots.getInflight(id)).toBeNull();
    f.dots.markInflight(id, nextCwd, 'generating', undefined, true);
    expect(f.dots.isLiveInflight(id)).toBe(true);
    expect(f.dots.getInflight(id)).toMatchObject({ cwd: nextCwd, phase: 'generating' });
    f.dots.clearInflight(id);
    expect(f.dots.getInflight(id)).toBeNull();
    expect(JSON.parse(readFileSync(f.dots.inflightPath, 'utf8'))[id]).toBeUndefined();
  } finally { await f.close(); }
});

it('已取出的纯 dot 不被新运行点遮蔽，也不能跨过两次检查间已经结束的普通回合', async () => {
  const f = legacyFixture('claude');
  try {
    const row = f.store.get(id)!;
    f.store.remove(id);
    const file = join(f.dir, 'taken.jsonl');
    writeFileSync(file, JSON.stringify(f.frame('Read')) + '\n');
    vi.spyOn(f.manager['sessions'], 'locateSync').mockReturnValue({ file, dir: f.dir });
    const legacy = f.recovery.legacy;
    f.dots.markInflight(id, f.dir, 'generating');
    expect(await legacy.native(id)).toBe(true);
    expect(f.dots.takeInflight((_, key) => legacy.take(key))).toHaveLength(1);
    const permit = f.recovery.legacyTicket(id);
    f.store.save(row);
    f.dots.markInflight(id, f.dir, 'tool-running', 'live', true);
    expect(permit()).toBe(true);
    appendFileSync(file, JSON.stringify(f.frame('Read')) + '\n');
    expect(permit()).toBe(false);
    expect(await legacy.native(id)).toBe(true);
    f.start('next');
    f.store.finishInflight(id, 'next');
    f.dots.clearInflight(id);
    appendFileSync(file, JSON.stringify(f.frame('Read')) + '\n');
    expect(permit()).toBe(false);
    expect(f.recovery.legacyTicket(id)()).toBe(true);
    expect(f.store.legacyDecision(id)).toBeUndefined();
  } finally { await f.close(); }
});

it.each(['normal', 'earlyABA', 'twoTickets'])('纯 dot 建行前许可只认首次绑定：%s', async scenario => {
  const f = legacyFixture('claude');
  try {
    const row = f.store.get(id)!;
    f.store.remove(id);
    f.dots.markInflight(id, f.dir, 'generating');
    const file = join(f.dir, 'first-binding.jsonl');
    writeFileSync(file, JSON.stringify(f.frame('Read')) + '\n');
    vi.spyOn(f.manager['sessions'], 'locateSync').mockReturnValue({ file, dir: f.dir });
    const legacy = f.recovery.legacy;
    expect(await legacy.native(id)).toBe(true);
    expect(f.dots.takeInflight((_, key) => legacy.take(key))).toHaveLength(1);
    const first = f.recovery.legacyTicket(id);
    const second = f.recovery.legacyTicket(id);
    f.store.save(row);
    const epoch = f.store.bindingEpoch(id);
    if (scenario !== 'earlyABA') expect(first()).toBe(true);
    if (scenario === 'normal') {
      expect(second()).toBe(true);
      return;
    }
    f.store.save({ ...row, account: { ...row.account, accountId: 'other' } });
    f.store.save(row);
    expect(f.store.bindingEpoch(id)).not.toBe(epoch);
    expect(first()).toBe(false);
    expect(legacy.inspect(id).decision).toBe('review');
    expect(await legacy.native(id)).toBe(true);
    expect(second()).toBe(false);
    expect(first()).toBe(false);
    expect(f.recovery.legacyTicket(id)()).toBe(true);
    expect(f.store.legacyDecision(id)).toBeUndefined();
  } finally { await f.close(); }
});

it.each(['追加规划', '换绑再换回', '新回合', '建行前追加'])('纯 dot 阴性证明只跨首次建行，不跨%s', async change => {
  const f = legacyFixture('claude');
  try {
    const row = f.store.get(id)!;
    f.store.remove(id);
    expect(f.store.get(id)).toBeUndefined();
    f.dots.markInflight(id, f.dir, 'generating');
    const file = join(f.dir, 'opening.jsonl');
    writeFileSync(file, JSON.stringify(f.frame('Read')) + '\n');
    vi.spyOn(f.manager['sessions'], 'locateSync').mockReturnValue({ file, dir: f.dir });
    const legacy = f.recovery.legacy;
    expect(await legacy.native(id)).toBe(true);
    expect(f.dots.takeInflight((_, key) => legacy.take(key))).toHaveLength(1);
    expect(f.dots.getInflight(id)).toBeNull();
    const permit = f.recovery.legacyTicket(id);
    expect(permit()).toBe(true);
    const append = () => appendFileSync(file, JSON.stringify(f.frame('ExitPlanMode')) + '\n');
    if (change === '建行前追加') append();
    f.store.save(row);
    const epoch = f.store.bindingEpoch(id);
    expect(epoch).not.toBe('legacy');
    if (change !== '建行前追加') {
      expect(permit()).toBe(true);
      expect(legacy.inspect(id).decision).toBe('allow');
      expect(legacy.native(id)).toBeUndefined();
      expect(f.store.legacyDecision(id)).toBeUndefined();
      if (change === '追加规划') append();
      if (change === '换绑再换回') {
        f.store.save({ ...row, account: { ...row.account, accountId: 'other' } });
        f.store.save(row);
        expect(f.store.bindingEpoch(id)).not.toBe(epoch);
      }
      if (change === '新回合') f.start('next');
    }
    expect(permit()).toBe(false);
    expect(legacy.inspect(id).decision).toBe('review');
    if (change === '追加规划' || change === '建行前追加') {
      expect(await legacy.native(id)).toBe(false);
      expect(f.store.legacyDecision(id)?.decision).toBe('review');
    } else {
      expect(await legacy.native(id)).toBe(true);
      expect(permit()).toBe(false);
    }
  } finally { await f.close(); }
});

it.each(['ENOENT', 'null'])('首次 inspect 见到文件、扫描前消失不能免检：%s', async result => {
  const f = legacyFixture('claude');
  try {
    f.store.remove(id);
    f.dots.markInflight(id, f.dir, 'waiting-user');
    f.prompts.upsertPrompt(id, { id: 'q', kind: 'question', input: { questions: [] }, createdAt: 10 });
    const file = join(f.dir, 'before-scan.jsonl');
    const locate = vi.spyOn(f.manager['sessions'], 'locateSync').mockImplementation(() =>
      existsSync(file) ? { file, dir: f.dir } : null);
    const { legacy } = f.recovery;
    expect(legacy.inspect(id).decision).toBe('allow');
    writeFileSync(file, JSON.stringify(f.frame('Read')) + '\n');
    expect(legacy.inspect(id).decision).toBe('review');
    expect(f.store.legacyDecision(id)).toBeUndefined();
    unlinkSync(file);
    if (result === 'ENOENT') locate.mockReturnValue({ file, dir: f.dir });
    expect(legacy.inspect(id).decision).toBe('review');
    expect(await legacy.native(id)).toBe(false);
    expect(f.recovery.legacyTicket(id)()).toBe(false);
    writeFileSync(file, JSON.stringify(f.frame('Read')) + '\n');
    expect(await legacy.native(id)).toBe(true);
    expect(legacy.inspect(id).decision).toBe('allow');
  } finally { await f.close(); }
});

it('首次定位与取样之间文件消失，随后定位为空仍不得免检', async () => {
  const f = legacyFixture('claude');
  try {
    f.store.remove(id);
    f.dots.markInflight(id, f.dir, 'waiting-user');
    f.prompts.upsertPrompt(id, { id: 'q', kind: 'question', input: { questions: [] }, createdAt: 10 });
    const file = join(f.dir, 'during-locate.jsonl');
    writeFileSync(file, JSON.stringify(f.frame('Read')) + '\n');
    vi.spyOn(f.manager['sessions'], 'locateSync').mockImplementation(() => {
      if (!existsSync(file)) return null;
      unlinkSync(file);
      return { file, dir: f.dir };
    });
    const { legacy } = f.recovery;
    expect(legacy.inspect(id).decision).toBe('review');
    expect(legacy.inspect(id).decision).toBe('review');
    expect(await legacy.native(id)).toBe(false);
  } finally { await f.close(); }
});

it('纯 dot 取出后仍须兑现原生阴性证明；原文件消失或增长均不放行', async () => {
  const f = legacyFixture('claude');
  try {
    f.store.remove(id);
    f.dots.markInflight(id, f.dir, 'generating');
    const file = join(f.dir, 'taken.jsonl');
    writeFileSync(file, JSON.stringify(f.frame('Read')) + '\n');
    const locate = vi.spyOn(f.manager['sessions'], 'locateSync').mockReturnValue({ file, dir: f.dir });
    expect(await f.recovery.legacy.native(id)).toBe(true);
    expect(f.dots.takeInflight((_, key) => f.recovery.legacy.take(key))).toHaveLength(1);
    const permit = f.recovery.legacyTicket(id);
    expect(permit()).toBe(true);
    locate.mockReturnValue(null);
    expect(permit()).toBe(false);
    locate.mockReturnValue({ file, dir: f.dir });
    appendFileSync(file, JSON.stringify(f.frame('ExitPlanMode')));
    expect(permit()).toBe(false);
    expect(await f.recovery.legacy.native(id)).toBe(false);
    expect(f.store.legacyDecision(id)?.decision).toBe('review');
  } finally { await f.close(); }
});

it('阳性扫描中被普通历史替换：只发布稳定重读结果', async () => {
  const f = legacyFixture('claude');
  try {
    f.start();
    const file = join(f.dir, 'replace.jsonl');
    writeFileSync(file, JSON.stringify(f.frame('EnterPlanMode')));
    let checks = 0;
    vi.spyOn(f.manager['sessions'], 'locateSync').mockImplementation(() => {
      if (++checks === 3) writeFileSync(file, JSON.stringify(f.frame('Read')));
      return { file, dir: f.dir };
    });
    expect(await f.recovery.legacy.native(id)).toBe(true);
    expect(f.store.legacyDecision(id)).toBeUndefined();
    expect(f.recovery.legacy.inspect(id).decision).toBe('allow');
  } finally { await f.close(); }
});

it('同路径、同大小、同 mtime 的覆盖不能复用阴性票据', async () => {
  const f = legacyFixture('claude');
  try {
    f.start();
    const file = join(f.dir, 'collision.jsonl');
    const fixed = new Date('2025-01-01T00:00:00Z');
    const replace = (name: string) => {
      writeFileSync(file, JSON.stringify(f.frame(name)));
      utimesSync(file, fixed, fixed);
      const { size, mtimeMs } = statSync(file);
      return { size, mtimeMs };
    };
    const old = replace('XnterPlanMode');
    vi.spyOn(f.manager['sessions'], 'locateSync').mockReturnValue({ file, dir: f.dir });
    expect(await f.recovery.legacy.native(id)).toBe(true);
    const permit = f.recovery.legacyTicket(id);
    expect(permit()).toBe(true);
    expect(replace('EnterPlanMode')).toEqual(old);
    expect(permit()).toBe(false);
    expect(await f.recovery.legacy.native(id)).toBe(false);
    expect(f.store.legacyDecision(id)?.decision).toBe('review');
  } finally { await f.close(); }
});

it.each(['追加', '新建'])('真实恢复等待送达证据期间%s原生规划，兑现前拒绝获取驱动', async change => {
  const f = legacyFixture('claude');
  try {
    f.start();
    const file = join(f.dir, 'late.jsonl');
    if (change === '追加') writeFileSync(file, JSON.stringify(f.frame('Read')) + '\n');
    vi.spyOn(f.manager['sessions'], 'locateSync').mockImplementation(() => existsSync(file) ? { file, dir: f.dir } : null);
    vi.spyOn(f.store, 'turnInput').mockReturnValue([{ id: 'first', text: '原文' }]);
    let finish!: (result: 'present') => void;
    const evidence = vi.spyOn(f.dual.local, 'evidence').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const acquire = vi.spyOn(f.recovery['p'], 'acquire').mockImplementation(() => { throw new Error('禁止启动'); });
    await f.recovery.openMailbox();
    const task = f.recovery.resumeSession(id, 'generating', 'restart', { cwd: f.dir });
    expect(evidence).toHaveBeenCalledOnce();
    appendFileSync(file, JSON.stringify(f.frame('ExitPlanMode')) + '\n');
    finish('present');
    await task;
    expect(acquire).not.toHaveBeenCalled();
    expect(f.recovery.legacy.inspect(id).decision).toBe('review');
  } finally { await f.close(); }
});

it.each(['内层回滚', '升级后根回滚'])('真实 SQLite：%s 仍保留最高优先级暂停', async change => {
  const f = legacyFixture();
  try {
    f.start();
    const hold = () => {
      f.card();
      expect(f.recovery.legacy.inspect(id).decision).toBe('plan-hold');
      f.prompts.removePrompt(id, 'p');
      throw new Error('撤销');
    };
    if (change === '内层回滚') {
      f.store.transaction(() => {
        expect(() => f.store.transaction(hold)).toThrow('撤销');
        expect(f.store.legacyDecision(id)?.decision).toBe('plan-hold');
      });
    } else {
      expect(() => f.store.transaction(() => {
        f.state.state.plans[id] = [{ promptId: 'pending', status: 'pending', at: 11 }];
        expect(f.recovery.legacy.inspect(id).decision).toBe('review');
        f.state.state.plans[id] = [];
        hold();
      })).toThrow('撤销');
    }
    const other = new Store(f.database);
    try { expect(other.legacyDecision(id)).toMatchObject({ decision: 'plan-hold', evidence: 'request:p' }); }
    finally { other.close(); }
  } finally { await f.close(); }
});

it('真实 SQLite：checkQueue 拒绝预留回滚后保留刚发现的暂停', async () => {
  const f = legacyFixture();
  try {
    const item = { messageId: 'head', at: 10, mode: 'queue' as const, content: [{ type: 'text' as const, text: '原文' }] };
    f.store.enqueue(id, item);
    const permit = f.recovery.legacyTicket(id);
    expect(permit()).toBe(true);
    expect(f.store.receipts.reserve(id, 'attempt', [item], 'prompt', { checkQueue: () => {
      f.card();
      const allowed = permit();
      f.prompts.removePrompt(id, 'p');
      return allowed;
    } })).toBe(false);
    expect(f.store.receipts.hasPending(id)).toBe(false);
    const other = new Store(f.database);
    try { expect(other.legacyDecision(id)?.decision).toBe('plan-hold'); }
    finally { other.close(); }
    expect(f.recovery.legacyTicket(id)()).toBe(false);
  } finally { await f.close(); }
});

it.each(['建行', '通知'])('普通信箱%s重入发现旧规划，保留消息且不调用驱动', async stage => {
  const f = legacyFixture();
  try {
    await f.recovery.openMailbox();
    const row = f.store.get(id)!;
    if (stage === '建行') f.store.remove(id);
    const item = { messageId: 'head', at: 10, mode: 'queue' as const, content: [{ type: 'text' as const, text: '原文' }] };
    f.store.enqueue(id, item);
    const delivery = f.mailbox['delivery'];
    const send = vi.spyOn(delivery, 'deliver');
    vi.spyOn(delivery, 'prepare').mockImplementation(async () => {
      if (stage === '建行') {
        f.dots.markInflight(id, f.dir, 'generating');
        f.card();
        expect(f.recovery.legacy.inspect(id).decision).toBe('plan-hold');
        f.prompts.removePrompt(id, 'p');
        f.dots.markInflight(id, f.dir, 'tool-running', 'changed');
        f.store.save(row);
      }
      return { status: 'ready', reservation: { kind: 'prompt' } };
    });
    if (stage === '通知') vi.spyOn(f.mailbox as never, 'onQueueChange').mockImplementation(() => {
      if (f.store.receipts.hasPending(id)) f.card();
    });
    expect(await f.mailbox['deliverItem'](id, item, false)).toBe('blocked');
    expect(send).not.toHaveBeenCalled();
    expect(f.store.receipts.hasPending(id)).toBe(false);
    expect(f.store.pending(id, true)[0]?.messageId).toBe('head');
    expect(f.store.legacyDecision(id)?.decision).toBe('plan-hold');
    if (stage === '建行') {
      await f.recovery.startRecovery();
      expect(f.dots.getInflight(id)?.toolUseId).toBe('changed');
      f.dots.clearInflight(id);
      expect(f.recovery.legacyTicket(id)()).toBe(false);
    }
  } finally { await f.close(); }
});

it('重试已经进入 retryHead，准备完成时再次核实旧卡', async () => {
  const f = legacyFixture('claude');
  try {
    await f.recovery.openMailbox();
    const readyResults: boolean[] = [];
    const runner = { status: 'idle', alive: true, cwd: f.dir, accountId: f.retry['actions'].defaultAccount,
      promptItems: () => [], queueItems: () => [], retryHead: async (_text: string, _config: unknown, ready: () => boolean) => {
        await Promise.resolve();
        f.card();
        readyResults.push(ready());
        return false;
      } };
    vi.spyOn(f.retry['actions'], 'account').mockReturnValue(undefined);
    vi.spyOn(f.retry['actions'], 'check').mockImplementation(() => {});
    vi.spyOn(f.retry['actions'], 'align').mockImplementation((_id, config) => config);
    vi.spyOn(f.retry['p'], 'acquire').mockImplementation(() => {
      f.manager['runners'].set(id, runner as never);
      return runner as never;
    });
    f.stops.set(id, { kind: 'fatal', reason: '暂停', state: 'stopped', attempts: 0, at: 12, cwd: f.dir });
    expect((await f.retry.now(id)).ok).toBe(false);
    expect(readyResults).toEqual([false]);
    expect(f.store.legacyDecision(id)?.decision).toBe('plan-hold');
  } finally { await f.close(); }
});

it('系统头准备中出现旧计划，即使调用方始终授权也不预留', async () => {
  const f = legacyFixture();
  try {
    await f.recovery.openMailbox();
    const reserve = vi.spyOn(f.store.receipts, 'reserve');
    const prepare = vi.fn(async () => { f.card(); return true; });
    await f.mailbox.deliverSystemHead(id, { messageId: 'retry', at: 2, mode: 'queue', content: [] }, {
      origin: { kind: 'retry', token: 'r' }, ready: () => true, binding: 'test', prepare, deliverReserved: async () => true,
    });
    expect(prepare).toHaveBeenCalledOnce();
    expect(reserve).not.toHaveBeenCalled();
    expect(f.store.legacyDecision(id)?.decision).toBe('plan-hold');
  } finally { await f.close(); }
});

it.each(['JSON', 'SQLite'])('恢复证据损坏不伪装成 review：%s', async kind => {
  const f = legacyFixture();
  try {
    f.start();
    const error = Object.assign(new Error('database busy'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
    if (kind === 'JSON') {
      f.card();
      writeFileSync(f.prompts.filePath(id), '{');
      await f.recovery.openMailbox();
      expect(f.mailbox.isIsolated(id)).toBe(true);
    } else {
      vi.spyOn(f.store, 'turnFrames').mockImplementationOnce(() => { throw error; });
      await expect(f.recovery.openMailbox()).rejects.toBe(error);
      expect(f.mailbox.isIsolated(id)).toBe(false);
    }
    expect(f.store.legacyDecision(id)).toBeUndefined();
  } finally { await f.close(); }
});

it('旧规划在途：首次有卡，二次启动即使不再返回旧卡也不放行原回合或队尾', async () => {
  const first = fixture(true, true);
  const { dir } = first;
  const card = { kind: 'plan', requestId: 'old-plan', plan: '旧方案', at: 1, stale: true } as const;
  const row = { sessionId: id, kind: 'chat', model: 'sonnet', createdAt: 1, cwd: dir,
    account: { machine: 'local', type: 'claude', accountId: 'default' } } as const;
  for (const boot of [1, 2]) {
    const { manager, dual, state, sessionStore } = boot === 1 ? first : fixture(false, true, undefined, dir);
    const { store, mailbox } = dual.local;
    const acquire = vi.spyOn(manager as never, 'recoveryRunner').mockImplementation(() => { throw new Error('不得续跑'); });
    const prepare = vi.spyOn(mailbox['delivery'], 'prepare').mockResolvedValue({ status: 'busy' });
    try {
      if (boot === 1) {
        store.save({ ...row, requests: [card] } as never);
        store.start(id, { turnId: 'old', startedBy: 'message', startedAt: 1, messageIds: ['first'] });
        seedLegacyQueue(dir, id, [{ id: 'tail', text: '尾消息', createdAt: 2, mode: 'later', state: 'held', heldReason: 'restart' }]);
      } else {
        expect(store.inflightTurnId(id)).toBe('old');
        expect(store.get(id)?.requests).toEqual([card]);
        expect(sessionStore.configOf(id)?.model).toBe(config.model);
        // 只模拟旧交互已退出的读取视图，不移除持久原件。
        const get = store.get.bind(store);
        vi.spyOn(store, 'get').mockImplementation(s => {
          const saved = get(s);
          return s === id && saved ? { ...saved, requests: [] } : saved;
        });
      }
      const recovery = manager.coordinator.recovery;
      await recovery.openMailbox();
      await recovery.startRecovery();
      await recovery.resumeSession(id, 'generating', 'restart', { cwd: dir });
      await recovery.resumeSession(id, 'generating', 'account', { cwd: dir });
      recovery.releaseRecovery(id);
      await mailbox.whenIdle(id);
      expect(acquire).not.toHaveBeenCalled();
      expect(prepare).not.toHaveBeenCalled();
      expect(store.inflightTurnId(id)).toBe('old');
      expect(mailbox.queue(id)).toMatchObject([{ id: 'tail', held: 'restart' }]);
    } finally { await manager.shutdown(); await dual.dispose(); await state.idle(); }
  }
});

it.each(['auto', 'plan'] as const)('仅有旧偏好 %s 和普通重启队列，没有在途规划，不得暂停', async permissionMode => {
  const { manager, dir, dual, sessionStore, stops } = fixture(true, true);
  const { mailbox, store } = dual.local;
  const prepare = vi.spyOn(mailbox['delivery'], 'prepare').mockResolvedValue({ status: 'busy' });
  try {
    sessionStore.setConfig(id, { ...config, permissionMode });
    store.save({ sessionId: id, kind: 'chat', model: 'sonnet', createdAt: 1, cwd: dir,
      account: { machine: 'local', type: 'claude', accountId: 'default' } } as never);
    seedLegacyQueue(dir, id, [{ id: 'tail', text: '计划', createdAt: 1, mode: 'later', state: 'held', heldReason: 'restart' }]);
    await manager.coordinator.recovery.openMailbox();
    await manager.coordinator.recovery.startRecovery();
    await mailbox.whenIdle(id);
    expect(prepare).toHaveBeenCalledOnce();
    expect(mailbox.entries(id)[0]?.heldReasons).toEqual([]);
    expect(stops.get(id)).toBeNull();
  } finally { await manager.shutdown(); await dual.dispose(); }
});

it.each(['停止', '同值写停', '换轮', '待答', '旧规划', '换实例', '新发', '关闭', '正常'])('等待原文证据时重新核对：%s', async change => {
  const { manager, dir, dual, stops } = fixture(true, true);
  const { store } = dual.local;
  const recovery = manager.coordinator.recovery;
  const stop = { kind: 'fatal', state: 'stopped', reason: '暂停', attempts: 0, at: 1 } as const;
  const turn = { turnId: 'old', startedBy: 'engine', startedAt: 1, messageIds: [] } as const;
  const acquire = vi.spyOn(manager as never, 'recoveryRunner').mockImplementation(() => { throw new Error('未能启动'); });
  let finish!: (found: 'present') => void;
  const evidence = vi.spyOn(dual.local, 'evidence').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  try {
    store.save({ sessionId: id, kind: 'chat', model: 'sonnet', createdAt: 1, cwd: dir,
      account: { machine: 'local', type: 'claude', accountId: 'default' } } as never);
    store.start(id, { ...turn, messageIds: [] });
    vi.spyOn(store, 'turnInput').mockReturnValue([{ id: 'first', text: '原文' }]);
    if (change === '同值写停') stops.set(id, stop);
    await recovery.openMailbox();
    const task = recovery.resumeSession(id, 'generating', 'restart', { cwd: dir });
    expect(evidence).toHaveBeenCalledOnce();
    if (change === '停止') expect(manager.interruptSession(id)).toBe(true);
    if (change === '同值写停') stops.set(id, stop);
    if (change === '换轮') store.start(id, { ...turn, turnId: 'new', messageIds: [] });
    if (change === '待答') vi.spyOn(manager, 'hasPendingPrompt').mockReturnValue(true);
    if (change === '旧规划') {
      store.save({ ...store.get(id)!, requests: [{ kind: 'plan', requestId: 'late', plan: '旧方案', at: 2, stale: true }] });
    }
    if (change === '换实例') manager['runners'].set(id, { status: 'idle', promptItems: () => [] } as never);
    if (change === '关闭') await manager.shutdown();
    if (change === '新发') {
      const client = { send: vi.fn() };
      await manager.handle(client as never, { t: 'send', sessionId: id, id: '11111111-1111-4111-8111-111111111111', isNew: false, cwd: dir, text: '新发' });
      expect(dual.local.mailbox.queue(id).map(item => item.text)).toContain('新发');
    }
    finish('present');
    await task;
    expect(acquire).toHaveBeenCalledTimes(change === '正常' ? 1 : 0);
    if (change === '正常') expect(stops.get(id)?.kind).toBe('interrupted');
    else expect(stops.get(id)).toEqual(change === '同值写停' ? stop : null);
  } finally { manager['runners'].delete(id); await manager.shutdown(); await dual.dispose(); }
});

it.each(['成功', '关闭'])('恢复失败按 1、2、4…60 秒重试，重试不重复开闸：%s', async outcome => {
  vi.useFakeTimers();
  const { manager, dual } = fixture(true, true);
  const recovery = manager.coordinator.recovery;
  const open = vi.spyOn(dual.local.mailbox, 'startup');
  const run = vi.spyOn(manager as never, 'recoverOperations').mockImplementation(() => { throw new Error('试验'); });
  const follow = vi.fn();
  try {
    const task = recovery.untilDone(() => recovery.startRecovery(), () => true).then(ok => { if (ok) follow(); });
    await vi.advanceTimersByTimeAsync(0);
    let count = 1;
    for (const ms of [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(run).toHaveBeenCalledTimes(count++);
      expect(follow).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(run).toHaveBeenCalledTimes(count);
    run.mockRestore();
    if (outcome === '关闭') await manager.shutdown();
    else await vi.advanceTimersByTimeAsync(60_000);
    await task;
    expect(open).toHaveBeenCalledOnce();
    expect(follow).toHaveBeenCalledTimes(outcome === '成功' ? 1 : 0);
    expect(recovery['sleepers'].size).toBe(0);
  } finally { await manager.shutdown(); await dual.dispose(); }
});

it('代理就绪前只开闸：新会话照常投递，旧会话等恢复安排', async () => {
  vi.useFakeTimers();
  const { manager, dir, dual, sessionStore } = fixture(true, true);
  const { mailbox, store } = dual.local;
  const prepare = vi.spyOn(mailbox['delivery'], 'prepare').mockResolvedValue({ status: 'busy' });
  const fresh = '3' + id.slice(1);
  try {
    store.save({ sessionId: id, kind: 'chat', model: config.model, cwd: dir, createdAt: 1, lastActiveAt: 1, revision: 0,
      account: { machine: 'local', type: 'claude', accountId: 'default' } });
    seedLegacyQueue(dir, id, [{ id: 'old', text: 'old', createdAt: 1, mode: 'later', state: 'held', heldReason: 'restart' }]);
    sessionStore.setConfig(fresh, { ...config });
    await Promise.all([manager.coordinator.recovery.openMailbox(), manager.coordinator.recovery.openMailbox()]);
    expect(mailbox.gateClosed).toBe(false);
    const structure = vi.spyOn(manager.changes, 'structure');
    await manager['sendInternal'](fresh, dir, 'new', config, { msgId: 'new', mode: 'next', isNew: true });
    expect(structure).toHaveBeenCalledWith(dir);
    await vi.advanceTimersByTimeAsync(6000);
    expect(new Set(prepare.mock.calls.map(([sid]) => sid))).toEqual(new Set([fresh]));
    expect(mailbox.queue(id)).toMatchObject([{ id: 'old', held: 'restart' }]);
    prepare.mockClear();
    await manager.coordinator.recovery.startRecovery();
    await vi.advanceTimersByTimeAsync(6000);
    expect(prepare.mock.calls.filter(([sid]) => sid === id).map(([, q]) => q.messageId)).toEqual(['old']);
  } finally { await manager.shutdown(); await dual.dispose(); }
});

it('轮内原生压缩不独占换号：按整轮等排空，仍阻止重复压缩和交接抢跑', async () => {
  const { manager, dual } = fixture(true, true);
  manager['runners'].set(id, { alive: true, status: 'running' } as never);
  try {
    manager['compression'].apply(id, { phase: 'compact', origin: 'native', startedAt: 1 });
    expect(manager.coordinator.admit(id, 'switch-account')).toEqual({ action: 'wait' });
    expect(manager.coordinator.admit(id, 'switch-account', { run: true })).toEqual({ action: 'reject', error: '会话正在执行中，无法直接执行' });
    expect(manager.coordinator.admit(id, 'compact')).toEqual({ action: 'reject', error: '已有压缩进行中' });
    expect(manager.coordinator.admit(id, 'handoff')).toEqual({ action: 'wait' });
    expect(manager.coordinator.state(id)).toBe('running');
  } finally {
    manager['runners'].delete(id);
    await manager.shutdown();
    await dual.dispose();
  }
});

it.each(['turn', 'compact', 'native-compact', 'handoff', 'switch-account', 'drain', 'replace', '回退', '分支', 'unknown', 'quota-compact', 'purge'])(
  '协调器配置在 %s 占用时当场更新存储和进程，只有借号压缩和永久删除拒绝', async held => {
    const { manager, sessionStore, stops, dual } = fixture(true, true);
    const configureLive = vi.fn();
    const next = { ...config, model: 'opus', effort: 'high' } as const;
    manager['runners'].set(id, { alive: true, status: held === 'turn' ? 'running' : 'idle', configureLive } as never);
    try {
      switch (held) {
        case 'compact': manager['compactFlows'].add(id); break;
        case 'native-compact': manager['compression'].apply(id, { phase: 'compact', origin: 'native', startedAt: 1 }); break;
        case 'handoff': manager['activeHandoffs'].set(id, {} as never); break;
        case 'switch-account': manager['activeAccountSwitches'].set(id, { stage: 'validating' } as never); break;
        case 'drain': manager.coordinator.retainSwitch(id); break;
        case 'replace': manager['replacingRunner'].set(id, new Promise<void>(() => {})); break;
        case '回退': case '分支': manager['exclusiveOps'].set(id, held); break;
        case 'unknown': {
          const item = { messageId: 'held', content: [{ type: 'text' as const, text: 'one' }], mode: 'queue' as const, at: 1 };
          dual.local.store.enqueue(id, item);
          expect(dual.local.store.receipts.reserve(id, 'attempt', [item])).toBeTruthy();
          stops.set(id, { kind: 'fatal', reason: '未确认', attempts: 0, state: 'stopped', at: 1, undelivered: item.messageId });
          break;
        }
        case 'quota-compact': manager['quotaCompacts'].set(id, {} as never); break;
        case 'purge': manager['purging'].add(id); break;
      }
      expect(manager.coordinator.occupants(id)).toEqual([held === '回退' || held === '分支' ? { exclusive: held } : held]);
      const patch = { model: next.model, effort: next.effort };
      const result = await manager.coordinator.run({ type: 'configure', sessionId: id, config: patch }, { by: 'user' });
      if (held === 'quota-compact' || held === 'purge') {
        expect(result).toMatchObject({ status: 'failed', error:
          held === 'purge' ? '会话正在永久删除' : '会话正在压缩并切回原账号' });
        expect(sessionStore.configOf(id)).toEqual(config);
        expect(configureLive).not.toHaveBeenCalled();
      } else {
        expect(result.status).toBe('done');
        expect(sessionStore.configOf(id)).toEqual(next);
        expect(configureLive).toHaveBeenCalledOnce();
        expect(configureLive).toHaveBeenCalledWith(patch, expect.any(Function));
      }
    } finally {
      manager['runners'].delete(id);
      manager['activeHandoffs'].delete(id);
      manager['activeAccountSwitches'].delete(id);
      manager['replacingRunner'].delete(id);
      manager['quotaCompacts'].delete(id);
      manager['compactFlows'].delete(id);
      manager['exclusiveOps'].delete(id);
      manager['purging'].delete(id);
      await manager.shutdown();
      await dual.dispose();
    }
  });

it('批量目录投影不逐行核对未决回执，借号和交接即使空队列也按流程显示', async () => {
  const { manager, dual } = fixture(true, true);
  const c = manager.coordinator;
  try {
    const blocked = vi.spyOn(dual.local.mailbox, 'hasBlockedDelivery');
    const phase = c.directoryState();
    manager['quotaCompacts'].set(id, {} as never);
    expect(phase(id)).toBe('compacting');
    manager['quotaCompacts'].delete(id);
    c.pendingFlows.set(id, new Set(['handoff']));
    expect(phase(id)).toBe('handing-off');
    expect(blocked).not.toHaveBeenCalled();
    blocked.mockRestore();
  } finally {
    manager['quotaCompacts'].delete(id);
    c.pendingFlows.delete(id);
    await manager.shutdown();
    await dual.dispose();
  }
});

it('活进程尚可补报开轮，有未送达停止记录才按人工未决禁止压缩', async () => {
  const { manager, dual, stops } = fixture(true, true);
  const { store } = dual.local;
  const item = { messageId: 'held', content: [{ type: 'text' as const, text: 'one' }], mode: 'queue' as const, at: 1 };
  store.enqueue(id, item);
  expect(store.receipts.reserve(id, 'attempt', [item])).toBeTruthy();
  manager['runners'].set(id, { status: 'idle', alive: true } as never);
  try {
    expect(dual.local.mailbox.entries(id)).toMatchObject([{ state: 'unknown' }]);
    expect(manager.coordinator.admit(id, 'compact')).toEqual({ action: 'allow' });
    stops.set(id, { kind: 'fatal', reason: '未确认', attempts: 0, state: 'stopped', at: 1, undelivered: item.messageId });
    expect(manager.coordinator.admit(id, 'compact')).toEqual({ action: 'reject', error: '有投递或绑定尚未确认' });
  } finally {
    manager['runners'].delete(id);
    await manager.shutdown();
    await dual.dispose();
  }
});

it('永久删除锁拒绝重复删除；空信箱有待接管交接也不能按幽灵清理', async () => {
  const { manager, dual, sessionStore } = fixture(true, true);
  try {
    manager['purging'].add(id);
    await expect(manager.preparePurge([id]).then(lock => lock.release())).rejects.toMatchObject({ status: 409, message: '会话正在永久删除' });
    manager['purging'].delete(id);
    manager.coordinator.pendingFlows.set(id, new Set(['handoff']));
    expect(() => manager.forgetSession(id, { ghost: true })).toThrow('会话仍有原生记录');
    expect(sessionStore.configOf(id)).toEqual(config);
  } finally {
    manager['purging'].delete(id);
    manager.coordinator.pendingFlows.delete(id);
    await manager.shutdown();
    await dual.dispose();
  }
});

it('换进程时分支立即拒绝，手动压缩等退出并在关闭后放弃', async () => {
  const { manager, dual, sessionStore, dir } = fixture(true, true);
  let release!: () => void;
  sessionStore.bind(id, { engine: 'pi', accountId: 'a' });
  sessionStore.setConfig(id, { ...config, engine: 'pi' });
  manager['cwdOf'].set(id, dir);
  manager['replacingRunner'].set(id, new Promise<void>(resolve => { release = resolve; }));
  try {
    await expect(manager.fork(id, dir)).rejects.toMatchObject({ status: 409, message: '会话正在更换进程' });
    const task = manager.coordinator.run({ type: 'compact', sessionId: id }, { by: 'user' });
    const outcome = vi.fn();
    void task.then(outcome);
    await new Promise(resolve => setImmediate(resolve));
    expect(outcome).not.toHaveBeenCalled();
    manager['shuttingDown'] = true;
    manager['replacingRunner'].delete(id);
    release();
    expect(await task).toMatchObject({ status: 'failed', error: '服务正在关闭' });
    expect(dual.hasOwner(id)).toBe(false);
  } finally {
    manager['shuttingDown'] = false;
    manager['replacingRunner'].delete(id);
    release();
    await manager.shutdown();
    await dual.dispose();
  }
});

it('同账号改模型不排空，通知目录时仍暂扣，提交后不等收尾就解扣且不发换号事件', async () => {
  const { manager, dual, sessionStore, dir } = fixture(false, true);
  const { mailbox } = dual.local;
  try {
    sessionStore.bind(id, { engine: 'codex', accountId: 'dev' });
    sessionStore.setConfig(id, { engine: 'codex', model: 'gpt-5.2', effort: 'medium' });
    manager['cwdOf'].set(id, dir);
    const drain = vi.spyOn(manager.coordinator, 'drainSession');
    const event = vi.spyOn(manager, 'emitAccountSwitch');
    const notices: unknown[] = [];
    vi.spyOn(manager.changes, 'session').mockImplementation((sid, cwd) => {
      notices.push([sid, cwd, sessionStore.configOf(sid)?.model, [...mailbox.holdReasons(sid)]]);
    });
    // 已知目录时同步提交，Promise 收尾还没机会兜底解扣。
    const result = manager.switchSessionAccount(id, 'dev', { model: 'gpt-5.3-codex' });
    const committed = [...mailbox.holdReasons(id)];
    await expect(result).resolves.toEqual({ ok: true });
    expect(notices).toEqual([[id, dir, 'gpt-5.3-codex', ['switch']]]);
    expect(committed).toEqual([]);
    expect(mailbox.holdReasons(id)).toEqual([]);
    expect(drain).not.toHaveBeenCalled();
    expect(event).not.toHaveBeenCalled();
  } finally { await manager.shutdown(); await dual.dispose(); }
});

it('同账号查不到会话时解除验证暂扣，只发布一次失败终态', async () => {
  const { manager, dual, sessionStore } = fixture(false, true);
  const { mailbox } = dual.local;
  try {
    sessionStore.bind(id, { engine: 'codex', accountId: 'dev' });
    sessionStore.setConfig(id, { engine: 'codex', model: 'gpt-5.2', effort: 'medium' });
    vi.spyOn(manager['sessions'], 'findCwd').mockResolvedValue(null);
    const event = vi.spyOn(manager, 'emitAccountSwitch');
    const result = manager.switchSessionAccount(id, 'dev', { model: 'gpt-5.3-codex' });
    expect(mailbox.holdReasons(id)).toEqual(['switch']);
    await expect(result).resolves.toEqual({ ok: false, code: 404, error: '会话不存在' });
    expect(mailbox.holdReasons(id)).toEqual([]);
    expect(sessionStore.configOf(id)?.model).toBe('gpt-5.2');
    expect(event.mock.calls).toEqual([[{ sessionId: id, from: 'dev', to: 'dev', state: 'failed', error: '会话不存在' }]]);
  } finally { await manager.shutdown(); await dual.dispose(); }
});

it('分支开始时已受理原件挂重启扣，失败退出也解除', async () => {
  const { manager, dual, sessionStore, dir } = fixture(true, true);
  const { mailbox } = dual.local;
  sessionStore.bind(id, { engine: 'pi', accountId: 'a' });
  try {
    await mailbox.accept({ sessionId: id, messageId: 'held', mode: 'later', text: '原件', config,
      opening: { engine: 'pi', machine: 'local', accountId: 'a', cwd: dir, isNew: true } });
    let held: string[] = [];
    vi.spyOn(manager, 'forkSession' as never).mockImplementationOnce(async () => {
      held = [...mailbox.holdReasons(id)];
      throw Error('模拟分支失败');
    });
    await expect(manager.fork(id, dir)).rejects.toThrow('模拟分支失败');
    expect(held).toEqual(['restart']);
    expect(mailbox.holdReasons(id)).toEqual([]);
    expect(mailbox.messageState(id, 'held')).toBe('pending');
  } finally { await manager.shutdown(); await dual.dispose(); }
});

it.each(['独占', '换进程'])('%s期间先受理暂扣，放行前不进入 prepare', async kind => {
  const { manager, dir, dual } = fixture(false, true);
  const { mailbox } = dual.local;
  try {
    await manager.coordinator.recovery.startRecovery();
    const prepare = vi.spyOn(mailbox['delivery'], 'prepare').mockResolvedValue({ status: 'busy' });
    if (kind === '独占') manager['exclusiveOps'].set(id, '回退');
    else manager['replacingRunner'].set(id, Promise.resolve());
    await manager['sendInternal'](id, dir, '原文', config, { msgId: 'held' });
    expect(mailbox.entries(id)).toMatchObject([{ id: 'held', text: '原文', state: 'held' }]);
    expect(prepare).not.toHaveBeenCalled();
    manager['exclusiveOps'].delete(id);
    manager['replacingRunner'].delete(id);
    manager.coordinator.syncFlowHolds(id);
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
  } finally {
    await manager.shutdown();
    await dual.dispose();
  }
});

it.each(['withdraw', 'shutdown', 'replace'] as const)('revalidates legacy work delayed by old process exit: %s', async action => {
  const { manager, dir, dual } = fixture(false, true);
  const { mailbox } = dual.local;
  const create = vi.fn(() => { throw new Error('stale message must not open an engine'); });
  manager['createEngine'] = create;
  let finish!: () => void;
  const closing = new Promise<void>(done => { finish = done; });
  const message = { id: 'delayed', text: 'original', state: 'pending', mode: 'later', createdAt: 1 } as const;
  try {
    await manager.coordinator.recovery.startRecovery();
    const original = mailbox['delivery'].prepare.bind(mailbox['delivery']);
    const prepare = vi.spyOn(mailbox['delivery'], 'prepare');
    // 覆盖已经进入 prepare 才开始换进程的竞态；先换进程的消息由信箱暂扣。
    prepare.mockImplementationOnce(async (...params) => {
      manager['replacingRunner'].set(id, closing);
      await closing;
      return original(...params);
    });
    await manager['sendInternal'](id, dir, message.text, config, { msgId: message.id, mode: message.mode });
    expect(manager.hasLiveRunner(id)).toBe(true);
    expect(manager.liveSessionIds()).toContain(id);
    expect(() => manager.forgetSession(id)).toThrow('更换进程');
    await expect(manager.switchSessionAccount(id, 'new', {})).resolves.toMatchObject({ ok: false, code: 409 });
    await expect(manager.awaitRunnerExit(id)).rejects.toMatchObject({ status: 409 });
    const send = vi.fn();
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
    expect(mailbox.entries(id)).toMatchObject([{ id: message.id, text: message.text, mode: message.mode, state: message.state }]);
    if (action === 'withdraw') {
      await manager['queueCancel']({ send }, id, message.id);
      expect(send).toHaveBeenCalledWith({ t: 'queue.cancelled', sessionId: id, id: message.id, text: message.text, ok: true });
    } else if (action === 'replace') {
      expect(await mailbox.cancel(id, message.id)).toMatchObject({ ok: true });
      await mailbox.hold(id, 'restart');
      await manager['sendInternal'](id, dir, 'edited', config, { msgId: 'edited', mode: message.mode });
    } else {
      await manager.shutdown();
    }
    manager['replacingRunner'].delete(id);
    finish();
    await new Promise<void>(done => setImmediate(done));
    expect(create).not.toHaveBeenCalled();
    expect(mailbox.queue(id).map(q => q.text)).toEqual(action === 'withdraw' ? [] : [action === 'replace' ? 'edited' : message.text]);
  } finally {
    manager['replacingRunner'].delete(id);
    finish();
    await manager.shutdown();
    await dual.dispose();
  }
});

it('does not resume a runtime queue while handing off or move an outstanding receipt to a second account', async () => {
  const { manager, dual, dir } = fixture(false, true);
  const { store, mailbox } = dual.local;
  const runner = { alive: false, whenClosed: vi.fn(), clearHeldForRestart: vi.fn(),
    queueItems: () => [], promptItems: () => [] };
  try {
    manager['runners'].set(id, runner as never);
    const gate = manager.coordinator.openGate(id);
    manager.coordinator.pauseHandoff(id, true);
    expect(gate.reason).toBe('handoff');
    manager.handoffs['releaseHandoffPause'](id, { pausing: runner } as never);
    expect(gate.reason).toBeUndefined();
    expect(runner.clearHeldForRestart).not.toHaveBeenCalled();
    expect(manager.coordinator.admit(id, 'handoff')).toEqual({ action: 'allow' });
    const item = { messageId: 'held', content: [{ type: 'text' as const, text: 'one' }], mode: 'queue' as const, at: 1 };
    store.enqueue(id, item);
    expect(manager.coordinator.admit(id, 'handoff')).toEqual({ action: 'allow' });
    expect(store.receipts.reserve(id, 'attempt', [item])).toBeTruthy();
    expect(manager.coordinator.admit(id, 'handoff')).toEqual({ action: 'reject', error: '上次投递尚未确认，暂时无法交接' });
    expect(mailbox.queue(id)).toHaveLength(1);
  } finally {
    manager['runners'].delete(id);
    await manager.shutdown();
    await dual.dispose();
  }
});

it('preserves the Claude source model and mode on a local history fork before the first context request', async () => {
  const { manager, dual, dir, options, sessionStore } = fixture(true);
  const branch = '01900000-0000-7000-8000-000000000001';
  const selected = { model: 'haiku', effort: 'low', permissionMode: 'plan' };
  const runner = { sessionId: id, engine: 'claude', accountId: 'dev', alive: true, config: selected, cwd: dir, whenClosed: vi.fn() };
  vi.spyOn(manager['transcriptWrites'], 'fork').mockResolvedValue({ sessionId: branch });
  try {
    manager['runners'].set(id, runner as never);
    await manager.fork(id, dir);
    expect(sessionStore.configOf(branch)).toEqual(selected);
    expect(options).not.toHaveBeenCalled();
  } finally {
    manager['runners'].delete(id);
    await manager.shutdown();
    await dual.dispose();
  }
});

it('refreshes permissions immediately for mode changes from the owning V2 Claude driver only', async () => {
  const { manager, dual, dir, options } = fixture(true);
  const refresh = vi.spyOn(dual, 'refreshToolPermissions');
  const runner = { sessionId: id, engine: 'claude', config, cwd: dir, alive: true, whenClosed: vi.fn() };
  let change!: (mode: 'plan' | 'auto') => void;
  try {
    manager['buildRunner'](id, dir, true, config, false, init => {
      change = init.hooks.onMode!;
      return runner as never;
    });
    manager['runners'].set(id, runner as never);
    change('plan');
    expect(refresh).toHaveBeenCalledWith(runner);
    change('auto');
    expect(refresh).toHaveBeenCalledTimes(2);
    manager['runners'].set(id, { ...runner } as never);
    change('plan');
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(options).not.toHaveBeenCalled();
  } finally {
    manager['runners'].delete(id);
    await manager.shutdown();
    await dual.dispose();
  }
});

it.each(['setup', 'retrying', '未确认', '清空后setup', '清空后retrying', '清空后未确认'])('旧发送失败回调不覆盖后来重写的记录：%s', async mode => {
  const { manager, dual, stops, dots } = fixture(true, true);
  const create = vi.spyOn(dual, 'create').mockReturnValue({ clearHeldForRestart: vi.fn(), queueItems: () => [] } as never);
  try {
    manager['buildDual']({ sessionId: id, config } as never, 'claude', 'a', undefined, vi.fn());
    const { sendStop, onSendFailed } = create.mock.calls[0]![0];
    const cleared = mode.startsWith('清空后');
    const retrying = { kind: 'transient', state: 'retrying', attempts: 1, at: 1, reason: '重试' } as const;
    if (cleared) stops.set(id, retrying);
    const delivery = sendStop!();
    const held = delivery.held;
    if (cleared) { expect(held).toMatchObject(retrying); stops.clear(id); }
    else { expect(held).toBeNull(); stops.set(id, retrying); }
    const current = stops.get(id);
    if (mode.endsWith('未确认')) {
      const item = { messageId: 'old', content: [{ type: 'text' as const, text: 'old' }], mode: 'queue' as const, at: 2 };
      dual.local.store.enqueue(id, item);
      expect(dual.local.store.receipts.reserve(id, 'attempt', [item])).toBeTruthy();
      expect(dual.local.mailbox.hasBlockedDelivery(id)).toBe(true);
    }
    const unread = vi.spyOn(dots, 'markUnread');
    const send = vi.fn();
    manager['subs'].set(id, new Set([{ send }]));
    onSendFailed('old', mode.endsWith('setup') ? fault('ACCOUNT_UNAVAILABLE', '未登录', { detail: { setup: { need: 'login', type: 'claude' } } }) : fault('TRANSPORT_LOST', '断开'), delivery);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ t: 'queue', sessionId: id }));
    if (!cleared) {
      expect(stops.isCurrent(id, current)).toBe(true);
      expect(unread).not.toHaveBeenCalled();
    } else if (mode === '清空后setup') expect(stops.get(id)).toMatchObject({ setup: { need: 'login' } });
    else if (mode === '清空后未确认') expect(stops.get(id)).toMatchObject({ undelivered: 'old' });
    else {
      expect(stops.get(id)).toBeNull();
      expect(send).toHaveBeenCalledWith({ t: 'error', message: '断开' });
    }
  } finally { await manager.shutdown(); await dual.dispose(); }
});

it('ends only the matching handoff on asynchronous send failure, including cancellation', async () => {
  const { manager, dual, dir } = fixture(false, true);
  const { store } = dual.local;
  const runner = { clearHeldForRestart: vi.fn(), queueItems: () => [] };
  const create = vi.spyOn(dual, 'create').mockReturnValue(runner as never);
  const endWrapUp = vi.fn();
  try {
    manager['runners'].set(id, runner as never);
    manager['buildDual']({ sessionId: id } as never, 'claude', 'a', undefined, vi.fn());
    const { onSendFailed } = create.mock.calls[0]![0];
    for (const code of ['CANCELLED', 'TRANSPORT_LOST']) {
      manager['activeHandoffs'].set(id, {
        info: { state: 'preparing' }, cwd: dir, writer: runner, writerMessageId: 'current',
        jobs: { endWrapUp },
      } as never);
      onSendFailed('old', { code });
      expect(manager['activeHandoffs'].has(id)).toBe(true);
      onSendFailed('current', { code });
      expect(manager['activeHandoffs'].has(id)).toBe(false);
    }
    expect(endWrapUp).toHaveBeenCalledTimes(2);
    const emit = vi.spyOn(manager as never, 'emit');
    onSendFailed('current', fault('EGRESS_BLOCKED', '请先为账号绑定网络出口'));
    expect(emit).toHaveBeenCalledWith(id, { t: 'error', message: '请先为账号绑定网络出口' });
  } finally {
    manager['runners'].delete(id);
    await manager.shutdown();
    await dual.dispose();
  }
});

it('protects a pending receipt from ghost cleanup even without a transcript or live process', async () => {
  const { manager, dual, engines } = fixture(false, true);
  const { store } = dual.local;
  const msg = { messageId: 'pending', mode: 'queue', at: 2, content: [{ type: 'text', text: 'keep' }] } as const;
  try {
    engines.set(id, { engine: 'codex', accountId: 'dev' });
    const item = { ...msg, content: [...msg.content] };
    store.enqueue(id, item);
    expect(store.receipts.reserve(id, 'attempt', [item])).toBeTruthy();
    expect(() => manager.forgetSession(id)).toThrow(/未|排队/);
    expect(manager.validateAccountSwitch(id, 'new')).toMatchObject({ ok: false, code: 409 });
    await expect(manager.switchSessionAccount(id, 'new')).resolves.toMatchObject({ ok: false, code: 409 });
    expect(engines.get(id).engine).toBe('codex');
    expect(dual.local.mailbox.queue(id)).toHaveLength(1);
    expect(store.receipts.hasPending(id)).toBe(true);
  } finally { await manager.shutdown(); await dual.dispose(); }
});

it.each(['idle', 'replaced', 'running', 'queued', 'other-work'] as const)(
  'releases only its own unused temporary source after native fork fails: %s', async mode => {
    const { manager, dir, dual, engines, sessionStore } = fixture(true, true);
    const { store } = dual.local;
    engines.set(id, { engine: 'codex', accountId: 'dev', nativeId: 'test-source' });
    sessionStore.setConfig(id, { engine: 'codex', ...config });
    vi.spyOn(manager['sessions'], 'locate').mockResolvedValue({ dir } as never);
    const exit = vi.spyOn(manager, 'awaitRunnerExit').mockResolvedValue(undefined);
    const source = {
      engine: 'codex', caps: { fork: true }, whenClosed: async () => {}, promptItems: () => [],
      status: 'idle', queueItems: () => mode === 'queued' ? [{}] : [],
      fork: async () => {
        if (mode === 'replaced') manager['runners'].set(id, { ...source } as never);
        if (mode === 'running') source.status = 'running';
        if (mode === 'other-work') manager['trackSessionWork'](id);
        throw new Error('failed native fork');
      },
    };
    vi.spyOn(manager as never, 'createEngine').mockReturnValue(source as never);
    try {
      await expect(manager.fork(id, dir)).rejects.toThrow('failed native fork');
      expect(exit).toHaveBeenCalledTimes(mode === 'idle' ? 1 : 0);
      expect(engines.get(id).nativeId).toBe('test-source');
    } finally {
      manager['runners'].clear();
      await manager.shutdown();
      await dual.dispose();
    }
  },
);

it.each(['缺库', '整理中', '损坏'])('冷目录和占用查询不启动引擎：%s', async scenario => {
  const { manager, dual, database } = fixture();
  if (scenario === '整理中') {
    const store = new Store(database);
    try { store.attach((db, durable) => new HandoffStore(db, durable)).begin(id, 'request'); }
    finally { store.close(); }
  } else if (scenario === '损坏') writeFileSync(database, 'invalid');
  const query = () => manager.coordinator.occupants(id);
  if (scenario === '损坏') expect(query).toThrow('暂时无法确认会话交接记录');
  else {
    expect(query().includes('handoff')).toBe(scenario === '整理中');
    expect(manager.coordinator.directoryState()(id) === 'handing-off').toBe(scenario === '整理中');
  }
  expect(dual.opened).toBeUndefined();
  expect(existsSync(database)).toBe(scenario !== '缺库');
  await manager.shutdown();
  await dual.dispose();
});

it('交接准备与投递前的持久化独占 FULL 根事务，提交后恢复 NORMAL', async () => {
  const { manager, dual } = fixture(false, true);
  const { store, handoffs } = dual.local;
  const db = store['db'];
  const sync = () => db.prepare('PRAGMA synchronous').get()?.synchronous;
  const levels: unknown[] = [];
  db.function('observe_handoff', () => { levels.push(sync()); return 1; });
  db.exec(`CREATE TEMP TRIGGER observe_handoff AFTER UPDATE ON handoffs BEGIN SELECT observe_handoff(); END`);
  try {
    const writing = handoffs.begin(id, 'req');
    expect(() => store.transaction(() => handoffs.writer(writing, 'wrong'))).toThrow();
    const saved = handoffs.prepare(writing, '说明', { engine: 'claude', account: 'a', model: 'sonnet', effort: 'medium' }, 'turn')!;
    expect(handoffs.advance(saved, 'delivering')?.state).toBe('delivering');
    expect(levels).toEqual([2, 2]);
    expect(sync()).toBe(1);
  } finally {
    await manager.shutdown();
    await dual.dispose();
  }
});

it.each(['来源', '目标'])('永久删除交接%s同时清理待重试记录，关闭引擎库后不能再写', async side => {
  const { manager, dual } = fixture(false, true);
  const { handoffs } = dual.local;
  try {
    const saved = handoffs.prepare(handoffs.begin(id, 'req'), '说明', {
      engine: 'claude', account: 'a', model: 'sonnet', effort: 'medium',
    }, 'turn')!;
    handoffs.advance(saved, 'failed');
    const removed = side === '来源' ? id : saved.targetS!;
    const guard = await manager.preparePurge([removed]);
    try { guard.remove(removed); } finally { guard.release(); }
    expect(handoffs.unfinished()).toEqual([]);
  } finally {
    await manager.shutdown();
    await dual.dispose();
  }
  expect(() => handoffs.begin(id, 'closed')).toThrow();
});

it('keeps the store available until an admitted permanent deletion has released its group', async () => {
  const { manager, dir, dual } = fixture(false, true);
  const { store } = dual.local;
  store.save({ sessionId: id, engine: 'claude', cwd: dir } as never);
  const guard = await manager.preparePurge([id]);
  const completed = vi.fn();
  const stopped = manager.shutdown().then(completed);
  try {
    await new Promise<void>(done => setImmediate(done));
    expect(completed).not.toHaveBeenCalled();
    await expect(manager.preparePurge(['3' + id.slice(1)])).rejects.toMatchObject({ status: 409 });
    guard.remove(id);
    expect(store.get(id)).toBeUndefined();
  } finally {
    guard.release();
    await stopped;
    await dual.dispose();
  }
  expect(completed).toHaveBeenCalledTimes(1);
});

it('does not stop or remove any group member if a later member is busy', async () => {
  const { manager, dual } = fixture(false, true);
  const other = '3' + id.slice(1);
  const idle = { status: 'idle', shutdown: vi.fn(), whenClosed: async () => {}, queueItems: () => [], promptItems: () => [] };
  manager['runners'].set(id, idle as never);
  const finish = manager['trackSessionWork'](other);
  try {
    await expect(manager.preparePurge([id, other])).rejects.toMatchObject({ status: 409 });
    expect(idle.shutdown).not.toHaveBeenCalled();
    expect(manager['purging'].size).toBe(0);
  } finally {
    finish();
    manager['runners'].delete(id);
    await manager.shutdown();
    await dual.dispose();
  }
});

it('rejects a purge while switching, then closes the idle owner before forgetting only its own data', async () => {
  const { manager, dir, dual, engines, dots, state } = fixture(false, true);
  const { store } = dual.local;
  const other = '3' + id.slice(1);
  const pins = { clear: vi.fn() };
  const trash = new Trash(state, dots, pins as never, Date.now, undefined, ids => manager.preparePurge(ids));
  const forgotten = vi.fn((sid: string) => manager.forgetSession(sid, { notify: false }));
  const locate = async () => null;
  let complete!: () => void;
  const closed = new Promise<void>(resolve => { complete = resolve; });
  const idle = {
    engine: 'codex', alive: true, exited: false, status: 'idle', queueItems: () => [], promptItems: () => [],
    shutdown: vi.fn(), whenClosed: () => closed,
  };
  try {
    for (const sessionId of [id, other]) {
      engines.set(sessionId, { engine: 'codex', accountId: 'dev' });
      store.save({ sessionId, kind: 'chat', model: config.model, cwd: dir, revision: 0, createdAt: 1, lastActiveAt: 1,
        account: { machine: 'local', type: 'codex', accountId: 'dev' } });
      state.state.deleted[sessionId] = { cwd: dir, title: 'test', deletedAt: 1 };
    }
    manager['activeAccountSwitches'].set(other, {} as never);
    await expect(trash.purge(other, locate, forgotten)).rejects.toMatchObject({ status: 409 });
    expect(trash.isDeleted(other)).toBe(true);
    expect(forgotten).not.toHaveBeenCalled();
    manager['runners'].set(id, idle as never);
    await Promise.all([
      trash.purge(id, locate, forgotten),
      (async () => {
        await new Promise<void>(done => setImmediate(done));
        expect(idle.shutdown).toHaveBeenCalledTimes(1);
        await expect(manager['sendInternal'](id, dir, 'racing', config)).rejects.toThrow(/删除/);
        expect(store.get(id)).toBeDefined();
        expect(forgotten).not.toHaveBeenCalled();
        idle.exited = true;
        complete();
      })(),
    ]);
    expect(forgotten).toHaveBeenCalledTimes(1);
    expect(manager.hasLiveRunner(id)).toBe(false);
    expect(store.get(id)).toBeUndefined();
    expect(store.get(other)).toBeDefined();
    expect(engines.get(other).engine).toBe('codex');
  } finally {
    complete();
    manager['activeAccountSwitches'].clear();
    manager['runners'].delete(id);
    await manager.shutdown();
    await dual.dispose();
  }
});

it('does not lose a failed prior owner when a replacement is closed before opening', async () => {
  const { dual, manager } = fixture(false, true);
  const dispose = vi.spyOn(dual.local, 'dispose');
  const detach = vi.spyOn(dual.local.mailbox, 'detach');
  const wake = vi.spyOn(dual.local.mailbox, 'wakeHead');
  const error = new Error('old owner not closed');
  const prior = { shutdown: vi.fn(), whenClosed: () => Promise.reject(error), alive: false, exited: false };
  dual['owners'].set(id, prior as never);
  try {
    const next = dual.create({
      engine: 'claude', accountId: 'dev',
      init: { sessionId: id, cwd: '.', config, hooks: { onStatus: vi.fn(), onExit: vi.fn() } },
    } as never);
    expect(detach).toHaveBeenCalledWith(id);
    expect(wake).toHaveBeenCalledWith(id);
    next.shutdown();
    await next.whenClosed();
    await expect(dual.dispose()).rejects.toMatchObject({ errors: [error] });
    expect(dispose).toHaveBeenCalledTimes(1);
  } finally { await manager.shutdown(); }
});

it('waits for the other owner, runs cleanup once and preserves a close error', async () => {
  const { dual, manager } = fixture(false, true);
  const dispose = vi.spyOn(dual.local, 'dispose');
  let finish!: () => void;
  const waiting = new Promise<void>(done => { finish = done; });
  const failure = new Error('unconfirmed close');
  dual['owners'].set('first', { shutdown: vi.fn(), whenClosed: () => Promise.reject(failure) } as never);
  dual['owners'].set('second', { shutdown: vi.fn(), whenClosed: () => waiting } as never);
  try {
    const closing = dual.dispose();
    expect(dual.dispose()).toBe(closing);
    await new Promise<void>(done => setImmediate(done));
    expect(dispose).not.toHaveBeenCalled();
    finish();
    await expect(closing).rejects.toMatchObject({ errors: [failure] });
    expect(dispose).toHaveBeenCalledTimes(1);
  } finally { finish(); await manager.shutdown(); }
});

it('shows the last Claude tool inventory on a draft without carrying it into Codex', async () => {
  const { manager, dir, dual, engines, options } = fixture();
  Object.assign(manager, { tools: { known: () => ['Read', 'private-fixture-tool'] } });
  try {
    manager.createDraft(id, dir, config);
    expect((await manager.refreshContext(id, dir, true))?.tools).toEqual(['Read', 'private-fixture-tool']);
    engines.set(id, { engine: 'codex', accountId: 'dev' });
    expect((await manager.refreshContext(id, dir, true))?.tools).not.toContain('private-fixture-tool');
    expect(options).not.toHaveBeenCalled();
    expect(manager.hasLiveRunner(id)).toBe(false);
  } finally { await manager.shutdown(); await dual.dispose(); }
});

it('reading draft context never claims a Claude session before Codex is chosen', async () => {
  const { manager, dir, dual, engines, options } = fixture();
  try {
    manager.createDraft(id, dir, config);
    const [one, two] = await Promise.all([manager.refreshContext(id, dir, true), manager.refreshContext(id, dir, true)]);
    expect(one).toBeTruthy();
    expect(two).toEqual(one);
    expect(engines.has(id)).toBe(false);
    expect(manager['runners'].has(id)).toBe(false);
    await expect(manager.toggleMcp(id, 'unused', true, dir, true)).rejects.toMatchObject({ status: 400 });
    const model = { engine: 'codex', model: 'gpt-5.3-codex', effort: 'default' } as const;
    expect(manager.validateSessionConfig(id, model, true, 'dev')).toBe('codex');
    expect(engines.get(id)).toEqual({ engine: 'codex', accountId: 'dev' });
    expect(await manager.refreshContext(id, dir, true)).toBeTruthy();
    expect(options).not.toHaveBeenCalled();
  } finally {
    await manager.shutdown();
    await dual.dispose();
  }
});

for (const action of ['handoff', 'switch', 'compact'] as const) {
  it.each(['成功', '明确失败', '抛错', '改期后失败', '同值重写后抛错'])(`到点只派发一次 ${action}：%s`, async mode => {
    const { manager, stops, dual, dir } = fixture(true, true);
    const retry = manager.coordinator.retry;
    try {
      const now = 1000;
      vi.spyOn(retry['p'], 'now').mockReturnValue(now);
      const original = { kind: 'rate_limit', state: 'waiting', attempts: 0, at: 1, retryAt: now, cwd: dir, reason: '额度',
        onReset: action, ...(action === 'compact' && { onResetCompact: { account: 'b', model: 'sonnet' } }) } as const;
      stops.set(id, original);
      let held: ReturnType<typeof stops.get> = null;
      let entry: ReturnType<typeof stops.get> = null;
      const dispatch = vi.fn(async () => {
        entry = stops.get(id);
        if (mode === '成功') { stops.clear(id); return { ok: true }; }
        if (mode === '改期后失败') stops.set(id, { ...original, retryAt: now + 100 });
        if (mode === '同值重写后抛错') stops.set(id, entry!);
        held = stops.get(id);
        if (mode.endsWith('抛错')) throw new Error('动作异常');
        return { ok: false, error: '动作拒绝' };
      });
      retry['actions'][action] = dispatch;
      const first = retry.poll();
      expect(retry.poll()).toBe(first);
      await first;
      expect(dispatch).toHaveBeenCalledOnce();
      expect(entry).toMatchObject({ state: action === 'handoff' ? 'stopped' : 'waiting' });
      if (mode === '成功') expect(stops.get(id)).toBeNull();
      else if (mode.includes('后')) expect(stops.isCurrent(id, held)).toBe(true);
      else {
        const stop = stops.get(id)!;
        expect(stop.state).toBe(action === 'compact' ? 'waiting' : 'stopped');
        expect(stop.error ?? stop.reason).toContain(mode === '抛错' ? '动作异常' : '动作拒绝');
      }
      if (!mode.includes('后')) { await retry.poll(); expect(dispatch).toHaveBeenCalledOnce(); }
    } finally { await manager.shutdown(); await dual.dispose(); }
  });
}

it.each(['保留', '改期', '同值重写'])('不可用引擎优先于压缩，写后归属：%s', async mode => {
  const { manager, dual, stops, sessionStore, dots } = fixture(true, true);
  try {
    const retry = manager.coordinator.retry;
    const unread = vi.spyOn(dots, 'markUnread');
    const compact = vi.spyOn(retry['actions'], 'compact');
    vi.spyOn(sessionStore, 'resolveExistingBinding').mockImplementation(() => { throw new Error('引擎不可用'); });
    const original = { kind: 'rate_limit', state: 'waiting', attempts: 0, at: 1, retryAt: 2, reason: '额度',
      onReset: 'compact', onResetCompact: { account: 'b', model: 'sonnet' } } as const;
    stops.set(id, original);
    const off = stops.onChange((sid, info) => {
      off();
      if (mode === '改期') stops.set(sid, { ...original, retryAt: 9999 });
      if (mode === '同值重写') stops.set(sid, info!);
    });
    await retry.poll();
    expect(compact).not.toHaveBeenCalled();
    expect(stops.get(id)?.kind).toBe(mode === '改期' ? 'rate_limit' : 'interrupted');
    expect(unread).toHaveBeenCalledTimes(mode === '保留' ? 1 : 0);
  } finally { await manager.shutdown(); await dual.dispose(); }
});

it.each(['关停', '删除', '启动失败'])('错峰任务清理：%s', async mode => {
  const { manager, dual } = fixture(true, true);
  const { recovery, retry } = manager.coordinator;
  const run = vi.fn();
  try {
    await recovery.openMailbox();
    vi.useFakeTimers();
    if (mode === '启动失败') {
      const poll = vi.spyOn(retry, 'start');
      vi.spyOn(recovery, 'reconcileGhostSessions').mockImplementationOnce(() => { throw new Error('规划失败'); });
      vi.spyOn(recovery as never, 'recoverInterrupted').mockImplementationOnce(() => recovery['deferResume'](id, 1, run));
      await expect(recovery.startRecovery()).rejects.toThrow('规划失败');
      expect(poll).not.toHaveBeenCalled();
    } else {
      recovery['deferResume'](id, 1, run);
      expect(recovery.hasPendingResume(id)).toBe(true);
      if (mode === '关停') await manager.shutdown();
      else manager.coordinator.forget(id);
    }
    expect(recovery.hasPendingResume(id)).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(run).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); await manager.shutdown(); await dual.dispose(); }
});

it.each([undefined, 25, 0, -1])('重试周期 %s：只登记一次，注销后的旧任务不再扫描', async interval => {
  const { manager, dual, stops } = fixture(true, true);
  const retry = manager.coordinator.retry;
  retry['actions'].interval = interval;
  const register = vi.spyOn(scheduler, 'register').mockImplementation(() => {});
  const unregister = vi.spyOn(scheduler, 'unregister').mockReturnValue(true);
  const scan = vi.spyOn(stops, 'matching');
  try {
    retry.start(); retry.start();
    const enabled = interval === undefined || interval > 0;
    expect(register).toHaveBeenCalledTimes(enabled ? 1 : 0);
    const job = register.mock.calls[0]?.[0];
    if (job) {
      expect(job).toMatchObject({ id: 'claude.retryPoll', schedule: { kind: 'interval', everyMs: interval ?? 60_000 } });
      await job.run({} as never);
      expect(scan).toHaveBeenCalledOnce();
    }
    retry.dispose(); retry.dispose();
    expect(unregister).toHaveBeenCalledTimes(enabled ? 1 : 0);
    if (job) {
      expect(unregister).toHaveBeenCalledWith(job.id);
      await job.run({} as never);
      expect(scan).toHaveBeenCalledOnce();
    }
  } finally { await manager.shutdown(); await dual.dispose(); }
});

it.each(['retry', 'switch', 'handoff'] as const)('设置 %s 保留原排期且精确清理旧目标，取消幂等', async action => {
  const { manager, dual, stops } = fixture(true, true);
  const base = { kind: 'rate_limit', state: 'waiting', reason: '额度', attempts: 2, at: 13, retryAt: 5000, resetsAt: 4 } as const;
  try {
    stops.set(id, { ...base, onReset: 'compact', onResetCompact: { account: 'b', model: 'sonnet' }, error: '旧错误' });
    const notify = vi.fn();
    stops.onChange(notify);
    expect(manager.setStopOnReset(id, action)).toEqual({ ok: true });
    expect(stops.get(id)).toEqual(action === 'retry' ? base : { ...base, onReset: action });
    manager.coordinator.retry.cancel(id);
    const held = stops.get(id)!;
    manager.coordinator.retry.cancel(id);
    expect(stops.isCurrent(id, held)).toBe(true);
    expect(notify).toHaveBeenCalledTimes(2);
  } finally { await manager.shutdown(); await dual.dispose(); }
});

it.each(['stopped', 'retrying', 'gave_up', 'compacting', '非额度', '无记录'] as const)('非等待额度 %s 不写动作', async mode => {
  const { manager, dual, stops } = fixture(true, true);
  try {
    if (mode !== '无记录') stops.set(id, { kind: mode === '非额度' ? 'transient' : 'rate_limit',
      state: mode === '非额度' ? 'waiting' : mode, reason: '', attempts: 0, at: 1 });
    const held = stops.get(id);
    const notify = vi.fn();
    stops.onChange(notify);
    expect(manager.setStopOnReset(id, 'switch')).toMatchObject({ ok: false, code: 400 });
    expect(stops.isCurrent(id, held)).toBe(true);
    expect(notify).not.toHaveBeenCalled();
  } finally { await manager.shutdown(); await dual.dispose(); }
});

it('批量到期首项执行中关停，剩余会话不再执行', async () => {
  const { manager, dual, stops } = fixture(true, true);
  const retry = manager.coordinator.retry;
  const tail = '3' + id.slice(1);
  try {
    for (const sid of [id, tail]) stops.set(sid, { kind: 'rate_limit', state: 'waiting', reason: '额度', attempts: 0, at: 1, retryAt: 2, onReset: 'handoff' });
    const held = stops.get(tail);
    const action = vi.spyOn(retry['actions'], 'handoff').mockImplementation(async () => {
      await manager.shutdown();
      return { ok: true };
    });
    await retry.poll();
    expect(action).toHaveBeenCalledOnce();
    expect(action.mock.calls[0]![0]).toBe(id);
    expect(stops.isCurrent(tail, held)).toBe(true);
  } finally { await manager.shutdown(); await dual.dispose(); }
});

it.each(['同值改写尾项', '慢压缩'])('批量到期：%s，旧轮不倒灌、下一轮重新扫描', async mode => {
  const { manager, dual, stops } = fixture(true, true);
  const retry = manager.coordinator.retry;
  const tail = '3' + id.slice(1);
  const base = { kind: 'rate_limit', state: 'waiting', reason: '额度', attempts: 0, at: 1, retryAt: 2 } as const;
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const seen: string[] = [];
  try {
    stops.set(id, { ...base, onReset: 'compact', onResetCompact: { account: 'b', model: 'sonnet' } });
    stops.set(tail, { ...base, onReset: 'handoff' });
    retry['actions'].compact = async sid => {
      seen.push(sid);
      if (mode === '同值改写尾项') stops.set(tail, stops.get(tail)!);
      stops.clear(sid);
      await gate;
      return { ok: true };
    };
    retry['actions'].handoff = async sid => { seen.push(sid); return { ok: true }; };
    await retry.poll();
    expect(seen).toEqual(mode === '慢压缩' ? [id, tail] : [id]);
    finish();
    await retry.poll();
    expect(seen).toEqual([id, tail]);
  } finally { finish(); await manager.shutdown(); await dual.dispose(); }
});

it('coalesces overlapping V2 retry polls and skips cancelled work across an I/O yield', async () => {
  const { manager, dir, dual, stops } = fixture();
  try {
    const other = '33333333-3333-4333-8333-333333333333';
    const now = Date.now();
    for (const sid of [id, other]) stops.set(sid, {
      kind: 'transient', reason: 'test', cwd: dir, attempts: 0, state: 'waiting', at: now - 2000, retryAt: now - 1000,
    });
    const attempted: string[] = [];
    manager.coordinator.retry.execute = async sid => { attempted.push(sid); return { ok: true }; };
    const first = manager.coordinator.retry.poll();
    const second = manager.coordinator.retry.poll();
    expect(attempted).toEqual([]);
    stops.clear(id);
    await Promise.all([first, second]);
    expect(attempted).toEqual([other]);
    const third = manager.coordinator.retry.poll();
    await manager.shutdown();
    await third;
    expect(attempted).toEqual([other]);
  } finally {
    await manager.shutdown();
    await dual.dispose();
  }
});

describe('明确拒发只回给发送者', () => {
  const other = '3' + id.slice(1);
  const msgId = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
  const message = (n: number, text: string, sessionId = id) =>
    ({ t: 'send' as const, sessionId, cwd: tmpdir(), isNew: false, text, id: msgId(n) });
  function setup() {
    const f = fixture(false, true);
    const { store } = f.dual.local;
    const create = vi.spyOn(f.dual, 'create').mockReturnValue({ clearHeldForRestart: vi.fn(), queueItems: () => [] } as never);
    const hooks = (sessionId = id) => {
      create.mockClear();
      f.manager['buildDual']({ sessionId } as never, 'claude', 'a', undefined, vi.fn());
      return create.mock.calls[0]![0];
    };
    const forward = f.manager['sendInternal'] = vi.fn();
    const client = () => {
      const send = vi.fn();
      f.manager.addClient({ send });
      const origin = [...f.manager['clients']].at(-1)!;
      return { origin, send, rejected: () => send.mock.calls.map(([m]) => m).filter(m => m.t === 'send.rejected') };
    };
    const close = async () => { await f.manager.shutdown(); await f.dual.dispose(); };
    return { ...f, store, hooks, forward, client, close };
  }
  const input = (n: number, text = 'x') =>
    ({ messageId: msgId(n), content: [{ type: 'text' as const, text }], mode: 'queue' as const, at: 1 });

  it('按会话和消息编号对应，不广播也不带原文；取消同样通知，只通知一次', async () => {
    const { manager, hooks, client, close } = setup();
    try {
      const a = client(), b = client();
      manager.handle(a.origin, message(1, '秘密一'));
      manager.handle(b.origin, message(2, '秘密二'));
      manager.handle(b.origin, message(1, '秘密三', other));
      const { onSendFailed } = hooks();
      onSendFailed(msgId(1), { code: 'TRANSPORT_LOST' });
      onSendFailed(msgId(1), { code: 'TRANSPORT_LOST' });
      expect(a.rejected()).toEqual([{ t: 'send.rejected', sessionId: id, id: msgId(1), retryNew: true }]);
      expect(b.rejected()).toEqual([]);
      onSendFailed(msgId(2), { code: 'CANCELLED' });
      hooks(other).onSendFailed(msgId(1), { code: 'TRANSPORT_LOST' });
      expect(b.rejected().map(m => [m.sessionId, m.id])).toEqual([[id, msgId(2)], [other, msgId(1)]]);
      expect(a.rejected()).toHaveLength(1);
      expect(JSON.stringify([a.rejected(), b.rejected()])).not.toContain('秘密');
    } finally { await close(); }
  });

  it('同步校验失败也通知；会话已开始时不带 retryNew', async () => {
    const { manager, forward, client, close } = setup();
    try {
      const a = client();
      manager.handle(a.origin, message(1, '   '));
      expect(a.rejected()).toEqual([{ t: 'send.rejected', sessionId: id, id: msgId(1), retryNew: true }]);
      expect(a.send).toHaveBeenCalledWith(expect.objectContaining({ t: 'error', message: '消息不能为空' }));
      vi.spyOn(manager['profiles'], 'isBound').mockReturnValue(true);
      // 有持久配置时仍同步转交；无配置则先异步查历史模型。
      vi.spyOn(manager as never, 'sessionConfigOf').mockReturnValue(config);
      forward.mockImplementationOnce(() => { throw new Error('未发送'); });
      manager.handle(a.origin, message(2, '正文'));
      expect(a.rejected()[1]).toEqual({ t: 'send.rejected', sessionId: id, id: msgId(2) });
    } finally { await close(); }
  });

  it('超过五百条待确认也保留发送者，取消订阅后仍单发完成回执', async () => {
    const { manager, hooks, client, close } = setup();
    try {
      const a = client(), b = client();
      for (let n = 1; n <= 501; n++) manager.handle(a.origin, message(n, 'x'));
      manager.handle(a.origin, { t: 'unsubscribe', sessionId: id });
      const { onDelivery, onSendFailed } = hooks();
      onSendFailed(msgId(1), { code: 'TRANSPORT_LOST' });
      onDelivery(msgId(2));
      expect(a.rejected().map(m => m.id)).toEqual([msgId(1)]);
      const result = { t: 'send.settled', sessionId: id, id: msgId(2) };
      expect(a.send).toHaveBeenCalledWith(result);
      expect(b.send).not.toHaveBeenCalledWith(result);
    } finally { await close(); }
  });

  it('已送达、投递不明、仍在排队、排空中和断线都不通知', async () => {
    const { manager, store, hooks, client, close } = setup();
    try {
      const a = client(), gone = client();
      const { onSendFailed, onDelivery } = hooks();
      for (const n of [1, 2, 3, 4, 5]) manager.handle(a.origin, message(n, 'x'));
      manager.handle(gone.origin, message(6, 'x'));
      const fail = (n: number) => onSendFailed(msgId(n), { code: 'TRANSPORT_LOST' });
      onDelivery(msgId(1));
      fail(1);
      store.enqueue(id, input(2));
      fail(2);
      store.enqueue(id, { ...input(3), state: 'held', heldReason: 'restart' });
      fail(3);
      const draining = vi.spyOn(manager.coordinator, 'isDraining').mockReturnValue(true);
      fail(4);
      draining.mockRestore();
      manager.removeClient(gone.origin);
      fail(6);
      expect(a.rejected()).toEqual([]);
      expect(gone.rejected()).toEqual([]);
      // 另一条投递不明时，确定没接收的这条仍要通知，不明的那条不通知
      expect(store.receipts.reserve(id, 'attempt', [input(2)])).toBeTruthy();
      fail(2);
      fail(5);
      expect(a.rejected().map(m => m.id)).toEqual([msgId(5)]);
    } finally { await close(); }
  });

  it('同一编号重复提交时，第二次失败不会误报已被引擎接收的消息', async () => {
    const { manager, store, forward, hooks, client, close } = setup();
    try {
      const a = client();
      manager.handle(a.origin, message(1, 'x'));
      store.enqueue(id, input(1));
      hooks().onDelivery(msgId(1));
      forward.mockImplementationOnce(() => { throw new Error('未发送'); });
      manager.handle(a.origin, message(1, 'x'));
      expect(a.rejected()).toEqual([]);
    } finally { await close(); }
  });
});

describe('重启后首次显示上下文', () => {
  const other = '3' + id.slice(1);
  const context = (usedTokens: number | null, windowTokens: number | null) =>
    ({ usedTokens, windowTokens, percent: null, estimated: false, asOf: 1 });
  function setup() {
    const f = fixture(true);
    const start = vi.spyOn(f.manager as never, 'startProbe' as never);
    const create = vi.spyOn(f.dual, 'create');
    const save = (sessionId: string, engine: string, lastContext?: object) => {
      const store = new Store(f.database);
      store.save({ sessionId, engine, cwd: f.dir, account: { machine: 'local', type: engine, accountId: 'dev' }, lastContext } as never);
      store.close();
      f.engines.set(sessionId, { engine: engine as never, accountId: 'dev', nativeId: 'n' + sessionId });
    };
    vi.spyOn(f.manager['sessions'], 'locate').mockResolvedValue({ dir: f.dir } as never);
    const show = async (sessionId = id) => {
      const usage = await f.manager.refreshContext(sessionId, f.dir);
      return usage && { used: usage.usedTokens, window: usage.totalTokens, percent: Math.round(usage.percent ?? -1) };
    };
    const close = async () => {
      expect(start).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(f.options).not.toHaveBeenCalled();
      await f.manager.shutdown();
      await f.dual.dispose();
    };
    return { ...f, save, show, close };
  }

  it.each(['codex', 'pi', 'agy'])('%s 读保存的用量，不启动引擎服务、进程或探测', async engine => {
    const { save, show, close } = setup();
    save(id, engine, context(50_000, 200_000));
    save(other, engine, context(7, 100));
    expect(await show()).toEqual({ used: 50_000, window: 200_000, percent: 25 });
    expect(await show(other)).toEqual({ used: 7, window: 100, percent: 7 });
    await close();
  });

  it('实时值优先，实时的 0 不被旧值盖掉；保存的 0 仍带窗口', async () => {
    const { manager, save, show, close } = setup();
    save(id, 'codex', context(50_000, 200_000));
    manager['engineContext'].set(id, { used: 0, window: 400_000 });
    expect(await show()).toEqual({ used: 0, window: 400_000, percent: 0 });
    save(other, 'codex', context(0, 200_000));
    expect(await show(other)).toEqual({ used: 0, window: 200_000, percent: 0 });
    await close();
  });

  it('没有记录、用量未知或引擎对不上时不显示别的值，也不建库', async () => {
    const { dual, database, engines, save, show, close } = setup();
    engines.set(id, { engine: 'codex', accountId: 'dev', nativeId: 'n' });
    expect(await show()).toMatchObject({ used: 0, window: 0 });
    expect(existsSync(database)).toBe(false);
    save(id, 'codex');
    expect(dual.savedContext(id, 'codex')).toBeUndefined();
    save(id, 'codex', context(null, 200_000));
    expect(dual.savedContext(id, 'codex')).toBeUndefined();
    save(other, 'pi', context(9, 100));
    expect(dual.savedContext(other, 'codex')).toBeUndefined();
    expect(dual.savedContext(other, 'pi')).toEqual({ used: 9, window: 100 });
    expect(await show()).toMatchObject({ used: 0, window: 0 });
    await close();
  });

  it('运行中的会话查询用量失败时，只有保存值也能显示；两者都没有才算失败', async () => {
    const { manager, save, show, close } = setup();
    const request = vi.fn().mockRejectedValue(new Error('查询失败'));
    const runner = (sessionId: string) => ({ sessionId, engine: 'codex', cwd: '', alive: true, config: {},
      caps: { controlRequests: ['get_context_usage'] }, request }) as never;
    save(id, 'codex', context(50_000, 200_000));
    const usage = await manager['fetchContext'](runner(id));
    expect(usage).toMatchObject({ usedTokens: 50_000, totalTokens: 200_000 });
    save(other, 'codex');
    await expect(manager['fetchContext'](runner(other))).rejects.toThrow('查询失败');
    expect(request).toHaveBeenCalledTimes(2);
    expect(await show()).toEqual({ used: 50_000, window: 200_000, percent: 25 });
    await close();
  });

  it('引擎报告用量未知后不再显示内存里的旧值，改用已保存的新值', async () => {
    const { manager, dual, database, engines, save, show, close } = setup();
    engines.set(id, { engine: 'codex', accountId: 'dev', nativeId: 'n' });
    vi.mocked(dual.create).mockReturnValueOnce({} as never);
    manager['buildDual']({ sessionId: id } as never, 'codex', 'dev', undefined, vi.fn());
    const { onContext } = vi.mocked(dual.create).mock.calls[0]![0];
    vi.mocked(dual.create).mockClear();
    onContext!(context(180_000, 200_000));
    expect(await show()).toMatchObject({ used: 180_000 });
    onContext!(context(null, 200_000));
    expect(existsSync(database)).toBe(false);
    expect(await show()).toMatchObject({ used: 0, window: 0 });
    save(id, 'codex', context(12_000, 200_000));
    expect(await show()).toMatchObject({ used: 12_000, window: 200_000 });
    await close();
  });
});

it('启动时打不开引擎只报原因，下次使用再试，首次可用时只通知一次', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cosyee-host-'));
  const gate = new RuntimeGate();
  let broken = true;
  const options = vi.fn(() => {
    if (broken) throw new Error('database disk image is malformed');
    return { accounts: {}, codexAccounts: {}, gate, database: join(dir, 'engine.db') } as unknown as LocalDualOptions;
  });
  const dual = new DualApplication(options);
  const ready = vi.fn();
  dual.whenReady(ready);
  try {
    for (let i = 0; i < 2; i++) expect(() => dual.open()).toThrow(expect.objectContaining({ code: 'ENGINE_UNAVAILABLE', message: expect.not.stringContaining('malformed') }));
    expect(ready).not.toHaveBeenCalled();
    broken = false;
    const runtime = dual.local;
    expect(dual.open()).toBe(runtime);
    expect(ready.mock.calls).toEqual([[runtime]]);
    expect(options).toHaveBeenCalledTimes(3);
    const late = vi.fn();
    dual.whenReady(late);
    expect(late).toHaveBeenCalledOnce();
  } finally { await dual.dispose(); }
});
