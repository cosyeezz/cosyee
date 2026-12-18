import { randomUUID } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { join } from 'node:path';
import { setImmediate as drain } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import type { EngineQueueItem, StopInfo } from '@cosyee/shared';
import type { InternalJob, JobCtx } from '../../scheduler/index.js';
import { fault } from '../contract.js';
import { EngineSocketBridge, type BridgeClient, type BridgeMsg } from '../consumers/bridge.js';
import { fixture } from '../runtime/fake-adapter.js';
import type { RecordData } from '../runtime/store.js';
import { MainRuntime, type MainRuntimeOptions } from './mainRuntime.js';
import { RecoveredQueue } from './recoveredQueue.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
  finally { vi.restoreAllMocks(); }
});

const now = 4_000_000_000_000;
const waiting: StopInfo = {
  kind: 'transient', state: 'waiting', reason: '超时', attempts: 2, at: now - 100, retryAt: now, cwd: '/work',
};
const old: EngineQueueItem[] = [
  { messageId: 'old-1', at: 1, mode: 'queue', source: 'user', content: [{ type: 'text', text: '第一条' }] },
  { messageId: 'old-2', at: 2, mode: 'queue', source: 'user',
    content: [{ type: 'text', text: '第二条' }, { type: 'file', path: '/work/a.txt' }] },
];
const messages = old.map(({ messageId, source, content }) => ({ messageId, source, content }));

function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function page() {
  const frames: BridgeMsg[] = [];
  const client: BridgeClient = { send: msg => { frames.push(msg); } };
  return { frames, client };
}

function seed(f: ReturnType<typeof fixture>, patch?: Partial<RecordData>) {
  f.registry.store.save({ sessionId: 's', kind: 'chat', model: 'one', cwd: '/work',
    account: { machine: f.registry.machine, type: f.type, accountId: 'a' },
    createdAt: 1, lastActiveAt: 1, revision: 0, ...patch });
}

async function shutdown(database: string, items: EngineQueueItem[], stop: StopInfo | null, adopt: boolean) {
  const f = fixture(true, { database });
  try {
    if (adopt) f.adapter.adopt = async id => ({ accountId: 'a', cwd: '/work', native: { kind: 'fake', id } });
    else seed(f);
    const session = await f.registry.session('s');
    f.script([{ kind: 'gate', id: 'interrupted' }]);
    await session.send({ messageId: 'prior', content: [{ type: 'text', text: '未完成' }] });
    for (const item of items) expect((await session.send(item)).state).toBe('queued');
    if (stop) f.registry.store.writeStop('s', stop, now);
  } finally {
    await f.dispose();
    f.release('interrupted');
  }
}

async function setup({ restart = false, items = old, stop = waiting, patch }: {
  restart?: boolean | 'adopt'; items?: EngineQueueItem[]; stop?: StopInfo | null; patch?: Partial<RecordData>;
} = {}) {
  const database = restart ? join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite') : ':memory:';
  if (restart) await shutdown(database, items, stop, restart === 'adopt');
  const f = fixture(true, { database });
  const { registry } = f;
  const { store } = registry;
  const jobs = new Map<string, InternalJob>();
  const timers = new Map<string, () => Promise<void>>();
  const busy = new Set<string>();
  const onError = vi.fn(), onChange = vi.fn(), markUnread = vi.fn(), onEvent = vi.fn();
  const canResume = vi.fn<MainRuntimeOptions['canResume']>(() => true);
  let bridge: EngineSocketBridge, queue: RecoveredQueue;
  const options: MainRuntimeOptions = {
    registry, now: () => now, onError, onChange, markUnread, canResume, optionsFor: () => ({ onEvent }),
    scheduler: {
      register(job) { jobs.set(job.id, job); },
      unregister: id => jobs.delete(id),
      upsertKeyed(job, key) { const id = job.id + ':' + key; jobs.set(id, { ...job, id }); return id; },
    },
    schedule(id, _, run) {
      timers.set(id, async () => { timers.delete(id); await run(); });
      return () => { timers.delete(id); };
    },
    shuttingDown: () => busy.has('shutdown'),
    draining: id => busy.has(id ? 'drain:' + id : 'drain'),
    holding: id => busy.has(id ? 'hold:' + id : 'hold'),
    hasBackground: id => busy.has('background:' + id),
    hasRunningDelegateJobs: id => busy.has('delegate:' + id),
    isQuotaCompactActive: id => busy.has('quota:' + id),
    isHostCompacting: id => busy.has('compact:' + id),
    driverOf: id => busy.has('exiting:' + id) ? { alive: false, idle: true }
      : busy.has('idle:' + id) ? { alive: true, idle: true } : undefined,
    stopDelivery() { bridge?.dispose(); return queue?.dispose(); },
  };
  const runtime = new MainRuntime(options);
  cleanups.push(() => runtime.dispose());
  const { mains, stops } = runtime;
  if (restart) {
    expect([...store.inflight()]).toHaveLength(1);
    expect(store.pending('s').map(item => item.messageId)).toEqual(items.map(item => item.messageId));
    expect(stops.get('s')).toEqual(stop);
  } else {
    seed(f, patch);
    for (const item of items) store.enqueue('s', item);
    if (stop) stops.set('s', stop);
  }
  await runtime.start();
  queue = new RecoveredQueue(mains, options);
  const onSubscribe = vi.fn(queue.onSubscribe);
  bridge = new EngineSocketBridge(mains, { onSubscribe });
  const { frames, client } = page();
  const subscribe = (who = client) => bridge.handle(who, { t: 'subscribe', sessionId: 's' });
  const poll = async () => { await jobs.get('engine.retryPoll')!.run({} as JobCtx); };
  const settle = async () => {
    await Promise.all(onSubscribe.mock.results.map(result => result.value));
    await drain(); // 首次启动含异步建目录，等 resumeQueue 完成后再排空后续开轮和观察者事件。
  };
  return { f, registry, store, runtime, mains, stops, bridge, queue, frames, client, subscribe, timers, settle,
    jobs, poll, busy, canResume, onError, onChange, markUnread, onSubscribe, onEvent };
}

