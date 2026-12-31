import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import type { EngineEvent, EngineQueueItem } from '@cosyee/shared';
import { fault, notSent, type DriverEvent, type DriverSession } from '../contract.js';
import { fixture } from './fake-adapter.js';
import { accountKey } from './common.js';
import { seedBlockedHead } from '../testing/blockedHead.js';
import { currentStartSignal, START_TIMEOUT_MS } from './startAttempt.js';

const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
type Prompt = Parameters<DriverSession['prompt']>[0];
const database = () => join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
const msg = (messageId: string, text = messageId) => ({ messageId, content: [{ type: 'text' as const, text }] });
const queued = (id: string, text = id): EngineQueueItem => ({ ...msg(id, text), mode: 'queue', at: 1 });
const tail = () => [queued('second', '同文'), queued('third', '同文')];

// 只在首次装库时传 seed；重开必须由新 registry 原样读回，不能再 save 或 enqueue。
async function open(file: string, seed?: EngineQueueItem[]) {
  const events: EngineEvent[] = [];
  const prompts: Prompt[] = [];
  const reservations: EngineQueueItem[][] = [];
  const hooks: { prompt?(request: Prompt): Promise<void>; event?(event: EngineEvent): void } = {};
  const f = fixture(true, { database: file, onEvent(_, event) { events.push(event); hooks.event?.(event); } });
  let reader: InstanceType<typeof DatabaseSync> | undefined;
  try {
    const { registry } = f;
    const { store } = registry;
    if (seed) {
      const account = { type: f.type, machine: registry.machine, accountId: 'a' };
      store.save({ sessionId: 's', kind: 'chat', account, cwd: f.cwd, model: 'one',
        revision: 0, createdAt: 1, lastActiveAt: 1 });
      for (const item of seed) store.enqueue('s', item);
    }
    const s = await registry.session('s');
    const db = reader = new DatabaseSync(file);
    const { driver } = await registry.placement.driver(s.record.account);
    const start = driver.start.bind(driver);
    let emit!: (event: DriverEvent) => void;
    driver.start = async (spec, callback) => {
      emit = callback;
      const live = await start(spec, callback);
      return { ...live, async prompt(request: Prompt) {
        prompts.push(request);
        reservations.push(store.receipts.blocked('s').map(row => row.item));
        if (hooks.prompt) return hooks.prompt(request);
        await live.prompt(request);
      } };
    };
    return {
      s, store, db, driver, events, prompts, reservations, hooks, emit: (event: DriverEvent) => emit(event),
      async dispose() {
        try { await f.dispose(); } finally { db.close(); }
      },
    };
  } catch (error) {
    reader?.close();
    await f.dispose();
    throw error;
  }
}

type Host = Awaited<ReturnType<typeof open>>;
function startEvent(request: Prompt): DriverEvent {
  return { kind: 'turn.start', data: {
    turnId: request.turnId, messageIds: request.messages.map(m => m.messageId),
    startedBy: 'message', startedAt: Date.now(), anchor: request.turnId,
  } };
}

function expectNoStart(h: Host) {
  expect(h.events.filter(e => e.kind === 'turn.start' ||
    (e.kind === 'message' && (e.data as { type?: string }).type === 'cosyee_user'))).toEqual([]);
  for (const table of ['turns', 'inflight', 'frames']) {
    expect(h.db.prepare("SELECT 1 FROM " + table + " WHERE s='s'").all()).toEqual([]);
  }
}

async function expectBlocked(h: Host, attempt: string) {
  const { s } = h;
  const first = msg('first', '同文');
  const check = () => {
    expect(s.state().queue).toMatchObject([{ ...first, state: 'started' }, ...tail().map(({ messageId, content }) => ({ messageId, content }))]);
    expect(s.store.pending('s')).toMatchObject([first, msg('second', '同文'), msg('third', '同文')]);
    expect(s.store.receipts.blocked('s')).toMatchObject([{ attempt, item: first }]);
    expect(h.prompts).toEqual([]);
  };
  check();
  await s.registry.mailbox.wakeHead('s');
  await s.warm();
  expect(await s.unqueue('first')).toBe(false);
  await expect(s.sendNow('second')).rejects.toMatchObject({ code: 'CONFLICT' });
  await nextTurn();
  check();
}

async function expectDelivered(h: Host, expected: ReturnType<typeof msg>[]) {
  await nextTurn();
  const { s } = h;
  expect(s.state().queue).toEqual([]);
  expect(s.store.pending('s')).toEqual([]);
  expect(s.store.receipts.blocked('s')).toEqual([]);
  await s.registry.mailbox.wakeHead('s');
  await nextTurn();
  expect(h.prompts).toMatchObject(expected.map(message => ({ messages: [message] })));
  expect(h.reservations).toMatchObject(expected.map(message => [message]));
  expect(h.events.filter(e => e.kind === 'turn.start')).toMatchObject(
    h.prompts.map(p => ({ data: { turnId: p.turnId } })));
  for (const [i, message] of expected.entries()) {
    expect(s.store.seen('s', message.messageId)).toBe(true);
    expect(h.db.prepare("SELECT t FROM frames WHERE s='s' AND json_extract(data,'$.uuid')=?")
      .all(message.messageId)).toEqual([{ t: h.prompts[i]!.turnId }]);
  }
}

it('持久直发已受理未开轮，重启只允许双击重发一次，换号后队尾保序', async () => {
  const snapshot = database();
  const before = await open(database(), []);
  let attempt: string;
  try {
    before.hooks.prompt = async () => {
      // 独立连接能取得写锁：调用驱动时不能仍持有预留事务。
      before.db.exec('BEGIN IMMEDIATE; ROLLBACK;');
    };
    const first = msg('first', '同文');
    expect(await before.s.send(first)).toMatchObject({ state: 'started' });
    expect(before.prompts).toMatchObject([{ messages: [first] }]);
    expect(before.reservations).toMatchObject([[first]]);
    for (const item of tail()) expect(await before.s.send(msg(item.messageId, '同文'))).toMatchObject({ state: 'queued' });
    const blocked = before.s.store.receipts.blocked('s');
    expect(blocked).toMatchObject([{ item: first }]);
    attempt = blocked[0]!.attempt;
    expectNoStart(before);
    // 抽取关停前已提交的库，避免正常 close 的退出回调改变截断点。
    before.db.prepare('VACUUM INTO ?').run(snapshot);
    expect(before.prompts).toHaveLength(1);
  } finally { await before.dispose(); }

  const h = await open(snapshot);
  try {
    await expectBlocked(h, attempt);
    const resend = () => h.s.registry.mailbox.resolve('s', 'first', 'resend');
    expect(await Promise.all([resend(), resend()])).toMatchObject([{ ok: true }, { ok: false, code: 409 }]);
    await nextTurn();
    expect(h.prompts).toEqual([]);
    await h.s.warm();
    await nextTurn();
    expect(h.prompts).toHaveLength(3);
    const id = h.prompts[0]!.messages[0]!.messageId;
    expect(id).toBeTruthy();
    expect(['first', 'second', 'third']).not.toContain(id);
    expect(h.s.store.receipts.resolve('s', attempt, 'discard')).toBe(false);
    expect(await h.s.send(msg('first', '同文'))).toMatchObject({ state: 'duplicate' });
    await expectDelivered(h, [msg(id, '同文'), msg('second', '同文'), msg('third', '同文')]);
  } finally { await h.dispose(); }
});

