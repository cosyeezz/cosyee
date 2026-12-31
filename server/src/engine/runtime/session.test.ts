import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REQUIRED_CAPS, type EngineEvent, type EngineMessage, type EngineUsage, type HistoryPage, type HistoryQuery,
} from '@cosyee/shared';
import { fault, type DriverEvent, type EngineAdapter, type NativeSessionRef } from '../contract.js';
import { SessionEvents } from './events.js';
import { fixture } from './fake-adapter.js';
import { COMPACT_TIMEOUT_MS, type Session } from './session.js';
import { createHostTestRegistry, createTestResources } from './testing.js';

const msg = (messageId: string): EngineMessage => ({ messageId, content: [{ type: 'text', text: messageId }] });

async function persisted(test: (database: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'engine-history-'));
  try { await test(join(root, 'test.sqlite')); }
  finally { await rm(root, { force: true, recursive: true }); }
}

async function recordingFixture(database: string, ephemeral = false) {
  const f = fixture(true, { database });
  const s = await (await f.registry.get(f.type)).open({ cwd: f.cwd, ephemeral });
  const { driver } = await f.registry.placement.driver((await s.info()).account);
  const start = driver.start;
  let send: ((event: DriverEvent) => void) | undefined;
  driver.start = async (spec, callback) => { send = callback; return start(spec, callback); };
  await s.warm();
  return {
    f, s,
    emit(event: DriverEvent) {
      if (!send) throw new Error('模拟驱动未启动');
      send(event);
    },
  };
}

async function emitEvent(s: Session, emit: (event: DriverEvent) => void, event: DriverEvent) {
  const { epoch, lastSeq } = await s.info();
  const iter = s.events({ epoch, seq: lastSeq })[Symbol.asyncIterator]();
  try {
    emit(event);
    const next = await iter.next();
    if (next.done) throw new Error('缺少事件');
    return next.value;
  } finally {
    await iter.return?.(undefined);
  }
}

function usageEvent(turnId: string | undefined, requestId: string, input: number): DriverEvent {
  const data: EngineUsage = {
    requestId, at: input, scope: 'main', input, output: 1, cacheRead: null, cacheWrite: null,
  };
  if (turnId !== undefined) data.turnId = turnId;
  return { kind: 'usage', data };
}

function turnUsage(page: HistoryPage, turnId: string) {
  const turns = page.turns as ({ turnId: string; usage?: EngineUsage[] }[] | undefined);
  return turns?.find((turn) => turn.turnId === turnId)?.usage;
}

function usageRows(store: unknown, sessionId: string) {
  const db = (store as { db: { prepare(sql: string): { all(...args: unknown[]): Record<string, unknown>[] } } }).db;
  return db.prepare('SELECT t,id,data FROM usages WHERE s=? ORDER BY rowid').all(sessionId)
    .map((row) => ({ t: String(row.t), id: String(row.id), data: JSON.parse(String(row.data)) as EngineUsage }));
}

it('重开库后冷会话 exited 直接 send 就会拉起驱动', () => persisted(async (database) => {
  const f = fixture(true, { database });
  try {
    const s = await (await f.registry.get(f.type)).open({ sessionId: 'cold', cwd: f.cwd });
    await s.send(msg('first'));
  } finally { await f.dispose(); }
  const g = fixture(true, { database });
  try {
    expect((await g.registry.sessions())[0].status).toBe('exited');
    const s = await g.registry.session('cold');
    expect(s.state().status).toBe('idle');
    expect(g.requests).toHaveLength(0);
    expect(await s.send(msg('next'))).toMatchObject({ state: 'started' });
    await s.close();
    expect(s.state().status).toBe('exited');
    expect(await s.send(msg('again'))).toMatchObject({ state: 'started' });
    expect(g.requests.map((r) => r.messages[0].messageId)).toEqual(['next', 'again']);
  } finally { await g.dispose(); }
}));

it('排队在关闭及重开后保留，撤回与已交付均保留去重记录，旧游标先拿快照', () => persisted(async (database) => {
  const f = fixture(true, { database });
  const s = await (await f.registry.get(f.type)).open({ cwd: f.cwd, systemPrompt: '指令' });
  try {
    f.script([{ kind: 'gate', id: 'hold' }]);
    await s.send(msg('first'));
    await s.send(msg('later'));
    await s.send(msg('drop'));
    await s.unqueue('drop');
    await s.close();
  } finally { f.release('hold'); await f.dispose(); }
  const g = fixture(true, { database });
  try {
    const resumed = await g.registry.session(s.sessionId);
    expect(resumed.state().queue.map((q) => q.messageId)).toEqual(['later']);
    expect((await resumed.history()).turns?.[0].outcome).toBe('interrupted');
    expect(g.requests).toHaveLength(0);
    const iter = resumed.events({ epoch: s.stream.epoch, seq: 1 });
    const result = await iter.next();
    expect(result.value).toMatchObject({ kind: 'snapshot', seq: 0 });
    await iter.return(undefined);
    for (const id of ['first', 'drop', 'later']) expect(await resumed.send(msg(id))).toEqual({ state: 'duplicate' });
    await resumed.warm();
    expect(g.requests).toHaveLength(1);
    expect(g.lastRequest()).toMatchObject({ systemPrompt: '指令', messages: [{ messageId: 'later' }] });
    expect((await resumed.history()).entries[0]).toMatchObject({ mode: 'later', uuid: 'later' });
    expect(resumed.state().queue).toEqual([]);
  } finally { await g.dispose(); }
}));

it('失联早于交付确认时不合成用户帧，重开后仅显式重发一次并换用新 ID', () => persisted(async (database) => {
  const f = fixture(true, { database });
  const s = await (await f.registry.get(f.type)).open({ cwd: f.cwd });
  try {
    const { driver } = await f.registry.placement.driver((await s.info()).account);
    const start = driver.start;
    driver.start = async (spec, emit) => ({
      ...await start(spec, emit),
      async prompt() {
        emit({ kind: 'exit', data: { reason: 'crashed' } });
        throw fault('TRANSPORT_LOST', '未确认');
      },
    });
    const lost = msg('lost');
    await expect(s.send(lost)).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
    expect(s.state().queue).toMatchObject([lost]);
    expect(s.state().lastTurn).toBeNull();
    expect((await s.history()).entries).toEqual([]);
    for await (const event of s.events({ epoch: s.stream.epoch, seq: 0 })) {
      expect(event.kind).not.toBe('message');
      if (event.kind === 'closed') break;
    }
  } finally { await f.dispose(); }
  const g = fixture(true, { database });
  try {
    const resumed = await g.registry.session(s.sessionId);
    expect(resumed.state().queue).toMatchObject([msg('lost')]);
    await resumed.warm();
    expect(await resumed.send(msg('lost'))).toEqual({ state: 'duplicate' });
    expect(g.requests).toEqual([]);
    expect(resumed.state().queue).toMatchObject([msg('lost')]);
    expect((await resumed.history()).entries).toEqual([]);

    const resend = () => g.registry.mailbox.resolve(s.sessionId, 'lost', 'resend');
    expect(await Promise.all([resend(), resend()])).toMatchObject([{ ok: true }, { ok: false, code: 409 }]);
    await nextTurn();
    expect(g.requests).toEqual([]);
    await resumed.warm();
    await nextTurn();
    expect(g.requests).toHaveLength(1);
    const messages = g.requests[0]!.messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]!.content).toEqual(msg('lost').content);
    expect(messages[0]!.messageId).toBeTruthy();
    expect(messages[0]!.messageId).not.toBe('lost');
    expect(await resend()).toMatchObject({ ok: false, code: 404 });
    expect((await resumed.history()).entries).toHaveLength(1);
  } finally { await g.dispose(); }
}));