type Host = Awaited<ReturnType<typeof setup>>;

function delivered(h: Host) {
  expect(h.f.requests.map(request => request.messages)).toEqual(messages.map(message => [message]));
  expect(h.store.pending('s')).toEqual([]);
  expect(h.mains.peek('s')?.session.state().queue).toEqual([]);
  expect(h.stops.get('s')).toBeNull();
  expect(h.mains.peek('s')?.stop).toBeNull();
  expect([...h.store.inflight()]).toEqual([]);
}

it.each(['先订阅', '先轮询', '首轮挂起再轮询'])('文件库重启，waiting 和旧 inflight，%s，只投原队列各一次', async order => {
  const h = await setup({ restart: true });
  expect(h.markUnread).toHaveBeenCalledWith('s');
  expect(h.timers.size).toBe(0);
  expect([...h.store.inflight()]).toEqual([]);
  if (order === '先轮询') {
    for (let n = 0; n < 3; n++) await h.poll();
    expect(h.f.requests).toEqual([]);
    expect(h.mains.peek('s')).toBeUndefined();
  }
  if (order === '首轮挂起再轮询') h.f.script([{ kind: 'gate', id: 'first' }]);
  try {
    const second = page();
    await Promise.all([h.subscribe(), h.subscribe(), h.subscribe(second.client)]);
    await h.settle();
    if (order === '首轮挂起再轮询') {
      await h.poll();
      await h.subscribe();
      await drain();
      expect(h.f.requests.map(request => request.messages)).toEqual([[messages[0]]]);
      expect(h.store.pending('s').map(item => item.messageId)).toEqual(['old-2']);
      expect([...h.store.inflight()]).toHaveLength(1);
      expect(h.stops.get('s')).toBeNull();
    }
  } finally { h.f.release('first'); }
  await drain();
  for (let n = 0; n < 3; n++) await h.poll();
  await h.subscribe();
  await h.settle();
  delivered(h);
  expect(h.canResume).toHaveBeenCalledOnce();
  expect(h.onChange.mock.calls).toEqual([['s', null]]);
  expect(h.frames.filter(frame => frame.t === 'queue').map(frame => frame.items.map(item => item.id)))
    .toEqual(expect.arrayContaining([['old-1', 'old-2'], ['old-2'], []]));
  expect(h.onError).not.toHaveBeenCalled();
});

it('文件库重启，waiting 无输入仍由 poller 到期重试一次', async () => {
  const h = await setup({ restart: true, items: [] });
  await h.subscribe();
  await drain();
  expect(h.canResume).not.toHaveBeenCalled();
  expect(h.f.requests).toEqual([]);
  await h.poll();
  await drain();
  await h.poll();
  expect(h.f.requests).toHaveLength(1);
  expect(h.f.lastRequest()?.messages).toMatchObject([
    { source: 'system', content: [{ text: expect.stringContaining('【自动重试】') }] },
  ]);
  expect(h.stops.get('s')).toBeNull();
  expect([...h.store.inflight()]).toEqual([]);
});

it('文件库重启，无 waiting 的中断轮交给 Recovery，错峰和校验期间订阅都不抢投', async () => {
  const h = await setup({ restart: true, stop: null });
  const gate = latch();
  await h.subscribe();
  await drain();
  expect(h.canResume).not.toHaveBeenCalled();
  expect(h.f.requests).toEqual([]);
  h.canResume.mockImplementationOnce(async () => { await gate.wait; return true; });
  const work = h.timers.get('s')!();
  try {
    await h.subscribe();
    await h.poll();
    await drain();
    expect(h.canResume).toHaveBeenCalledOnce();
    expect(h.f.requests).toEqual([]);
  } finally { gate.release(); await work; }
  await h.subscribe();
  await drain();
  expect(h.f.requests).toHaveLength(1);
  expect(h.f.lastRequest()?.messages).toMatchObject([
    { source: 'system', content: [{ text: expect.stringContaining('服务已重启') }] }, ...messages,
  ]);
  expect(h.store.pending('s')).toEqual([]);
  expect([...h.store.inflight()]).toEqual([]);
  expect(h.onError).not.toHaveBeenCalled();
});

it('纯 resume、观察、镜像订阅和默认桥保持只读，显式订阅在 watch 后接管纯冷队列', async () => {
  const h = await setup({ stop: null });
  const main = await h.mains.resume('s');
  const off = h.bridge.subscribe('s', undefined, vi.fn());
  const plain = new EngineSocketBridge(h.mains);
  try {
    await plain.handle(h.client, { t: 'subscribe', sessionId: 's' });
    expect(await h.mains.observe('s')).toBe(main);
    await drain();
    expect(h.f.requests).toEqual([]);
    expect(h.canResume).not.toHaveBeenCalled();
  } finally { off(); plain.dispose(); }
  const watch = vi.spyOn(main, 'watch');
  const info = await main.session.info();
  await h.bridge.handle(h.client, { t: 'subscribe', sessionId: 's', after: { epoch: info.epoch, seq: info.lastSeq } });
  await h.settle();
  expect(h.onSubscribe).toHaveBeenCalledOnce();
  expect(watch.mock.invocationCallOrder[0]).toBeLessThan(h.onSubscribe.mock.invocationCallOrder[0]);
  delivered(h);
});

