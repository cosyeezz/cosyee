import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { EngineMessage, EngineQueueItem } from '@cosyee/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { fixture } from './fake-adapter.js';
import { seedBlockedHead } from '../testing/blockedHead.js';

const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
const msg = (messageId: string): EngineMessage => ({ messageId, content: [{ type: 'text', text: messageId }] });
const pending = (id: string): EngineQueueItem => ({ ...msg(id), mode: 'queue', at: 1 });
const compact: EngineQueueItem = { ...pending('a'), state: 'held', heldReason: 'compact' };
const restart = (id: string): EngineQueueItem => ({ ...pending(id), state: 'held', heldReason: 'restart' });
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function host(database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite')) {
  const notifications: string[][] = [];
  const f = fixture(true, { database, onEvent: (_, event) => {
    if (event.kind === 'queue') notifications.push(event.data.items.map(item => item.messageId));
  } });
  cleanups.push(() => f.dispose());
  return { f, database, notifications };
}

async function setup(initial?: EngineQueueItem[], options: {
  ephemeral?: boolean; interrupted?: boolean; blocked?: boolean; starting?(): void; accept?(ids: string[]): void;
} = {}) {
  const h = host();
  const { f } = h;
  const { store, mailbox: box } = f.registry;
  const create = f.adapter.createDriver;
  f.adapter.createDriver = async ctx => {
    const driver = await create(ctx);
    const start = driver.start;
    driver.start = async (spec, emit) => {
      const live = await start(spec, emit);
      options.starting?.();
      return { ...live, async prompt(request) {
        if (options.accept) return options.accept(request.messages.map(item => item.messageId));
        await live.prompt(request);
      } };
    };
    return driver;
  };
  if (initial) {
    const account = { type: f.type, machine: f.registry.machine, accountId: 'a' };
    store.save({ sessionId: 's', kind: 'chat', account, cwd: f.cwd, model: 'one', revision: 0, createdAt: 1, lastActiveAt: 1 });
    if (options.interrupted) store.start('s', { turnId: 'old', startedBy: 'engine', startedAt: 1, messageIds: [] });
    for (const item of initial) store.enqueue('s', item);
  } else await (await f.registry.get(f.type)).open({ sessionId: 's', cwd: f.cwd, ephemeral: options.ephemeral });
  const blocked = options.blocked ? seedBlockedHead(store, 's') : undefined;
  const s = await f.registry.session('s');
  const queued = (...ids: string[]) => {
    const queue = s.state().queue;
    expect(queue.map(item => item.messageId)).toEqual(ids);
    expect(store.pending('s')).toEqual(options.ephemeral ? [] : queue);
  };
  const sent = () => f.requests.map(request => request.messages.map(item => item.messageId));
  return { ...h, store, s, box, queued, sent, blocked };
}

it('受理前只有会话暂扣，另一个从文件加载的句柄看不到未受理消息', async () => {
  const { box, database, store, queued, notifications } = await setup();
  await box.hold('s', 'compact');
  queued();
  expect(store.seen('s', 'a')).toBe(false);
  expect(notifications).toEqual([]);
  const cold = host(database);
  const restored = await cold.f.registry.session('s');
  expect(restored.accepted('a')).toBe(false);
  expect(restored.state().queue).toEqual([]);
  expect(cold.f.registry.mailbox.recoveryPermit('s', () => restored)).toBeUndefined();
  await cold.f.registry.mailbox.wakeHead('s');
  expect(cold.f.requests).toEqual([]);
});

it('受理才发布并持久化；撤回后迟到同号受理不能复活', async () => {
  const { box, s, queued, notifications } = await setup();
  await box.hold('s', 'compact');
  expect(await s.unqueue('a')).toBe(false);
  expect(await box.cancel('s', 'b')).toMatchObject({ ok: false, code: 404 });
  queued();
  expect(notifications).toEqual([]);
  expect(await s.send(msg('c'))).toEqual({ state: 'queued' });
  queued('c');
  expect(s.state().queue).toMatchObject([{ state: 'held', heldReason: 'compact' }]);
  expect(await s.unqueue('c')).toBe(true);
  expect(await s.send(msg('c'))).toEqual({ state: 'duplicate' });
  queued();
  expect(notifications).toEqual([['c'], []]);
});

