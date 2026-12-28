import { afterEach, expect, it, vi } from 'vitest';
import type { EngineEvent, EngineRequest, PendingPrompt } from '@cosyee/shared';
import { EngineFault, fault } from '../contract.js';
import { createMockFixture } from '../testing/mock-engine.js';
import { SessionCards } from './cards.js';
import {
  accountRef, checkBinding, configure, displayText, openSession, restrictedResources, resumeSession,
} from './session.js';
import { assistantText, cancelMessage, runTurn, waitForTurn } from './turn.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tick(ms = 10) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function waitFor<T>(check: () => T | undefined | false, ms = 1500): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = check();
    if (value) return value;
    await tick(2);
  }
  throw new Error('等待超时');
}

async function setup(kind: 'chat' | 'delegate' | 'automation' = 'chat') {
  const f = createMockFixture();
  cleanups.push(() => f.dispose());
  const binding = await openSession(f.registry, { type: f.type, cwd: f.cwd, sessionId: 's-' + kind }, kind);
  cleanups.push(() => binding.session.close().catch(() => {}));
  return { f, binding };
}

it('账号引用、绑定检查、资源限制与显示文本', async () => {
  expect(accountRef({ type: 't', accountId: ' a ' }, 'm')).toEqual({ type: 't', machine: 'm', accountId: ' a ' });
  expect(accountRef({ type: 't', machine: 'vm', accountId: 'a' }, 'm')?.machine).toBe('vm');
  expect(() => accountRef({ type: 't', accountId: '  ' }, 'm')).toThrow(EngineFault);
  expect(() => checkBinding({
    account: { type: 't', machine: 'm', accountId: 'a' },
  } as any, { type: 't', accountId: 'b' })).toThrow(/不一致/);
  expect(() => checkBinding({
    account: { type: 't', machine: 'm', accountId: 'a' },
  } as any, { type: 't', machine: 'm', accountId: 'a' })).not.toThrow();
  expect(restrictedResources(undefined, true)).toEqual({ readOnly: true });
  expect(restrictedResources({ tools: { only: ['a', 'b'], disable: ['c'] } }, false, ['b'], ['d']))
    .toEqual({ tools: { only: ['b'], disable: ['c', 'd'] } });
  expect(displayText([
    { type: 'text', text: 'a ' }, { type: 'file', path: '/x' }, { type: 'image' },
  ])).toBe('a @"/x"');
});

it('openSession 传入用途与无人值守/一问一答标志，坏账号报错', async () => {
  const f = createMockFixture();
  cleanups.push(() => f.dispose());
  const chat = await openSession(f.registry, { type: f.type, cwd: f.cwd }, 'chat');
  cleanups.push(() => chat.session.close());
  expect(chat.info).toMatchObject({ kind: 'chat', account: { accountId: 'first' } });
  const options = (chat.session as any).options;
  expect(options).toMatchObject({ unattended: false, ephemeral: false });
  const one = await openSession(f.registry, { type: f.type, cwd: f.cwd }, 'oneshot');
  expect((one.session as any).options).toMatchObject({ unattended: true, ephemeral: true, kind: 'oneshot' });
  expect(await f.registry.sessions({ kind: 'oneshot' })).toEqual([]);
  await expect(openSession(f.registry, { type: f.type, cwd: f.cwd, accountId: 'disabled' }, 'chat'))
    .rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
});

it('resumeSession 校验绑定、用途、关闭状态和账号可用性', async () => {
  const { f, binding } = await setup('delegate');
  const id = binding.info.sessionId;
  expect((await resumeSession(f.registry, id, { type: f.type, accountId: 'first' }, 'delegate')).info.sessionId).toBe(id);
  await expect(resumeSession(f.registry, id, { accountId: 'second' }, 'delegate'))
    .rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(resumeSession(f.registry, id, {}, 'automation')).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(resumeSession(f.registry, 'missing', {})).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
  const engine = await f.registry.get(f.type);
  const accounts = await engine.accounts();
  vi.spyOn(engine, 'accounts').mockResolvedValueOnce(accounts.map((a) =>
    a.ref.accountId === 'first' ? { ...a, state: 'disabled' } : a));
  await expect(resumeSession(f.registry, id, {}, 'delegate')).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
  vi.spyOn(engine, 'accounts').mockResolvedValueOnce(accounts.filter((a) => a.ref.accountId !== 'first'));
  await expect(resumeSession(f.registry, id, {}, 'delegate')).rejects.toMatchObject({ code: 'ACCOUNT_NOT_FOUND' });
  vi.spyOn(binding.session, 'info').mockResolvedValueOnce({ ...binding.info, resumable: false, status: 'exited' });
  await expect(resumeSession(f.registry, id, {}, 'delegate')).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
});

