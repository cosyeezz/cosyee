import { PLAN_APPROVED_NOTE } from '../../claude/notices.js';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import type { EngineMessage, EngineQueueItem, StopInfo } from '@cosyee/shared';
import type { DriverSession } from '../contract.js';
import type { MainRetryActions } from '../host/engineAvailability.js';
import { MainRuntime } from '../host/mainRuntime.js';
import { Store } from '../runtime/store.js';
import { fixture } from '../runtime/fake-adapter.js';
import { seedBlockedHead } from '../testing/blockedHead.js';
import type { InternalJob, JobCtx } from '../../scheduler/index.js';
import { EngineSocketBridge, type BridgeMsg } from './bridge.js';
import { MainSessions } from './main.js';
import { Recovery } from './recovery.js';
import { StopStore } from './stops.js';

const file = () => join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
const msg = (messageId: string): EngineMessage => ({ messageId, content: [{ type: 'text', text: messageId }] });

it.each(['unqueue', 'sendNow'])('恢复批次等待开轮时 %s 不能抢走第二条 q2，整批只交付一次', async operation => {
  const database = file();
  const old = fixture(true, { database });
  try {
    const s = await (await old.registry.get(old.type)).open({ sessionId: 's', cwd: old.cwd });
    old.script([{ kind: 'gate', id: 'hold' }]);
    await s.send(msg('first'));
    for (const id of ['q1', 'q2']) expect(await s.send(msg(id))).toEqual({ state: 'queued' });
  } finally { await old.dispose(); old.release('hold'); }

  const f = fixture(true, { database });
  const { registry } = f;
  const { store } = registry;
  const stops = new StopStore(store);
  const mains = new MainSessions(registry, undefined, stops);
  const scheduled: (() => Promise<void>)[] = [];
  const recovery = new Recovery({
    store, stops, markUnread: vi.fn(), canResume: () => true,
    async resume(id) { await mains.resume(id); return registry.session(id); },
    schedule(_id, _delay, run) { scheduled.push(run); return () => {}; },
  });
  try {
    const session = await registry.session('s');
    const { driver } = await registry.placement.driver(session.record.account);
    const start = driver.start;
    let deliver!: () => Promise<void>;
    driver.start = async (spec, emit) => {
      const live = await start(spec, emit);
      // 接收整批后延迟开轮，控制命令在 pending.batch 仍有效时进入。
      return { ...live, async prompt(turn) { deliver = () => live.prompt(turn); } };
    };
    recovery.start();
    expect(scheduled).toHaveLength(1);
    await scheduled[0]();
    expect(session.busy).toBe(true);
    expect(session.state().turn).toBeNull();
    const pending = store.pending('s');
    expect(pending.map(q => q.messageId)).toEqual(['q1', 'q2']);
    if (operation === 'unqueue') expect(await session.unqueue('q2')).toBe(false);
    else await expect(session.sendNow('q2')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(session.state().queue).toEqual(pending);
    expect(store.pending('s')).toEqual(pending);
    expect(f.requests).toHaveLength(0);

    await deliver();
    await nextTurn();
    expect(f.requests).toMatchObject([{ messages: [
      { source: 'system' }, { messageId: 'q1' }, { messageId: 'q2' },
    ] }]);
    expect(session.state().queue).toEqual([]);
    expect(store.pending('s')).toEqual([]);
    expect((await session.history({ turns: 'all' })).entries).toMatchObject([
      { uuid: 'first' }, { source: 'system', uuid: expect.any(String) }, { uuid: 'q1' }, { uuid: 'q2' },
    ]);
    for (const id of ['q1', 'q2']) expect(await session.send(msg(id))).toEqual({ state: 'duplicate' });
  } finally { await recovery.dispose(); await mains.dispose(); await f.dispose(); }
});

async function leaveTwoRequests(database: string) {
  const f = fixture(true, { database });
  try {
    const s = await (await f.registry.get(f.type)).open({ sessionId: 's', cwd: f.cwd });
    const { driver } = await f.registry.placement.driver(s.record.account);
    const start = driver.start;
    // 同一轮驱动可以并存多条待答。用正常 request 事件建立快照，不直接写库。
    driver.start = (spec, emit) => start(spec, event => {
      if (event.kind !== 'request') return emit(event);
      emit({ kind: 'request', data: { kind: 'question', requestId: 'A', at: 1,
        questions: [{ question: '继续吗？', options: [] }] } });
      emit({ kind: 'request', data: { ...event.data, requestId: 'B' } });
    });
    f.script([{ kind: 'plan', plan: '计划 B' }]);
    await s.send(msg('first'));
    expect(s.state().requests.map(r => r.requestId)).toEqual(['A', 'B']);
  } finally { await f.dispose(); }
}

it.each(['批准 B', '普通消息仿冒 reply-B 和 meta'])('冷启动同时保留 A、B，%s 时逐个确认关闭原因', async action => {
  const database = file();
  await leaveTwoRequests(database);
  const f = fixture(true, { database });
  const approved = vi.fn();
  const closed: unknown[] = [];
  const mains = new MainSessions(f.registry, () => ({
    onApproved: approved,
    onEvent(event) { if (event.kind === 'request.closed') closed.push(event.data); },
  }));
  try {
    const main = await mains.resume('s');
    await nextTurn();
    expect(main.cards.list()).toMatchObject([
      { kind: 'question', id: 'A', stale: true }, { kind: 'plan', id: 'B', stale: true },
    ]);
    const approve = action === '批准 B';
    if (approve) expect(await main.cards.reply('B', { kind: 'approve' })).toEqual({ ok: true });
    else expect(await main.send({ ...msg('reply-B'), meta: { requestId: 'B' } })).toMatchObject({ state: 'started' });
    await nextTurn();
    expect(await main.cards.reply('B', { kind: 'approve' })).toEqual({ ok: false, reason: 'stale' });
    expect(closed).toEqual([
      { requestId: 'A', reason: 'cancelled' }, { requestId: 'B', reason: approve ? 'answered' : 'cancelled' },
    ]);
    expect(approved.mock.calls).toEqual(approve ? [['B', false]] : []);
    expect(f.requests).toMatchObject([{ messages: [
      { messageId: 'reply-B', content: [{ type: 'text', text: approve ? PLAN_APPROVED_NOTE : 'reply-B' }] },
    ] }]);
    expect(main.session.state().requests).toEqual([]);
    expect(main.state.requests).toEqual([]);
    expect(main.cards.list()).toEqual([]);
    expect(f.registry.store.get('s')?.requests).toEqual([]);
    expect(f.registry.store.pending('s')).toEqual([]);
    expect([...f.registry.store.inflight()]).toEqual([]);
  } finally { await mains.dispose(); await f.dispose(); }
});

it.each(['new-1', 'reply-B'])('实际受理 %s 后回滚，关库重开保留两张旧卡，只续后续成功开轮一次', async id => {
  const database = file();
  await leaveTwoRequests(database);
  const approved = vi.fn();
  const closed: unknown[] = [];
  const f = fixture(true, { database });
  const mains = new MainSessions(f.registry, () => ({
    onApproved: approved,
    onEvent(e) { if (e.kind === 'request.closed') closed.push(e.data); },
  }));
  const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(database);
  const original = f.registry.store.get('s')?.requests;
  const previous = [...f.registry.store.inflight()];
  try {
    const main = await mains.resume('s');
    await nextTurn();
    const cards = main.cards.list();
    db.exec(`CREATE TRIGGER reject_clear BEFORE UPDATE OF data ON sessions
      WHEN OLD.id='s' AND json_array_length(OLD.data,'$.requests') > 0
        AND json_array_length(NEW.data,'$.requests') = 0
      BEGIN SELECT RAISE(ABORT,'私密账号和路径'); END;`);
    if (id === 'reply-B') {
      expect(await main.cards.reply('B', { kind: 'approve' })).toEqual({ ok: false, reason: 'invalid' });
    } else expect(await main.send(msg(id))).toMatchObject({ state: 'started' });
    await nextTurn();
    expect(main.state.error).toMatchObject({ code: 'INTERNAL' });
    expect(main.state.error?.message).not.toContain('私密');
    expect(main.cards.list()).toEqual(cards);
    expect(main.state.requests).toEqual(main.session.state().requests);
    expect(closed).toEqual([]);
    expect(approved).not.toHaveBeenCalled();
    expect(f.requests).toMatchObject([{ messages: [{ messageId: id }] }]);
    db.exec('DROP TRIGGER reject_clear');
  } finally { db.close(); await mains.dispose(); await f.dispose(); }

  let newTurn: string | undefined;
  for (const phase of ['回滚后', '新轮停机后', '续接完成后']) {
    const next = fixture(true, { database });
    const { registry } = next;
    const { store } = registry;
    const stops = new StopStore(store);
    const sessions = new MainSessions(registry, undefined, stops);
    const jobs: (() => Promise<void>)[] = [];
    const recovery = new Recovery({
      store, stops, markUnread: vi.fn(), canResume: () => true,
      async resume(key) { await sessions.resume(key); return registry.session(key); },
      schedule(_key, _delay, run) { jobs.push(run); return () => {}; },
    });
    try {
      const main = await sessions.resume('s');
      await nextTurn();
      recovery.start();
      expect(store.pending('s')).toEqual([]);
      expect(await main.send(msg(id))).toEqual({ state: 'duplicate' });
      expect(jobs).toHaveLength(phase === '新轮停机后' ? 1 : 0);
      if (phase === '回滚后') {
        expect(store.get('s')?.requests).toEqual(original);
        expect([...store.inflight()]).toEqual(previous);
        expect(main.cards.list().map(c => c.id)).toEqual(['A', 'B']);
        next.script([{ kind: 'gate', id: 'hold' }]);
        const result = await main.send(msg('new-2'));
        newTurn = result.turnId;
        expect(result.state).toBe('started');
        expect(store.get('s')?.requests).toEqual([]);
        expect(next.requests).toMatchObject([{ messages: [{ messageId: 'new-2' }] }]);
      } else if (phase === '新轮停机后') {
        expect([...store.inflight()]).toEqual([{ sessionId: 's', turnId: newTurn, tool: false }]);
        await jobs[0]();
        expect(next.requests).toMatchObject([{ messages: [{ source: 'system' }] }]);
        expect([...store.inflight()]).toEqual([]);
      } else {
        expect(next.requests).toEqual([]);
        expect([...store.inflight()]).toEqual([]);
        expect((await main.session.history({ turns: 'all' })).entries).toMatchObject([
          { uuid: 'first' }, { uuid: 'new-2' }, { source: 'system' },
        ]);
      }
    } finally { await recovery.dispose(); await sessions.dispose(); await next.dispose(); next.release('hold'); }
  }
});

const now = 4_000_000_000_000;
const waiting: StopInfo = {
  kind: 'rate_limit', account: 'a', state: 'waiting', attempts: 2, at: now - 200, retryAt: now - 100, reason: '限流',
};
const retrying: StopInfo = { ...waiting, state: 'retrying', attempts: 3, at: now };
const retryText = '【自动重试】上一次请求因额度用尽中断，请从中断处继续，不要重复已完成的步骤。';
const journal = JSON.stringify({ reason: '限流' });
const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');

function seed(f: ReturnType<typeof fixture>, sessionId = 's') {
  const account = { type: f.type, machine: f.registry.machine, accountId: 'a' };
  f.registry.store.save({ sessionId, kind: 'chat', account, cwd: f.cwd, model: 'one',
    revision: 0, createdAt: 1, lastActiveAt: 1 });
}

it('未发送的普通 retrying 恢复 waiting，已预留的重试和中断只提示未读且不吞新轮', async () => {
  const database = file();
  const f = fixture(true, { database });
  const db = new DatabaseSync(database);
  const { store } = f.registry;
  const head: EngineQueueItem = { ...msg('head'), mode: 'queue', source: 'system', at: now };
  try {
    for (const id of ['unsent', 'sent', 'interrupted']) seed(f, id);
    store.writeStop('unsent', retrying, now);
    store.writeStop('sent', retrying, now);
    const token = store.readStopRow('sent')!.identity.token!;
    expect(store.receipts.reserve('sent', 'retry', [head], 'prompt', { origin: { kind: 'retry', token } }))
      .toMatchObject({ ids: ['head'] });
    db.exec("INSERT INTO inflight(s,t) VALUES('interrupted','old')");
    expect(store.receipts.reserve('interrupted', 'resume', [head], 'prompt',
      { origin: { kind: 'interrupted', turnId: 'old' } })).toMatchObject({ ids: ['head'] });
    const peer = new Store(database);
    try {
      const stops = new StopStore(peer, { now: () => now });
      expect(stops.get('unsent')).toEqual({ ...retrying, state: 'waiting' });
      expect(stops.get('sent')?.state).not.toBe('waiting');
      expect(peer.receipts.retryState('sent', token)).toBe('reserved');
      expect(peer.receipts.retryState('sent', null)).toBeUndefined();
      const markUnread = vi.fn(), schedule = vi.fn(() => () => {});
      const recovery = new Recovery({ store: peer, stops, markUnread, schedule, now: () => now,
        canResume: () => true, resume: id => f.registry.session(id) });
      try {
        recovery.start();
        await nextTurn();
        expect(markUnread.mock.calls.map(([id]) => id).sort()).toEqual(['interrupted', 'sent']);
        expect(schedule).not.toHaveBeenCalled();
        expect(stops.listDue(now).map(row => row.sessionId)).toEqual(['unsent']);
        expect(stops.get('sent')).toMatchObject({ account: 'a', attempts: 3 });
        expect(stops.get('interrupted')).toMatchObject({ kind: 'interrupted', state: 'stopped',
          reason: '消息是否已送达尚未确认，请选择重发或放弃。' });
        expect([...store.inflight()]).toEqual([]);
        db.exec("INSERT INTO inflight(s,t) VALUES('interrupted','new')");
        expect(stops.markUnconfirmed('interrupted', 'resume', 'old')).toBe(false);
        expect(stops.markUnconfirmed('interrupted', 'resume', 'new')).toBe(false);
        expect(store.hasInflight('interrupted', 'new')).toBe(true);
        expect(store.receipts.hasPending('interrupted', 'resume', 'old')).toBe(true);
        expect(f.requests).toEqual([]);
      } finally { await recovery.dispose(); }
    } finally { peer.close(); }
  } finally { db.close(); await f.dispose(); }
});

// 只暂缓假驱动的开轮回执。重试准入、投递和恢复仍由本机宿主处理。
async function retryHost(database: string, fresh: boolean, observe?: (f: ReturnType<typeof fixture>) => void,
    switching?: { stop: StopInfo; actions: MainRetryActions }) {
  const f = fixture(true, { database });
  observe?.(f);
  const { registry } = f;
  const { store } = registry;
  const markUnread = vi.fn(), onError = vi.fn();
  const runtime = new MainRuntime({
    registry, now: () => now, markUnread, onError, optionsFor: () => ({ onError }),
    ...(switching && { retryActions: switching.actions }),
    scheduler: { register: vi.fn(), unregister: vi.fn(), upsertKeyed: vi.fn() },
    canResume: () => true, schedule: vi.fn(() => () => {}), stopDelivery: vi.fn(),
    shuttingDown: () => false, draining: () => false, holding: () => false,
    hasBackground: () => false, hasRunningDelegateJobs: () => false,
    isQuotaCompactActive: () => false, isHostCompacting: () => false,
  });
  try {
    if (fresh) { seed(f); runtime.stops.set('s', switching?.stop ?? waiting); }
    await runtime.start();
    const main = await runtime.mains.resume('s');
    const session = await registry.session('s');
    const { driver } = await registry.placement.driver(session.record.account);
    const start = driver.start.bind(driver);
    const prompts: Parameters<DriverSession['prompt']>[0][] = [];
    let deliver!: () => Promise<void>;
    driver.start = async (spec, emit) => {
      const live = await start(spec, emit);
      return { ...live, async prompt(request) {
        prompts.push(request);
        deliver = () => live.prompt(request);
      } };
    };
    await nextTurn();
    return { runtime, main, store, session, prompts, markUnread, onError, requests: f.requests,
      async confirm() { await deliver(); await nextTurn(); } };
  } catch (error) { await runtime.dispose(); throw error; }
}

it('系统重试受理未开轮的副本重启不复投，原库匹配开轮后只结算一次', async () => {
  const database = file(), snapshot = file();
  const h = await retryHost(database, true);
  const db = new DatabaseSync(database);
  let attempt: string, token: string, messageId: string;
  try {
    const before = h.store.readStopRow('s')!.identity.token;
    expect(await h.main.retry(true)).toBe(true);
    expect(h.prompts).toHaveLength(1);
    messageId = h.prompts[0]!.messages[0]!.messageId;
    const message = { messageId, source: 'system', content: [{ type: 'text', text: retryText }] };
    expect(h.prompts[0]!.messages).toEqual([message]);
    token = h.store.readStopRow('s')!.identity.token!;
    expect(token).not.toBe(before);
    expect(messageId).not.toBe(token);
    expect(h.store.receipts.retryState('s', before)).toBeUndefined();
    expect(h.store.receipts.retryState('s', token)).toBe('reserved');
    expect(h.store.receipts.blocked('s')).toMatchObject([{ item: message }]);
    attempt = h.store.receipts.blocked('s')[0]!.attempt;
    expect([...h.store.inflight()]).toEqual([]);
    db.prepare('VACUUM INTO ?').run(snapshot);
    await h.confirm();
    expect(h.requests).toMatchObject([{ messages: [message] }]);
    expect(h.store.hasTurn('s', h.prompts[0]!.turnId)).toBe(true);
    expect(h.store.receipts.retryState('s', token)).toBe('confirmed');
    expect(h.store.receipts.blocked('s')).toEqual([]);
    expect(h.store.readStopRow('s')).toBeUndefined();
    expect(h.onError).not.toHaveBeenCalled();
  } finally { db.close(); await h.runtime.dispose(); }
  const cold = await retryHost(snapshot, false);
  try {
    expect(cold.markUnread.mock.calls).toEqual([['s']]);
    expect(cold.store.receipts.retryState('s', token)).toBe('reserved');
    expect(cold.store.receipts.systemHead('s', attempt)).toBe(messageId);
    expect(await cold.main.retry(true)).toBe(false);
    expect(await cold.main.retry()).toBe(false);
    await cold.session.registry.mailbox.wakeHead('s');
    expect(cold.store.receipts.blocked('s')).toMatchObject([{ attempt, item: { messageId,
      source: 'system', content: [{ type: 'text', text: retryText }] } }]);
    expect(cold.prompts).toEqual([]);
    expect(cold.requests).toEqual([]);
    expect(cold.onError).not.toHaveBeenCalled();
  } finally { await cold.runtime.dispose(); }
});

it('额度日志先落库、停卡前重开，同值换代后旧日志和停卡身份都不能代清', async () => {
  const database = file();
  const f = fixture(true, { database });
  try {
    seed(f);
    expect(f.registry.store.writeQuotaJournal('s', journal, null)).toBeTruthy();
    expect(f.registry.store.readStopRow('s')).toBeUndefined();
  } finally { await f.dispose(); }
  const store = new Store(database), peer = new Store(database);
  try {
    const stops = new StopStore(store, { now: () => now });
    const old = store.readQuotaRow('s')!;
    expect(old.value).toBe(journal);
    expect(stops.get('s')).toBeNull();
    const current = peer.writeQuotaJournal('s', journal, old.identity);
    expect(current).toBeTruthy();
    expect(current).not.toEqual(old.identity);
    expect(store.clearQuotaJournal('s', journal, old.identity)).toBe(false);
    expect(store.writeQuotaJournal('s', journal, old.identity)).toBe(false);
    expect(stops.setIfCurrent('s', waiting, undefined, undefined, null)).toBe(true);
    const card = store.readStopRow('s')!;
    expect(store.clearQuotaJournal('s', journal, card.identity)).toBe(false);
    expect(store.deleteStop('s', old.identity)).toBe(false);
    expect(peer.readQuotaRow('s')).toEqual({ value: journal, identity: current });
    expect(peer.readStopRow('s')).toEqual(card);
    expect(peer.clearQuotaJournal('s', journal, store.readQuotaRow('s')!.identity)).toBe(true);
    expect(store.readQuotaRow('s')).toBeUndefined();
    expect(store.readStopRow('s')).toEqual(card);
    expect(store.receipts.pendingSessions()).toEqual([]);
  } finally { peer.close(); store.close(); }
});

it('停卡和日志同值换代后旧重试不得发出；受理开轮后清卡失败也不退回待投', async () => {
  const database = file();
  const h = await retryHost(database, true);
  const peer = new Store(database);
  const db = new DatabaseSync(database);
  let token: string, id: string;
  try {
    peer.writeQuotaJournal('s', journal);
    const old = peer.readQuotaRow('s')!;
    const rewrite = vi.fn(() => {
      peer.writeQuotaJournal('s', journal, old.identity);
      return peer.writeStop('s', peer.readStop('s'), now);
    });
    const off = h.runtime.stops.onChange(rewrite, 's');
    try { expect(await h.main.retry(true)).toBe(false); } finally { off(); }
    expect(rewrite).toHaveBeenCalledOnce();
    expect(rewrite).toHaveReturnedWith(peer.readStopRow('s')!.identity);
    expect(peer.readStop('s')).toEqual(retrying);
    expect(h.prompts).toEqual([]);
    expect(h.store.clearQuotaJournal('s', journal, old.identity)).toBe(false);
    const current = peer.readQuotaRow('s')!;
    expect(current.identity).not.toEqual(old.identity);
    h.runtime.stops.set('s', waiting);
    expect(await h.main.retry(true)).toBe(true);
    expect(h.prompts).toHaveLength(1);
    id = h.prompts[0]!.messages[0]!.messageId;
    token = peer.readStopRow('s')!.identity.token!;
    expect(peer.receipts.retryState('s', token)).toBe('reserved');
    db.exec("CREATE TRIGGER fail_clear BEFORE DELETE ON stops BEGIN SELECT RAISE(ABORT,'clear failed'); END");
    await h.confirm();
    expect(h.onError).toHaveBeenCalled();
    expect(h.requests).toMatchObject([{ messages: [{ messageId: id, content: [{ text: retryText }] }] }]);
    expect(peer.receipts.retryState('s', token)).toBe('confirmed');
    expect(peer.readStop('s')).toEqual(retrying);
    expect(peer.readQuotaRow('s')).toEqual(current);
    db.exec('DROP TRIGGER fail_clear');
  } finally { db.close(); peer.close(); await h.runtime.dispose(); }
  const cold = await retryHost(database, false);
  try {
    expect(cold.store.receipts.retryState('s', token)).toBe('confirmed');
    expect(cold.store.seen('s', id)).toBe(true);
    expect(cold.runtime.stops.listDue(now)).toEqual([]);
    expect(await cold.main.retry(true)).toBe(false);
    expect(cold.prompts).toEqual([]);
    expect(cold.requests).toEqual([]);
  } finally { await cold.runtime.dispose(); }
});

it.each(['先订阅', '先轮询', '首轮挂起再轮询', '普通中断', '暂存中断'])('重开文件库，订阅与轮询不抢恢复：%s', async order => {
  const database = file();
  const interrupted = order.endsWith('中断');
  const messages: EngineMessage[] = [{ ...msg('old-1'), source: 'user' }, { ...msg('old-2'), source: 'user',
    content: [{ type: 'text', text: '第二条' }, { type: 'file', path: '/work/a.txt' }] }];
  const items: EngineQueueItem[] = messages.map((m, i) => ({ ...m, mode: 'queue', at: i + 1,
    ...(order === '暂存中断' && !i && { state: 'held', heldReason: 'restart' }) }));
  const old = fixture(true, { database });
  try {
    seed(old);
    const { store } = old.registry;
    store.start('s', { turnId: 'old', startedBy: 'message', startedAt: 1, messageIds: ['m'] });
    for (const q of items) store.enqueue('s', q);
    if (!interrupted) new StopStore(store).set('s', waiting);
  } finally { await old.dispose(); }
  const f = fixture(true, { database });
  const { registry } = f;
  const { store } = registry;
  const markUnread = vi.fn(), onChange = vi.fn(), onError = vi.fn();
  let release!: () => void, resume!: () => Promise<void>;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const canResume = vi.fn(async () => { await gate; return true; });
  const jobs = new Map<string, InternalJob>();
  const poll = () => jobs.get('engine.retryPoll')!.run({} as JobCtx);
  const runtime = new MainRuntime({ registry, canResume, now: () => now, markUnread, onChange, onError,
    scheduler: { register(job) { jobs.set(job.id, job); }, unregister: vi.fn(), upsertKeyed: vi.fn() },
    schedule: (_, __, run) => { resume = async () => { await run(); }; return () => {}; }, stopDelivery: vi.fn(),
    shuttingDown: () => false, draining: () => false, holding: () => false, hasBackground: () => false,
    hasRunningDelegateJobs: () => false, isQuotaCompactActive: () => false, isHostCompacting: () => false });
  const bridge = new EngineSocketBridge(runtime.mains);
  const frames: BridgeMsg[] = [];
  const page = { send(frame: BridgeMsg) { frames.push(frame); } };
  const subscribe = (client = page) => bridge.handle(client, { t: 'subscribe', sessionId: 's' });
  try {
    await runtime.start();
    if (!interrupted) {
      expect(markUnread).toHaveBeenCalledWith('s');
      expect(resume).toBeUndefined();
      expect([...store.inflight()]).toEqual([]);
    }
    if (order === '先轮询') {
      for (let n = 0; n < 3; n++) await poll();
      expect(runtime.mains.peek('s')).toBeUndefined();
    }
    await Promise.all([subscribe(), subscribe(), subscribe({ ...page })]);
    await nextTurn();
    expect(canResume).not.toHaveBeenCalled();
    expect(f.requests).toEqual([]);
    expect(store.pending('s')).toEqual(items);
    if (interrupted) {
      const work = resume();
      try {
        await subscribe(); await poll(); await nextTurn();
        expect(canResume).toHaveBeenCalledOnce();
        expect(f.requests).toEqual([]);
      } finally { release(); await work; }
    } else {
      if (order === '首轮挂起再轮询') f.script([{ kind: 'gate', id: 'first' }]);
      await poll();
      expect(f.requests).toEqual([]);
      const session = await registry.session('s');
      await session.sendNow('old-1');
      if (order === '首轮挂起再轮询') {
        await poll(); await subscribe(); await nextTurn();
        expect(f.requests.map(r => r.messages)).toEqual([[messages[0]]]);
        expect(store.pending('s').map(q => q.messageId)).toEqual(['old-2']);
        expect([...store.inflight()]).toHaveLength(1);
        expect(runtime.stops.get('s')).toBeNull();
        f.release('first');
      }
    }
    await nextTurn();
    for (let n = 0; n < 3; n++) await poll();
    await subscribe(); await nextTurn();
    if (interrupted) {
      expect(f.requests).toHaveLength(1);
      expect(f.lastRequest()?.messages).toMatchObject([
        { source: 'system', content: [{ text: expect.stringContaining('服务已重启') }] }, ...messages]);
    } else {
      expect(f.requests.map(r => r.messages)).toEqual(messages.map(m => [m]));
      expect(onChange.mock.calls).toEqual([['s', null]]);
      expect(frames.filter(frame => frame.t === 'queue').map(frame => frame.items.map(q => q.id)))
        .toEqual(expect.arrayContaining([['old-1', 'old-2'], ['old-2'], []]));
    }
    expect(store.pending('s')).toEqual([]);
    expect([...store.inflight()]).toEqual([]);
    expect(onError).not.toHaveBeenCalled();
  } finally { release(); f.release('first'); bridge.dispose(); await runtime.dispose(); }
});

it('领用旧队列后另一连接换号、改目录或同值换停卡令牌，兑现前失效不得跨身份发送', async () => {
  for (const change of ['account', 'cwd', 'token', 'unchanged']) {
    const database = file();
    const f = fixture(true, { database });
    const { registry } = f;
    const { store } = registry;
    const peer = new Store(database);
    const stops = new StopStore(store);
    const mains = new MainSessions(registry, undefined, stops);

    try {
      const item: EngineQueueItem = { ...msg('old-queue'), at: now, mode: 'queue' };
      try {
        seed(f);
        store.enqueue('s', item);
        const blocked = seedBlockedHead(store, 's');
        stops.set('s', waiting);
        const old = store.readStopRow('s')!;
        const main = await mains.resume('s');
        const record = peer.get('s')!;
        const { driver } = await registry.placement.driver(record.account);
        const started = vi.spyOn(driver, 'start');
        const session = await registry.session('s');
        expect(main.session).toBe(session);
        expect(await registry.mailbox.resolve('s', blocked, 'discard')).toEqual({ ok: true });
        await nextTurn();
        expect(started).not.toHaveBeenCalled();
        const permit = registry.mailbox.recoveryPermit('s', () => registry.isCurrent(session) ? session : undefined)!;
        if (change === 'account') peer.save({ ...record, account: { ...record.account, accountId: 'b' } });
        if (change === 'cwd') peer.save({ ...record, cwd: '/other' });
        const saved = peer.get('s');
        if (change === 'token') peer.writeStop('s', waiting, now, old.identity);
        expect(permit()).toBe(change === 'unchanged');
        if (change === 'unchanged') await session.warm();
        await nextTurn();
        expect(started).toHaveBeenCalledTimes(change === 'unchanged' ? 1 : 0);
        if (change === 'unchanged') {
          expect(f.requests).toMatchObject([{ messages: [msg('old-queue')] }]);
          expect(peer.pending('s')).toEqual([]);
        } else {
          expect(f.requests).toEqual([]);
          if (change === 'account') expect(saved).toMatchObject({ account: { accountId: 'b' } });
          if (change === 'cwd') expect(saved).toMatchObject({ cwd: '/other' });
          if (change === 'account') expect(peer.get('s')!.account.accountId).toBe('b');
          if (change === 'cwd') expect(peer.get('s')!.cwd).toBe('/other');
          if (change === 'token') expect(peer.readStopRow('s')!.identity).not.toEqual(old.identity);
          expect(peer.readStop('s')).toEqual(waiting);
          expect(f.requests).toEqual([]);
          expect(peer.pending('s')).toEqual([item]);
          expect(peer.receipts.blocked('s')).toEqual([]);
        }
      } finally {
        await mains.dispose();
      }
      if (change !== 'unchanged') {
        expect(f.requests).toEqual([]);
        if (change === 'account') expect(peer.get('s')!.account.accountId).toBe('b');
        if (change === 'cwd') expect(peer.get('s')!.cwd).toBe('/other');
        expect(peer.readStop('s')).toEqual(waiting);
        expect(peer.pending('s')).toEqual([item]);
        expect(peer.receipts.blocked('s')).toEqual([]);
      }
    } finally {
      try { peer.close(); } finally { await f.dispose(); }
    }

    if (change === 'account') {
      const cold = fixture(true, { database });
      const coldStore = cold.registry.store;
      const coldMains = new MainSessions(cold.registry, undefined, new StopStore(coldStore));
      try {
        const main = await coldMains.resume('s');
        const session = await cold.registry.session('s');
        expect(main.session).toBe(session);
        const account = { type: cold.type, machine: cold.registry.machine, accountId: 'b' };
        expect(main.binding.info.account).toEqual(account);
        expect(session.record.account).toEqual(account);
        await session.engine.account(account);
        const item: EngineQueueItem = { ...msg('old-queue'), at: now, mode: 'queue' };
        expect(main.stop).toEqual(waiting);
        expect(coldStore.readStop('s')).toEqual(waiting);
        expect(coldStore.pending('s')).toEqual([item]);
        expect(coldStore.receipts.blocked('s')).toEqual([]);
        expect(session.current.queue).toMatchObject([msg('old-queue')]);

        await cold.registry.mailbox.wakeHead('s');
        await nextTurn();
        expect(cold.requests).toHaveLength(0);
        expect(session.current.queue).toMatchObject([msg('old-queue')]);
        await cold.registry.mailbox.wakeHead('s');
        await nextTurn();
        expect(cold.requests).toHaveLength(0);
        expect(session.current.queue).toMatchObject([msg('old-queue')]);
        const copied = structuredClone(session.current.queue[0]!.content);
        expect(copied).toEqual([{ type: 'text', text: 'old-queue' }]);
        expect(coldStore.get('s')!.account).toEqual(account);
        expect(coldStore.readStop('s')).toEqual(waiting);
        expect(coldStore.pending('s')).toEqual([item]);
        expect(coldStore.receipts.blocked('s')).toEqual([]);
      } finally {
        try { await coldMains.dispose(); } finally { await cold.dispose(); }
      }
    }
  }
});

it('手动重试等待期间换号，旧请求可见失效，原卡可继续重试', async () => {
  for (const change of ['busy', 'cwd', 'account']) {
    let f!: ReturnType<typeof fixture>;
    const accounts: string[] = [];
    const h = await retryHost(file(), true, source => {
      f = source;
      const create = f.adapter.createDriver;
      f.adapter.createDriver = async ctx => {
        const driver = await create(ctx);
        const start = driver.start;
        driver.start = async (spec, emit) => {
          const live = await start(spec, emit);
          if (change === 'cwd') {
            const session = f.registry.peekLocal('s')!;
            session.record.cwd = '/other';
            f.registry.store.save(session.record);
          }
          const prompt = live.prompt;
          live.prompt = async request => {
            accounts.push(spec.account.accountId);
            await prompt(request);
          };
          return live;
        };
        return driver;
      };
    });
    const { main, session, runtime, store } = h;
    const notices: unknown[] = [], changes: (StopInfo | null)[] = [];
    const tokens: (string | null)[] = [];
    const off = runtime.stops.onChange(() => {
      changes.push(runtime.stops.get('s') ?? null);
      const row = store.readStopRow('s');
      if (row) tokens.push(row.identity.token);
    }, 's');
    f.registry.options.onEvent = (id, event) => {
      if (event.kind === 'notice') notices.push({ id, message: event.data.message,
        stop: main.stop, saved: store.readStop('s'), busy: session.busy });
    };
    try {
      if (change === 'busy') {
        await main.send(msg('pending'));
        expect(h.prompts).toHaveLength(1);
        expect(await main.retry(false)).toBe(false);
        expect(changes).toEqual([]);
        expect(notices).toEqual([]);
        continue;
      }
      if (change === 'cwd') {
        expect(await main.retry(false)).toBe(false);
        expect(store.get('s')!.cwd).toBe('/other');
        expect(changes).toEqual([retrying, waiting]);
        expect(notices).toEqual([]);
        expect(h.prompts).toEqual([]);
        expect(h.requests).toEqual([]);
        continue;
      }

      const before = store.readStopRow('s')!.identity.token;
      const b = { ...session.record.account, accountId: 'b' };
      const list = f.adapter.accounts;
      let entered!: () => void, release!: () => void;
      const checking = new Promise<void>(resolve => { entered = resolve; });
      const hold = new Promise<void>(resolve => { release = resolve; });
      const lookup = vi.spyOn(f.adapter, 'accounts').mockImplementationOnce(async () => {
        entered();
        await hold;
        return list();
      });
      // configure 先占住串行入口，手动重试仍按点击时的 a 写入 retrying。
      const switching = session.configure({ account: b });
      await checking;
      const old = main.retry(false);
      try {
        expect(store.get('s')!.account.accountId).toBe('a');
        expect(changes).toEqual([retrying]);
        expect(tokens).toEqual([expect.any(String)]);
        expect(tokens[0]).not.toBe(before);
        expect(notices).toEqual([]);
      } finally { release(); lookup.mockRestore(); }
      const [, sent] = await Promise.all([switching, old]);
      await nextTurn();
      expect(sent).toBe(false);
      expect(main.session).toBe(session);
      expect(f.registry.peekLocal('s')).toBe(session);
      expect(store.get('s')!.account).toEqual(b);
      expect(main.binding.info.account).toEqual(b);
      expect(main.stop).toStrictEqual(waiting);
      expect(store.readStop('s')).toStrictEqual(waiting);
      expect(changes).toEqual([retrying, waiting]);
      expect(tokens[1]).toEqual(expect.any(String));
      expect(tokens[1]).not.toBe(tokens[0]);
      expect(store.receipts.retryState('s', tokens[0]!)).toBeUndefined();
      expect(store.receipts.blocked('s')).toEqual([]);
      expect(h.prompts).toEqual([]);
      expect(h.requests).toEqual([]);
      const expected = [{ id: 's', message: '等待期间换了账号，这次重试没有执行，可重新重试',
        stop: waiting, saved: waiting, busy: false }];
      expect(notices).toEqual(expected);

      expect(await main.retry(false)).toBe(true);
      if (h.prompts.length) await h.confirm();
      await nextTurn();
      expect(accounts).toEqual(['b']);
      expect(h.requests).toHaveLength(1);
      expect(h.requests[0]!.messages).toEqual([{ messageId: expect.any(String), source: 'system',
        content: [{ type: 'text', text: '【重试】上一次请求因额度用尽中断，请从中断处继续，不要重复已完成的步骤。' }] }]);
      expect(tokens[2]).toEqual(expect.any(String));
      expect(tokens[2]).not.toBe(tokens[1]);
      expect(store.receipts.retryState('s', tokens[2]!)).toBe('confirmed');
      expect(store.readStopRow('s')).toBeUndefined();
      expect(changes).toEqual([retrying, waiting, retrying, null]);
      expect(notices).toEqual(expected);
      expect(h.onError).not.toHaveBeenCalled();
    } finally { off(); await runtime.dispose(); }
  }
});

it('到点换号期间手动重试不抢原卡，只有恢复就绪才用新账号继续一次', async () => {
  for (const restored of [true, false]) {
    const stop: StopInfo = { ...waiting, onReset: 'switch', suggest: { account: 'b', remainPct: 80 } };
    let f!: ReturnType<typeof fixture>;
    const accounts: string[] = [], notices: unknown[] = [];
    const switches: string[] = [], rebounds: boolean[] = [], originals: (string | null)[] = [];
    const h = await retryHost(file(), true, source => {
      f = source;
      const create = f.adapter.createDriver;
      f.adapter.createDriver = async ctx => {
        const driver = await create(ctx);
        const start = driver.start;
        driver.start = async (spec, emit) => {
          const live = await start(spec, emit);
          const prompt = live.prompt;
          live.prompt = async request => {
            accounts.push(spec.account.accountId);
            await prompt(request);
          };
          return live;
        };
        return driver;
      };
    }, { stop, actions: {
      directory: () => ({ loaded: true, engines: new Map([[f.type, 'registered' as const]]) }),
      binding(id) {
        const session = f.registry.peekLocal(id);
        if (session) return { instance: session, account: session.record.account, cwd: session.record.cwd };
      },
      accounts(from) {
        const ref = { ...from, accountId: 'b' };
        return [{ account: { ref, state: 'ready' }, isApi: false,
          quota: { account: ref, windows: [{ id: 'w', label: '正常', usedPercent: 20 }] } }];
      },
      defaultConfig: () => ({ model: 'one', effort: 'low' }), validateChoice: () => ({ ok: true }),
      validateCompact: () => ({ ok: true, models: 'mapped' }), handoffSession: vi.fn(), compact: vi.fn(),
      async switchSessionAccount(id, target, config, guard) {
        const session = await f.registry.session(id);
        if (!guard.current()) return { ok: false as const, error: '原卡已失效' };
        switches.push(target);
        await session.configure({ account: { ...session.record.account, accountId: target },
          model: config.model, effort: config.effort });
        originals.push(f.registry.store.readStopRow(id)!.identity.token);
        const rebound = guard.rebound();
        rebounds.push(rebound);
        if (!rebound) return { ok: false as const, error: '换号后绑定已失效' };
        return { ok: true as const, continuation: { configured: true, restored, hasPrompt: false } };
      },
    } });
    const { runtime, main, session, store } = h;
    const changes: (StopInfo | null)[] = [], tokens: (string | null)[] = [];
    const off = runtime.stops.onChange(() => {
      changes.push(runtime.stops.get('s') ?? null);
      const row = store.readStopRow('s');
      if (row) tokens.push(row.identity.token);
    }, 's');
    f.registry.options.onEvent = (_, event) => {
      if (event.kind === 'notice') notices.push(event.data.message);
    };
    try {
      const before = store.readStopRow('s')!.identity.token;
      expect(before).toEqual(expect.any(String));
      const b = { ...session.record.account, accountId: 'b' };
      const dispatch = async () => { await runtime.actions!.onReset.switch('s', stop); };
      let entered!: () => void, release!: () => void;
      const checking = new Promise<void>(resolve => { entered = resolve; });
      const hold = new Promise<void>(resolve => { release = resolve; });
      const list = f.adapter.accounts;
      const lookup = vi.spyOn(f.adapter, 'accounts').mockImplementationOnce(async () => {
        entered();
        await hold;
        return list();
      });
      const switching = dispatch();
      let manual: Promise<boolean> | undefined, duplicate: Promise<void> | undefined;
      try {
        // 调度提前退出也要结束等待；人工请求在 configure 查号期间同步尝试占卡。
        await Promise.race([checking, switching]);
        expect(lookup).toHaveBeenCalledOnce();
        expect(switches).toEqual(['b']);
        manual = main.retry(false);
        expect(changes).toEqual([]);
        expect(store.readStopRow('s')!.identity.token).toBe(before);
        expect(main.stop).toStrictEqual(stop);
        expect(store.get('s')!.account.accountId).toBe('a');
        expect(h.prompts).toEqual([]);
        expect(h.requests).toEqual([]);
        expect(notices).toEqual([]);
        duplicate = dispatch();
      } finally {
        release();
        lookup.mockRestore();
        await Promise.all([switching, manual, duplicate]);
      }
      expect(await manual).toBe(false);
      expect(originals).toEqual([before]);
      expect(rebounds).toEqual([true]);
      expect(main.session).toBe(session);
      expect(store.get('s')!.account).toEqual(b);
      expect(h.prompts.length).toBeLessThanOrEqual(1);
      if (h.prompts.length) await h.confirm();
      await nextTurn();
      await dispatch();
      await nextTurn();
      expect(switches).toEqual(['b']);
      expect(notices).toEqual(restored ? ['已换号并继续'] : []);
      expect(accounts).toEqual(restored ? ['b'] : []);
      expect(h.requests).toHaveLength(restored ? 1 : 0);
      expect(store.receipts.retryState('s', before)).toBeUndefined();
      expect(store.receipts.blocked('s')).toEqual([]);
      expect(store.pending('s')).toEqual([]);
      expect(h.onError).not.toHaveBeenCalled();
      if (!restored) {
        expect(h.prompts).toEqual([]);
        expect(changes).toEqual([expect.objectContaining({ state: 'stopped' })]);
        expect(store.readStop('s')).toEqual(main.stop);
        continue;
      }
      expect(changes).toEqual([{ ...stop, attempts: 3, state: 'retrying', at: now }, null]);
      expect(tokens).toEqual([expect.any(String)]);
      expect(tokens[0]).not.toBe(before);
      expect(store.receipts.retryState('s', tokens[0]!)).toBe('confirmed');
      expect(store.readStopRow('s')).toBeUndefined();
      expect(main.stop).toBeNull();
      const { messages } = h.requests[0]!;
      expect(messages).toEqual([{ messageId: expect.any(String), source: 'system',
        content: [{ type: 'text', text: '【重试】上一次请求因额度用尽中断，请从中断处继续，不要重复已完成的步骤。' }] }]);
      expect((await session.history({ turns: 'all' })).entries).toMatchObject([
        { uuid: messages[0]!.messageId, source: 'system' },
      ]);
    } finally { off(); await runtime.dispose(); }
  }
});
