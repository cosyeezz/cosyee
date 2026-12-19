import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { EngineMessage, EngineQueueItem } from '@cosyee/shared';
import { afterEach, expect, it } from 'vitest';
import { fixture } from './fake-adapter.js';

const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
const msg = (messageId: string): EngineMessage => ({ messageId, content: [{ type: 'text', text: messageId }] });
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

async function setup(options: {
  ephemeral?: boolean;
  interrupted?: EngineQueueItem[];
  hooks?: Parameters<typeof interceptDriver>[1];
} = {}) {
  const h = host();
  const { f } = h;
  const { store } = f.registry;
  if (options.interrupted) {
    const account = { type: f.type, machine: f.registry.machine, accountId: 'a' };
    store.save({ sessionId: 's', kind: 'chat', account, cwd: f.cwd, model: 'one',
      revision: 0, createdAt: 1, lastActiveAt: 1 });
    store.start('s', { turnId: 'old', startedBy: 'engine', startedAt: 1, messageIds: [] });
    for (const item of options.interrupted) store.enqueue('s', item);
  } else {
    if (options.hooks) interceptDriver(f, options.hooks);
    await (await f.registry.get(f.type)).open({ sessionId: 's', cwd: f.cwd, ephemeral: options.ephemeral });
  }
  const s = await f.registry.session('s');
  const queued = (...ids: string[]) => {
    const queue = s.state().queue;
    expect(queue.map(item => item.messageId)).toEqual(ids);
    expect(store.pending('s')).toEqual(options.ephemeral ? [] : queue);
  };
  const sent = () => f.requests.map(request => request.messages.map(item => item.messageId));
  return { ...h, store, s, held: s.compactHeld, queued, sent };
}

it('受理前只有内存票据，另一个从文件加载的句柄看不到它', async () => {
  const { held, database, store, queued, notifications } = await setup();
  held.hold(msg('a'), undefined, 'ticket');
  expect(held.any()).toBe(true);
  queued();
  expect(store.seen('s', 'a')).toBe(false);
  expect(notifications).toEqual([]);
  const cold = host(database);
  const restored = await cold.f.registry.session('s');
  expect(restored.compactHeld.any()).toBe(false);
  expect(restored.state().queue).toEqual([]);
  await restored.resumeQueue(() => true);
  expect(cold.f.requests).toEqual([]);
});

it('受理才发布并持久化；撤回票据或已受理消息后，迟到受理都不能复活', async () => {
  const { held, s, queued, notifications } = await setup();
  held.hold(msg('a'), undefined, 'first');
  expect(held.take('a')).toEqual(msg('a'));
  held.settle('a', 'first', true);
  held.hold(msg('b'), undefined, 'second');
  held.settle('b', 'second', false);
  held.settle('b', 'second', true);
  queued();
  expect(notifications).toEqual([]);
  held.hold(msg('c'), undefined, 'third');
  held.settle('c', 'third', true);
  queued('c');
  expect(s.state().queue).toMatchObject([{ state: 'held', heldReason: 'compact' }]);
  expect(await s.unqueue('c')).toBe(true);
  held.settle('c', 'third', true);
  queued();
  expect(notifications).toEqual([['c'], []]);
});

it('压缩暂扣挡住普通发送且不能立即发送；放行后按原序逐条单投', async () => {
  const { held, s, queued, sent } = await setup();
  held.hold(msg('a'));
  expect(await s.send(msg('b'))).toEqual({ state: 'queued' });
  held.hold(msg('c'));
  await expect(s.sendNow('a')).rejects.toMatchObject({ code: 'CONFLICT' });
  await nextTurn();
  queued('a', 'b', 'c');
  expect(sent()).toEqual([]);
  held.release('send');
  held.release('send');
  await nextTurn();
  expect(sent()).toEqual([['a'], ['b'], ['c']]);
  queued();
});

it('撤去暂扣队首即继续交付后面的普通消息', async () => {
  const { held, s, queued, sent } = await setup();
  held.hold(msg('a'));
  await s.send(msg('b'));
  await nextTurn();
  expect(sent()).toEqual([]);
  expect(await s.unqueue('a')).toBe(true);
  await nextTurn();
  expect(sent()).toEqual([['b']]);
  queued();
});

