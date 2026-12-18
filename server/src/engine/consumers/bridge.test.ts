import { afterEach, expect, it, vi } from 'vitest';
import type { EngineEvent, ServerMsg } from '@cosyee/shared';
import { fault } from '../contract.js';
import { createMockFixture } from '../testing/mock-engine.js';
import { EngineSocketBridge, type BridgeClient, type BridgeMsg } from './bridge.js';
import { MainSessions, type MainOptions } from './main.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function tick(ms = 15) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function waitFor<T>(check: () => T | undefined | false, ms = 1500): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = check();
    if (value) return value;
    await tick(2);
  }
  throw new Error('等待桥接消息超时');
}

type Msg = BridgeMsg & Record<string, any>;
const eventType = (m: Msg) => (m.e as { type?: string } | undefined)?.type;

function client() {
  const frames: Msg[] = [];
  const c: BridgeClient = { send: (msg) => { frames.push(msg as Msg); } };
  return { c, frames };
}

async function setup(options?: MainOptions | (() => MainOptions)) {
  const f = createMockFixture();
  const sessions = new MainSessions(f.registry,
    typeof options === 'function' ? options : () => options ?? {});
  const bridge = new EngineSocketBridge(sessions, { defaultType: f.type });
  cleanups.push(async () => { bridge.dispose(); await sessions.dispose(); await f.dispose(); });
  const main = await sessions.open({ type: f.type, cwd: f.cwd, sessionId: 's1' });
  return { f, sessions, bridge, main };
}

it('订阅先发兼容快照，事件帧带连续 epoch/seq 游标；发送者自动加入订阅', async () => {
  const { f, bridge, main } = await setup();
  const { c, frames } = client();
  bridge.addClient(c);
  await bridge.handle(c, { t: 'subscribe', sessionId: main.id });
  const status = await waitFor(() => frames.find((m) => m.t === 'status'));
  expect(status).toMatchObject({ status: 'idle', epoch: expect.any(String), seq: 0 });
  for (const kind of ['stop', 'queue', 'prompts', 'delegates', 'browser_cards', 'vault_cards', 'settings']) {
    expect(frames.some((m) => m.t === kind)).toBe(true);
  }
  f.script([{ kind: 'text', text: '回答' }, { kind: 'end' }]);
  await bridge.handle(c, {
    t: 'send', sessionId: main.id, cwd: f.cwd, isNew: false, text: '你好', id: 'u1',
    config: { model: 'small', effort: 'low' },
  });
  const assistant = await waitFor(() => frames.find((m) => m.t === 'event' && eventType(m) === 'assistant'));
  expect(assistant.epoch).toBe(status.epoch);
  expect(assistant.seq).toBeGreaterThan(0);
  const user = frames.find((m) => m.t === 'event' && eventType(m) === 'cosyee_user');
  expect(user?.e).toMatchObject({ id: 'u1', text: '你好' });
  const stamped = frames.filter((m) => m.epoch !== undefined && m.seq !== undefined);
  const seqs = stamped.map((m) => m.seq);
  expect(seqs).toEqual([...seqs].sort((a, b) => (a ?? 0) - (b ?? 0)));
  expect(await waitFor(() => frames.find((m) => m.t === 'status' && m.status === 'idle' && m.seq! > 0))).toBeTruthy();

  // 未订阅的客户端 send 也自动订阅并收到事件
  f.script([{ kind: 'text', text: '自动' }, { kind: 'end' }]);
  const auto = client();
  await bridge.handle(auto.c, {
    t: 'send', sessionId: main.id, cwd: f.cwd, isNew: false, text: '再来',
    config: { model: 'small', effort: 'low' },
  });
  await waitFor(() => auto.frames.find((m) => m.t === 'event' && eventType(m) === 'assistant'));
  expect(auto.frames.find((m) => m.t === 'event' && eventType(m) === 'cosyee_user')?.e)
    .toMatchObject({ text: '再来', id: expect.any(String) });
});

it('status 从快照到增量只变错误码也发帧，相同错误码仍去重', async () => {
  const { bridge, main } = await setup();
  const { c, frames } = client();
  vi.spyOn(main.session, 'events').mockImplementationOnce(async function* (): AsyncGenerator<EngineEvent> {
    const base = { v: 1 as const, sessionId: main.id, epoch: 'e', ts: 1 };
    const status = (code: string) => ({ status: 'idle' as const, error: fault(code, '失败').error });
    yield { ...base, seq: 0, kind: 'snapshot', data: {
      state: { ...main.session.state(), ...status('TIMEOUT') }, turnMessages: [],
    } };
    yield { ...base, seq: 1, kind: 'status', data: status('TIMEOUT') };
    yield { ...base, seq: 2, kind: 'status', data: status('INTERNAL') };
    yield { ...base, seq: 3, kind: 'status', data: status('INTERNAL') };
    yield { ...base, seq: 4, kind: 'status', data: status('CANCELLED') };
    yield { ...base, seq: 5, kind: 'status', data: { status: 'running' } };
  });
  await bridge.handle(c, { t: 'subscribe', sessionId: main.id });
  await waitFor(() => frames.find((m) => m.t === 'status' && m.seq === 5));
  expect(frames.filter((m) => m.t === 'status').map((m) => m.seq)).toEqual([0, 2, 4, 5]);
});

