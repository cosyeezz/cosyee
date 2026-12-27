import { setImmediate as drain } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import type { EventCursor } from '@cosyee/shared';
import { deliveryFixture, delta } from '../runtime/deliveryPerformanceFixture.js';
import { EngineSocketBridge, type BridgeClient, type BridgeMsg } from './bridge.js';
import { MainSessions } from './main.js';

const bridges = new Set<EngineSocketBridge>();
afterEach(() => {
  vi.restoreAllMocks();
  for (const bridge of bridges) bridge.dispose();
  bridges.clear();
});

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function page(onSend?: (msg: BridgeMsg) => void) {
  const frames: BridgeMsg[] = [];
  const client: BridgeClient = { send(msg) { frames.push(msg); onSend?.(msg); } };
  return { frames, client };
}

async function setup(eventLimit?: number) {
  let revision = 0;
  const f = deliveryFixture({ eventLimit });
  const sessions = new MainSessions(f.registry, () => ({ decisions: {
    snapshot: () => ({ items: [], archived: revision }),
    takeCompactRequest: () => null, markCompacted() {},
  } }));
  f.beforeClose.push(() => sessions.dispose());
  async function open(id?: string) {
    const { session } = await f.open(id);
    return { session, main: await sessions.resume(session.sessionId) };
  }
  const { main, session } = await open();
  const { stream } = session;
  const onSubscribe = vi.fn<(current: typeof main, signal: AbortSignal) => void>();
  const bridge = new EngineSocketBridge(sessions, { onSubscribe });
  bridges.add(bridge);
  const sessionId = main.id;
  const publish = (n: number) => stream.publish('message', delta(String(n)));
  publish(0);
  const after = { epoch: stream.epoch, seq: stream.seq };
  await drain();
  const subscribe = (client: BridgeClient, cursor?: EventCursor) =>
    bridge.handle(client, { t: 'subscribe', sessionId, after: cursor });
  const watch = (n: number) => { revision = n; main.refreshDecisions(); };
  const decision = (archived: number): BridgeMsg => ({ t: 'decisions', sessionId, items: [], archived });
  const emit = (msg: BridgeMsg) => (main as unknown as { publish(msg: BridgeMsg): void }).publish(msg);
  const failed = (message: string): BridgeMsg => ({ t: 'error', sessionId, message });
  return { open, main, sessionId, stream, bridge, onSubscribe, after, subscribe, publish, watch, decision, emit, failed };
}

type Fixture = Awaited<ReturnType<typeof setup>>;
type Sub = {
  controller: AbortController;
  initializing: boolean;
  deferred: { length: number; bytes: number };
};

function subscriptions(f: Fixture, client: BridgeClient) {
  const { clients } = f.bridge as unknown as { clients: Map<BridgeClient, { subs: Map<string, Sub> }> };
  return Array.from(clients.get(client)?.subs.values() ?? []);
}

function listeners(f: Fixture) {
  return (f.main as unknown as { listeners: Set<unknown> }).listeners.size;
}

function lastWatch(f: Fixture) {
  return (f.bridge as unknown as { lastWatch?: { json: string } }).lastWatch;
}

function holdInfo(f: Fixture, fail = false) {
  const pause = gate();
  const original = f.main.session.info.bind(f.main.session);
  const info = vi.spyOn(f.main.session, 'info').mockImplementationOnce(async () => {
    await pause.wait;
    if (fail) throw new Error('首次水位查询失败');
    return original();
  });
  return { ...pause, info };
}

const limit = 4 * 1024 * 1024;
function sized(bytes: number, make: (text: string) => BridgeMsg) {
  const n = bytes - Buffer.byteLength(JSON.stringify(make('')));
  return make('界'.repeat(Math.floor(n / 3)) + '.'.repeat(n % 3));
}

function states(sessionId: string, n: number): BridgeMsg[] {
  return [
    { t: 'stop', sessionId, info: { kind: 'transient', state: 'waiting', attempts: 1, at: n, reason: '重试' } },
    { t: 'prompts', sessionId, items: [{ kind: 'plan', id: String(n), at: n, plan: '确认' }] },
    { t: 'delegates', sessionId, jobs: [] },
    { t: 'browser_cards', sessionId, cards: [] },
    { t: 'vault_cards', sessionId, cards: [] },
    { t: 'decisions', sessionId, items: [], archived: n },
    { t: 'mode', sessionId, permissionMode: n === 1 ? 'auto' : 'plan' },
  ];
}