it('configure 逐字段失败抛出 EngineFault，部分生效保留', async () => {
  const { binding } = await setup();
  await expect(configure(binding.session, { model: 'missing', effort: 'high' }))
    .rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  const info = await binding.session.info();
  expect(info.model).toBe('small');
  expect(info.effort).toBe('high');
  await expect(configure(binding.session, { account: { machine: binding.info.account.machine,
    type: binding.info.account.type, accountId: 'disabled' } })).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
});

it.each(['事件', '排队快照', '重连', '已结束', '已知轮'])('waitForTurn 只跟随对应的插话消费：%s', async mode => {
  const { binding } = await setup();
  const turn = { turnId: 't', messageIds: ['base'], consumedSteerIds: ['more'] };
  const snapshot = (state: object) => ({ kind: 'snapshot', data: { state: { queue: [], ...state } } });
  const frame = (turnId: string, id: string, type = 'cosyee_user', mode = 'next') =>
    ({ kind: 'message', turnId, data: { type, id, mode } });
  const events = [
    ...(mode === '排队快照' ? [snapshot({ queue: [{ messageId: 'more' }] })] : []),
    frame('other', 'more', 'assistant'), frame('other', 'more', 'cosyee_user', 'later'), frame('other', 'different'),
    { kind: 'turn.end', turnId: 'other', data: { outcome: 'error' } },
    mode === '重连' ? snapshot({ turn }) : mode === '已结束' ? snapshot({ lastTurn: { ...turn, outcome: 'ok' } })
      : frame(mode === '已知轮' ? 'wrong' : 't', 'more'),
    { kind: 'message', turnId: 't', data: { type: 'assistant' } },
    { kind: 'turn.end', turnId: 't', data: { outcome: 'ok' } },
  ];
  vi.spyOn(binding.session, 'events').mockImplementation(async function* () { yield* events as EngineEvent[]; });
  const seen: string[] = [];
  const result = await waitForTurn(binding, 'more', mode === '已知轮' ? { state: 'steered', turnId: 't' } : { state: 'queued' },
    { onEvent: e => seen.push(`${e.turnId}:${e.kind}`) });
  expect(result).toMatchObject({ turnId: 't', outcome: 'ok' });
  expect(seen).toEqual(mode === '已结束' ? [] : [
    ...(mode === '已知轮' ? [] : [mode === '重连' ? 'undefined:snapshot' : 't:message']), 't:message', 't:turn.end',
  ]);
});

it('runTurn 正常回合、同步短回合、重复发送与事件过滤', async () => {
  const { f, binding } = await setup();
  const events: string[] = [];
  f.script([{ kind: 'text', text: '你好' }, { kind: 'end' }]);
  const message = { messageId: 'u1', content: [{ type: 'text' as const, text: 'hi' }] };
  const result = await runTurn(binding, message, { onEvent: (e) => events.push(e.kind) });
  expect(result).toMatchObject({ outcome: 'ok', text: '你好' });
  expect(events).toContain('turn.start');
  expect(events).toContain('message');
  expect(events).toContain('turn.end');
  // 同一 messageId 重发得到 duplicate，从快照/lastTurn 恢复原结果
  const again = await runTurn(binding, message);
  expect(again).toMatchObject({ outcome: 'ok', text: '你好', turnId: result.turnId });
});

it('runTurn 处理运行中排队消息并只认自己回合的 turn.end', async () => {
  const { f, binding } = await setup();
  f.script([{ kind: 'gate', id: 'g1' }, { kind: 'end' }]);
  const first = runTurn(binding, { messageId: 'u1', content: [{ type: 'text', text: '一' }] });
  await waitFor(() => binding.session.state().turn?.messageIds.includes('u1'));
  f.script([{ kind: 'text', text: '二' }, { kind: 'end' }]);
  const second = runTurn(binding, {
    messageId: 'u2', content: [{ type: 'text', text: '二' }],
  }, {});
  await waitFor(() => binding.session.state().queue.some((q) => q.messageId === 'u2'));
  f.release('g1');
  const [a, b] = await Promise.all([first, second]);
  expect(a.outcome).toBe('ok');
  expect(b).toMatchObject({ outcome: 'ok', text: '二' });
  expect(a.turnId).not.toBe(b.turnId);
});