it('请求在进程失联后保留，重开时答复一次作为新消息续接', () => persisted(async (database) => {
  const f = fixture(true, { database });
  const s = await (await f.registry.get(f.type)).open({ cwd: f.cwd });
  try {
    const { driver } = await f.registry.placement.driver((await s.info()).account);
    const start = driver.start;
    let exit!: (event: DriverEvent) => void;
    driver.start = async (spec, emit) => { exit = emit; return start(spec, emit); };
    f.script([{ kind: 'question', questions: [] }]);
    await s.send(msg('start'));
    exit({ kind: 'exit', data: { reason: 'crashed' } });
    expect(s.state().requests[0]?.stale).toBe(true);
  } finally { await f.dispose(); }
  const closed: unknown[] = [];
  const g = fixture(true, { database, onEvent(_, event) {
    if (event.kind === 'request.closed') closed.push(event.data);
  } });
  try {
    const resumed = await g.registry.session(s.sessionId);
    const [r] = resumed.state().requests;
    expect(r).toMatchObject({ stale: true, kind: 'question' });
    // @ts-expect-error 旧客户端的审批回复不能续跑提问
    expect((await resumed.reply(r.requestId, { kind: 'approve' })).ok).toBe(false);
    expect(g.requests).toEqual([]);
    expect(await resumed.reply(r.requestId, { kind: 'skip' })).toEqual({ ok: true });
    expect(await resumed.reply(r.requestId, { kind: 'skip' })).toEqual({ ok: false, reason: 'stale' });
    expect(g.requests).toMatchObject([{ messages: [{ messageId: 'reply-' + r.requestId }] }]);
    expect(closed).toEqual([{ requestId: r.requestId, reason: 'answered' }]);
    expect(resumed.store.get(s.sessionId)?.requests).toEqual([]);
    expect(resumed.state().requests).toEqual([]);
  } finally { await g.dispose(); }
}));

it('显式 close 后同句柄开新轮也清除仅留在磁盘的旧待答快照', () => persisted(async (database) => {
  const f = fixture(true, { database });
  try {
    const s = await (await f.registry.get(f.type)).open({ cwd: f.cwd });
    f.script([{ kind: 'question', questions: [] }]);
    await s.send(msg('first'));
    await s.close();
    expect(s.state().requests).toEqual([]);
    expect(s.store.get(s.sessionId)?.requests).toMatchObject([{ kind: 'question' }]);
    f.script([{ kind: 'gate', id: 'hold' }]);
    await s.send(msg('new'));
    expect(s.store.get(s.sessionId)?.requests).toEqual([]);
    expect(s.store.hasInflight(s.sessionId, s.state().turn!.turnId)).toBe(true);
  } finally { await f.dispose(); f.release('hold'); }
}));

it.each(['回执', '退出补开轮'])('待投递时自主事件不清旧请求，匹配%s只关闭 stale 并同步保存', method => persisted(async (database) => {
  const old = fixture(true, { database });
  try {
    const s = await (await old.registry.get(old.type)).open({ sessionId: 's', cwd: old.cwd });
    old.script([{ kind: 'question', questions: [] }]);
    await s.send(msg('first'));
  } finally { await old.dispose(); }

  const events: EngineEvent[] = [];
  const f = fixture(true, { database, onEvent(_, event) { events.push(event); } });
  try {
    const s = await f.registry.session('s');
    const [stale] = s.state().requests;
    const { driver } = await f.registry.placement.driver(s.record.account);
    const start = driver.start;
    let emit!: (event: DriverEvent) => void;
    driver.start = async (spec, send) => {
      emit = send;
      return { ...await start(spec, send), async prompt() {
        // 在确认接收前另有自主回合，不能把它当作这条消息的交付回执。
        send({ kind: 'turn.start', data: { turnId: 'auto', startedBy: 'engine', messageIds: [], startedAt: 1 } });
        send({ kind: 'turn.end', data: { outcome: 'ok' } });
      } };
    };
    const { turnId } = await s.send(msg('new'));
    expect(s.state().requests).toEqual([stale]);
    expect(s.store.get('s')?.requests).toMatchObject([{ requestId: stale.requestId }]);
    expect(events.filter(e => e.kind === 'request.closed')).toEqual([]);
    events.length = 0;
    if (method === '回执') {
      const live = { kind: 'question' as const, requestId: 'live', questions: [], at: 2 };
      emit({ kind: 'request', data: live });
      const receipt: DriverEvent = { kind: 'turn.start',
        data: { turnId: turnId!, startedBy: 'message', messageIds: ['new'], startedAt: 3 } };
      vi.spyOn(s.store, 'start').mockImplementationOnce(() => { throw new Error('开轮写入失败'); });
      expect(() => emit(receipt)).toThrow('开轮写入失败');
      expect(s.state().requests).toEqual([stale, live]);
      expect(s.store.get('s')?.requests).toEqual([stale, live]);
      emit(receipt);
      expect(s.state().requests).toEqual([live]);
      expect(s.store.get('s')?.requests).toEqual([live]);
    } else {
      await s.close();
      expect(s.state().requests).toEqual([]);
      expect(s.store.get('s')?.requests).toEqual([]);
    }
    expect(events.filter(e => e.kind === 'request.closed' || e.kind === 'turn.start')).toMatchObject([
      { kind: 'request.closed', data: { requestId: stale.requestId, reason: 'cancelled' } },
      { kind: 'turn.start', data: { turnId } },
    ]);
    expect([...s.store.inflight()]).toEqual([{ sessionId: 's', turnId, tool: false }]);
    expect(s.store.pending('s')).toEqual([]);
  } finally { await f.dispose(); }
}));