it('有效游标只补发后续事件；失效游标先发快照', async () => {
  const { f, bridge, main } = await setup();
  const first = client();
  await bridge.handle(first.c, { t: 'subscribe', sessionId: main.id });
  const snap = await waitFor(() => first.frames.find((m) => m.t === 'status'));
  f.script([{ kind: 'text', text: '一' }, { kind: 'end' }]);
  await bridge.handle(first.c, {
    t: 'send', sessionId: main.id, cwd: f.cwd, isNew: false, text: 'a', id: 'u1',
    config: { model: 'small', effort: 'low' },
  });
  const last = await waitFor(() => first.frames.find((m) => m.t === 'status' && m.status === 'idle' && m.seq! > 0));
  const previousSeqs = first.frames.filter((m) => m.epoch !== undefined).map((m) => m.seq!);
  bridge.removeClient(first.c);

  f.script([{ kind: 'text', text: '二' }, { kind: 'end' }]);
  await main.send({ messageId: 'u2', content: [{ type: 'text', text: 'b' }] });
  const second = client();
  await bridge.handle(second.c, {
    t: 'subscribe', sessionId: main.id, after: { epoch: snap.epoch!, seq: Math.max(...previousSeqs) },
  });
  const ev = await waitFor(() => second.frames.find((m) => m.t === 'event' && eventType(m) === 'assistant'));
  expect(ev.seq).toBeGreaterThan(Math.max(...previousSeqs));
  expect(second.frames.some((m) => m.epoch === undefined && m.t !== 'stop')).toBe(false);
  expect(second.frames.some((m) => m.t === 'queue' && m.epoch === undefined)).toBe(false);
  // epoch 也支持直接放顶层字段
  const third = client();
  await bridge.handle(third.c, { t: 'subscribe', sessionId: main.id, epoch: 'old-epoch', seq: 999 });
  const fresh = await waitFor(() => third.frames.find((m) => m.t === 'status'));
  expect(fresh.seq).toBe((await main.session.info()).lastSeq);
  expect(third.frames.some((m) => m.t === 'queue')).toBe(true);
  bridge.removeClient(second.c);
  bridge.removeClient(third.c);
});

it('合法顶层 epoch/seq 只补发之后的事件，不重发旧帧也不发快照', async () => {
  const { f, bridge, main } = await setup();
  const first = client();
  await bridge.handle(first.c, { t: 'subscribe', sessionId: main.id });
  const snap = await waitFor(() => first.frames.find((m) => m.t === 'status'));
  f.script([{ kind: 'text', text: '旧帧' }, { kind: 'end' }]);
  await bridge.handle(first.c, {
    t: 'send', sessionId: main.id, cwd: f.cwd, isNew: false, text: 'a', id: 'u1',
    config: { model: 'small', effort: 'low' },
  });
  const before = await waitFor(() => first.frames.find((m) => m.t === 'status' && m.status === 'idle' && m.seq! > 0));
  const cursor = { epoch: before.epoch!, seq: before.seq! };
  const oldSeqs = first.frames.filter((m) => m.epoch !== undefined).map((m) => m.seq!);
  expect(oldSeqs.length).toBeGreaterThan(0);
  bridge.removeClient(first.c);

  f.script([{ kind: 'text', text: '新帧' }, { kind: 'end' }]);
  await main.send({ messageId: 'u2', content: [{ type: 'text', text: 'b' }] });
  const info = await main.session.info();
  expect(info.epoch).toBe(snap.epoch);
  expect(info.lastSeq).toBeGreaterThan(cursor.seq);

  const top = client();
  await bridge.handle(top.c, { t: 'subscribe', sessionId: main.id, epoch: cursor.epoch, seq: cursor.seq });
  const assistant = await waitFor(() => top.frames.find((m) => m.t === 'event' && eventType(m) === 'assistant'));
  expect(assistant.seq).toBeGreaterThan(cursor.seq);
  expect(top.frames.filter((m) => m.epoch !== undefined).every((m) => m.seq! > cursor.seq)).toBe(true);
  expect(top.frames.some((m) => m.epoch === undefined && m.t !== 'stop')).toBe(false);
  expect(top.frames.some((m) => m.t === 'queue' && m.seq === info.lastSeq)).toBe(false);
  expect(top.frames.some((m) => m.t === 'replay')).toBe(false);
  expect(top.frames.some((m) => m.epoch !== undefined && m.t === 'stop')).toBe(false);
  expect(top.frames.some((m) => oldSeqs.includes(m.seq!))).toBe(false);
  bridge.removeClient(top.c);
});

