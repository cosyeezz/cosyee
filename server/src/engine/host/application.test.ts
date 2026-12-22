import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Manager } from '../../claude/manager.js';
import { QueueStore } from '../../claude/queueStore.js';
import { Sessions } from '../../sessions.js';
import { DotState } from '../../state.js';
import { StopStore } from '../../stops.js';
import { Trash } from '../../trash.js';
import { StateStore } from '../../workspaces.js';
import { fault } from '../contract.js';
import { SessionEngines } from '../sessionEngines.js';
import { Store } from '../runtime/store.js';
import { ApplicationQueue } from './applicationQueue.js';
import { DualApplication } from './application.js';

const id = '22222222-2222-4222-8222-222222222222';
const config = { model: 'sonnet', effort: 'medium' } as const;
function fixture(withConfig = false) {
  const dir = mkdtempSync(join(tmpdir(), 'cosyee-host-'));
  vi.stubEnv('COSYEE_HOME', dir);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'claude'));
  const engines = new SessionEngines(join(dir, 'bindings.json'));
  const store = new StateStore(join(dir, 'state.json'));
  const dots = new DotState(store);
  const stops = new StopStore(store);
  const queueStore = new QueueStore(dir);
  const options = vi.fn(() => { throw new Error('unexpected runtime initialization'); });
  const dual = new DualApplication(options);
  const manager = new Manager({
    dual, engines, dots, stops, queues: queueStore, sessions: new Sessions(dots),
    ...(withConfig ? { configs: { get: () => config, set: vi.fn() } } : {}),
    engineAccount: (_, account = 'dev') => ({ id: account, dir }),
    deferRecover: true, retryPollMs: 0,
  });
  return { manager, dir, dual, engines, options, stops, queueStore, dots, state: store };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers(); });

it.each(['claude', 'codex'] as const)('subscribing to %s shows a persisted queue without starting a sender', async engine => {
  const { manager, dir, dual, engines, queueStore } = fixture();
  const store = new Store(join(dir, 'engine.sqlite'));
  vi.spyOn(dual, 'queue', 'get').mockReturnValue(new ApplicationQueue(store));
  const send = vi.fn();
  const deliver = manager['deliverRecoveredQueue'] = vi.fn(async () => {});
  try {
    if (engine === 'codex') engines.set(id, { engine, accountId: 'dev' });
    queueStore.upsert(id, { id: 'old', text: 'old', createdAt: 1, state: 'held', heldReason: 'restart', mode: 'later' });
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
    expect(queueStore.read(id)).toHaveLength(1);
  } finally { await manager.shutdown(); await dual.dispose(); store.close(); }
});

it.each(['prompt', 'flow'] as const)('keeps restart messages behind an active compact %s, in order and withdrawable', async phase => {
  const { manager, dir, dual, queueStore } = fixture();
  const store = new Store(join(dir, 'engine.sqlite'));
  vi.spyOn(dual, 'queue', 'get').mockReturnValue(new ApplicationQueue(store));
  const create = vi.fn(() => { throw new Error('must not send through a compact gate'); });
  manager['createEngine'] = create;
  const held = [{ id: 'first', text: 'one', mode: 'later' as const, at: 1, cwd: dir, config }];
  const stages = phase === 'prompt' ? manager['compactPrompts'] : manager['compactFlows'];
  const send = vi.fn();
  try {
    stages.set(id, { held, cwd: dir, config, prompt: { id: 'open' } } as never);
    manager['cwdOf'].set(id, dir);
    queueStore.upsert(id, { id: 'first', text: 'one', mode: 'later', createdAt: 1, state: 'held', heldReason: 'compact' });
    await manager.resumeSession(id, 'deliver-only', 'restart', { cwd: dir });
    await manager.deliverPeerQueue(id);
    expect(create).not.toHaveBeenCalled();
    manager.setHoldForRestart(true);
    manager['sendInternal'](id, dir, 'two', config, { msgId: 'second', mode: 'next', source: 'peer' });
    const at = queueStore.read(id)[1]!.createdAt;
    manager.cancelDrainSessions();
    manager.releaseHeldRestartQueues(id);
    expect(create).not.toHaveBeenCalled();
    expect(held.map(h => h.id)).toEqual(['first', 'second']);
    expect(manager.validateAccountSwitch(id, 'new')).toMatchObject({ ok: false, code: 409 });
    await expect(manager.switchSessionAccount(id, 'new')).resolves.toMatchObject({ ok: false, code: 409 });
    expect(stages.get(id)?.held).toBe(held);
    expect(held[1]).toMatchObject({ text: 'two', at, mode: 'next', source: 'peer' });
    expect(queueStore.read(id).map(h => h.heldReason)).toEqual(['compact', 'compact']);
    await manager['queueCancel']({ send }, id, 'second');
    expect(held.map(h => h.id)).toEqual(['first']);
    expect(queueStore.read(id).map(h => h.id)).toEqual(['first']);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ t: 'queue.cancelled', id: 'second', ok: true, text: 'two' }));
    expect(create).not.toHaveBeenCalled();
  } finally { stages.delete(id); await manager.shutdown(); await dual.dispose(); store.close(); }
});