it('转为重启暂扣后系统直投不吸收队列，下一次普通发送才按原序放行', async () => {
  const { held, s, queued, sent } = await setup();
  held.hold(msg('a'));
  await s.send(msg('b'));
  held.release('restart');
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
  const { held, s, database, queued, notifications, sent } = await setup();
  await s.warm();
  held.hold(msg('a'));
  held.hold(msg('b'));
  const before = structuredClone(s.state().queue);
  const db = new DatabaseSync(database);
  try {
    db.exec(`CREATE TRIGGER reject_second BEFORE UPDATE OF item ON inputs
      WHEN OLD.s='s' AND OLD.id='b' BEGIN SELECT RAISE(ABORT,'拒绝第二条更新'); END;`);
    expect(() => held.release('send')).toThrow();
    await nextTurn();
    expect(s.state().queue).toEqual(before);
    queued('a', 'b');
    expect(notifications).toEqual([['a'], ['a', 'b']]);
    expect(sent()).toEqual([]);
    db.exec('DROP TRIGGER reject_second');
    held.release('send');
    await nextTurn();
    expect(sent()).toEqual([['a'], ['b']]);
    queued();
  } finally { db.close(); }
});

it('换号受理写入失败保留旧项与票据，同票重试只发布一次替换', async () => {
  const { held, database, queued, notifications, store } = await setup();
  held.hold(msg('old'));
  held.hold(msg('new'), 'old', 'ticket');
  const db = new DatabaseSync(database);
  try {
    db.exec(`CREATE TRIGGER reject_new BEFORE INSERT ON inputs
      WHEN NEW.s='s' AND NEW.id='new' BEGIN SELECT RAISE(ABORT,'拒绝替换'); END;`);
    expect(() => held.settle('new', 'ticket', true)).toThrow();
    queued('old');
    expect(store.seen('s', 'new')).toBe(false);
    expect(notifications).toEqual([['old']]);
    db.exec('DROP TRIGGER reject_new');
    held.settle('new', 'ticket', true);
    held.settle('new', 'ticket', true);
    queued('new');
    expect(notifications).toEqual([['old'], ['new']]);
  } finally { db.close(); }
});

const pending = (id: string): EngineQueueItem => ({ ...msg(id), mode: 'queue', at: 1 });
const compact: EngineQueueItem = { ...pending('a'), state: 'held', heldReason: 'compact' };
const restart: EngineQueueItem = { ...pending('c'), state: 'held', heldReason: 'restart' };

it.each(['订阅', '中断'])('%s恢复不能误发加载后同句柄新增的暂扣', async mode => {
  const { held, s, queued, sent } = await setup({ interrupted: [] });
  held.hold(msg('new'));
  if (mode === '订阅') await s.resumeQueue(() => true);
  else await s.resumeInterrupted('old', '续接', () => true);
  await nextTurn();
  expect(sent()).toEqual([]);
  queued('new');
});

