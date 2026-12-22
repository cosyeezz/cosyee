import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { StopInfo } from '@cosyee/shared';
import type { InternalJob, JobCtx } from '../../scheduler/index.js';
import { EngineFault } from '../contract.js';
import { fixture } from '../runtime/fake-adapter.js';
import { MainRuntime } from './mainRuntime.js';

const now = 4_000_000_000_000;
const waiting: StopInfo = {
  kind: 'rate_limit', state: 'waiting', reason: '限流', account: 'a', attempts: 2,
  at: now - 200, retryAt: now - 100,
};

function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

afterEach(() => { vi.restoreAllMocks(); });

async function setup() {
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const f = fixture(true, { database: join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite') });
  const { registry, adapter } = f;
  const jobs = new Map<string, InternalJob>();
  const errors: string[] = [], observers: string[] = [], prompts: string[] = [];
  const code = (error: unknown) => error instanceof EngineFault ? error.code : String(error);
  const runtime = new MainRuntime({
    registry, now: () => now, onError: (_, error) => { errors.push(code(error)); },
    optionsFor: () => ({ onError: error => { observers.push(code(error)); } }),
    scheduler: {
      register(job) { jobs.set(job.id, job); },
      unregister: id => jobs.delete(id), upsertKeyed: vi.fn(),
    },
    canResume: () => true, markUnread: vi.fn(), schedule: vi.fn(), stopDelivery: vi.fn(),
    shuttingDown: () => false, draining: () => false, holding: () => false,
    hasBackground: () => false, hasRunningDelegateJobs: () => false,
    isQuotaCompactActive: () => false, isHostCompacting: () => false,
  });
  const { mains, stops } = runtime;
  const poll = async () => { await jobs.get('engine.retryPoll')!.run({} as JobCtx); };
  const create = adapter.createDriver;
  vi.spyOn(adapter, 'createDriver').mockImplementation(async ctx => {
    const driver = await create(ctx);
    const start = driver.start;
    driver.start = async (spec, emit) => {
      const live = await start(spec, emit);
      const prompt = live.prompt;
      live.prompt = async request => {
        prompts.push(spec.account.accountId);
        await prompt(request);
      };
      return live;
    };
    return driver;
  });
  const open = async () => (await registry.get(f.type)).open({
    sessionId: 's', kind: 'chat', cwd: '/work', model: 'one',
  });
  const old = await open();
  stops.set('s', waiting);
  await runtime.start();
  const list = adapter.accounts;
  const accounts = vi.spyOn(adapter, 'accounts');
  function pause() {
    const entered = latch(), hold = latch();
    accounts.mockImplementationOnce(async () => {
      entered.release();
      await hold.wait;
      return list();
    });
    return { entered: entered.wait, release: hold.release };
  }
  return { f, runtime, old, mains, registry, stops, code, open, pause, poll, errors, observers, prompts };
}

it.each(['保留句柄', '仅冷记录'])('同 id 同账号重建，旧 resume 在轮询查账号时返回，%s', async mode => {
  const h = await setup();
  const { f, runtime, old, mains, registry, stops, poll } = h;
  try {
    const first = h.pause();
    const pending = mains.resume('s').then(main => main.session === old ? 'old' : 'other', h.code);
    let result, before, work;
    try {
      await first.entered;
      await old.remove();
      const next = await h.open();
      expect((await next.info()).createdAt).toBe(now);
      stops.set('s', waiting);
      if (mode === '仅冷记录') {
        await f.disposeEngine();
        f.registerEngine();
        expect(registry.peekLocal('s')).toBeUndefined();
      }
      const second = h.pause();
      work = poll();
      try {
        await second.entered;
        first.release();
        result = await pending;
        before = mains.peek('s')?.session === old;
        expect(stops.get('s')).toEqual(waiting);
        expect(h.prompts).toEqual([]);
      } finally { second.release(); }
    } finally { first.release(); }
    await work;
    const snapshot = () => ({ errors: h.errors.splice(0), requests: f.requests.length });
    const rounds = [snapshot()];
    await poll();
    rounds.push(snapshot());
    await poll();
    rounds.push(snapshot());
    expect({ result, before, rounds, observers: h.observers }).toEqual({
      result: 'SESSION_CLOSED', before: false,
      rounds: Array(3).fill({ errors: [], requests: 1 }), observers: [],
    });
    expect(h.prompts).toEqual(['a']);
    expect(f.lastRequest()?.messages).toMatchObject([{ source: 'system' }]);
    expect(registry.peekLocal('s')).toBeDefined();
    expect(mains.peek('s')?.session).toBe(registry.peekLocal('s'));
    expect(stops.get('s')).toBeNull();
    expect(registry.store.pending('s')).toEqual([]);
  } finally { await runtime.dispose(); }
});

it('先订阅再注销重注册，首轮不被旧句柄的判忙拦住', async () => {
  const { f, runtime, old, mains, registry, poll, errors, observers, prompts } = await setup();
  try {
    const previous = await mains.observe('s');
    await f.disposeEngine();
    f.registerEngine();
    expect(registry.peekLocal('s')).toBeUndefined();
    await poll();
    await poll();
    expect(prompts).toEqual(['a']);
    expect(f.requests).toHaveLength(1);
    expect(mains.peek('s')?.session === old).toBe(false);
    expect(mains.peek('s')?.session === registry.peekLocal('s')).toBe(true);
    expect(await previous.retry()).toBe(false);
    expect(errors).toEqual([]);
    expect(observers).toEqual([]);
  } finally { await runtime.dispose(); }
});

it('旧观察者和迟到的 resume 均不能接管新排期，新观察者可直接手动重试', async () => {
  const h = await setup();
  const { f, runtime, old, mains, stops, poll } = h;
  const changes = vi.fn();
  const off = stops.onChange(changes, 's');
  const gate = h.pause();
  try {
    const previous = await mains.observe('s');
    const pending = mains.resume('s').then(() => 'ok', h.code);
    await gate.entered;
    await old.remove();
    const next = await h.open();
    stops.set('s', waiting);
    const active = await mains.observe('s');
    const staleSend = vi.spyOn(old, 'send'), currentSend = vi.spyOn(next, 'send');
    gate.release();
    expect(await pending).toBe('SESSION_CLOSED');
    expect(await previous.retry()).toBe(false);
    expect(staleSend).not.toHaveBeenCalled();
    expect(currentSend).not.toHaveBeenCalled();
    expect(changes.mock.calls).toEqual([['s', waiting]]);
    expect(active.session === next).toBe(true);
    expect(active.binding.info.epoch).toBe((await next.info()).epoch);
    expect(await active.retry()).toBe(true);
    await poll();
    expect(currentSend).toHaveBeenCalledOnce();
    expect(h.prompts).toEqual(['a']);
    expect(f.requests).toHaveLength(1);
    expect(stops.get('s')).toBeNull();
    expect(h.errors).toEqual([]);
    expect(h.observers).toEqual([]);
  } finally {
    gate.release();
    off();
    await runtime.dispose();
  }
});

// 独立验证宿主的两道终端防线。这里故意让交付点收到错配实例，不作为公开路径可达的证据。
it('手动 retry 在取得 main 后遇到外来同名句柄，写 retrying 前退出且不回落发送', async () => {
  const h = await setup();
  const other = await setup();
  try {
    const main = await h.mains.observe('s');
    const write = vi.spyOn(h.registry.store, 'writeStop');
    const fallback = vi.spyOn(main, 'send');
    const localSend = vi.spyOn(h.old, 'send'), foreignSend = vi.spyOn(other.old, 'send');
    const misplaced = vi.spyOn(main, 'session', 'get').mockReturnValue(other.old);
    try { expect(await main.retry()).toBe(false); }
    finally { misplaced.mockRestore(); }
    expect(write).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    expect(localSend).not.toHaveBeenCalled();
    expect(foreignSend).not.toHaveBeenCalled();
    for (const item of [h, other]) {
      expect(item.stops.get('s')).toStrictEqual(waiting);
      expect(item.registry.store.pending('s')).toEqual([]);
      expect(item.f.requests).toHaveLength(0);
      expect(item.errors).toEqual([]);
    }
    expect(await main.retry()).toBe(true);
    expect(h.prompts).toEqual(['a']);
    expect(other.prompts).toEqual([]);
  } finally { await other.runtime.dispose(); await h.runtime.dispose(); }
});

it('轮询投前实例复核拒绝已撤下的观察者，下一轮仍能交给新实例', async () => {
  const h = await setup();
  try {
    const previous = await h.mains.observe('s');
    await h.old.remove();
    const next = await h.open();
    h.stops.set('s', waiting);
    const active = await h.mains.observe('s');
    const retry = vi.spyOn(previous, 'retry');
    const write = vi.spyOn(h.registry.store, 'writeStop');
    const erase = vi.spyOn(h.registry.store, 'deleteStop');
    const send = vi.spyOn(next, 'send');
    const resume = vi.spyOn(h.mains, 'resume').mockResolvedValueOnce(previous);
    await h.poll();
    expect(resume).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(erase).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(h.f.requests).toHaveLength(0);
    expect(h.stops.get('s')).toStrictEqual(waiting);
    expect(h.mains.peek('s') === active).toBe(true);
    await h.poll();
    await h.poll();
    expect(retry).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
    expect(h.f.requests).toHaveLength(1);
    expect(h.stops.get('s')).toBeNull();
    expect(h.errors).toEqual([]);
    expect(h.observers).toEqual([]);
  } finally { await h.runtime.dispose(); }
});