it('recovers only an idle restart queue on boot and cancels a forgotten session before its timer fires', async () => {
  vi.useFakeTimers();
  const { manager, dir, dual, queueStore } = fixture(true);
  const store = new Store(join(dir, 'engine.sqlite'));
  vi.spyOn(dual, 'queue', 'get').mockReturnValue(new ApplicationQueue(store));
  const resume = vi.spyOn(manager, 'resumeSession').mockResolvedValue(undefined);
  const ids = [id, ...['3', '4', '5', '6'].map(c => c + id.slice(1))];
  const msg = { id: 'held', text: 'text', createdAt: 42, mode: 'later', state: 'held', heldReason: 'restart' } as const;
  try {
    for (const sid of ids) queueStore.upsert(sid, msg);
    const reserved = ids[2]!;
    const item = { messageId: msg.id, content: [{ type: 'text' as const, text: msg.text }], mode: 'queue' as const, at: 42 };
    store.enqueue(reserved, item);
    expect(store.receipts.reserve(reserved, 'uncertain', [item])).toBeTruthy();
    queueStore.upsert(ids[3]!, { ...msg, heldReason: 'compact' });
    manager.startRecovery();
    manager.startRecovery();
    expect(manager.hasPendingResume(id)).toBe(true);
    expect(manager.hasPendingResume(ids[1]!)).toBe(true);
    expect(manager.hasPendingResume(reserved)).toBe(false);
    expect(manager.hasPendingResume(ids[3]!)).toBe(false);
    manager.forgetSession(ids[1]!);
    expect(manager.hasPendingResume(ids[1]!)).toBe(false);
    queueStore.remove(ids[4]!, msg.id);
    await vi.advanceTimersByTimeAsync(6000);
    expect(resume.mock.calls).toEqual([[id, 'deliver-only', 'restart']]);
    expect(store.receipts.hasPending(reserved)).toBe(true);
    expect(queueStore.read(reserved)).toEqual([msg]);
  } finally { await manager.shutdown(); await dual.dispose(); store.close(); }
});

it.each(['withdraw', 'shutdown', 'replace'] as const)('revalidates legacy work delayed by old process exit: %s', async action => {
  const { manager, dir, dual, queueStore } = fixture();
  const store = new Store(join(dir, 'engine.sqlite'));
  vi.spyOn(dual, 'queue', 'get').mockReturnValue(new ApplicationQueue(store));
  const create = vi.fn(() => { throw new Error('stale message must not open an engine'); });
  manager['createEngine'] = create;
  let finish!: () => void;
  const closing = new Promise<void>(done => { finish = done; });
  manager['replacingRunner'].set(id, closing);
  const message = { id: 'delayed', text: 'original', state: 'pending', mode: 'later', createdAt: 1 } as const;
  try {
    queueStore.upsert(id, message);
    expect(manager.hasLiveRunner(id)).toBe(true);
    expect(manager.liveSessionIds()).toContain(id);
    expect(() => manager.forgetSession(id)).toThrow('更换进程');
    await expect(manager['performAccountSwitch'](id, 'new', {})).resolves.toMatchObject({ ok: false, code: 409 });
    await expect(manager.awaitRunnerExit(id)).rejects.toMatchObject({ status: 409 });
    const send = vi.fn();
    manager['flushPersistedQueueBeforeSend'](id, dir, config);
    expect(queueStore.read(id)).toEqual([message]);
    if (action === 'withdraw') {
      await manager['queueCancel']({ send }, id, message.id);
      expect(send).toHaveBeenCalledWith({ t: 'queue.cancelled', sessionId: id, id: message.id, text: message.text, ok: true });
    } else if (action === 'replace') {
      queueStore.upsert(id, { ...message, text: 'edited' });
    } else {
      await manager.shutdown();
    }
    manager['replacingRunner'].delete(id);
    finish();
    await new Promise<void>(done => setImmediate(done));
    expect(create).not.toHaveBeenCalled();
    expect(queueStore.read(id).map(q => q.text)).toEqual(action === 'withdraw' ? [] : [action === 'replace' ? 'edited' : message.text]);
  } finally {
    manager['replacingRunner'].delete(id);
    finish();
    await manager.shutdown();
    await dual.dispose();
    store.close();
  }
});