it('无效消息、草稿、异机和挂接时已失效的订阅均不进入宿主钩子', async () => {
  const h = await setup();
  await h.bridge.handle(h.client, { t: 'subscribe', sessionId: '' });
  await h.bridge.handle(h.client, { t: 'subscribe', sessionId: 'draft' });
  const main = await h.mains.observe('s');
  vi.spyOn(h.mains, 'observe').mockResolvedValueOnce(main);
  await h.bridge.handle(h.client, { t: 'subscribe', sessionId: 's', machine: 'peer' });
  const late = h.subscribe();
  h.bridge.removeClient(h.client);
  await late;
  vi.spyOn(main.session, 'events').mockImplementationOnce(() => { throw new Error('已释放'); });
  await h.subscribe();
  await drain();
  expect(h.onSubscribe).not.toHaveBeenCalled();
  expect(h.f.requests).toEqual([]);
});

it('send 自动挂接不触发订阅接管，空队列重订阅和事件转发不额外查库', async () => {
  const h = await setup({ items: [], stop: null });
  await h.bridge.handle(h.client, { t: 'send', sessionId: 's', cwd: '/work', isNew: false, text: '新消息' });
  await drain();
  expect(h.onSubscribe).not.toHaveBeenCalled();
  expect(h.f.requests).toHaveLength(1);
  const session = await h.registry.session('s');
  const spies = [vi.spyOn(h.store, 'inflight'), vi.spyOn(h.store, 'get'), vi.spyOn(h.store, 'pending'),
    vi.spyOn(h.store, 'readStop'), vi.spyOn(h.f.adapter, 'accounts')];
  await h.subscribe();
  for (let i = 0; i < 256; i++) session.stream.publish('status', { status: 'idle' });
  await drain();
  for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  expect(h.onSubscribe).toHaveBeenCalledOnce();
  expect(h.onSubscribe.mock.results[0].value).toBeUndefined();
  expect(h.canResume).not.toHaveBeenCalled();
});

it('多端与同端重订阅合并，发起端撤销后另一端仍能投递，完成即移除临时监听', async () => {
  const h = await setup({ stop: { ...waiting, retryAt: now + 60_000 } });
  const gate = latch();
  h.canResume.mockImplementationOnce(async () => { await gate.wait; return true; });
  const second = page();
  try {
    await h.subscribe();
    await h.subscribe(second.client);
    await h.subscribe(second.client);
    await h.bridge.handle(h.client, { t: 'unsubscribe', sessionId: 's' });
    await drain();
    expect(h.canResume).toHaveBeenCalledOnce();
    expect(h.f.requests).toEqual([]);
  } finally { gate.release(); }
  await h.settle();
  delivered(h);
  const signals = h.onSubscribe.mock.calls.map(([, signal]) => signal);
  expect(signals.map(signal => signal.aborted)).toEqual([true, true, false]);
  // 活订阅只剩 SessionEvents 自己等待下一帧的监听。
  expect(signals.map(signal => getEventListeners(signal, 'abort').length)).toEqual([0, 0, 1]);
  h.bridge.removeClient(second.client);
  expect(getEventListeners(signals[2], 'abort')).toEqual([]);
});

it.each(['drain', 'hold', 'drain:s', 'hold:s', 'shutdown', 'background:s', 'delegate:s', 'compact:s', 'quota:s', 'exiting:s'])(
  '%s 时不查账号、不投递，解除后下一次订阅可接管', async blocker => {
    const h = await setup();
    h.busy.add(blocker);
    await h.subscribe();
    await drain();
    expect(h.canResume).not.toHaveBeenCalled();
    expect(h.f.requests).toEqual([]);
    expect(h.stops.get('s')).toEqual(waiting);
    h.busy.clear();
    await h.subscribe();
    await h.settle();
    delivered(h);
  },
);

it.each(['held', 'compact', 'restart', 'started'] as const)('队尾 %s 阻止整队启动，保留两个原输入', async state => {
  const tail: Partial<EngineQueueItem> = state === 'held' || state === 'started'
    ? { state } : { state: 'pending', heldReason: state };
  const items = [old[0], { ...old[1], ...tail }];
  const h = await setup({ items });
  await h.subscribe();
  await drain();
  expect(h.canResume).not.toHaveBeenCalled();
  expect(h.store.pending('s')).toEqual(items);
  expect(h.f.requests).toEqual([]);
});

it.each(['retrying', 'compacting', 'quotaCompact', 'error'] as const)('停止记录 %s 禁止接管', async key => {
  const stop: StopInfo = { ...waiting, kind: 'rate_limit' };
  if (key === 'quotaCompact') stop.quotaCompact = {
    phase: 'switching-back', target: { account: 'b', model: 'two' }, originalAccount: 'a',
    originalBinding: { kind: 'engine', binding: { engine: 'codex', accountId: 'a' } },
    originalConfig: { engine: 'codex', model: 'one', effort: 'high' },
  };
  else if (key === 'error') stop.error = '恢复失败';
  else stop.state = key;
  const h = await setup({ stop });
  await h.subscribe();
  await drain();
  expect(h.canResume).not.toHaveBeenCalled();
  expect(h.f.requests).toEqual([]);
  expect(h.stops.get('s')).toEqual(stop);
});