it('旧 epoch 或越界序号游标回退新快照', async () => {
  const { f, bridge, main } = await setup();
  const first = client();
  await bridge.handle(first.c, { t: 'subscribe', sessionId: main.id });
  await waitFor(() => first.frames.find((m) => m.t === 'status'));
  f.script([{ kind: 'text', text: '已有' }, { kind: 'end' }]);
  await bridge.handle(first.c, {
    t: 'send', sessionId: main.id, cwd: f.cwd, isNew: false, text: 'a', id: 'u1',
    config: { model: 'small', effort: 'low' },
  });
  await waitFor(() => first.frames.find((m) => m.t === 'status' && m.status === 'idle' && m.seq! > 0));
  const info = await main.session.info();
  bridge.removeClient(first.c);

  for (const cursor of [
    { epoch: 'old-epoch', seq: info.lastSeq },
    { epoch: info.epoch, seq: info.lastSeq + 100 },
  ]) {
    const withAfter = client();
    await bridge.handle(withAfter.c, { t: 'subscribe', sessionId: main.id, after: cursor });
    const snapshotAfter = await waitFor(() => withAfter.frames.find((m) => m.t === 'status'));
    expect(snapshotAfter.seq).toBe(info.lastSeq);
    expect(withAfter.frames.some((m) => m.t === 'queue' && m.seq === info.lastSeq)).toBe(true);
    expect(withAfter.frames.some((m) => m.t === 'stop' && m.epoch !== undefined)).toBe(true);
    bridge.removeClient(withAfter.c);

    const topLevel = client();
    await bridge.handle(topLevel.c, { t: 'subscribe', sessionId: main.id, ...cursor });
    const snapshotTop = await waitFor(() => topLevel.frames.find((m) => m.t === 'status'));
    expect(snapshotTop.seq).toBe(info.lastSeq);
    expect(topLevel.frames.some((m) => m.t === 'queue' && m.seq === info.lastSeq)).toBe(true);
    expect(topLevel.frames.some((m) => m.t === 'stop' && m.epoch !== undefined)).toBe(true);
    bridge.removeClient(topLevel.c);
  }
});

it('取消订阅后不再转发旧事件，重订阅重新发快照', async () => {
  const { f, bridge, main } = await setup();
  const { c, frames } = client();
  await bridge.handle(c, { t: 'subscribe', sessionId: main.id });
  await waitFor(() => frames.find((m) => m.t === 'status'));
  await bridge.handle(c, { t: 'unsubscribe', sessionId: main.id });
  const before = frames.length;
  f.script([{ kind: 'text', text: '不该收到' }, { kind: 'end' }]);
  await main.send({ messageId: 'u1', content: [{ type: 'text', text: 'x' }] });
  await tick(30);
  expect(frames.length).toBe(before);
  await bridge.handle(c, { t: 'subscribe', sessionId: main.id });
  const resub = await waitFor(() => frames.slice(before).find((m) => m.t === 'status'));
  expect(resub).toMatchObject({ status: 'idle' });
  expect(frames.length).toBeGreaterThan(before);
});

it('发送草稿会话时先给空快照，send 自动建立会话并继续推送', async () => {
  const { f, bridge } = await setup();
  const { c, frames } = client();
  await bridge.handle(c, { t: 'subscribe', sessionId: 'draft-1' });
  await waitFor(() => frames.find((m) => m.t === 'status' && m.status === 'idle'));
  expect(frames.some((m) => m.t === 'queue' && m.items.length === 0)).toBe(true);
  f.script([{ kind: 'text', text: '新会话' }, { kind: 'end' }]);
  await bridge.handle(c, {
    t: 'send', sessionId: 'draft-1', cwd: f.cwd, isNew: true, text: '开始', id: 'u1',
    config: { engine: f.type, model: 'small', effort: 'low' },
  });
  expect(await waitFor(() => frames.find((m) => m.t === 'event' && eventType(m) === 'assistant'))).toBeTruthy();
});