it('does not resume a runtime queue while handing off or move an outstanding receipt to a second account', async () => {
  const { manager, dual, dir } = fixture();
  const store = new Store(join(dir, 'engine.sqlite'));
  const queue = new ApplicationQueue(store);
  vi.spyOn(dual, 'queue', 'get').mockReturnValue(queue);
  const runner = { whenClosed: vi.fn(), setDraining: vi.fn(), clearHeldForRestart: vi.fn(),
    queueItems: () => [], promptItems: () => [] };
  try {
    manager['runners'].set(id, runner as never);
    manager['releaseHandoffPause'](id, { pausing: runner } as never);
    expect(runner.setDraining).toHaveBeenCalledWith(false);
    expect(runner.clearHeldForRestart).not.toHaveBeenCalled();
    expect(manager['dualHandoffConflict'](id)).toBeUndefined();
    const item = { messageId: 'held', content: [{ type: 'text' as const, text: 'one' }], mode: 'queue' as const, at: 1 };
    store.enqueue(id, item);
    expect(manager['dualHandoffConflict'](id)).toMatch(/排队/);
    expect(store.receipts.reserve(id, 'attempt', [item])).toBeTruthy();
    expect(manager['dualHandoffConflict'](id)).toMatch(/未确认/);
    expect(queue.pending(id)).toHaveLength(1);
  } finally {
    manager['runners'].delete(id);
    await manager.shutdown();
    await dual.dispose();
    store.close();
  }
});