it('压缩暂扣挡住普通发送且不能立即发送；放行后按原序逐条单投', async () => {
  const { box, s, queued, sent } = await setup();
  await box.hold('s', 'compact');
  for (const id of ['a', 'b', 'c']) expect(await s.send(msg(id))).toEqual({ state: 'queued' });
  await expect(s.sendNow('a')).rejects.toMatchObject({ code: 'CONFLICT' });
  await nextTurn();
  queued('a', 'b', 'c');
  expect(sent()).toEqual([]);
  await box.release('s', 'compact');
  await box.release('s', 'compact');
  await nextTurn();
  expect(sent()).toEqual([['a'], ['b'], ['c']]);
  queued();
});

it.each([['compact', 'handoff'], ['compact', 'switch'], ['compact', 'restart'],
  ['handoff', 'switch'], ['handoff', 'restart'], ['switch', 'restart']] as const)('%s 转 %s 先加后解，新消息已落库但不提前投', async (first, second) => {
  const { box, s, queued, sent } = await setup();
  await box.hold('s', first);
  await s.send(msg('a'));
  await box.hold('s', second);
  await s.send(msg('b'));
  queued('a', 'b');
  for (const entry of s.state().queue) expect(entry.meta?.holdReasons).toEqual(expect.arrayContaining([first, second]));
  await box.release('s', first);
  await nextTurn();
  queued('a', 'b');
  expect(sent()).toEqual([]);
  await box.release('s', second);
  await nextTurn();
  expect(sent()).toEqual([['a'], ['b']]);
  queued();
});

it('撤去暂扣队首即继续交付后面的普通消息', async () => {
  const { s, queued, sent } = await setup([compact]);
  await s.warm();
  await s.send(msg('b'));
  await nextTurn();
  expect(sent()).toEqual([]);
  expect(await s.unqueue('a')).toBe(true);
  await nextTurn();
  expect(sent()).toEqual([['b']]);
  queued();
});

it('重启暂扣后系统直投不吸收队列，下一次普通发送才按原序放行', async () => {
  const { s, queued, sent } = await setup([restart('a')]);
  await s.send({ ...msg('b'), source: 'peer' });
  await nextTurn();
  expect(sent()).toEqual([]);
  queued('a', 'b');
  expect(s.state().queue[0]).toMatchObject({ state: 'held', heldReason: 'restart' });
  await s.send({ ...msg('retry'), source: 'system' }, () => true);
  await nextTurn();
  expect(sent()).toEqual([['retry']]);
  queued('a', 'b');
  await s.send(msg('c'));
  await nextTurn();
  expect(sent()).toEqual([['retry'], ['a'], ['b'], ['c']]);
  queued();
});

it('第二条更新失败时整批回滚，内存与通知均不提前变化', async () => {
  const { box, s, database, queued, notifications, sent } = await setup();
  await s.warm();
  await box.hold('s', 'compact');
  await s.send(msg('a'));
  await s.send(msg('b'));
  const before = structuredClone(s.state().queue);
  const db = new DatabaseSync(database);
  try {
    db.exec(`CREATE TRIGGER reject_second BEFORE UPDATE OF item ON inputs
      WHEN OLD.s='s' AND OLD.id='b' BEGIN SELECT RAISE(ABORT,'拒绝第二条更新'); END;`);
    await expect(box.release('s', 'compact')).rejects.toThrow();
    await nextTurn();
    expect(s.state().queue).toEqual(before);
    queued('a', 'b');
    expect(notifications).toEqual([['a'], ['a', 'b']]);
    expect(sent()).toEqual([]);
    db.exec('DROP TRIGGER reject_second');
    await box.release('s', 'compact');
    await nextTurn();
    expect(sent()).toEqual([['a'], ['b']]);
    queued();
  } finally { db.close(); }
});

