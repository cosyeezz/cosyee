import { expect, it, vi } from 'vitest';
import type { ContextForkHost, ContextForkSource } from '../../engine/runtime/contextFork.js';
import { createNotesFork, type NotesForkIO } from './notesFork.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function fixture() {
  const source = { sessionId: 'S1', turnId: 'T1', segmentId: 'B1', generation: 3,
    requestId: 'fork', attemptId: 'attempt', contextRef: 'point' };
  const request = { sessionId: 'S1', turnId: 'T1', bindingId: 'B1', generation: 3, contextRef: 'point',
    requestId: 'fork', attemptId: 'attempt' };
  const snapshot = { request, text: 'A', endBytes: 1, version: 'v1', boundary: null, details: [] };
  const job = { source, snapshot, tail: 'prepared tail', timeoutMs: 5000 };
  const started = deferred<ContextForkHost>();
  const reply = deferred<string>();
  const send = vi.fn(async (_: string, host: ContextForkHost) => { started.resolve(host); return reply.promise; });
  const release = vi.fn();
  const onUsage = vi.fn();
  const commitCandidate = vi.fn<NotesForkIO['commitCandidate']>(async (snap, _, check) => check(snap.request)
    ? { status: 'committed', version: 'v2', assigned: [] } : { status: 'denied' });
  const reconcile = vi.fn<NotesForkIO['reconcile']>(async (_, receipt) =>
    receipt?.publication === 'committed' ? 'committed' : 'unknown');
  const register = vi.fn<NotesForkIO['register']>(async () => 'registered');
  const prepare = vi.fn<NotesForkIO['prepare']>(async () => 'skipped').mockResolvedValueOnce(job);
  const io: NotesForkIO = {
    prepare, register, guard: () => true, reconcile, commitCandidate,
    parse: () => ({ lines: [{ text: 'A' }], details: [], gaps: [] }),
    runtime: { authorize: () => true, onUsage,
      acquire: (s: ContextForkSource) => ({ mode: 'same-point-isolated-text', source: s, send, release }) },
  };
  return { ...createNotesFork(io), io, job, send, reply, started, onUsage, release, register, prepare, reconcile, commitCandidate };
}

it.each(['tool_call', 'approval', 'native', 'side_effect'] as const)('驱动 %s 拒绝后不解析、不发布', async kind => {
  const f = fixture();
  const parse = vi.spyOn(f.io, 'parse');
  const pending = f.signal('S1');
  const host = await f.started.promise;
  host.event({ kind });
  expect(host.signal.aborted).toBe(true);
  f.reply.resolve('ignored');
  await expect(pending).resolves.toBe('unknown');
  expect(f.reconcile).toHaveBeenCalledWith('S1', { source: f.job.source, execution: 'denied' });
  expect(parse).not.toHaveBeenCalled();
  expect(f.commitCandidate).not.toHaveBeenCalled();
});

it('同 S1 共享一项；登记落盘前不发送，完成后只重查未覆盖增量', async () => {
  const f = fixture();
  const registered = deferred<'registered'>();
  const entered = deferred<void>();
  f.register.mockImplementationOnce(() => { entered.resolve(); return registered.promise; });
  const done = f.signal('S1');
  await entered.promise;
  expect(f.register).toHaveBeenCalledWith(f.job.source);
  expect(f.send).not.toHaveBeenCalled();
  registered.resolve('registered');
  await f.started.promise;
  expect(f.signal('S1')).toBe(done);
  expect(f.signal('S1')).toBe(done);
  expect(f.prepare).toHaveBeenCalledTimes(1);
  f.reply.resolve('candidate');
  await expect(done).resolves.toBe('committed');
  expect(f.prepare).toHaveBeenCalledTimes(2);
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(f.send).toHaveBeenCalledWith(f.job.tail, expect.anything());
  expect(f.commitCandidate).toHaveBeenCalledTimes(1);
  expect(f.reconcile).toHaveBeenCalledWith('S1', { source: f.job.source, execution: 'ok', publication: 'committed' });
});