it('runTurn 同 messageId 排队中重发不重复入队，恢复同一回合结果', async () => {
  const { f, binding } = await setup();
  f.script([{ kind: 'gate', id: 'g' }, { kind: 'end' }]);
  await binding.session.send({ messageId: 'u1', content: [{ type: 'text', text: '当前' }] });
  await waitFor(() => binding.session.state().turn?.messageIds.includes('u1'));
  f.script([{ kind: 'text', text: '排队结果' }, { kind: 'end' }]);
  const message = { messageId: 'u2', content: [{ type: 'text' as const, text: '排队' }] };
  const first = runTurn(binding, message);
  await waitFor(() => binding.session.state().queue.some((q) => q.messageId === 'u2'));
  const again = runTurn(binding, message);
  await tick(10);
  expect(binding.session.state().queue.filter((q) => q.messageId === 'u2')).toHaveLength(1);
  f.release('g');
  const [a, b] = await Promise.all([first, again]);
  expect(a).toMatchObject({ outcome: 'ok', text: '排队结果' });
  expect(b.turnId).toBe(a.turnId);
  expect(binding.session.state().queue).toEqual([]);
});

it('取消消息先撤回队列，已是当前回合则按 turnId 中断，不误伤下一回合', async () => {
  const { f, binding } = await setup();
  f.script([{ kind: 'gate', id: 'g' }, { kind: 'end' }]);
  await binding.session.send({ messageId: 'u1', content: [{ type: 'text', text: '当前' }] });
  await waitFor(() => binding.session.state().turn);
  f.script([{ kind: 'end' }]);
  await binding.session.send({ messageId: 'u2', content: [{ type: 'text', text: '排队' }], mode: 'queue' });
  expect(binding.session.state().queue.map((q) => q.messageId)).toEqual(['u2']);
  const interrupt = vi.spyOn(binding.session, 'interrupt');
  const turnId = binding.session.state().turn!.turnId;
  expect(await cancelMessage(binding.session, 'queued-missing')).toBe(false);
  expect(await cancelMessage(binding.session, 'u2')).toBe(true);
  expect(binding.session.state().queue).toEqual([]);
  // 再把 u1 设为当前回合，撤回应中断 u1 并让后续排队不影响判断
  f.script([{ kind: 'end' }]);
  await binding.session.send({ messageId: 'u3', content: [{ type: 'text', text: '后' }], mode: 'queue' });
  expect(interrupt).not.toHaveBeenCalled();
  expect(await cancelMessage(binding.session, 'u1')).toBe(true);
  expect(interrupt).toHaveBeenCalledWith({ turnId });
  await tick(20);
  const page = await binding.session.history();
  expect(page.turns?.find((t) => t.messageIds.includes('u1'))?.outcome).toBe('interrupted');
  expect(page.turns?.find((t) => t.messageIds.includes('u3'))?.outcome).toBe('ok');
});

it('runTurn 在 aborted 时取消消息并抛出取消，错误结果原样返回', async () => {
  const { f, binding } = await setup();
  f.script([{ kind: 'gate', id: 'g' }, { kind: 'end' }]);
  const ac = new AbortController();
  const pending = runTurn(binding, { messageId: 'u1', content: [{ type: 'text', text: '慢' }] }, { signal: ac.signal });
  await waitFor(() => binding.session.state().turn);
  ac.abort('stop');
  await expect(pending).rejects.toBe('stop');
  expect(binding.session.state().turn).toBeNull();

  f.script([{ kind: 'fail', code: 'TIMEOUT' }]);
  const failed = await runTurn(binding, { messageId: 'u2', content: [{ type: 'text', text: '错' }] });
  expect(failed.outcome).toBe('error');
  expect(failed.error?.code).toBe('TIMEOUT');
});

it('assistantText 只提取顶层文本增量与助手全文', () => {
  expect(assistantText({
    type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '增' } },
  })).toEqual({ text: '增', delta: true });
  expect(assistantText({
    type: 'assistant', message: { content: [{ type: 'text', text: '全' }, { type: 'tool_use' }, { type: 'text', text: '文' }] },
  })).toEqual({ text: '全文', delta: false });
  expect(assistantText({ type: 'assistant', parent_tool_use_id: 't', message: { content: [{ type: 'text', text: '子' }] } }))
    .toBeUndefined();
  expect(assistantText({ type: 'user', message: { content: [{ type: 'text', text: 'x' }] } })).toBeUndefined();
});

