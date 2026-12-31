import { expect, it, vi } from 'vitest';
import type { StopInfo } from '@cosyee/shared';
import { createV2MainEngine, type LocalMainEngine } from '../../engine/host/mainEngine.js';
import { CONFIG, crashFixture } from '../../engine/host/crashFixture.js';
import { seedBlockedHead } from '../../engine/testing/blockedHead.js';
import { StopStore } from '../../stops.js';
import { Retry, retryPromptText } from './retry.js';

const id = '22222222-2222-4222-8222-222222222222';
const failed = { kind: 'rate_limit', reason: '本次失败' } as const;
const other: StopInfo = { kind: 'fatal', state: 'stopped', reason: '另一条记录', attempts: 0, at: 2 };

it.each(['入口改期', '人工未决', '预留前替换未撤登记'])('手动重试遇到%s：不误报送达、不覆盖停止记录', async mode => {
  const f = crashFixture('claude');
  try {
    const h = f.boot(undefined, { manualMailbox: true });
    h.bindAccount(id, 'a');
    await h.mainMailbox.start();
    h.sessionStore.setConfig(id, CONFIG);
    const { manager, stops } = h;
    const box = h.dual.local.mailbox;
    const original = { ...other, cwd: h.cwd };
    stops.set(id, original);
    if (mode === '人工未决') {
      h.store.save({ sessionId: id, kind: 'chat', cwd: h.cwd, model: CONFIG.model, revision: 0, createdAt: 1, lastActiveAt: 1,
        account: { type: 'claude', machine: 'local', accountId: 'a' } });
      stops.set(id, { ...original, undelivered: seedBlockedHead(h.store, id) });
      vi.spyOn(h.dual.local, 'evidence').mockResolvedValue('present');
      expect(box.hasBlockedDelivery(id)).toBe(true);
      expect(await manager.coordinator.retry.now(id)).toEqual({ ok: true });
    } else if (mode === '入口改期') {
      let release!: () => void;
      manager['replacingRunner'].set(id, new Promise<void>(resolve => { release = resolve; }));
      const task = manager.coordinator.retry.now(id);
      const updated = { ...original, at: 3, retryAt: 999 };
      stops.set(id, updated);
      manager['replacingRunner'].delete(id);
      release();
      expect(await task).toEqual({ ok: false, error: '停止记录已变更' });
      expect(h.stop).toEqual(updated);
    } else {
      const deliver = box.deliverSystemHead.bind(box);
      vi.spyOn(box, 'deliverSystemHead').mockImplementationOnce((sid, item, options) => deliver(sid, item, {
        ...options, prepare: async () => {
          const prepared = await options.prepare();
          manager['replacingRunner'].set(id, Promise.resolve());
          return prepared;
        },
      }));
      const result = await manager.coordinator.retry.now(id);
      manager['replacingRunner'].delete(id);
      expect(result).toEqual({ ok: false, error: '会话状态已变更，重试未发送' });
      expect(h.stop).toEqual(original);
    }
    expect(box.hasBlockedDelivery(id)).toBe(false);
    expect(f.received()).toEqual([]);
  } finally { await f.dispose(); }
});

it.each(['手动', '自动'])('并发重试%s允许后台子代理，自动未取得账号名额时不扣次数', async mode => {
  const f = crashFixture('claude');
  try {
    const h = f.boot(undefined, { manualMailbox: true });
    h.bindAccount(id, 'a');
    await h.mainMailbox.start();
    h.sessionStore.setConfig(id, CONFIG);
    const retry = h.manager.coordinator.retry;
    const gate = vi.spyOn(retry['concurrencyGate'], 'tryAcquire').mockReturnValueOnce(false).mockReturnValue(true);
    const original: StopInfo = { ...other, kind: 'concurrency', state: 'waiting', retryAt: 3, cwd: h.cwd };
    h.stops.set(id, original);
    h.dots.setBackground(id, 1, 'delegate');
    if (mode === '自动') {
      await retry.poll();
      expect(gate).toHaveBeenCalledWith('a', expect.any(Number));
      expect(h.stop).toEqual(original);
      await retry.poll();
    } else {
      expect(await retry.now(id)).toEqual({ ok: true });
      expect(gate).not.toHaveBeenCalled();
    }
    expect(retryPromptText('concurrency')).toContain('并发');
    expect(h.stop).toMatchObject({ state: 'retrying', attempts: 1 });
  } finally { await f.dispose(); }
});