it.each(['switch', 'restart'] as const)('%s 暂扣中用户消息插入失败不改原件，同号重试只发布一次完整入队', async reason => {
  const { box, s, database, store, queued, notifications, sent } = await setup(reason === 'restart' ? [restart('a'), restart('b')] : []);
  await s.warm();
  if (reason === 'switch') {
    await box.hold('s', reason);
    await s.send(msg('a'));
    await s.send(msg('b'));
  }
  const before = s.state().queue;
  expect(before.map(item => item.heldReason)).toEqual(['restart', 'restart']);
  queued('a', 'b');
  const offset = notifications.length;
  const db = new DatabaseSync(database);
  try {
    db.exec(`CREATE TRIGGER reject_user BEFORE INSERT ON inputs
      WHEN NEW.s='s' AND NEW.id='new' BEGIN SELECT RAISE(ABORT,'拒绝新用户消息'); END;`);
    await expect(s.send(msg('new'))).rejects.toMatchObject({ code: 'INTERNAL' });
    await nextTurn();
    expect(s.state().queue).toEqual(before);
    expect(store.pending('s')).toEqual(before);
    expect(store.seen('s', 'new')).toBe(false);
    expect(notifications.slice(offset)).toEqual([]);
    expect(s.busy).toBe(false);
    expect(sent()).toEqual([]);
    db.exec('DROP TRIGGER reject_user');
    expect(await s.send(msg('new'))).toEqual({ state: 'queued' });
    expect(await s.send(msg('new'))).toEqual({ state: 'duplicate' });
    await nextTurn();
    if (reason === 'restart') {
      expect(notifications.slice(offset)).toEqual([['a', 'b', 'new'], ['b', 'new'], ['new'], []]);
      expect(sent()).toEqual([['a'], ['b'], ['new']]);
      queued();
    } else {
      expect(notifications.slice(offset)).toEqual([['a', 'b', 'new']]);
      queued('a', 'b', 'new');
    }
  } finally { db.close(); }
});

it.each(['重启', '中断'])('%s恢复不能误发加载后同句柄新增的暂扣', async mode => {
  const { box, s, queued, sent } = await setup([], { interrupted: mode === '中断' });
  await box.hold('s', 'compact');
  await s.send(msg('new'));
  if (mode === '重启') expect(box.recoveryPermit('s', () => s)).toBeUndefined();
  else await s.resumeInterrupted('old', '续接', () => true);
  await nextTurn();
  expect(sent()).toEqual([]);
  queued('new');
});

it('冷中断续接将已加载的两类暂扣和普通消息按原序合并一次', async () => {
  const { s, f, queued, store } = await setup([compact, pending('b'), restart('c')], { interrupted: true });
  await s.resumeInterrupted('old', '续接', () => true);
  await nextTurn();
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0].messages).toMatchObject([
    { source: 'system', content: [{ type: 'text', text: '续接' }] },
    { messageId: 'a' }, { messageId: 'b' }, { messageId: 'c' },
  ]);
  expect(store.hasInflight('s', 'old')).toBe(false);
  queued();
});

it('带错误停卡的中断仍可显式续接，不使用普通冷批次的拒签条件', async () => {
  const { s, box, store, sent, queued } = await setup([pending('a')], { interrupted: true });
  store.writeStop('s', { kind: 'transient', state: 'waiting', at: 1, attempts: 1, reason: '暂停', error: '启动失败' }, 1);
  expect(box.recoveryPermit('s', () => s)).toBeUndefined();
  await s.resumeInterrupted('old', '续接', () => true);
  await nextTurn();
  expect(sent()).toEqual([[expect.any(String), 'a']]);
  expect(store.hasInflight('s', 'old')).toBe(false);
  queued();
});

it.each(['switch', 'handoff'] as const)('中断恢复不能把持久的 %s 当旧 restart 放行', async reason => {
  const item = { ...restart('a'), meta: { holdReasons: [reason] } };
  const { s, sent, store } = await setup([item], { interrupted: true });
  await s.resumeInterrupted('old', '续接', () => true);
  expect(sent()).toEqual([]);
  expect(store.hasInflight('s', 'old')).toBe(true);
  expect(store.pending('s')).toEqual([item]);
  expect(store.receipts.hasPending('s')).toBe(false);
});

it('冷中断队列中间有 started 时整队不交付，保留原中断', async () => {
  const interrupted: EngineQueueItem[] = [compact, { ...pending('b'), state: 'started' }, restart('c')];
  const { s, queued, sent, store } = await setup(interrupted, { interrupted: true });
  await s.resumeInterrupted('old', '续接', () => true);
  await nextTurn();
  expect(sent()).toEqual([]);
  expect(store.hasInflight('s', 'old')).toBe(true);
  expect(s.state().queue).toEqual(interrupted);
  queued('a', 'b', 'c');
});