it.each([
  ['非 chat', { kind: 'delegate' }],
  ['机器不符', { account: { machine: 'other', type: 'scripted', accountId: 'a' } }],
  ['缺账号', { account: { machine: 'local', type: 'scripted', accountId: '' } }],
  ['缺目录', { cwd: ' ' }],
  ['纯空白模型', { model: ' ' }],
  ['磁盘待答', { requests: [{ kind: 'question', requestId: 'q', questions: [], at: 1 }] }],
] satisfies [string, Partial<RecordData>][])('%s 的持久化会话不接管', async (_, patch) => {
  const h = await setup({ patch, stop: null });
  await h.subscribe();
  await h.settle();
  expect(h.canResume).not.toHaveBeenCalled();
  expect(h.f.requests).toEqual([]);
  expect(h.store.pending('s')).toEqual(old);
});

it('认领后从缺省切到显式模型，旧检查失效，重订阅才可用新模型', async () => {
  const h = await setup({ restart: 'adopt' });
  h.canResume.mockImplementationOnce(async record => {
    expect(record.model).toBe('');
    await h.mains.peek('s')!.configure({ model: 'two' });
    return true;
  });
  await h.subscribe();
  await h.settle();
  expect(h.store.get('s')?.model).toBe('two');
  expect(h.f.requests).toEqual([]);
  expect(h.store.pending('s').map(item => item.messageId)).toEqual(['old-1', 'old-2']);
  await h.subscribe();
  await h.settle();
  delivered(h);
  expect(h.f.requests.map(request => request.model)).toEqual(['two', 'two']);
  expect(h.onError).not.toHaveBeenCalled();
});

it.each(['启动中', '运行中', '已开完新轮', '热驱动', '后台任务', '引擎压缩', '卡片', '新增待答'])(
  '%s 不能作为空闲冷队列投递', async condition => {
    const h = await setup({ stop: null });
    const session = await h.registry.session('s');
    const { stream } = session;
    const main = await h.mains.observe('s');
    if (condition === '启动中') {
      h.busy.add('idle:s'); // 外部探测还没看到刚开始的启动。
      stream.publish('status', { status: 'starting' });
    }
    if (condition === '运行中' || condition === '已开完新轮') {
      stream.publish('turn.start', { turnId: 'new', startedAt: now, startedBy: 'engine', messageIds: [] });
      if (condition === '已开完新轮') stream.publish('turn.end', { outcome: 'ok' });
    }
    if (condition === '热驱动') await session.start();
    if (condition === '后台任务') stream.publish('background', { tasks: [{ taskId: 'bg', state: 'running' }] });
    if (condition === '引擎压缩') stream.publish('compaction', { trigger: 'manual', phase: 'running' });
    if (condition === '卡片') void main.cards.intent('确认意图');
    if (condition === '新增待答') {
      stream.publish('request', { kind: 'plan', requestId: 'p', plan: '待确认', at: 1 });
      await drain();
      main.cards.cancel(); // 即便卡片已撤下，引擎尚未关闭的请求也必须阻止接管。
    }
    await h.subscribe();
    await h.settle();
    expect(h.canResume).not.toHaveBeenCalled();
    expect(h.f.requests).toEqual([]);
    expect(h.store.pending('s')).toEqual(old);
  },
);

it.each(['断开', '解绑', '换号', '换回原账号', '改绑定', '删除复用', '改期', '撤回', '暂停', '后台', '压缩', '卡片',
  '新轮完成', '磁盘待答', '磁盘换号', '磁盘换代', '磁盘换目录', '磁盘换用途', '改模型'])(
  '账号校验期间%s，旧订阅不可调用 resumeQueue', async change => {
    const h = await setup({ stop: change === '新轮完成' ? null : waiting });
    const session = await h.registry.session('s');
    const resumeQueue = vi.spyOn(session, 'resumeQueue');
    const accounts = h.f.adapter.accounts;
    const gate = latch();
    const check = vi.spyOn(h.f.adapter, 'accounts').mockImplementationOnce(async () => {
      await gate.wait;
      return accounts();
    });
    try {
      await h.subscribe();
      await drain();
      expect(check).toHaveBeenCalledOnce();
      const next = { ...session.record.account, accountId: 'b' };
      if (change === '断开') h.bridge.removeClient(h.client);
      if (change === '解绑') await h.mains.release('s');
      if (change === '换号' || change === '换回原账号') {
        const original = session.record.account;
        await h.mains.peek('s')!.configure({ account: next });
        expect(session.record.account).toEqual(next);
        if (change === '换回原账号') await h.mains.peek('s')!.configure({ account: original });
        await session.close();
      }
      if (change === '改绑定') h.mains.updated({ ...await session.info(), account: next });
      if (change === '删除复用') {
        await session.remove();
        seed(h.f);
        for (const item of old) h.store.enqueue('s', item);
        h.stops.set('s', waiting);
        await h.mains.observe('s');
      }
      if (change === '改期') h.stops.set('s', { ...waiting, retryAt: now + 1 });
      if (change === '撤回') expect(await session.unqueue('old-1')).toBe(true);
      if (change === '暂停') h.busy.add('hold:s');
      if (change === '后台') h.busy.add('delegate:s');
      if (change === '压缩') h.busy.add('compact:s');
      if (change === '卡片') void h.mains.peek('s')!.cards.intent('确认');
      if (change === '新轮完成') {
        session.stream.publish('turn.start', { turnId: 'new', startedAt: now, startedBy: 'engine', messageIds: [] });
        session.stream.publish('turn.end', { outcome: 'ok' });
      }
      if (change === '磁盘待答') seed(h.f, { requests: [{ kind: 'question', requestId: 'q', questions: [], at: 1 }] });
      if (change === '磁盘换号') seed(h.f, { account: next });
      if (change === '磁盘换代') seed(h.f, { createdAt: 2 });
      if (change === '磁盘换目录') seed(h.f, { cwd: '/another' });
      if (change === '磁盘换用途') seed(h.f, { kind: 'delegate' });
      if (change === '改模型') await h.mains.peek('s')!.configure({ model: 'two' });
    } finally { gate.release(); }
    await h.settle();
    expect(resumeQueue).not.toHaveBeenCalled();
    expect(h.f.requests).toEqual([]);
    expect(h.store.pending('s')).toEqual(change === '撤回' ? old.slice(1) : old);
    expect(h.onError).not.toHaveBeenCalled();
    if (change === '删除复用') {
      await h.subscribe();
      await h.settle();
      delivered(h);
    }
  },
);