it('映射提问、计划卡片、排队撤回与回复协议', async () => {
  const { f, bridge, main } = await setup();
  const { c, frames } = client();
  await bridge.handle(c, { t: 'subscribe', sessionId: main.id });
  await waitFor(() => frames.find((m) => m.t === 'status'));
  f.script([{
    kind: 'question', questions: [{ question: '选一个', options: [{ label: 'A' }] }],
  }, { kind: 'text', text: '答完' }, { kind: 'end' }]);
  await bridge.handle(c, {
    t: 'send', sessionId: main.id, cwd: f.cwd, isNew: false, text: '问', id: 'u1',
    config: { model: 'small', effort: 'low' },
  });
  const prompt = await waitFor(() => frames.find((m) => m.t === 'prompts' && m.items.some((p: any) => p.kind === 'question')));
  const item = prompt.items.find((p: any) => p.kind === 'question');
  expect(item).toMatchObject({ id: expect.any(String), questions: [{ question: '选一个' }] });
  await bridge.handle(c, {
    t: 'prompt.reply', sessionId: main.id, id: item.id, reqId: 'r1', reply: { kind: 'answer', answers: { 选一个: 'A' } },
  });
  expect(await waitFor(() => frames.find((m) => m.t === 'prompt.reply.result' && m.reqId === 'r1'))).toMatchObject({ ok: true });
  expect(await waitFor(() => frames.find((m) => m.t === 'event' && eventType(m) === 'assistant'))).toBeTruthy();

  f.script([{ kind: 'plan', plan: '# 计划' }, { kind: 'end' }]);
  await bridge.handle(c, {
    t: 'send', sessionId: main.id, cwd: f.cwd, isNew: false, text: '计划', id: 'u2',
    config: { model: 'small', effort: 'low' },
  });
  const plan = await waitFor(() => frames.find((m) => m.t === 'prompts'
    && m.items.some((p: any) => p.kind === 'plan')));
  const planItem = plan.items.find((p: any) => p.kind === 'plan');
  const deadline = planItem.deadline;
  expect(planItem.seconds).toBeGreaterThan(0);
  await bridge.handle(c, { t: 'prompt.hold', sessionId: main.id, id: planItem.id, hold: true, manual: true });
  const held = await waitFor(() => frames.find((m) => m.t === 'prompts'
    && m.items.some((p: any) => p.id === planItem.id && p.held && p.paused)));
  expect(held.items.find((p: any) => p.id === planItem.id).deadline).toBeNull();
  await bridge.handle(c, { t: 'prompt.retime', sessionId: main.id, id: planItem.id, seconds: 30 });
  const retimed = await waitFor(() => frames.find((m) => m.t === 'prompts'
    && m.items.some((p: any) => p.id === planItem.id && p.seconds === 30 && p.deadline)));
  expect(retimed.items.find((p: any) => p.id === planItem.id).deadline).not.toBe(deadline);
  await bridge.handle(c, { t: 'prompt.reply', sessionId: main.id, id: planItem.id, reply: { kind: 'approve' } });
  await waitFor(() => frames.find((m) => m.t === 'prompt.reply.result' && m.id === planItem.id && m.ok));

  // 运行中排队一条，再撤回并取回原文
  f.script([{ kind: 'gate', id: 'hold' }, { kind: 'end' }]);
  await bridge.handle(c, {
    t: 'send', sessionId: main.id, cwd: f.cwd, isNew: false, text: '占位', id: 'u3',
    config: { model: 'small', effort: 'low' },
  });
  f.script([{ kind: 'end' }]);
  await bridge.handle(c, {
    t: 'send', sessionId: main.id, cwd: f.cwd, isNew: false, text: '第二条', id: 'u4', mode: 'later',
    config: { model: 'small', effort: 'low' },
  });
  const queued = await waitFor(() => frames.find((m) => m.t === 'queue' && m.items.some((q: any) => q.id === 'u4')));
  expect(queued.items.find((q: any) => q.id === 'u4')).toMatchObject({ text: '第二条', mode: 'later' });
  await bridge.handle(c, { t: 'queue.cancel', sessionId: main.id, id: 'u4' });
  expect(await waitFor(() => frames.find((m) => m.t === 'queue.cancelled'))).toMatchObject({ ok: true, text: '第二条' });
  f.release('hold');

  // 配置更新走现有 settings 消息
  await bridge.handle(c, { t: 'config', sessionId: main.id, config: { model: 'large', effort: 'high' } });
  expect(await waitFor(() => frames.find((m) => m.t === 'settings' && m.applied?.model === 'large'))).toBeTruthy();
});