it.each(['撤回后一条', '本实例撤尾', '用户新发', '改设置', '准备中撤尾', '队首另加重启扣'] as const)('结清重发后%s，按现有顺序恰好单投且不越扣', async change => {
  const file = database();
  const first = queued('first');
  const before = await open(file, [first, ...tail()]);
  try {
    const { account, cwd } = before.s.record;
    expect(before.store.receipts.reserve('s', randomUUID(), [first], 'prompt', {
      binding: JSON.stringify([accountKey(account), cwd]),
    })).toBeTruthy();
  } finally { await before.dispose(); }
  const h = await open(file);
  try {
    const start = h.driver.start.bind(h.driver);
    // spyOn 会在代理底层重定义 start，导致能力包装器重入。通过 setter 只装饰夹具入口。
    const starts = vi.fn<typeof start>(async (...args) => {
      const live = await start(...args);
      if (change === '改设置') live.configure = async () => ({ model: { effective: 'next-start' } });
      return live;
    });
    h.driver.start = starts;
    const withdraw = () => expect(h.store.receipts.withdraw('s', 'third')).toBe(true);
    if (change === '准备中撤尾') starts.mockImplementationOnce(async (...args) => {
      const live = await start(...args); withdraw(); return live;
    });
    h.hooks.prompt = async request => { h.emit(startEvent(request)); };
    expect(await h.s.registry.mailbox.resolve('s', 'first', 'resend')).toEqual({ ok: true });
    await nextTurn();
    expect(h.prompts).toEqual([]);
    expect(starts).not.toHaveBeenCalled();
    await h.s.warm();
    await nextTurn();
    expect(h.prompts).toHaveLength(1);
    const id = h.prompts[0]!.messages[0]!.messageId;
    expect(id).not.toBe('first');
    if (change === '撤回后一条') withdraw(); // 另一写方已撤回，当前实例只能从预留复核发现变化。
    if (change === '本实例撤尾') expect(await h.s.unqueue('third')).toBe(true);
    if (change === '用户新发') expect(await h.s.send(msg('fourth'))).toEqual({ state: 'queued' });
    if (change === '改设置') {
      await h.s.configure({ model: 'two' });
      expect(h.s.restart).toBe(true);
    }
    if (change === '队首另加重启扣') {
      const second = tail()[0];
      expect(h.store.updatePending('s', second, { ...second, state: 'held', heldReason: 'restart' })).toBe(true);
    }
    h.hooks.prompt = undefined;
    h.emit({ kind: 'turn.end', data: { outcome: 'ok' } });
    await nextTurn();
    if (change === '队首另加重启扣') {
      expect(h.prompts).toHaveLength(1);
      expect(h.store.pending('s')).toMatchObject([{ messageId: 'second', heldReason: 'restart' }, { messageId: 'third' }]);
      expect(reserved(h)).toEqual([]);
      return;
    }
    expect(starts).toHaveBeenCalledTimes(change === '改设置' ? 2 : 1);
    const expected = [msg(id, 'first'), msg('second', '同文')];
    if (change !== '撤回后一条' && change !== '本实例撤尾' && change !== '准备中撤尾') expected.push(msg('third', '同文'));
    if (change === '用户新发') expected.push(msg('fourth'));
    await expectDelivered(h, expected);
  } finally { await h.dispose(); }
});

it('直发启动被拒可同 ID 重试；预留提交失败明确报错，未调用驱动且原消息可重试', async () => {
  const h = await open(database(), []);
  const start = vi.spyOn(h.driver, 'start').mockRejectedValueOnce(fault('INVALID_ARGUMENT', '拒绝启动'));
  try {
    await expect(h.s.send(msg('first'))).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(start).toHaveBeenCalledOnce();
    expect(h.prompts).toEqual([]);
    expect(h.s.store.seen('s', 'first')).toBe(false);
    expect(h.s.store.receipts.blocked('s')).toEqual([]);
    expectNoStart(h);
    expect(await h.s.send(msg('first'))).toMatchObject({ state: 'started' });
    expect(await h.s.send(msg('first'))).toMatchObject({ state: 'duplicate' });
    expect(start).toHaveBeenCalledTimes(2);
    await expectDelivered(h, [msg('first')]);
  } finally { start.mockRestore(); await h.dispose(); }

  const file = database();
  const failed = await open(file, []);
  const item = msg('persist', '保留这条消息的原文');
  try {
    const { s, db } = failed;
    const { receipts } = s.store;
    const reserve = receipts.reserve.bind(receipts);
    // 入队已提交后才布置故障。让真实预留写入成功、在 COMMIT 检查延迟外键时失败。
    const attempt = vi.spyOn(receipts, 'reserve').mockImplementationOnce((...params) => {
      const tables = db.prepare("SELECT name FROM pragma_table_list WHERE schema='main' AND type='table' " +
        "AND substr(name,1,7)<>'sqlite_'").all();
      db.exec(`
        CREATE TABLE receipt_parent(id INTEGER PRIMARY KEY);
        CREATE TABLE receipt_child(id INTEGER REFERENCES receipt_parent(id) DEFERRABLE INITIALLY DEFERRED);
      `);
      // 不依赖凭证表的私有名称。故障只在本库缺少父行时生效，不改连接设置。
      for (const [i, row] of tables.entries()) {
        const name = String(row.name).replaceAll('"', '""');
        for (const op of ['INSERT', 'UPDATE']) {
          db.exec(`CREATE TRIGGER fail_reserve_${i}_${op} AFTER ${op} ON "${name}"
            WHEN NOT EXISTS (SELECT 1 FROM receipt_parent WHERE id=1)
            BEGIN INSERT INTO receipt_child VALUES(1); END;`);
        }
      }
      return reserve(...params);
    });
    try {
      const failure = await s.send(item).then(
        () => { throw new Error('预留提交失败却未拒绝直发'); },
        (error: unknown) => error,
      );
      if (!(failure instanceof Error) || !('error' in failure)) throw failure;
      const message = '消息投递预留失败，本次未发送，请从队列重试。';
      expect(failure).toMatchObject({ code: 'INTERNAL', message });
      expect(failure.error).toStrictEqual({
        code: 'INTERNAL', message, retryable: true,
        detail: { phase: 'delivery-reservation', sent: false, messageId: item.messageId },
      });
      expect(JSON.stringify(failure.error)).not.toMatch(/FOREIGN KEY|SQLITE|receipt_child|receipt_parent|保留这条消息的原文/i);
      await nextTurn();
      expect(attempt).toHaveBeenCalledOnce();
      const result = attempt.mock.results[0];
      expect(result?.type).toBe('throw');
      const reservation: unknown = result?.value;
      if (!(reservation instanceof Error)) throw new Error('预留未抛出错误对象');
      expect(reservation.constructor.name).toBe('DeliveryReservationError');
      expect(reservation).toMatchObject({
        cause: { message: expect.stringContaining('FOREIGN KEY constraint failed') },
      });
    } finally { attempt.mockRestore(); }
    expect(failed.prompts).toEqual([]);
    expectNoStart(failed);
    expect(receipts.blocked('s')).toEqual([]);
    expect(s.state().queue).toMatchObject([item]);
    expect(s.store.pending('s')).toMatchObject([item]);
    expect(db.prepare('SELECT id FROM receipt_child').all()).toEqual([]);
    db.exec('INSERT INTO receipt_parent VALUES(1)');
  } finally { await failed.dispose(); }

  const retry = await open(file);
  try {
    expect(retry.s.state().queue).toMatchObject([item]);
    await retry.s.sendNow(item.messageId);
    await expectDelivered(retry, [item]);
  } finally { await retry.dispose(); }
});

it('已打开的空会话收到信箱预留后明确拒收：原件仍持久排队，不误报结果不明', async () => {
  const h = await open(database(), []);
  try {
    const item = queued('first');
    h.store.enqueue('s', item);
    h.hooks.prompt = async () => { throw fault('INVALID_ARGUMENT', '明确拒收'); };
    expect(await h.s.prepareDelivery(item)).toMatchObject({ status: 'ready' });
    const claim = h.store.receipts.reserve('s', randomUUID(), [item], 'prompt');
    if (!claim) throw new Error('未能预留');
    expect(await h.s.deliverReserved(item, claim)).toEqual({ status: 'deferred', error: '明确拒收' });
    expect(h.store.pending('s')).toEqual([item]);
    expect(h.store.receipts.hasPending('s')).toBe(false);
  } finally { await h.dispose(); }
});

