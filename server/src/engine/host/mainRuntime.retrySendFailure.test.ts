import { expect, it, vi } from 'vitest';
import type { StopInfo } from '@cosyee/shared';
import type { InternalJob, JobCtx } from '../../scheduler/index.js';
import { fault } from '../contract.js';
import { fixture } from '../runtime/fake-adapter.js';
import { MainRuntime } from './mainRuntime.js';

const now = 4_000_000_000_000;
const waiting: StopInfo = {
  kind: 'transient', state: 'waiting', reason: '超时', attempts: 1, at: now - 200, retryAt: now - 100, cwd: '/work',
};

it.each([
  { error: new Error('send rejected'), reason: '恢复执行失败' },
  { error: fault('ENGINE_UNAVAILABLE', '引擎不可用'), reason: '引擎不可用' },
])('到期重试先写 retrying，发送被拒后写 stopped（$reason），同一会话重新排期后可再发', async ({ error, reason }) => {
  const f = fixture();
  const { registry } = f;
  const { store } = registry;
  const jobs = new Map<string, InternalJob>();
  const poll = async () => { await jobs.get('engine.retryPoll')!.run({} as JobCtx); };
  const onChange = vi.fn(), onError = vi.fn(), cwdOf = vi.fn(() => waiting.cwd);
  const runtime = new MainRuntime({
    registry, now: () => now, onChange, onError, cwdOf,
    scheduler: {
      register(job) { jobs.set(job.id, job); },
      unregister: id => jobs.delete(id), upsertKeyed: vi.fn(),
    },
    canResume: () => true, schedule: vi.fn(), markUnread: vi.fn(), stopDelivery: vi.fn(),
    shuttingDown: () => false, draining: () => false, holding: () => false,
    hasBackground: () => false, hasRunningDelegateJobs: () => false,
    isQuotaCompactActive: () => false, isHostCompacting: () => false,
  });
  const { mains, stops } = runtime;
  const snapshot = () => structuredClone({
    mirror: mains.peek('s')?.stop, stop: stops.get('s'), row: store.readStop('s'),
  });
  try {
    store.save({ sessionId: 's', kind: 'chat', account: { machine: registry.machine, type: f.type, accountId: 'a' },
      cwd: '/work', model: 'one', revision: 0, createdAt: 1, lastActiveAt: 1 });
    stops.set('s', waiting);
    await runtime.start();
    const session = await registry.session('s');
    let beforeSend: ReturnType<typeof snapshot> | undefined;
    const send = vi.spyOn(session, 'send').mockImplementationOnce(async () => {
      beforeSend = snapshot();
      throw error;
    });

    await poll();
    const retrying = { ...waiting, state: 'retrying', attempts: 2, at: now };
    const stopped = { ...waiting, state: 'stopped', reason };
    expect(beforeSend).toEqual({ mirror: retrying, stop: retrying, row: retrying });
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0]).toMatchObject({
      source: 'system', content: [{ text: expect.stringContaining('【自动重试】') }],
    });
    expect(f.requests).toHaveLength(0);
    expect(snapshot()).toEqual({ mirror: stopped, stop: stopped, row: stopped });
    expect(onChange.mock.calls).toEqual([['s', waiting], ['s', retrying], ['s', stopped]]);
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0][0]).toBe('s');
    expect(onError.mock.calls[0][1]).toBe(error);
    const poller = runtime['poller']!;
    expect(poller['retrying'].size).toBe(0);
    expect(poller['polling']).toBe(false);
    expect(runtime['running'].size).toBe(0);

    // MainSession.retry(true) 也会过滤 stopped，单看发送次数无法发现轮询器误派发。
    expect(cwdOf).toHaveBeenCalledWith('s');
    cwdOf.mockClear();
    await poll();
    expect(cwdOf).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
    expect(snapshot()).toEqual({ mirror: stopped, stop: stopped, row: stopped });

    stops.set('s', waiting);
    await poll();
    expect(send).toHaveBeenCalledTimes(2);
    expect(f.requests).toHaveLength(1);
    expect(onError).toHaveBeenCalledOnce();
  } finally {
    vi.restoreAllMocks();
    await runtime.dispose();
  }
});