it.each(['普通', '系统'])('临时会话%s直投期间只在内存排队、去重和放行', async mode => {
  const { f, s, store, queued, sent, notifications } = await setup(undefined, { ephemeral: true });
  await s.warm();
  f.script([{ kind: 'gate', id: 'retry' }]);
  if (mode === '系统') await s.send({ ...msg('retry'), source: 'system' }, () => true);
  else await s.send(msg('retry'));
  expect(await s.send(msg('a'))).toEqual({ state: 'queued' });
  const before = s.state().queue;
  const offset = notifications.length;
  expect(await s.send(msg('a'))).toEqual({ state: 'duplicate' });
  await nextTurn();
  expect(s.state().queue).toEqual(before);
  queued('a');
  expect(store.seen('s', 'a')).toBe(false);
  expect(notifications.slice(offset)).toEqual([]);
  expect(sent()).toEqual([['retry']]);
  const user = { ...msg('new'), source: 'user' as const };
  expect(await s.send(user)).toEqual({ state: 'queued' });
  expect(await s.send(user)).toEqual({ state: 'duplicate' });
  f.release('retry');
  await nextTurn();
  expect(notifications.slice(offset)).toEqual([['a', 'new'], ['new'], []]);
  expect(sent()).toEqual([['retry'], ['a'], ['new']]);
  queued();
  expect(store.get('s')).toBeUndefined();
  for (const id of ['a', 'retry', 'new']) expect(store.seen('s', id)).toBe(false);
});

it('另一句柄改写第二条时，旧恢复许可失效且第一条不放行', async () => {
  const { s, box, database, store, notifications, sent } = await setup([restart('a'), restart('b')]);
  const before = s.state().queue;
  const other = await host(database).f.registry.session('s');
  const permit = box.recoveryPermit('s', () => s);
  expect(permit).toBeDefined();
  const content = msg('新版').content;
  expect(other.store.updatePending('s', before[1], { ...before[1], content })).toBe(true);
  const latest = [before[0], { ...before[1], content }];
  expect(store.pending('s')).toEqual(latest);
  expect(permit!()).toBe(false);
  await nextTurn();
  expect(store.pending('s')).toEqual(latest);
  expect(s.state().queue).toEqual(before);
  expect(notifications).toEqual([]);
  expect(sent()).toEqual([]);
});

it.each(['队首', '批次', '暂扣队首续接'])('%s已受理但尚未开轮时不能放行、撤回或替换其中的暂扣', async mode => {
  const interrupted = mode === '批次' ? [pending('b'), compact] : [compact];
  const prompts: string[][] = [];
  const { s, box, store, notifications, queued } = await setup(interrupted, { interrupted: mode !== '队首', accept: ids => prompts.push(ids) });
  if (mode === '队首') {
    box.clearHoldSync('s', 'compact');
    expect(notifications.splice(0)).toEqual([['a']]);
    await s.sendNow('a');
  } else await s.resumeInterrupted('old', '续接', () => true);
  expect(prompts).toEqual(mode === '队首' ? [['a']] : [[expect.any(String), ...interrupted.map(item => item.messageId)]]);
  expect(s.busy).toBe(true);
  await box.release('s', 'compact');
  expect(await box.cancel('s', 'a')).toMatchObject({ ok: false, code: 409 });
  expect(await s.send({ ...msg('a'), content: msg('new').content })).toEqual({ state: 'duplicate' });
  expect(await s.unqueue('a')).toBe(false);
  expect(s.state().queue).toEqual(mode === '队首' ? [pending('a')] : interrupted);
  queued(...interrupted.map(item => item.messageId));
  expect(store.seen('s', 'new')).toBe(false);
  expect(notifications).toEqual([]);
  expect(prompts).toHaveLength(1);
});

it.each(['compact', 'switch'] as const)('等待驱动启动时出现%s，原件已持久化且不重复投递', async reason => {
  let accepted = false;
  const { s, box, store, notifications, queued, sent } = await setup([], { starting() {
    accepted = store.seen('s', 'a');
    void box.hold('s', reason);
  } });
  expect(await s.send(msg('a'))).toEqual({ state: 'queued' });
  expect(accepted).toBe(true);
  expect(await s.send({ ...msg('a'), content: msg('暂扣内容').content })).toEqual({ state: 'duplicate' });
  expect(sent()).toEqual([]);
  queued('a');
  expect(s.state().queue).toMatchObject([{ content: msg('a').content, meta: { holdReasons: [reason] } }]);
  expect(notifications).toEqual([['a'], ['a']]);
  await box.release('s', reason);
  await nextTurn();
  expect(sent()).toEqual([['a']]);
  queued();
});