it.each(['disabled', 'missing', 'blocked'])('账号或出口不可用 %s，报告异常且不启动', async state => {
  const h = await setup();
  if (state === 'blocked') await h.f.setEgress('blocked');
  else seed(h.f, { account: { type: h.f.type, machine: h.registry.machine, accountId: state } });
  const session = await h.registry.session('s');
  const resumeQueue = vi.spyOn(session, 'resumeQueue');
  await h.subscribe();
  await h.settle();
  expect(h.onError).toHaveBeenCalledWith('s', expect.objectContaining({
    code: state === 'blocked' ? 'EGRESS_BLOCKED' : state === 'disabled' ? 'ACCOUNT_UNAVAILABLE' : 'ACCOUNT_NOT_FOUND',
  }));
  expect(resumeQueue).not.toHaveBeenCalled();
  expect(h.stops.get('s')).toEqual(waiting);
  expect(h.store.pending('s')).toEqual(old);
});

it.each(['不允许', '检查失败', '启动失败', '首条拒收'])('%s 后保留原输入和排期，下次订阅可以重试', async failure => {
  const h = await setup();
  const session = await h.registry.session('s');
  const { driver } = await h.registry.placement.driver(session.record.account);
  const fail = new Error(failure);
  if (failure === '不允许') h.canResume.mockReturnValueOnce(false);
  if (failure === '检查失败') h.canResume.mockImplementationOnce(() => { throw fail; });
  if (failure === '启动失败') vi.spyOn(driver, 'start').mockRejectedValueOnce(fail);
  if (failure === '首条拒收') {
    const start = driver.start;
    vi.spyOn(driver, 'start').mockImplementationOnce(async (spec, emit) => {
      const live = await start(spec, emit);
      vi.spyOn(live, 'prompt').mockRejectedValueOnce(fail);
      return live;
    });
  }
  await h.subscribe();
  await h.settle();
  await h.poll();
  expect(h.f.requests).toEqual([]);
  expect(h.store.pending('s')).toEqual(old);
  expect(h.stops.get('s')).toEqual(waiting);
  expect(h.onError).toHaveBeenCalledTimes(failure === '不允许' ? 0 : 1);
  await h.subscribe();
  await h.settle();
  delivered(h);
});

it('关闭同步撤下订阅和轮询，等在途检查退出，不再投递或访问已关闭的库', async () => {
  const h = await setup();
  const gate = latch();
  h.canResume.mockImplementationOnce(async () => { await gate.wait; return true; });
  const close = vi.spyOn(h.store, 'close');
  const accounts = vi.spyOn(h.f.adapter, 'accounts');
  await h.subscribe();
  const done = h.runtime.dispose();
  try {
    await drain();
    expect(h.canResume).toHaveBeenCalledOnce();
    expect(h.onSubscribe.mock.calls[0][1].aborted).toBe(true);
    expect(h.jobs.size).toBe(0);
    expect(close).not.toHaveBeenCalled();
  } finally { gate.release(); await done; }
  expect(close).toHaveBeenCalledOnce();
  expect(accounts).not.toHaveBeenCalled();
  expect(h.f.requests).toEqual([]);
  expect(h.onError).not.toHaveBeenCalled();
});

it('后续输入拒收有运行时告警，重订阅只泵还未确认的第二条', async () => {
  const h = await setup();
  const session = await h.registry.session('s');
  const { driver } = await h.registry.placement.driver(session.record.account);
  const start = driver.start;
  vi.spyOn(driver, 'start').mockImplementationOnce(async (spec, emit) => {
    const live = await start(spec, emit);
    const prompt = live.prompt;
    vi.spyOn(live, 'prompt').mockImplementationOnce(prompt).mockRejectedValueOnce(new Error('第二条拒收'));
    return live;
  });
  await h.subscribe();
  await h.settle();
  expect(h.onEvent).toHaveBeenCalledWith(expect.objectContaining({
    kind: 'notice', data: expect.objectContaining({ level: 'warn' }),
  }));
  expect(h.f.requests.map(request => request.messages)).toEqual([[messages[0]]]);
  expect(h.store.pending('s')).toEqual([old[1]]);
  await h.subscribe();
  await h.settle();
  delivered(h);
});

it.each(['account', 'cwd'])('原停止记录 %s 与现有会话不符，保留原队列', async key => {
  const stop = { ...waiting, kind: 'rate_limit' as const, [key]: key === 'account' ? 'b' : '/another' };
  const h = await setup({ stop });
  await h.subscribe();
  await h.settle();
  expect(h.f.requests).toEqual([]);
  expect(h.stops.get('s')).toEqual(stop);
  expect(h.store.pending('s')).toEqual(old);
});

it('Recovery 的旧回合已被删除，复用 id 不继承旧中断占用', async () => {
  const h = await setup({ restart: true, stop: null });
  await (await h.registry.session('s')).remove();
  seed(h.f);
  for (const item of old) h.store.enqueue('s', item);
  await h.subscribe();
  await h.settle();
  await h.timers.get('s')!();
  delivered(h);
});