it('短暂查询失败仍以重取水位补发，有效订阅排空 watch 后才接管一次', async () => {
  const f = await setup();
  const { client, frames } = page();
  const pause = holdInfo(f, true);
  const ready: number[] = [];
  f.onSubscribe.mockImplementation(() => { ready.push(frames.length); });
  try {
    await f.subscribe(client, f.after);
    f.publish(1);
    f.watch(1);
    f.publish(2);
    f.watch(2);
    expect(f.onSubscribe).not.toHaveBeenCalled();
    expect(frames).toEqual([]);
  } finally { pause.release(); }
  await drain();
  expect(pause.info).toHaveBeenCalledTimes(2);
  expect(frames).toEqual([
    ...[1, 2].map(n => ({ t: 'event', sessionId: f.sessionId, ...f.after, seq: f.after.seq + n, e: delta(String(n)) })),
    f.decision(1), f.decision(2),
  ]);
  f.publish(3);
  await drain();
  expect(frames.at(-1)).toMatchObject({ t: 'event', seq: f.after.seq + 3 });
  expect(ready).toEqual([4]);
});

it('水位持续查询失败且当前游标无增量时，用真实快照解除缓冲', async () => {
  const f = await setup();
  const { client, frames } = page();
  vi.spyOn(f.main.session, 'info').mockRejectedValue(new Error('水位不可用'));
  await f.subscribe(client, f.after);
  await drain();
  for (let n = 1; n <= 8; n++) f.watch(n);
  expect(frames.filter(m => m.t === 'decisions' && m.seq === undefined).length, '空闲 watch 应立即送达').toBe(8);
  expect(frames[0]).toMatchObject({ t: 'status', ...f.after });
  expect(frames.at(-1)).toEqual(f.decision(8));
  expect(f.onSubscribe).toHaveBeenCalledOnce();
});

it('快照已带最新纪要，不允许旧 watch 回写，缺省的 mode 和瞬态仍按序放行', async () => {
  const f = await setup();
  const { client, frames } = page();
  const events = f.main.session.events.bind(f.main.session);
  const pause = gate();
  vi.spyOn(f.main.session, 'events').mockImplementationOnce(async function* (after, options) {
    await pause.wait;
    yield* events(after, options);
  });
  const mode: BridgeMsg = { t: 'mode', sessionId: f.sessionId, permissionMode: 'auto' };
  try {
    await f.subscribe(client);
    f.watch(1);
    f.emit(mode);
    f.emit(f.failed('提示'));
    f.watch(2);
  } finally { pause.release(); }
  await drain();
  expect(frames.filter(m => m.t === 'decisions').map(m => m.archived), '纪要不能从 2 倒退为 1').not.toContain(1);
  expect(frames.filter(m => 'seq' in m && m.t === 'decisions')).toEqual([{ ...f.decision(2), ...f.after }]);
  expect(frames.filter(m => m.t === 'mode' || m.t === 'error')).toEqual([mode, f.failed('提示')]);
});

it('恰满 4096 保持原样，越界按最后写入位置合并七种状态，错误和未知帧逐条保留', async () => {
  const f = await setup();
  const { client, frames } = page();
  const pause = holdInfo(f);
  const unknown = (n: number) => ({ t: 'future.frame', sessionId: f.sessionId, n }) as unknown as BridgeMsg;
  const transient = [f.failed('甲'), unknown(1), f.failed('乙'), unknown(2)];
  const latest = states(f.sessionId, 2).reverse();
  const prefix = [...states(f.sessionId, 1), ...transient.slice(0, 2), ...latest, ...transient.slice(2)];
  const expected = [...transient.slice(0, 2), ...latest.filter(m => m.t !== 'decisions'),
    ...transient.slice(2), f.decision(3)];
  try {
    await f.subscribe(client, f.after);
    const [{ deferred }] = subscriptions(f, client);
    for (let i = prefix.length; i < 4096; i++) f.watch(0);
    prefix.forEach(f.emit);
    expect(deferred.length, '容量内不得提前合并').toBe(4096);
    f.watch(3);
    expect(deferred.length, '仅保留各状态最后一条及全部瞬态').toBe(expected.length);
    expect(deferred.bytes).toBe(expected.reduce((n, msg) => n + Buffer.byteLength(JSON.stringify(msg)), 0));
    expect(frames).toEqual([]);
  } finally { pause.release(); }
  await drain();
  expect(frames).toEqual(expected);
  const [active] = subscriptions(f, client);
  expect(active.deferred.length).toBe(0);
  expect(active.deferred.bytes).toBe(0);
  expect(active.initializing).toBe(false);
});