it('暂扣队首后的普通消息不能立即发送，也不能打断正在受理的消息', async () => {
  const prompts: string[][] = [];
  const { s, box, store, notifications } = await setup(undefined, { accept: ids => prompts.push(ids) });
  const live = await s.start();
  let interrupts = 0;
  live.interrupt = async () => { interrupts++; };
  await s.send(msg('active'));
  expect(prompts).toEqual([['active']]);
  expect(s.busy).toBe(true);
  await box.hold('s', 'compact');
  await s.send(msg('a'));
  expect(await s.send(msg('b'))).toEqual({ state: 'queued' });
  const before = s.state().queue;
  const saved = store.pending('s');
  expect(before.map(item => item.messageId)).toEqual(['active', 'a', 'b']);
  expect(saved).toEqual([{ ...msg('active'), mode: 'queue', at: expect.any(Number) }, ...before.slice(1)]);
  await expect(s.sendNow('b')).rejects.toMatchObject({ code: 'CONFLICT' });
  await nextTurn();
  expect(interrupts).toBe(0);
  expect(s.busy).toBe(true);
  expect(prompts).toEqual([['active']]);
  expect(s.state().queue).toEqual(before);
  expect(store.pending('s')).toStrictEqual(saved);
  expect(notifications).toEqual([['active'], ['active', 'a'], ['active', 'a', 'b']]);
});

it('普通发送的 system 和 peer 消息只排队，新用户消息才放行重启暂扣并按序单投', async () => {
  const { s, queued, sent } = await setup([restart('a'), restart('b')]);
  await s.warm();
  const before = s.state().queue;
  expect(before).toEqual([restart('a'), restart('b')]);
  expect(await s.send({ ...msg('sys'), source: 'system' })).toEqual({ state: 'queued' });
  await nextTurn();
  expect(sent()).toEqual([]);
  queued('a', 'b', 'sys');
  expect(s.state().queue.slice(0, 2)).toEqual(before);
  expect(await s.send({ ...msg('peer'), source: 'peer' })).toEqual({ state: 'queued' });
  await nextTurn();
  expect(sent()).toEqual([]);
  queued('a', 'b', 'sys', 'peer');
  expect(s.state().queue).toMatchObject([...before, { source: 'system' }, { source: 'peer' }]);
  expect(await s.send({ ...msg('new'), source: 'user' })).toEqual({ state: 'queued' });
  await nextTurn();
  expect(sent()).toEqual([['a'], ['b'], ['sys'], ['peer'], ['new']]);
  queued();
});

it.each(['未准入', '启动时拒绝'])('%s再预热也不能投递加载的暂扣', async mode => {
  let allowed = true;
  const items = [mode === '未准入' ? compact : restart('c')];
  const { s, queued, sent, notifications } = await setup(items, { starting() { allowed = false; } });
  if (mode === '启动时拒绝') {
    const permit = s.registry.mailbox.recoveryPermit('s', () => allowed ? s : undefined);
    await s.warm();
    expect(permit?.()).toBe(false);
    expect(allowed).toBe(false);
  }
  await s.warm();
  await nextTurn();
  expect(sent()).toEqual([]);
  expect(s.state().queue).toEqual(items);
  queued(items[0].messageId);
  expect(notifications).toEqual([]);
});

