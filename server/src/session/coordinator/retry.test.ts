import { expect, it, vi } from 'vitest';
import type { StopInfo } from '@cosyee/shared';
import { createV2MainEngine, type LocalMainEngine } from '../../engine/host/mainEngine.js';
import { StopStore } from '../../stops.js';
import { Retry } from './retry.js';

const id = '22222222-2222-4222-8222-222222222222';
const failed = { kind: 'rate_limit', reason: '本次失败' } as const;
const other: StopInfo = { kind: 'fatal', state: 'stopped', reason: '另一条记录', attempts: 0, at: 2 };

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
  const send = () => main.inject('整理', {} as never);
  const jobs = mode === '准备投递' ? [prepare(), send()] : [send(), prepare()];
  await Promise.allSettled(jobs);
  const name = mode === '准备投递' ? '准备' : '发送';
  expect(trace.slice(0, 2)).toEqual([`登记${name}`, '打开']);
  expect(trace.filter(x => x.startsWith('释放')).sort()).toEqual(['释放准备', '释放发送'].sort());
  expect(retry['deliveries'].get(main) ?? []).toEqual([]);
});