it('无策略、无能力、跨原件或业务轮及绑定证据不一致，零登记零发送', async () => {
  for (const field of ['sessionId', 'turnId', 'bindingId', 'contextRef', 'requestId', 'attemptId'] as const) {
    const f = fixture();
    f.job.snapshot.request[field] = 'other';
    await expect(f.signal('S1')).resolves.toBe('restricted');
    expect(f.register).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  }
  const stale = fixture();
  stale.job.snapshot.request.generation++;
  await expect(stale.signal('S1')).resolves.toBe('restricted');
  expect(stale.register).not.toHaveBeenCalled();
  const f = fixture();
  f.io.prepare = async () => 'skipped';
  await expect(f.signal('S1')).resolves.toBe('skipped');
  f.io.runtime = undefined;
  await expect(f.signal('S1')).resolves.toBe('restricted');
  expect(f.register).not.toHaveBeenCalled();
});

it.each(['pending', 'unknown', 'throw', 'revoked'] as const)('登记 %s 后只对账，不发送', async state => {
  const f = fixture();
  f.register.mockImplementationOnce(async () => {
    if (state === 'throw') throw new Error('lost receipt');
    if (state !== 'revoked') return state;
    f.io.guard = () => false;
    return 'registered';
  });
  await expect(f.signal('S1')).resolves.toBe('unknown');
  expect(f.reconcile).toHaveBeenCalledTimes(1);
  expect(f.send).not.toHaveBeenCalled();
  expect(f.commitCandidate).not.toHaveBeenCalled();
});

it.each(['cancel', 'denied', 'failed'] as const)('%s 后迟到计量仍归原轮，未决登记拦截下一次', async state => {
  const f = fixture();
  const done = f.signal('S1');
  const host = await f.started.promise;
  f.signal('S1');
  if (state === 'cancel') f.cancel('S1');
  else if (state === 'denied') expect(host.allow('write')).toBe(false);
  else f.reply.reject(new Error('failed'));
  await expect(done).resolves.toBe('unknown');
  const usage = { requestId: 'actual', at: 1, input: 3, output: 1, cacheRead: null, cacheWrite: null };
  host.usage(usage);
  expect(f.onUsage).toHaveBeenCalledWith(f.job.source, usage);
  expect(f.release).toHaveBeenCalledTimes(1);
  expect(f.prepare).toHaveBeenCalledTimes(1);
  f.prepare.mockResolvedValueOnce(f.job);
  f.register.mockResolvedValueOnce('pending');
  await expect(f.signal('S1')).resolves.toBe('unknown');
  expect(f.reconcile).toHaveBeenCalledTimes(2);
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(f.commitCandidate).not.toHaveBeenCalled();
});