it('驱动已接收但没有 turn.start，轮询和再订阅都不重发', async () => {
  const h = await setup();
  const session = await h.registry.session('s');
  const { driver } = await h.registry.placement.driver(session.record.account);
  const start = driver.start;
  vi.spyOn(driver, 'start').mockImplementationOnce(async (spec, emit) => {
    const live = await start(spec, emit);
    vi.spyOn(live, 'prompt').mockResolvedValueOnce(undefined);
    return live;
  });
  const resumeQueue = vi.spyOn(session, 'resumeQueue');
  await h.subscribe();
  await h.settle();
  expect(session.current.turn).toBeNull();
  expect(session.busy).toBe(true);
  const idle = vi.spyOn(h.mains.peek('s')!, 'retryIdle');
  await h.subscribe();
  await h.settle();
  expect(idle).not.toHaveBeenCalled();
  await h.poll();
  expect(resumeQueue).toHaveBeenCalledOnce();
  expect(h.store.pending('s')).toEqual(old);
  expect(h.stops.get('s')).toEqual(waiting);
});

it('首次拒收后换号不可将同一批输入投给新账号', async () => {
  const h = await setup({ stop: null });
  const session = await h.registry.session('s');
  const resumeQueue = vi.spyOn(session, 'resumeQueue').mockRejectedValueOnce(new Error('失败'));
  await h.subscribe();
  await h.settle();
  await h.mains.peek('s')!.configure({ account: { ...session.record.account, accountId: 'b' } });
  expect(session.record.account.accountId).toBe('b');
  await h.subscribe();
  await h.settle();
  expect(resumeQueue).toHaveBeenCalledOnce();
  expect(h.store.pending('s')).toEqual(old);
});

it('关掉接管时仍有页面，已进入的账号检查返回后也不能 resumeQueue', async () => {
  const h = await setup();
  const gate = latch();
  const accounts = h.f.adapter.accounts;
  vi.spyOn(h.f.adapter, 'accounts').mockImplementationOnce(async () => {
    await gate.wait;
    return accounts();
  });
  await h.subscribe();
  await drain();
  const done = h.queue.dispose();
  gate.release();
  await done;
  await h.subscribe();
  await h.settle();
  expect(h.canResume).toHaveBeenCalledOnce();
  expect(h.f.requests).toEqual([]);
  expect(h.store.pending('s')).toEqual(old);
});

// 只阻塞实际的驱动启动，保持 Session 的串行命令、账号闸门和开轮确认路径不变。
async function duringStart(h: Host, change: () => void | Promise<void>, autonomous = false) {
  const session = await h.registry.session('s');
  const { driver } = await h.registry.placement.driver(session.record.account);
  const start = driver.start;
  const entered = latch(), gate = latch();
  const launching = vi.spyOn(driver, 'start').mockImplementationOnce(async (spec, emit) => {
    entered.release();
    await gate.wait;
    const live = await start(spec, emit);
    if (autonomous) {
      emit({ kind: 'turn.start', data: { turnId: 'own', startedAt: now, startedBy: 'engine', messageIds: [] } });
      emit({ kind: 'turn.end', data: { outcome: 'ok' } });
    }
    return live;
  });
  try {
    await h.subscribe();
    await Promise.race([entered.wait, h.settle()]);
    expect(launching).toHaveBeenCalledOnce();
    expect(session.current.status).toBe('starting');
    await change();
  } finally { gate.release(); }
  await h.settle();
  expect(launching).toHaveBeenCalledOnce();
}

it.each(['换号', '撤回队尾', '改期', '最后一端离开', '暂停'])('串行命令在前，等待期间%s，旧订阅不投递', async change => {
  const h = await setup();
  const session = await h.registry.session('s');
  const accounts = h.f.adapter.accounts;
  const entered = latch(), gate = latch();
  vi.spyOn(h.f.adapter, 'accounts').mockImplementationOnce(async () => {
    entered.release();
    await gate.wait;
    return accounts();
  });
  const resume = vi.spyOn(session, 'resumeQueue');
  const accountId = change === '换号' ? 'b' : 'a';
  const config = session.configure({ account: { ...session.record.account, accountId } });
  const tail = change === '撤回队尾' ? session.unqueue('old-2') : undefined;
  const next = change === '改期' ? { ...waiting, retryAt: now + 1 } : waiting;
  try {
    await entered.wait;
    await h.subscribe();
    await drain();
    expect(session.record.account.accountId).toBe('a');
    expect(h.canResume).toHaveBeenCalledOnce();
    if (change === '最后一端离开') h.bridge.removeClient(h.client);
    if (change === '暂停') h.busy.add('hold:s');
    if (change === '改期') h.stops.set('s', next);
  } finally { gate.release(); }
  await config;
  if (tail) expect(await tail).toBe(true);
  await h.settle();
  expect(session.record.account.accountId).toBe(accountId);
  expect(h.f.requests).toEqual([]);
  if (change !== '换号') expect(session.live).toBeUndefined();
  expect(h.store.pending('s')).toEqual(tail ? old.slice(0, 1) : old);
  expect(h.stops.get('s')).toEqual(next);
  expect(resume).toHaveBeenCalledOnce();
  expect(h.onError).not.toHaveBeenCalled();
});

it('启动中发起端退出，另一端保留，允许本次启动的 live 顺序投完且只启动一次', async () => {
  const h = await setup({ restart: true });
  const other = page();
  await duringStart(h, async () => {
    await h.subscribe(other.client);
    h.bridge.removeClient(h.client);
    await h.poll();
  });
  delivered(h);
  expect(h.canResume).toHaveBeenCalledOnce();
  expect(h.onError).not.toHaveBeenCalled();
});

