import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineQueueItem } from '@cosyee/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeliveryReservationError } from '../engine/runtime/deliveryReceipts.js';
import { Store, type RecordData } from '../engine/runtime/store.js';
import {
  SessionMailbox,
  type DeliveryOutcome,
  type MailboxDeliveryPort,
  type MailboxEnvPort,
} from './mailbox.js';
import type { HoldReason } from './types.js';

const tempDirs: string[] = [];
const openStores: Store[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-mailbox-test-'));
  tempDirs.push(dir);
  return dir;
}

function openStore(dbFile: string): Store {
  const store = new Store(dbFile);
  openStores.push(store);
  return store;
}

function saveSessionRecord(store: Store, sessionId: string, cwd = '/work/demo'): RecordData {
  const record: RecordData = {
    sessionId,
    cwd,
    account: { machine: 'local', type: 'claude', accountId: 'acc-1' },
    model: 'sonnet',
    kind: 'chat',
    createdAt: 1_700_000_000_000,
    lastActiveAt: 1_700_000_000_000,
    revision: 1,
  };
  store.save(record);
  return record;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  while (openStores.length > 0) {
    try {
      openStores.pop()!.close();
    } catch {
      /* ignore */
    }
  }
  const tmpBase = os.tmpdir();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    const rel = path.relative(tmpBase, dir);
    if (dir.includes('cosyee-') && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('SessionMailbox', () => {
  it('先落库再启动：accept 返回前已写入真实引擎库 inputs，新会话无 sessions 行也可受理', async () => {
    const dir = createTempDir();
    const dbFile = path.join(dir, 'engine.db');
    const store = openStore(dbFile);

    let seenInDbDuringDeliver = false;
    let deliverCount = 0;
    let deliverFinished = false;
    const gate = deferred<DeliveryOutcome>();

    const mailbox = new SessionMailbox({
      store,
      now: () => 1000,
      delivery: {
        deliver: async (sid, item) => {
          deliverCount++;
          // 在另一个连接核对：投递开始时消息必然已落盘
          const reader = openStore(dbFile);
          seenInDbDuringDeliver = reader.seen(sid, item.messageId);
          const out = await gate.promise;
          deliverFinished = true;
          return out;
        },
      },
    });

    // 品牌新会话：sessions 表里没有任何记录
    expect(store.get('new-session')).toBeUndefined();

    const accepted = await mailbox.accept({
      sessionId: 'new-session',
      messageId: 'm-1',
      text: '第一条消息',
      mode: 'later',
    });

    expect(accepted).toEqual({ messageId: 'm-1', duplicate: false });
    // accept 返回即已落盘，且不等待 deliver 完成
    expect(store.seen('new-session', 'm-1')).toBe(true);
    expect(deliverFinished).toBe(false);

    gate.resolve({ status: 'confirmed' });
    await mailbox.whenIdle('new-session');

    expect(deliverCount).toBe(1);
    expect(seenInDbDuringDeliver).toBe(true);
    expect(deliverFinished).toBe(true);
    expect(mailbox.queue('new-session')).toEqual([]);
  });

  it('同编号只执行一次：排队中、已投递、已撤回、重启后均去重', async () => {
    const dir = createTempDir();
    const dbFile = path.join(dir, 'engine.db');
    const delivered: string[] = [];

    const store1 = openStore(dbFile);
    const mb1 = new SessionMailbox({
      store: store1,
      delivery: {
        deliver: async (_sid, item) => {
          delivered.push(item.messageId);
          return { status: 'confirmed' };
        },
      },
    });

    // 1. 暂扣中重复受理
    await mb1.hold('s1', 'compact');
    expect(await mb1.accept({ sessionId: 's1', messageId: 'm-dup', text: 'hello', mode: 'later' })).toEqual({
      messageId: 'm-dup',
      duplicate: false,
      held: ['compact'],
    });
    expect(await mb1.accept({ sessionId: 's1', messageId: 'm-dup', text: 'hello again', mode: 'later' })).toEqual({
      messageId: 'm-dup',
      duplicate: true,
    });
    expect(mb1.queue('s1')).toHaveLength(1);

    // 2. 放行并投递确认后再重复受理
    await mb1.release('s1', 'compact');
    await mb1.whenIdle('s1');
    expect(delivered).toEqual(['m-dup']);
    expect(await mb1.accept({ sessionId: 's1', messageId: 'm-dup', text: 'hello', mode: 'later' })).toEqual({
      messageId: 'm-dup',
      duplicate: true,
    });
    expect(delivered).toEqual(['m-dup']);

    // 3. 撤回后同编号不再受理
    await mb1.hold('s1', 'restart');
    await mb1.accept({ sessionId: 's1', messageId: 'm-cancel', text: 'cancel me', mode: 'later' });
    expect(await mb1.cancel('s1', 'm-cancel')).toEqual({ ok: true, text: 'cancel me' });
    await mb1.release('s1', 'restart');
    expect(await mb1.accept({ sessionId: 's1', messageId: 'm-cancel', text: 'cancel me', mode: 'later' })).toEqual({
      messageId: 'm-cancel',
      duplicate: true,
    });
    expect(delivered).toEqual(['m-dup']);

    // 4. 重启后（新 Store + 新 Mailbox 实例）同编号依然去重（含跨机来源）
    store1.close();
    const store2 = openStore(dbFile);
    const mb2 = new SessionMailbox({
      store: store2,
      delivery: {
        deliver: async (_sid, item) => {
          delivered.push(item.messageId);
          return { status: 'confirmed' };
        },
      },
    });
    expect(
      await mb2.accept({
        sessionId: 's1',
        messageId: 'm-dup',
        text: 'hello',
        mode: 'later',
        machine: 'peer-b',
        source: 'peer',
      }),
    ).toEqual({ messageId: 'm-dup', duplicate: true });
    await mb2.whenIdle('s1');
    expect(delivered).toEqual(['m-dup']);
  });

  it('五种暂扣单独和叠加生效，全部解除才按原顺序放行；落盘 heldReason 兼容退回旧版本', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));
    const delivered: string[] = [];

    const mb = new SessionMailbox({
      store,
      delivery: {
        deliver: async (_sid, item) => {
          delivered.push(item.messageId);
          return { status: 'confirmed' };
        },
      },
    });

    // 五种原因单独验证
    const reasons: HoldReason[] = ['compact', 'restart', 'handoff', 'switch', 'env'];
    for (const reason of reasons) {
      const sid = `sess-${reason}`;
      await mb.hold(sid, reason);
      const acc = await mb.accept({ sessionId: sid, messageId: `msg-${reason}`, text: reason, mode: 'later' });
      expect(acc).toEqual({ messageId: `msg-${reason}`, duplicate: false, held: [reason] });
      expect(delivered).not.toContain(`msg-${reason}`);

      // 检查落盘的 heldReason 仅写 compact 或 restart，避免退回旧版本永久卡死
      const raw = store.pending(sid, true)[0]!;
      expect(raw.heldReason).toBe(reason === 'compact' ? 'compact' : 'restart');
      expect(raw.meta?.holdReasons).toEqual([reason]);

      await mb.release(sid, reason);
      await mb.whenIdle(sid);
      expect(delivered).toContain(`msg-${reason}`);
    }

    // 叠加暂扣：compact + handoff + env，必须全部解除才投递
    delivered.length = 0;
    await mb.hold('stack', 'compact');
    await mb.hold('stack', 'handoff');
    await mb.hold('stack', 'env');
    await mb.accept({ sessionId: 'stack', messageId: 'm1', text: 'first', mode: 'later' });
    await mb.accept({ sessionId: 'stack', messageId: 'm2', text: 'second', mode: 'later' });

    expect(mb.entries('stack').map((e) => e.heldReasons)).toEqual([
      ['compact', 'handoff', 'env'],
      ['compact', 'handoff', 'env'],
    ]);

    await mb.release('stack', 'compact');
    expect(delivered).toEqual([]);
    await mb.release('stack', 'handoff');
    expect(delivered).toEqual([]);
    await mb.release('stack', 'env');
    await mb.whenIdle('stack');
    expect(delivered).toEqual(['m1', 'm2']);
  });

  it('等环境：看得见、撤得回、不留下运行态、重启不丢、就绪自动按原顺序投递', async () => {
    const dir = createTempDir();
    const dbFile = path.join(dir, 'engine.db');
    let vmReady = false;
    let readyListener: ((sid?: string) => void) | undefined;
    const emptyEvents: string[] = [];
    const delivered: string[] = [];

    const makeEnv = (): MailboxEnvPort => ({
      needsWait: () => !vmReady,
      onReady: (cb) => {
        readyListener = cb;
        return () => {
          readyListener = undefined;
        };
      },
    });

    const store1 = openStore(dbFile);
    const mb1 = new SessionMailbox({
      store: store1,
      env: makeEnv(),
      onQueueEmpty: (sid) => emptyEvents.push(sid),
      delivery: {
        deliver: async (_sid, item) => {
          delivered.push(item.messageId);
          return { status: 'confirmed' };
        },
      },
    });

    // 1. 等环境期间受理：不投递，队列看得见
    expect(await mb1.accept({ sessionId: 's-env', messageId: 'e1', text: '第一条', mode: 'later' })).toEqual({
      messageId: 'e1',
      duplicate: false,
      held: ['env'],
    });
    expect(await mb1.accept({ sessionId: 's-env', messageId: 'e2', text: '第二条', mode: 'later' })).toEqual({
      messageId: 'e2',
      duplicate: false,
      held: ['env'],
    });
    expect(delivered).toEqual([]);
    expect(mb1.queue('s-env').map((q) => q.id)).toEqual(['e1', 'e2']);
    expect(mb1.entries('s-env').map((e) => e.heldReasons)).toEqual([['env'], ['env']]);

    // 2. 等待期间撤回所有消息：触发 onQueueEmpty，后续环境就绪也不再投递
    expect(await mb1.cancel('s-env', 'e1')).toEqual({ ok: true, text: '第一条' });
    expect(emptyEvents).toEqual([]);
    expect(await mb1.cancel('s-env', 'e2')).toEqual({ ok: true, text: '第二条' });
    expect(emptyEvents).toEqual(['s-env']);
    expect(mb1.queue('s-env')).toEqual([]);

    // 3. 再发两条并模拟重启：重启后不丢，仍等环境；就绪后自动按顺序投递
    await mb1.accept({ sessionId: 's-env', messageId: 'e3', text: '重启前1', mode: 'later' });
    await mb1.accept({ sessionId: 's-env', messageId: 'e4', text: '重启前2', mode: 'later' });
    mb1.dispose();
    store1.close();

    const store2 = openStore(dbFile);
    const mb2 = new SessionMailbox({
      store: store2,
      env: makeEnv(),
      delivery: {
        deliver: async (_sid, item) => {
          delivered.push(item.messageId);
          return { status: 'confirmed' };
        },
      },
    });

    // 重启后环境仍未就绪：消息仍在、仍标 env、不投递
    expect(mb2.entries('s-env').map((e) => ({ id: e.id, held: e.heldReasons }))).toEqual([
      { id: 'e3', held: ['env'] },
      { id: 'e4', held: ['env'] },
    ]);
    await mb2.syncEnv();
    expect(delivered).toEqual([]);

    // 环境就绪事件触发：自动释放 env 并按原顺序投递
    vmReady = true;
    readyListener?.();
    await vi.waitFor(() => {
      expect(delivered).toEqual(['e3', 'e4']);
    });
    expect(mb2.queue('s-env')).toEqual([]);
    mb2.dispose();
  });

  it('启动失败：消息留在队列并显示原因，重试或再发新消息时按旧先新后一起发出', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));
    let shouldFailStart = true;
    const delivered: string[] = [];
    const deferredErrors: Array<{ sid: string; id: string; error?: string }> = [];

    const mb = new SessionMailbox({
      store,
      onDeliveryDeferred: (sid, id, error) => deferredErrors.push({ sid, id, error }),
      delivery: {
        deliver: async (_sid, item) => {
          if (shouldFailStart) {
            return { status: 'deferred', holdReason: 'env', error: '虚拟机启动失败' };
          }
          delivered.push(item.messageId);
          return { status: 'confirmed' };
        },
      },
    });

    await mb.accept({ sessionId: 's-fail', messageId: 'old-1', text: '旧消息', mode: 'later' });
    await mb.whenIdle('s-fail');

    expect(delivered).toEqual([]);
    expect(deferredErrors).toEqual([{ sid: 's-fail', id: 'old-1', error: '虚拟机启动失败' }]);
    expect(mb.entries('s-fail')).toEqual([
      expect.objectContaining({
        id: 'old-1',
        state: 'held',
        heldReasons: ['env'],
        error: '虚拟机启动失败',
      }),
    ]);

    // 期间再发新消息，再解除 env 重试 -> 旧消息先于新消息一起发出
    await mb.accept({ sessionId: 's-fail', messageId: 'new-2', text: '新消息', mode: 'later' });
    shouldFailStart = false;
    await mb.release('s-fail', 'env');
    await mb.whenIdle('s-fail');
    expect(delivered).toEqual(['old-1', 'new-2']);
    expect(mb.sessionError('s-fail')).toBeUndefined();
  });

  it('撤回四种时机 + 撤回与投递抢同一条：只能有一个结果，不能既撤回又发出', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));

    // A. 投递中（reserved）与已投递（confirmed）不可撤回
    const inFlight = deferred<DeliveryOutcome>();
    const delivered: string[] = [];
    const mb = new SessionMailbox({
      store,
      delivery: {
        deliver: async (_sid, item) => {
          delivered.push(item.messageId);
          return inFlight.promise;
        },
      },
    });

    await mb.accept({ sessionId: 's-race', messageId: 'm-inflight', text: '正在发', mode: 'later' });
    await vi.waitFor(() => expect(delivered).toEqual(['m-inflight']));

    // 投递中撤回 -> 409
    const cancelDuring = await mb.cancel('s-race', 'm-inflight');
    expect(cancelDuring.ok).toBe(false);
    if (!cancelDuring.ok) expect(cancelDuring.code).toBe(409);

    inFlight.resolve({ status: 'confirmed' });
    await mb.whenIdle('s-race');

    // 已投递撤回 -> 409
    const cancelAfter = await mb.cancel('s-race', 'm-inflight');
    expect(cancelAfter.ok).toBe(false);
    if (!cancelAfter.ok) expect(cancelAfter.code).toBe(409);

    // 不存在的消息 -> 404
    const cancelMissing = await mb.cancel('s-race', 'no-such');
    expect(cancelMissing.ok).toBe(false);
    if (!cancelMissing.ok) expect(cancelMissing.code).toBe(404);

    // B. 撤回与就绪释放同时抢同一条（反复 10 轮，覆盖两种先后次序）
    for (let i = 0; i < 10; i++) {
      const sid = `race-${i}`;
      const msgId = `msg-${i}`;
      let sent = false;
      const mbRace = new SessionMailbox({
        store,
        delivery: {
          deliver: async () => {
            sent = true;
            return { status: 'confirmed' };
          },
        },
      });
      await mbRace.hold(sid, 'env');
      await mbRace.accept({ sessionId: sid, messageId: msgId, text: `race-${i}`, mode: 'later' });

      const [, cancelRes] = i % 2 === 0
        ? await Promise.all([mbRace.release(sid, 'env'), mbRace.cancel(sid, msgId)])
        : await Promise.all([mbRace.cancel(sid, msgId), mbRace.release(sid, 'env')].reverse() as [Promise<void>, Promise<Awaited<ReturnType<typeof mbRace.cancel>>>]);
      await mbRace.whenIdle(sid);

      // 严格互斥：要么撤回成功且未投递，要么投递成功且撤回失败
      expect(cancelRes.ok !== sent).toBe(true);
    }
  });

  it('sendNow：不能越过暂扣项和未决投递，正常排队时可立即发送', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));
    const delivered: Array<{ id: string; urgent?: boolean }> = [];
    let deferNormal = false;

    const mb = new SessionMailbox({
      store,
      delivery: {
        deliver: async (_sid, item, _claim, opts) => {
          if (deferNormal && !opts?.urgent) {
            return { status: 'deferred' };
          }
          delivered.push({ id: item.messageId, urgent: opts?.urgent });
          return { status: 'confirmed' };
        },
      },
    });

    // 暂扣时禁止 sendNow
    await mb.hold('s-now', 'compact');
    await mb.accept({ sessionId: 's-now', messageId: 'm1', text: 'held', mode: 'later' });
    const blockedByHold = await mb.sendNow('s-now', 'm1');
    expect(blockedByHold.ok).toBe(false);
    if (!blockedByHold.ok) expect(blockedByHold.code).toBe(409);

    // 正常排队（会话忙导致普通投递 deferred）时允许 sendNow
    deferNormal = true;
    await mb.release('s-now', 'compact');
    await mb.whenIdle('s-now');
    expect(delivered).toEqual([]);
    const okNow = await mb.sendNow('s-now', 'm1');
    expect(okNow).toEqual({ ok: true });
    expect(delivered).toEqual([{ id: 'm1', urgent: true }]);
  });

  it('结果不明等用户决定：阻塞后续自动投递；confirm / discard / resend（含持久化会话绑定）行为正确', async () => {
    const dir = createTempDir();
    const dbFile = path.join(dir, 'engine.db');
    const store = openStore(dbFile);
    saveSessionRecord(store, 's-bound');

    const delivered: string[] = [];
    let unknownOnce = true;

    const makeDelivery = (): MailboxDeliveryPort => ({
      deliver: async (_sid, item) => {
        if (unknownOnce) {
          unknownOnce = false;
          return { status: 'unknown', error: '连接断开，结果不明' };
        }
        delivered.push(item.messageId);
        return { status: 'confirmed' };
      },
    });

    const mb = new SessionMailbox({ store, delivery: makeDelivery() });
    await mb.accept({ sessionId: 's-bound', messageId: 'u1', text: '可能发出去了', mode: 'later' });
    await mb.whenIdle('s-bound');

    // u1 结果不明，阻塞新消息 u2 自动投递，也阻塞 sendNow
    expect(mb.hasBlockedDelivery('s-bound')).toBe(true);
    await mb.accept({ sessionId: 's-bound', messageId: 'u2', text: '后续消息', mode: 'later' });
    await mb.whenIdle('s-bound');
    expect(delivered).toEqual([]);
    expect((await mb.sendNow('s-bound', 'u2')).ok).toBe(false);

    // 1. resend：换新编号原地保留顺序，先发重发的 u1，再发 u2；旧编号 u1 仍去重
    const resentTexts: string[] = [];
    const mbResend = new SessionMailbox({
      store,
      delivery: {
        deliver: async (_sid, item: EngineQueueItem) => {
          resentTexts.push(item.content[0]?.type === 'text' ? item.content[0].text : '');
          delivered.push(item.messageId);
          return { status: 'confirmed' };
        },
      },
    });
    expect(await mbResend.resolve('s-bound', 'u1', 'resend')).toEqual({ ok: true });
    await mbResend.whenIdle('s-bound');
    expect(resentTexts).toEqual(['可能发出去了', '后续消息']);
    expect(delivered[0]).not.toBe('u1');
    expect(delivered[1]).toBe('u2');
    expect((await mbResend.accept({ sessionId: 's-bound', messageId: 'u1', text: '重放', mode: 'later' })).duplicate).toBe(true);

    // 2. confirm：结清未决并放行后续
    delivered.length = 0;
    unknownOnce = true;
    const mbConfirm = new SessionMailbox({ store, delivery: makeDelivery() });
    await mbConfirm.accept({ sessionId: 's-confirm', messageId: 'c1', text: 'first', mode: 'later' });
    await mbConfirm.whenIdle('s-confirm');
    await mbConfirm.accept({ sessionId: 's-confirm', messageId: 'c2', text: 'second', mode: 'later' });
    await mbConfirm.whenIdle('s-confirm');
    expect(delivered).toEqual([]);
    expect(await mbConfirm.resolve('s-confirm', 'c1', 'confirm')).toEqual({ ok: true });
    await mbConfirm.whenIdle('s-confirm');
    expect(delivered).toEqual(['c2']);

    // 3. discard：放弃未决并放行后续
    delivered.length = 0;
    unknownOnce = true;
    const mbDiscard = new SessionMailbox({ store, delivery: makeDelivery() });
    await mbDiscard.accept({ sessionId: 's-discard', messageId: 'd1', text: 'drop me', mode: 'later' });
    await mbDiscard.whenIdle('s-discard');
    await mbDiscard.accept({ sessionId: 's-discard', messageId: 'd2', text: 'keep me', mode: 'later' });
    await mbDiscard.whenIdle('s-discard');
    expect(delivered).toEqual([]);
    expect(await mbDiscard.resolve('s-discard', 'd1', 'discard')).toEqual({ ok: true });
    await mbDiscard.whenIdle('s-discard');
    expect(delivered).toEqual(['d2']);
  });

  it('旧队列文件导入：按原顺序写入、跳过 started 与重复、坏文件原样保留、导入中途崩溃再启动不丢不重且旧消息先于新消息', async () => {
    const dir = createTempDir();
    const queuesDir = path.join(dir, 'queues');
    fs.mkdirSync(queuesDir, { recursive: true });

    // 正常文件：含 started（跳过）、pending、held(restart)、同文件重复 id
    fs.writeFileSync(
      path.join(queuesDir, 's-legacy.json'),
      JSON.stringify([
        { id: 'already-started', text: '已开始', mode: 'later', createdAt: 10, state: 'started' },
        { id: 'old-1', text: '旧消息1', mode: 'next', createdAt: 20, state: 'pending' },
        { id: 'old-1', text: '同文件重复', mode: 'later', createdAt: 21, state: 'pending' },
        { id: 'old-2', text: '旧消息2', mode: 'later', createdAt: 30, state: 'held', heldReason: 'restart', auto: true },
      ]),
      'utf8',
    );
    // 坏文件：非法 JSON
    fs.writeFileSync(path.join(queuesDir, 's-corrupt.json'), '{broken json', 'utf8');
    // 坏文件：非数组
    fs.writeFileSync(path.join(queuesDir, 's-not-array.json'), '{"a":1}', 'utf8');

    const warnings: string[] = [];
    const delivered: string[] = [];
    const dbFile = path.join(dir, 'engine.db');
    const store = openStore(dbFile);
    const mb = new SessionMailbox({
      store,
      logger: { warn: (msg) => warnings.push(msg) },
      delivery: {
        deliver: async (_sid, item) => {
          delivered.push(item.messageId);
          return { status: 'confirmed' };
        },
      },
    });

    // 模拟第一次导入在写库成功后、改名前进程中断：不改名且直接关闭数据库连接
    const firstReport = mb.importLegacyQueues(queuesDir, {
      renameFile: () => {
        throw new Error('simulated crash before rename');
      },
    });
    expect(firstReport.failedFiles).toEqual(['s-legacy.json']);
    mb.dispose();
    store.close();

    // 崩溃后原文件仍在，数据已持久入库；新进程打开全新 Store + SessionMailbox 再次导入
    expect(fs.existsSync(path.join(queuesDir, 's-legacy.json'))).toBe(true);
    const store2 = openStore(dbFile);
    expect(store2.pending('s-legacy', true).map((i) => i.messageId)).toEqual(['old-1', 'old-2']);

    const mb2 = new SessionMailbox({
      store: store2,
      logger: { warn: (msg) => warnings.push(msg) },
      delivery: {
        deliver: async (_sid, item) => {
          delivered.push(item.messageId);
          return { status: 'confirmed' };
        },
      },
    });

    const report = mb2.importLegacyQueues(queuesDir);
    expect(report).toEqual({
      importedFiles: 1,
      importedMessages: 0,
      skippedDuplicates: 2,
      corruptFiles: ['s-corrupt.json', 's-not-array.json'],
      failedFiles: [],
    });
    expect(fs.existsSync(path.join(queuesDir, 's-legacy.json'))).toBe(false);
    expect(fs.existsSync(path.join(queuesDir, 's-legacy.json.imported'))).toBe(true);
    expect(fs.existsSync(path.join(queuesDir, 's-corrupt.json'))).toBe(true);
    expect(fs.existsSync(path.join(queuesDir, 's-not-array.json'))).toBe(true);
    expect(warnings.length).toBeGreaterThanOrEqual(2);

    // 受理新消息并释放 restart：旧消息先于新消息投递
    await mb2.accept({ sessionId: 's-legacy', messageId: 'new-3', text: '新消息3', mode: 'later' });
    await mb2.release('s-legacy', 'restart');
    await mb2.whenIdle('s-legacy');
    expect(delivered).toEqual(['old-1', 'old-2', 'new-3']);
  });

  // --- 返工1 新增用例（覆盖第 1~9 条）---

  it('[返工1-1] delivery_unsent 绑定不一致导致 skipped 时停止本轮，不卡死事件循环并通知上层', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));
    const rec = saveSessionRecord(store, 's-bind', '/work/demo');
    const oldBinding = JSON.stringify([JSON.stringify(['local', 'claude', 'acc-1']), '/work/demo']);

    let deferOnce = true;
    const delivered: string[] = [];
    const deferredEvents: Array<{ sid: string; id: string; error?: string }> = [];
    const mb = new SessionMailbox({
      store,
      onDeliveryDeferred: (sid, id, error) => deferredEvents.push({ sid, id, error }),
      delivery: {
        deliver: async (_sid, item) => {
          if (deferOnce) {
            deferOnce = false;
            return { status: 'deferred' };
          }
          delivered.push(item.messageId);
          return { status: 'confirmed' };
        },
      },
    });

    await mb.accept({ sessionId: 's-bind', messageId: 'm-bind', text: '换号前消息', mode: 'later' });
    await mb.whenIdle('s-bind');

    // 用真实 retainUnsent 写入旧绑定摘要，再把会话切到新账号
    const pendingItem = store.pending('s-bind', true)[0]!;
    store.receipts.retainUnsent('s-bind', [pendingItem], oldBinding);
    store.save({
      ...rec,
      account: { machine: 'local', type: 'claude', accountId: 'acc-2' },
      revision: rec.revision + 1,
    });

    // 防止未修复代码在微任务死循环里卡死整个测试进程
    deferredEvents.length = 0;
    const origReserve = store.receipts.reserve.bind(store.receipts);
    let reserveCalls = 0;
    vi.spyOn(store.receipts, 'reserve').mockImplementation((...args) => {
      reserveCalls++;
      if (reserveCalls > 5) {
        throw new Error('pumpLoop 死循环：对未变更队首重复调用 reserve 超过 5 次');
      }
      return origReserve(...args);
    });

    await mb.pump('s-bind');

    expect(reserveCalls).toBe(1);
    expect(delivered).toEqual([]);
    expect(mb.sessionError('s-bind')).toBeTruthy();
    expect(deferredEvents).toHaveLength(1);
    expect(deferredEvents[0]!.id).toBe('m-bind');

    // 断言事件循环未被微任务卡死，setTimeout 能正常执行
    let timerRan = false;
    await new Promise<void>((resolve) => {
      setTimeout(() => {
        timerRan = true;
        resolve();
      }, 10);
    });
    expect(timerRan).toBe(true);
  });

  it('[返工1-2] reserve 抛出 DeliveryReservationError 时不崩溃、不产生未处理拒绝，消息留在队列并记录原因', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      const deferredEvents: Array<{ sid: string; id: string; error?: string }> = [];
      const mb = new SessionMailbox({
        store,
        logger: { warn: () => {} },
        onDeliveryDeferred: (sid, id, error) => deferredEvents.push({ sid, id, error }),
        delivery: {
          deliver: async () => ({ status: 'confirmed' }),
        },
      });

      vi.spyOn(store.receipts, 'reserve').mockImplementation(() => {
        throw new DeliveryReservationError(new Error('SQLITE_FULL'));
      });

      // accept 依然成功落库，不抛出，后台 pump 也不产生未处理拒绝
      const acc = await mb.accept({ sessionId: 's-rerr', messageId: 'm-rerr', text: '磁盘满', mode: 'later' });
      expect(acc).toEqual({ messageId: 'm-rerr', duplicate: false });
      await mb.whenIdle('s-rerr');

      // sendNow 返回 Result 而非抛出
      const nowRes = await mb.sendNow('s-rerr', 'm-rerr');
      expect(nowRes.ok).toBe(false);
      if (!nowRes.ok) {
        expect(nowRes.error).toContain('投递预留');
      }

      // 消息仍在队列里且有原因
      expect(store.pending('s-rerr', true).map((i) => i.messageId)).toEqual(['m-rerr']);
      expect(mb.sessionError('s-rerr')).toContain('投递预留');
      expect(deferredEvents.length).toBeGreaterThanOrEqual(1);

      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('[返工1-3] release 与 resolve 落库后立即返回，不等待耗时的 deliver 完成', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));
    saveSessionRecord(store, 's-nonblock');

    const gate1 = deferred<DeliveryOutcome>();
    let deliver1Started = false;
    let deliver1Done = false;
    const mb = new SessionMailbox({
      store,
      delivery: {
        deliver: async () => {
          deliver1Started = true;
          const out = await gate1.promise;
          deliver1Done = true;
          return out;
        },
      },
    });

    // 1. release 不等待 deliver（若阻塞等待 deliver，500ms 内即判失败）
    await mb.hold('s-nonblock', 'env');
    await mb.accept({ sessionId: 's-nonblock', messageId: 'm-rel', text: '慢投递', mode: 'later' });
    await Promise.race([
      mb.release('s-nonblock', 'env'),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('release 阻塞等待了 deliver')), 500)),
    ]);
    // release 返回时 deliver 尚未完成
    expect(deliver1Done).toBe(false);
    await vi.waitFor(() => expect(deliver1Started).toBe(true));
    gate1.resolve({ status: 'confirmed' });
    await mb.whenIdle('s-nonblock');
    expect(deliver1Done).toBe(true);

    // 2. resolve('resend') 也不等待 deliver
    const gate2 = deferred<DeliveryOutcome>();
    let calls = 0;
    let resendDone = false;
    const mb2 = new SessionMailbox({
      store,
      delivery: {
        deliver: async () => {
          calls++;
          if (calls === 1) return { status: 'unknown', error: '断线' };
          const out = await gate2.promise;
          resendDone = true;
          return out;
        },
      },
    });

    await mb2.accept({ sessionId: 's-nonblock', messageId: 'm-res', text: '重发慢', mode: 'later' });
    await mb2.whenIdle('s-nonblock');
    expect(await mb2.resolve('s-nonblock', 'm-res', 'resend')).toEqual({ ok: true });
    expect(resendDone).toBe(false);
    gate2.resolve({ status: 'confirmed' });
    await mb2.whenIdle('s-nonblock');
    expect(resendDone).toBe(true);
  });

  it('[返工1-4] 多会话就绪隔离：单个会话投递卡住或抛错不影响其他会话，也不产生未处理拒绝', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      let ready = false;
      let throwForErr = false;
      let readyListener: ((sid?: string) => void) | undefined;
      const slowGate = deferred<DeliveryOutcome>();
      const delivered: string[] = [];
      const warnings: string[] = [];

      const mb = new SessionMailbox({
        store,
        logger: { warn: (msg) => warnings.push(msg) },
        env: {
          needsWait: (sid) => {
            if (sid === 's-err' && throwForErr) throw new Error('env 状态查询炸了');
            return !ready;
          },
          onReady: (cb) => {
            readyListener = cb;
            return () => {
              readyListener = undefined;
            };
          },
        },
        delivery: {
          deliver: async (sid, item) => {
            if (sid === 's-slow') {
              return slowGate.promise;
            }
            delivered.push(`${sid}:${item.messageId}`);
            return { status: 'confirmed' };
          },
        },
      });

      await mb.accept({ sessionId: 's-slow', messageId: 'm-slow', text: '慢会话', mode: 'later' });
      await mb.accept({ sessionId: 's-err', messageId: 'm-err', text: '报错会话', mode: 'later' });
      await mb.accept({ sessionId: 's-fast', messageId: 'm-fast', text: '快会话', mode: 'later' });

      ready = true;
      throwForErr = true;
      readyListener?.();

      // 即使 s-slow 一直卡在 deliver 且 s-err 抛错，s-fast 仍立即被释放并投递
      await vi.waitFor(() => {
        expect(delivered).toEqual(['s-fast:m-fast']);
      });
      expect(warnings.length).toBeGreaterThanOrEqual(1);

      // syncEnv 同样隔离单会话异常
      await expect(mb.syncEnv()).resolves.toBeUndefined();

      slowGate.resolve({ status: 'confirmed' });
      await mb.whenIdle('s-slow');
      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).toEqual([]);
      mb.dispose();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('[返工1-5] 防漏唤醒：sendNow 确认后唤醒期间受理的新消息、deferred 不自动重试、撤回阻塞队首唤醒后续、收尾时 accept 不漏投', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));

    // A. sendNow 投递期间受理 m2 -> sendNow 确认后自动投递 m2
    const sendNowGate = deferred<DeliveryOutcome>();
    const deliveredA: string[] = [];
    let deferNormal = true;
    const mbA = new SessionMailbox({
      store,
      delivery: {
        deliver: async (_sid, item, _claim, opts) => {
          if (opts?.urgent) {
            const out = await sendNowGate.promise;
            if (out.status === 'confirmed') deliveredA.push(`urgent:${item.messageId}`);
            return out;
          }
          if (deferNormal) return { status: 'deferred' };
          deliveredA.push(`normal:${item.messageId}`);
          return { status: 'confirmed' };
        },
      },
    });

    await mbA.accept({ sessionId: 's-wake-a', messageId: 'm1', text: '第一条', mode: 'later' });
    await mbA.whenIdle('s-wake-a');

    // 开始 sendNow，期间会话忙结束（后续普通投递可成功），并在 sendNow 尚未返回时受理 m2
    const sendNowPromise = mbA.sendNow('s-wake-a', 'm1');
    await vi.waitFor(() => expect(mbA.hasBlockedDelivery('s-wake-a')).toBe(true));
    deferNormal = false;
    await mbA.accept({ sessionId: 's-wake-a', messageId: 'm2', text: '期间新消息', mode: 'later' });

    sendNowGate.resolve({ status: 'confirmed' });
    expect(await sendNowPromise).toEqual({ ok: true });
    await vi.waitFor(() => {
      expect(deliveredA).toEqual(['urgent:m1', 'normal:m2']);
    });

    // B. sendNow 返回 deferred 时不自动重试
    let deliverBCount = 0;
    const mbB = new SessionMailbox({
      store,
      delivery: {
        deliver: async () => {
          deliverBCount++;
          return { status: 'deferred' };
        },
      },
    });
    await mbB.accept({ sessionId: 's-wake-b', messageId: 'b1', text: '忙', mode: 'later' });
    await mbB.whenIdle('s-wake-b');
    const before = deliverBCount;
    const resB = await mbB.sendNow('s-wake-b', 'b1');
    expect(resB.ok).toBe(false);
    await mbB.whenIdle('s-wake-b');
    await new Promise((r) => setTimeout(r, 15));
    expect(deliverBCount).toBe(before + 1);

    // C. 撤回因绑定不一致卡住的队首后，后续消息被唤醒投递
    const recC = saveSessionRecord(store, 's-wake-c', '/work/c');
    const oldBindC = JSON.stringify([JSON.stringify(['local', 'claude', 'acc-1']), '/work/c']);
    let deferFirstC = true;
    const deliveredC: string[] = [];
    const mbC = new SessionMailbox({
      store,
      delivery: {
        deliver: async (_sid, item) => {
          if (deferFirstC) {
            deferFirstC = false;
            return { status: 'deferred' };
          }
          deliveredC.push(item.messageId);
          return { status: 'confirmed' };
        },
      },
    });
    await mbC.accept({ sessionId: 's-wake-c', messageId: 'c1', text: '旧绑定队首', mode: 'later' });
    await mbC.whenIdle('s-wake-c');
    store.receipts.retainUnsent('s-wake-c', [store.pending('s-wake-c', true)[0]!], oldBindC);
    store.save({ ...recC, account: { machine: 'local', type: 'claude', accountId: 'acc-2' }, revision: 2 });
    const origReserveC = store.receipts.reserve.bind(store.receipts);
    let reserveCallsC = 0;
    const reserveSpyC = vi.spyOn(store.receipts, 'reserve').mockImplementation((...args) => {
      if (args[0] === 's-wake-c') {
        reserveCallsC++;
        if (reserveCallsC > 5) throw new Error('pumpLoop 死循环：s-wake-c 重复调用 reserve 超过 5 次');
      }
      return origReserveC(...args);
    });
    await mbC.accept({ sessionId: 's-wake-c', messageId: 'c2', text: '后续正常消息', mode: 'later' });
    await mbC.whenIdle('s-wake-c');
    reserveSpyC.mockRestore();
    expect(deliveredC).toEqual([]);

    // 撤回卡住的 c1 -> c2 自动唤醒并投递
    expect(await mbC.cancel('s-wake-c', 'c1')).toEqual({ ok: true, text: '旧绑定队首' });
    await vi.waitFor(() => {
      expect(deliveredC).toEqual(['c2']);
    });

    // D. pump 收尾回调 onQueueChange 中受理新消息不漏投
    const deliveredD: string[] = [];
    let acceptedTail = false;
    const mbD = new SessionMailbox({
      store,
      onQueueChange: (sid) => {
        if (sid === 's-wake-d' && deliveredD.length === 1 && !acceptedTail) {
          acceptedTail = true;
          void mbD.accept({ sessionId: 's-wake-d', messageId: 'd2', text: '收尾瞬间受理', mode: 'later' });
        }
      },
      delivery: {
        deliver: async (_sid, item) => {
          deliveredD.push(item.messageId);
          return { status: 'confirmed' };
        },
      },
    });
    await mbD.accept({ sessionId: 's-wake-d', messageId: 'd1', text: '首条', mode: 'later' });
    await vi.waitFor(() => {
      expect(deliveredD).toEqual(['d1', 'd2']);
    });
  });

  it('[返工1-6] 旧文件导入单个失败不挡启动：改名被占用或写库失败记日志、列进报告并继续后续文件；写库后进程中断重启不丢不重', async () => {
    const dir = createTempDir();
    const dbFile = path.join(dir, 'engine.db');
    const queuesDir = path.join(dir, 'queues');
    fs.mkdirSync(queuesDir, { recursive: true });

    fs.writeFileSync(
      path.join(queuesDir, 's-0-dbfail.json'),
      JSON.stringify([{ id: 'db1', text: '写库失败', mode: 'later', createdAt: 5, state: 'pending' }]),
      'utf8',
    );
    fs.writeFileSync(
      path.join(queuesDir, 's-1-locked.json'),
      JSON.stringify([{ id: 'l1', text: '文件1被占用', mode: 'later', createdAt: 10, state: 'pending' }]),
      'utf8',
    );
    fs.writeFileSync(
      path.join(queuesDir, 's-2-ok.json'),
      JSON.stringify([{ id: 'o1', text: '文件2正常', mode: 'later', createdAt: 20, state: 'pending' }]),
      'utf8',
    );

    const warnings: string[] = [];
    const store1 = openStore(dbFile);
    const origEnqueue = store1.enqueue.bind(store1);
    vi.spyOn(store1, 'enqueue').mockImplementation((sid, item) => {
      if (sid === 's-0-dbfail') throw new Error('SQLITE_IOERR');
      return origEnqueue(sid, item);
    });
    const mb1 = new SessionMailbox({
      store: store1,
      logger: { warn: (msg) => warnings.push(msg) },
      delivery: { deliver: async () => ({ status: 'confirmed' }) },
    });

    // 模拟写库失败与 Windows 上文件改名报 EPERM（被占用），均不得抛出或阻断后续文件
    const report1 = mb1.importLegacyQueues(queuesDir, {
      renameFile: (from, to) => {
        if (from.endsWith('s-1-locked.json')) {
          const err = new Error('EPERM: resource busy or locked') as NodeJS.ErrnoException;
          err.code = 'EPERM';
          throw err;
        }
        fs.renameSync(from, to);
      },
    });

    expect(report1).toEqual({
      importedFiles: 1,
      importedMessages: 2,
      skippedDuplicates: 0,
      corruptFiles: [],
      failedFiles: ['s-0-dbfail.json', 's-1-locked.json'],
    });
    expect(warnings.length).toBeGreaterThanOrEqual(2);
    expect(fs.existsSync(path.join(queuesDir, 's-0-dbfail.json'))).toBe(true);
    expect(fs.existsSync(path.join(queuesDir, 's-1-locked.json'))).toBe(true);
    expect(fs.existsSync(path.join(queuesDir, 's-2-ok.json.imported'))).toBe(true);

    // 模拟进程中断后重启（关闭旧 Store，打开新 Store + 新 Mailbox 实例），靠去重补改名且不丢不重
    store1.close();
    const store2 = openStore(dbFile);
    const mb2 = new SessionMailbox({
      store: store2,
      delivery: { deliver: async () => ({ status: 'confirmed' }) },
    });

    const report2 = mb2.importLegacyQueues(queuesDir);
    expect(report2).toEqual({
      importedFiles: 2,
      importedMessages: 1,
      skippedDuplicates: 1,
      corruptFiles: [],
      failedFiles: [],
    });
    expect(fs.existsSync(path.join(queuesDir, 's-0-dbfail.json'))).toBe(false);
    expect(fs.existsSync(path.join(queuesDir, 's-0-dbfail.json.imported'))).toBe(true);
    expect(fs.existsSync(path.join(queuesDir, 's-1-locked.json'))).toBe(false);
    expect(fs.existsSync(path.join(queuesDir, 's-1-locked.json.imported'))).toBe(true);
    expect(store2.pending('s-0-dbfail', true).map((i) => i.messageId)).toEqual(['db1']);
    expect(store2.pending('s-1-locked', true).map((i) => i.messageId)).toEqual(['l1']);
    expect(store2.pending('s-2-ok', true).map((i) => i.messageId)).toEqual(['o1']);
  });

  it('[返工1-7] 旧文件导入改名不覆盖已有的 .imported 备份文件，两份都完整保留', () => {
    const dir = createTempDir();
    const queuesDir = path.join(dir, 'queues');
    fs.mkdirSync(queuesDir, { recursive: true });

    const prevContent = JSON.stringify([{ id: 'prev-1', text: '旧备份', mode: 'later', createdAt: 1 }]);
    const currContent = JSON.stringify([{ id: 'curr-1', text: '新导入', mode: 'later', createdAt: 2 }]);
    fs.writeFileSync(path.join(queuesDir, 's-bak.json.imported'), prevContent, 'utf8');
    fs.writeFileSync(path.join(queuesDir, 's-bak.json'), currContent, 'utf8');

    const store = openStore(path.join(dir, 'engine.db'));
    const mb = new SessionMailbox({
      store,
      delivery: { deliver: async () => ({ status: 'confirmed' }) },
    });

    const report = mb.importLegacyQueues(queuesDir);
    expect(report.importedFiles).toBe(1);
    expect(report.importedMessages).toBe(1);
    expect(fs.existsSync(path.join(queuesDir, 's-bak.json'))).toBe(false);
    // 原 .imported 未被覆盖
    expect(fs.readFileSync(path.join(queuesDir, 's-bak.json.imported'), 'utf8')).toBe(prevContent);
    // 新导入文件改名为不冲突的新名字
    expect(fs.readFileSync(path.join(queuesDir, 's-bak.json.imported.1'), 'utf8')).toBe(currContent);
  });

  it('[返工1-8] 旧文件导入默认值与旧 QueueStore 一致：不合法或缺失 mode 按 next，缺失 createdAt 用当前时间', () => {
    const dir = createTempDir();
    const queuesDir = path.join(dir, 'queues');
    fs.mkdirSync(queuesDir, { recursive: true });

    fs.writeFileSync(
      path.join(queuesDir, 's-def.json'),
      JSON.stringify([
        { id: 'd-bad', text: '非法模式', mode: 'invalid-mode' },
        { id: 'd-miss', text: '缺省模式' },
        { id: 'd-later', text: '显式延后', mode: 'later', createdAt: 1234 },
      ]),
      'utf8',
    );

    const store = openStore(path.join(dir, 'engine.db'));
    const mb = new SessionMailbox({
      store,
      now: () => 5555,
      delivery: { deliver: async () => ({ status: 'confirmed' }) },
    });

    mb.importLegacyQueues(queuesDir);
    const items = store.pending('s-def', true);
    expect(items.map((i) => ({ id: i.messageId, mode: i.mode, at: i.at }))).toEqual([
      { id: 'd-bad', mode: 'steer', at: 5555 },
      { id: 'd-miss', mode: 'steer', at: 5555 },
      { id: 'd-later', mode: 'queue', at: 1234 },
    ]);
  });

  it('[返工1-9] dispose 后不再预留或投递新消息，已在途的正常结清回执，后续 accept 仍可落库但不投递', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));

    const m1Gate = deferred<DeliveryOutcome>();
    const delivered: string[] = [];
    const mb = new SessionMailbox({
      store,
      delivery: {
        deliver: async (_sid, item) => {
          delivered.push(item.messageId);
          if (item.messageId === 'm1') return m1Gate.promise;
          return { status: 'confirmed' };
        },
      },
    });

    await mb.accept({ sessionId: 's-disp', messageId: 'm1', text: '在途', mode: 'later' });
    await mb.accept({ sessionId: 's-disp', messageId: 'm2', text: '排队中', mode: 'later' });
    await vi.waitFor(() => expect(delivered).toEqual(['m1']));

    // 关闭信箱
    mb.dispose();

    // 在途的 m1 仍应正常结清回执为 confirmed，而 m2 不得再预留或投递
    m1Gate.resolve({ status: 'confirmed' });
    await mb.whenIdle('s-disp');

    expect(store.receipts.stateOf('s-disp', 'm1')?.state).toBe('confirmed');
    expect(store.receipts.stateOf('s-disp', 'm2')).toBeUndefined();
    expect(delivered).toEqual(['m1']);
    expect(store.pending('s-disp', true).map((i) => i.messageId)).toEqual(['m2']);

    // dispose 后 accept 仍可落库但不触发投递
    const acc3 = await mb.accept({ sessionId: 's-disp', messageId: 'm3', text: '关闭后受理', mode: 'later' });
    expect(acc3).toEqual({ messageId: 'm3', duplicate: false });
    expect(store.seen('s-disp', 'm3')).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(delivered).toEqual(['m1']);

    // dispose 后 sendNow 也不得预留或投递
    const resNow = await mb.sendNow('s-disp', 'm2');
    expect(resNow.ok).toBe(false);
    if (!resNow.ok) expect(resNow.code).toBe(409);
    expect(store.receipts.stateOf('s-disp', 'm2')).toBeUndefined();
    expect(delivered).toEqual(['m1']);
  });
});