it('S1 挂起不占用其他原件，超时走对账，对账不可用不自动重发', async () => {
  vi.useFakeTimers();
  try {
    const f = fixture();
    f.reconcile.mockRejectedValueOnce(new Error('unavailable'));
    const done = f.signal('S1');
    const host = await f.started.promise;
    await expect(f.signal('S2')).resolves.toBe('skipped');
    f.signal('S1');
    vi.advanceTimersByTime(f.job.timeoutMs);
    await expect(done).resolves.toBe('unknown');
    expect(host.signal.aborted).toBe(true);
    expect(f.reconcile).toHaveBeenCalledWith('S1', { source: f.job.source, execution: 'timeout' });
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.prepare).toHaveBeenCalledTimes(2);
    expect(f.commitCandidate).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it('换绑后丢弃迟到候选，事务内复核也不能恢复旧权限', async () => {
  for (const duringCommit of [false, true]) {
    const f = fixture();
    const done = f.signal('S1');
    await f.started.promise;
    if (duringCommit) f.commitCandidate.mockImplementationOnce(async (snap, _, check) => {
      f.io.guard = () => false;
      return { status: check(snap.request) ? 'unknown' : 'denied' };
    });
    else f.io.guard = () => false;
    f.reply.resolve('candidate');
    await expect(done).resolves.toBe('unknown');
    expect(f.commitCandidate).toHaveBeenCalledTimes(duringCommit ? 1 : 0);
    expect(f.reconcile.mock.calls[0]?.[1]?.publication).toBe(duringCommit ? 'denied' : undefined);
  }
});

it.each(['pending', 'unknown', 'prepare', 'register'] as const)('%s 未确认归属，不能借旧登记的 committed', async window => {
  const f = fixture();
  if (window === 'prepare') f.io.prepare = async () => { throw new Error('prepare'); };
  else if (window === 'register') f.register.mockRejectedValueOnce(new Error('register'));
  else f.register.mockResolvedValueOnce(window);
  f.reconcile.mockResolvedValueOnce('committed');
  await expect(f.signal('S1')).resolves.toBe('unknown');
  expect(f.send).not.toHaveBeenCalled();
  expect(f.commitCandidate).not.toHaveBeenCalled();
  if (window === 'pending') expect(f.reconcile).toHaveBeenCalledWith('S1', undefined);
  if (window === 'prepare') expect(f.reconcile).not.toHaveBeenCalled();
});

it.each(['revoke', 'throw', 'generation', 'contextRef'] as const)('acquire 窗口 %s 复核失败，归还句柄并按原身份对账', async change => {
  const f = fixture();
  const runtime = f.io.runtime!;
  const acquire = runtime.acquire;
  runtime.acquire = source => {
    const lease = acquire(source);
    if (change === 'generation') f.job.snapshot.request.generation++;
    else if (change === 'contextRef') f.job.snapshot.request.contextRef = 'later';
    else if (change === 'throw') f.io.guard = () => { throw new Error('guard'); };
    else f.io.guard = () => false;
    return lease;
  };
  await expect(f.signal('S1')).resolves.toBe('unknown');
  expect(f.send).not.toHaveBeenCalled();
  expect(f.release).toHaveBeenCalledTimes(1);
  expect(f.reconcile).toHaveBeenCalledWith('S1', { source: f.job.source, execution: 'restricted' });
});

it('发布事务不能借其他代次或分叉点的身份', async () => {
  const f = fixture();
  const checked: boolean[] = [];
  f.commitCandidate.mockImplementationOnce(async ({ request }, _, guard) => {
    checked.push(guard({ ...request, generation: request.generation + 1 }), guard({ ...request, contextRef: 'later' }));
    return { status: 'denied' };
  });
  f.reply.resolve('candidate');
  await expect(f.signal('S1')).resolves.toBe('unknown');
  expect(checked).toEqual([false, false]);
});

it('落账失败不能交候选，历史未知占位由持久登记继续拦截', async () => {
  const f = fixture();
  f.onUsage.mockRejectedValueOnce(new Error('ledger'));
  const done = f.signal('S1');
  const host = await f.started.promise;
  host.usage({ requestId: 'wire', at: 1, input: 1, output: 2, cacheRead: null, cacheWrite: null });
  f.reply.resolve('ignored');
  await expect(done).resolves.toBe('unknown');
  expect(f.reconcile).toHaveBeenCalledWith('S1', { source: f.job.source, execution: 'unknown' });
  f.prepare.mockResolvedValueOnce(f.job);
  f.register.mockResolvedValueOnce('pending');
  await expect(f.signal('S1')).resolves.toBe('unknown');
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(f.commitCandidate).not.toHaveBeenCalled();
});

it('发布回执丢失按原登记查凭据，不再应用候选', async () => {
  const f = fixture();
  f.commitCandidate.mockRejectedValueOnce(new Error('lost receipt'));
  f.reconcile.mockResolvedValueOnce('committed');
  f.reply.resolve('candidate');
  await expect(f.signal('S1')).resolves.toBe('committed');
  expect(f.reconcile).toHaveBeenCalledWith('S1', { source: f.job.source, execution: 'ok' });
  expect(f.commitCandidate).toHaveBeenCalledTimes(1);
  expect(f.send).toHaveBeenCalledTimes(1);
});