it.each([{ eventLimit: 1 }, { byteLimit: 400 }])('补发窗口 %o 淘汰最旧的帧，慢订阅先收截断快照', async (limits) => {
  const stream = new SessionEvents('s', {}, limits);
  stream.publish('turn.start', { turnId: 't', messageIds: [], startedBy: 'engine', startedAt: 1 });
  const iter = stream.events({ epoch: stream.epoch, seq: stream.seq });
  stream.publish('message', '字'.repeat(200));
  stream.publish('message', 'end');
  const snapshot = (await iter.next()).value;
  expect(snapshot).toMatchObject({ kind: 'snapshot', seq: 3, data: { truncated: true, turnMessages: ['end'] } });
  stream.publish('message', 'after');
  expect((await iter.next()).value).toMatchObject({ kind: 'message', seq: 4, data: 'after' });
  stream.finish();
  expect((await iter.next()).done).toBe(true);
});

it('usage 带本会话已知 turnId 时归入该回合并作为信封 turnId，同 requestId 后到覆盖', () => persisted(async (database) => {
  const { f, s, emit } = await recordingFixture(database);
  try {
    f.script([{ kind: 'gate', id: 'hold' }]);
    await s.send(msg('one'));
    const turnId = s.state().turn!.turnId;
    const first = await emitEvent(s, emit, usageEvent(turnId, 'req-1', 10));
    expect(first).toMatchObject({ kind: 'usage', turnId, data: { requestId: 'req-1', turnId, input: 10 } });
    const corrected = await emitEvent(s, emit, usageEvent(turnId, 'req-1', 20));
    expect(corrected).toMatchObject({ kind: 'usage', turnId, data: { requestId: 'req-1', turnId, input: 20 } });
    expect(s.state().usage).toHaveLength(1);
    expect(s.state().usage[0]).toMatchObject({ requestId: 'req-1', turnId, input: 20 });
    const page = await s.history({ turns: 'all' });
    expect(turnUsage(page, turnId)).toMatchObject([{ requestId: 'req-1', turnId, input: 20 }]);
    expect(turnUsage(page, turnId)).toHaveLength(1);
  } finally {
    await s.close().catch(() => {});
    f.release('hold');
    await f.dispose();
  }
}));

it('跨回合迟到修正只更新原回合及历史页，不影响新回合', () => persisted(async (database) => {
  const { f, s, emit } = await recordingFixture(database);
  try {
    f.script([{ kind: 'gate', id: 'hold' }]);
    f.script([{ kind: 'gate', id: 'hold-2' }]);
    await s.send(msg('one'));
    const first = s.state().turn!.turnId;
    await emitEvent(s, emit, usageEvent(first, 'req-1', 10));
    expect(turnUsage(await s.history({ turns: 'all' }), first)).toMatchObject([
      { requestId: 'req-1', turnId: first, input: 10 },
    ]);
    await s.send(msg('two'));
    await s.interrupt();
    f.release('hold');
    await vi.waitFor(() => {
      const id = s.state().turn?.turnId;
      expect(id).toBeTruthy();
      expect(id).not.toBe(first);
    });
    const second = s.state().turn!.turnId;
    expect(s.state().turn?.turnId).toBe(second);
    await emitEvent(s, emit, usageEvent(second, 'req-current', 5));
    const late = await emitEvent(s, emit, usageEvent(first, 'req-1', 99));
    expect(late).toMatchObject({
      kind: 'usage', turnId: first, data: { requestId: 'req-1', turnId: first, input: 99 },
    });
    expect(s.state().usage).toHaveLength(1);
    expect(s.state().usage[0]).toMatchObject({ requestId: 'req-current', input: 5 });
    const page = await s.history({ turns: 'all' });
    expect(turnUsage(page, first)).toMatchObject([
      { requestId: 'req-1', turnId: first, input: 99 },
    ]);
    expect(turnUsage(page, first)).toHaveLength(1);
    expect(turnUsage(page, second)).toMatchObject([
      { requestId: 'req-current', input: 5 },
    ]);
    expect(turnUsage(page, second)).toHaveLength(1);
    await s.interrupt();
    f.release('hold-2');
    expect(s.state().lastTurn?.turnId).toBe(second);
    const older = await emitEvent(s, emit, usageEvent(first, 'req-1', 120));
    expect(older).toMatchObject({
      kind: 'usage', turnId: first, data: { requestId: 'req-1', turnId: first, input: 120 },
    });
    expect(s.state().usage).toMatchObject([{ requestId: 'req-current', input: 5 }]);
    const finalPage = await s.history({ turns: 'all' });
    expect(turnUsage(finalPage, first)).toMatchObject([
      { requestId: 'req-1', turnId: first, input: 120 },
    ]);
    expect(turnUsage(finalPage, second)).toMatchObject([
      { requestId: 'req-current', input: 5 },
    ]);
  } finally {
    await s.close().catch(() => {});
    f.release('hold');
    f.release('hold-2');
    await f.dispose();
  }
}));

it('usage 未带 turnId 时归当前回合，空闲时归刚结束回合', () => persisted(async (database) => {
  const { f, s, emit } = await recordingFixture(database);
  try {
    f.script([{ kind: 'gate', id: 'hold' }]);
    await s.send(msg('one'));
    const turnId = s.state().turn!.turnId;
    const active = await emitEvent(s, emit, usageEvent(undefined, 'req-active', 3));
    expect(active).toMatchObject({ kind: 'usage', turnId, data: { requestId: 'req-active' } });
    expect(active.data).not.toHaveProperty('turnId');
    expect(s.state().usage).toMatchObject([{ requestId: 'req-active', input: 3 }]);
    await s.interrupt();
    f.release('hold');
    expect(s.state().lastTurn?.turnId).toBe(turnId);
    const ended = await emitEvent(s, emit, usageEvent(undefined, 'req-ended', 4));
    expect(ended).toMatchObject({ kind: 'usage', turnId, data: { requestId: 'req-ended' } });
    expect(ended.data).not.toHaveProperty('turnId');
    expect(s.state().usage).toMatchObject([
      { requestId: 'req-active' }, { requestId: 'req-ended', input: 4 },
    ]);
    expect(turnUsage(await s.history({ turns: 'all' }), turnId)).toMatchObject([
      { requestId: 'req-active', input: 3 }, { requestId: 'req-ended', input: 4 },
    ]);
  } finally {
    await s.close().catch(() => {});
    f.release('hold');
    await f.dispose();
  }
}));

it('usage 给出非本会话 turnId 时按未给处理并回退，不抛错', () => persisted(async (database) => {
  const { f, s, emit } = await recordingFixture(database);
  try {
    f.script([{ kind: 'gate', id: 'hold' }]);
    await s.send(msg('one'));
    const turnId = s.state().turn!.turnId;
    const active = await emitEvent(s, emit, usageEvent('other-session-turn', 'req-1', 7));
    expect(active).toMatchObject({ kind: 'usage', turnId, data: { requestId: 'req-1', input: 7 } });
    expect(active.data).not.toHaveProperty('turnId');
    expect(s.state().usage).toHaveLength(1);
    expect(s.state().usage[0]).toMatchObject({ requestId: 'req-1', input: 7 });
    expect(s.state().usage[0]).not.toHaveProperty('turnId');
    await s.interrupt();
    f.release('hold');
    const ended = await emitEvent(s, emit, usageEvent('missing-turn', 'req-2', 8));
    expect(ended).toMatchObject({ kind: 'usage', turnId, data: { requestId: 'req-2', input: 8 } });
    expect(ended.data).not.toHaveProperty('turnId');
    const usage = turnUsage(await s.history({ turns: 'all' }), turnId);
    expect(usage).toMatchObject([
      { requestId: 'req-1', input: 7 }, { requestId: 'req-2', input: 8 },
    ]);
    expect(usage?.every((item) => item.turnId === undefined)).toBe(true);
  } finally {
    await s.close().catch(() => {});
    f.release('hold');
    await f.dispose();
  }
}));