it('preserves the Claude source model and mode on a local history fork before the first context request', async () => {
  const { manager, dual, dir, options } = fixture(true);
  const branch = '01927cde-3664-7061-89a3-d59b49518604';
  const selected = { model: 'haiku', effort: 'low', permissionMode: 'plan' };
  const runner = { sessionId: id, engine: 'claude', accountId: 'dev', alive: true, config: selected, cwd: dir, whenClosed: vi.fn() };
  vi.spyOn(manager['sessions'], 'fork').mockResolvedValue({ sessionId: branch });
  try {
    manager['runners'].set(id, runner as never);
    await manager.fork(id, dir);
    expect(manager['configs']!.set).toHaveBeenCalledWith(branch, selected);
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

it('ends only the matching handoff on asynchronous send failure, including cancellation', async () => {
  const { manager, dual, dir } = fixture();
  const store = new Store(join(dir, 'engine.sqlite'));
  vi.spyOn(dual, 'queue', 'get').mockReturnValue(new ApplicationQueue(store));
  const runner = { queueItems: () => [] };
  const create = vi.spyOn(dual, 'create').mockReturnValue(runner as never);
  const endWrapUp = vi.fn();
  try {
    manager['runners'].set(id, runner as never);
    manager['buildDual']({ sessionId: id } as never, 'claude', 'a', undefined, vi.fn());
    const { onSendFailed } = create.mock.calls[0]![0];
    for (const code of ['CANCELLED', 'TRANSPORT_LOST']) {
      manager['activeHandoffs'].set(id, {
        info: { state: 'preparing' }, cwd: dir, writer: runner, writerMessageId: 'current',
        jobs: { endWrapUp }, heldIds: new Set(),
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
    store.close();
  }
});

it('protects a pending receipt from ghost cleanup even without a transcript or live process', async () => {
  const { manager, dir, dual, engines, queueStore } = fixture();
  const store = new Store(join(dir, 'engine.sqlite'));
  dual['runtime'] = { store, dispose: async () => store.close() } as never;
  const msg = { messageId: 'pending', mode: 'queue', at: 2, content: [{ type: 'text', text: 'keep' }] } as const;
  try {
    engines.set(id, { engine: 'codex', accountId: 'dev' });
    queueStore.upsert(id, { id: 'pending', text: 'keep', createdAt: 2, state: 'held', heldReason: 'restart', mode: 'later' });
    const item = { ...msg, content: [...msg.content] };
    store.enqueue(id, item);
    expect(store.receipts.reserve(id, 'attempt', [item])).toBeTruthy();
    expect(() => manager.forgetSession(id)).toThrow(/未|排队/);
    expect(manager.validateAccountSwitch(id, 'new')).toMatchObject({ ok: false, code: 409 });
    await expect(manager.switchSessionAccount(id, 'new')).resolves.toMatchObject({ ok: false, code: 409 });
    expect(engines.get(id).engine).toBe('codex');
    expect(queueStore.read(id)).toHaveLength(1);
    expect(store.receipts.hasPending(id)).toBe(true);
  } finally { await manager.shutdown(); await dual.dispose(); }
});

it.each(['idle', 'replaced', 'running', 'queued', 'other-work'] as const)(
  'releases only its own unused temporary source after native fork fails: %s', async mode => {
    const { manager, dir, dual, engines } = fixture(true);
    const store = new Store(join(dir, 'engine.sqlite'));
    vi.spyOn(dual, 'queue', 'get').mockReturnValue(new ApplicationQueue(store));
    engines.set(id, { engine: 'codex', accountId: 'dev', nativeId: 'test-source' });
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
      store.close();
    }
  },
);

it('keeps the store available until an admitted permanent deletion has released its group', async () => {
  const { manager, dir, dual } = fixture();
  const store = new Store(join(dir, 'engine.sqlite'));
  dual['runtime'] = { store, dispose: async () => store.close() } as never;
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
  const { manager, dir, dual } = fixture();
  const store = new Store(join(dir, 'engine.sqlite'));
  dual['runtime'] = { store, dispose: async () => store.close() } as never;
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
  const { manager, dir, dual, engines, dots, state } = fixture();
  const store = new Store(join(dir, 'engine.sqlite'));
  dual['runtime'] = { store, dispose: async () => store.close() } as never;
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
      store.save({ sessionId, engine: 'codex', cwd: dir } as never);
      state.state.deleted[sessionId] = { cwd: dir, title: 'test', deletedAt: 1 };
    }
    manager['activeAccountSwitches'].set(other, {} as never);
    await expect(trash.purge(other, locate, forgotten)).rejects.toMatchObject({ status: 409 });
    expect(trash.isDeleted(other)).toBe(true);
    expect(forgotten).not.toHaveBeenCalled();
    manager['runners'].set(id, idle as never);
    const purging = trash.purge(id, locate, forgotten);
    await new Promise<void>(done => setImmediate(done));
    expect(idle.shutdown).toHaveBeenCalledTimes(1);
    expect(() => manager['sendInternal'](id, dir, 'racing', config)).toThrow(/删除/);
    expect(store.get(id)).toBeDefined();
    expect(forgotten).not.toHaveBeenCalled();
    idle.exited = true;
    complete();
    await purging;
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
  const { dual, manager } = fixture();
  const dispose = vi.fn(async () => {});
  dual['runtime'] = { dispose } as never;
  const error = new Error('old owner not closed');
  const prior = { shutdown: vi.fn(), whenClosed: () => Promise.reject(error), alive: false, exited: false };
  dual['owners'].set(id, prior as never);
  try {
    const next = dual.create({
      engine: 'claude', accountId: 'dev',
      init: { sessionId: id, cwd: '.', config, hooks: { onStatus: vi.fn(), onExit: vi.fn() } },
    } as never);
    next.shutdown();
    await next.whenClosed();
    await expect(dual.dispose()).rejects.toMatchObject({ errors: [error] });
    expect(dispose).toHaveBeenCalledTimes(1);
  } finally { await manager.shutdown(); }
});

it('waits for the other owner, runs cleanup once and preserves a close error', async () => {
  const { dual, manager } = fixture();
  const dispose = vi.fn(async () => {});
  dual['runtime'] = { dispose } as never;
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

it('coalesces overlapping V2 retry polls and skips cancelled work across an I/O yield', async () => {
  const { manager, dir, dual, stops } = fixture();
  try {
    const other = '33333333-3333-4333-8333-333333333333';
    const now = Date.now();
    for (const sid of [id, other]) stops.set(sid, {
      kind: 'transient', reason: 'test', cwd: dir, attempts: 0, state: 'waiting', at: now - 2000, retryAt: now - 1000,
    });
    const attempted: string[] = [];
    manager['executeRetry'] = async sid => { attempted.push(sid); return { ok: true }; };
    const first = manager.pollRetries();
    const second = manager.pollRetries();
    expect(attempted).toEqual([]);
    stops.clear(id);
    await Promise.all([first, second]);
    expect(attempted).toEqual([other]);
    const third = manager.pollRetries();
    await manager.shutdown();
    await third;
    expect(attempted).toEqual([other]);
  } finally {
    await manager.shutdown();
    await dual.dispose();
  }
});