it('4 MiB 含 UTF-8 信封，按字节越界时优先替换同类，入队后载荷不可被改写', async () => {
  const f = await setup();
  const { client, frames } = page();
  const pause = holdInfo(f);
  const make = (plan: string): BridgeMsg => ({ t: 'prompts', sessionId: f.sessionId,
    items: [{ kind: 'plan', id: 'p', plan, at: 1 }] });
  try {
    await f.subscribe(client, f.after);
    const [{ deferred }] = subscriptions(f, client);
    f.emit(sized(limit, make));
    expect(deferred.bytes, '恰好 4 MiB 不拒收').toBe(limit);
    const next = make('新');
    f.emit(next);
    if (next.t === 'prompts') next.items.length = 0;
    expect(deferred.length).toBe(1);
    expect(deferred.bytes).toBe(Buffer.byteLength(JSON.stringify(make('新'))));
  } finally { pause.release(); }
  await drain();
  expect(frames.map(m => m.t)).toEqual(['prompts']);
  expect(frames[0]).toEqual(make('新'));
});

it('单帧超一字节只停慢订阅，另一端继续，旧 info 完成也不能触发接管或取帧', async () => {
  const f = await setup();
  const fast = page(), slow = page();
  await f.subscribe(fast.client, f.after);
  await drain();
  const pause = holdInfo(f);
  const events = vi.spyOn(f.main.session, 'events');
  try {
    await f.subscribe(slow.client, f.after);
    const [sub] = subscriptions(f, slow.client);
    f.emit(f.failed('早先的错误'));
    f.emit(sized(limit + 1, f.failed));
    f.watch(7);
    expect(slow.frames.map(m => m.t)).toEqual(['error', 'error']);
    expect(slow.frames[0]).toEqual(f.failed('早先的错误'));
    expect(slow.frames[1]).toMatchObject({ sessionId: f.sessionId, message: expect.stringMatching(/单帧超限.*重连.*全量/) });
    expect(sub.controller.signal.aborted).toBe(true);
    expect(sub.deferred.length).toBe(0);
    expect(sub.deferred.bytes).toBe(0);
    expect(subscriptions(f, slow.client)).toHaveLength(0);
    expect(listeners(f)).toBe(1);
    expect(fast.frames.at(-1)).toEqual(f.decision(7));
  } finally { pause.release(); }
  await drain();
  expect(events).not.toHaveBeenCalled();
  expect(f.onSubscribe).toHaveBeenCalledOnce();
  await f.subscribe(slow.client);
  await drain();
  expect(slow.frames[2]).toMatchObject({ t: 'status', ...f.after });
  expect(f.onSubscribe).toHaveBeenCalledTimes(2);
});

it.each(['条数', '字节'])('不可合并%s超限，限内瞬态和触发帧有序送达并通知全量重连', async kind => {
  const f = await setup();
  const { client, frames } = page();
  const pause = holdInfo(f);
  const last: BridgeMsg = { t: 'session.focus', sessionId: f.sessionId };
  const count = kind === '条数' ? 4096 : 2;
  try {
    await f.subscribe(client, f.after);
    if (kind === '条数') {
      for (let i = 0; i < count; i++) f.emit(f.failed(String(i)));
    } else {
      f.emit(sized(limit / 2, f.failed));
      f.emit(sized(limit / 2, f.failed));
    }
    expect(frames.length).toBe(0);
    f.emit(last);
    expect(frames.length).toBe(count + 2);
    expect(frames.slice(0, count).every((m, i) =>
      m.t === 'error' && (kind === '条数' ? m.message === String(i) : Buffer.byteLength(JSON.stringify(m)) === limit / 2)
    )).toBe(true);
    expect(frames.at(-2)).toEqual(last);
    expect(frames.at(-1)).toMatchObject({ t: 'error', sessionId: f.sessionId,
      message: expect.stringMatching(/缓冲超限.*重连.*全量/) });
    expect(listeners(f)).toBe(0);
    expect(subscriptions(f, client)).toHaveLength(0);
  } finally { pause.release(); }
  await drain();
  expect(f.onSubscribe).not.toHaveBeenCalled();
});