it.each(['再订阅', '主动输入', '自主轮结束后再订阅', '自主轮结束后主动输入'])(
  '启动中所有页面离开，原输入保持到%s', async action => {
    const h = await setup({ restart: true });
    const autonomous = action.startsWith('自主轮');
    const other = page();
    const session = await h.registry.session('s');
    const original = h.store.pending('s');
    await duringStart(h, async () => {
      await h.subscribe(other.client);
      h.bridge.removeClient(h.client);
      await h.bridge.handle(other.client, { t: 'unsubscribe', sessionId: 's' });
    }, autonomous);
    await h.poll();
    await drain();
    expect(h.f.requests).toEqual([]);
    expect(h.store.pending('s')).toEqual(original);
    expect(h.stops.get('s')).toEqual(autonomous ? null : waiting);
    expect(session.live).toBeDefined();
    expect(h.onSubscribe.mock.calls.every(([, signal]) => signal.aborted)).toBe(true);
    const live = session.live;
    if (action.endsWith('再订阅')) {
      await h.subscribe(other.client);
      await h.settle();
      delivered(h);
    } else {
      await h.bridge.handle(other.client, { t: 'send', id: 'new', sessionId: 's', cwd: '/work',
        text: '继续', mode: 'later', isNew: false });
      await drain();
      expect(h.f.requests.map(request => request.messages)).toEqual([
        [messages[0]], [messages[1]], [{ messageId: 'new', source: 'user', content: [{ type: 'text', text: '继续' }] }],
      ]);
      expect(h.store.pending('s')).toEqual([]);
      expect(h.stops.get('s')).toBeNull();
      expect([...h.store.inflight()]).toEqual([]);
      expect(h.canResume).toHaveBeenCalledOnce();
    }
    expect(session.live).toBe(live);
    expect(h.onError).not.toHaveBeenCalled();
  },
);

it.each(['暂停', '后台', '压缩', '卡片', '同值重写 stop', '磁盘改期', '改绑定', '出口封锁', '引擎注销'])(
  '驱动启动期间%s，启动返回后不可偷投', async change => {
    const h = await setup();
    const main = await h.mains.observe('s');
    let closing: Promise<void> | undefined;
    const stop = change === '磁盘改期' ? { ...waiting, retryAt: now + 1 } : waiting;
    await duringStart(h, async () => {
      if (change === '暂停') h.busy.add('hold:s');
      if (change === '后台') h.busy.add('background:s');
      if (change === '压缩') h.busy.add('quota:s');
      if (change === '卡片') void main.cards.intent('确认');
      if (change === '同值重写 stop') h.stops.set('s', waiting);
      if (change === '磁盘改期') h.store.writeStop('s', stop, now);
      if (change === '改绑定') h.mains.updated({ ...main.binding.info,
        account: { ...main.binding.info.account, accountId: 'b' } });
      if (change === '出口封锁') await h.f.setEgress('blocked');
      if (change === '引擎注销') closing = h.f.disposeEngine();
    });
    await closing;
    expect(h.f.requests).toEqual([]);
    expect(h.stops.get('s')).toEqual(stop);
    expect(h.store.pending('s')).toEqual(old);
    expect([...h.store.inflight()]).toEqual([]);
    if (change === '出口封锁') expect(h.onError).toHaveBeenCalledWith('s', expect.objectContaining({ code: 'EGRESS_BLOCKED' }));
    else expect(h.onError).not.toHaveBeenCalled();
  },
);

it('驱动启动时关机，等检查退出才关库，未接受的输入不投递', async () => {
  const h = await setup({ restart: true });
  const close = vi.spyOn(h.store, 'close');
  let shutdown: Promise<void> | undefined;
  await duringStart(h, async () => {
    shutdown = h.runtime.dispose();
    await drain();
    expect(h.jobs.size).toBe(0);
    expect(close).not.toHaveBeenCalled();
  });
  await shutdown;
  expect(h.f.requests).toEqual([]);
  expect(close).toHaveBeenCalledOnce();
  expect(h.onError).not.toHaveBeenCalled();
});

it('启动中释放旧观察者并排队删除，同号重建后只有新订阅可投', async () => {
  const h = await setup();
  const first = await h.registry.session('s');
  let removing: Promise<void> | undefined;
  await duringStart(h, async () => {
    await h.mains.release('s');
    removing = first.remove();
  });
  await removing;
  expect(h.f.requests).toEqual([]);
  seed(h.f);
  for (const item of old) h.store.enqueue('s', item);
  h.stops.set('s', waiting);
  expect(await h.registry.session('s')).not.toBe(first);
  await h.poll();
  expect(h.f.requests).toEqual([]);
  await h.subscribe();
  await h.settle();
  delivered(h);
  expect(h.onError).not.toHaveBeenCalled();
});

it('启动中最后一端离开，新输入已排在恢复命令之后，仍按老一、老二、新输入交付', async () => {
  const h = await setup({ restart: true });
  const session = await h.registry.session('s');
  const send = vi.spyOn(session, 'send');
  let sending: Promise<unknown> | undefined;
  await duringStart(h, async () => {
    h.bridge.removeClient(h.client);
    sending = h.bridge.handle(page().client, { t: 'send', sessionId: 's', id: 'new',
      cwd: '/work', isNew: false, text: '下一条', mode: 'later' });
    await drain();
    expect(send).toHaveBeenCalledOnce();
    expect(h.f.requests).toEqual([]);
  });
  await sending;
  await drain();
  expect(h.f.requests.map(request => request.messages.map(message => message.messageId))).toEqual([
    ['old-1'], ['old-2'], ['new'],
  ]);
  expect(h.store.pending('s')).toEqual([]);
  expect(h.stops.get('s')).toBeNull();
  expect([...h.store.inflight()]).toEqual([]);
  expect(h.onError).not.toHaveBeenCalled();
});