it('临时会话跨回合迟到 usage 仍归首回合，不混入当前回合', () => persisted(async (database) => {
  const { f, s, emit } = await recordingFixture(database, true);
  try {
    f.script([{ kind: 'gate', id: 'hold-1' }]);
    f.script([{ kind: 'gate', id: 'hold-2' }]);
    f.script([{ kind: 'gate', id: 'hold-3' }]);
    const endTurn = async (hold: string) => {
      await s.interrupt();
      f.release(hold);
    };
    await s.send(msg('one'));
    const first = s.state().turn!.turnId;
    await emitEvent(s, emit, usageEvent(first, 'req-first', 10));
    await endTurn('hold-1');
    await s.send(msg('two'));
    const second = s.state().turn!.turnId;
    expect(second).not.toBe(first);
    await endTurn('hold-2');
    await s.send(msg('three'));
    const third = s.state().turn!.turnId;
    expect(third).not.toBe(second);
    const current = await emitEvent(s, emit, usageEvent(third, 'req-current', 5));
    expect(current).toMatchObject({ kind: 'usage', turnId: third, data: { requestId: 'req-current' } });
    const late = await emitEvent(s, emit, usageEvent(first, 'req-late', 99));
    expect(late).toMatchObject({
      kind: 'usage', turnId: first, data: { requestId: 'req-late', turnId: first, input: 99 },
    });
    expect(s.state().usage).toMatchObject([{ requestId: 'req-current', turnId: third, input: 5 }]);
    expect(s.state().usage).toHaveLength(1);
  } finally {
    await s.close().catch(() => {});
    f.release('hold-1');
    f.release('hold-2');
    f.release('hold-3');
    await f.dispose();
  }
}));

it('fork 复制被保留回合的 usage，不带入未复制回合的用量', () => persisted(async (database) => {
  const { f, s, emit } = await recordingFixture(database);
  try {
    f.script([{ kind: 'gate', id: 'hold-1' }]);
    await s.send(msg('one'));
    const first = s.state().turn!.turnId;
    await emitEvent(s, emit, usageEvent(first, 'req-1', 10));
    await emitEvent(s, emit, usageEvent(first, 'req-1', 12));
    await emitEvent(s, emit, usageEvent(first, 'req-2', 20));
    await s.interrupt();
    f.release('hold-1');
    f.script([{ kind: 'gate', id: 'hold-2' }]);
    await s.send(msg('two'));
    const second = s.state().turn!.turnId;
    expect(second).not.toBe(first);
    await emitEvent(s, emit, usageEvent(second, 'req-3', 30));
    await s.interrupt();
    f.release('hold-2');
    const source = await s.history({ turns: 'all' });
    expect(turnUsage(source, first)).toMatchObject([
      { requestId: 'req-1', turnId: first, input: 12 },
      { requestId: 'req-2', turnId: first, input: 20 },
    ]);
    expect(turnUsage(source, second)).toMatchObject([{ requestId: 'req-3', turnId: second, input: 30 }]);
    const fork = await s.invoke('fork', 'create', { messageId: 'two' }) as { sessionId: string };
    const child = await f.registry.session(fork.sessionId);
    const page = await child.history({ turns: 'all' });
    expect(page.turns?.map((turn) => turn.turnId)).toEqual([first]);
    expect(turnUsage(page, first)).toEqual(turnUsage(source, first));
    expect(turnUsage(page, second)).toBeUndefined();
    expect(usageRows(f.registry.store, fork.sessionId).map((row) => row.id)).toEqual(['req-1', 'req-2']);
    expect(turnUsage(await s.history({ turns: 'all' }), second)).toMatchObject([
      { requestId: 'req-3', turnId: second, input: 30 },
    ]);
  } finally {
    await s.close().catch(() => {});
    f.release('hold-1');
    f.release('hold-2');
    await f.dispose();
  }
}));

it.each([
  ['引擎没执行', false, 'TRANSPORT_LOST', 'kept'],
  ['引擎已执行', true, 'TRANSPORT_LOST', 'done'],
  ['查不清', undefined, 'TRANSPORT_LOST', 'open'],
  ['引擎明确拒绝', true, 'UNSUPPORTED', 'kept'],
] as const)('rewind 没等到结果，%s', (_name, rewound, code, expected) => persisted(async (database) => {
  const { f, s } = await recordingFixture(database);
  try {
    for (const id of ['one', 'two']) {
      f.script([{ kind: 'gate', id }]);
      await s.send(msg(id));
      await s.interrupt();
      f.release(id);
    }
    const live = (s as Session).live!;
    live.rewind = async () => { throw fault(code, '断开'); };
    live.rewound = async () => { if (rewound === undefined) throw fault('CONFLICT', '读不出来'); return rewound; };
    const turns = async () => (await s.history({ turns: 'all' })).turns?.length;
    const task = s.invoke('rewind', 'apply', { messageId: 'two' });
    if (expected === 'done') await task;
    else await expect(task).rejects.toMatchObject({ code });
    expect(await turns()).toBe(expected === 'done' ? 1 : 2);
    expect((s as Session).unsettledRewind).toBe(expected === 'open');
    if (expected !== 'open') return;
    // 之后查清了，按当时的结果补完
    live.rewound = async () => true;
    expect(await (s as Session).settleRewind()).toBeTruthy();
    expect(await turns()).toBe(1);
    expect((s as Session).unsettledRewind).toBe(false);
  } finally {
    await s.close().catch(() => {});
    await f.dispose();
  }
}));

it('rewind 删除被回退回合的 usage，保留回合的用量仍在历史页', () => persisted(async (database) => {
  const { f, s, emit } = await recordingFixture(database);
  try {
    f.script([{ kind: 'gate', id: 'hold-1' }]);
    await s.send(msg('one'));
    const first = s.state().turn!.turnId;
    await emitEvent(s, emit, usageEvent(first, 'req-1', 10));
    await s.interrupt();
    f.release('hold-1');
    f.script([{ kind: 'gate', id: 'hold-2' }]);
    await s.send(msg('r2'));
    const second = s.state().turn!.turnId;
    await emitEvent(s, emit, usageEvent(second, 'req-2', 20));
    await s.interrupt();
    f.release('hold-2');
    expect(usageRows(f.registry.store, s.sessionId).map((row) => row.t)).toEqual([first, second]);
    await s.invoke('rewind', 'apply', { messageId: 'r2' });
    expect(usageRows(f.registry.store, s.sessionId).map((row) => row.t)).toEqual([first]);
    const page = await s.history({ turns: 'all' });
    expect(page.turns?.map((turn) => turn.turnId)).toEqual([first]);
    expect(turnUsage(page, first)).toMatchObject([{ requestId: 'req-1', turnId: first, input: 10 }]);
    expect(turnUsage(page, second)).toBeUndefined();
  } finally {
    await s.close().catch(() => {});
    f.release('hold-1');
    f.release('hold-2');
    await f.dispose();
  }
}));