it('追溯只读且按句柄隔离：同号重试只更新真实驱动尝试，缺回执不算失败', async () => {
  const h = await open(database(), []);
  const other = await open(database(), []);
  try {
    const item = msg('first', 'secret-body');
    h.s.renderInput = body => ({ body, driverPrefix: 'secret-prefix', committed() {} });
    h.hooks.prompt = async () => {
      expect(h.s.receiptTrace('first')).toMatchObject({ status: 'attempted', attempt: 1 });
      throw fault('INVALID_ARGUMENT', 'secret-error');
    };
    await expect(h.s.send(item)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const failed = h.s.receiptTrace('first');
    expect(failed).toMatchObject({ status: 'failed', evidence: 'rejected', system: 'unknown' });
    expect(JSON.stringify(failed)).not.toContain('secret');
    expect(other.s.receiptTrace('first')).toBeUndefined();
    h.hooks.prompt = async () => { throw fault('TRANSPORT_LOST', 'secret-error'); };
    await expect(h.s.send(item)).rejects.toThrow();
    const unknown = h.s.receiptTrace('first');
    expect(unknown).toMatchObject({ status: 'unknown', attempt: 2 });
    expect(JSON.stringify(unknown)).not.toContain('secret');
    expect(h.prompts[1]!.messages[0]!.content).toEqual([{ type: 'text', text: 'secret-prefix' }, ...item.content]);
    h.emit(startEvent(h.prompts[1]!));
    expect(h.s.receiptTrace('first')).toMatchObject({ status: 'accepted', evidence: 'turn.start', attempt: 2 });
    expect(await h.s.send(item)).toMatchObject({ state: 'duplicate' });
    expect(h.prompts).toHaveLength(2);
    expect(h.s.receiptTrace('first')?.attempt).toBe(2);
    expect(item.content).toEqual([{ type: 'text', text: 'secret-body' }]);
  } finally { await h.dispose(); await other.dispose(); }
});

it('驱动开轮后迟拒，不回滚已确认的消息，也不复投', async () => {
  const file = database();
  const h = await open(file, []);
  try {
    h.hooks.prompt = async request => {
      h.emit(startEvent(request));
      throw fault('INVALID_ARGUMENT', '迟到的拒绝');
    };
    expect(await h.s.send(msg('first'))).toMatchObject({ state: 'started' });
    await expectDelivered(h, [msg('first')]);
    expect(h.s.receiptTrace('first')).toMatchObject({ status: 'accepted', evidence: 'turn.start' });
  } finally { await h.dispose(); }
  const reopened = await open(file);
  try {
    expect(reopened.s.receiptTrace('first')).toEqual({ status: 'accepted', evidence: 'history', position: 'prompt',
      driverGeneration: null, attempt: null, system: 'unknown' });
    expect(await reopened.s.send(msg('first'))).toMatchObject({ state: 'duplicate' });
    await reopened.s.warm();
    await nextTurn();
    expect(reopened.prompts).toEqual([]);
    expect(reopened.s.store.pending('s')).toEqual([]);
    expect(reopened.s.store.receipts.blocked('s')).toEqual([]);
  } finally { await reopened.dispose(); }
});

it('同一开轮报告重入，确认写失败回滚且补确认也失败，不重复外化', async () => {
  const h = await open(database(), []);
  const confirm = vi.spyOn(h.s.store.receipts, 'confirm');
  const acknowledge = vi.spyOn(h.s.store, 'acknowledge');
  try {
    h.db.exec("CREATE TRIGGER fail_ack BEFORE UPDATE OF item ON inputs WHEN OLD.s='s' AND OLD.id='first' " +
      "BEGIN SELECT RAISE(ABORT,'fail'); END;");
    let reentered = false;
    h.hooks.prompt = async request => {
      const report = startEvent(request);
      h.hooks.event = event => {
        if (event.kind !== 'notice' || reentered) return;
        reentered = true;
        h.emit(report);
      };
      h.emit(report);
    };
    expect(await h.s.send(msg('first'))).toMatchObject({ state: 'started' });
    await nextTurn();
    expect(reentered).toBe(true);
    const blocked = h.s.store.receipts.blocked('s');
    expect(blocked).toMatchObject([{ item: msg('first') }]);
    const claim = { sessionId: 's', attempt: blocked[0]!.attempt, kind: 'prompt', ids: ['first'] };
    expect(confirm.mock.calls).toEqual([[claim, expect.any(Function)], [claim, expect.any(Function)]]);
    expect(acknowledge.mock.calls).toEqual([['s', 'first'], ['s', 'first']]);
    expect(acknowledge.mock.results).toMatchObject([
      { type: 'throw', value: { message: 'fail' } },
      { type: 'throw', value: { message: 'fail' } },
    ]);
    expect(h.s.store.pending('s')).toMatchObject([msg('first')]);
    expect(h.events.filter(e => e.kind === 'notice')).toMatchObject([{ data: { code: 'INTERNAL', level: 'warn' } }]);
    expect(await h.s.send(msg('first'))).toMatchObject({ state: 'duplicate' });
    expect(h.prompts).toHaveLength(1);
    expectNoStart(h);
  } finally { acknowledge.mockRestore(); confirm.mockRestore(); await h.dispose(); }
});

it('预留已提交但未调用驱动，重启原位阻断，双击放弃只处置当代并按序继续', async () => {
  const file = database();
  const first = queued('first', '同文');
  const before = await open(file, [first, ...tail()]);
  const attempt = randomUUID();
  try {
    expect(before.s.store.receipts.reserve('s', attempt, [first])).toEqual({
      sessionId: 's', attempt, kind: 'prompt', ids: ['first'],
    });
    expect(before.prompts).toEqual([]);
    expectNoStart(before);
  } finally { await before.dispose(); }
  const h = await open(file);
  try {
    await expectBlocked(h, attempt);
    const discard = () => h.s.registry.mailbox.resolve('s', 'first', 'discard');
    expect(await Promise.all([discard(), discard()])).toMatchObject([{ ok: true }, { ok: false, code: 409 }]);
    await nextTurn();
    expect(h.prompts).toEqual([]);
    await h.s.warm();
    expect(h.s.store.receipts.resolve('s', attempt, 'resend')).toBe(false);
    expect(await h.s.send(msg('first', '同文'))).toMatchObject({ state: 'duplicate' });
    await expectDelivered(h, [msg('second', '同文'), msg('third', '同文')]);
  } finally { await h.dispose(); }
});

it('宿主核对已收到：处置失配回滚补记的轮次、输入帧，重试只补一次且不发队尾', async () => {
  const file = database();
  const first = queued('first');
  const before = await open(file, [first, ...tail()]);
  const attempt = randomUUID();
  try { expect(before.store.receipts.reserve('s', attempt, [first])).toBeTruthy(); }
  finally { await before.dispose(); }
  const h = await open(file);
  try {
    const resolve = () => h.s.registry.mailbox.resolve('s', 'first', 'confirm');
    const write = vi.spyOn(h.store.receipts, 'resolve').mockReturnValueOnce(false);
    await expect(resolve()).rejects.toMatchObject({ code: 'CONFLICT' });
    expectNoStart(h);
    expect(h.store.receipts.blocked('s')).toMatchObject([{ attempt }]);
    expect(await resolve()).toEqual({ ok: true });
    expect(write).toHaveBeenCalledTimes(2);
    expect(h.store.hasInflight('s', attempt)).toBe(true);
    expect(h.store.pending('s')).toEqual(tail());
    expect(h.s.state().queue).toEqual(tail());
    await nextTurn();
    expect(h.prompts).toEqual([]);
  } finally { await h.dispose(); }
});

it.each(['confirm', 'discard'] as const)('未决处置 %s：确认接收交给中断续跑，放弃也不抢发队尾', async action => {
  const file = database();
  const first = queued('first');
  const before = await open(file, [first, ...tail()]);
  const attempt = randomUUID();
  try {
    expect(before.store.receipts.reserve('s', attempt, [first])).toBeTruthy();
  } finally { await before.dispose(); }
  const h = await open(file);
  try {
    const wake = vi.spyOn(h.s.registry.mailbox, 'wakeHead');
    expect(await h.s.registry.mailbox.resolve('s', 'first', action)).toEqual({ ok: true });
    expect(wake).not.toHaveBeenCalled();
    expect(h.store.hasInflight('s', attempt)).toBe(action === 'confirm');
    expect(h.s.busy).toBe(false);
    await nextTurn();
    expect(h.prompts).toEqual([]);
    expect(h.store.pending('s')).toEqual(tail());
    expect(reserved(h)).toEqual([]);
  } finally { await h.dispose(); }
});

it('普通冷队列启动挂起到 900000ms 超时，关库重开后同文异 ID 原序各投一次', async () => {
  const file = database();
  const items = [queued('first', '同文'), ...tail(), queued('last', '末尾')];
  const h = await open(file, items);
  try {
    // 站点和驱动准备的真实 I/O 已完成。只挂起 driver.start，沿用 Session 的 StartAttempt。
    let entered!: () => void;
    const starting = new Promise<void>(resolve => { entered = resolve; });
    let signal: AbortSignal | undefined;
    const start = vi.spyOn(h.driver, 'start').mockImplementationOnce(async () => {
      signal = currentStartSignal();
      entered();
      return new Promise<never>(() => {});
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const work = h.s.sendNow('first');
      const result = expect(work).rejects.toMatchObject({ code: 'TIMEOUT' });
      await Promise.race([starting, result]);
      expect(start).toHaveBeenCalledOnce();
      expect(START_TIMEOUT_MS).toBe(900_000);
      vi.advanceTimersByTime(899_999);
      expect(signal?.aborted).toBe(false);
      vi.advanceTimersByTime(1);
      expect(signal?.aborted).toBe(true);
      await result;
    } finally { vi.useRealTimers(); start.mockRestore(); }
    expect(h.prompts).toEqual([]);
    expect(h.s.state().queue).toEqual(items);
    expect(h.s.store.pending('s')).toEqual(items);
    expect(h.s.store.receipts.blocked('s')).toEqual([]);
    expectNoStart(h);
  } finally { await h.dispose(); }

  const reopened = await open(file);
  try {
    expect(reopened.s.state().queue).toEqual(items);
    expect(reopened.s.store.pending('s')).toEqual(items);
    await reopened.s.sendNow('first');
    await expectDelivered(reopened, [msg('first', '同文'), msg('second', '同文'), msg('third', '同文'), msg('last', '末尾')]);
  } finally { await reopened.dispose(); }
});

function reserved(h: Host) {
  return h.db.prepare(`SELECT id,attempt,kind,position,total FROM delivery_receipts
    WHERE s='s' AND state='reserved' ORDER BY attempt,position`).all();
}

function interruptBatch(h: Host) {
  h.s.store.start('s', { turnId: 'old', startedBy: 'engine', startedAt: 1, messageIds: [] });
  expect(h.s.store.hasInflight('s', 'old')).toBe(true);
  expect(h.s.state().queue).toEqual(tail());
}

it.each(['追加', '重排'])('中断准备期间另一连接%s队列，整批放弃，不占用原件或系统头', async change => {
  const owner = await open(database(), tail());
  try {
    interruptBatch(owner);
    const reserve = owner.store.receipts.reserve.bind(owner.store.receipts);
    const spy = vi.spyOn(owner.store.receipts, 'reserve').mockImplementationOnce((...args) => {
      const item = change === '追加' ? { ...tail()[0]!, messageId: 'outside' } : tail()[0]!;
      if (change === '重排') owner.db.prepare('DELETE FROM inputs WHERE s=? AND id=?').run('s', item.messageId);
      owner.db.prepare('INSERT INTO inputs(s,id,item) VALUES(?,?,?)').run('s', item.messageId, JSON.stringify(item));
      return reserve(...args);
    });
    await owner.s.resumeInterrupted('old', '续接', () => true);
    expect(spy).toHaveBeenCalledOnce();
    expect(owner.prompts).toEqual([]);
    expect(reserved(owner)).toEqual([]);
    expect(owner.store.hasInflight('s', 'old')).toBe(true);
    expect(owner.store.pending('s').map(item => item.messageId)).toEqual(change === '追加'
      ? ['second', 'third', 'outside'] : ['third', 'second']);
  } finally { await owner.dispose(); }
});

it('中断整批受理未开轮，同库活跃占用拒绝重发，冷开冻结系统头和同文两项且保留批外队尾', async () => {
  const file = database(), snapshot = database();
  const owner = await open(file, tail());
  const extra = msg('outside', '批外');
  let head: string, attempt: string;
  const batch = () => [{ ...msg(head, '续接'), source: 'system' }, ...tail()];
  const frozen = (h: Host) => {
    const group = batch();
    expect(h.s.state().queue).toMatchObject([...group.map(item => ({ ...item, state: 'started' })), extra]);
    expect(h.s.store.pending('s')).toMatchObject([...tail(), extra]);
    expect(h.s.store.seen('s', head)).toBe(false);
    expect(h.s.store.receipts.systemHead('s', attempt)).toBe(head);
    expect(h.s.store.receipts.hasPending('s', attempt, 'old')).toBe(true);
    expect(h.s.store.receipts.hasPending('s', attempt, null)).toBe(false);
    expect(reserved(h)).toEqual(group.map(({ messageId: id }, position) =>
      ({ id, attempt, kind: 'prompt', position, total: 3 })));
    expect(h.s.store.receipts.blocked('s')).toMatchObject(group.map(item => ({ attempt, item })));
    expect(h.db.prepare("SELECT t FROM inflight WHERE s='s'").all()).toEqual([{ t: 'old' }]);
    expect(h.db.prepare("SELECT id FROM turns WHERE s='s'").all()).toEqual([{ id: 'old' }]);
    expect(h.db.prepare("SELECT t FROM frames WHERE s='s'").all()).toEqual([]);
    expect(h.events.filter(e => e.kind === 'turn.start')).toEqual([]);
    expect(h.prompts).toEqual([]);
  };
  try {
    interruptBatch(owner);
    owner.hooks.prompt = async () => {};
    await owner.s.resumeInterrupted('old', '续接', () => true);
    expect(owner.prompts).toHaveLength(1);
    const request = owner.prompts[0]!;
    head = request.messages[0]!.messageId;
    expect(head).toBeTruthy();
    expect(['old', 'second', 'third', 'outside']).not.toContain(head);
    expect(request.messages).toMatchObject([msg(head, '续接'), msg('second', '同文'), msg('third', '同文')]);
    for (const { messageId } of request.messages) expect(owner.s.receiptTrace(messageId)).toMatchObject({
      position: 'prompt', status: 'accepted', evidence: 'prompt.resolve', system: 'unknown', attempt: 1,
    });
    expect(owner.reservations).toMatchObject([batch()]);
    attempt = owner.s.store.receipts.blocked('s')[0]!.attempt;
    expect(attempt).toBeTruthy();
    expect(owner.s.busy).toBe(true);
    expect(await owner.s.send(extra)).toEqual({ state: 'queued' });
    const peer = await open(file);
    try {
      frozen(peer);
      const before = structuredClone(peer.s.state().queue);
      const inputs = owner.s.store.pending('s');
      expect(await peer.s.resolveUnknown(head, 'resend')).toBe(false);
      expect(await peer.s.resolveUnknown('third', 'resend')).toBe(false);
      await nextTurn();
      frozen(peer);
      expect(peer.s.state().queue).toStrictEqual(before);
      expect(owner.s.store.pending('s')).toStrictEqual(inputs);
      expect(owner.prompts).toEqual([request]);
      expect(owner.events.filter(e => e.kind === 'turn.start')).toEqual([]);
      owner.db.prepare('VACUUM INTO ?').run(snapshot);
    } finally { await peer.dispose(); }
  } finally { await owner.dispose(); }

  // 只换快照库里的账号，保留原预留；每次换绑后都由新 registry 装载。
  const original = await open(snapshot);
  const { account, cwd } = original.s.record;
  const other = { ...account, accountId: 'b' };
  try {
    frozen(original);
    expect(account.accountId).toBe('a');
    const saved = original.s.store.get('s')!;
    expect(saved).toMatchObject({ account, cwd });
    expect(original.s.store.save({ ...saved, account: other })).toBe(true);
  } finally { await original.dispose(); }

  const switched = await open(snapshot);
  try {
    const { s } = switched;
    expect(s.record).toMatchObject({ account: other, cwd });
    expect(s.busy).toBe(false);
    frozen(switched);
    const before = structuredClone(s.state().queue);
    expect(await s.resolveUnknown(head, 'resend')).toBe(false);
    await nextTurn();
    frozen(switched);
    expect(s.state().queue).toStrictEqual(before);
    const saved = s.store.get('s')!;
    expect(saved).toMatchObject({ account: other, cwd });
    expect(s.store.save({ ...saved, account })).toBe(true);
  } finally { await switched.dispose(); }

  const cold = await open(snapshot);
  try {
    expect(cold.s.record).toMatchObject({ account, cwd });
    expect(cold.s.busy).toBe(false);
    frozen(cold);
    await cold.s.resumeInterrupted('old', '不得再次续接', () => true);
    await cold.s.registry.mailbox.wakeHead('s');
    await nextTurn();
    frozen(cold);
    // 同一预留在原持有者退出后确实可处置。暂不放行新一轮，直接核对换号后的顺序。
    expect(await cold.s.resolveUnknown(head, 'resend')).toBe(true);
    expect(await cold.s.resolveUnknown('second', 'resend')).toBe(false);
    const next = cold.s.state().queue;
    expect(next).toHaveLength(4);
    const ids = next.slice(0, 3).map(item => item.messageId);
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) {
      expect(id).toBeTruthy();
      expect([head, 'second', 'third', 'outside']).not.toContain(id);
    }
    const expected = [msg(ids[0]!, '续接'), msg(ids[1]!, '同文'), msg(ids[2]!, '同文'), extra];
    expect(next).toMatchObject(expected);
    expect(cold.s.store.pending('s')).toMatchObject(expected);
    for (const [position, item] of batch().entries()) {
      expect(cold.db.prepare("SELECT state,replacement FROM delivery_receipts WHERE s='s' AND id=?")
        .get(item.messageId)).toEqual({ state: 'resent', replacement: ids[position] });
    }
    expect(reserved(cold)).toEqual([]);
    expect(cold.prompts).toEqual([]);
  } finally { await cold.dispose(); }
});

it('中断续接与关停交叉，明确拒收可再续，失联保留整组且不误清新代停止记录', async () => {
  for (const code of ['INVALID_ARGUMENT', 'TRANSPORT_LOST'] as const) {
    const file = database();
    const h = await open(file, tail());
    let closing: Promise<void> | undefined;
    let head: string, attempt: string;
    const stop = (host: Host) => host.db.prepare(`SELECT data,updated_at,token FROM stops
      JOIN journal_identity USING(session_id) WHERE session_id='s' AND kind='stop'`).get();
    let newer: ReturnType<typeof stop>;
    try {
      interruptBatch(h);
      // 会话层只核对停止记录的原字节及代次，不解释宿主的卡片格式。
      h.db.prepare("INSERT INTO stops(session_id,data,updated_at) SELECT s,data,1 FROM turns WHERE s='s' AND id='old'").run();
      const prior = stop(h);
      expect(prior?.token).toBeTruthy();
      const order: string[] = [];
      h.hooks.event = e => { if (e.kind === 'closed') order.push('closed'); };
      h.hooks.prompt = async () => {
        order.push('prompt');
        closing = h.s.shutdown();
        await nextTurn();
        h.db.exec("UPDATE stops SET data=data,updated_at=updated_at WHERE session_id='s'");
        newer = stop(h);
        order.push('reject');
        throw fault(code, code === 'INVALID_ARGUMENT' ? '明确拒收' : '连接丢失');
      };
      await expect(h.s.resumeInterrupted('old', '续接', () => true)).rejects.toMatchObject({ code });
      expect(closing).toBeDefined();
      await closing;
      expect(order).toEqual(['prompt', 'reject', 'closed']);
      expect(newer?.token).toBeTruthy();
      expect(newer?.token).not.toBe(prior?.token);
      expect(stop(h)).toEqual(newer);
      expect(h.prompts).toHaveLength(1);
      head = h.prompts[0]!.messages[0]!.messageId;
      const messages = [msg(head, '续接'), msg('second', '同文'), msg('third', '同文')];
      expect(h.prompts[0]!.messages).toMatchObject(messages);
      expect(h.reservations).toMatchObject([messages]);
      expect(h.events.filter(e => e.kind === 'turn.start')).toEqual([]);
      expect(h.s.store.hasInflight('s', 'old')).toBe(true);
      expect(h.s.store.seen('s', head)).toBe(false);
      expect(h.s.store.pending('s')).toEqual(tail());
      if (code === 'INVALID_ARGUMENT') {
        expect(reserved(h)).toEqual([]);
      } else {
        const blocked = h.s.store.receipts.blocked('s');
        expect(blocked).toMatchObject(messages.map(item => ({ item })));
        attempt = blocked[0]!.attempt;
        expect(reserved(h)).toMatchObject(messages.map(m => ({ id: m.messageId, attempt })));
      }
    } finally { await h.dispose(); }

    const cold = await open(file);
    try {
      expect(stop(cold)).toEqual(newer);
      expect(cold.s.store.pending('s')).toEqual(tail());
      await cold.s.resumeInterrupted('old', '续接', () => true);
      await nextTurn();
      if (code === 'INVALID_ARGUMENT') {
        expect(cold.prompts).toHaveLength(1);
        const request = cold.prompts[0]!;
        const system = request.messages[0]!.messageId;
        expect(request.messages).toMatchObject([msg(system, '续接'), msg('second', '同文'), msg('third', '同文')]);
        expect(cold.events.filter(e => e.kind === 'turn.start')).toMatchObject([{ data: { turnId: request.turnId } }]);
        expect(cold.db.prepare("SELECT json_extract(data,'$.uuid') AS id,t FROM frames WHERE s='s' ORDER BY n")
          .all()).toEqual([system, 'second', 'third'].map(id => ({ id, t: request.turnId })));
        expect(cold.s.store.pending('s')).toEqual([]);
        expect(reserved(cold)).toEqual([]);
      } else {
        await cold.s.registry.mailbox.wakeHead('s');
        expect(cold.prompts).toEqual([]);
        expect(cold.s.state().queue).toMatchObject([msg(head, '续接'), ...tail()].map(item => ({ ...item, state: 'started' })));
        expect(cold.s.store.receipts.hasPending('s', attempt!, 'old')).toBe(true);
        expect(cold.s.store.hasInflight('s', 'old')).toBe(true);
        expect(cold.db.prepare("SELECT t FROM frames WHERE s='s'").all()).toEqual([]);
        expect(stop(cold)).toEqual(newer);
      }
    } finally { await cold.dispose(); }
  }
});

async function startForSteer(h: Host) {
  h.hooks.prompt = async request => { h.emit(startEvent(request)); };
  const base = await h.s.send(msg('base'));
  expect(base.state).toBe('started');
  const turn = base.turnId!;
  expect(h.s.state().turn?.turnId).toBe(turn);
  expect(h.s.store.hasInflight('s', turn)).toBe(true);
  expect(h.prompts).toMatchObject([{ messages: [msg('base')] }]);
  return { live: h.s.live!, turn };
}

it.each([true, false])('信箱预留插话不再二次预留，同轮不反复投递（消费=%s）', async consumed => {
  const h = await open(database(), []);
  try {
    const { live, turn } = await startForSteer(h);
    const item = { ...queued('插话'), mode: 'steer' as const };
    h.store.enqueue('s', queued('稍后'));
    h.store.enqueue('s', item);
    live.steer = vi.fn(async () => {
      if (!consumed) throw notSent(fault('CONFLICT', '回合收尾'));
      h.emit({ kind: 'steer.consumed', data: { messageId: item.messageId } });
    });
    const result = await h.s.prepareDelivery(item);
    if (result.status !== 'ready' || result.reservation.kind !== 'steer') throw new Error('没有准备插话');
    expect(result.reservation.steerTurnId).toBe(turn);
    const reserve = vi.spyOn(h.store.receipts, 'reserve');
    const claim = h.store.receipts.reserve('s', randomUUID(), [item], 'steer', result.reservation);
    if (!claim) throw new Error('没有预留插话');
    expect(await h.s.deliverReserved(item, claim)).toMatchObject({ status: consumed ? 'confirmed' : 'deferred' });
    if (!consumed) {
      expect(h.store.receipts.release(claim)).toBe(true);
      expect(await h.s.prepareDelivery(item)).toEqual({ status: 'busy' });
    }
    expect(h.store.pending('s').map(q => q.messageId)).toEqual(consumed ? ['稍后'] : ['稍后', '插话']);
    expect(reserve).toHaveBeenCalledOnce();
    expect(live.steer).toHaveBeenCalledOnce();
  } finally { await h.dispose(); }
});

it('插话同步消费，写帧及补存持续失败，重开只保留未确认原件不自动投递', async () => {
  const file = database();
  const h = await open(file, []);
  const item = { ...msg('steer', '已被读取'), mode: 'steer' as const };
  let attempt: string;
  try {
    const { live, turn } = await startForSteer(h);
    h.db.exec(`CREATE TRIGGER fail_steer BEFORE INSERT ON frames WHEN NEW.s='s'
      AND json_extract(NEW.data,'$.uuid')='steer' BEGIN SELECT RAISE(ABORT,'steer frame'); END;`);
    const write = vi.spyOn(h.s.store, 'user');
    try {
      const steer = vi.fn(async (message: Prompt['messages'][number]) => {
        expect(reserved(h)).toMatchObject([{ id: 'steer', kind: 'steer' }]);
        h.emit({ kind: 'steer.consumed', data: { messageId: message.messageId } });
      });
      live.steer = steer;
      expect(await h.s.send(item)).toEqual({ state: 'steered', turnId: turn });
      expect(steer).toHaveBeenCalledOnce();
      expect(steer.mock.calls[0]).toMatchObject([msg('steer', '已被读取')]);
      expect(h.s.state().queue).toEqual([]);
      expect(h.events.filter(e => e.kind === 'notice')).toMatchObject([{ data: {
        code: 'INTERNAL', level: 'warn', message: '插话已发送，但保存失败，稍后将补存。',
      } }]);
      const blocked = h.s.store.receipts.blocked('s');
      expect(blocked).toMatchObject([{ item }]);
      attempt = blocked[0]!.attempt;
      expect(h.s.store.receipts.hasPending('s', attempt, turn)).toBe(true);
      expect(await h.s.send(item)).toEqual({ state: 'duplicate' });
      h.emit({ kind: 'steer.consumed', data: { messageId: item.messageId } });
      h.emit({ kind: 'turn.end', data: { outcome: 'ok' } });
      await h.s.close();
      expect(write.mock.results.length).toBeGreaterThanOrEqual(3);
      for (const result of write.mock.results) expect(result).toMatchObject({ type: 'throw', value: { message: 'steer frame' } });
      expect(h.events.filter(e => e.kind === 'message' && (e.data as { id?: string }).id === 'steer')).toHaveLength(1);
      expect(steer).toHaveBeenCalledOnce();
      expect(h.prompts).toHaveLength(1);
      expect(h.s.store.pending('s')).toMatchObject([item]);
      expect(h.db.prepare("SELECT t,json_extract(data,'$.uuid') AS id FROM frames WHERE s='s'").all())
        .toEqual([{ t: turn, id: 'base' }]);
    } finally { write.mockRestore(); }
  } finally { await h.dispose(); }
  const cold = await open(file);
  try {
    // 移去写故障，排除因数据库仍不可写而未重投的假阳性。
    cold.db.exec('DROP TRIGGER fail_steer');
    expect(cold.s.state().queue).toMatchObject([{ ...item, state: 'started' }]);
    await cold.s.registry.mailbox.wakeHead('s');
    await cold.s.warm();
    await nextTurn();
    expect(cold.prompts).toEqual([]);
    expect(cold.events.filter(e => e.kind === 'turn.start' || e.kind === 'message')).toEqual([]);
    expect(reserved(cold)).toMatchObject([{ id: 'steer', attempt, kind: 'steer' }]);
    expect(cold.s.store.pending('s')).toMatchObject([item]);
  } finally { await cold.dispose(); }
});

it.each([
  ['回合还在收尾', false, false],
  ['拒绝前回合已结束', true, false],
  ['进程重开', false, true],
] as const)('插话确定没有发出：%s，留在队列到下一轮只送一次', async (_name, ended, reopen) => {
  const file = database();
  const h = await open(file, []);
  const item = { ...msg('early', '太早'), mode: 'steer' as const };
  try {
    const { live } = await startForSteer(h);
    live.steer = vi.fn(async () => {
      expect(reserved(h)).toMatchObject([{ id: 'early', kind: 'steer' }]);
      if (ended) h.emit({ kind: 'turn.end', data: { outcome: 'interrupted' } });
      throw notSent(fault('CONFLICT', '没有可插话的回合'));
    });
    expect(await h.s.send(item)).toEqual({ state: 'queued' });
    expect(reserved(h)).toEqual([]);
    expect(h.s.store.receipts.blocked('s')).toEqual([]);
    expect(await h.s.send(item)).toEqual({ state: 'duplicate' });
    if (!reopen) {
      if (!ended) {
        expect(h.s.state().queue).toMatchObject([{ messageId: 'early' }]);
        expect(h.s.state().queue[0]!.state).not.toBe('started');
        h.emit({ kind: 'turn.end', data: { outcome: 'interrupted' } });
      }
      await expect.poll(() => h.prompts.length).toBe(2);
      h.emit({ kind: 'turn.end', data: { outcome: 'ok' } });
      expect((await h.s.send(msg('later'))).state).not.toBe('duplicate');
      await expect.poll(() => h.prompts.map(p => p.messages.map(m => m.messageId))).toEqual([['base'], ['early'], ['later']]);
      expect(live.steer).toHaveBeenCalledOnce();
    }
  } finally { await h.dispose(); }
  if (!reopen) return;
  const cold = await open(file);
  try {
    expect(cold.s.state().queue).toMatchObject([{ messageId: 'early' }]);
    expect(reserved(cold)).toEqual([]);
    cold.hooks.prompt = async request => { cold.emit(startEvent(request)); };
    await cold.s.sendNow('early');
    await expect.poll(() => cold.prompts.map(p => p.messages.map(m => m.messageId))).toEqual([['early']]);
  } finally { await cold.dispose(); }
});

it('插话内容准备失败时整条拒收并可同号重发，投递不明的拒绝仍然扣住', async () => {
  const h = await open(database(), []);
  const item = { ...msg('image'), mode: 'steer' as const };
  try {
    const { live, turn } = await startForSteer(h);
    live.steer = vi.fn().mockRejectedValueOnce(notSent(fault('INVALID_ARGUMENT', '图片读取失败')))
      .mockRejectedValueOnce(fault('CONFLICT', '写出后被拒绝'));
    await expect(h.s.send(item)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(h.s.state().queue).toEqual([]);
    expect(reserved(h)).toEqual([]);
    expect(h.s.store.pending('s')).toEqual([]);
    await expect(h.s.send(item)).rejects.toMatchObject({ message: '写出后被拒绝' });
    expect(reserved(h)).toMatchObject([{ id: 'image', kind: 'steer' }]);
    expect(h.s.state().turn?.turnId).toBe(turn);
  } finally { await h.dispose(); }
});

it('立即发送会打断当前回合并优先投递这一条，其余排队消息随后按原序发出', async () => {
  const h = await open(database(), []);
  try {
    const { live } = await startForSteer(h);
    live.interrupt = vi.fn(async () => h.emit({ kind: 'turn.end', data: { outcome: 'interrupted' } }));
    for (const id of ['first', 'second', 'now']) {
      expect(await h.s.send({ ...msg(id), mode: 'queue' })).toMatchObject({ state: 'queued' });
    }
    await h.s.sendNow('now');
    expect(live.interrupt).toHaveBeenCalledTimes(1);
    const sent = () => h.prompts.flatMap(p => p.messages.map(m => m.messageId));
    expect(sent()).toEqual(['base', 'now']);
    expect(h.s.state().queue.map(q => q.messageId)).toEqual(['first', 'second']);
    h.emit({ kind: 'turn.end', data: { outcome: 'ok' } });
    await expect.poll(sent).toEqual(['base', 'now', 'first']);
    h.emit({ kind: 'turn.end', data: { outcome: 'ok' } });
    await expect.poll(sent).toEqual(['base', 'now', 'first', 'second']);
  } finally { await h.dispose(); }
});

it('压缩暂扣只放行压缩自己的系统插话，普通通知在预留前拒绝', async () => {
  const h = await open(database(), []);
  try {
    const { live } = await startForSteer(h);
    live.steer = vi.fn(async () => {});
    await h.s.registry.mailbox.hold('s', 'compact');
    await expect(h.s.sendSteer({ ...msg('notice'), source: 'system' }))
      .rejects.toMatchObject({ code: 'CONFLICT', message: '消息暂扣中' });
    expect(reserved(h)).toEqual([]);
    await expect(h.s.sendSteer({ ...msg('tidy'), source: 'system' }, 'compact'))
      .resolves.toMatchObject({ state: 'steered' });
    expect(live.steer).toHaveBeenCalledOnce();
    expect(h.s.receiptTrace('notice')).toBeUndefined();
    expect(h.s.receiptTrace('tidy')).toMatchObject({ position: 'steer', status: 'unknown' });
    h.emit({ kind: 'steer.consumed', data: { messageId: 'tidy' } });
    expect(h.s.receiptTrace('tidy')).toMatchObject({ status: 'accepted', evidence: 'steer.consumed', system: 'unknown' });
  } finally { await h.dispose(); }
});

it.each(['回合结束', '进程退出'])('限本轮插话和预留同事务，未确认时%s不能续投', async end => {
  const file = database();
  const h = await open(file, []);
  try {
    const { live } = await startForSteer(h);
    const enqueue = h.store.enqueue.bind(h.store);
    let observed = false;
    vi.spyOn(h.store, 'enqueue').mockImplementation((s, item) => {
      enqueue(s, item);
      if (item.messageId !== 'only') return;
      observed = true;
      expect(h.db.prepare("SELECT id FROM inputs WHERE s='s' AND id='only'").get()).toBeUndefined();
    });
    live.steer = vi.fn(async () => {
      expect(reserved(h)).toMatchObject([{ id: 'only', kind: 'steer' }]);
      expect(h.db.prepare("SELECT item FROM inputs WHERE s='s' AND id='only'").get()?.item).toBeTruthy();
      if (end === '回合结束') h.emit({ kind: 'turn.end', data: { outcome: 'ok' } });
      else h.emit({ kind: 'exit', data: { reason: 'crashed' } });
    });
    const lane = h.s.registry.mailbox;
    await lane.hold('s', 'compact');
    await expect(h.s.sendSteer(msg('ordinary'))).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(h.s.sendSteer({ ...msg('notice'), source: 'system' })).rejects.toMatchObject({ code: 'CONFLICT' });
    await lane.hold('s', 'switch');
    await expect(h.s.sendSteer({ ...msg('tidy'), source: 'system' }, 'compact')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(h.store.pending('s')).toEqual([]);
    await lane.release('s', 'switch');
    await lane.release('s', 'compact');
    expect(await h.s.sendSteer(msg('only'))).toMatchObject({ state: 'steered' });
    expect(observed).toBe(true);
    await nextTurn();
    expect(live.steer).toHaveBeenCalledOnce();
    expect(h.prompts).toHaveLength(1);
    expect(h.s.state().queue).toMatchObject([{ messageId: 'only', state: 'started' }]);
  } finally { await h.dispose(); }
  const next = await open(file);
  try {
    await next.s.registry.mailbox.wakeHead('s');
    expect(await next.s.send(msg('only'))).toEqual({ state: 'duplicate' });
    expect(next.prompts).toEqual([]);
    expect(reserved(next)).toMatchObject([{ id: 'only', kind: 'steer' }]);
  } finally { await next.dispose(); }
});

it.each(['首轮前', '首轮后'])('结清后另一连接在%s换号再换回，旧许可不能续投', async phase => {
  const file = database();
  const previous = await open(file, tail());
  const blocked = seedBlockedHead(previous.store, 's');
  await previous.dispose();
  const h = await open(file);
  try {
    const change = () => {
      const set = h.db.prepare("UPDATE sessions SET data=json_set(data,'$.account.accountId',?) WHERE id='s'");
      set.run('b'); set.run('a');
    };
    const box = h.s.registry.mailbox;
    expect(await box.resolve('s', blocked, 'discard')).toEqual({ ok: true });
    await nextTurn();
    expect(h.prompts).toEqual([]);
    if (phase === '首轮后') {
      h.hooks.prompt = async request => { h.emit(startEvent(request)); };
      await h.s.sendNow('second');
      await box.hold('s', 'compact');
      h.emit({ kind: 'turn.end', data: { outcome: 'ok' } });
      await nextTurn();
      box.clearHoldSync('s', 'compact');
    }
    const permit = box.recoveryPermit('s', () => h.s)!;
    change();
    expect(permit()).toBe(false);
    await nextTurn();
    expect(h.prompts).toHaveLength(phase === '首轮前' ? 0 : 1);
    expect(h.store.pending('s')).toEqual(phase === '首轮前' ? tail() : tail().slice(1));
    expect(reserved(h)).toEqual([]);
  } finally { await h.dispose(); }
});

it('只限本轮的插话没发出就拒收，不留到下一轮', async () => {
  const h = await open(database(), []);
  try {
    const { live } = await startForSteer(h);
    live.steer = vi.fn().mockRejectedValue(notSent(fault('CONFLICT', '没有可插话的回合')));
    await expect(h.s.sendSteer(msg('tidy'))).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(h.s.state().queue).toEqual([]);
    expect(reserved(h)).toEqual([]);
    h.emit({ kind: 'turn.end', data: { outcome: 'ok' } });
    await nextTurn();
    expect(h.prompts).toHaveLength(1);
  } finally { await h.dispose(); }
});

it('同轮两次插话返回不等于消费，活跃占用不可重发，明确撤回只解除对应消息', async () => {
  const file = database();
  const h = await open(file, []);
  try {
    const { live, turn } = await startForSteer(h);
    const items = ['one', 'two'].map(id => ({ ...msg(id, '同文'), mode: 'steer' as const }));
    const steer = vi.fn(async (message: Prompt['messages'][number]) => {
      expect(reserved(h).some(row => row.id === message.messageId && row.kind === 'steer')).toBe(true);
    });
    live.steer = steer;
    const retract = vi.fn(async (id: string) => id === 'two');
    live.retract = retract;
    for (const item of items) expect(await h.s.send(item)).toEqual({ state: 'steered', turnId: turn });
    expect(steer.mock.calls).toMatchObject([[msg('one', '同文')], [msg('two', '同文')]]);
    const rows = reserved(h);
    expect(rows.map(row => row.id).sort()).toEqual(['one', 'two']);
    expect(new Set(rows.map(row => row.attempt)).size).toBe(2);
    expect(h.s.store.pending('s')).toMatchObject(items);
    expect(h.s.state().queue).toMatchObject(items);
    const peer = await open(file);
    try {
      expect(peer.s.state().queue).toMatchObject(items.map(item => ({ ...item, state: 'started' })));
      expect(peer.s.store.hasInflight('s', turn)).toBe(true);
      expect(await peer.s.resolveUnknown('one', 'resend')).toBe(false);
      expect(await h.s.resolveUnknown('two', 'resend')).toBe(false);
      expect(reserved(peer)).toEqual(rows);
      expect(peer.prompts).toEqual([]);
      expect(h.s.state().turn?.turnId).toBe(turn);
    } finally { await peer.dispose(); }
    expect(await h.s.unqueue('one')).toBe(false);
    expect(reserved(h)).toEqual(rows);
    expect(await h.s.unqueue('two')).toBe(true);
    expect(retract.mock.calls).toEqual([['one'], ['two']]);
    expect(reserved(h)).toEqual(rows.filter(row => row.id === 'one'));
    expect(h.s.store.pending('s')).toMatchObject([items[0]!]);
    expect(h.db.prepare("SELECT state FROM delivery_receipts WHERE s='s' AND id='two'").get()).toEqual({ state: 'withdrawn' });
    expect(h.db.prepare("SELECT json_extract(data,'$.uuid') AS id FROM frames WHERE s='s'").all()).toEqual([{ id: 'base' }]);
    h.emit({ kind: 'steer.consumed', data: { messageId: 'two' } });
    expect(h.s.state().turn?.messageIds).toEqual(['base']);
    h.emit({ kind: 'steer.consumed', data: { messageId: 'one' } });
    expect(h.s.state().turn).toMatchObject({ messageIds: ['base'], consumedSteerIds: ['one'] });
    expect(reserved(h)).toEqual([]);
    expect(h.s.store.pending('s')).toEqual([]);
    expect(h.s.state().queue).toEqual([]);
    expect(h.db.prepare("SELECT t,json_extract(data,'$.uuid') AS id FROM frames WHERE s='s' ORDER BY n").all())
      .toEqual([{ t: turn, id: 'base' }, { t: turn, id: 'one' }]);
    // 首条和插话都已消费，仍要等引擎报告回合结束
    expect(h.s.state().turn?.turnId).toBe(turn);
    h.emit({ kind: 'turn.end', data: { outcome: 'ok' } });
    await nextTurn();
    expect(steer).toHaveBeenCalledTimes(2);
    expect(h.prompts).toHaveLength(1);
  } finally { await h.dispose(); }
});

it('临时会话直发、插话和系统发送以及持久会话受理前的暂扣均不留投递凭证', async () => {
  const file = database();
  const f = fixture(true, { database: file });
  const db = new DatabaseSync(file);
  const reserve = vi.spyOn(f.registry.store.receipts, 'reserve');
  try {
    const engine = await f.registry.get(f.type);
    const tmp = await engine.open({ sessionId: 'tmp', cwd: f.cwd, ephemeral: true });
    const clean = () => {
      expect(reserve).not.toHaveBeenCalled();
      for (const table of ['delivery_attempts', 'delivery_receipts', 'inputs']) {
        expect(db.prepare(`SELECT s FROM ${table} WHERE s IN ('tmp','s')`).all()).toEqual([]);
      }
    };
    f.script([{ kind: 'gate', id: 'hold' }]);
    const base = await tmp.send(msg('base'));
    expect(base.state).toBe('started');
    expect(await tmp.send({ ...msg('aside'), mode: 'steer' })).toEqual({ state: 'steered', turnId: base.turnId });
    expect(f.requests.map(r => r.messages.map(m => m.messageId))).toEqual([['base', 'aside']]);
    clean();
    f.release('hold');
    await nextTurn();
    const ephemeral = await f.registry.session('tmp');
    expect(await ephemeral.send({ ...msg('retry'), source: 'system' }, () => true)).toMatchObject({ state: 'started' });
    expect(f.requests.map(r => r.messages.map(m => m.messageId))).toEqual([['base', 'aside'], ['retry']]);
    clean();
    await engine.open({ sessionId: 's', cwd: f.cwd });
    const s = await f.registry.session('s');
    await s.registry.mailbox.hold('s', 'compact');
    expect(s.store.seen('s', 'held')).toBe(false);
    expect(s.state().queue).toEqual([]);
    clean();
    const cold = await open(file);
    try {
      expect(cold.store.seen('s', 'held')).toBe(false);
      expect(cold.s.state().queue).toEqual([]);
      await cold.s.registry.mailbox.wakeHead('s');
      expect(cold.prompts).toEqual([]);
    } finally { await cold.dispose(); }
    await s.registry.mailbox.release('s', 'compact');
    await s.registry.mailbox.release('s', 'compact');
    expect(s.store.seen('s', 'held')).toBe(false);
    expect(s.state().queue).toEqual([]);
    expect(f.requests).toHaveLength(2);
    clean();
  } finally { reserve.mockRestore(); f.release('hold'); db.close(); await f.dispose(); }
});

function expectTimeoutNotice(h: Host) {
  const hints = h.events.flatMap(event => {
    if (event.kind !== 'notice') return [];
    const { message } = event.data as { message: string };
    return /无法确认|重发|放弃/.test(message) ? [message] : [];
  });
  expect(hints).toHaveLength(1);
  for (const word of ['无法确认', '后续消息', '关闭会话', '重发', '放弃']) expect(hints[0]).toContain(word);
}

it('持久直发进入 prompt 后超时，原句柄显示未决队首但不能处置，后续消息不越过', async () => {
  const h = await open(database(), []);
  const first = msg('first', '保留直发原文');
  const second = msg('second', '后续原文');
  try {
    h.hooks.prompt = async () => { throw fault('TIMEOUT', '等待投递回执超时'); };
    await expect(h.s.send(first)).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(h.prompts).toMatchObject([{ messages: [first] }]);
    expect(h.reservations).toMatchObject([[first]]);
    const attempt = h.prompts[0]!.turnId;
    const live = h.s.live;
    expect(live).toBeTruthy();
    const check = (rest: ReturnType<typeof msg>[]) => {
      expect(h.s.live).toBe(live);
      expect(h.s.state().queue).toMatchObject([{ ...first, state: 'started' }, ...rest]);
      expect(h.s.store.pending('s')).toMatchObject([first, ...rest]);
      expect(h.s.store.receipts.blocked('s')).toMatchObject([{ attempt, item: first }]);
      expect(reserved(h)).toEqual([{ id: 'first', attempt, kind: 'prompt', position: 0, total: 1 }]);
      expect(h.s.store.seen('s', 'first')).toBe(true);
      expect(h.prompts).toHaveLength(1);
      expectNoStart(h);
      expectTimeoutNotice(h);
    };
    check([]);
    expect(await h.s.resolveUnknown('first', 'resend')).toBe(false);
    expect(await h.s.resolveUnknown('first', 'discard')).toBe(false);
    expect(await h.s.send(second)).toEqual({ state: 'queued' });
    await h.s.registry.mailbox.wakeHead('s');
    await nextTurn();
    check([second]);
  } finally { await h.dispose(); }
});

it('正常开轮结束后队首 prompt 超时，原位标未决且仅提示一次；续接整批同样冻结', async () => {
  const h = await open(database(), []);
  const second = msg('second', '同文'), third = msg('third', '同文');
  try {
    const { live, turn } = await startForSteer(h);
    for (const item of [second, third]) expect(await h.s.send(item)).toEqual({ state: 'queued' });
    const before = structuredClone(h.s.state().queue);
    expect(before).toMatchObject([second, third]);
    h.hooks.prompt = async () => { throw fault('TIMEOUT', '等待队首回执超时'); };
    h.emit({ kind: 'turn.end', data: { outcome: 'ok' } });
    await nextTurn();
    expect(h.prompts).toMatchObject([{ messages: [msg('base')] }, { messages: [second] }]);
    expect(h.reservations).toMatchObject([[msg('base')], [second]]);
    expect(h.s.store.hasInflight('s', turn)).toBe(false);
    expect(h.events.filter(e => e.kind === 'turn.end')).toMatchObject([{ data: { outcome: 'ok' } }]);
    await h.s.registry.mailbox.wakeHead('s');
    await nextTurn();
    expect(h.s.live).toBe(live);
    expect(h.prompts).toHaveLength(2);
    expect(h.events.filter(e => e.kind === 'turn.start')).toMatchObject([{ data: { turnId: turn } }]);
    expect(h.s.state().queue).toEqual([{ ...before[0]!, state: 'started' }, before[1]]);
    expect(h.s.store.pending('s')).toEqual(before);
    expect(h.s.store.receipts.blocked('s')).toMatchObject([{ attempt: h.prompts[1]!.turnId, item: second }]);
    expectTimeoutNotice(h);
  } finally { await h.dispose(); }

  const batch = await open(database(), tail());
  try {
    interruptBatch(batch);
    batch.hooks.prompt = async () => { throw fault('TIMEOUT', '等待整批回执超时'); };
    await expect(batch.s.resumeInterrupted('old', '续接', () => true)).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(batch.prompts).toHaveLength(1);
    const request = batch.prompts[0]!;
    const head = msg(request.messages[0]!.messageId, '续接');
    const group = [head, second, third];
    expect(request.messages).toMatchObject(group);
    expect(batch.reservations).toMatchObject([group]);
    const extra = msg('outside', '批外');
    expect(await batch.s.send(extra)).toEqual({ state: 'queued' });
    await batch.s.registry.mailbox.wakeHead('s');
    await nextTurn();
    expect(batch.s.live).toBeTruthy();
    expect(batch.prompts).toHaveLength(1);
    expect(batch.s.state().queue).toMatchObject([...group.map(item => ({ ...item, state: 'started' })), extra]);
    expect(batch.s.store.pending('s')).toMatchObject([...tail(), extra]);
    expect(batch.s.store.hasInflight('s', 'old')).toBe(true);
    expect(reserved(batch)).toEqual(group.map(({ messageId: id }, position) =>
      ({ id, attempt: request.turnId, kind: 'prompt', position, total: 3 })));
    expect(batch.events.filter(e => e.kind === 'turn.start')).toEqual([]);
    expectTimeoutNotice(batch);
  } finally { await batch.dispose(); }
});

it('同轮错误消息 ID 的 start 不确认，prompt 超时后迟到的正确 start 仅确认一次并撤掉未决项', async () => {
  const h = await open(database(), []);
  const first = msg('first', '原始消息');
  try {
    h.hooks.prompt = async request => {
      h.emit(startEvent({ ...request, messages: [{ ...request.messages[0]!, messageId: 'wrong' }] }));
      throw fault('TIMEOUT', '等待正确回执超时');
    };
    await expect(h.s.send(first)).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(h.prompts).toMatchObject([{ messages: [first] }]);
    const request = h.prompts[0]!;
    const attempt = request.turnId;
    expectNoStart(h);
    expect(h.s.state().queue).toMatchObject([{ ...first, state: 'started' }]);
    expect(h.s.store.pending('s')).toMatchObject([first]);
    expect(h.s.store.seen('s', 'first')).toBe(true);
    expect(h.s.store.seen('s', 'wrong')).toBe(false);
    expect(h.s.store.receipts.blocked('s')).toMatchObject([{ attempt, item: first }]);
    expect(reserved(h)).toEqual([{ id: 'first', attempt, kind: 'prompt', position: 0, total: 1 }]);
    h.emit(startEvent(request));
    expect(h.s.state().turn?.turnId).toBe(attempt);
    expect(h.s.state().queue).toEqual([]);
    expect(h.db.prepare("SELECT id,attempt,state FROM delivery_receipts WHERE s='s'").all())
      .toEqual([{ id: 'first', attempt, state: 'confirmed' }]);
    expect(h.s.store.seen('s', 'wrong')).toBe(false);
    h.emit({ kind: 'turn.end', data: { outcome: 'ok' } });
    expect(await h.s.send(first)).toEqual({ state: 'duplicate' });
    await expectDelivered(h, [first]);
  } finally { await h.dispose(); }
});

it('同轮错误消息 ID 的 start 后明确拒收仍保留预留，重开后不重投也不越过队首', async () => {
  const file = database();
  const first = msg('first', '原始消息');
  const second = msg('second', '后续消息');
  const rejected = fault('INVALID_ARGUMENT', '明确拒收');
  const check = (host: Host, attempt: string, tailItems: typeof first[]) => {
    expectNoStart(host);
    expect(host.s.state().turn).toBeFalsy();
    expect(host.s.state().queue).toMatchObject([{ ...first, state: 'started' }, ...tailItems]);
    expect(host.s.store.pending('s')).toMatchObject([first, ...tailItems]);
    expect(host.s.store.seen('s', 'first')).toBe(true);
    expect(host.s.store.seen('s', 'wrong')).toBe(false);
    expect(host.s.store.receipts.blocked('s')).toMatchObject([{ attempt, item: first }]);
    expect(reserved(host)).toEqual([{ id: 'first', attempt, kind: 'prompt', position: 0, total: 1 }]);
    expect(host.db.prepare("SELECT id FROM delivery_receipts WHERE s='s' AND state='confirmed'").all()).toEqual([]);
  };
  const h = await open(file, []);
  let attempt: string;
  try {
    h.hooks.prompt = async request => {
      h.emit(startEvent({ ...request, messages: [{ ...request.messages[0]!, messageId: 'wrong' }] }));
      throw rejected;
    };
    await expect(h.s.send(first)).rejects.toBe(rejected);
    expect(h.prompts).toMatchObject([{ messages: [first] }]);
    attempt = h.prompts[0]!.turnId;
    expect(attempt).toBeTruthy();
    expect(h.reservations).toMatchObject([[first]]);
    check(h, attempt, []);
    expectTimeoutNotice(h);
    expect(await h.s.send(second)).toEqual({ state: 'queued' });
    await nextTurn();
    expect(h.prompts).toHaveLength(1);
    check(h, attempt, [second]);
  } finally { await h.dispose(); }

  const reopened = await open(file);
  try {
    check(reopened, attempt, [second]);
    expect(reopened.prompts).toEqual([]);
    await reopened.s.registry.mailbox.wakeHead('s');
    await reopened.s.warm();
    await nextTurn();
    expect(reopened.prompts).toEqual([]);
    check(reopened, attempt, [second]);
  } finally { await reopened.dispose(); }
});