it.each([
  ['concurrency', '【重试】上一次请求因并发请求数达到上限而中断。请从中断处继续，不要重复已完成的步骤。'],
  ['rate_limit', '【自动重试】上一次请求因额度用尽中断，现已恢复。请从中断处继续，不要重复已完成的步骤。'],
  ['transient', '【自动重试】上一次请求因网络或服务异常中断。请从中断处继续，不要重复已完成的步骤。'],
  ['fatal', '【重试】上一次请求出错中断，请从中断处继续，不要重复已完成的步骤。'],
  ['interrupted', '【重试】上一次请求因服务重启中断，请从中断处继续，不要重复已完成的步骤。'],
] as const)('重试消息保留 %s 的完整文案', (kind, expected) => {
  expect(retryPromptText(kind)).toBe(expected);
});

function setup() {
  const stops = new StopStore({ state: { stops: {} }, save() {} } as never);
  const retry = new Retry({ stops, runners: new Map(), cwdOf: new Map(), now: () => 10 } as never,
    { account() {}, suggest() {} } as never, {} as never, {} as never, {} as never);
  return { stops, retry };
}

it('同一引擎上两次投递重叠时按先登记的一次判断，前一次释放后才轮到后一次', () => {
  const { stops, retry } = setup();
  const runner = {} as LocalMainEngine;
  const first = retry.delivery(id);
  first.bind(runner);
  stops.set(id, other);
  const second = retry.delivery(id);
  second.bind(runner);
  expect(retry.stopped(id, failed, undefined, runner)).toBeUndefined();
  expect(stops.get(id)).toMatchObject({ reason: '另一条记录' });
  first.release();
  expect(retry.stopped(id, failed, undefined, runner)).toMatchObject({ reason: '本次失败' });
  second.release();
});

it('投递途中原停止记录被清掉，本次失败仍写入，换成别的记录则不覆盖', () => {
  const { stops, retry } = setup();
  const runner = {} as LocalMainEngine;
  stops.set(id, other);
  const owner = retry.delivery(id);
  owner.bind(runner);
  stops.clear(id);
  expect(retry.stopped(id, failed, undefined, runner)).toMatchObject({ reason: '本次失败' });
  stops.set(id, other);
  expect(retry.stopped(id, failed, undefined, runner)).toBeUndefined();
  expect(stops.get(id)).toMatchObject({ reason: '另一条记录' });
  owner.release();
});

it('释放只移除自己，没登记过的释放不影响别人', () => {
  const { stops, retry } = setup();
  const runner = {} as LocalMainEngine;
  const first = retry.delivery(id);
  first.bind(runner);
  const second = retry.delivery(id);
  second.bind(runner);
  retry.delivery(id).release();
  second.release();
  stops.set(id, other);
  expect(retry.stopped(id, failed, undefined, runner)).toBeUndefined();
  first.release();
  expect(retry.stopped(id, failed, undefined, runner)).toMatchObject({ reason: '本次失败' });
});

it.each(['准备投递', '直接发送'])('%s先执行：打开引擎前登记自己，排队的不提前登记，失败后都释放', async mode => {
  const { retry } = setup();
  const trace: string[] = [];
  const track = (name: string) => {
    const owner = retry.delivery(id);
    return {
      held: owner.held,
      bind(runner: object) { trace.push(`登记${name}`); owner.bind(runner); },
      release() { trace.push(`释放${name}`); owner.release(); },
    };
  };
  const main = createV2MainEngine({
    engine: 'claude', accountId: 'a', nativeId: () => undefined,
    init: { sessionId: id, cwd: import.meta.dirname, config: {}, hooks: new Proxy({}, { get: () => () => {} }) },
    sendStop: () => track('发送'), onSendFailed: vi.fn(),
    open: async () => { trace.push('打开'); throw new Error('打开失败'); },
  } as never);
  const owner = track('准备');
  const prepare = () => main.prepareMainDelivery({} as never, undefined, false, () => true, () => owner.bind(main)).finally(owner.release);
  const send = () => main.send('整理', {} as never, undefined, 'next', undefined, 'system');
  const jobs = mode === '准备投递' ? [prepare(), send()] : [send(), prepare()];
  await Promise.allSettled(jobs);
  const name = mode === '准备投递' ? '准备' : '发送';
  expect(trace.slice(0, 2)).toEqual([`登记${name}`, '打开']);
  await expect.poll(() => trace.filter(x => x.startsWith('释放')).sort()).toEqual(['释放准备', '释放发送'].sort());
  expect(retry['deliveries'].get(main) ?? []).toEqual([]);
});