function nativeAdapter(entries: unknown[]) {
  const type = 'native-mock';
  const ref = { machine: 'local', type, accountId: 'a' };
  const native: NativeSessionRef = { kind: 'mock', id: 'native-1' };
  const views: { native: NativeSessionRef; cwd: string; q: HistoryQuery }[] = [];
  const pages: unknown[][] = [];
  const adapter: EngineAdapter = {
    type, label: '原生模拟', icon: 'test', history: 'native',
    capabilities: [...REQUIRED_CAPS, 'steer'].map((id) => ({ id, version: 1 })),
    async accounts() { return [{ ref, label: 'a', state: 'ready', isDefault: true }]; },
    async defaultAccount() { return 'a'; },
    async site() { return { home: tmpdir(), env: {}, mounts: [] }; },
    async guestInstall() { throw fault('UNSUPPORTED', '不安装测试驱动'); },
    nativeHistory: {
      async page(nativeRef, cwd, q) {
        views.push({ native: nativeRef, cwd, q });
        const pageEntries = structuredClone(entries);
        pages.push(pageEntries);
        return { version: 'native-v1', entries: pageEntries };
      },
      async toolDetail() { return null; },
      async remove() {},
    },
    async createDriver() {
      return {
        async probe() { return { available: true }; },
        async models() { return [{ id: 'one', label: 'one', efforts: [] }]; },
        async inventory() { return { tools: [], mcp: [] }; },
        async start(_spec, emit) {
          return {
            native,
            async prompt({ turnId, messages }) {
              emit({ kind: 'turn.start', data: { turnId, messageIds: messages.map((m) => m.messageId),
                startedBy: 'message', startedAt: Date.now() } });
            },
            async steer(message) {
              emit({ kind: 'steer.consumed', data: { messageId: message.messageId } });
            },
            async interrupt() {},
            async configure() { return {}; },
            async reply() { return { ok: true }; },
            async inventory() { return { tools: [], mcp: [] }; },
            async close() {},
          };
        },
        async release() {},
        async dispose() {},
      };
    },
  };
  return { adapter, registry: createHostTestRegistry([adapter]), views, pages };
}

it('原生历史按消息 ID 批量合并 prompt 与 steer 的元数据，无关条目保持不变', async () => {
  const entries = [
    { type: 'user', uuid: 'prompt-1', message: { role: 'user', content: '提问' } },
    { type: 'assistant', uuid: 'answer-1', message: { role: 'assistant', content: [{ type: 'text', text: '回答' }] } },
    { type: 'attachment', uuid: 'attach-1',
      attachment: { type: 'queued_command', commandMode: 'prompt', prompt: '插话', source_uuid: 'steer-1' } },
    { type: 'user', uuid: 'native-only', message: { role: 'user', content: '原生消息' } },
  ];
  const { adapter, registry, views } = nativeAdapter(entries);
  try {
    const s = await (await registry.get(adapter.type)).open({ cwd: tmpdir() });
    await s.send({ messageId: 'prompt-1', content: [{ type: 'text', text: '提问' }], meta: { ref: 'prompt' } });
    expect(await s.send({ messageId: 'steer-1', content: [{ type: 'text', text: '插话' }],
      mode: 'steer', meta: { ref: 'steer' } })).toMatchObject({ state: 'steered' });
    await s.close();

    const stored = registry.store.page(s.sessionId, { turns: 'all' }).entries as
      { uuid?: string; meta?: unknown }[];
    expect(stored.find((e) => e.uuid === 'prompt-1')?.meta).toEqual({ ref: 'prompt' });
    expect(stored.find((e) => e.uuid === 'steer-1')?.meta).toEqual({ ref: 'steer' });

    const batch = vi.spyOn(registry.store, 'messageMetas');
    const page = await s.history({ turns: 'all' });
    expect(batch).toHaveBeenCalledOnce();
    expect(batch.mock.calls[0][1]).toEqual(['prompt-1', 'steer-1', 'native-only']);
    expect(views).toEqual([{ native: { kind: 'mock', id: 'native-1' }, cwd: tmpdir(), q: { turns: 'all' } }]);
    expect(page).toMatchObject({ version: 'native-v1' });
    expect(page.entries).toEqual([
      { ...entries[0], meta: { ref: 'prompt' } },
      entries[1],
      { ...entries[2], meta: { ref: 'steer' } },
      entries[3],
    ]);
    expect(page.entries[3]).not.toHaveProperty('meta');
  } finally { await registry.dispose(); }
});

it('压缩插话只在原生历史投影还原原文，保留图片、原生缓存和未标记文本', async () => {
  const image = { type: 'image', source: 'fixture' };
  const entries = [
    { type: 'user', uuid: 'p', message: { role: 'user', content: [{ type: 'text', text: '内部提醒' }, image, { type: 'text', text: '原文' }] } },
    { type: 'attachment', attachment: { type: 'queued_command', source_uuid: 'q', prompt: '内部提醒\n插话' } },
    { type: 'user', uuid: 'other', message: { role: 'user', content: '内部提醒' } },
  ];
  const { adapter, registry } = nativeAdapter(entries);
  try {
    const s = await (await registry.get(adapter.type)).open({ cwd: tmpdir() });
    await s.send({ messageId: 'p', content: [{ type: 'text', text: '原文' }], meta: { displayText: '原文', compactDisplayOriginal: true } });
    await s.send({ messageId: 'q', mode: 'steer', content: [{ type: 'text', text: '插话' }], meta: { displayText: '插话', compactDisplayOriginal: true } });
    await s.close();
    const page = await s.history({ turns: 'all' });
    expect(page.entries[0]).toMatchObject({ message: { content: [{ type: 'text', text: '原文' }, image] } });
    expect(page.entries[1]).toMatchObject({ attachment: { prompt: '插话' } });
    expect(page.entries[2]).toEqual(entries[2]);
    expect(entries[0].message?.content).toHaveLength(3);
    expect(entries[1].attachment?.prompt).toBe('内部提醒\n插话');
  } finally { await registry.dispose(); }
});