it('失效游标只丢弃实际被快照覆盖的旧值，含本次确实出现的 mode', async () => {
  const f = await setup();
  f.stream.publish('settings', { permissionMode: 'plan', revision: 1 });
  await drain();
  const { client, frames } = page();
  const pause = holdInfo(f);
  try {
    await f.subscribe(client, { ...f.after, epoch: 'old' });
    for (const msg of states(f.sessionId, 1)) {
      if (msg.t === 'delegates') f.emit({ ...msg, jobs: [{ toolUseId: 'old' }] } as BridgeMsg);
      else if (msg.t === 'browser_cards' || msg.t === 'vault_cards') f.emit({ ...msg, cards: [{ id: 'old' }] } as BridgeMsg);
      else f.emit(msg);
    }
    f.emit(f.failed('保留'));
  } finally { pause.release(); }
  await drain();
  expect(frames.filter(m => m.t === 'mode')).toEqual([
    { t: 'mode', sessionId: f.sessionId, epoch: f.after.epoch, seq: f.stream.seq, permissionMode: 'plan' },
  ]);
  expect(frames.filter(m => !('seq' in m))).toEqual([f.failed('保留')]);
});

it('连续超窗时两次快照内重入的刷新都排在该组快照后，接管只触发一次', async () => {
  const f = await setup(2);
  let snapshots = 0;
  const { client, frames } = page(msg => {
    if (msg.t !== 'status') return;
    f.watch(++snapshots);
    if (snapshots === 1) for (let n = 1; n <= 3; n++) f.publish(n);
  });
  await f.subscribe(client);
  await drain();
  expect(snapshots).toBe(2);
  expect(frames.filter(m => m.t === 'decisions').map(m => [m.seq, m.archived])).toEqual([
    [f.after.seq, 0], [undefined, 1], [f.after.seq + 3, 1], [undefined, 2],
  ]);
  expect(f.onSubscribe).toHaveBeenCalledOnce();
  expect(subscriptions(f, client)[0].deferred.length).toBe(0);
});

it('发送中重入并抛错，后来的 watch 不能插队，出队先归还容量', async () => {
  const f = await setup();
  const pause = holdInfo(f);
  const sizes: number[] = [];
  const { client, frames } = page(m => {
    if (m.t !== 'decisions') return;
    sizes.push(subscriptions(f, client)[0].deferred.length);
    if (m.archived === 1) {
      f.watch(3);
      throw new Error('模拟发送失败');
    }
  });
  try {
    await f.subscribe(client, f.after);
    f.watch(1);
    f.watch(2);
  } finally { pause.release(); }
  await drain();
  expect(frames).toEqual([1, 2, 3].map(f.decision));
  expect(sizes).toEqual([1, 1, 0]);
  expect(f.onSubscribe).toHaveBeenCalledOnce();
});

it('排空期间断连立即阻止余帧与接管，排空期间超限同样失效', async () => {
  for (const disconnect of [true, false]) {
    const f = await setup();
    const pause = holdInfo(f);
    const { client, frames } = page(m => {
      if (m.t !== 'decisions' || m.archived !== 1) return;
      if (disconnect) f.bridge.removeClient(client);
      else f.emit(sized(limit + 1, f.failed));
    });
    try {
      await f.subscribe(client, f.after);
      f.watch(1);
      f.watch(2);
    } finally { pause.release(); }
    await drain();
    expect(frames.map(m => m.t)).toEqual(disconnect ? ['decisions'] : ['decisions', 'error']);
    expect(f.onSubscribe).not.toHaveBeenCalled();
    expect(listeners(f)).toBe(0);
    expect(subscriptions(f, client)).toHaveLength(0);
  }
});

it.each(['取消', '重订', '断开'])('%s期间旧水位迟到拒绝，不重试或复活旧订阅', async action => {
  const f = await setup();
  const { client, frames } = page();
  const pause = holdInfo(f, true);
  const events = vi.spyOn(f.main.session, 'events');
  try {
    await f.subscribe(client, f.after);
    const [old] = subscriptions(f, client);
    f.watch(1);
    if (action === '取消') await f.bridge.handle(client, { t: 'unsubscribe', sessionId: f.sessionId });
    if (action === '断开') f.bridge.removeClient(client);
    if (action === '重订') await f.subscribe(client, f.after);
    expect(old.controller.signal.aborted).toBe(true);
    expect(old.initializing).toBe(false);
    expect(old.deferred.length).toBe(0);
    expect(old.deferred.bytes).toBe(0);
    expect(lastWatch(f)).toBeUndefined();
  } finally { pause.release(); }
  await drain();
  f.watch(2);
  const active = action === '重订' ? 1 : 0;
  expect(pause.info).toHaveBeenCalledTimes(1 + active);
  expect(events).toHaveBeenCalledTimes(active);
  expect(f.onSubscribe).toHaveBeenCalledTimes(active);
  expect(subscriptions(f, client)).toHaveLength(active);
  expect(listeners(f)).toBe(active);
  expect(frames).toEqual(active ? [f.decision(2)] : []);
});