it('未知会话订阅返回空快照，畸形消息回 error 帧', async () => {
  const { bridge } = await setup();
  const { c, frames } = client();
  await bridge.handle(c, { t: 'subscribe', sessionId: 'missing' });
  expect(await waitFor(() => frames.find((m) => m.t === 'status'))).toMatchObject({ status: 'idle' });
  expect(frames.some((m) => m.t === 'prompts')).toBe(true);
  await bridge.handle(c, { t: 'subscribe', sessionId: 'missing', after: { epoch: 1, seq: 0 } });
  expect(await waitFor(() => frames.find((m) => m.t === 'error'))).toBeTruthy();
});

it('原始事件订阅供 mirror 使用：注销后旧订阅不再转发', async () => {
  const { f, bridge, main } = await setup();
  const events: EngineEvent[] = [];
  const off = bridge.subscribe(main.id, undefined, (e) => events.push(e));
  await waitFor(() => events.find((e) => e.kind === 'snapshot'));
  f.script([{ kind: 'text', text: '流' }, { kind: 'end' }]);
  await main.send({ messageId: 'u1', content: [{ type: 'text', text: 'hi' }] });
  await waitFor(() => events.find((e) => e.kind === 'message' && (e.data as any).type === 'assistant'));
  off();
  const count = events.length;
  f.script([{ kind: 'text', text: '后续' }, { kind: 'end' }]);
  await main.send({ messageId: 'u2', content: [{ type: 'text', text: 'again' }] });
  await tick(30);
  expect(events.length).toBe(count);
});

it('防止旧订阅取消后的异步快照继续发送', async () => {
  const { bridge, main } = await setup();
  const { c, frames } = client();
  const p = bridge.handle(c, { t: 'subscribe', sessionId: main.id });
  await bridge.handle(c, { t: 'unsubscribe', sessionId: main.id });
  await p;
  await tick(30);
  expect(frames.length).toBe(0);
});

it('有效游标重连后卡片、停止与 host 卡 watch 更新都能送达', async () => {
  let hosts = { delegates: [{ toolUseId: 'd1' }], browser: [{ id: 'b1' }], vault: [{ id: 'v1' }] };
  const { f, bridge, main } = await setup(() => ({
    hostCards: () => hosts as any,
    countdown: () => ({ intentSeconds: 10, planSeconds: 20 }),
  }));
  const first = client();
  await bridge.handle(first.c, { t: 'subscribe', sessionId: main.id });
  const snap = await waitFor(() => first.frames.find((m) => m.t === 'status'));
  f.script([{ kind: 'text', text: '起点' }, { kind: 'end' }]);
  await bridge.handle(first.c, {
    t: 'send', sessionId: main.id, cwd: f.cwd, isNew: false, text: '开始', id: 'u0',
    config: { model: 'small', effort: 'low' },
  });
  await waitFor(() => main.state.turn === null && !!main.state.lastTurn?.messageIds.includes('u0'));
  await waitFor(() => main.state.status === 'idle');
  const epoch = snap.epoch!;
  const seq = (await main.session.info()).lastSeq;
  expect(seq).toBeGreaterThan(0);
  bridge.removeClient(first.c);

  const second = client();
  await bridge.handle(second.c, { t: 'subscribe', sessionId: main.id, after: { epoch, seq } });
  await tick(20);
  expect(second.frames).toEqual([]);

  const pending = main.cards.intent('理解一下');
  const prompt = await waitFor(() => second.frames.find((m) =>
    m.t === 'prompts' && m.items.some((p: any) => p.kind === 'intent')));
  expect(prompt.epoch).toBeUndefined();
  const intentId = prompt.items.find((p: any) => p.kind === 'intent').id;
  expect(await main.cards.reply(intentId, { kind: 'intentConfirm' })).toMatchObject({ ok: true });
  expect((await pending).outcome).toBe('confirmed');

  f.script([{ kind: 'fail', code: 'QUOTA_EXCEEDED', retryAt: Date.now() + 5000 }]);
  await bridge.handle(second.c, {
    t: 'send', sessionId: main.id, cwd: f.cwd, isNew: false, text: '额度', id: 'u1',
    config: { model: 'small', effort: 'low' },
  });
  const stop = await waitFor(() => second.frames.find((m) => m.t === 'stop' && m.info));
  expect(stop.info).toMatchObject({ kind: 'rate_limit', state: 'waiting' });
  expect(stop.epoch).toBeUndefined();

  hosts = { ...hosts, browser: [{ id: 'b2' }] };
  main.refreshHostCards();
  const cards = await waitFor(() => second.frames.find((m) =>
    m.t === 'browser_cards' && m.cards.some((c: any) => c.id === 'b2')));
  expect(cards.epoch).toBeUndefined();
  const stamped = second.frames.filter((m) => m.epoch !== undefined);
  const seqs = stamped.map((m) => m.seq!);
  expect(seqs.every((s) => s > seq)).toBe(true);
  expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
});