it('原生历史合并元数据时未命中条目保持原对象身份', async () => {
  const entries = [
    { type: 'user', uuid: 'prompt-1', message: { role: 'user', content: '提问' } },
    { type: 'assistant', uuid: 'answer-1', message: { role: 'assistant', content: [{ type: 'text', text: '回答' }] } },
    { type: 'user', uuid: 'native-only', message: { role: 'user', content: '原生消息' } },
  ];
  const { adapter, registry, pages } = nativeAdapter(entries);
  try {
    const s = await (await registry.get(adapter.type)).open({ cwd: tmpdir() });
    await s.send({ messageId: 'prompt-1', content: [{ type: 'text', text: '提问' }], meta: { ref: 'prompt' } });
    await s.close();
    const page = await s.history({ turns: 'all' });
    expect(pages).toHaveLength(1);
    const raw = pages[0];
    expect(page.entries?.[0]).toMatchObject({ meta: { ref: 'prompt' } });
    expect(page.entries?.[0]).not.toBe(raw[0]);
    expect(page.entries?.[1]).toBe(raw[1]);
    expect(page.entries?.[2]).toBe(raw[2]);
  } finally { await registry.dispose(); }
});

it('会话信息区分缺省与显式空 resources，并在冷读与重启后保留', async () => {
  await persisted(async (database) => {
    let missingId = '';
    let emptyId = '';
    let explicitId = '';
    const f = fixture(true, { database });
    try {
      const engine = await f.registry.get(f.type);
      const missing = await engine.open({ cwd: f.cwd });
      const empty = await engine.open({ cwd: f.cwd, resources: {} });
      const explicit = await engine.open({ cwd: f.cwd, resources: { tools: { disable: ['Read'] } } });
      missingId = missing.sessionId;
      emptyId = empty.sessionId;
      explicitId = explicit.sessionId;
      expect(await missing.info()).not.toHaveProperty('resources');
      expect((await empty.info()).resources).toEqual({});
      expect((await explicit.info()).resources).toEqual({ tools: { disable: ['Read'] } });
      const live = await f.registry.sessions();
      expect(live.find(i => i.sessionId === missingId)).not.toHaveProperty('resources');
      expect(live.find(i => i.sessionId === emptyId)?.resources).toEqual({});
      expect(live.find(i => i.sessionId === explicitId)?.resources).toEqual({ tools: { disable: ['Read'] } });
    } finally { await f.dispose(); }
    const g = fixture(true, { database });
    try {
      expect(await (await g.registry.session(missingId)).info()).not.toHaveProperty('resources');
      expect((await (await g.registry.session(emptyId)).info()).resources).toEqual({});
      expect((await (await g.registry.session(explicitId)).info()).resources)
        .toEqual({ tools: { disable: ['Read'] } });
      const cold = await g.registry.sessions();
      expect(cold.find(i => i.sessionId === missingId)).not.toHaveProperty('resources');
      expect(cold.find(i => i.sessionId === emptyId)?.resources).toEqual({});
      expect(cold.find(i => i.sessionId === explicitId)?.resources).toEqual({ tools: { disable: ['Read'] } });
    } finally { await g.dispose(); }
  });
});

it('engine.mcp 优先调用解析器合并清单，未提供时回退驱动上报', async () => {
  const resources = createTestResources();
  const base = resources.mcp!;
  const calls: { accountId: string; seen: string[] }[] = [];
  resources.mcp = async (r, seen) => {
    calls.push({ accountId: r.accountId, seen: (seen?.mcp ?? []).map(m => m.name) });
    return [...await base(r, seen), { name: 'merged', source: 'session', state: 'connected', toolIds: [] }];
  };
  const f = fixture(true, { resources });
  try {
    const listed = await (await f.registry.get(f.type)).mcp({ cwd: f.cwd });
    expect(listed.map(m => m.name)).toEqual(expect.arrayContaining(['demo', 'merged']));
    expect(calls).toEqual([{ accountId: 'a', seen: ['demo'] }]);
  } finally { await f.dispose(); }
  const fallbackResources = createTestResources();
  delete fallbackResources.mcp;
  const g = fixture(true, { resources: fallbackResources });
  try {
    const listed = await (await g.registry.get(g.type)).mcp({ cwd: g.cwd });
    expect(listed.map(m => m.name)).toEqual(['demo']);
  } finally { await g.dispose(); }
});