it.each(['结束', '抛错'])('首帧前流%s，释放积压，仅保留瞬态和中断通知', async kind => {
  const f = await setup();
  const { client, frames } = page();
  const pause = gate();
  vi.spyOn(f.main.session, 'events').mockImplementationOnce(async function* () {
    await pause.wait;
    if (kind === '抛错') throw new Error('内部异常');
  });
  try {
    await f.subscribe(client);
    f.watch(1);
    f.emit(f.failed('先前通知'));
  } finally { pause.release(); }
  await drain();
  expect(frames).toEqual([f.failed('先前通知'), {
    t: 'error', sessionId: f.sessionId, message: expect.stringMatching(/中断.*重连.*全量/),
  }]);
  expect(f.onSubscribe).not.toHaveBeenCalled();
  expect(listeners(f)).toBe(0);
  expect(subscriptions(f, client)).toHaveLength(0);
});

it('超前游标恰被并发发布追平，仍按判定时的无效游标取真实快照', async () => {
  const f = await setup();
  const { client, frames } = page();
  const info = f.main.session.info.bind(f.main.session);
  const future = { ...f.after, seq: f.after.seq + 1 };
  vi.spyOn(f.main.session, 'info').mockImplementationOnce(async () => {
    const point = await info();
    f.publish(1);
    return point;
  });
  await f.subscribe(client, future);
  await drain();
  f.watch(2);
  expect(frames[0]).toMatchObject({ t: 'status', ...future });
  expect(frames.at(-1)).toEqual(f.decision(2));
  expect(f.onSubscribe).toHaveBeenCalledOnce();
});

it('组装宿主快照期间同步到达的新纪要不能被旧快照淘汰', async () => {
  const f = await setup();
  const { client, frames } = page();
  const host = f.main.hostSnapshot.bind(f.main);
  vi.spyOn(f.main, 'hostSnapshot').mockImplementationOnce(() => {
    const snapshot = host();
    f.watch(2);
    return snapshot;
  });
  await f.subscribe(client);
  await drain();
  expect(frames.filter(m => m.t === 'decisions')).toEqual([{ ...f.decision(0), ...f.after }, f.decision(2)]);
});

it('贴近上限连续刷新，不重新序列化队头的瞬态帧', async () => {
  const f = await setup();
  const { client, frames } = page();
  const pause = holdInfo(f);
  let encodes = 0;
  const error = { ...f.failed('计数'), toJSON: () => f.failed(String(++encodes)) };
  try {
    await f.subscribe(client, f.after);
    for (let i = 0; i < 4095; i++) f.emit(error);
    for (let n = 1; n <= 1024; n++) f.watch(n);
    expect(encodes).toBe(4095);
    expect(subscriptions(f, client)[0].deferred.length).toBe(4096);
  } finally { pause.release(); }
  await drain();
  expect(frames).toHaveLength(4096);
  expect(frames[0]).toEqual(f.failed('1'));
  expect(frames.at(-2)).toEqual(f.failed('4095'));
  expect(frames.at(-1)).toEqual(f.decision(1024));
  expect(encodes).toBe(4095);
});

it('初始化出现循环引用时只给当前订阅报错，同连接其他会话仍可用且允许重订', async () => {
  const f = await setup();
  const { client, frames } = page();
  const { main: peer } = await f.open('peer');
  await f.bridge.handle(client, { t: 'subscribe', sessionId: peer.id });
  await drain();
  expect(f.onSubscribe).toHaveBeenCalledOnce();
  const [active] = subscriptions(f, client);
  frames.length = 0;
  const pause = holdInfo(f);
  try {
    await f.subscribe(client, f.after);
    const circular = f.decision(1);
    Object.assign(circular, { circular });
    f.emit(circular);
    expect(frames).toEqual([{ t: 'error', sessionId: f.sessionId, message: expect.stringMatching(/序列化.*重连/) }]);
    expect(subscriptions(f, client)).toHaveLength(1);
    expect(active.controller.signal.aborted).toBe(false);
    peer.refreshDecisions();
    expect(frames.at(-1)).toMatchObject({ t: 'decisions', sessionId: peer.id });
    expect(listeners(f)).toBe(0);
    expect(f.onSubscribe).toHaveBeenCalledOnce();
  } finally { pause.release(); }
  await f.subscribe(client, f.after);
  await drain();
  f.watch(2);
  expect(frames.at(-1)).toEqual(f.decision(2));
  expect(f.onSubscribe).toHaveBeenCalledTimes(2);
});

