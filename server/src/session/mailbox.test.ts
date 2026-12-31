import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineQueueItem } from '@cosyee/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { savePaste } from '../pastes.js';
import { mailboxVmEnv } from '../engine/host/assemble.js';
import type { VmStatus } from '../engine/contract.js';
import type { EnginePort } from '../engine/runtime/deliveryLane.js';
import { DeliveryReservationError } from '../engine/runtime/deliveryReceipts.js';
import { Store, type RecordData } from '../engine/runtime/store.js';
import {
  SessionMailbox as RealMailbox,
  type DeliveryOutcome,
  type DeliveryPrepared,
  type MailboxDeliveryPort,
  type MailboxEnvPort,
} from './mailbox.js';
import type { HoldReason, IncomingMessage } from './types.js';

const opening = { cwd: '/work/demo', engine: 'claude', accountId: 'acc-1', machine: 'local', isNew: true } as const;
const noOpening = () => undefined;
class SessionMailbox extends RealMailbox {
  override accept(m: IncomingMessage) { return super.accept({ opening, ...m }); }
}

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

function defaultPrepare(store: Store): MailboxDeliveryPort['prepare'] {
  return async (sid) => {
    if (!store.get(sid)) saveSessionRecord(store, sid);
    return { status: 'ready', reservation: { kind: 'prompt' } };
  };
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

describe('普通本机发送去重', () => {
  let now = 10000;
  function boot(db: string) {
    const store = openStore(db);
    const box = new RealMailbox({ store, now: () => now, delivery: {
      async prepare() { return { status: 'busy' }; }, async deliver() { throw Error(); },
    } });
    const send = (messageId: string, text = '原文', sessionId = 's', mode: IncomingMessage['mode'] = 'next') =>
      box.accept({ sessionId, messageId, text, mode, opening }, 'message', []).then(r => r.duplicate);
    return { store, box, send };
  }

  it('同毫秒、跨会话、模式、原文空白、重启、闭区间与不滑窗；旧编号永久作废', async () => {
    const db = path.join(createTempDir(), 'inputs.sqlite');
    const first = boot(db);
    expect(await first.send('a')).toBe(false);
    expect(await first.send('b')).toBe(true);
    expect(await first.send('b', '原文', 'other')).toBe(false);
    expect(await first.send('c', '原文', 's', 'later')).toBe(false);
    expect(await first.send('d', '原文 ')).toBe(false);
    await first.box.whenIdle('s'); await first.box.whenIdle('other');
    first.box.dispose(); first.store.close();
    const { box, send, store } = boot(db);
    now += 1000;
    expect(await send('e')).toBe(true);
    now++;
    expect(await send('f')).toBe(false);
    expect(await send('b', '其他')).toBe(true);
    expect(box.merged('s', 'b')).toBe(true);
    expect(store.pending('s').map(i => i.messageId)).toEqual(['a', 'c', 'd', 'f']);
    await box.whenIdle('s'); box.dispose();
  });

  it('失败回滚；附件按内容与顺序比较，不读未知路径', async () => {
    const dir = createTempDir();
    const { box, send, store } = boot(path.join(dir, 'inputs.sqlite'));
    const image = (n: number) => savePaste(Buffer.from([137,80,78,71,13,10,26,10,0,0,0,n]), 'image/png', dir);
    const a = await image(1), b = await image(2), copy = await image(1);
    const pair = (l: string, r: string) => `看@"${l}"@"${r}"`;
    vi.spyOn(store, 'enqueue').mockImplementationOnce(() => { throw Error('回滚'); });
    await expect(send('failed', pair(a, b))).rejects.toThrow('回滚');
    expect(await send('1', pair(a, b))).toBe(false);
    expect(await send('2', pair(copy, b))).toBe(true);
    expect(await send('3', pair(b, a))).toBe(false);
    expect(await send('4', pair('unknown', a))).toBe(false);
    expect(await send('5', pair('unknown', a))).toBe(false);
    await box.whenIdle('s'); box.dispose();
  });
});

describe('端口代次与队首复查', () => {
  function fixture() {
    const store = openStore(path.join(createTempDir(), 'ports.db'));
    const { account, cwd } = saveSessionRecord(store, 's');
    const binding = JSON.stringify([JSON.stringify([account.machine, account.type, account.accountId]), cwd]);
    const item: EngineQueueItem = { messageId: 'a', content: [], at: 1, mode: 'queue' };
    const deliver = vi.fn<MailboxDeliveryPort['deliver']>(async () => ({ status: 'confirmed' }));
    const prepare = vi.fn(defaultPrepare(store));
    const unknown = vi.fn(), release = vi.fn();
    const box = new SessionMailbox({ store, delivery: { prepare, deliver }, onDeliveryUnknown: unknown,
      deliveryGuard: () => ({ current: () => true, bind() {}, release }) });
    const port: EnginePort = { binding, valid: () => true, warn: vi.fn(), write: f => store.transaction(f), serial: f => f(),
      prepare: async () => ({ ready: () => true, async deliver(claim) {
        expect(store.receipts.confirm(claim)).toBe(true);
        return { state: 'started', turnId: 't' };
      } }) };
    return { store, box, item, port, prepare, deliver, unknown, release };
  }

  it.each(['确认', '延后', '准备抛错', '投递抛错'])('每次投递%s后都释放停止归属', async kind => {
    const { store, box, item, prepare, deliver, release } = fixture();
    store.enqueue('s', item);
    if (kind === '延后') deliver.mockResolvedValueOnce({ status: 'deferred' } as never);
    if (kind === '准备抛错') prepare.mockRejectedValueOnce(new Error('失败'));
    if (kind === '投递抛错') deliver.mockRejectedValueOnce(new Error('失败'));
    await box.pump('s');
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it.each(['引擎', '宿主'])('%s准备中 detach，换另一端口后迟到结果不能投递或结清新预留', async kind => {
    const { store, box, item, port, prepare, deliver } = fixture();
    const gate = deferred<void>(), entered = deferred<void>();
    const late = vi.fn(async () => ({ state: 'started' as const, turnId: 'old' }));
    store.enqueue('s', item);
    if (kind === '宿主') prepare.mockImplementationOnce(async () => {
      entered.resolve(); await gate.promise;
      return { status: 'ready', reservation: { kind: 'prompt' } };
    });
    const old = kind === '引擎' ? box.resumeQueue('s', { ...port, async prepare() {
      entered.resolve(); await gate.promise;
      return { ready: () => true, deliver: late };
    } }) : box.pump('s');
    await entered.promise;
    box.detach('s');
    if (kind === '引擎') {
      deliver.mockResolvedValueOnce({ status: 'unknown' });
      await box.pump('s');
    } else await box.resumeQueue('s', { ...port, async prepare() {
      return { ready: () => true, deliver: async () => ({ state: 'started', turnId: 'new' }) };
    } });
    const pending = store.receipts.blocked('s');
    expect(pending).toHaveLength(1);
    gate.resolve(); await old;
    expect(store.receipts.blocked('s')).toEqual(pending);
    expect(late).not.toHaveBeenCalled();
    expect(deliver).toHaveBeenCalledTimes(kind === '引擎' ? 1 : 0);
  });

  it.each(['confirmed', 'unknown'] as const)('旧宿主投递迟到返回 %s，不得结清同号重接后的新预留，也不替它报未决', async status => {
    const { store, box, item, port, deliver, unknown } = fixture();
    const gate = deferred<void>(), entered = deferred<void>();
    store.enqueue('s', item);
    deliver.mockImplementationOnce(async () => {
      entered.resolve(); await gate.promise;
      return { status };
    });
    const old = box.pump('s');
    await entered.promise;
    const previous = deliver.mock.calls[0]![2];
    box.detach('s');
    // 模拟另一连接已证明旧调用未收到，独立解除旧回执。
    expect(store.receipts.release(previous)).toBe(true);
    await box.resumeQueue('s', { ...port, async prepare() {
      return { ready: () => true, deliver: async () => ({ state: 'started', turnId: 'new' }) };
    } });
    const next = store.receipts.blocked('s');
    expect(next).toHaveLength(1);
    expect(next[0]!.attempt).not.toBe(previous.attempt);
    gate.resolve(); await old;
    expect(unknown).not.toHaveBeenCalled();
    expect(store.receipts.blocked('s')).toEqual(next);
    expect(store.pending('s')).toEqual([item]);
  });

  it('旧引擎串行唤醒在 detach 后迟到，不能调用新引擎的准备或借用它的串行权', async () => {
    const { store, box, item, port } = fixture();
    const gate = deferred<void>(), entered = deferred<void>();
    const old = { ...port, prepare: vi.fn(async () => undefined), serial: vi.fn(async (run: () => Promise<void>) => {
      entered.resolve(); await gate.promise; await run();
    }) };
    store.enqueue('s', item);
    await box.resumeQueue('s', old);
    box.wakeHead('s'); await entered.promise;
    box.detach('s');
    const next = { ...port, prepare: vi.fn(port.prepare).mockResolvedValueOnce(undefined) };
    await box.resumeQueue('s', next);
    gate.resolve(); await old.serial.mock.results[0]!.value;
    expect(next.prepare).toHaveBeenCalledOnce();
    expect(old.prepare).toHaveBeenCalledOnce();
    expect(store.pending('s')).toEqual([item]);
    await box.resumeQueue('s', next);
    expect(store.pending('s')).toEqual([]);
  });

  it('队长 1、100、1000：一次热队首投递只复查一条，SQL 数量不随队长增长', async () => {
    const counts: number[] = [];
    for (const size of [1, 100, 1000]) {
      const { store, box, item, port } = fixture();
      store.transaction(() => {
        for (let i = 0; i < size; i++) store.enqueue('s', { ...item, messageId: String(i) });
      });
      const prefix = vi.spyOn(store, 'deliveryPrefix');
      const sql = vi.spyOn(store as unknown as { sql(query: string): unknown }, 'sql');
      const exec = vi.spyOn(store['db'], 'exec');
      const start = performance.now();
      await box.resumeQueue('s', port);
      const ms = performance.now() - start;
      const count = sql.mock.calls.length + exec.mock.calls.length;
      counts.push(count);
      console.log(`热队首 size=${size} sql=${count} prepared=${sql.mock.calls.length} exec=${exec.mock.calls.length} ms=${ms.toFixed(3)}`);
      const viewStart = performance.now();
      const view = box.projection('s');
      const viewMs = performance.now() - viewStart;
      console.log(`完整投影 size=${size} sql=${sql.mock.calls.length + exec.mock.calls.length - count} ms=${viewMs.toFixed(3)}`);
      expect(view.queue).toHaveLength(size - 1);
      expect(prefix.mock.calls).toEqual([['s', 1], ['s', 1]]);
      expect(store.pending('s')).toHaveLength(size - 1);
      expect(store.receipts.stateOf('s', '0')?.state).toBe('confirmed');
    }
    expect(new Set(counts).size).toBe(1);
  });
});

describe('从暂扣队列迁移：受理事务替代票据', () => {
  const message = (messageId: string, text = messageId): IncomingMessage => ({ sessionId: 's', messageId, text, mode: 'later' });
  function heldFixture(onChange?: () => void) {
    const store = openStore(path.join(createTempDir(), 'queue.sqlite'));
    saveSessionRecord(store, 's');
    const publish = vi.fn(onChange ?? (() => {}));
    const prepare = vi.fn(defaultPrepare(store));
    const box = new SessionMailbox({ store, startClosed: true, onQueueChange: publish,
      delivery: { prepare, deliver: async () => ({ status: 'unknown' }) } });
    return { box, store, publish, prepare };
  }

  it.each(['撤回', '同号更新'] as const)('目标%s后迟到受理不能复活、覆盖或挪动邻项', async change => {
    const { box, store, publish, prepare } = heldFixture();
    await box.hold('s', 'compact');
    for (const id of ['left', 'a', 'right']) await box.accept(message(id));
    if (change === '撤回') expect(await box.cancel('s', 'a')).toStrictEqual({ ok: true, text: 'a' });
    else expect(await box.accept(message('a', '新内容'))).toStrictEqual({ messageId: 'a', duplicate: true });
    const before = store.pending('s');
    expect(before.map(q => q.messageId)).toEqual(change === '撤回' ? ['left', 'right'] : ['left', 'a', 'right']);
    publish.mockClear();
    for (const text of ['旧票', '新票', '迟到确认']) expect(await box.accept(message('a', text))).toStrictEqual({ messageId: 'a', duplicate: true });
    expect(store.pending('s')).toStrictEqual(before);
    expect(prepare).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('只保存消息字段快照，重复确认与撤回不泄漏内部字段', async () => {
    const { box, store, publish } = heldFixture();
    await box.hold('s', 'compact');
    const input = { ...message('a', '原文'), mode: 'next' as const, source: 'peer' as const, state: 'started', heldReason: 'restart', token: 'fake' };
    await box.accept(input);
    input.text = '修改';
    await box.accept(input);
    expect(store.pending('s')).toStrictEqual([{ messageId: 'a', mode: 'steer', source: 'peer', state: 'held', heldReason: 'compact',
      at: expect.any(Number), content: [{ type: 'text', text: '原文' }], meta: { holdReasons: ['compact'] } }]);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(await box.cancel('s', 'a')).toMatchObject({ ok: false, code: 404 });
    expect(await box.cancel('s', 'a', 'stop')).toStrictEqual({ ok: true, text: '原文' });
    expect(store.pending('s')).toEqual([]);
    await expect(box.accept(message(''))).rejects.toThrow('messageId');
  });

  it('旧原件按来源和内部标记隔离，用户仍能操作同文插话，内部停止仍能撤销定时任务', async () => {
    const { store, box } = heldFixture();
    const item = { content: [{ type: 'text' as const, text: '同文' }], at: 1, mode: 'steer' as const };
    const inputs: EngineQueueItem[] = [
      { ...item, messageId: 'old' }, { ...item, messageId: 'explicit', source: 'user' },
      { ...item, messageId: 'system', source: 'system' }, { ...item, messageId: 'peer', source: 'peer' },
      { ...item, messageId: 'timer', meta: { auto: true } }, { ...item, messageId: 'remote', meta: { machine: 'other' } },
      { ...item, messageId: 'external', meta: { external: true } }, { ...item, messageId: 'continue', meta: { origin: 'continue' } },
    ];
    for (const q of inputs) store.enqueue('s', q);
    expect(box.queue('s', 'user').map(q => q.id)).toEqual(['old', 'explicit']);
    for (const q of inputs.slice(2)) expect(await box.cancel('s', q.messageId)).toMatchObject({ ok: false, code: 404 });
    expect(box.queue('s').map(q => q.id)).toEqual(inputs.map(q => q.messageId));
    expect(await box.cancel('s', 'timer', 'stop')).toMatchObject({ ok: true });
    expect(await box.cancel('s', 'explicit')).toEqual({ ok: true, text: '同文' });
  });

  it('按原因保序放行 pending，compact 不改普通、restart、started、未知及无原因条目', async () => {
    const { box, store, publish, prepare } = heldFixture();
    const item = (messageId: string, extra: Partial<EngineQueueItem> = {}): EngineQueueItem => ({
      messageId, content: [{ type: 'text', text: messageId }], mode: 'queue', at: 123, ...extra,
    });
    const untouched = [item('first', { state: 'pending' }), item('restart', { state: 'pending', heldReason: 'restart' }),
      item('a', { state: 'started', heldReason: 'compact' }), item('b', { state: 'started', heldReason: 'restart' }),
      item('c', { state: 'unknown' as EngineQueueItem['state'], heldReason: 'compact' }), item('d', { state: 'held' })];
    for (const q of untouched) store.enqueue('s', q);
    for (const id of ['take', 'send']) store.enqueue('s', item(id, { state: 'pending', heldReason: 'compact' }));
    for (const q of untouched) expect(await box.accept(message(q.messageId, '覆盖'))).toMatchObject({ duplicate: true });
    expect(await box.cancel('s', 'take')).toEqual({ ok: true, text: 'take' });
    await box.release('s', 'compact');
    await box.release('s', 'compact');
    expect(store.pending('s')).toStrictEqual([...untouched, item('send')]);
    expect(publish).toHaveBeenCalledTimes(2);
    await box.release('s', 'restart');
    await box.release('s', 'restart');
    expect(store.pending('s')).toStrictEqual([untouched[0], item('restart'), ...untouched.slice(2), item('send')]);
    expect(publish).toHaveBeenCalledTimes(3);
    expect(prepare).not.toHaveBeenCalled();
  });

  it('提交失败保留原队列并允许重试，不发布或调度', async () => {
    const { box, store, publish, prepare } = heldFixture();
    await box.hold('s', 'compact');
    await box.accept(message('a'));
    const before = store.pending('s');
    const fail = () => { throw new Error('保存失败'); };
    vi.spyOn(store, 'enqueue').mockImplementationOnce(fail);
    vi.spyOn(store.receipts, 'withdraw').mockImplementationOnce(fail);
    vi.spyOn(store, 'updatePending').mockImplementationOnce(fail);
    await expect(box.accept(message('b'))).rejects.toThrow('保存失败');
    await expect(box.cancel('s', 'a')).rejects.toThrow('保存失败');
    await expect(box.release('s', 'compact')).rejects.toThrow('保存失败');
    expect(store.pending('s')).toStrictEqual(before);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(prepare).not.toHaveBeenCalled();
    expect(await box.accept(message('b'))).toMatchObject({ duplicate: false, held: ['compact'] });
    expect(store.pending('s').map(q => q.messageId)).toEqual(['a', 'b']);
  });

  it('发布前已提交，观察者重入确认、撤回、同号重建不重发', async () => {
    const actions: Promise<unknown>[] = [];
    let entered = false;
    const { box, store, prepare, publish } = heldFixture(() => {
      if (entered) return;
      entered = true;
      actions.push(box.accept(message('a', '重复')), box.cancel('s', 'a'), box.accept(message('a', '重建')));
    });
    await box.hold('s', 'compact');
    await box.accept(message('a'));
    expect(await Promise.all(actions)).toEqual([{ messageId: 'a', duplicate: true }, { ok: true, text: 'a' }, { messageId: 'a', duplicate: true }]);
    expect(store.pending('s')).toEqual([]);
    expect(box.messageState('s', 'a')).toBe('withdrawn');
    expect(publish).toHaveBeenCalledTimes(2);
    expect(prepare).not.toHaveBeenCalled();
  });
});

describe('SessionMailbox', () => {
  it.each([
    { state: 'held' }, { state: 'started' }, { state: 'started', heldReason: 'restart' },
    { state: 'unknown' }, { state: 'held', heldReason: 'other' },
    { state: 'started', heldReason: 'compact' }, { state: 'unknown', heldReason: 'restart' },
    { state: 'pending', heldReason: 'unknown' },
    { state: 'held', heldReason: 'restart', meta: { holdReasons: ['imported'] } },
    { state: 'held', heldReason: 'restart', meta: { holdReasons: ['binding'] } },
  ])('冷恢复整批检查，尾项异常或须用户授权时不发凭据：%j', async tail => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    saveSessionRecord(store, 's');
    const head: EngineQueueItem = { messageId: 'a', at: 1, content: [], mode: 'queue' };
    store.enqueue('s', head);
    store.enqueue('s', { ...head, ...tail, messageId: 'b' } as EngineQueueItem);
    const prepare = vi.fn(defaultPrepare(store));
    const box = new RealMailbox({ store, startClosed: true, delivery: { prepare, async deliver() { throw Error(); } } });
    await box.startup(createTempDir(), () => new Map([['s', 'recovery']]));
    expect(box.recoveryPermit('s', () => store)).toBeUndefined();
    await box.pump('s');
    expect(prepare).not.toHaveBeenCalled();
    expect(store.pending('s')).toMatchObject([head, tail]);
  });

  it('回退和信箱清理同事务：失败无通知，提交后仅保留真正的 restart，结清未决', () => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    saveSessionRecord(store, 's');
    const change = vi.fn();
    const box = new RealMailbox({ store, onQueueChange: change,
      delivery: { prepare: defaultPrepare(store), async deliver() { throw Error(); } } });
    const item: EngineQueueItem = { messageId: 'head', content: [], mode: 'queue', at: 1 };
    store.enqueue('s', item);
    expect(store.receipts.reserve('s', 'attempt', [item])).toBeTruthy();
    for (const reason of ['switch', 'restart']) {
      store.enqueue('s', { ...item, messageId: reason, state: 'held', heldReason: 'restart', meta: { holdReasons: [reason] } });
    }
    expect(() => store.transaction(() => {
      box.discardInputs('s', ['head', 'switch']);
      throw Error('回滚');
    })).toThrow('回滚');
    expect(change).not.toHaveBeenCalled();
    expect(box.projection('s').unknown.get('head')?.attempt).toBe('attempt');
    expect(store.pending('s')).toHaveLength(3);
    const publish = store.transaction(() => box.discardInputs('s', ['head', 'switch']));
    expect(change).not.toHaveBeenCalled();
    publish();
    expect(change).toHaveBeenCalledOnce();
    expect(box.messageState('s', 'head')).toBe('discarded');
    expect(box.messageState('s', 'switch')).toBe('withdrawn');
    expect(box.projection('s').queue.map(item => item.messageId)).toEqual(['restart']);
  });

  it('错峰逐个放行，第二条拒收只重试该条，撤回独立暂扣不影响另一会话', async () => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    const sent: string[] = [];
    const notify = vi.fn();
    const box = new RealMailbox({ store, startClosed: true, onDeliveryDeferred: notify,
      delivery: { prepare: defaultPrepare(store), async deliver(_, item) {
        sent.push(item.messageId);
        return sent.length === 2 ? { status: 'deferred', error: '未发送' } : { status: 'confirmed' };
      } } });
    for (const sessionId of ['s', 'other']) {
      saveSessionRecord(store, sessionId);
      for (const messageId of ['a', 'b']) await box.accept({ sessionId, messageId, source: 'peer', text: messageId, mode: 'later' });
    }
    await box.hold('other', 'switch');
    await box.hold('other', 'restart');
    await box.startup(createTempDir(), () => new Map([['s', 'staggered'], ['other', 'staggered']]));
    await box.release('other', 'restart');
    expect(box.allowSession('s', 'staggered')).toBe(true);
    await box.whenIdle('s');
    expect(sent).toEqual(['a', 'b']);
    expect(notify).toHaveBeenCalledOnce();
    expect(box.queue('s').map(q => q.id)).toEqual(['b']);
    box.wakeHead('s'); await box.whenIdle('s');
    expect(sent).toEqual(['a', 'b', 'b']);
    expect(box.queue('other').map(q => q.held)).toEqual(['switch', 'switch']);
    expect(await box.cancel('other', 'a', 'stop')).toEqual({ ok: true, text: 'a' });
    await box.release('other', 'switch');
    expect(sent).toEqual(['a', 'b', 'b']);
    expect(box.allowSession('other', 'staggered')).toBe(true);
    await box.whenIdle('other');
    expect(sent).toEqual(['a', 'b', 'b', 'b']);
  });

  it('确认前绑定暂扣仍挡后项；前项未放行时不为后面的绑定消息准备', async () => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    saveSessionRecord(store, 's');
    const prepare = vi.fn(defaultPrepare(store));
    const box = new RealMailbox({ store, delivery: { prepare, async deliver() { return { status: 'unknown' }; } } });
    for (const messageId of ['a', 'b']) store.enqueue('s', { messageId, content: [], at: 1, mode: 'queue',
      state: 'held', heldReason: 'restart', meta: { holdReasons: ['binding'] } });
    expect((await box.sendNow('s', 'b')).ok).toBe(false);
    expect(prepare).not.toHaveBeenCalled();
    expect((await box.sendNow('s', 'a')).ok).toBe(false);
    expect(box.messageState('s', 'a')).toBe('unknown');
    expect((await box.sendNow('s', 'b')).ok).toBe(false);
    expect(prepare).toHaveBeenCalledOnce();
    expect(await box.resolve('s', 'a', 'discard')).toEqual({ ok: true });
    expect(box.queue('s')).toMatchObject([{ id: 'b', held: 'binding' }]);
  });
  it('按单号区分受理、延后原始异常、未决与开轮；仅有回执、启动行或进行中的轮均为待办', async () => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    const cause = Object.assign(Error('准备失败'), { code: 'CANCELLED' });
    const notify = vi.fn();
    let phase = 0;
    const box = new RealMailbox({ store, onDeliveryDeferred: notify, delivery: {
      async prepare() { if (!phase) throw cause; return { status: 'ready', reservation: { kind: 'prompt' } }; },
      async deliver(id, item) {
        expect(box.messageState(id, item.messageId)).toBe('delivering');
        return phase === 1 ? { status: 'unknown' } : { status: 'confirmed' };
      },
    } });
    const msg = { sessionId: 's', messageId: 'a', mode: 'later' as const, text: '首' };
    await expect(box.accept(msg)).rejects.toThrow('缺少完整');
    expect(box.messageState('s', 'a')).toBe('absent');
    saveSessionRecord(store, 's');
    await box.accept(msg); await box.whenIdle('s');
    expect(box.messageState('s', 'a')).toBe('pending');
    expect(notify.mock.calls[0]?.[3]).toBe(cause);
    phase = 1;
    box.wakeHead('s'); await box.whenIdle('s');
    expect(box.messageState('s', 'a')).toBe('unknown');
    expect(box.queue('s', 'user')).toMatchObject([{ id: 'a', text: '首' }]);
    expect(await box.resolve('s', 'a', 'discard')).toEqual({ ok: true });
    expect(box.messageState('s', 'a')).toBe('discarded');
    phase = 2;
    await box.accept({ ...msg, messageId: 'b' }); await box.whenIdle('s');
    expect(box.messageState('s', 'b')).toBe('confirmed');
    expect(box.hasOutstanding('s')).toBe(false);
    store.start('s', { turnId: 't', startedBy: 'message', messageIds: ['b'], startedAt: 1 });
    store.insertOpening('only', { ...opening, at: 1 });
    expect(store.receipts.reserve('r', 'attempt', [{ messageId: 'h', source: 'system', at: 1, mode: 'queue', content: [] }],
      'prompt', { origin: { kind: 'system' } })).toBeTruthy();
    expect(box.pendingSessions().slice().sort()).toEqual(['only', 'r', 's']);
    expect(box.queue('r')).toMatchObject([{ id: 'h' }]);
    expect(box.queue('r', 'user')).toEqual([]);
    for (const id of ['only', 'r', 's']) expect(box.hasOutstanding(id)).toBe(true);
    const batch = box.directoryPending();
    for (const id of ['only', 'r', 's']) {
      expect(batch(id)).toEqual(box.hasPending(id) ? box.holdReasons(id) : undefined);
      expect(batch(id)).toEqual(id === 'r' ? [] : undefined);
    }
  });

  it('目录批读与逐条待投递和暂扣口径一致，包含隔离、内存扣和全部持久原因', () => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    const box = new RealMailbox({ store, startClosed: true, delivery: { prepare: vi.fn(), deliver: vi.fn() } });
    const reasons = ['compact', 'handoff', 'switch', 'env', 'restart', 'imported', 'binding'] as const;
    for (const reason of reasons) store.enqueue(reason, { messageId: reason, at: 1, content: [], mode: 'queue',
      state: 'held', heldReason: 'restart', meta: { holdReasons: [reason] } });
    box.isolate('isolated');
    store.enqueue('flow', { messageId: 'flow', at: 1, content: [], mode: 'queue' });
    box.setFlowHolds('flow', new Set(['switch']), false);
    // 已确认送达、只差清理的暂扣项不再算待投递，也不影响后面消息的原因。
    for (const id of ['sent', 'sent-next']) {
      store.enqueue(id, { messageId: 'old', at: 1, content: [], mode: 'queue', state: 'held', heldReason: 'compact' });
      store['db'].prepare("INSERT INTO delivery_receipts(s,id,state) VALUES(?,'old','confirmed')").run(id);
    }
    store.enqueue('sent-next', { messageId: 'new', at: 2, content: [], mode: 'queue' });
    const batch = box.directoryPending();
    for (const id of [...reasons, 'flow', 'isolated', 'empty', 'sent', 'sent-next']) {
      expect(batch(id)).toEqual(box.hasPending(id) ? box.holdReasons(id) : undefined);
    }
    for (const reason of reasons) expect(batch(reason)).toEqual([reason]);
    expect(batch('isolated')).toEqual([]);
    expect(batch('sent')).toBeUndefined();
    expect(batch('sent-next')).toEqual([]);
    expect(batch('flow')).toEqual(['switch']);
  });

  it.each([['全是本机会话，一直不探测', undefined, false], ['环境启动中', 'starting', true]] as const)(
    '目录判断环境等待时启动信息整批只读一次，会话再多也不加查询，结果与逐条一致（%s）', (_name, state, waiting) => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    let emit!: (status: VmStatus) => void;
    const env = mailboxVmEnv({ usesVm: (id, openingOf) => openingOf(id)?.accountId === 'vm',
      host: { status: () => new Promise(() => {}), onState(cb) { emit = cb; return () => {}; } } });
    const box = new RealMailbox({ store, env, startClosed: true, delivery: { prepare: vi.fn(), deliver: vi.fn() } });
    if (state) emit({ kind: 'wsl2', state });
    let next = 0;
    const add = (until: number) => {
      for (; next < until; next++) {
        store.enqueue(`s${next}`, { messageId: 'm', at: 1, content: [], mode: 'queue' });
        store.insertOpening(`s${next}`, { ...opening, accountId: waiting && next % 2 ? 'vm' : 'host', at: 1 });
      }
    };
    const queries: string[] = [];
    const sql = store['sql'].bind(store);
    store['sql'] = query => { queries.push(query); return sql(query); };
    const counts = [10, 200].map(until => {
      add(until);
      queries.length = 0;
      const batch = box.directoryPending();
      const holds = Array.from({ length: until }, (_, i) => batch(`s${i}`));
      const selects = queries.filter(query => /SELECT/.test(query)).length;
      expect(queries.filter(query => /FROM openings/.test(query))).toHaveLength(1);
      expect(holds).toEqual(Array.from({ length: until }, (_, i) => waiting && i % 2 ? ['env'] : []));
      expect(holds).toEqual(Array.from({ length: until }, (_, i) => box.holdReasons(`s${i}`)));
      return selects;
    });
    expect(counts[1]).toBe(counts[0]);
  });

  it('整批读取启动信息失败时只试一次，每个会话都报同一错误，下次查询重新读取', () => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    let emit!: (status: VmStatus) => void;
    const env = mailboxVmEnv({ usesVm: (id, openingOf) => openingOf(id)?.accountId === 'vm',
      host: { status: () => new Promise(() => {}), onState(cb) { emit = cb; return () => {}; } } });
    const box = new RealMailbox({ store, env, startClosed: true, delivery: { prepare: vi.fn(), deliver: vi.fn() } });
    emit({ kind: 'wsl2', state: 'starting' });
    for (const id of ['a', 'b', 'c']) {
      store.enqueue(id, { messageId: 'm', at: 1, content: [], mode: 'queue' });
      store.insertOpening(id, { ...opening, accountId: 'vm', at: 1 });
    }
    const broken = new Error('读取失败');
    const read = vi.spyOn(store, 'openings').mockImplementationOnce(() => { throw broken; });
    const batch = box.directoryPending();
    for (const id of ['a', 'b', 'c']) expect(() => batch(id)).toThrow(broken);
    expect(read).toHaveBeenCalledTimes(1);
    expect(box.directoryPending()('a')).toEqual(['env']);
  });

  it.each(['准备', '投递'])('forget 同号重建后，旧%s迟到失败不复活原件、通知、错误或暂扣', async stage => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    const gate = deferred<void>(), entered = deferred<void>();
    const notify = vi.fn();
    const box = new SessionMailbox({ store, onDeliveryDeferred: notify, delivery: {
      async prepare() {
        if (stage === '准备') { entered.resolve(); await gate.promise; throw Error('旧错误'); }
        return { status: 'ready', reservation: { kind: 'prompt' } };
      },
      async deliver() { entered.resolve(); await gate.promise; return { status: 'deferred', error: '旧错误', holdReason: 'compact' }; },
    } });
    saveSessionRecord(store, 's');
    const m = { sessionId: 's', messageId: 'a', text: '原文', mode: 'later' as const };
    await box.accept(m); await entered.promise;
    const old = box.whenIdle('s');
    await box.hold('s', 'handoff');
    box.forget('s');
    expect(box.hasOutstanding('s')).toBe(false);
    expect(box.messageState('s', 'a')).toBe('absent');
    expect(box.holdReasons('s')).toEqual([]);
    await box.hold('s', 'switch');
    await box.accept({ ...m, text: '新原文' });
    gate.resolve(); await old;
    expect(notify).not.toHaveBeenCalled();
    expect(box.sessionError('s')).toBeUndefined();
    expect(box.messageState('s', 'a')).toBe('held');
    expect(box.queue('s')).toMatchObject([{ text: '新原文', held: 'switch' }]);
    expect(await box.cancel('s', 'a')).toEqual({ ok: true, text: '新原文' });
    expect(box.messageState('s', 'a')).toBe('withdrawn');
  });

  it('旧 restart 放行与新受理同事务，跨连接只见旧快照，失败重试只发布完整结果', async () => {
    const db = path.join(createTempDir(), 'engine.db');
    const store = openStore(db), reader = openStore(db);
    saveSessionRecord(store, 's');
    store.enqueue('s', { messageId: 'a', content: [{ type: 'text', text: '旧' }], at: 1, mode: 'queue', state: 'held', heldReason: 'restart' });
    const snapshots: string[][] = [];
    const box = new RealMailbox({ store, onQueueChange: id => snapshots.push(reader.pending(id).map(q => q.messageId)),
      delivery: { async prepare() { return { status: 'busy' }; }, async deliver() { throw Error(); } } });
    const m = { sessionId: 's', messageId: 'b', mode: 'later' as const, text: '新' };
    vi.spyOn(store, 'enqueue').mockImplementationOnce(() => {
      expect(reader.pending('s')).toMatchObject([{ messageId: 'a', heldReason: 'restart' }]);
      throw Error('写入失败');
    });
    await expect(box.accept(m)).rejects.toThrow('写入失败');
    expect(snapshots).toEqual([]);
    expect(box.messageState('s', 'a')).toBe('held');
    await box.accept(m); await box.whenIdle('s');
    expect(snapshots).toEqual([['a', 'b']]);
    expect(box.messageState('s', 'a')).toBe('pending');
  });

  it('系统头准备时立即发送不抢占，暂扣不拦系统头且不被它解除', async () => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    saveSessionRecord(store, 's');
    const prepare = vi.fn(defaultPrepare(store));
    const box = new RealMailbox({ store, delivery: { prepare, async deliver() { throw Error(); } } });
    await box.hold('s', 'compact');
    await box.accept({ sessionId: 's', messageId: 'a', text: '普通', mode: 'next' });
    const gate = deferred<boolean>();
    const send = box.deliverSystemHead('s', { messageId: 'h', source: 'system', content: [], at: 1, mode: 'queue' }, {
      origin: { kind: 'system' }, binding: JSON.stringify([JSON.stringify(['local', 'claude', 'acc-1']), '/work/demo']),
      ready: () => true, prepare: () => gate.promise,
      deliverReserved: async (_, claim) => store.receipts.release(claim),
    });
    expect(await box.sendNow('s', 'a')).toMatchObject({ ok: false, error: '正在投递' });
    gate.resolve(true);
    expect(await send).toBe(true);
    expect(prepare).not.toHaveBeenCalled();
    expect(box.queue('s')).toMatchObject([{ id: 'a', held: 'compact' }]);
  });
  it('启动闸门挡全部唤醒、立即发送和系统头，导入迁移后先算暂扣再同步环境，仅放行授权会话', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));
    const sent: string[] = [];
    let waiting = true, ready!: () => void;
    const warn = vi.fn();
    const box = new SessionMailbox({ store, startClosed: true, logger: { warn }, env: {
      needsWait: () => waiting, onReady(fn) { ready = fn; return () => {}; },
    }, delivery: { prepare: defaultPrepare(store), async deliver(id, q) { sent.push(id + q.messageId); return { status: 'confirmed' }; } } });
    const send = (sessionId: string, messageId = '1') => box.accept({ sessionId, messageId, text: '原文', mode: 'later' });
    for (const id of ['a', 'c', 'd', 'e']) await send(id);
    await box.accept({ sessionId: 'b', messageId: '1', text: '错峰待发', mode: 'later', source: 'peer' });
    await box.hold('a', 'compact');
    waiting = false; ready();
    await box.release('a', 'compact');
    box.wakeHead('a'); await box.pump('a');
    expect(await box.sendNow('a', '1')).toMatchObject({ ok: false, error: '正在恢复，请稍后' });
    await expect(box.deliverSystemHead('a', { messageId: 'h', content: [], source: 'system', mode: 'queue', at: 1 }, {
      origin: { kind: 'system' }, binding: 'x', ready: () => true, prepare: async () => true, deliverReserved: async () => true,
    })).rejects.toThrow('正在恢复');
    expect(sent).toEqual([]);
    fs.writeFileSync(path.join(dir, 'old.json'), JSON.stringify([{ id: 'old', text: '旧' }]));
    store.intent('old', 'send', 'waiting', { ...opening, args: ['新', { model: 'm', effort: 'high' }, 'new'] }, 'new');
    await expect(box.startup(dir, () => { throw Error('恢复失败'); })).rejects.toThrow('恢复失败');
    expect(box.gateClosed).toBe(true);
    expect(box.queue('old').map(q => q.id)).toEqual(['old', 'new']);
    await box.startup(dir, async () => {
      await box.hold('e', 'switch');
      expect(sent).toEqual([]);
      return new Map([['a', 'ready'], ['b', 'staggered'], ['c', 'recovery'], ['e', 'ready'], ['old', 'ready']] as const);
    });
    await box.whenIdle('a');
    expect(warn).toHaveBeenCalledOnce();
    expect(sent).toEqual(['a1']);
    expect(box.allowSession('c', 'staggered')).toBe(false);
    await send('c', '2'); await send('b', '2'); await box.whenIdle('b');
    expect(sent).toEqual(['a1', 'b1', 'b2']);
    for (const id of ['c', 'd']) {
      expect(box.allowSession(id, 'recovery')).toBe(true);
      await box.whenIdle(id);
    }
    await box.release('e', 'switch'); await box.whenIdle('e');
    expect(sent).toEqual(['a1', 'b1', 'b2', 'c1', 'c2', 'd1', 'e1']);
  });

  it.each(['engine', 'accountId', 'machine', 'cwd', 'isNew'] as const)('首条重启许可签发后 opening 的 %s 改变，不得放行', async field => {
    const db = path.join(createTempDir(), 'engine.db');
    const store = openStore(db), other = openStore(db);
    store.insertOpening('s', { ...opening, at: 1 });
    store.enqueue('s', { messageId: 'first', content: [{ type: 'text', text: '首条' }], at: 1, mode: 'queue', state: 'held', heldReason: 'restart' });
    const deliver = vi.fn(async () => ({ status: 'confirmed' as const }));
    const box = new SessionMailbox({ store, startClosed: true, delivery: { prepare: defaultPrepare(store), deliver } });
    await box.startup(createTempDir(), () => new Map([['s', 'recovery']]));
    const permit = box.recoveryPermit('s', () => store);
    expect(permit).toBeDefined();
    const changed = { engine: 'pi', accountId: 'acc-2', machine: 'remote', cwd: '/other', isNew: 0 };
    other['db'].prepare(`UPDATE openings SET ${field}=? WHERE s=?`).run(changed[field], 's');
    expect(permit!()).toBe(false);
    expect(box.holdReasons('s')).toEqual(['restart']);
    expect(store.receipts.hasPending('s')).toBe(false);
    expect(deliver).not.toHaveBeenCalled();
  });

  it.each(['撤回', '换号', '删除重建', '暂停', '新增暂扣', '实例变化', '正文变化', '成功'])('冷恢复凭据限原批次且一次有效：%s', async action => {
    const db = path.join(createTempDir(), 'engine.db');
    const store = openStore(db);
    const other = openStore(db);
    const items = ['a', 'b'].map(messageId => ({ messageId, content: [{ type: 'text' as const, text: '旧' }],
      at: 1, mode: 'queue' as const, state: 'held' as const, heldReason: 'restart' as const }));
    function seed() { saveSessionRecord(other, 's'); for (const q of items) other.enqueue('s', q); }
    seed();
    const sent: string[] = [];
    const box = new SessionMailbox({ store, startClosed: true, delivery: { prepare: defaultPrepare(store),
      async deliver(_, item) { sent.push(item.messageId); return { status: 'confirmed' }; } } });
    await box.startup(createTempDir(), () => new Map([['s', 'recovery']]));
    let owner = {};
    const permit = box.recoveryPermit('s', () => owner)!;
    if (action === '撤回') await box.cancel('s', 'b');
    if (action === '换号') { const r = other.get('s')!; r.account.accountId = 'other'; other.save(r); saveSessionRecord(other, 's'); }
    if (action === '删除重建') { other.remove('s'); seed(); }
    if (action === '暂停') box.invalidateRecovery('s');
    if (action === '新增暂扣') { await box.hold('s', 'switch'); await box.release('s', 'switch'); }
    if (action === '实例变化') owner = {};
    if (action === '正文变化') other.updatePending('s', items[1]!, { ...items[1]!, content: [] });
    if (action === '成功') await box.accept({ sessionId: 's', messageId: 'later', source: 'peer', text: '后', mode: 'later' });
    expect(permit()).toBe(action === '成功');
    expect(permit()).toBe(false);
    await box.whenIdle('s');
    expect(sent).toEqual(action === '成功' ? ['a', 'b'] : []);
    expect(box.queue('s').every(q => q.held === 'restart')).toBe(true);
    if (action === '成功') expect(box.queue('s').map(q => q.id)).toEqual(['later']);
  });
  it.each(['换目录', '目录换回', '改模型', '新增待答', '换用途', '新增停止', '换令牌', '改期', '撤回队尾', '换实例', '关闭', '重签', '无变化'])(
    '冷恢复检查迟到：%s，旧许可不能解扣或清除新许可', async change => {
      const db = path.join(createTempDir(), 'engine.db');
      const store = openStore(db), peer = openStore(db);
      const record = saveSessionRecord(peer, 's');
      const originals = ['a', 'b'].map(messageId => ({ messageId, at: 1, mode: 'queue' as const,
        content: [{ type: 'text' as const, text: messageId }], state: 'held' as const, heldReason: 'restart' as const }));
      for (const item of originals) peer.enqueue('s', item);
      const waiting = { kind: 'transient', reason: '等待', state: 'waiting', at: 1, retryAt: 2, attempts: 1 };
      if (change === '换令牌' || change === '改期') peer.writeStop('s', waiting, 1);
      const old = peer.readStopRow('s');
      const sent: string[] = [];
      const box = new RealMailbox({ store, startClosed: true, delivery: { prepare: defaultPrepare(store),
        async deliver(_, q) { sent.push(q.messageId); return { status: 'confirmed' }; } } });
      let owner = {};
      const issue = () => box.recoveryPermit('s', () => owner)!;
      let permit!: () => boolean;
      await box.startup(createTempDir(), () => { permit = issue(); return new Map([['s', 'recovery']]); });
      expect(permit).toBeTypeOf('function');
      const gate = deferred<void>();
      const late = gate.promise.then(permit);
      if (change === '换目录' || change === '目录换回') peer.save({ ...record, cwd: '/other' });
      if (change === '目录换回') peer.save(record);
      if (change === '改模型') peer.save({ ...record, model: 'other' });
      if (change === '新增待答') peer.save({ ...record, requests: [{ kind: 'question', requestId: 'q', questions: [], at: 1 }] });
      if (change === '换用途') peer.save({ ...record, kind: 'delegate' });
      if (change === '新增停止' || change === '换令牌') peer.writeStop('s', waiting, 2);
      if (change === '改期') peer.writeStop('s', { ...waiting, retryAt: 3 }, 2);
      if (change === '撤回队尾') await box.cancel('s', 'b');
      if (change === '换实例') owner = {};
      if (change === '关闭') box.dispose();
      const next = change === '重签' ? issue() : undefined;
      const stop = peer.readStopRow('s');
      if (old) expect(stop?.identity).not.toEqual(old.identity);
      gate.resolve();
      expect(await late).toBe(change === '无变化');
      expect(permit()).toBe(false);
      await box.whenIdle('s');
      if (change !== '无变化') {
        expect(sent).toEqual([]);
        expect(peer.pending('s', true)).toEqual(change === '撤回队尾' ? originals.slice(0, 1) : originals);
        expect(peer.receipts.blocked('s')).toEqual([]);
      }
      if (change === '重签') {
        expect(next!()).toBe(true);
        expect(next!()).toBe(false);
        await box.whenIdle('s');
      }
      if (change === '重签' || change === '无变化') {
        expect(sent).toEqual(['a', 'b']);
        expect(peer.pending('s', true)).toEqual([]);
      }
      expect(peer.readStopRow('s')).toEqual(stop);
      box.dispose();
    });

  it.each([
    { kind: 'delegate' }, { cwd: ' ' }, { model: ' ' }, { model: undefined },
    { requests: [{ kind: 'question', requestId: 'q', questions: [], at: 1 }] },
    { account: { type: 'claude', machine: 'local', accountId: '' } },
  ] satisfies Partial<RecordData>[])('不为损坏、非主会话或待答记录签出恢复许可：%j', (patch: Partial<RecordData>) => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    store.save({ ...saveSessionRecord(store, 's'), ...patch });
    const item = { messageId: 'a', at: 1, content: [], mode: 'queue' as const, state: 'held' as const, heldReason: 'restart' as const };
    store.enqueue('s', item);
    const prepare = vi.fn(defaultPrepare(store));
    const box = new RealMailbox({ store, delivery: { prepare, async deliver() { throw Error(); } } });
    expect(box.recoveryPermit('s', () => store)).toBeUndefined();
    expect(prepare).not.toHaveBeenCalled();
    expect(store.pending('s', true)).toEqual([item]);
    box.dispose();
  });

  it.each([{ state: 'retrying' }, { state: 'compacting' }, { error: '失败' }, { quotaCompact: {} },
    { account: 'other' }, { cwd: '/other' }])('停止记录不允许恢复：%j，保留原件和停卡', async patch => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    saveSessionRecord(store, 's');
    const item = { messageId: 'a', at: 1, content: [], mode: 'queue' as const, state: 'held' as const, heldReason: 'restart' as const };
    store.enqueue('s', item);
    store.writeStop('s', { kind: 'transient', state: 'waiting', attempts: 1, reason: '暂停', at: 1, ...patch }, 1);
    const stop = store.readStopRow('s');
    const prepare = vi.fn(defaultPrepare(store));
    const box = new RealMailbox({ store, delivery: { prepare, async deliver() { throw Error(); } } });
    expect(box.recoveryPermit('s', () => store)).toBeUndefined();
    await box.pump('s');
    expect(prepare).not.toHaveBeenCalled();
    expect(store.pending('s', true)).toEqual([item]);
    expect(store.readStopRow('s')).toEqual(stop);
    expect(store.receipts.blocked('s')).toEqual([]);
    box.dispose();
  });

  it('旧意图逐条提交：第二条结清前断电，重开原库只补一次，坏数据隔离，同号不覆盖', async () => {
    const db = path.join(createTempDir(), 'engine.db');
    const warn = vi.fn();
    const boot = () => {
      const store = openStore(db);
      const box = new RealMailbox({ store, logger: { warn }, delivery: { prepare: defaultPrepare(store), async deliver() { throw Error(); } } });
      return { store, box };
    };
    let { store, box } = boot();
    const config = { model: 'sonnet', effort: 'high' };
    const send = (id: string) => ({ ...opening, args: ['首\n条', config, id, 'next', 'continue', 'peer', true] });
    for (const id of ['a', 'b']) store.intent('s', 'send', 'waiting', send(id), id);
    const finish = store.finishIntent.bind(store);
    vi.spyOn(store, 'finishIntent').mockImplementationOnce(finish).mockImplementationOnce(() => { throw Error('断电'); });
    const isolate = vi.fn();
    expect(box.migrateLegacySends(isolate)).toEqual({ migrated: 1, duplicates: 0, failed: 1 });
    expect(isolate).toHaveBeenCalledWith('s', expect.objectContaining({ message: '断电' }));
    expect(store.pending('s').map(i => i.messageId)).toEqual(['a']);
    box.dispose(); store.close();
    ({ store, box } = boot());
    expect(store.intents('send').map(i => i.id)).toEqual(['b']);
    store.intent('s', 'send', 'waiting', {}, 'a');
    store.intent('s', 'send', 'waiting', {}, 'bad');
    store.intent('s', 'send', 'waiting', send('c'), 'c');
    expect(box.migrateLegacySends(isolate)).toEqual({ migrated: 2, duplicates: 1, failed: 1 });
    expect(isolate).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
    expect(box.opening('s')).toMatchObject(opening);
    expect(store.pending('s')).toMatchObject(['a', 'b', 'c'].map(messageId => ({ messageId, mode: 'steer', source: 'peer',
      content: [{ type: 'text', text: '首\n条' }], meta: { config, origin: 'continue', auto: true } })));
    expect(store.intents('send')).toMatchObject([{ id: 'bad', data: {} }]);
  });

  it.each([{ cwd: '/else' }, { accountId: 'acc-2' }, { engine: 'codex' }])('迁移绑定变更 %j 不投，可撤回原文', async change => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    saveSessionRecord(store, 's');
    const prepare = vi.fn(defaultPrepare(store));
    const box = new RealMailbox({ store, delivery: { prepare, async deliver() { throw Error(); } } });
    store.intent('s', 'send', 'waiting', { ...opening, ...change, args: ['旧\n意图', { model: 'a', effort: 'high' }, 'm', 'later'] }, 'm');
    expect(box.migrateLegacySends().migrated).toBe(1);
    expect(store.intents('send')).toEqual([]);
    await box.pump('s');
    expect(prepare).not.toHaveBeenCalled();
    expect(box.queue('s')).toMatchObject([{ id: 'm', held: 'binding', mode: 'later' }]);
    expect(await box.cancel('s', 'm')).toEqual({ ok: true, text: '旧\n意图' });
  });
  it('首条受理原子写启动信息，建行后首轮前重启仍是新会话，开轮回滚不清除', async () => {
    const db = path.join(createTempDir(), 'engine.db');
    const boot = () => {
      const store = openStore(db);
      const box = new RealMailbox({ store, now: () => 12, delivery: {
        async prepare() { return { status: 'busy' }; }, async deliver() { throw Error(); },
      } });
      return { store, box };
    };
    let { store, box } = boot();
    const m = { sessionId: 's', messageId: 'a', text: '首', mode: 'later' as const };
    await expect(box.accept(m)).rejects.toThrow('缺少完整');
    expect(store.pendingSessions()).toEqual([]);
    const fail = vi.spyOn(store, 'enqueue').mockImplementationOnce(() => { throw Error('故障'); });
    await expect(box.accept({ ...m, opening })).rejects.toThrow('故障');
    fail.mockRestore();
    expect(box.opening('s')).toBeUndefined();
    await box.accept({ ...m, opening });
    await box.whenIdle('s');
    saveSessionRecord(store, 's');
    box.dispose(); store.close();
    ({ store, box } = boot());
    expect(box.opening('s')).toEqual({ ...opening, at: 12 });
    const other = { ...m, messageId: 'b', opening: { ...opening, isNew: false } };
    await expect(box.accept(other)).rejects.toThrow('已变更');
    const start = () => store.start('s', { turnId: 't', messageIds: ['a'], startedAt: 42, startedBy: 'message' });
    expect(() => store.transaction(() => { start(); throw Error('回滚'); })).toThrow('回滚');
    expect(box.opening('s')?.isNew).toBe(true);
    start();
    expect(box.opening('s')).toBeUndefined();
    await box.accept(other);
    expect(box.opening('s')).toBeUndefined();
  });

  it('最后撤回或删除才清启动信息，仅有启动行也列为待处理', async () => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    const box = new RealMailbox({ store, delivery: { async prepare() { return { status: 'busy' }; }, async deliver() { throw Error(); } } });
    const m = { sessionId: 's', text: '原文', mode: 'later' as const };
    await box.accept({ ...m, messageId: 'a', opening });
    await box.accept({ ...m, messageId: 'b' });
    await box.cancel('s', 'a');
    expect(box.opening('s')).toMatchObject(opening);
    await box.cancel('s', 'b');
    expect(box.opening('s')).toBeUndefined();
    store.insertOpening('s', { ...opening, at: 1 });
    expect(store.pendingSessions()).toEqual(['s']);
    store.remove('s');
    expect(store.pendingSessions()).toEqual([]);
  });
  it.each(['用户', '主动继续'])('混合导入连续重启两次，系统、同号和自动不放行，%s才按序放行', async action => {
    const dir = createTempDir();
    const db = path.join(dir, 'engine.db');
    fs.writeFileSync(path.join(dir, 's.json'), JSON.stringify([
      { id: 'old', text: '原文', state: 'pending', source: 'peer', auto: true },
      { id: 'restart', text: '后', state: 'held', heldReason: 'restart', source: 'system' },
    ]));
    const sent: string[] = [];
    const boot = () => {
      const store = openStore(db);
      const box = new SessionMailbox({ store, delivery: { prepare: defaultPrepare(store),
        async deliver(_, item) { sent.push(item.messageId); return { status: 'confirmed' }; } } });
      return { store, box };
    };
    let { store, box } = boot();
    saveSessionRecord(store, 's');
    expect(box.importLegacyQueues(dir).importedMessages).toBe(2);
    for (let i = 0; i < 2; i++) {
      box.dispose(); store.close();
      ({ store, box } = boot());
      await box.pump('s');
      expect(box.queue('s').map(q => q.held)).toEqual([undefined, 'restart']);
      expect(box.queue('s', 'user')).toEqual([]);
      expect(box.entries('s').map(q => q.heldReasons)).toEqual([['imported'], ['restart']]);
      expect(store.pending('s')).toMatchObject([{ source: 'peer', meta: { auto: true } }, { source: 'system' }]);
    }
    const msg = { sessionId: 's', text: '新', mode: 'later' as const };
    await box.accept({ ...msg, messageId: 'old' });
    for (const source of ['system', 'peer'] as const) await box.accept({ ...msg, source, messageId: source });
    await box.accept({ ...msg, auto: true, messageId: 'auto' });
    expect(box.entries('s')[0]?.heldReasons).toEqual(['imported']);
    expect(box.entries('s').slice(2).every(e => !e.heldReasons.includes('imported'))).toBe(true);
    expect(sent).toEqual([]);
    if (action === '用户') await box.accept({ ...msg, messageId: 'user' });
    else box.continueSession('s');
    await box.whenIdle('s');
    expect(sent).toEqual(['old', 'restart', 'system', 'peer', 'auto', ...(action === '用户' ? ['user'] : [])]);
  });

  it('续接标记随解扣事务落到首条可用消息，重启后仍只有一条，命令及用户原文不变', async () => {
    const file = path.join(createTempDir(), 'engine.db');
    const store = openStore(file);
    saveSessionRecord(store, 's');
    const box = new SessionMailbox({ store, delivery: { prepare: defaultPrepare(store),
      async deliver() { throw Error('重启扣未解除，不应投递'); } } });
    await box.hold('s', 'compact');
    await box.hold('s', 'restart');
    const texts = [' /model', '进度怎么样？', '暂停原任务'];
    await box.accept({ sessionId: 's', messageId: 'notice', text: '回执', source: 'system', mode: 'later' });
    for (const [i, text] of texts.entries()) {
      await box.accept({ sessionId: 's', messageId: `m${i}`, text, mode: 'later' });
    }
    const update = store.updatePending.bind(store);
    const fail = vi.spyOn(store, 'updatePending').mockImplementationOnce(update).mockImplementationOnce(update).mockReturnValueOnce(false);
    expect(() => box.finishCompact('s', true)).toThrow('队列已变更');
    fail.mockRestore();
    expect(store.pending('s').some(q => q.meta?.resumeAfterCompact)).toBe(false);
    box.finishCompact('s', true);
    box.finishCompact('s', true);
    const reopened = openStore(file);
    const [notice, ...pending] = reopened.pending('s');
    expect(notice?.meta?.resumeAfterCompact).toBeUndefined();
    expect(pending.map(q => q.meta?.resumeAfterCompact)).toEqual([undefined, true, undefined]);
    expect(pending.map(q => q.content)).toEqual(texts.map(text => [{ type: 'text', text }]));
    expect(pending.every(q => q.heldReason === 'restart')).toBe(true);
    await box.accept({ sessionId: 's', messageId: 'later', text: '新任务', mode: 'later' });
    expect((await box.cancel('s', 'm1')).ok).toBe(true);
    expect(store.pending('s').filter(q => q.meta?.resumeAfterCompact).map(q => q.messageId)).toEqual(['m2']);
    expect((await box.cancel('s', 'm2')).ok).toBe(true);
    expect(store.pending('s').some(q => q.meta?.resumeAfterCompact)).toBe(false);
  });

  it('排空与压缩叠加，第二项解扣失败整批回滚，重试一次发布且不越过排空', async () => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    saveSessionRecord(store, 's');
    const notify = vi.fn();
    const sent: string[] = [];
    const box = new SessionMailbox({ store, onQueueChange: notify, delivery: { prepare: defaultPrepare(store),
      async deliver(_, item) { sent.push(item.messageId); return { status: 'confirmed' }; } } });
    const msg = { sessionId: 's', text: '新', mode: 'later' as const };
    await box.hold('s', 'compact');
    await box.accept({ ...msg, messageId: 'a' });
    await box.hold('s', 'restart');
    await box.accept({ ...msg, messageId: 'b' });
    notify.mockClear();
    const update = store.updatePending.bind(store);
    const spy = vi.spyOn(store, 'updatePending').mockImplementationOnce(update).mockReturnValueOnce(false);
    await expect(box.release('s', 'compact')).rejects.toThrow('队列已变更');
    spy.mockRestore();
    expect(notify).not.toHaveBeenCalled();
    expect(store.pending('s').map(q => q.meta?.holdReasons)).toEqual([['compact', 'restart'], ['compact', 'restart']]);
    await box.release('s', 'compact');
    expect(notify).toHaveBeenCalledOnce();
    expect(sent).toEqual([]);
    expect(box.queue('s').map(q => q.held)).toEqual(['restart', 'restart']);
    await box.release('s', 'restart');
    await box.whenIdle('s');
    expect(sent).toEqual(['a', 'b']);
  });

  it('绑定暂扣只允许本人立即发送，忙与明确拒收后原件仍挡住后项', async () => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    saveSessionRecord(store, 's');
    store.enqueue('s', { messageId: 'old', content: [{ type: 'text', text: '旧' }], mode: 'queue', at: 1,
      state: 'held', heldReason: 'restart', meta: { holdReasons: ['binding'] } });
    let busy = true, refuse = true;
    const sent: string[] = [];
    const box = new SessionMailbox({ store, delivery: {
      async prepare() { return busy ? { status: 'busy' } : { status: 'ready', reservation: { kind: 'prompt' } }; },
      async deliver(_, item) {
        if (refuse) return { status: 'deferred', error: '明确未发送' };
        sent.push(item.messageId); return { status: 'confirmed' };
      },
    } });
    await box.accept({ sessionId: 's', messageId: 'new', mode: 'later', text: '新' });
    await box.release('s', 'binding');
    box.continueSession('s');
    expect((await box.sendNow('s', 'new')).ok).toBe(false);
    expect((await box.sendNow('s', 'old')).ok).toBe(false);
    busy = false;
    expect((await box.sendNow('s', 'old')).ok).toBe(false);
    expect(box.queue('s').map(q => q.held)).toEqual(['binding', undefined]);
    expect(sent).toEqual([]);
    refuse = false;
    expect(await box.sendNow('s', 'old')).toEqual({ ok: true });
    await box.whenIdle('s');
    expect(sent).toEqual(['old', 'new']);
  });
  it('按当前绑定或首信隔离动态机器，删除及退出解除监听，不唤醒其他机器', () => {
    function machine(state: VmStatus['state']) {
      const off = vi.fn();
      let emit!: (status: VmStatus) => void;
      return { off, status: vi.fn((): VmStatus => ({ kind: 'wsl2', state })),
        onStatus: vi.fn((cb: typeof emit) => { emit = cb; return off; }),
        push(next: VmStatus['state']) { state = next; emit({ kind: 'wsl2', state }); } };
    }
    const legacy = machine('starting'), second = machine('running');
    const machines = new Map([['legacy', legacy]]);
    const bindings = new Map([['a', 'legacy'], ['b', 'second']]);
    let changed!: () => void;
    const unsubscribe = vi.fn(), ready = vi.fn(), waiting = vi.fn();
    const env = mailboxVmEnv({ vmIdOf: (id, lookup) => bindings.get(id) ?? lookup(id)?.accountId,
      lifecycle: key => machines.get(key), onChange(cb) { changed = cb; return unsubscribe; } });
    const off = env.onReady!(ready, waiting);
    expect(env.needsWait('local', noOpening)).toBe(false);
    expect(legacy.onStatus).not.toHaveBeenCalled();
    expect(env.needsWait('a', noOpening)).toBe(true);
    expect(env.needsWait('b', noOpening)).toBe(false);
    machines.set('second', second);
    expect(env.needsWait('b', noOpening)).toBe(false);
    second.push('installing');
    second.push('starting');
    expect(waiting).toHaveBeenCalledTimes(1);
    expect(env.needsWait('b', noOpening)).toBe(true);
    expect(env.needsWait('first', () => ({ ...opening, accountId: 'second', at: 1 }))).toBe(true);
    expect(second.onStatus).toHaveBeenCalledTimes(1);
    legacy.push('running');
    expect(ready.mock.calls).toEqual([['a']]);
    bindings.set('b', 'legacy');
    expect(env.needsWait('b', noOpening)).toBe(false);
    machines.delete('second');
    changed();
    expect(second.off).toHaveBeenCalledTimes(1);
    expect(ready.mock.calls).toEqual([['a'], ['first']]);
    off();
    second.push('fault');
    legacy.push('starting');
    expect(waiting).toHaveBeenCalledTimes(1);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(legacy.off).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('首次遇到虚拟机会话才探测一次，迟到的结果不覆盖推送（有推送=%s）', async pushed => {
    const probe = deferred<VmStatus>();
    const status = vi.fn(() => probe.promise);
    let emit!: (status: VmStatus) => void;
    const env = mailboxVmEnv({ usesVm: id => id !== 'host', host: { status, onState(cb) { emit = cb; return vi.fn(); } } });
    const waiting = vi.fn();
    const off = env.onReady!(vi.fn(), waiting);
    expect(env.needsWait('host', noOpening)).toBe(false);
    expect(status).not.toHaveBeenCalled();
    expect(env.needsWait('vm-a', noOpening)).toBe(false);
    expect(env.needsWait('vm-b', noOpening)).toBe(false);
    expect(status).toHaveBeenCalledTimes(1);
    if (pushed) emit({ kind: 'wsl2', state: 'running' });
    probe.resolve({ kind: 'wsl2', state: 'starting' });
    await probe.promise;
    expect(env.needsWait('vm-a', noOpening)).toBe(!pushed);
    expect(env.needsWait('host', noOpening)).toBe(false);
    expect(waiting).toHaveBeenCalledTimes(pushed ? 0 : 1);
    expect(status).toHaveBeenCalledTimes(1);
    off();
  });

  it('停机时 prepare 触发按需启动，starting 推送等待且可撤回，running 只发剩余原件一次', async () => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    saveSessionRecord(store, 'vm');
    const started = deferred<void>();
    const running = deferred<void>();
    const sent: string[] = [];
    const pushed: string[][] = [];
    let emit!: (status: VmStatus) => void;
    const off = vi.fn();
    const status = vi.fn(async (): Promise<VmStatus> => ({ kind: 'wsl2', state: 'stopped' }));
    const env = mailboxVmEnv({ usesVm: id => id === 'vm', host: { status, onState(cb) { emit = cb; return off; } } });
    const box = new SessionMailbox({ store, env,
      onQueueChange(id) { pushed.push(box.queue(id).filter(q => q.held === 'env').map(q => q.id)); },
      delivery: {
        async prepare(_, item) {
          if (item.messageId === 'a') {
            emit({ kind: 'wsl2', state: 'starting' });
            started.resolve();
            await running.promise;
          }
          return { status: 'ready', reservation: { kind: 'prompt' } };
        },
        async deliver(_, item) { sent.push(item.messageId); return { status: 'confirmed' }; },
      },
    });
    await box.accept({ sessionId: 'vm', messageId: 'a', text: '撤回我', mode: 'later' });
    await started.promise;
    expect(pushed).toContainEqual(['a']);
    expect(env.needsWait('host', noOpening)).toBe(false);
    await box.accept({ sessionId: 'vm', messageId: 'b', text: '发我', mode: 'later' });
    expect(await box.cancel('vm', 'a')).toEqual({ ok: true, text: '撤回我' });
    expect(sent).toEqual([]);
    emit({ kind: 'wsl2', state: 'running' });
    running.resolve();
    await box.whenIdle('vm');
    expect(sent).toEqual(['b']);
    expect(status).toHaveBeenCalledTimes(1);
    box.dispose();
    expect(off).toHaveBeenCalledTimes(1);
  });

  it('驱动失联先于异步接收返回时，不把未决永久标为在途', async () => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    const box = new SessionMailbox({ store, delivery: {
      prepare: defaultPrepare(store),
      async deliver(id, _, claim) {
        box.beginAttempt(claim.attempt);
        box.finishAttempt(id, claim.attempt);
        return { status: 'awaiting' };
      },
    } });
    await box.accept({ sessionId: 's', messageId: 'm', text: '原文', mode: 'next' });
    await box.whenIdle('s');
    expect(box.entries('s')).toMatchObject([{ state: 'unknown', id: 'm' }]);
    expect(await box.resolve('s', 'm', 'discard')).toEqual({ ok: true });
  });

  it.each(['confirmed', 'lost'] as const)('驱动已接收、开轮回执迟到：其他连接也不能提前处置（%s）', async result => {
    const file = path.join(createTempDir(), 'engine.db');
    const store = openStore(file);
    const sent: string[] = [];
    let first!: Parameters<MailboxDeliveryPort['deliver']>[2];
    const delivery: MailboxDeliveryPort = {
      prepare: defaultPrepare(store),
      async deliver(_sid, item, claim) {
        sent.push(item.messageId);
        if (item.messageId !== 'a') return { status: 'confirmed' };
        first = claim;
        box.beginAttempt(claim.attempt);
        return { status: 'awaiting' };
      },
    };
    const box = new SessionMailbox({ store, delivery });
    const other = new SessionMailbox({ store: openStore(file), delivery });
    for (const messageId of ['a', 'b']) await box.accept({ sessionId: 's', messageId, text: messageId, mode: 'later' });
    await box.whenIdle('s');
    try {
      for (const reader of [box, other]) {
        expect(reader.entries('s')[0]?.state).toBe('delivering');
        expect(reader.queue('s').map(item => item.id)).toEqual(['b']);
        expect(await reader.resolve('s', 'a', 'resend')).toMatchObject({ ok: false, code: 409 });
      }
      if (result === 'confirmed') expect(store.receipts.confirm(first, id => store.acknowledge('s', id))).toBe(true);
    } finally {
      box.finishAttempt('s', first.attempt);
    }
    await box.whenIdle('s');
    expect(sent).toEqual(result === 'confirmed' ? ['a', 'b'] : ['a']);
    if (result === 'lost') expect(other.entries('s')[0]?.state).toBe('unknown');
  });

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
        prepare: defaultPrepare(store),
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
        prepare: defaultPrepare(store1),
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
        prepare: defaultPrepare(store2),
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

  it('换流程时每次发布的原件都有扣，先叠加交接再撤掉换号', async () => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    const snapshots: unknown[] = [];
    const box = new SessionMailbox({ store, onQueueChange: id => {
      snapshots.push(store.pending(id, true)[0]?.meta?.holdReasons);
    }, delivery: { prepare: defaultPrepare(store), async deliver() { throw Error('不应投递'); } } });
    box.setFlowHolds('s', new Set(['switch']));
    await box.accept({ sessionId: 's', messageId: 'm', text: '保留', mode: 'later' });
    snapshots.length = 0;
    box.setFlowHolds('s', new Set(['handoff']));
    expect(snapshots).toEqual([expect.arrayContaining(['switch', 'handoff']), ['handoff']]);
    expect(store.receipts.hasPending('s')).toBe(false);
    box.dispose();
  });

  it('五种暂扣单独和叠加生效，全部解除才按原顺序放行；落盘 heldReason 兼容退回旧版本', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));
    const delivered: string[] = [];

    const mb = new SessionMailbox({
      store,
      delivery: {
        prepare: defaultPrepare(store),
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
      expect(mb.queue(sid)[0]?.held).toBe(reason);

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
        prepare: defaultPrepare(store1),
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
        prepare: defaultPrepare(store2),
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
        prepare: defaultPrepare(store),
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
        prepare: defaultPrepare(store),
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
          prepare: defaultPrepare(store),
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

  it('sendNow：后面的单项暂扣不拦前面的消息，自己或前面暂扣时连中断准备也不做', async () => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    const prepared: string[] = [], delivered: string[] = [];
    const mb = new SessionMailbox({ store, delivery: {
      prepare: async (sid, item) => {
        prepared.push(item.messageId);
        return defaultPrepare(store)(sid, item);
      },
      deliver: async (_, item) => {
        delivered.push(item.messageId);
        return { status: 'confirmed' };
      },
    } });
    for (const messageId of ['before', 'held', 'after']) {
      store.enqueue('s', { messageId, content: [{ type: 'text', text: messageId }], at: 1, mode: 'queue',
        ...(messageId === 'held' && { state: 'held' as const, heldReason: 'restart' as const }) });
    }
    for (const id of ['held', 'after']) expect(await mb.sendNow('s', id)).toMatchObject({ ok: false, code: 409 });
    expect(prepared).toEqual([]);
    expect(await mb.sendNow('s', 'before')).toEqual({ ok: true });
    await mb.whenIdle('s');
    expect(prepared).toEqual(['before']);
    expect(delivered).toEqual(['before']);
    expect(mb.queue('s').map(q => q.id)).toEqual(['held', 'after']);
  });

  it('sendNow：中断准备期间只有前项变成暂扣，目标未变也不能越过', async () => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    saveSessionRecord(store, 's');
    const sent: string[] = [];
    const mb = new SessionMailbox({ store, delivery: {
      prepare: async () => {
        const head = store.pending('s', true)[0]!;
        expect(store.updatePending('s', head, { ...head, state: 'held', heldReason: 'restart' })).toBe(true);
        return { status: 'ready', reservation: { kind: 'prompt' } };
      },
      deliver: async (_, item) => { sent.push(item.messageId); return { status: 'confirmed' }; },
    } });
    for (const messageId of ['head', 'target']) {
      store.enqueue('s', { messageId, content: [{ type: 'text', text: messageId }], at: 1, mode: 'queue' });
    }
    expect(await mb.sendNow('s', 'target')).toMatchObject({ ok: false, code: 409 });
    expect(sent).toEqual([]);
    expect(store.receipts.stateOf('s', 'target')).toBeUndefined();
  });

  it('本机系统头：来源不能代替授权，准备后授权失效不占号，授权有效才越过交接暂扣', async () => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    saveSessionRecord(store, 's');
    const sent: string[] = [];
    const mb = new SessionMailbox({ store, delivery: {
      prepare: defaultPrepare(store),
      deliver: async (_, item) => { sent.push(item.messageId); return { status: 'confirmed' }; },
    } });
    mb.hold('s', 'handoff');
    await mb.accept({ sessionId: 's', messageId: 'ordinary', text: '普通', source: 'system', mode: 'later' });
    const cold = new SessionMailbox({ store, delivery: {
      prepare: defaultPrepare(store), deliver: async () => { throw new Error('冷读不得投递'); },
    } });
    expect(cold.queue('s')).toMatchObject([{ id: 'ordinary', held: 'handoff' }]);
    cold.dispose();
    await mb.pump('s');
    await mb.whenIdle('s');
    expect(sent).toEqual([]);
    const item = { messageId: 'head', content: [{ type: 'text' as const, text: '整理' }], at: 1,
      source: 'system' as const, mode: 'queue' as const };
    const attempt = (valid: boolean) => mb.deliverSystemHead('s', item, {
      binding: JSON.stringify([JSON.stringify(['local', 'claude', 'acc-1']), '/work/demo']),
      origin: { kind: 'system' }, ready: prepared => !prepared || valid,
      prepare: async () => true,
      deliverReserved: async (_, claim) => {
        sent.push(claim.ids[0]!);
        expect(store.seen('s', 'head')).toBe(false);
        expect(store.receipts.release(claim)).toBe(true);
        return true;
      },
    });
    expect(await attempt(false)).toBeUndefined();
    expect(sent).toEqual([]);
    expect(await attempt(true)).toBe(true);
    expect(sent).toEqual(['head']);
    expect(mb.queue('s').map(q => q.id)).toEqual(['ordinary']);
  });

  it('sendNow：不能越过暂扣项和未决投递，正常排队时可立即发送', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));
    const delivered: Array<{ id: string; urgent?: boolean }> = [];
    let deferNormal = false;

    const mb = new SessionMailbox({
      store,
      delivery: {
        prepare: defaultPrepare(store),
        deliver: async (_sid, item, _claim, opts) => {
          if (deferNormal && !opts?.urgent) {
            return { status: 'deferred', error: '会话忙' };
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
      prepare: defaultPrepare(store),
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
        prepare: defaultPrepare(store),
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
        prepare: defaultPrepare(store),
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
        prepare: defaultPrepare(store2),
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
        prepare: defaultPrepare(store),
        deliver: async (_sid, item) => {
          if (deferOnce) {
            deferOnce = false;
            return { status: 'deferred', error: '首次暂缓' };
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
          prepare: defaultPrepare(store),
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
      await mb.whenIdle('s-rerr');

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
        prepare: defaultPrepare(store),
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
        prepare: defaultPrepare(store),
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
          prepare: defaultPrepare(store),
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
        prepare: defaultPrepare(store),
        deliver: async (_sid, item, _claim, opts) => {
          if (opts?.urgent) {
            const out = await sendNowGate.promise;
            if (out.status === 'confirmed') deliveredA.push(`urgent:${item.messageId}`);
            return out;
          }
          if (deferNormal) return { status: 'deferred', error: '会话忙' };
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

    // B. 最后一个 sendNow 返回 deferred 时按当前状态最多补试一次，不自动循环
    let deliverBCount = 0;
    const mbB = new SessionMailbox({
      store,
      delivery: {
        prepare: defaultPrepare(store),
        deliver: async () => {
          deliverBCount++;
          return { status: 'deferred', error: '持续延迟' };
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
    expect(deliverBCount).toBe(before + 2);

    // C. 撤回因绑定不一致卡住的队首后，后续消息被唤醒投递
    const recC = saveSessionRecord(store, 's-wake-c', '/work/c');
    const oldBindC = JSON.stringify([JSON.stringify(['local', 'claude', 'acc-1']), '/work/c']);
    let deferFirstC = true;
    const deliveredC: string[] = [];
    const mbC = new SessionMailbox({
      store,
      delivery: {
        prepare: defaultPrepare(store),
        deliver: async (_sid, item) => {
          if (deferFirstC) {
            deferFirstC = false;
            return { status: 'deferred', error: '首次暂缓' };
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
        prepare: defaultPrepare(store),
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
      delivery: { prepare: defaultPrepare(store1), deliver: async () => ({ status: 'confirmed' }) },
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
      delivery: { prepare: defaultPrepare(store2), deliver: async () => ({ status: 'confirmed' }) },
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
      delivery: { prepare: defaultPrepare(store), deliver: async () => ({ status: 'confirmed' }) },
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

  it('非法文件名不越界，旧消息的来源和无人值守标记在解除暂扣后仍正确', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));
    saveSessionRecord(store, 's');
    const rows = JSON.stringify([
      { id: 'timer', text: '内部通知', source: 'system', auto: true, state: 'held', heldReason: 'restart' },
      { id: 'peer', text: '跨机任务', source: 'peer', auto: 'yes', state: 'held', heldReason: 'restart' },
    ]);
    for (const name of ['s.json', '..bad.json']) fs.writeFileSync(path.join(dir, name), rows);
    const delivered: unknown[] = [];
    const box = new SessionMailbox({ store, delivery: { prepare: defaultPrepare(store),
      async deliver(_, item) { delivered.push([item.messageId, item.source, item.meta?.auto]); return { status: 'confirmed' }; } } });
    expect(box.importLegacyQueues(dir)).toMatchObject({ importedMessages: 2, corruptFiles: ['..bad.json'] });
    expect(fs.readFileSync(path.join(dir, '..bad.json'), 'utf8')).toBe(rows);
    expect(store.pending('s')).toMatchObject([{ source: 'system', meta: { auto: true } }, { source: 'peer' }]);
    expect(store.pending('s')[1]?.meta).not.toHaveProperty('auto');
    box.continueSession('s');
    await box.whenIdle('s');
    expect(delivered).toEqual([['timer', 'system', true], ['peer', 'peer', undefined]]);
    expect(store.pending('s')).toEqual([]);
    box.dispose();
  });

  it('[返工1-8] 旧文件导入默认值与旧格式一致：不合法或缺失 mode 按 next，缺失 createdAt 用当前时间', () => {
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
      delivery: { prepare: defaultPrepare(store), deliver: async () => ({ status: 'confirmed' }) },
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
        prepare: defaultPrepare(store),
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

  // --- 返工2 新增用例（覆盖第 1~6 项与随机交错）---

  it('[返工2-1] 受理时环境就绪、投递开始前变未就绪、之后再就绪时必须唤醒不漏投', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));
    let wait = false;
    let onReadyCb: ((sid?: string) => void) | undefined;
    const delivered: string[] = [];

    const mb = new SessionMailbox({
      store,
      env: {
        needsWait: () => wait,
        onReady: (cb) => {
          onReadyCb = cb;
          return () => {
            onReadyCb = undefined;
          };
        },
      },
      delivery: {
        prepare: defaultPrepare(store),
        deliver: async (_sid, item) => {
          delivered.push(item.messageId);
          return { status: 'confirmed' };
        },
      },
    });

    // 1. 受理时 wait=false，但紧接着在 schedulePump 微任务执行前翻转 wait=true
    const acc = await mb.accept({ sessionId: 's-flip', messageId: 'f1', text: '环境翻转', mode: 'later' });
    expect(acc).toEqual({ messageId: 'f1', duplicate: false });
    wait = true;
    await mb.whenIdle('s-flip');
    expect(delivered).toEqual([]);
    // 投递循环停下时必须已同步记下 env 暂扣，后续 onReady 才能找到它
    expect(store.pending('s-flip', true)[0]?.meta?.holdReasons).toEqual(['env']);

    // 2. 环境重新就绪，触发 onReady -> 必然唤醒并投递
    wait = false;
    onReadyCb?.('s-flip');
    await vi.waitFor(() => {
      expect(delivered).toEqual(['f1']);
    });

    // 3. 同样验证 syncEnv 路径：受理时 wait=false，翻转 wait=true 后先调 syncEnv 登记，再翻回 wait=false 调 syncEnv 唤醒
    await mb.accept({ sessionId: 's-flip2', messageId: 'f2', text: 'syncEnv 路径', mode: 'later' });
    wait = true;
    await mb.syncEnv('s-flip2');
    await mb.whenIdle('s-flip2');
    expect(delivered).toEqual(['f1']);

    wait = false;
    await mb.syncEnv('s-flip2');
    await vi.waitFor(() => {
      expect(delivered).toEqual(['f1', 'f2']);
    });
    mb.dispose();
  });

  it('[返工2-2] schedulePump 提前返回或泵送抛错后 pumping 必然清理，whenIdle 不会死循环', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));
    const warnings: string[] = [];

    const mb = new SessionMailbox({
      store,
      logger: { warn: (msg) => warnings.push(msg) },
      delivery: {
        prepare: defaultPrepare(store),
        deliver: async () => ({ status: 'confirmed' }),
      },
    });

    // accept 同步安排 schedulePump 后、在微任务启动前立刻 dispose，使 schedulePump 在 deferStart 后提前返回
    const pendingAcc = mb.accept({ sessionId: 's-idle', messageId: 'i1', text: '立即关闭', mode: 'later' });
    mb.dispose();
    await pendingAcc;

    // whenIdle 必须在短时间内结束，不得卡死
    await Promise.race([
      mb.whenIdle('s-idle'),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('whenIdle 死循环未结束')), 500)),
    ]);

    // 泵送循环内部抛错时（例如库被意外关闭），whenIdle 也能正常结束不卡死
    const store2 = openStore(path.join(dir, 'engine2.db'));
    const mb2 = new SessionMailbox({
      store: store2,
      logger: { warn: (msg) => warnings.push(msg) },
      delivery: {
        prepare: defaultPrepare(store2),
        deliver: async () => ({ status: 'confirmed' }),
      },
    });
    await mb2.accept({ sessionId: 's-err-idle', messageId: 'i2', text: '关库抛错', mode: 'later' });
    store2.close();
    await Promise.race([
      mb2.whenIdle('s-err-idle'),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('抛错后 whenIdle 未结束')), 500)),
    ]);
    expect(warnings.length).toBeGreaterThanOrEqual(1);
  });

  it('[返工2-3] 正在投递时 entries 为 delivering、queue 不含该条、resolve 返回 409；投递返回 unknown 或重开库后才允许处置', async () => {
    const dir = createTempDir();
    const dbFile = path.join(dir, 'engine.db');
    const store1 = openStore(dbFile);
    const deliverGate = deferred<DeliveryOutcome>();
    let deliverCount = 0;

    const pushes: string[][] = [];
    const mb1 = new SessionMailbox({
      store: store1,
      onQueueChange: id => { pushes.push(mb1.queue(id).map(q => q.id)); },
      delivery: {
        prepare: defaultPrepare(store1),
        deliver: async () => {
          deliverCount++;
          return deliverGate.promise;
        },
      },
    });

    await mb1.accept({ sessionId: 's-deliv', messageId: 'd1', text: '正在发送', mode: 'later' });
    await vi.waitFor(() => expect(deliverCount).toBe(1));

    // 投递在途期间：entries 为 delivering，queue 快照不含该条
    expect(mb1.entries('s-deliv')).toEqual([
      expect.objectContaining({ id: 'd1', state: 'delivering', heldReasons: [] }),
    ]);
    expect(mb1.queue('s-deliv')).toEqual([]);

    expect(pushes).toEqual([['d1'], []]);
    // 投递在途期间：resolve 返回 409 提示稍后，cancel 同样返回 409，不会重发同一正文
    const resDuring = await mb1.resolve('s-deliv', 'd1', 'resend');
    expect(resDuring).toEqual({ ok: false, code: 409, error: '正在投递，请稍后' });
    const cancelDuring = await mb1.cancel('s-deliv', 'd1');
    expect(cancelDuring.ok).toBe(false);
    if (!cancelDuring.ok) expect(cancelDuring.code).toBe(409);

    // 投递端返回 unknown 后才变为 unknown，此时 queue 展示该条且允许 resolve
    deliverGate.resolve({ status: 'unknown', error: '断线' });
    await mb1.whenIdle('s-deliv');
    expect(mb1.entries('s-deliv')).toEqual([
      expect.objectContaining({ id: 'd1', state: 'unknown' }),
    ]);
    expect(mb1.queue('s-deliv').map((q) => q.id)).toEqual(['d1']);

    // 重开库的新实例看到的 reserved 回执直接为 unknown（原投递已无人管），可正常 resolve
    mb1.dispose();
    store1.close();
    const store2 = openStore(dbFile);
    const mb2 = new SessionMailbox({
      store: store2,
      delivery: {
        prepare: defaultPrepare(store2),
        deliver: async () => {
          deliverCount++;
          return { status: 'confirmed' };
        },
      },
    });
    expect(mb2.entries('s-deliv')).toEqual([
      expect.objectContaining({ id: 'd1', state: 'unknown' }),
    ]);
    expect(await mb2.resolve('s-deliv', 'd1', 'resend')).toEqual({ ok: true });
    await mb2.whenIdle('s-deliv');
    expect(deliverCount).toBe(2);
    expect(mb2.entries('s-deliv')).toEqual([]);
  });

  it('[返工2-4a] 新会话首条消息在 prepare 保存会话行后结果不明，resolve(resend) 重发成功且只多投一次', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));
    let calls = 0;
    const deliveredTexts: string[] = [];

    const mb = new SessionMailbox({
      store,
      delivery: {
        prepare: async (sid) => {
          // 模拟全新会话：accept 时库里尚无会话行，在 prepare 阶段才建行并落盘绑定
          if (!store.get(sid)) saveSessionRecord(store, sid, '/work/brand-new');
          return { status: 'ready', reservation: { kind: 'prompt' } };
        },
        deliver: async (_sid, item) => {
          calls++;
          deliveredTexts.push(item.content[0]?.type === 'text' ? item.content[0].text : '');
          if (calls === 1) return { status: 'unknown', error: '首条结果不明' };
          return { status: 'confirmed' };
        },
      },
    });

    expect(store.get('brand-new')).toBeUndefined();
    await mb.accept({ sessionId: 'brand-new', messageId: 'first-1', text: '首条消息', mode: 'later' });
    await mb.whenIdle('brand-new');

    expect(calls).toBe(1);
    expect(mb.entries('brand-new')).toEqual([expect.objectContaining({ id: 'first-1', state: 'unknown' })]);

    // 因 prepare 已在预留前保存绑定，resend 必然成功且只多投一次
    expect(await mb.resolve('brand-new', 'first-1', 'resend')).toEqual({ ok: true });
    await mb.whenIdle('brand-new');
    expect(calls).toBe(2);
    expect(deliveredTexts).toEqual(['首条消息', '首条消息']);
    expect(mb.entries('brand-new')).toEqual([]);
  });

  it('[返工2-4b] prepare 期间撤回消息不预留且继续处理后续队首；prepare 期间进程退出重开后仍为普通 pending 可正常投递', async () => {
    const dir = createTempDir();
    const dbFile = path.join(dir, 'engine.db');
    const store1 = openStore(dbFile);

    // A. prepare 期间撤回 m1，pumpLoop 同步重查发现 m1 不在后继续投递 m2（不停死）
    const prepGate1 = deferred<DeliveryPrepared>();
    const deliveredA: string[] = [];
    let prep1Started = false;
    const mbA = new SessionMailbox({
      store: store1,
      delivery: {
        prepare: async (sid, item) => {
          if (!store1.get(sid)) saveSessionRecord(store1, sid);
          if (item.messageId === 'm1') {
            prep1Started = true;
            return prepGate1.promise;
          }
          return { status: 'ready', reservation: { kind: 'prompt' } };
        },
        deliver: async (_sid, item) => {
          deliveredA.push(item.messageId);
          return { status: 'confirmed' };
        },
      },
    });

    await mbA.accept({ sessionId: 's-prep-cancel', messageId: 'm1', text: '待撤回', mode: 'later' });
    await mbA.accept({ sessionId: 's-prep-cancel', messageId: 'm2', text: '后续消息', mode: 'later' });
    await vi.waitFor(() => expect(prep1Started).toBe(true));

    // prepare 期间 m1 仍是 pending，撤回必须成功且带回原文
    expect(await mbA.cancel('s-prep-cancel', 'm1')).toEqual({ ok: true, text: '待撤回' });
    prepGate1.resolve({ status: 'ready', reservation: { kind: 'prompt' } });
    await mbA.whenIdle('s-prep-cancel');

    expect(deliveredA).toEqual(['m2']);
    expect(store1.receipts.stateOf('s-prep-cancel', 'm1')?.state).toBe('withdrawn');

    // B. prepare 期间进程退出（不调用 deliver、直接关闭库），重开库后仍是普通 pending 且无未决回执
    const prepGateB = deferred<DeliveryPrepared>();
    let prepBStarted = false;
    const mbB = new SessionMailbox({
      store: store1,
      delivery: {
        prepare: async () => {
          prepBStarted = true;
          return prepGateB.promise;
        },
        deliver: async () => ({ status: 'confirmed' }),
      },
    });
    await mbB.accept({ sessionId: 's-prep-crash', messageId: 'c1', text: '准备时崩溃', mode: 'later' });
    await vi.waitFor(() => expect(prepBStarted).toBe(true));

    mbB.dispose();
    store1.close();

    const store2 = openStore(dbFile);
    const deliveredB: string[] = [];
    const mbB2 = new SessionMailbox({
      store: store2,
      delivery: {
        prepare: defaultPrepare(store2),
        deliver: async (_sid, item) => {
          deliveredB.push(item.messageId);
          return { status: 'confirmed' };
        },
      },
    });
    expect(mbB2.hasBlockedDelivery('s-prep-crash')).toBe(false);
    expect(mbB2.entries('s-prep-crash')).toEqual([expect.objectContaining({ id: 'c1', state: 'pending' })]);
    await mbB2.pump('s-prep-crash');
    expect(deliveredB).toEqual(['c1']);
    prepGateB.resolve({ status: 'deferred', error: '准备中止' });
  });

  it('[返工2-4c] prepare 期间变暂扣或环境未就绪时同步重查拦住不预留；prepare 缺绑定或抛错按 deferred 处理', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));

    // A. prepare 期间变成暂扣（hold）-> 同步重查拦住不预留不投递
    const prepGateHold = deferred<DeliveryPrepared>();
    let holdPrepStarted = false;
    let holdDeliverCount = 0;
    const mbHold = new SessionMailbox({
      store,
      delivery: {
        prepare: async (sid) => {
          if (!store.get(sid)) saveSessionRecord(store, sid);
          holdPrepStarted = true;
          return prepGateHold.promise;
        },
        deliver: async () => {
          holdDeliverCount++;
          return { status: 'confirmed' };
        },
      },
    });
    await mbHold.accept({ sessionId: 's-phold', messageId: 'h1', text: '准备时暂扣', mode: 'later' });
    await vi.waitFor(() => expect(holdPrepStarted).toBe(true));
    await mbHold.hold('s-phold', 'compact');
    prepGateHold.resolve({ status: 'ready', reservation: { kind: 'prompt' } });
    await mbHold.whenIdle('s-phold');
    expect(holdDeliverCount).toBe(0);
    expect(store.receipts.stateOf('s-phold', 'h1')).toBeUndefined();

    // B. prepare 期间环境变未就绪 -> 同步重查拦住并同步登记 env 暂扣，后续 onReady 自动唤醒
    let wait = false;
    let readyCb: ((sid?: string) => void) | undefined;
    const prepGateEnv = deferred<DeliveryPrepared>();
    let envPrepCalls = 0;
    const envDelivered: string[] = [];
    const mbEnv = new SessionMailbox({
      store,
      env: {
        needsWait: () => wait,
        onReady: (cb) => {
          readyCb = cb;
          return () => {
            readyCb = undefined;
          };
        },
      },
      delivery: {
        prepare: async (sid) => {
          if (!store.get(sid)) saveSessionRecord(store, sid);
          envPrepCalls++;
          if (envPrepCalls === 1) return prepGateEnv.promise;
          return { status: 'ready', reservation: { kind: 'prompt' } };
        },
        deliver: async (_sid, item) => {
          envDelivered.push(item.messageId);
          return { status: 'confirmed' };
        },
      },
    });
    await mbEnv.accept({ sessionId: 's-penv', messageId: 'e1', text: '准备时断环境', mode: 'later' });
    await vi.waitFor(() => expect(envPrepCalls).toBe(1));
    wait = true;
    prepGateEnv.resolve({ status: 'ready', reservation: { kind: 'prompt' } });
    await mbEnv.whenIdle('s-penv');
    expect(envDelivered).toEqual([]);
    expect(store.pending('s-penv', true)[0]?.meta?.holdReasons).toEqual(['env']);

    wait = false;
    readyCb?.('s-penv');
    await vi.waitFor(() => expect(envDelivered).toEqual(['e1']));

    // C. prepare 完成仍缺会话绑定 -> 按 deferred 处理带原因，不做无绑定预留
    let noBindDeliver = 0;
    const mbNoBind = new SessionMailbox({
      store,
      delivery: {
        prepare: async () => ({ status: 'ready', reservation: { kind: 'prompt' } }),
        deliver: async () => {
          noBindDeliver++;
          return { status: 'confirmed' };
        },
      },
    });
    await mbNoBind.accept({ sessionId: 's-nobind', messageId: 'nb1', text: '缺绑定', mode: 'later' });
    await mbNoBind.whenIdle('s-nobind');
    expect(noBindDeliver).toBe(0);
    expect(store.receipts.stateOf('s-nobind', 'nb1')).toBeUndefined();
    expect(mbNoBind.entries('s-nobind')[0]?.error).toContain('绑定');

    // D. prepare 抛错 -> 按 deferred 处理带原因，不留未决回执
    const mbThrow = new SessionMailbox({
      store,
      delivery: {
        prepare: async () => {
          throw new Error('引擎启动超时');
        },
        deliver: async () => ({ status: 'confirmed' }),
      },
    });
    await mbThrow.accept({ sessionId: 's-pth', messageId: 'th1', text: '准备抛错', mode: 'later' });
    await mbThrow.whenIdle('s-pth');
    expect(mbThrow.hasBlockedDelivery('s-pth')).toBe(false);
    expect(mbThrow.entries('s-pth')[0]?.error).toContain('引擎启动超时');
    mbEnv.dispose();
  });

  it('[返工2-4d] busy 不记错、later 队首 busy 时按顺序找后续未暂扣 next 走 steer 预留，回合结束后 pump 发出 later', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));
    saveSessionRecord(store, 's-steer', '/work/steer');
    // 在真实引擎库中登记进行中回合，让 DeliveryReceipts.reserve(..., 'steer', ...) 通过真实 SQLite 校验
    store.start('s-steer', { turnId: 'turn-active-1', messageIds: [], startedBy: 'message', startedAt: 1000 });

    let sessionBusy = true;
    const deferredCallbacks: string[] = [];
    const delivered: Array<{ id: string; kind: string }> = [];

    const mb = new SessionMailbox({
      store,
      onDeliveryDeferred: (_sid, id) => deferredCallbacks.push(id),
      delivery: {
        prepare: async (_sid, item) => {
          if (sessionBusy) {
            if (item.mode === 'steer') {
              return {
                status: 'ready',
                reservation: { kind: 'steer', steerOwner: 'owner-1', steerTurnId: 'turn-active-1' },
              };
            }
            return { status: 'busy' };
          }
          return { status: 'ready', reservation: { kind: 'prompt' } };
        },
        deliver: async (_sid, item, claim) => {
          delivered.push({ id: item.messageId, kind: claim.kind });
          return { status: 'confirmed' };
        },
      },
    });

    // 先暂扣把 later 与 next 按顺序排进队列，再释放
    await mb.hold('s-steer', 'compact');
    await mb.accept({ sessionId: 's-steer', messageId: 'l1', text: '排队等回合结束', mode: 'later' });
    await mb.accept({ sessionId: 's-steer', messageId: 'n1', text: '插话消息', mode: 'next' });
    await mb.release('s-steer', 'compact');
    await mb.whenIdle('s-steer');

    // l1 返回 busy（不记错、不调 onDeliveryDeferred），n1 以 kind='steer' 成功预留并投递
    expect(delivered).toEqual([{ id: 'n1', kind: 'steer' }]);
    expect(deferredCallbacks).toEqual([]);
    expect(mb.sessionError('s-steer')).toBeUndefined();
    expect(mb.entries('s-steer')).toEqual([
      expect.objectContaining({ id: 'l1', state: 'pending' }),
    ]);
    expect(mb.entries('s-steer')[0]?.error).toBeUndefined();

    // 回合结束，上层调用 pump -> l1 以 kind='prompt' 正常发出
    sessionBusy = false;
    store.finishInflight('s-steer', 'turn-active-1');
    await mb.pump('s-steer');
    expect(delivered).toEqual([
      { id: 'n1', kind: 'steer' },
      { id: 'l1', kind: 'prompt' },
    ]);
  });

  it('[返工2-4e] sendNow 与自动投递共用路径：并发准备同一条只投一次，sendNow 准备期间自动投递不得越过，结束后补唤醒', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));

    // A. sendNow 准备期间，新受理消息或 pump 不得越过它去发别的消息，sendNow 确认后补唤醒
    const urgentPrepGate = deferred<DeliveryPrepared>();
    let urgentPrepStarted = false;
    const delivered: Array<{ id: string; urgent?: boolean }> = [];
    let busyNormal = true;

    const mb = new SessionMailbox({
      store,
      delivery: {
        prepare: async (sid, _item, opts) => {
          if (!store.get(sid)) saveSessionRecord(store, sid);
          if (opts?.urgent) {
            urgentPrepStarted = true;
            return urgentPrepGate.promise;
          }
          if (busyNormal) return { status: 'busy' };
          return { status: 'ready', reservation: { kind: 'prompt' } };
        },
        deliver: async (_sid, item, _claim, opts) => {
          delivered.push({ id: item.messageId, urgent: opts?.urgent });
          return { status: 'confirmed' };
        },
      },
    });

    await mb.accept({ sessionId: 's-now-share', messageId: 'm1', text: '队首', mode: 'later' });
    await mb.accept({ sessionId: 's-now-share', messageId: 'm2', text: '立即发送目标', mode: 'later' });
    await mb.whenIdle('s-now-share');

    // 启动 sendNow(m2)，在它停在 prepare 时解除 busy 并受理 m3 + 显式 pump
    const nowPromise = mb.sendNow('s-now-share', 'm2');
    await vi.waitFor(() => expect(urgentPrepStarted).toBe(true));
    busyNormal = false;
    await mb.accept({ sessionId: 's-now-share', messageId: 'm3', text: '期间新消息', mode: 'later' });
    await mb.pump('s-now-share');
    // sendNow 准备期间自动投递不得越过它发 m1 或 m3
    expect(delivered).toEqual([]);

    // 放行 sendNow -> m2 先投出，确认后自动唤醒依次投出 m1、m3
    urgentPrepGate.resolve({ status: 'ready', reservation: { kind: 'prompt' } });
    expect(await nowPromise).toEqual({ ok: true });
    await vi.waitFor(() => {
      expect(delivered).toEqual([
        { id: 'm2', urgent: true },
        { id: 'm1', urgent: undefined },
        { id: 'm3', urgent: undefined },
      ]);
    });

    // B. 自动投递与 sendNow 同时准备同一条消息，只能投一次
    const autoPrepGate = deferred<DeliveryPrepared>();
    let autoPrepStarted = false;
    const deliveredRace: string[] = [];
    const mbRace = new SessionMailbox({
      store,
      delivery: {
        prepare: async (sid, _item, opts) => {
          if (!store.get(sid)) saveSessionRecord(store, sid);
          if (!opts?.urgent) {
            autoPrepStarted = true;
            return autoPrepGate.promise;
          }
          return { status: 'ready', reservation: { kind: 'prompt' } };
        },
        deliver: async (_sid, item) => {
          deliveredRace.push(item.messageId);
          return { status: 'confirmed' };
        },
      },
    });
    await mbRace.accept({ sessionId: 's-same-prep', messageId: 'x1', text: '同条并发', mode: 'later' });
    await vi.waitFor(() => expect(autoPrepStarted).toBe(true));

    const resNow = await mbRace.sendNow('s-same-prep', 'x1');
    autoPrepGate.resolve({ status: 'ready', reservation: { kind: 'prompt' } });
    await mbRace.whenIdle('s-same-prep');
    expect(resNow).toEqual({ ok: true });
    expect(deliveredRace).toEqual(['x1']);
  });

  it('[返工2-4f] 自动投递为 sendNow 让路后，sendNow 被延迟或多个 sendNow 先后结束，队首仍会被补唤醒', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));

    // A. 队首准备期间立即发送后一条，后者被延迟
    const autoGate = deferred<void>();
    const urgentGate = deferred<void>();
    let autoStarted = 0;
    const deliveredA: string[] = [];
    const mbA = new SessionMailbox({
      store,
      delivery: {
        prepare: async (sid, _item, opts) => {
          if (!store.get(sid)) saveSessionRecord(store, sid);
          if (opts?.urgent) {
            await urgentGate.promise;
            return { status: 'deferred', error: '暂时不能立即发送' };
          }
          if (++autoStarted === 1) await autoGate.promise;
          return { status: 'ready', reservation: { kind: 'prompt' } };
        },
        deliver: async (_sid, item) => {
          deliveredA.push(item.messageId);
          return { status: 'confirmed' };
        },
      },
    });
    await mbA.accept({ sessionId: 's-yield', messageId: 'a1', text: '队首', mode: 'later' });
    await mbA.accept({ sessionId: 's-yield', messageId: 'a2', text: '目标', mode: 'later' });
    await vi.waitFor(() => expect(autoStarted).toBe(1));
    const nowA = mbA.sendNow('s-yield', 'a2');
    autoGate.resolve();
    await mbA.whenIdle('s-yield');
    expect(deliveredA).toEqual([]);
    urgentGate.resolve();
    expect(await nowA).toMatchObject({ ok: false, error: '暂时不能立即发送' });
    await vi.waitFor(() => expect(deliveredA).toEqual(['a1', 'a2']));

    // B. 两个 sendNow 重叠：先结束的已送达，后结束的被延迟
    const gates: Record<string, ReturnType<typeof deferred<DeliveryPrepared>>> = { b2: deferred(), b3: deferred() };
    let busy = true;
    const deliveredB: string[] = [];
    const mbB = new SessionMailbox({
      store,
      delivery: {
        prepare: async (sid, item, opts) => {
          if (!store.get(sid)) saveSessionRecord(store, sid);
          if (opts?.urgent) return gates[item.messageId]!.promise;
          return busy ? { status: 'busy' } : { status: 'ready', reservation: { kind: 'prompt' } };
        },
        deliver: async (_sid, item) => {
          deliveredB.push(item.messageId);
          return { status: 'confirmed' };
        },
      },
    });
    for (const id of ['b1', 'b2', 'b3']) {
      await mbB.accept({ sessionId: 's-two-now', messageId: id, text: id, mode: 'later' });
    }
    await mbB.whenIdle('s-two-now');
    const nowB2 = mbB.sendNow('s-two-now', 'b2');
    const nowB3 = mbB.sendNow('s-two-now', 'b3');
    busy = false;
    gates.b2!.resolve({ status: 'ready', reservation: { kind: 'prompt' } });
    expect(await nowB2).toEqual({ ok: true });
    expect(deliveredB).toEqual(['b2']);
    gates.b3!.resolve({ status: 'deferred', error: '稍后' });
    expect(await nowB3).toMatchObject({ ok: false });
    await vi.waitFor(() => expect(deliveredB).toEqual(['b2', 'b1', 'b3']));
  });

  it('[返工2-5] dispose 后禁止写库操作并返回正在关闭；已在途投递遇关库与显式 pump/sendNow 遇关库均不产生未处理拒绝', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      const warnings: string[] = [];
      const inFlight = deferred<DeliveryOutcome>();
      let deliverStarted = false;

      const mb = new SessionMailbox({
        store,
        logger: { warn: (msg) => warnings.push(msg) },
        env: { needsWait: () => false },
        delivery: {
          prepare: defaultPrepare(store),
          deliver: async () => {
            deliverStarted = true;
            return inFlight.promise;
          },
        },
      });

      await mb.hold('s-closed', 'compact');
      await mb.accept({ sessionId: 's-closed', messageId: 'q1', text: '待投', mode: 'later' });
      await mb.accept({ sessionId: 's-inflight', messageId: 'f1', text: '在途', mode: 'later' });
      await vi.waitFor(() => expect(deliverStarted).toBe(true));

      mb.dispose();

      // dispose 后 hold / release / syncEnv 不做事（不改库）
      await mb.hold('s-closed', 'restart');
      expect(store.pending('s-closed', true)[0]?.meta?.holdReasons).toEqual(['compact']);
      await mb.release('s-closed', 'compact');
      expect(store.pending('s-closed', true)[0]?.meta?.holdReasons).toEqual(['compact']);
      await mb.syncEnv();

      // dispose 后 cancel / sendNow / resolve 返回 409 "正在关闭"
      expect(await mb.cancel('s-closed', 'q1')).toEqual({ ok: false, code: 409, error: '正在关闭' });
      expect(await mb.sendNow('s-closed', 'q1')).toEqual({ ok: false, code: 409, error: '正在关闭' });
      expect(await mb.resolve('s-inflight', 'f1', 'confirm')).toEqual({ ok: false, code: 409, error: '正在关闭' });

      // 多会话 syncEnv 循环中途 dispose 立即停止，不处理后续会话
      const storeMulti = openStore(path.join(dir, 'multi.db'));
      let checkedSessions: string[] = [];
      let mbMulti!: SessionMailbox;
      mbMulti = new SessionMailbox({
        store: storeMulti,
        env: {
          needsWait: (sid) => {
            checkedSessions.push(sid);
            if (checkedSessions.length === 1) mbMulti.dispose();
            return true;
          },
        },
        delivery: { prepare: defaultPrepare(storeMulti), deliver: async () => ({ status: 'confirmed' }) },
      });
      await mbMulti.hold('m-a', 'restart');
      await mbMulti.hold('m-b', 'restart');
      checkedSessions = [];
      await mbMulti.syncEnv();
      expect(checkedSessions).toHaveLength(1);

      // 库已关闭时，已在途投递返回结清只记日志不产生未处理拒绝；未 dispose 的显式 pump / sendNow 遇关库同样容错
      const storeClosed = openStore(path.join(dir, 'closed.db'));
      const mbOpen = new SessionMailbox({
        store: storeClosed,
        logger: { warn: (msg) => warnings.push(msg) },
        delivery: { prepare: defaultPrepare(storeClosed), deliver: async () => ({ status: 'confirmed' }) },
      });
      store.close();
      inFlight.resolve({ status: 'confirmed' });
      await mb.whenIdle('s-inflight');

      storeClosed.close();
      await expect(mbOpen.pump('any')).resolves.toBeUndefined();
      const closedSendNow = await mbOpen.sendNow('any', 'x1');
      expect(closedSendNow.ok).toBe(false);

      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).toEqual([]);
      expect(warnings.length).toBeGreaterThanOrEqual(2);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('[返工2-6] 准备失败或预留失败的错误只挂在出错的那条消息上，撤回、投递成功或重新投递时清除', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));
    let failFirst = true;

    const mb = new SessionMailbox({
      store,
      delivery: {
        prepare: async (sid, item) => {
          if (!store.get(sid)) saveSessionRecord(store, sid);
          if (failFirst && item.messageId === 'e1') {
            return { status: 'deferred', error: '首条准备失败' };
          }
          return { status: 'ready', reservation: { kind: 'prompt' } };
        },
        deliver: async () => ({ status: 'confirmed' }),
      },
    });

    await mb.hold('s-per-err', 'compact');
    await mb.accept({ sessionId: 's-per-err', messageId: 'e1', text: '会失败的首条', mode: 'later' });
    await mb.accept({ sessionId: 's-per-err', messageId: 'e2', text: '无辜的第二条', mode: 'later' });
    await mb.release('s-per-err', 'compact');
    await mb.whenIdle('s-per-err');

    // 错误只挂在 e1 上，e2 不应带有 e1 的错误
    const list1 = mb.entries('s-per-err');
    expect(list1.find((e) => e.id === 'e1')?.error).toBe('首条准备失败');
    expect(list1.find((e) => e.id === 'e2')?.error).toBeUndefined();

    // 重新投递 e1 成功后错误清除
    failFirst = false;
    await mb.pump('s-per-err');
    expect(mb.entries('s-per-err')).toEqual([]);
    expect(mb.sessionError('s-per-err')).toBeUndefined();

    // 撤回出错消息后错误清除
    failFirst = true;
    await mb.hold('s-per-err2', 'compact');
    await mb.accept({ sessionId: 's-per-err2', messageId: 'e1', text: '准备失败', mode: 'later' });
    await mb.accept({ sessionId: 's-per-err2', messageId: 'e3', text: '后续消息', mode: 'later' });
    await mb.release('s-per-err2', 'compact');
    await mb.whenIdle('s-per-err2');
    expect(mb.entries('s-per-err2').find((e) => e.id === 'e1')?.error).toBe('首条准备失败');
    expect(mb.entries('s-per-err2').find((e) => e.id === 'e3')?.error).toBeUndefined();

    expect(await mb.cancel('s-per-err2', 'e1')).toEqual({ ok: true, text: '准备失败' });
    await mb.whenIdle('s-per-err2');
    expect(mb.sessionError('s-per-err2')).toBeUndefined();
  });

  it('[返工2-随机交错] 固定种子随机交错（含准备期环境翻转、撤回、关闭、立即发送与重启重开库）满足 7 条不变量', async () => {
    const dir = createTempDir();
    const totalBatches = Number(process.env.COSYEE_FUZZ_BATCHES || 4);
    const perBatch = Number(process.env.COSYEE_FUZZ_PER_BATCH || 60);
    const start = Date.now();
    const bad: Record<string, number> = {};
    const examples: Record<string, unknown> = {};
    const unhandled: string[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(String(reason));
    process.on('unhandledRejection', onUnhandled);

    interface FuzzPeer {
      s: string;
      r: (max: number) => number;
      q: string[];
      terminal: Set<string>;
      trace: string[];
      closed: boolean;
      hold: boolean;
      wait: boolean;
      busy: boolean;
      force: boolean;
      unknown: string | null;
      deferred: boolean;
      prepBurst: number;
      ready?: (sid?: string) => void;
      now?: Promise<unknown> | null;
      m: SessionMailbox;
    }

    const fail = (p: FuzzPeer, kind: string) => {
      bad[kind] = (bad[kind] ?? 0) + 1;
      examples[kind] ??= [p.s, p.trace.slice(-20)];
    };

    let done = 0;
    try {
      for (let b = 0; b < totalBatches; b++) {
        const file = path.join(dir, `fuzz-${b}.db`);
        let store = openStore(file);
        const peers: FuzzPeer[] = [];

        const init = (p: FuzzPeer) => {
          p.closed = false;
          p.prepBurst = 0;
          p.m = new SessionMailbox({
            store,
            logger: { warn: () => {} },
            env: {
              needsWait: () => p.wait,
              onReady: (cb) => {
                p.ready = cb;
                return () => {
                  p.ready = undefined;
                };
              },
            },
            delivery: {
              prepare: async (sid, item, opts) => {
                if (!store.get(sid)) saveSessionRecord(store, sid);
                if (!p.force && ++p.prepBurst > 32) {
                  fail(p, 'spin');
                  return { status: 'deferred', error: 'spin-breaker' };
                }
                // 准备期间随机触发环境翻转、撤回（含撤回后迟到 deferred）、关闭或立即发送
                let cancelledSelf = false;
                if (!p.force) {
                  const roll = p.r(18);
                  if (roll === 0) {
                    p.wait = !p.wait;
                  } else if (roll === 1 && p.q.length > 0 && !opts?.urgent) {
                    const target = item.messageId;
                    const res = await p.m.cancel(sid, target);
                    if (res.ok) {
                      cancelledSelf = true;
                      const idx = p.q.indexOf(target);
                      if (idx >= 0) p.q.splice(idx, 1);
                      p.terminal.add(target);
                    }
                  } else if (roll === 2 && !p.closed) {
                    p.closed = true;
                    p.m.dispose();
                  } else if (roll === 3 && !opts?.urgent && !p.now && p.q.length > 0) {
                    p.now = p.m.sendNow(sid, p.q[p.r(p.q.length)]!);
                  } else if (roll === 4 && opts?.urgent) {
                    // 立即发送准备期间翻转环境
                    p.wait = !p.wait;
                  }
                }
                await Promise.resolve();
                if (cancelledSelf && p.r(2) === 0) {
                  // 准备期间撤回后迟到的 deferred（带错误与暂扣），必须被丢弃
                  return { status: 'deferred', error: 'late-after-cancel', holdReason: 'compact' };
                }
                if (!p.force && p.busy && !opts?.urgent) {
                  // 队首 queue 报 busy；后面 steer 候选返回 ready(prompt) 演练忙循环防护
                  if (item.mode === 'queue') return { status: 'busy' };
                  return { status: 'ready', reservation: { kind: 'prompt' } };
                }
                if (!p.force && p.r(9) === 0) {
                  p.deferred = true;
                  // 混入裸 deferred（类型断言绕过）
                  return p.r(2) === 0
                    ? ({ status: 'deferred' } as unknown as DeliveryPrepared)
                    : { status: 'deferred', error: 'prep-deferred' };
                }
                return { status: 'ready', reservation: { kind: 'prompt' } };
              },
              deliver: async (_sid, item, _claim, opts) => {
                p.prepBurst = 0;
                const id = item.messageId;
                const status = p.force
                  ? 'confirmed'
                  : (['confirmed', 'confirmed', 'confirmed', 'deferred', 'unknown', 'fail'] as const)[p.r(6)]!;
                p.trace.push(`D:${id}:${status}`);
                if (p.closed) fail(p, 'afterDispose');
                if (p.terminal.has(id) || p.unknown) fail(p, 'duplicate');
                if (!opts?.urgent && p.q[0] !== id) fail(p, 'fifo');
                if (!p.q.includes(id)) fail(p, 'notAccepted');
                if (p.wait || p.hold) fail(p, 'duringHold');
                await Promise.resolve();
                if (!p.force && opts?.urgent && p.r(4) === 0) {
                  // 立即发送结束前翻转环境为未就绪
                  p.wait = true;
                }
                if (status === 'confirmed') {
                  p.q.splice(p.q.indexOf(id), 1);
                  p.terminal.add(id);
                  p.deferred = false;
                  return { status: 'confirmed' };
                }
                if (status === 'unknown' || status === 'fail') {
                  p.unknown = id;
                  if (status === 'fail') throw new Error('lost');
                  return { status: 'unknown', error: 'lost' };
                }
                p.deferred = true;
                return p.r(2) === 0
                  ? ({ status: 'deferred' } as unknown as DeliveryOutcome)
                  : { status: 'deferred', error: 'busy-later' };
              },
            },
          });
        };

        const settle = async (p: FuzzPeer) => {
          p.prepBurst = 0;
          await p.m.whenIdle(p.s);
          if (p.now) {
            await p.now;
            p.now = null;
            await p.m.whenIdle(p.s);
          }
          const entries = p.m.entries(p.s);
          if (entries.map((e) => e.id).sort().join(',') !== p.q.slice().sort().join(',')) {
            fail(p, 'lost');
          }
          if (p.unknown && !entries.some((e) => e.id === p.unknown && e.state === 'unknown')) {
            fail(p, 'unknown');
          }
          if (p.m.sessionError(p.s) === 'late-after-cancel') {
            fail(p, 'staleDeferred');
          }
          if (!p.closed && entries.length > 0) {
            // 第 8 条不变量：没有在途操作时，队首只能因暂扣、未决回执、自带错误、端口报 busy 且回合未结束这四种理由停住
            const head = entries[0]!;
            const validStop =
              head.state === 'held' ||
              head.state === 'unknown' ||
              Boolean(head.error) ||
              p.busy;
            if (!validStop) {
              fail(p, 'noWake');
            }
          }
        };

        const accept = async (p: FuzzPeer, id: string) => {
          p.trace.push(`A:${id}`);
          const known = p.terminal.has(id) || p.q.includes(id);
          if (!known) p.q.push(id);
          const a = await p.m.accept({
            sessionId: p.s,
            messageId: id,
            text: id,
            mode: p.r(2) ? 'next' : 'later',
          });
          if (a.duplicate !== known) fail(p, 'dedup');
        };

        const act = async (p: FuzzPeer, k: number) => {
          p.prepBurst = 0;
          const { s, m } = p;
          const id = p.q[p.r(Math.max(1, p.q.length))] ?? '0';
          p.trace.push(`op:${k}`);
          switch (k) {
            case 0:
            case 1:
            case 2:
              await accept(p, String(p.r(7)));
              break;
            case 3: {
              const res = await m.cancel(s, id);
              if (res.ok) {
                if (!p.q.includes(id) || p.terminal.has(id)) fail(p, 'cancel');
                p.q.splice(p.q.indexOf(id), 1);
                p.terminal.add(id);
              }
              break;
            }
            case 4:
              if (!p.now) p.now = m.sendNow(s, id);
              break;
            case 5:
              if (!p.closed) p.hold = true;
              await m.hold(s, 'compact');
              break;
            case 6:
              if (!p.closed) p.hold = false;
              await m.release(s, 'compact');
              break;
            case 7:
              p.wait = true;
              await m.syncEnv(s);
              break;
            case 8:
              p.wait = false;
              p.ready?.(s);
              break;
            case 9:
              p.deferred = false;
              p.busy = false;
              await m.pump(s);
              break;
            case 10:
              if (p.unknown && !p.closed) {
                const x = p.unknown;
                const res = await m.resolve(s, x, 'confirm');
                if (res.ok) {
                  const idx = p.q.indexOf(x);
                  if (idx >= 0) p.q.splice(idx, 1);
                  p.terminal.add(x);
                  p.unknown = null;
                }
              }
              break;
            case 11:
              p.closed = true;
              m.dispose();
              break;
            case 12: {
              const x = String(p.r(7));
              const pendingAcc = accept(p, x);
              p.wait = true;
              await pendingAcc;
              await m.syncEnv(s);
              break;
            }
            case 13:
              p.busy = true;
              break;
            case 14:
              p.busy = false;
              await m.pump(s);
              break;
          }
        };

        for (let i = 1; i <= perBatch; i++) {
          let state = b * perBatch + i;
          const p: FuzzPeer = {
            s: `s${state}`,
            r: (max) => {
              state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
              return max ? state % max : 0;
            },
            q: [],
            terminal: new Set(),
            trace: [],
            closed: false,
            hold: false,
            wait: false,
            busy: false,
            force: false,
            unknown: null,
            deferred: false,
            prepBurst: 0,
            m: undefined as unknown as SessionMailbox,
          };
          init(p);
          peers.push(p);
          const cut = 3 + p.r(6);
          for (let j = 0; j < cut; j++) await act(p, p.r(15));
          await settle(p);
          p.closed = true;
          p.m.dispose();
        }

        // 重开库后继续交错并强制排空验证无永久卡死
        store.close();
        store = openStore(file);
        for (const p of peers) {
          init(p);
          p.trace.push('restart');
          p.hold = false;
          p.busy = false;
          if (p.m.holdReasons(p.s).includes('compact')) {
            p.hold = true;
            await p.m.hold(p.s, 'compact');
          }
          await p.m.syncEnv(p.s);
          p.deferred = false;
          await p.m.pump(p.s);
          for (let j = 0; j < 8; j++) await act(p, p.r(15));
          await settle(p);
          p.closed = true;
          p.m.dispose();

          // 最终排空：解除所有暂扣与环境等待后，除 unknown 外队列必须清空
          init(p);
          p.force = true;
          p.hold = false;
          p.wait = false;
          p.busy = false;
          p.deferred = false;
          await p.m.release(p.s, 'compact');
          await p.m.release(p.s, 'env');
          await p.m.pump(p.s);
          await settle(p);
          if (!p.unknown && p.q.length > 0) fail(p, 'stalledAfterRelease');
          p.m.dispose();
          done++;
        }

        // 每批抽样验证一次“立即发送结清前关库”返回失败且不产生未处理拒绝
        const closeGate = deferred<DeliveryOutcome>();
        const closeStarted = deferred<void>();
        const mbClose = new SessionMailbox({
          store,
          logger: { warn: () => {} },
          delivery: {
            prepare: async (sid, _item, opts) => {
              if (!store.get(sid)) saveSessionRecord(store, sid);
              return opts?.urgent ? { status: 'ready', reservation: { kind: 'prompt' } } : { status: 'busy' };
            },
            deliver: async () => {
              closeStarted.resolve();
              return closeGate.promise;
            },
          },
        });
        await mbClose.accept({ sessionId: `close-${b}`, messageId: 'cm1', text: 'cm1', mode: 'later' });
        await mbClose.whenIdle(`close-${b}`);
        const closeNow = mbClose.sendNow(`close-${b}`, 'cm1');
        await closeStarted.promise;
        mbClose.dispose();
        store.close();
        closeGate.resolve({ status: 'confirmed' });
        const closeRes = await closeNow;
        if (closeRes.ok || !closeRes.error.includes('消息已经发出，但结果没有保存，重新打开后请确认')) {
          bad.closeConfirm = (bad.closeConfirm ?? 0) + 1;
        }
      }

      await new Promise((r) => setTimeout(r, 10));
      expect(done).toBe(totalBatches * perBatch);
      expect(unhandled).toEqual([]);
      expect(bad, JSON.stringify({ done, ms: Date.now() - start, bad, examples })).toEqual({});
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }, 120_000);

  it('[返工3-1] 队首 busy 且候选返回 ready(prompt) 触发 changed 时，无进展最多重试队首一次后按 busy 停下，不忙循环', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));
    let calls = 0;
    let timerFired = false;
    let busy = true;
    const delivered: string[] = [];

    const mb = new SessionMailbox({
      store,
      delivery: {
        prepare: async (sid, item) => {
          if (!store.get(sid)) saveSessionRecord(store, sid);
          if (++calls > 128) return { status: 'deferred', error: 'breaker' };
          if (!busy) return { status: 'ready', reservation: { kind: 'prompt' } };
          // 队首 queue 报 busy，后面 steer 候选异常返回 prompt（会因非队首返回 changed）
          return item.mode === 'queue'
            ? { status: 'busy' }
            : { status: 'ready', reservation: { kind: 'prompt' } };
        },
        deliver: async (_sid, item) => {
          delivered.push(item.messageId);
          return { status: 'confirmed' };
        },
      },
    });

    setTimeout(() => {
      timerFired = true;
    }, 0);
    await Promise.all([
      mb.accept({ sessionId: 's-spin', messageId: 'm1', text: '队首', mode: 'later' }),
      mb.accept({ sessionId: 's-spin', messageId: 'm2', text: '候选', mode: 'next' }),
    ]);
    await mb.whenIdle('s-spin');
    await new Promise((r) => setTimeout(r, 10));

    // 无进展时最多重试队首一次，绝不能打到保险丝 128 次，且事件循环不能被卡死
    expect(calls).toBeLessThan(10);
    expect(timerFired).toBe(true);
    expect(mb.entries('s-spin').map((e) => e.id)).toEqual(['m1', 'm2']);
    expect(mb.entries('s-spin')[0]?.error).toBeUndefined();

    // 回合结束后 pump 正常按顺序发出
    busy = false;
    await mb.pump('s-spin');
    expect(delivered).toEqual(['m1', 'm2']);
    mb.dispose();
  });

  it('[返工3-2] 立即发送结束那一刻环境未就绪，环境恢复就绪后按当前状态唤醒队首，不依赖历史 env 标记；其他暂扣仍照旧拦住', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));
    let wait = false;
    let notifyReady: ((sid?: string) => void) | undefined;
    const gate = deferred<DeliveryOutcome>();
    const started = deferred<void>();
    const delivered: string[] = [];

    const mb = new SessionMailbox({
      store,
      env: {
        needsWait: () => wait,
        onReady: (cb) => {
          notifyReady = cb;
          return () => {
            notifyReady = undefined;
          };
        },
      },
      delivery: {
        prepare: defaultPrepare(store),
        deliver: async (_sid, item, _claim, opts) => {
          if (opts?.urgent) {
            started.resolve();
            const out = await gate.promise;
            if (out.status === 'confirmed') delivered.push(`urgent:${item.messageId}`);
            return out;
          }
          delivered.push(`normal:${item.messageId}`);
          return { status: 'confirmed' };
        },
      },
    });

    const acc1 = mb.accept({ sessionId: 's-env-urg', messageId: 'x1', text: '第一条', mode: 'later' });
    const acc2 = mb.accept({ sessionId: 's-env-urg', messageId: 'x2', text: '第二条', mode: 'later' });
    const nowP = mb.sendNow('s-env-urg', 'x2');
    await Promise.all([acc1, acc2, started.promise]);
    await mb.whenIdle('s-env-urg');

    // sendNow 结束那一刻环境变未就绪（此时队列尚未记录 env 暂扣）
    wait = true;
    gate.resolve({ status: 'confirmed' });
    expect(await nowP).toEqual({ ok: true });
    await mb.whenIdle('s-env-urg');
    expect(mb.hasPending('s-env-urg')).toBe(true);

    // 另建一个带 compact 暂扣的会话，验证环境就绪不会误放行 compact
    await mb.hold('s-other-hold', 'compact');
    await mb.accept({ sessionId: 's-other-hold', messageId: 'h1', text: '压缩暂扣', mode: 'later' });

    // 环境恢复就绪：s-env-urg 被唤醒投出，s-other-hold 仍被 compact 拦住
    wait = false;
    notifyReady?.();
    await mb.whenIdle('s-env-urg');
    await mb.whenIdle('s-other-hold');
    expect(mb.hasPending('s-env-urg')).toBe(false);
    expect(delivered).toEqual(['urgent:x2', 'normal:x1']);
    expect(mb.entries('s-other-hold')[0]?.state).toBe('held');
    expect(mb.entries('s-other-hold')[0]?.heldReasons).toEqual(['compact']);
    mb.dispose();
  });

  it('[返工3-3] 裸 deferred（无 error 也无 holdReason）运行时兜底：环境未就绪记 env 暂扣，否则记默认错误', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));
    let wait = false;

    const mb = new SessionMailbox({
      store,
      env: { needsWait: () => wait },
      delivery: {
        prepare: async () => ({ status: 'deferred' }) as unknown as DeliveryPrepared,
        deliver: async () => ({ status: 'confirmed' }),
      },
    });

    // 环境就绪时裸 deferred -> 写入默认错误“暂时发不出去，请重试”
    await mb.accept({ sessionId: 's-bare-err', messageId: 'b1', text: '无因延迟', mode: 'later' });
    await mb.whenIdle('s-bare-err');
    expect(mb.entries('s-bare-err')[0]?.error).toBe('暂时发不出去，请重试');

    // 环境未就绪时裸 deferred -> 记 env 暂扣（通过 deliver 路径也一并覆盖）
    const mbEnv = new SessionMailbox({
      store,
      env: { needsWait: () => wait },
      delivery: {
        prepare: async (sid) => {
          if (!store.get(sid)) saveSessionRecord(store, sid);
          return { status: 'ready', reservation: { kind: 'prompt' } };
        },
        deliver: async () => {
          wait = true;
          return { status: 'deferred' } as unknown as DeliveryOutcome;
        },
      },
    });
    await mbEnv.accept({ sessionId: 's-bare-env', messageId: 'b2', text: '环境未就绪裸延迟', mode: 'later' });
    await mbEnv.whenIdle('s-bare-env');
    expect(mbEnv.entries('s-bare-env')[0]?.heldReasons).toContain('env');
    expect(store.pending('s-bare-env', true)[0]?.meta?.holdReasons).toContain('env');

    mb.dispose();
    mbEnv.dispose();
  });

  it('[返工3-4] 立即发送已发出、结清前关库时返回失败并提示重新打开后请确认，不得返回成功', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));
    const gate = deferred<DeliveryOutcome>();
    const started = deferred<void>();
    const warnings: unknown[][] = [];

    const mb = new SessionMailbox({
      store,
      logger: { warn: (...a) => warnings.push(a) },
      delivery: {
        prepare: async (sid, _item, opts) => {
          if (!store.get(sid)) saveSessionRecord(store, sid);
          return opts?.urgent ? { status: 'ready', reservation: { kind: 'prompt' } } : { status: 'busy' };
        },
        deliver: async () => {
          started.resolve();
          return gate.promise;
        },
      },
    });

    await mb.accept({ sessionId: 's-close-confirm', messageId: 'c1', text: '立即发', mode: 'later' });
    await mb.whenIdle('s-close-confirm');

    const nowP = mb.sendNow('s-close-confirm', 'c1');
    await started.promise;
    mb.dispose();
    store.close();
    gate.resolve({ status: 'confirmed' });

    const res = await nowP;
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain('消息已经发出，但结果没有保存，重新打开后请确认');
    }
    expect(warnings.length).toBeGreaterThan(0);
  });

  it.each(['runtime', 'notify', 'envThrow'] as const)(
    '[返工4] 最后一个立即发送以 %s 方式结束后，剩余队首自动发出',
    async (mode) => {
      const store = openStore(path.join(createTempDir(), 'engine.db'));
      const sid = `s-r4-${mode}`;
      const sent: string[] = [];
      let throwNotify = false;
      let throwEnv = false;
      const confirmations = vi.spyOn(store.receipts, 'confirm');
      const mb: SessionMailbox = new SessionMailbox({
        store,
        logger: { warn: () => {} },
        env: {
          needsWait: () => {
            if (throwEnv) {
              throwEnv = false;
              throw new Error('env read');
            }
            return false;
          },
        },
        onQueueChange: () => {
          if (throwNotify) {
            throwNotify = false;
            throw new Error('notify');
          }
        },
        delivery: {
          prepare: async (id, _item, opts) => {
            if (!store.get(id)) saveSessionRecord(store, id);
            if (opts?.urgent && mode === 'envThrow') throwEnv = true;
            return { status: 'ready', reservation: { kind: 'prompt' } };
          },
          deliver: async (id, item, claim, opts) => {
            sent.push(item.messageId);
            if (opts?.urgent && mode === 'runtime') {
              // 运行层在开轮时自己结清回执，并按约定显式唤醒
              expect(store.receipts.confirm(claim, (mid) => store.acknowledge(id, mid))).toBe(true);
              void mb.pump(id);
            }
            if (opts?.urgent && mode === 'notify') throwNotify = true;
            return { status: 'confirmed' };
          },
        },
      });

      await Promise.all([
        mb.accept({ sessionId: sid, messageId: 'a', text: 'a', mode: 'later' }),
        mb.accept({ sessionId: sid, messageId: 'b', text: 'b', mode: 'later' }),
        mb.sendNow(sid, 'b').then((res) => expect(res.ok).toBe(mode !== 'envThrow')),
      ]);
      await mb.whenIdle(sid);
      await new Promise((r) => setTimeout(r, 25));
      await mb.whenIdle(sid);

      expect([...sent].sort()).toEqual(['a', 'b']);
      expect(mb.entries(sid)).toEqual([]);
      expect(confirmations).toHaveBeenCalledTimes(2);
      mb.dispose();
      store.close();
    },
  );

  it('[返工4] 自动投递循环异常中断时队首留下可见原因', async () => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    let calls = 0;
    let armed = false;
    const mb = new SessionMailbox({
      store,
      logger: { warn: () => {} },
      env: {
        needsWait: () => {
          if (armed) {
            armed = false;
            throw new Error('环境状态读取失败');
          }
          return false;
        },
      },
      delivery: {
        prepare: async (id) => {
          if (!store.get(id)) saveSessionRecord(store, id);
          calls += 1;
          armed = calls === 1;
          return { status: 'ready', reservation: { kind: 'prompt' } };
        },
        deliver: async () => ({ status: 'confirmed' }),
      },
    });
    await mb.accept({ sessionId: 's-r4-loop', messageId: 'x', text: 'x', mode: 'later' });
    await mb.whenIdle('s-r4-loop');
    expect(mb.entries('s-r4-loop')[0]?.error).toBe('环境状态读取失败');
    await mb.pump('s-r4-loop');
    expect(mb.entries('s-r4-loop')).toEqual([]);
    mb.dispose();
    store.close();
  });

  it.each(['sendNow', 'cancel', 'release', 'resolve'] as const)(
    '[返工5] %s 结束时唤醒前读取环境抛错一次，队首仍自动发出',
    async (mode) => {
      const store = openStore(path.join(createTempDir(), 'engine.db'));
      const sid = `s-r5-${mode}`;
      saveSessionRecord(store, sid);
      const sent: string[] = [];
      let armed = false;
      let gated = mode === 'cancel';
      const mb = new SessionMailbox({
        store,
        logger: { warn: () => {} },
        env: {
          needsWait: () => {
            if (armed) {
              armed = false;
              throw new Error('wake read');
            }
            return false;
          },
        },
        delivery: {
          prepare: async () => gated ? { status: 'busy' } : { status: 'ready', reservation: { kind: 'prompt' } },
          deliver: async (_id, item, _claim, opts) => {
            sent.push(item.messageId);
            if (opts?.urgent) armed = true;
            return mode === 'resolve' && item.messageId === 'a' ? { status: 'unknown', error: 'x' } : { status: 'confirmed' };
          },
        },
      });
      if (mode === 'release') await mb.hold(sid, 'compact');
      const accepted = Promise.all([
        mb.accept({ sessionId: sid, messageId: 'a', text: 'a', mode: 'later' }),
        mb.accept({ sessionId: sid, messageId: 'b', text: 'b', mode: 'later' }),
      ]);
      if (mode === 'sendNow') {
        expect(await mb.sendNow(sid, 'b')).toEqual({ ok: true });
      } else {
        await accepted;
        await mb.whenIdle(sid);
        gated = false;
        armed = true;
        if (mode === 'cancel') expect((await mb.cancel(sid, 'a')).ok).toBe(true);
        if (mode === 'release') await mb.release(sid, 'compact');
        if (mode === 'resolve') expect(await mb.resolve(sid, 'a', 'discard')).toEqual({ ok: true });
      }
      await accepted;
      await mb.whenIdle(sid);
      expect(armed).toBe(false);
      expect(sent).toEqual({ sendNow: ['b', 'a'], cancel: ['b'], release: ['a', 'b'], resolve: ['a', 'b'] }[mode]);
      expect(mb.entries(sid)).toEqual([]);
      mb.dispose();
      store.close();
    },
  );

  it.each([
    ['没记过环境暂扣', false, 'env'],
    ['已记环境暂扣', true, 'env'],
    ['没记过环境暂扣', false, 'store'],
  ] as const)('[返工6] 环境就绪通知里第一次读状态抛错（%s、held=%s、%s），队首仍自动发出', async (_name, held, source) => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    const sid = 's-r6';
    saveSessionRecord(store, sid);
    const sent: string[] = [];
    let wait = held;
    let armed = false;
    let ready!: (sessionId?: string) => void;
    const mb = new SessionMailbox({
      store,
      logger: { warn: () => {} },
      env: {
        onReady: (cb) => {
          ready = cb;
          return () => {};
        },
        needsWait: () => {
          if (armed && source === 'env') {
            armed = false;
            throw new Error('read');
          }
          return wait;
        },
      },
      delivery: {
        prepare: async () => ({ status: 'ready', reservation: { kind: 'prompt' } }),
        deliver: async (_id, item, _claim, opts) => {
          sent.push(item.messageId);
          if (opts?.urgent) wait = true;
          return { status: 'confirmed' };
        },
      },
    });
    const accepted = [mb.accept({ sessionId: sid, messageId: 'a', text: 'a', mode: 'later' })];
    if (!held) {
      accepted.push(mb.accept({ sessionId: sid, messageId: 'b', text: 'b', mode: 'later' }));
      expect(await mb.sendNow(sid, 'b')).toEqual({ ok: true });
    }
    await Promise.all(accepted);
    await mb.whenIdle(sid);
    expect(sent).toEqual(held ? [] : ['b']);
    wait = false;
    armed = true;
    const pending = store.pending.bind(store);
    const spy = vi.spyOn(store, 'pending').mockImplementation(((...args: Parameters<typeof pending>) => {
      if (armed && source === 'store') {
        armed = false;
        throw new Error('read');
      }
      return pending(...args);
    }) as typeof store.pending);
    ready(sid);
    await mb.whenIdle(sid);
    await vi.waitFor(() => expect(sent).toEqual(held ? ['a'] : ['b', 'a']));
    expect(armed).toBe(false);
    spy.mockRestore();
    mb.dispose();
    store.close();
  });

  it.each(['读记录', '清除时读队列', '清除时写队列'] as const)(
    '[返工7] 已记环境暂扣，就绪通知里%s抛一次错，队首仍自动发出且不留暂扣记录',
    async (mode) => {
      const store = openStore(path.join(createTempDir(), 'engine.db'));
      const sid = 's-r7';
      saveSessionRecord(store, sid);
      const sent: string[] = [];
      let wait = true;
      let armed = false;
      let reads = 0;
      let ready!: (sessionId?: string) => void;
      const mb = new SessionMailbox({
        store,
        logger: { warn: () => {} },
        env: {
          onReady: (cb) => {
            ready = cb;
            return () => {};
          },
          needsWait: () => wait,
        },
        delivery: {
          prepare: async () => ({ status: 'ready', reservation: { kind: 'prompt' } }),
          deliver: async (_id, item) => {
            sent.push(item.messageId);
            return { status: 'confirmed' };
          },
        },
      });
      await mb.accept({ sessionId: sid, messageId: 'a', text: 'a', mode: 'later' });
      await mb.whenIdle(sid);
      expect(mb.entries(sid)[0]?.heldReasons).toEqual(['env']);

      const fail = () => {
        armed = false;
        throw new Error('fault');
      };
      const pending = store.pending.bind(store);
      const update = store.updatePending.bind(store);
      const failingRead = { 读记录: 1, 清除时读队列: 2, 清除时写队列: 0 }[mode];
      vi.spyOn(store, 'pending').mockImplementation(((...args: Parameters<typeof pending>) => {
        if (armed && ++reads === failingRead) fail();
        return pending(...args);
      }) as typeof store.pending);
      vi.spyOn(store, 'updatePending').mockImplementation(((...args: Parameters<typeof update>) => {
        if (armed && mode === '清除时写队列') fail();
        return update(...args);
      }) as typeof store.updatePending);
      wait = false;
      armed = true;
      ready(sid);
      await vi.waitFor(() => expect(sent).toEqual(['a']));
      await mb.whenIdle(sid);
      expect(armed).toBe(false);
      expect(mb.holdReasons(sid)).toEqual([]);
      expect(mb.entries(sid)).toEqual([]);
      mb.dispose();
      store.close();
    },
  );

  it('[返工7] 环境已就绪但暂扣记录没清成时，立即发送照样发出', async () => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    const sid = 's-r7-now';
    saveSessionRecord(store, sid);
    const sent: string[] = [];
    let wait = true;
    const mb = new SessionMailbox({
      store,
      logger: { warn: () => {} },
      env: { needsWait: () => wait },
      delivery: {
        prepare: async () => ({ status: 'ready', reservation: { kind: 'prompt' } }),
        deliver: async (_id, item) => {
          sent.push(item.messageId);
          return { status: 'confirmed' };
        },
      },
    });
    for (const id of ['a', 'b']) await mb.accept({ sessionId: sid, messageId: id, text: id, mode: 'later' });
    await mb.whenIdle(sid);
    expect(await mb.sendNow(sid, 'b')).toMatchObject({ ok: false, code: 409 });
    wait = false;
    expect(await mb.sendNow(sid, 'b')).toEqual({ ok: true });
    await vi.waitFor(() => expect(sent).toEqual(['b', 'a']));
    mb.dispose();
    store.close();
  });

  it('[返工5] 投递循环以没有内容的异常中断时，队首仍有可见原因', async () => {
    const store = openStore(path.join(createTempDir(), 'engine.db'));
    saveSessionRecord(store, 's-r5-empty');
    let armed = false;
    let calls = 0;
    const mb = new SessionMailbox({
      store,
      logger: { warn: () => {} },
      env: {
        needsWait: () => {
          if (armed) {
            armed = false;
            throw new Error();
          }
          return false;
        },
      },
      delivery: {
        prepare: async () => {
          armed = ++calls === 1;
          return { status: 'ready', reservation: { kind: 'prompt' } };
        },
        deliver: async () => ({ status: 'confirmed' }),
      },
    });
    await mb.accept({ sessionId: 's-r5-empty', messageId: 'x', text: 'x', mode: 'later' });
    await mb.whenIdle('s-r5-empty');
    expect(mb.entries('s-r5-empty')[0]?.error).toBe('出现未知错误，请重试');
    mb.dispose();
    store.close();
  });

  it.each(['noAck', 'otherAttempt'] as const)(
    '[返工5] 回执虽已确认但不是本次投递结清出队时（%s），立即发送不得报成功',
    async (mode) => {
      const store = openStore(path.join(createTempDir(), 'engine.db'));
      const sid = `s-r5-${mode}`;
      saveSessionRecord(store, sid);
      const mb = new SessionMailbox({
        store,
        logger: { warn: () => {} },
        delivery: {
          prepare: async (_id, _item, opts) =>
            opts?.urgent ? { status: 'ready', reservation: { kind: 'prompt' } } : { status: 'busy' },
          deliver: async (id, item, claim) => {
            if (mode === 'noAck') {
              expect(store.receipts.confirm(claim, () => {})).toBe(true);
            } else {
              expect(store.receipts.release(claim)).toBe(true);
              const other = store.receipts.reserve(id, 'other', [item], 'prompt');
              expect(other && store.receipts.confirm(other, (mid) => store.acknowledge(id, mid))).toBe(true);
            }
            return { status: 'confirmed' };
          },
        },
      });
      await mb.accept({ sessionId: sid, messageId: 'b', text: 'b', mode: 'later' });
      await mb.whenIdle(sid);
      expect(await mb.sendNow(sid, 'b')).toMatchObject({ ok: false, code: 500 });
      await mb.whenIdle(sid);
      mb.dispose();
      store.close();
    },
  );

  it('[返工3-5] 准备期间消息被撤回后迟到的 deferred（含错误与暂扣）必须丢弃，不污染会话错误或暂扣状态', async () => {
    const dir = createTempDir();
    const store = openStore(path.join(dir, 'engine.db'));
    const prepGate = deferred<DeliveryPrepared>();
    const deferredEvents: string[] = [];

    const mb = new SessionMailbox({
      store,
      onDeliveryDeferred: (_sid, id) => deferredEvents.push(id),
      delivery: {
        prepare: async (_sid, item) => {
          if (item.messageId === 'stale-1') return prepGate.promise;
          return { status: 'ready', reservation: { kind: 'prompt' } };
        },
        deliver: async () => ({ status: 'confirmed' }),
      },
    });

    await mb.accept({ sessionId: 's-stale', messageId: 'stale-1', text: '将被撤回', mode: 'later' });
    expect((await mb.cancel('s-stale', 'stale-1')).ok).toBe(true);

    // 撤回后迟到的 deferred 携带 error 与 holdReason，均须丢弃
    prepGate.resolve({ status: 'deferred', error: '迟到的错误', holdReason: 'compact' });
    await mb.whenIdle('s-stale');

    expect(mb.sessionError('s-stale')).toBeUndefined();
    expect(mb.holdReasons('s-stale')).toEqual([]);
    expect(deferredEvents).toEqual([]);
    mb.dispose();
  });
});