describe('压缩看门狗', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const compaction = (phase: 'running' | 'done' | 'failed', trigger: 'manual' | 'auto' = 'manual') =>
    ({ kind: 'compaction' as const, data: { phase, trigger } });

  async function flush() {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  }

  async function eventsOf(s: Session) {
    const target = s.stream.seq;
    const events: EngineEvent[] = [];
    if (!target) return events;
    for await (const event of s.events({ epoch: s.stream.epoch, seq: 0 })) {
      if (event.kind === 'snapshot') break;
      events.push(event);
      if (event.seq >= target) break;
    }
    return events;
  }

  async function compactions(s: Session) {
    return (await eventsOf(s)).flatMap(event => event.kind === 'compaction' ? [event.data] : []);
  }

  it('压缩 running 后未满 10 分钟不触发，满 10 分钟只触发一次并中断当前回合', () => persisted(async (database) => {
    const { f, s, emit } = await recordingFixture(database);
    try {
      f.script([{ kind: 'gate', id: 'hold' }]);
      await s.send(msg('one'));
      const turnId = s.state().turn!.turnId;
      emit(compaction('running'));
      vi.advanceTimersByTime(COMPACT_TIMEOUT_MS / 2);
      emit(compaction('running'));
      vi.advanceTimersByTime(COMPACT_TIMEOUT_MS / 2 - 1_000);
      await flush();
      expect(s.state().compaction?.phase).toBe('running');
      expect(s.state().turn?.turnId).toBe(turnId);
      expect((await compactions(s)).map(c => c.phase)).toEqual(['running', 'running']);

      vi.advanceTimersByTime(1_000);
      await flush();
      expect(s.state().compaction).toMatchObject({
        phase: 'failed', trigger: 'manual', error: { code: 'TIMEOUT', message: '压缩超时' },
      });
      expect(s.state().turn).toBeNull();
      expect(s.state().lastTurn).toMatchObject({ turnId, outcome: 'interrupted' });
      const failed = (await compactions(s)).filter(c => c.phase === 'failed');
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({ trigger: 'manual', error: { code: 'TIMEOUT', message: '压缩超时' } });

      vi.advanceTimersByTime(COMPACT_TIMEOUT_MS * 2);
      await flush();
      expect((await compactions(s)).filter(c => c.phase === 'failed')).toHaveLength(1);
      expect((await eventsOf(s)).filter(event => event.kind === 'turn.end')).toHaveLength(1);
    } finally {
      await s.close().catch(() => {});
      f.release('hold');
      await f.dispose();
    }
  }));

  it('只有累计正文严格增长续时，超时后的迟到正文不重开压缩', () => persisted(async database => {
    const { f, s, emit } = await recordingFixture(database);
    const progress = (progressBytes: number) => emit({ kind: 'compaction', data: { phase: 'running', trigger: 'manual', progressBytes } });
    try {
      f.script([{ kind: 'gate', id: 'hold' }]);
      await s.send(msg('one'));
      emit(compaction('running'));
      vi.advanceTimersByTime(COMPACT_TIMEOUT_MS - 1);
      progress(6);
      expect(s.state().compaction?.progressBytes).toBe(6);
      vi.advanceTimersByTime(COMPACT_TIMEOUT_MS - 1);
      for (const bytes of [6, 2, 6, -1, 7.5, Infinity, NaN]) progress(bytes);
      expect(s.state().compaction).toMatchObject({ phase: 'running', progressBytes: 6 });
      vi.advanceTimersByTime(1);
      progress(12);
      await flush();
      expect(s.state().compaction?.error?.code).toBe('TIMEOUT');
    } finally {
      await s.close().catch(() => {});
      f.release('hold');
      await f.dispose();
    }
  }));

  it('done 与 failed 清除压缩计时，不再触发超时', () => persisted(async (database) => {
    const { f, s, emit } = await recordingFixture(database);
    try {
      f.script([{ kind: 'gate', id: 'hold' }]);
      await s.send(msg('one'));
      const turnId = s.state().turn!.turnId;

      emit(compaction('running'));
      vi.advanceTimersByTime(60_000);
      emit({ kind: 'compaction', data: { phase: 'done', trigger: 'manual', afterTokens: 4 } });
      expect(s.state().compaction).toMatchObject({ phase: 'done', afterTokens: 4 });
      vi.advanceTimersByTime(COMPACT_TIMEOUT_MS * 2);
      await flush();
      expect(s.state().compaction?.phase).toBe('done');
      expect(s.state().turn?.turnId).toBe(turnId);
      expect((await compactions(s)).some(c => c.error?.code === 'TIMEOUT')).toBe(false);

      emit(compaction('running'));
      vi.advanceTimersByTime(60_000);
      emit({ kind: 'compaction', data: {
        phase: 'failed', trigger: 'manual', error: fault('INTERNAL', '驱动失败').error,
      } });
      expect(s.state().compaction).toMatchObject({ phase: 'failed', error: { code: 'INTERNAL', message: '驱动失败' } });
      vi.advanceTimersByTime(COMPACT_TIMEOUT_MS * 2);
      await flush();
      expect(s.state().compaction).toMatchObject({
        phase: 'failed', error: { code: 'INTERNAL', message: '驱动失败' },
      });
      expect(s.state().turn?.turnId).toBe(turnId);
      expect((await compactions(s)).some(c => c.error?.code === 'TIMEOUT')).toBe(false);
    } finally {
      await s.close().catch(() => {});
      f.release('hold');
      await f.dispose();
    }
  }));

  it('超时后的迟到终态被丢弃，状态保持 failed，新的 running 重新计时', () => persisted(async (database) => {
    const { f, s, emit } = await recordingFixture(database);
    try {
      f.script([{ kind: 'gate', id: 'hold' }]);
      await s.send(msg('one'));
      const turnId = s.state().turn!.turnId;
      emit(compaction('running'));
      vi.advanceTimersByTime(COMPACT_TIMEOUT_MS);
      await flush();
      expect(s.state().compaction).toMatchObject({
        phase: 'failed', trigger: 'manual', error: { code: 'TIMEOUT', message: '压缩超时' },
      });
      expect(s.state().lastTurn).toMatchObject({ turnId, outcome: 'interrupted' });

      emit(compaction('done'));
      expect(s.state().compaction).toMatchObject({
        phase: 'failed', trigger: 'manual', error: { code: 'TIMEOUT', message: '压缩超时' },
      });
      expect((await compactions(s)).map(c => c.phase)).toEqual(['running', 'failed']);

      emit(compaction('running', 'auto'));
      expect(s.state().compaction).toMatchObject({ phase: 'running', trigger: 'auto' });
      vi.advanceTimersByTime(COMPACT_TIMEOUT_MS - 1);
      await flush();
      expect(s.state().compaction?.phase).toBe('running');
      vi.advanceTimersByTime(1);
      await flush();
      expect(s.state().compaction).toMatchObject({
        phase: 'failed', trigger: 'auto', error: { code: 'TIMEOUT', message: '压缩超时' },
      });
      expect(s.state().turn).toBeNull();
      expect(s.state().lastTurn).toMatchObject({ turnId, outcome: 'interrupted' });

      emit({ kind: 'compaction', data: {
        phase: 'failed', trigger: 'auto', error: fault('INTERNAL', '迟到失败').error,
      } });
      expect(s.state().compaction).toMatchObject({
        phase: 'failed', trigger: 'auto', error: { code: 'TIMEOUT', message: '压缩超时' },
      });
      expect((await compactions(s)).map(c => c.phase)).toEqual(['running', 'failed', 'running', 'failed']);
    } finally {
      await s.close().catch(() => {});
      f.release('hold');
      await f.dispose();
    }
  }));

  it.each(['auto', 'manual'] as const)('手动超时后 %s 压缩启动，旧终态不能清除新计时器或结算用量', trigger => persisted(async database => {
    const { f, s, emit } = await recordingFixture(database);
    const old = trigger === 'manual' ? 'old' : undefined;
    try {
      emit({ ...compaction('running'), operationId: old });
      vi.advanceTimersByTime(COMPACT_TIMEOUT_MS);
      emit({ ...compaction('running', trigger), operationId: trigger === 'manual' ? 'new' : undefined });
      vi.advanceTimersByTime(COMPACT_TIMEOUT_MS - 1);
      emit({ kind: 'compaction', operationId: old, data: { trigger: 'manual', phase: 'done', afterTokens: 33 } });
      expect(s.state().context?.usedTokens).not.toBe(33);
      expect(s.state().compaction).toMatchObject({ trigger, phase: 'running' });
      vi.advanceTimersByTime(1);
      expect(s.state().compaction).toMatchObject({ trigger, phase: 'failed', error: { code: 'TIMEOUT' } });
      expect((await compactions(s)).map(c => c.phase)).toEqual(['running', 'failed', 'running', 'failed']);
    } finally {
      await s.close().catch(() => {});
      await f.dispose();
    }
  }));

  it('超时前回合已切换时只发布 failed，不中断当前回合', () => persisted(async (database) => {
    const { f, s, emit } = await recordingFixture(database);
    try {
      f.script([{ kind: 'gate', id: 'hold-1' }]);
      f.script([{ kind: 'gate', id: 'hold-2' }]);
      await s.send(msg('one'));
      const first = s.state().turn!.turnId;
      emit(compaction('running'));
      await s.send(msg('two'));
      await s.interrupt();
      await flush();
      const second = s.state().turn?.turnId;
      expect(second).toBeTruthy();
      expect(second).not.toBe(first);

      vi.advanceTimersByTime(COMPACT_TIMEOUT_MS);
      await flush();
      expect(s.state().compaction).toMatchObject({
        phase: 'failed', trigger: 'manual', error: { code: 'TIMEOUT', message: '压缩超时' },
      });
      expect(s.state().turn?.turnId).toBe(second);
      expect(s.state().lastTurn).toMatchObject({ turnId: first, outcome: 'interrupted' });
      expect((await eventsOf(s)).filter(event => event.kind === 'turn.end')).toHaveLength(1);
    } finally {
      await s.interrupt().catch(() => {});
      f.release('hold-1');
      f.release('hold-2');
      await s.close().catch(() => {});
      await f.dispose();
    }
  }));

  it('回合结束不清除压缩计时，无当前回合时超时只发布 failed', () => persisted(async (database) => {
    const { f, s, emit } = await recordingFixture(database);
    try {
      f.script([{ kind: 'gate', id: 'hold' }]);
      await s.send(msg('one'));
      const turnId = s.state().turn!.turnId;
      emit(compaction('running'));
      await s.interrupt();
      await flush();
      expect(s.state().turn).toBeNull();

      vi.advanceTimersByTime(COMPACT_TIMEOUT_MS);
      await flush();
      expect(s.state().compaction).toMatchObject({
        phase: 'failed', trigger: 'manual', error: { code: 'TIMEOUT', message: '压缩超时' },
      });
      expect(s.state().lastTurn).toMatchObject({ turnId, outcome: 'interrupted' });
      expect((await eventsOf(s)).filter(event => event.kind === 'turn.end')).toHaveLength(1);
    } finally {
      await s.close().catch(() => {});
      f.release('hold');
      await f.dispose();
    }
  }));

  it('stop 与 close 清除压缩计时，之后不再触发', () => persisted(async (database) => {
    const stopped = await recordingFixture(database);
    try {
      stopped.f.script([{ kind: 'gate', id: 'hold' }]);
      await stopped.s.send(msg('one'));
      stopped.emit(compaction('running'));
      await stopped.s.stop();
      vi.advanceTimersByTime(COMPACT_TIMEOUT_MS * 2);
      await flush();
      expect(stopped.s.state().compaction?.phase).toBe('running');
      expect((await compactions(stopped.s)).filter(c => c.phase === 'failed')).toHaveLength(0);
    } finally {
      stopped.f.release('hold');
      await stopped.s.close().catch(() => {});
      await stopped.f.dispose();
    }

    const closed = await recordingFixture(database);
    try {
      closed.f.script([{ kind: 'gate', id: 'hold' }]);
      await closed.s.send(msg('one'));
      closed.emit(compaction('running'));
      await closed.s.close();
      vi.advanceTimersByTime(COMPACT_TIMEOUT_MS * 2);
      await flush();
      expect(closed.s.state().compaction?.phase).toBe('running');
      expect((await compactions(closed.s)).filter(c => c.phase === 'failed')).toHaveLength(0);
    } finally {
      closed.f.release('hold');
      await closed.f.dispose();
    }
  }));

  it('超时中断当前回合后继续调度排队消息', () => persisted(async (database) => {
    const { f, s, emit } = await recordingFixture(database);
    try {
      f.script([{ kind: 'gate', id: 'hold-1' }]);
      f.script([{ kind: 'gate', id: 'hold-2' }]);
      await s.send(msg('one'));
      const first = s.state().turn!.turnId;
      await s.send(msg('two'));
      expect(s.state().queue.map(q => q.messageId)).toEqual(['two']);
      emit(compaction('running'));
      vi.advanceTimersByTime(COMPACT_TIMEOUT_MS);
      await flush();

      expect(s.state().compaction).toMatchObject({
        phase: 'failed', trigger: 'manual', error: { code: 'TIMEOUT', message: '压缩超时' },
      });
      expect(s.state().lastTurn).toMatchObject({ turnId: first, outcome: 'interrupted' });
      const second = s.state().turn?.turnId;
      expect(second).toBeTruthy();
      expect(second).not.toBe(first);
      expect(s.state().queue).toEqual([]);
      expect(f.lastRequest()?.messages.map(m => m.messageId)).toEqual(['two']);
    } finally {
      await s.interrupt().catch(() => {});
      f.release('hold-1');
      f.release('hold-2');
      await s.close().catch(() => {});
      await f.dispose();
    }
  }));

  it('驱动直接 exit 清除压缩计时，之后不再触发', () => persisted(async (database) => {
    const { f, s, emit } = await recordingFixture(database);
    try {
      f.script([{ kind: 'gate', id: 'hold' }]);
      await s.send(msg('one'));
      const interrupt = vi.spyOn(s.live!, 'interrupt');
      emit(compaction('running'));
      emit({ kind: 'exit', data: { reason: 'closed' } });
      expect(s.state().turn).toBeNull();

      vi.advanceTimersByTime(COMPACT_TIMEOUT_MS);
      await flush();
      expect(s.state().compaction?.phase).toBe('running');
      expect((await compactions(s)).filter(c => c.phase === 'failed')).toHaveLength(0);
      expect(interrupt).not.toHaveBeenCalled();
    } finally {
      f.release('hold');
      await s.close().catch(() => {});
      await f.dispose();
    }
  }));

  it('invalidate 清除压缩计时，之后不再触发', () => persisted(async (database) => {
    const { f, s, emit } = await recordingFixture(database);
    try {
      f.script([{ kind: 'gate', id: 'hold' }]);
      await s.send(msg('one'));
      const interrupt = vi.spyOn(s.live!, 'interrupt');
      emit(compaction('running'));
      s.invalidate();

      vi.advanceTimersByTime(COMPACT_TIMEOUT_MS);
      await flush();
      expect(s.current.compaction?.phase).toBe('running');
      expect(interrupt).not.toHaveBeenCalled();
    } finally {
      f.release('hold');
      await s.close().catch(() => {});
      await f.dispose();
    }
  }));
});

it('Session.configure 普通保存只写一次，不触发占用或账号查询', () => persisted(async (database) => {
  const f = fixture(true, { database });
  try {
    const engine = await f.registry.get(f.type);
    const s = await engine.open({ cwd: f.cwd });
    const before = s.record.revision;
    const saveSpy = vi.spyOn(f.registry.store, 'save');
    const accountsSpy = vi.spyOn(f.adapter, 'accounts');
    const prepareSpy = vi.spyOn(f.registry.placement, 'prepare');
    const driverSpy = vi.spyOn(f.registry.placement, 'driver');
    const gateSpy = vi.spyOn(f.registry.gate, 'enter');

    const res = await s.configure({ title: '新标题' });
    expect(res.revision).toBe(before + 1);
    expect(res.fields.title).toEqual({ effective: 'now' });
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(accountsSpy).not.toHaveBeenCalled();
    expect(prepareSpy).not.toHaveBeenCalled();
    expect(driverSpy).not.toHaveBeenCalled();
    expect(gateSpy).not.toHaveBeenCalled();
  } finally {
    await f.dispose();
  }
}));