it.each(['disabled', 'missing', 'blocked'])('冷恢复账号或出口不可用 %s，不启动、不丢原件', async state => {
  const { f } = host();
  const { store, machine } = f.registry;
  const account = { type: f.type, machine, accountId: state === 'blocked' ? 'a' : state };
  store.save({ sessionId: 's', kind: 'chat', account, cwd: f.cwd, model: 'one', revision: 0, createdAt: 1, lastActiveAt: 1 });
  const items = [restart('a'), restart('b')];
  for (const q of items) store.enqueue('s', q);
  const s = await f.registry.session('s');
  if (state === 'blocked') await f.setEgress('blocked');
  store.writeStop('s', { kind: 'transient', state: 'waiting', at: 1, attempts: 1, reason: '暂停' }, 1);
  const stop = store.readStopRow('s');
  const permit = f.registry.mailbox.recoveryPermit('s', () => s);
  expect(permit).toBeDefined();
  await expect(s.warm()).rejects.toMatchObject({ code: state === 'blocked' ? 'EGRESS_BLOCKED'
    : state === 'missing' ? 'ACCOUNT_NOT_FOUND' : 'ACCOUNT_UNAVAILABLE' });
  expect(s.live).toBeUndefined();
  expect(store.readStopRow('s')).toEqual(stop);
  expect(store.pending('s', true)).toEqual(items);
  expect(store.receipts.blocked('s')).toEqual([]);
  expect(f.requests).toEqual([]);
});

it.each(['正常', '启动暂停', '切显式模型'])('缺省模型的冷恢复也要复核许可：%s', async change => {
  const { f, database } = host();
  const account = { type: f.type, machine: f.registry.machine, accountId: 'a' };
  const items = [restart('a'), restart('b')];
  f.registry.store.save({ sessionId: 's', kind: 'chat', account, cwd: f.cwd, model: '', native: { kind: 'fake', id: 's' },
    revision: 0, createdAt: 1, lastActiveAt: 1 });
  for (const q of items) f.registry.store.enqueue('s', q);
  await f.dispose();
  const cold = host(database).f;
  const s = await cold.registry.session('s');
  const { store } = cold.registry;
  const { driver } = await cold.registry.placement.driver(account);
  const start = driver.start.bind(driver);
  let allowed = true;
  const starts = vi.fn(start).mockImplementationOnce(async (spec, emit) => {
    const live = await start(spec, emit);
    if (change === '启动暂停') allowed = false;
    return live;
  });
  driver.start = starts;
  if (change === '切显式模型') {
    const configuring = s.configure({ model: 'two' });
    const stale = cold.registry.mailbox.recoveryPermit('s', () => s);
    await configuring;
    expect(stale?.()).toBe(false);
    expect(cold.requests).toEqual([]);
    expect(store.pending('s', true)).toEqual(items);
  }
  const issue = () => cold.registry.mailbox.recoveryPermit('s', () => allowed ? s : undefined);
  const refused = issue();
  allowed = false;
  expect(refused?.()).toBe(false);
  expect(starts).not.toHaveBeenCalled();
  allowed = true;
  const permit = issue();
  await s.warm();
  expect(permit?.()).toBe(change !== '启动暂停');
  if (change === '启动暂停') {
    expect(cold.requests).toEqual([]);
    expect(store.pending('s', true)).toEqual(items);
    allowed = true;
    expect(issue()?.()).toBe(true);
  }
  await nextTurn();
  expect(starts).toHaveBeenCalledOnce();
  expect(starts.mock.calls[0][0].model).toBe(change === '切显式模型' ? 'two' : undefined);
  expect(store.get('s')?.model).toBe(change === '切显式模型' ? 'two' : '');
  expect(cold.requests.map(r => r.messages.map(q => q.messageId))).toEqual([['a'], ['b']]);
  expect(store.pending('s', true)).toEqual([]);
});

