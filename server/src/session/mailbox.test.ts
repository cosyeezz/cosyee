import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineQueueItem } from '@cosyee/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
    const store = openStore(path.join(dir, 'engine.db'));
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

    // 模拟第一次导入在写库成功后、改名前崩溃
    expect(() =>
      mb.importLegacyQueues(queuesDir, {
        renameFile: () => {
          throw new Error('simulated crash before rename');
        },
      }),
    ).toThrow('simulated crash before rename');

    // 崩溃后原文件仍在，数据已入库
    expect(fs.existsSync(path.join(queuesDir, 's-legacy.json'))).toBe(true);
    expect(store.pending('s-legacy', true).map((i) => i.messageId)).toEqual(['old-1', 'old-2']);

    // 重启后再次导入：不丢、不重，成功后改名为 .imported，坏文件原样保留并写日志
    const report = mb.importLegacyQueues(queuesDir);
    expect(report).toEqual({
      importedFiles: 1,
      importedMessages: 0,
      skippedDuplicates: 2,
      corruptFiles: ['s-corrupt.json', 's-not-array.json'],
    });
    expect(fs.existsSync(path.join(queuesDir, 's-legacy.json'))).toBe(false);
    expect(fs.existsSync(path.join(queuesDir, 's-legacy.json.imported'))).toBe(true);
    expect(fs.existsSync(path.join(queuesDir, 's-corrupt.json'))).toBe(true);
    expect(fs.existsSync(path.join(queuesDir, 's-not-array.json'))).toBe(true);
    expect(warnings.length).toBeGreaterThanOrEqual(2);

    // 受理新消息并释放 restart：旧消息先于新消息投递
    await mb.accept({ sessionId: 's-legacy', messageId: 'new-3', text: '新消息3', mode: 'later' });
    await mb.release('s-legacy', 'restart');
    expect(delivered).toEqual(['old-1', 'old-2', 'new-3']);
  });
});