it('SessionCards 同步请求、计时器、hold/retime、回复校验与取消', async () => {
  const { binding } = await setup();
  const changed = vi.fn();
  const approved = vi.fn();
  const cards = new SessionCards(binding.session, changed, {
    countdown: () => ({ intentSeconds: 20, planSeconds: 15 }),
    onApproved: approved,
  });
  const question: EngineRequest = {
    kind: 'question', requestId: 'q1', at: 1,
    questions: [{ question: '问', options: [{ label: 'A' }] }],
  };
  const plan: EngineRequest = {
    kind: 'plan', requestId: 'p1', plan: '# 计划', at: 2,
  };
  cards.sync([question, plan]);
  const list = cards.list();
  expect(list.find((p) => p.id === 'q1')).toMatchObject({ kind: 'question' });
  const planPrompt = list.find((p) => p.id === 'p1') as Extract<PendingPrompt, { kind: 'plan' }>;
  expect(planPrompt).toMatchObject({ seconds: 15, held: false, paused: false });
  expect(planPrompt.deadline).toBeGreaterThan(Date.now());
  // 同 kind/同 stale 的同步保留原计时器 (deadline 不变)
  const deadline = planPrompt.deadline;
  cards.sync([question, plan]);
  expect((cards.list().find((p) => p.id === 'p1') as any).deadline).toBe(deadline);
  // 手动 hold / retime / 非法 retime
  expect(cards.hold('p1', true, true)).toBe(true);
  expect(cards.list().find((p) => p.id === 'p1')).toMatchObject({ held: true, paused: true, deadline: null });
  expect(cards.retime('p1', 5)).toBe(false);
  expect(cards.retime('p1', 20)).toBe(true);
  expect(cards.list().find((p) => p.id === 'p1')).toMatchObject({ seconds: 20, held: false, paused: false });
  expect(cards.hold('q1', true)).toBe(false);
  expect(cards.retime('q1', 30)).toBe(false);
  // 回复校验与正常批准
  expect(await cards.reply('p1', { kind: 'answer', answers: {} })).toEqual({ ok: false, reason: 'invalid' });
  expect(await cards.reply('missing', { kind: 'approve' })).toEqual({ ok: false, reason: 'stale' });
  expect(cards.hold('missing', true)).toBe(false);
  await binding.session.close().catch(() => {});
  // 独立新会话测试批准触发 onApproved
  const f2 = createMockFixture();
  cleanups.push(() => f2.dispose());
  const b2 = await openSession(f2.registry, { type: f2.type, cwd: f2.cwd }, 'chat');
  cleanups.push(() => b2.session.close().catch(() => {}));
  const cards2 = new SessionCards(b2.session, () => {}, {
    countdown: () => ({ intentSeconds: 10, planSeconds: 10 }), onApproved: approved,
  });
  cards2.sync([{ kind: 'plan', requestId: 'p2', plan: 'p', at: Date.now() }]);
  vi.spyOn(b2.session, 'reply').mockResolvedValue({ ok: true });
  expect(await cards2.reply('p2', { kind: 'approve' })).toEqual({ ok: true });
  expect(approved).toHaveBeenCalledWith('p2', false);
  // intent 卡确认/修正/取消
  const intentPromise = cards2.intent('理解为这样', 'tool');
  const intentId = cards2.list().find((p) => p.kind === 'intent')!.id;
  expect(await cards2.reply(intentId, { kind: 'intentCorrect', text: '改一下' }))
    .toEqual({ ok: true });
  expect(await intentPromise).toEqual({ outcome: 'corrected', text: '改一下' });
  const cancelled = cards2.intent('再理解');
  cards2.cancel();
  expect(await cancelled).toEqual({ outcome: 'cancelled' });
  // compact 卡牌与冲突
  const compactChoice = cards2.compact({
    kind: 'compact', id: 'c1', trigger: 'manual', seconds: 10, deadline: null, minutes: null, cost: null, held: false,
  } as any);
  const cid = cards2.list().find((p) => p.kind === 'compact')!.id;
  expect(await cards2.reply(cid, { kind: 'compactChoice', choice: 'direct' })).toEqual({ ok: true });
  expect(await compactChoice).toBe('direct');
  void cards2.compact({
    kind: 'compact', id: 'c2', trigger: 'manual', seconds: 10, deadline: null, minutes: null, cost: null, held: false,
  } as any);
  expect(() => cards2.sync([{ ...plan, requestId: 'c2' }])).toThrow(/卡片编号重复/);
  cards2.cancel();
});