it('同步挂接和当前游标开流失败均不得遗留监听或提前接管', async () => {
  const f = await setup();
  const { client } = page();
  vi.spyOn(f.main, 'watch').mockImplementationOnce(() => { throw new Error('挂接失败'); });
  await f.subscribe(client, f.after);
  expect(subscriptions(f, client)).toHaveLength(0);
  vi.spyOn(f.main.session, 'events').mockImplementationOnce(() => { throw new Error('开流失败'); });
  await f.subscribe(client, f.after);
  await drain();
  expect(subscriptions(f, client)).toHaveLength(0);
  expect(listeners(f)).toBe(0);
  expect(f.onSubscribe).not.toHaveBeenCalled();
});

it('同序号不同 epoch 必须先快照，内容相同的卡片仍补发无游标通知', async () => {
  const f = await setup();
  const { client, frames } = page();
  const pause = holdInfo(f);
  try {
    await f.subscribe(client, { ...f.after, epoch: 'other' });
    f.main.refreshHostCards();
  } finally { pause.release(); }
  await drain();
  expect(frames[0]).toMatchObject({ t: 'status', ...f.after });
  expect(frames.filter(m => m.t === 'browser_cards').map(m => m.seq)).toEqual([f.after.seq, undefined]);
  expect(f.onSubscribe).toHaveBeenCalledOnce();
});

it('注册 watch 时同步拒收无效帧，迟到的注销函数仍被调用且不开流', async () => {
  const f = await setup();
  const { client, frames } = page();
  const watch = f.main.watch.bind(f.main);
  const events = vi.spyOn(f.main.session, 'events');
  vi.spyOn(f.main, 'watch').mockImplementationOnce(listener => {
    const off = watch(listener);
    listener(Object.assign(f.decision(1), { toJSON: () => undefined }));
    return off;
  });
  await f.subscribe(client);
  await drain();
  expect(frames).toEqual([{ t: 'error', sessionId: f.sessionId, message: expect.stringMatching(/帧无效.*重连/) }]);
  expect(listeners(f)).toBe(0);
  expect(events).not.toHaveBeenCalled();
  expect(f.onSubscribe).not.toHaveBeenCalled();
});

it('相邻同内容广播复用字节计量，各端独立保序，可变消息复用不会串帧', async () => {
  const f = await setup();
  const first = page(), second = page();
  const pause = gate();
  const info = f.main.session.info.bind(f.main.session);
  vi.spyOn(f.main.session, 'info').mockImplementation(async () => { await pause.wait; return info(); });
  const expected = [1, 1, 12].map(f.decision);
  const json = expected.map(m => JSON.stringify(m));
  try {
    await Promise.all([f.subscribe(first.client, f.after), f.subscribe(second.client, f.after)]);
    const msg = f.decision(1);
    const size = vi.spyOn(Buffer, 'byteLength');
    try {
      f.emit(msg);
      f.emit(msg);
      f.emit(Object.assign(msg, { archived: 12 }));
      const charges = size.mock.calls.filter(([value]) => typeof value === 'string' && json.includes(value));
      expect(charges.map(([value]) => value)).toEqual([json[0], json[2]]);
    } finally { size.mockRestore(); }
    expect(lastWatch(f)?.json).toBe(json[2]);
    for (const { client } of [first, second]) {
      const [{ deferred }] = subscriptions(f, client);
      expect(deferred.length).toBe(3);
      expect(deferred.bytes).toBe(json.reduce((n, value) => n + Buffer.byteLength(value), 0));
    }
  } finally { pause.release(); }
  await drain();
  expect(first.frames).toEqual(expected);
  expect(second.frames).toEqual(expected);
  expect(first.frames[0]).not.toBe(second.frames[0]);
  expect(lastWatch(f)).toBeUndefined();
});