it('冷中断续接将已加载的两类暂扣和普通消息按原序合并一次', async () => {
  const { s, f, queued, store } = await setup({ interrupted: [compact, pending('b'), restart] });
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

it('冷中断队列中间有 started 时整队不交付，保留原中断', async () => {
  const interrupted: EngineQueueItem[] = [compact, { ...pending('b'), state: 'started' }, restart];
  const { s, queued, sent, store } = await setup({ interrupted });
  await s.resumeInterrupted('old', '续接', () => true);
  await nextTurn();
  expect(sent()).toEqual([]);
  expect(store.hasInflight('s', 'old')).toBe(true);
  expect(s.state().queue).toEqual(interrupted);
  queued('a', 'b', 'c');
});

it('临时会话的暂扣、去重和放行只在内存中生效', async () => {
  const { held, s, store, queued, sent } = await setup({ ephemeral: true });
  await s.warm();
  held.hold(msg('a'), undefined, 'ticket');
  held.settle('a', 'ticket', true);
  expect(await s.send(msg('a'))).toEqual({ state: 'duplicate' });
  queued('a');
  expect(store.seen('s', 'a')).toBe(false);
  held.release('send');
  await nextTurn();
  expect(sent()).toEqual([['a']]);
  queued();
  expect(store.get('s')).toBeUndefined();
  expect(store.seen('s', 'a')).toBe(false);
});

it('另一句柄已改写第二条时，旧队列放行冲突并回滚第一条', async () => {
  const { s, held, database, store, notifications, sent } = await setup();
  held.hold(msg('a'));
  held.hold(msg('b'));
  const before = s.state().queue;
  const other = await host(database).f.registry.session('s');
  const content = msg('新版').content;
  other.compactHeld.hold({ messageId: 'b', content });
  const latest = [before[0], { ...before[1], content }];
  expect(store.pending('s')).toEqual(latest);

  expect(() => held.release('send')).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
  await nextTurn();
  expect(store.pending('s')).toEqual(latest);
  expect(s.state().queue).toEqual(before);
  expect(notifications).toEqual([['a'], ['a', 'b']]);
  expect(sent()).toEqual([]);
});

function interceptDriver(f: ReturnType<typeof host>['f'], hooks: {
  starting?(): void;
  accept?(ids: string[]): void;
}) {
  const create = f.adapter.createDriver;
  f.adapter.createDriver = async ctx => {
    const driver = await create(ctx);
    const start = driver.start;
    driver.start = async (spec, emit) => {
      const live = await start(spec, emit);
      hooks.starting?.();
      return { ...live, async prompt(request) {
        if (hooks.accept) return hooks.accept(request.messages.map(item => item.messageId));
        await live.prompt(request);
      } };
    };
    return driver;
  };
}

it.each(['队首', '批次'])('%s已受理但尚未开轮时不能放行、撤回或替换其中的暂扣', async mode => {
  const interrupted = mode === '队首' ? [compact] : [pending('b'), compact];
  const { f, s, held, store, notifications, queued } = await setup({ interrupted });
  const prompts: string[][] = [];
  interceptDriver(f, { accept: ids => prompts.push(ids) });
  if (mode === '队首') await s.resumeQueue(() => true);
  else await s.resumeInterrupted('old', '续接', () => true);
  expect(prompts).toEqual(mode === '队首' ? [['a']] : [[expect.any(String), 'b', 'a']]);
  expect(s.busy).toBe(true);

  const conflict = expect.objectContaining({ code: 'CONFLICT' });
  expect(() => held.release('send')).toThrow(conflict);
  expect(() => held.take('a')).toThrow(conflict);
  expect(() => held.hold(msg('new'), 'a')).toThrow(conflict);
  expect(await s.unqueue('a')).toBe(false);
  expect(s.state().queue).toEqual(interrupted);
  queued(...interrupted.map(item => item.messageId));
  expect(store.seen('s', 'new')).toBe(false);
  expect(notifications).toEqual([]);
  expect(prompts).toHaveLength(1);
});

it.each(['临时票', '已受理'])('等待驱动启动时出现同号%s，普通发送复查后不重复投递', async phase => {
  const { f, s, held, store, notifications, queued, sent } = await setup({ interrupted: [] });
  const content = msg('暂扣内容').content;
  interceptDriver(f, { starting() {
    held.hold({ messageId: 'a', content }, undefined, 'ticket');
    if (phase === '已受理') held.settle('a', 'ticket', true);
  } });

  expect(await s.send(msg('a'))).toEqual({ state: 'duplicate' });
  expect(sent()).toEqual([]);
  if (phase === '临时票') {
    queued();
    expect(store.seen('s', 'a')).toBe(false);
    expect(notifications).toEqual([]);
    held.settle('a', 'ticket', true);
  }
  queued('a');
  expect(s.state().queue).toMatchObject([{ content, heldReason: 'compact' }]);
  expect(notifications).toEqual([['a']]);
  held.release('send');
  await nextTurn();
  expect(sent()).toEqual([['a']]);
  queued();
});

it('用户消息插入失败不放行重启暂扣，同号重试只发布一次完整入队', async () => {
  const { s, held, database, store, queued, notifications, sent } = await setup();
  await s.warm();
  held.hold(msg('a'));
  held.hold(msg('b'));
  held.release('restart');
  const before = s.state().queue;
  expect(before.map(item => item.heldReason)).toEqual(['restart', 'restart']);
  queued('a', 'b');
  const offset = notifications.length;
  const user = msg('new');
  const db = new DatabaseSync(database);
  try {
    db.exec(`CREATE TRIGGER reject_user BEFORE INSERT ON inputs
      WHEN NEW.s='s' AND NEW.id='new' BEGIN SELECT RAISE(ABORT,'拒绝新用户消息'); END;`);
    await expect(s.send(user)).rejects.toMatchObject({ code: 'INTERNAL' });
    await nextTurn();
    expect(s.state().queue).toEqual(before);
    expect(store.pending('s')).toEqual(before);
    expect(store.seen('s', 'new')).toBe(false);
    expect(notifications.slice(offset)).toEqual([]);
    expect(s.busy).toBe(false);
    expect(sent()).toEqual([]);

    db.exec('DROP TRIGGER reject_user');
    expect(await s.send(user)).toEqual({ state: 'queued' });
    await nextTurn();
    expect(notifications.slice(offset)).toEqual([['a', 'b', 'new'], ['b', 'new'], ['new'], []]);
    expect(sent()).toEqual([['a'], ['b'], ['new']]);
    queued();
  } finally { db.close(); }
});

it('暂扣队首后的普通消息不能立即发送，也不能打断正在受理的消息', async () => {
  const prompts: string[][] = [];
  const { s, held, store, notifications } = await setup({
    hooks: { accept: ids => prompts.push(ids) },
  });
  const live = await s.start();
  let interrupts = 0;
  live.interrupt = async () => { interrupts++; };
  await s.send(msg('active'));
  expect(prompts).toEqual([['active']]);
  expect(s.busy).toBe(true);
  held.hold(msg('a'));
  expect(await s.send(msg('b'))).toEqual({ state: 'queued' });
  const before = s.state().queue;
  const saved = store.pending('s');
  expect(before.map(item => item.messageId)).toEqual(['a', 'b']);
  expect(saved).toEqual([{ ...msg('active'), mode: 'queue', at: expect.any(Number) }, ...before]);

  await expect(s.sendNow('b')).rejects.toMatchObject({ code: 'CONFLICT' });
  await nextTurn();
  expect(interrupts).toBe(0);
  expect(s.busy).toBe(true);
  expect(prompts).toEqual([['active']]);
  expect(s.state().queue).toEqual(before);
  expect(store.pending('s')).toStrictEqual(saved);
  expect(notifications).toEqual([['a'], ['a', 'b']]);
});

it('临时会话仅首次新用户发送放行重启暂扣，重复发送和系统直投不提前放行', async () => {
  const { s, held, store, queued, sent, notifications } = await setup({ ephemeral: true });
  await s.warm();
  held.hold(msg('a'));
  held.release('restart');
  const before = s.state().queue;
  expect(before).toMatchObject([{ state: 'held', heldReason: 'restart' }]);
  const offset = notifications.length;
  expect(await s.send(msg('a'))).toEqual({ state: 'duplicate' });
  await s.send({ ...msg('retry'), source: 'system' }, () => true);
  await nextTurn();
  expect(s.state().queue).toEqual(before);
  queued('a');
  expect(notifications.slice(offset)).toEqual([]);
  expect(sent()).toEqual([['retry']]);

  const user = { ...msg('new'), source: 'user' as const };
  expect(await s.send(user)).toEqual({ state: 'queued' });
  expect(await s.send(user)).toEqual({ state: 'duplicate' });
  await nextTurn();
  expect(notifications.slice(offset)).toEqual([['a', 'new'], ['new'], []]);
  expect(sent()).toEqual([['retry'], ['a'], ['new']]);
  queued();
  expect(store.get('s')).toBeUndefined();
  for (const id of ['a', 'retry', 'new']) expect(store.seen('s', id)).toBe(false);
});

it('普通发送的 system 和 peer 消息只排队，新用户消息才放行重启暂扣并按序单投', async () => {
  const { s, held, queued, sent } = await setup();
  await s.warm();
  held.hold(msg('a'));
  held.hold(msg('b'));
  held.release('restart');
  const before = s.state().queue;
  expect(before).toMatchObject([
    { messageId: 'a', state: 'held', heldReason: 'restart' },
    { messageId: 'b', state: 'held', heldReason: 'restart' },
  ]);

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

it('未获订阅准入时预热不能投递加载的压缩暂扣', async () => {
  const { s, queued, sent, notifications } = await setup({ interrupted: [compact] });
  await s.warm();
  await nextTurn();
  expect(sent()).toEqual([]);
  expect(s.state().queue).toEqual([compact]);
  queued('a');
  expect(notifications).toEqual([]);
});

it('订阅恢复在驱动启动后被拒绝，再预热也不能投递加载的重启暂扣', async () => {
  const { f, s, queued, sent, notifications } = await setup({ interrupted: [restart] });
  let allowed = true;
  interceptDriver(f, { starting() { allowed = false; } });
  await s.resumeQueue(() => allowed);
  expect(allowed).toBe(false);
  await s.warm();
  await nextTurn();
  expect(sent()).toEqual([]);
  expect(s.state().queue).toEqual([restart]);
  queued('c');
  expect(notifications).toEqual([]);
});

it('订阅准入后加载的两类暂扣和中间普通消息按原序逐轮单投', async () => {
  const { s, queued, sent, notifications } = await setup({ interrupted: [compact, pending('b'), restart] });
  await s.resumeQueue(() => true);
  await nextTurn();
  expect(sent()).toEqual([['a'], ['b'], ['c']]);
  expect(notifications).toEqual([['b', 'c'], ['c'], []]);
  queued();
});

it('订阅恢复首项出队通知重入新增暂扣，旧队尾和新暂扣均不继承准入', async () => {
  const { f, s, held, queued, sent, notifications } = await setup({ interrupted: [compact, restart] });
  const onEvent = f.registry.options.onEvent!;
  f.registry.options.onEvent = (sessionId, event) => {
    onEvent(sessionId, event);
    if (event.kind !== 'queue') return;
    f.registry.options.onEvent = onEvent;
    held.hold(msg('new'));
  };
  await s.resumeQueue(() => true);
  await nextTurn();
  expect(sent()).toEqual([['a']]);
  expect(notifications).toEqual([['c'], ['c', 'new']]);
  expect(s.state().queue).toMatchObject([restart, { messageId: 'new', state: 'held', heldReason: 'compact' }]);
  queued('c', 'new');
});