it('意图卡：手动暂停和卡内暂停互不覆盖，都解除后按剩余时间继续；改成不计时后不超时', async () => {
  vi.useFakeTimers();
  const { binding } = await setup();
  const cards = new SessionCards(binding.session, () => {}, { countdown: () => ({ intentSeconds: 20, planSeconds: 0 }) });
  const done = vi.fn();
  void cards.intent('理解', 'tool').then(done);
  const card = () => cards.list()[0] as Extract<PendingPrompt, { kind: 'intent' }>;
  const { id } = card();
  expect(card()).toMatchObject({ understanding: '理解', toolUseId: 'tool', seconds: 20, held: false, deadline: Date.now() + 20_000 });
  await vi.advanceTimersByTimeAsync(13_000);
  cards.hold(id, true);
  cards.hold(id, true, true);
  expect(card()).toMatchObject({ held: true, paused: true, deadline: null, remainingMs: 7000 });
  cards.hold(id, false);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(card()).toMatchObject({ held: true, paused: true, remainingMs: 7000 });
  cards.hold(id, true);
  cards.hold(id, false, true);
  expect(card()).toMatchObject({ held: true, paused: false, remainingMs: 7000 });
  cards.hold(id, false);
  expect(card()).toMatchObject({ held: false, deadline: Date.now() + 7000 });
  await vi.advanceTimersByTimeAsync(6_999);
  expect(cards.retime(id, 0)).toBe(true);
  expect(card()).toMatchObject({ seconds: 0, deadline: null, held: false });
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(done).not.toHaveBeenCalled();
  cards.retime(id, 10);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(done).toHaveBeenCalledWith({ outcome: 'timeout' });
  expect(cards.list()).toEqual([]);
});

it('原本不计时的计划卡设了时间就开始倒数，暂停期间不批准，到点自动批准', async () => {
  vi.useFakeTimers();
  const { binding } = await setup();
  const approved = vi.fn();
  const cards = new SessionCards(binding.session, () => {}, {
    countdown: () => ({ intentSeconds: 10, planSeconds: 0 }), onApproved: approved,
  });
  vi.spyOn(binding.session, 'reply').mockResolvedValue({ ok: true });
  cards.sync([{ kind: 'plan', requestId: 'p1', plan: 'p', at: Date.now() }]);
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(cards.retime('p1', 20)).toBe(true);
  await vi.advanceTimersByTimeAsync(15_000);
  cards.hold('p1', true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(approved).not.toHaveBeenCalled();
  cards.hold('p1', false);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(approved).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(approved).toHaveBeenCalledWith('p1', true);
});

it('SessionCards 计划卡倒计时到点自动批准', async () => {
  vi.useFakeTimers();
  const { binding } = await setup();
  const approved = vi.fn();
  const cards = new SessionCards(binding.session, () => {}, {
    countdown: () => ({ intentSeconds: 10, planSeconds: 10 }),
    onApproved: approved,
  });
  cards.sync([{ kind: 'plan', requestId: 'p1', plan: 'p', at: Date.now() }]);
  vi.spyOn(binding.session, 'reply').mockResolvedValue({ ok: true });
  await vi.advanceTimersByTimeAsync(10_000);
  await vi.runAllTimersAsync();
  expect(approved).toHaveBeenCalledWith('p1', true);
  expect(cards.list()).toEqual([]);
});

it('stale 计划卡不启动倒计时；sync 移除已关闭请求', async () => {
  const { binding } = await setup();
  const cards = new SessionCards(binding.session, () => {}, {
    countdown: () => ({ intentSeconds: 10, planSeconds: 10 }),
  });
  cards.sync([{ kind: 'plan', requestId: 'p1', plan: 'p', at: 1, stale: true }]);
  expect(cards.list()[0]).toMatchObject({ kind: 'plan', stale: true });
  expect((cards.list()[0] as any).deadline).toBeUndefined();
  cards.sync([]);
  expect(cards.list()).toEqual([]);
  // 无对应请求回复会落到 session.reply 的 stale 返回
  const result = await cards.reply('none', { kind: 'skip' });
  expect(result).toEqual({ ok: false, reason: 'stale' });
  expect(fault('INVALID_ARGUMENT', 'x')).toBeInstanceOf(EngineFault);
});