it('删除命令排在订阅接管前，旧命令作废，同号同队列的新实例须另行订阅', async () => {
  const h = await setup();
  const session = await h.registry.session('s');
  const accounts = h.f.adapter.accounts;
  const gate = latch(), entered = latch();
  vi.spyOn(h.f.adapter, 'accounts').mockImplementationOnce(async () => {
    entered.release();
    await gate.wait;
    return accounts();
  });
  const config = session.configure({ account: session.record.account });
  const removing = session.remove();
  const resume = vi.spyOn(session, 'resumeQueue');
  try {
    await entered.wait;
    await h.subscribe();
    await drain();
    expect(resume).toHaveBeenCalledOnce();
  } finally { gate.release(); }
  await Promise.all([config, removing]);
  seed(h.f);
  for (const item of old) h.store.enqueue('s', item);
  h.stops.set('s', waiting);
  const fresh = await h.mains.observe('s');
  await h.settle();
  expect(fresh.session).not.toBe(session);
  expect(h.f.requests).toEqual([]);
  expect(h.store.pending('s')).toEqual(old);
  expect(h.onError).not.toHaveBeenCalled();
  await h.subscribe();
  await h.settle();
  delivered(h);
});

it('账号检查结束时注册中心已撤销句柄，不向旧会话排入恢复命令', async () => {
  const h = await setup();
  const session = await h.registry.session('s');
  const resume = vi.spyOn(session, 'resumeQueue');
  const current = vi.spyOn(h.registry, 'isCurrent');
  const accounts = vi.spyOn(h.f.adapter, 'accounts');
  h.canResume.mockImplementationOnce(() => {
    current.mockReturnValue(false);
    return true;
  });
  await h.subscribe();
  await h.settle();
  expect(accounts).not.toHaveBeenCalled();
  expect(resume).not.toHaveBeenCalled();
  expect(h.f.requests).toEqual([]);
  expect(h.store.pending('s')).toEqual(old);
  expect(h.onError).not.toHaveBeenCalled();
});

it('句柄仍有效时，启动报告的会话关闭不可被当成删除吞掉', async () => {
  const h = await setup();
  const session = await h.registry.session('s');
  const { driver } = await h.registry.placement.driver(session.record.account);
  vi.spyOn(driver, 'start').mockRejectedValueOnce(fault('SESSION_CLOSED', '上游会话关闭'));
  await h.subscribe();
  await h.settle();
  expect(h.onError).toHaveBeenCalledWith('s', expect.objectContaining({ code: 'SESSION_CLOSED' }));
  expect(h.store.pending('s')).toEqual(old);
  await h.subscribe();
  await h.settle();
  delivered(h);
});

it('接管钩子拒绝其他本机库的同号观察者、已中止的订阅和关闭后的调用，不挂任何检查', async () => {
  const h = await setup();
  const other = await setup();
  const main = await h.mains.observe('s');
  const foreign = await other.mains.observe('s');
  const client = new AbortController();
  expect(h.queue.onSubscribe(foreign, client.signal)).toBeUndefined();
  client.abort();
  expect(h.queue.onSubscribe(main, client.signal)).toBeUndefined();
  await h.queue.dispose();
  expect(h.queue.onSubscribe(main, new AbortController().signal)).toBeUndefined();
  expect(h.canResume).not.toHaveBeenCalled();
  expect(h.f.requests).toEqual([]);
  expect(other.f.requests).toEqual([]);
});

it('文件库重启，认领时未指定模型，交给驱动选择默认值，仍只投两条原输入', async () => {
  const h = await setup({ restart: 'adopt' });
  const session = await h.registry.session('s');
  expect(h.store.get('s')).toMatchObject({ model: '', native: { kind: 'fake', id: 's' } });
  const { driver } = await h.registry.placement.driver(session.record.account);
  const start = vi.spyOn(driver, 'start');
  await h.poll();
  await Promise.all([h.subscribe(), h.subscribe(page().client)]);
  await h.settle();
  delivered(h);
  expect(h.canResume).toHaveBeenCalledOnce();
  expect(h.canResume).toHaveBeenCalledWith(expect.objectContaining({ model: '' }));
  expect(start).toHaveBeenCalledOnce();
  expect(start.mock.calls[0][0].model).toBeUndefined();
  expect(h.store.get('s')?.model).toBe('');
  expect(h.onError).not.toHaveBeenCalled();
});

it('认领的缺省模型仍受宿主检查，启动中暂停，解除后重订阅可继续', async () => {
  const h = await setup({ restart: 'adopt' });
  const original = h.store.pending('s');
  h.canResume.mockReturnValueOnce(false);
  await h.subscribe();
  await h.settle();
  expect(h.canResume).toHaveBeenCalledOnce();
  expect(h.f.requests).toEqual([]);
  await duringStart(h, () => { h.busy.add('hold:s'); });
  expect(h.f.requests).toEqual([]);
  expect(h.stops.get('s')).toEqual(waiting);
  expect(h.store.pending('s')).toEqual(original);
  h.busy.clear();
  await h.subscribe();
  await h.settle();
  delivered(h);
  expect(h.onError).not.toHaveBeenCalled();
});

it('损坏的记录缺少 model 字段时保留队列', async () => {
  const h = await setup({ patch: { model: undefined }, stop: null });
  expect(h.store.get('s')).not.toHaveProperty('model');
  await h.subscribe();
  await h.settle();
  expect(h.canResume).not.toHaveBeenCalled();
  expect(h.f.requests).toEqual([]);
  expect(h.store.pending('s')).toEqual(old);
});