it('需要快照时快照帧全部先于等待期间的 watch 帧', async () => {
  const { bridge, main } = await setup();
  const originalEvents = main.session.events.bind(main.session);
  vi.spyOn(main.session, 'events').mockImplementationOnce((after, o) => (async function* () {
    await tick(30);
    yield* originalEvents(after, o);
  })());
  const { c, frames } = client();
  await bridge.handle(c, { t: 'subscribe', sessionId: main.id });
  main.refreshHostCards();
  await waitFor(() => frames.find((m) => m.t === 'status' && m.seq !== undefined));
  await waitFor(() => frames.some((m) => m.t === 'browser_cards' && m.seq === undefined));
  const stamped = frames.map((m, i) => m.seq !== undefined ? i : -1).filter((i) => i >= 0);
  const unstamped = frames.map((m, i) => m.seq === undefined ? i : -1).filter((i) => i >= 0);
  expect(stamped.length).toBeGreaterThan(0);
  expect(unstamped.length).toBeGreaterThan(0);
  expect(Math.max(...stamped)).toBeLessThan(Math.min(...unstamped));
});

it('发送前按 describe 能力选择 steer 或 queue，不靠 UNSUPPORTED 失败重发', async () => {
  const f = createMockFixture({ caps: ['ask', 'plan', 'effort'] });
  const sessions = new MainSessions(f.registry);
  const bridge = new EngineSocketBridge(sessions, { defaultType: f.type });
  cleanups.push(async () => { bridge.dispose(); await sessions.dispose(); await f.dispose(); });
  const main = await sessions.open({ type: f.type, cwd: f.cwd, sessionId: 'nosteer-1' });
  f.script([{ kind: 'text', text: '好' }, { kind: 'end' }]);
  const noSteer = client();
  const noSteerSend = vi.spyOn(main.session, 'send');
  await bridge.handle(noSteer.c, {
    t: 'send', sessionId: main.id, cwd: f.cwd, isNew: false, text: '你好', id: 'q1', mode: 'next',
    config: { model: 'small', effort: 'low' },
  });
  expect(noSteerSend).toHaveBeenCalledTimes(1);
  expect(noSteerSend.mock.calls[0][0]).toMatchObject({ messageId: 'q1', mode: 'queue' });
  expect(await waitFor(() => noSteer.frames.find((m) => m.t === 'event' && eventType(m) === 'assistant'))).toBeTruthy();
  expect(noSteer.frames.some((m) => m.t === 'error')).toBe(false);

  const { f: f2, bridge: bridge2, main: main2 } = await setup();
  f2.script([{ kind: 'text', text: '插话' }, { kind: 'end' }]);
  const withSteer = client();
  const steerSend = vi.spyOn(main2.session, 'send');
  await bridge2.handle(withSteer.c, {
    t: 'send', sessionId: main2.id, cwd: f2.cwd, isNew: false, text: '插话', id: 's1', mode: 'next',
    config: { model: 'small', effort: 'low' },
  });
  expect(steerSend).toHaveBeenCalledTimes(1);
  expect(steerSend.mock.calls[0][0]).toMatchObject({ messageId: 's1', mode: 'steer' });
  expect(await waitFor(() => withSteer.frames.find((m) => m.t === 'event' && eventType(m) === 'assistant'))).toBeTruthy();
});