it.each(['driver.start', 'prompt 未开轮', 'prompt 已开轮'])('冷恢复 %s 关停等待串行交付才关库', async phase => {
  const items = [pending('a')];
  const { f, s, store, sent, blocked } = await setup(items, { blocked: true });
  const { driver } = await f.registry.placement.driver(s.record.account);
  const start = driver.start.bind(driver);
  let unblock!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { unblock = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const close = vi.spyOn(store, 'close');
  const prompt = vi.fn();
  driver.start = vi.fn(start).mockImplementationOnce(async (spec, emit) => {
    if (phase === 'driver.start') { entered(); await gate; }
    const live = await start(spec, emit);
    const send = live.prompt.bind(live);
    live.prompt = async request => {
      prompt();
      if (phase === 'prompt 已开轮') await send(request);
      entered(); await gate;
    };
    return live;
  });
  const interrupted = phase === 'driver.start';
  expect(await f.registry.mailbox.resolve('s', blocked!, interrupted ? 'confirm' : 'discard')).toEqual({ ok: true });
  expect(prompt).not.toHaveBeenCalled();
  const work = interrupted ? s.resumeInterrupted(store.inflightTurnId('s')!, '续接', () => f.registry.isCurrent(s)) : s.warm();
  await Promise.race([ready, work]);
  const stopped = vi.fn();
  // 注销引擎通过 shutdown 串行清退会话；普通 close 在注销后不再接受新命令。
  const closing = s.shutdown().then(stopped);
  const shutdown = f.dispose();
  try {
    await nextTurn();
    expect(stopped).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(store.pending('s', true)).toEqual(phase === 'prompt 已开轮' ? [] : items);
    expect(prompt).toHaveBeenCalledTimes(phase === 'driver.start' ? 0 : 1);
  } finally { unblock(); await Promise.all([work, closing, shutdown]); }
  expect(close).toHaveBeenCalledOnce();
  expect(stopped).toHaveBeenCalledOnce();
  expect(sent()).toEqual(phase === 'prompt 已开轮' ? [['a']] : []);
  expect(prompt).toHaveBeenCalledTimes(phase === 'driver.start' ? 0 : 1);
});

it('冷恢复准入后加载的两类暂扣和中间普通消息按原序逐轮单投', async () => {
  const { s, box, queued, sent, notifications } = await setup([compact, pending('b'), restart('c')]);
  box.clearHoldSync('s', 'compact');
  expect(notifications.splice(0)).toEqual([['a', 'b', 'c']]);
  await s.sendNow('a');
  const released = notifications.length;
  expect(box.recoveryPermit('s', () => s)?.()).toBe(true);
  expect(notifications.splice(released, 1)).toEqual([['b', 'c']]);
  await nextTurn();
  expect(sent()).toEqual([['a'], ['b'], ['c']]);
  expect(notifications).toEqual([['b', 'c'], ['c'], []]);
  queued();
});

it.each(['换进程', '暂停', '换号', '撤回'] as const)('首轮结束后%s，应用新设置只续发仍获准的原队首一次', async change => {
  let starts = 0;
  const { f, s, box, queued, sent } = await setup([compact, restart('b')], { starting() { starts++; } });
  const observe = f.registry.options.onEvent!;
  let action: Promise<unknown> | undefined;
  f.registry.options.onEvent = (id, event) => {
    observe(id, event);
    if (event.kind !== 'turn.end') return;
    f.registry.options.onEvent = observe;
    s.restart = true;
    if (change === '暂停' || change === '换号') box.applyHoldSync('s', change === '暂停' ? 'restart' : 'switch');
    if (change === '暂停') action = s.suspend();
    if (change === '换号') action = s.configure({ account: { ...s.describe().account, accountId: 'b' } });
    if (change === '撤回') action = box.cancel('s', 'b');
  };
  box.clearHoldSync('s', 'compact');
  expect(box.recoveryPermit('s', () => s)?.()).toBe(true);
  await s.warm();
  await action;
  await nextTurn();
  if (change === '换号') expect(s.describe().account.accountId).toBe('b');
  if (change === '换进程') expect(starts).toBe(2);
  expect(sent()).toEqual(change === '换进程' ? [['a'], ['b']] : [['a']]);
  if (change === '暂停' || change === '换号') queued('b');
  else queued();
});

it('整理放行首项出队通知重入新增暂扣，旧队尾和新暂扣均不继承准入', async () => {
  const { f, s, box, queued, sent, notifications } = await setup([compact, restart('c')]);
  box.clearHoldSync('s', 'compact');
  expect(notifications.splice(0)).toEqual([['a', 'c']]);
  const onEvent = f.registry.options.onEvent!;
  f.registry.options.onEvent = (sessionId, event) => {
    onEvent(sessionId, event);
    if (event.kind !== 'queue') return;
    f.registry.options.onEvent = onEvent;
    void box.hold('s', 'compact');
    void s.send({ ...msg('new'), source: 'peer' });
  };
  await s.sendNow('a');
  await nextTurn();
  expect(sent()).toEqual([['a']]);
  expect(notifications).toEqual([['c'], ['c'], ['c', 'new']]);
  expect(s.state().queue).toMatchObject([{ messageId: 'c', meta: { holdReasons: expect.arrayContaining(['compact', 'restart']) } },
    { messageId: 'new', state: 'held', heldReason: 'compact' }]);
  queued('c', 'new');
});