it('steer 能力可用但 session.send 抛 UNSUPPORTED 时只发一次并回 error 帧', async () => {
  const { bridge, main } = await setup();
  const { c, frames } = client();
  const send = vi.spyOn(main.session, 'send')
    .mockRejectedValueOnce(fault('UNSUPPORTED', '引擎不支持插话'));
  await bridge.handle(c, {
    t: 'send', sessionId: main.id, cwd: '/mock/project', isNew: false, text: '插话', id: 'u1', mode: 'next',
    config: { model: 'small', effort: 'low' },
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toMatchObject({ messageId: 'u1', mode: 'steer' });
  expect(frames.find((m) => m.t === 'error')).toMatchObject({ message: '引擎不支持插话' });
});

it('配置 decisions 时快照与刷新经桥接转发，草稿空快照不推 decisions', async () => {
  let data = { items: [{ text: '甲结论', at: 1 }], archived: 2 };
  const decisions = {
    snapshot: () => data,
    takeCompactRequest: () => null,
    markCompacted: () => {},
    resetCycle: () => {},
  };
  const { bridge, main } = await setup({ decisions });
  const { c, frames } = client();
  await bridge.handle(c, { t: 'subscribe', sessionId: main.id });
  const snap = await waitFor(() => frames.find((m) => m.t === 'decisions'));
  expect(snap).toMatchObject({
    t: 'decisions', sessionId: main.id, items: data.items, archived: 2,
    epoch: expect.any(String), seq: 0,
  });
  data = { items: [{ text: '乙结论', at: 2 }], archived: 3 };
  main.refreshDecisions();
  const watched = await waitFor(() => frames.find((m) => m.t === 'decisions' && m.archived === 3));
  expect(watched).toMatchObject({ t: 'decisions', sessionId: main.id, items: data.items, archived: 3 });
  expect(watched.seq).toBeUndefined();

  const draft = client();
  await bridge.handle(draft.c, { t: 'subscribe', sessionId: 'draft-decisions' });
  await waitFor(() => draft.frames.find((m) => m.t === 'vault_cards'));
  expect(draft.frames.some((m) => m.t === 'decisions')).toBe(false);
});

it('未配置 decisions 时真实会话订阅快照与空快照都不推 decisions 帧', async () => {
  const { bridge, main } = await setup();
  const { c, frames } = client();
  await bridge.handle(c, { t: 'subscribe', sessionId: main.id });
  await waitFor(() => frames.find((m) => m.t === 'vault_cards'));
  expect(frames.some((m) => m.t === 'decisions')).toBe(false);

  const draft = client();
  await bridge.handle(draft.c, { t: 'subscribe', sessionId: 'draft-no-decisions' });
  await waitFor(() => draft.frames.find((m) => m.t === 'vault_cards'));
  expect(draft.frames.some((m) => m.t === 'decisions')).toBe(false);
});

it('compaction 仅失败时发 error 帧，超时文案为压缩超时，运行与完成不出帧', async () => {
  const { bridge, main } = await setup();
  const realEvents = main.session.events.bind(main.session);
  vi.spyOn(main.session, 'events').mockImplementation(((after?: any, o?: any) => {
    if (after === undefined) {
      return (async function* () {
        const base = { v: 1, sessionId: main.id, epoch: 'e', ts: Date.now() };
        yield {
          ...base, seq: 0, kind: 'snapshot',
          data: { state: main.session.state(), turnMessages: [] },
        } as EngineEvent;
        yield {
          ...base, seq: 1, kind: 'compaction',
          data: { phase: 'failed', trigger: 'manual', error: fault('TIMEOUT', '等待超时').error },
        } as EngineEvent;
        yield {
          ...base, seq: 2, kind: 'compaction',
          data: { phase: 'failed', trigger: 'manual', error: fault('INTERNAL', '引擎坏了').error },
        } as EngineEvent;
        yield {
          ...base, seq: 3, kind: 'compaction',
          data: { phase: 'running', trigger: 'manual' },
        } as EngineEvent;
        yield {
          ...base, seq: 4, kind: 'compaction',
          data: { phase: 'done', trigger: 'manual' },
        } as EngineEvent;
        await new Promise<void>((resolve) => {
          if (o?.signal?.aborted) return resolve();
          o?.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      })();
    }
    return realEvents(after, o);
  }) as any);
  const { c, frames } = client();
  await bridge.handle(c, { t: 'subscribe', sessionId: main.id });
  const errors = await waitFor(() => {
    const list = frames.filter((m) => m.t === 'error');
    return list.length === 2 ? list : undefined;
  });
  expect(errors).toMatchObject([
    { sessionId: main.id, message: '压缩超时', epoch: 'e', seq: 1 },
    { sessionId: main.id, message: '压缩失败：引擎坏了', epoch: 'e', seq: 2 },
  ]);
  await tick(20);
  expect(frames.filter((m) => m.t === 'error')).toHaveLength(2);
});

it('有效游标落后多条重放时 watch 帧排在全部补发帧之后', async () => {
  const { f, bridge, main } = await setup();
  f.script([{ kind: 'text', text: '历史' }, { kind: 'end' }]);
  await main.send({ messageId: 'u0', content: [{ type: 'text', text: '生成历史' }], source: 'user' });
  await waitFor(() => main.state.status === 'idle'
    && main.state.lastTurn?.messageIds.includes('u0') === true);
  const info = await main.session.info();
  expect(info.lastSeq).toBeGreaterThan(2);
  const originalEvents = main.session.events.bind(main.session);
  let releaseReplay!: () => void;
  const replayGate = new Promise<void>((resolve) => { releaseReplay = resolve; });
  let yielded = 0;
  vi.spyOn(main.session, 'events').mockImplementationOnce(((after?: any, o?: any) => (async function* () {
    for await (const event of originalEvents(after, o)) {
      yield event;
      yielded++;
      if (yielded === 1) {
        await Promise.race([replayGate, new Promise<void>((resolve) => {
          o?.signal?.addEventListener('abort', () => resolve(), { once: true });
        })]);
        if (o?.signal?.aborted) return;
      }
    }
  })()) as any);
  const { c, frames } = client();
  try {
    await bridge.handle(c, {
      t: 'subscribe', sessionId: main.id, after: { epoch: info.epoch!, seq: 0 },
    });
    await waitFor(() => frames.find((m) => m.epoch !== undefined));
    main.refreshHostCards();
    await tick(10);
    releaseReplay();
    await waitFor(() => frames.some((m) => m.seq === undefined));
  } finally {
    releaseReplay();
  }
  const stamped = frames.map((m, i) => m.seq !== undefined ? i : -1).filter((i) => i >= 0);
  const unstamped = frames.map((m, i) => m.seq === undefined ? i : -1).filter((i) => i >= 0);
  expect(stamped.length).toBeGreaterThan(1);
  expect(unstamped.length).toBeGreaterThan(0);
  expect(Math.max(...stamped)).toBeLessThan(Math.min(...unstamped));
  const seqs = frames.filter((m) => m.epoch !== undefined).map((m) => m.seq!);
  expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
});

it('prompts 帧按事件本身构造，不受 MainSession.track 迭代时序影响', async () => {
  const f = createMockFixture();
  const sessions = new MainSessions(f.registry);
  const bridge = new EngineSocketBridge(sessions, { defaultType: f.type });
  cleanups.push(async () => { bridge.dispose(); await sessions.dispose(); await f.dispose(); });
  const engine = await f.registry.get(f.type);
  const originalOpen = engine.open.bind(engine);
  let releaseTrack!: () => void;
  const trackGate = new Promise<void>((resolve) => { releaseTrack = resolve; });
  let trackCalls = 0;
  vi.spyOn(engine, 'open').mockImplementation(async (options) => {
    const real = await originalOpen(options);
    const realEvents = real.events.bind(real);
    vi.spyOn(real, 'events').mockImplementation(((after?: any, opts?: any) => {
      trackCalls++;
      if (after === undefined && trackCalls === 1) {
        return (async function* () {
          await Promise.race([trackGate, new Promise<void>((resolve) => {
            opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
          })]);
          if (opts?.signal?.aborted) return;
          yield* realEvents(after, opts);
        })();
      }
      return realEvents(after, opts);
    }) as any);
    return real;
  });
  const main = await sessions.open({ type: f.type, cwd: f.cwd, sessionId: 'race-1' });
  const { c, frames } = client();
  await bridge.handle(c, { t: 'subscribe', sessionId: main.id });
  await waitFor(() => frames.find((m) => m.t === 'status'));
  f.script([{ kind: 'question', questions: [{ question: '选一个', options: [{ label: 'A' }] }] }, { kind: 'end' }]);
  await bridge.handle(c, {
    t: 'send', sessionId: main.id, cwd: f.cwd, isNew: false, text: '问', id: 'u1',
    config: { model: 'small', effort: 'low' },
  });
  const prompt = await waitFor(() => frames.find((m) =>
    m.t === 'prompts' && m.items.some((p: any) => p.kind === 'question')));
  const item = prompt.items.find((p: any) => p.kind === 'question');
  expect(item).toMatchObject({ questions: [{ question: '选一个' }] });
  releaseTrack();
  await tick(20);
  await main.session.reply(item.id, { kind: 'answer', answers: { 选一个: 'A' } });
  await waitFor(() => frames.find((m) => m.t === 'prompts' && m.items.length === 0));
});

it('同 messageId 重发不重复入队', async () => {
  const { f, bridge, main } = await setup();
  const { c, frames } = client();
  await bridge.handle(c, { t: 'subscribe', sessionId: main.id });
  await waitFor(() => frames.find((m) => m.t === 'status'));
  f.script([{ kind: 'gate', id: 'g' }, { kind: 'end' }]);
  await bridge.handle(c, {
    t: 'send', sessionId: main.id, cwd: f.cwd, isNew: false, text: '占位', id: 'u1',
    config: { model: 'small', effort: 'low' },
  });
  await waitFor(() => main.state.turn?.messageIds.includes('u1'));
  f.script([{ kind: 'end' }]);
  const send = (id: string) => ({
    t: 'send', sessionId: main.id, cwd: f.cwd, isNew: false, text: '重复', id, mode: 'later',
    config: { model: 'small', effort: 'low' },
  });
  await bridge.handle(c, send('u2'));
  await waitFor(() => main.state.queue.some((m) => m.messageId === 'u2'));
  await bridge.handle(c, send('u2'));
  await tick(20);
  expect(main.state.queue.filter((m) => m.messageId === 'u2')).toHaveLength(1);
  f.release('g');
  await waitFor(() => main.state.turn === null && main.state.queue.length === 0);
});
