import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_CONTINUE_TEXT, createEngineSessionState, type CompressionProgress, type EngineCompaction, type EngineEvent,
  type EngineEventMap, type EngineMessage, type EngineTurnEnd, type SendResult,
} from '@cosyee/shared';
import { CompactAdvisor } from '../../claude/compactAdvisor.js';
import { precompactChecklist } from '../../claude/compactChecklist.js';
import { DecisionStore } from '../../claude/decisionStore.js';
import { fault, type EngineSession } from '../contract.js';
import { createDecisionHost } from '../host/decisions.js';
import { COMPACT_TIMEOUT_MS, CompactionWatchdog } from '../runtime/compactionWatchdog.js';
import { SessionCards } from './cards.js';
import { CompactFlow, type CompactFlowOptions } from './compactFlow.js';

const cleanup: (() => void)[] = [];
const items = [{ text: '保留原始要求', at: 10 }];
const checklist = precompactChecklist(items);
const scheduled = 'Compaction scheduled. End your turn now with a one-line status.';
const sid = '11111111-2222-4333-8444-555555555555';
const cost = { usd: null, percent: null };
const tick = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
});
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function message(messageId: string, text: string): EngineMessage {
  return { messageId, content: [{ type: 'text', text }] };
}

function decisionHost() {
  const store = new DecisionStore('.');
  vi.spyOn(store, 'list').mockReturnValue(items);
  vi.spyOn(store, 'archivePath').mockReturnValue('');
  const decisions = createDecisionHost({ store });
  vi.spyOn(decisions, 'markCompacted');
  vi.spyOn(decisions, 'resetCycle');
  vi.spyOn(decisions, 'takeCompactRequest');
  vi.spyOn(decisions, 'compactContext');
  return decisions;
}

function setup(mode: CompactFlowOptions['mode'] = 'turn', decisions = decisionHost(), id = sid) {
  let seq = 0;
  let turnId: string | undefined;
  const changed = vi.fn();
  const cards = new SessionCards({} as EngineSession, changed);
  const advisor = new CompactAdvisor({ limits: () => ({ window: 200_000, autoAt: null }) });
  vi.spyOn(advisor, 'observeCompact');
  const state: ReturnType<CompactFlowOptions['state']> = {
    busy: false, pending: false, resetPending: false, hostThreshold: false, canReset: true,
  };
  const phases: CompressionProgress[] = [];
  const queue = new Map<string, EngineMessage>();
  const provisional = new Map<string, string>();
  const delivered: EngineMessage[] = [];
  const restart: EngineMessage[] = [];
  const held = {
    hold: vi.fn((item: EngineMessage, replaceId?: string, token?: string) => {
      if (replaceId) {
        queue.delete(replaceId);
        provisional.delete(replaceId);
      }
      queue.set(item.messageId, item);
      if (token) provisional.set(item.messageId, token);
      else provisional.delete(item.messageId);
    }),
    settle: vi.fn((key: string, token: string, accepted: boolean) => {
      if (provisional.get(key) !== token) return;
      provisional.delete(key);
      if (!accepted) queue.delete(key);
    }),
    any: vi.fn((exceptId?: string) => queue.size > (exceptId && queue.has(exceptId) ? 1 : 0)),
    take: vi.fn((key: string) => {
      const item = queue.get(key);
      queue.delete(key);
      provisional.delete(key);
      return item;
    }),
    release: vi.fn((to: 'send' | 'restart', exceptId?: string) => {
      for (const [key, item] of queue) {
        if (key === exceptId || provisional.has(key)) continue;
        (to === 'send' ? delivered : restart).push(item);
        queue.delete(key);
      }
    }),
  };
  const send = vi.fn<CompactFlowOptions['send']>().mockResolvedValue({ state: 'started' });
  const invoke = vi.fn<CompactFlowOptions['invokeCompact']>().mockResolvedValue({});
  const handoff = vi.fn<CompactFlowOptions['handoff']>().mockResolvedValue({ ok: true });
  const interrupt = vi.fn();
  const error = vi.fn();
  const reminder = vi.fn();
  const estimate = vi.fn(() => ({ billing: 'api' as const, options: { check: cost, direct: cost, handoff: cost } }));
  const io: CompactFlowOptions = {
    mode, decisions, cards, held, advisor, send, invokeCompact: invoke, handoff, interrupt, estimate, error,
    state: vi.fn(() => state), now: () => Date.now(), countdown: () => 5, reminder,
    progress: vi.fn(value => { if (value) phases.push(value); }),
  };
  const flow = new CompactFlow(id, io);
  cleanup.push(() => { flow.close(); cards.cancel(); });

  function emit<K extends keyof EngineEventMap>(kind: K, data: EngineEventMap[K], tid = turnId) {
    const event = { kind, data, v: 1, epoch: 'e', seq: ++seq, sessionId: id, ts: Date.now(), turnId: tid } as EngineEvent;
    flow.onEvent(event);
    return event;
  }
  function start(tid = 'ordinary', msg: string | null = 'u') {
    turnId = tid;
    state.busy = true;
    return emit('turn.start', { turnId: tid, startedBy: msg === null ? 'engine' : 'message',
      messageIds: msg === null ? [] : [msg], startedAt: Date.now() });
  }
  function sent() {
    expect(send).toHaveBeenCalled();
    return send.mock.calls.at(-1)![0];
  }
  function check(tid = 'check') { return start(tid, sent().messageId); }
  function end(outcome: EngineTurnEnd['outcome'] = 'ok', compacted?: boolean) {
    state.busy = false;
    const tid = turnId;
    turnId = undefined;
    return emit('turn.end', { outcome, compacted }, tid);
  }
  function boundary(phase: EngineCompaction['phase'], trigger: EngineCompaction['trigger'] = 'manual',
      tid = turnId, extra: Partial<EngineCompaction> = {}) {
    return emit('compaction', { phase, trigger, ...extra }, tid);
  }
  function context(usedTokens: number | null, windowTokens: number | null = 200_000) {
    return emit('context', { usedTokens, windowTokens, percent: null, estimated: false, asOf: Date.now() });
  }
  function request(focus = '', subagent = false) {
    const result = flow.requestCompaction({ name: 'request_compaction', sessionId: id, turnId, args: { focus }, subagent });
    const part = result.content[0];
    return part.type === 'text' ? part.text : '';
  }
  function ask(focus = '', tid = 'ordinary') {
    start(tid);
    request(focus);
    end();
  }
  function expire() {
    advisor.observeContext(150_000, 200_000, 300_000);
    vi.advanceTimersByTime(300_001);
  }
  function precheck() {
    state.resetPending = true;
    advisor.observeContext(130_000, 200_000);
  }
  async function prompt() {
    expire();
    expect(await flow.beforeSend(message('p', '压缩后发送'))).toBe(true);
    return cards.list().find(p => p.kind === 'compact')!.id;
  }
  return { flow, io, decisions, changed, cards, advisor, state, phases, held, queue, delivered, restart,
    send, sent, invoke, handoff, interrupt, error, estimate, reminder, emit, start, check, end, context,
    boundary, request, ask, expire, prompt, precheck, provisional };
}

describe('清单、手动与原生压缩', () => {
  it('清单只发一次，末次模型重点在前，用户重点在后，完成后不自动续跑', async () => {
    const h = setup();
    h.advisor.observeContext(42_000, 200_000);
    expect(await h.flow.beforeSend(message('m', '  /compact  用户 \n  重点 '))).toBe(true);
    expect(h.sent()).toMatchObject({ source: 'system', meta: { origin: 'compact-check' },
      content: [{ type: 'text', text: checklist }] });
    expect(h.flow.snapshot()).toEqual({ origin: 'manual', phase: 'check', startedAt: 10_000, before: 42_000 });
    h.check();
    expect(h.flow.compactContext('before')).toBeNull();
    expect(h.request('旧')).toBe(scheduled);
    expect(h.request('  模型\n \t重点   ')).toBe(scheduled);
    const end = h.end();
    h.flow.onEvent(end);
    h.emit('turn.end', { outcome: 'ok' }, 'check');
    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(h.invoke.mock.calls[0][0]).toBe('模型 重点 用户 重点');
    h.start('synthetic', null);
    h.boundary('running');
    h.boundary('done', 'manual', 'synthetic', { afterTokens: 321 });
    expect(h.flow.snapshot()).toMatchObject({ phase: 'restore', after: 321 });
    expect(h.flow.compactContext('after')).toContain('保留原始要求');
    h.end('ok', true);
    await tick();
    expect(h.phases.map(p => p.phase)).toEqual(['check', 'compact', 'restore', 'done']);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.decisions.takeCompactRequest).toHaveBeenCalledTimes(1);
    expect(h.decisions.markCompacted).toHaveBeenCalledTimes(1);
    expect(h.flow.busy).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    const snapshot = h.flow.snapshot()!;
    snapshot.phase = 'failed';
    expect(h.flow.snapshot()?.phase).toBe('done');
    expect(await h.flow.beforeSend(message('u', '下一轮'))).toBe(false);
    expect(h.flow.snapshot()).toBeUndefined();
  });

  it('忙时只保留最后的手动命令，轮末读取 runtime 最终内容，撤回不执行', async () => {
    const h = setup();
    h.start();
    await h.flow.beforeSend(message('a', '/compact 旧'));
    await h.flow.beforeSend(message('b', '/compact 新'));
    expect([...h.queue.keys()]).toEqual(['b']);
    expect(h.flow.snapshot()).toMatchObject({ origin: 'manual', phase: 'waiting' });
    expect(h.flow.withdraw('b')).toEqual(message('b', '/compact 新'));
    expect(h.flow.snapshot()).toBeUndefined();
    h.end();
    expect(h.send).not.toHaveBeenCalled();

    h.start('next');
    await h.flow.beforeSend(message('c', '/compact 延迟'));
    h.queue.set('c', message('c', '/compact 最新版本'));
    expect(await h.flow.beforeSend(message('d', '普通插话'))).toBe(false);
    expect(h.send).not.toHaveBeenCalled();
    h.end();
    expect(h.queue.size).toBe(0);
    h.check();
    h.end();
    expect(h.invoke.mock.calls[0][0]).toBe('最新版本');
    expect(h.delivered).toEqual([]);
  });

  it('运行中手动与请求相遇只压一次，不把排队命令当正文发送', async () => {
    const h = setup('events');
    h.start();
    await h.flow.beforeSend(message('a', '/compact 手动'));
    h.request('自动');
    h.end();
    expect(h.invoke.mock.calls.map(c => c[0])).toEqual(['自动 手动']);
    h.boundary('done');
    await tick();
    expect(h.queue.size).toBe(0);
    expect(h.delivered).toEqual([]);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.sent().content).toEqual([{ type: 'text', text: AUTO_CONTINUE_TEXT }]);
  });

  it('自动边界满足请求，跳过待出队手动命令与阈值，重复信号只生成一份纪要提醒', async () => {
    const h = setup();
    h.state.hostThreshold = true;
    h.start();
    h.context(150_000);
    await h.flow.beforeSend(message('a', '/compact'));
    expect(h.request('子代理', true)).toContain('not from a subagent');
    expect(h.request()).toBe(checklist + '\n\n完成后以一行状态结束本轮。');
    h.boundary('done', 'auto');
    h.boundary('done', 'auto');
    h.end('ok', true);
    h.boundary('done', 'auto', 'ordinary');
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.sent().meta?.origin).toBe('continue');
    expect(h.advisor.observeCompact).toHaveBeenCalledTimes(1);
    expect(h.decisions.markCompacted).toHaveBeenCalledTimes(1);
    expect(h.decisions.takeReminders('a', sid)).toEqual([expect.stringContaining('保留原始要求')]);
    expect(h.decisions.takeReminders('a', sid)).toEqual([]);
    h.start('next');
    h.end();
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.held.release).not.toHaveBeenCalled();
  });

  it('PreCompact 只拦一次，清单轮内自动压缩抢先完成就直接放行', async () => {
    const h = setup();
    h.start();
    expect(h.flow.compactContext('before')).toBe(checklist +
      '\n\n上下文已到压缩线，先执行清单，然后立刻调用 request_compaction 并结束本轮。');
    expect(h.flow.compactContext('before')).toBeNull();
    expect(h.request()).toBe(scheduled);
    h.end('interrupted');
    expect(h.invoke).not.toHaveBeenCalled();
    await h.flow.beforeSend(message('m', '/compact'));
    h.check();
    h.request('重点');
    await h.flow.beforeSend(message('u', '正文'));
    h.boundary('running', 'auto');
    h.boundary('done', 'auto');
    h.end('ok', true);
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.delivered).toEqual([message('u', '正文')]);
    expect(h.flow.snapshot()).toMatchObject({ origin: 'manual', phase: 'done' });
  });

  it('手动清单轮失败与中断都放行 held，不遗留请求，下一轮恢复首份清单', async () => {
    const h = setup();
    for (const outcome of ['error', 'interrupted'] as const) {
      await h.flow.beforeSend(message('m', '/compact'));
      h.check(outcome);
      await h.flow.beforeSend(message(outcome, '正文'));
      h.request();
      h.end(outcome);
      expect(h.flow.snapshot()?.error).toBe(outcome === 'error' ? '整理失败' : '压缩已中断');
    }
    expect(h.delivered.map(item => item.messageId)).toEqual(['error', 'interrupted']);
    expect(h.decisions.takeCompactRequest).toHaveBeenCalledTimes(2);
    expect(h.decisions.resetCycle).toHaveBeenCalledTimes(2);
    expect(h.invoke).not.toHaveBeenCalled();
    h.start();
    expect(h.request()).toContain(checklist);
  });
});

describe('发送前卡片与 runtime 暂存', () => {
  it('命令、宿主注入、忙碌和未过期绕过卡片，过期按旧费用与秒数开卡', async () => {
    const h = setup();
    h.advisor.observeContext(150_000, 200_000, 300_000);
    vi.advanceTimersByTime(300_000);
    expect(await h.flow.beforeSend(message('p', '刚好到期'))).toBe(false);
    vi.advanceTimersByTime(1);
    expect(await h.flow.beforeSend(message('cmd', '  /help'))).toBe(false);
    expect(await h.flow.beforeSend(message('other', '/compaction'))).toBe(false);
    expect(await h.flow.beforeSend({ ...message('m', '/compact'), source: 'system' })).toBe(false);
    h.state.busy = true;
    expect(await h.flow.beforeSend(message('busy', '正在执行'))).toBe(false);
    h.state.busy = false;
    expect(await h.flow.beforeSend(message('p', '消息'))).toBe(true);
    expect(h.estimate).toHaveBeenCalledTimes(1);
    expect(h.estimate).toHaveBeenCalledWith(150_000, 300_000);
    expect(h.cards.list()).toEqual([expect.objectContaining({
      at: 310_001, kind: 'compact', seconds: 5, deadline: 315_001, held: false, usedTokens: 150_000,
      billing: 'api', options: { check: cost, direct: cost, handoff: cost },
    })]);
  });

  it('暂停与倒计时默认 check，撤回和同 ID 覆写只取 runtime 里的最终消息', async () => {
    const h = setup('events');
    const id = await h.prompt();
    await h.flow.beforeSend(message('q', '第二条'));
    await h.flow.beforeSend({ ...message('p', '改过的内容'), source: 'peer', mode: 'steer' });
    expect(h.cards.hold(id, true)).toBe(true);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.flow.withdraw('q')).toEqual(message('q', '第二条'));
    expect(h.cards.list().map(p => p.id)).toEqual([id]);
    h.cards.hold(id, false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.sent().content).toEqual([{ type: 'text', text: checklist }]);
    expect(h.cards.list()).toEqual([]);
    expect(await h.flow.choose(id, 'direct')).toMatchObject({ ok: false, reason: 'stale' });
    h.check();
    h.end();
    expect(h.invoke.mock.calls.map(c => c[0])).toEqual(['']);
    await h.flow.beforeSend(message('r', '第三条'));
    h.boundary('done');
    await tick();
    expect(h.delivered).toEqual([
      { ...message('p', '改过的内容'), source: 'peer', mode: 'steer' }, message('r', '第三条'),
    ]);
    expect(h.held.release).toHaveBeenCalledTimes(1);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.queue.size).toBe(0);
  });

  it('未过期仅 resetPending 直接整理，启动拒绝只退回触发者并允许重试', async () => {
    const h = setup();
    h.precheck();
    const refused = fault('CONFLICT', '启动被拒');
    h.send.mockRejectedValueOnce(refused);
    const draft = message('u', '保留');
    await expect(h.flow.beforeSend(draft)).rejects.toBe(refused);
    expect(h.sent().content).toEqual([{ type: 'text', text: checklist }]);
    expect(h.estimate).not.toHaveBeenCalled();
    expect(h.error).not.toHaveBeenCalled();
    expect(h.held.release).not.toHaveBeenCalled();
    expect(h.queue.size).toBe(0);
    expect(h.provisional.size).toBe(0);
    expect(h.flow.snapshot()).toMatchObject({ origin: 'presend', phase: 'failed', error: '无法启动压缩' });
    expect(vi.getTimerCount()).toBe(0);
    expect(await h.flow.beforeSend(draft)).toBe(true);
    expect(h.provisional.size).toBe(0);
    h.check();
    h.end('error');
    expect(h.delivered).toEqual([message('u', '保留')]);
  });

  it('开卡同步重入追加与直接选择，卡片失败或晚答只收尾一次', async () => {
    const h = setup('events');
    h.changed.mockImplementationOnce(() => {
      const id = h.cards.list()[0].id;
      void h.flow.beforeSend(message('extra', '开卡期间追加'));
      void h.flow.choose(id, 'direct');
    });
    h.expire();
    await h.flow.beforeSend(message('p', '第一条'));
    await tick();
    expect(h.estimate).toHaveBeenCalledTimes(1);
    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(h.send).not.toHaveBeenCalled();
    h.boundary('failed');
    h.boundary('done');
    expect(h.delivered.map(m => m.messageId)).toEqual(['p', 'extra']);
    expect(h.held.release).toHaveBeenCalledTimes(1);
    expect(h.decisions.resetCycle).toHaveBeenCalledTimes(1);
    expect(h.decisions.markCompacted).not.toHaveBeenCalled();
    expect(h.flow.snapshot()).toMatchObject({ origin: 'presend', phase: 'failed' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['estimate', 'open', 'changed'])('开卡异常 %s 立即撤下本卡、报错并放行一次', async source => {
    const h = setup();
    const fail = () => { throw new Error('开卡异常'); };
    if (source === 'estimate') h.estimate.mockImplementationOnce(fail);
    if (source === 'open') vi.spyOn(h.cards, 'compact').mockImplementationOnce(fail);
    if (source === 'changed') h.changed.mockImplementationOnce(fail);
    h.expire();
    await h.flow.beforeSend(message('p', '不能丢'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.cards.list()).toEqual([]);
    expect(h.delivered).toEqual([message('p', '不能丢')]);
    expect(h.held.release).toHaveBeenCalledTimes(1);
    expect(h.error).toHaveBeenCalledTimes(1);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.flow.busy).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('最后一条撤回只撤压缩卡，保留其他问题，过期点击不消费新卡', async () => {
    const h = setup();
    const first = await h.prompt();
    const intent = h.cards.intent('其他问题');
    h.flow.withdraw('p');
    expect(h.cards.list().map(p => p.kind)).toEqual(['intent']);
    expect(h.flow.busy).toBe(false);
    await h.flow.beforeSend(message('n', '下一张'));
    const second = h.cards.list().find(p => p.kind === 'compact')!.id;
    expect(await h.flow.choose(first, 'direct')).toMatchObject({ ok: false });
    expect(h.cards.list().map(p => p.id)).toContain(second);
    h.cards.cancel();
    await tick();
    expect(await intent).toEqual({ outcome: 'cancelled' });
    expect(h.delivered).toEqual([message('n', '下一张')]);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.invoke).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('交接确认前保留原队列，成功只消费已交接的批次，后到消息仍放行', async () => {
    const h = setup();
    const gate = deferred<void>();
    const transferred: EngineMessage[] = [];
    h.handoff.mockImplementation(async ({ record, signal }) => {
      expect(record).toBe(false);
      const batch = [...h.queue.keys()];
      await gate.promise;
      if (!signal.aborted) for (const key of batch) transferred.push(h.held.take(key)!);
      return { ok: true };
    });
    const id = await h.prompt();
    await h.flow.beforeSend(message('q', '第二条'));
    await h.flow.choose(id, 'handoff');
    expect([...h.queue.keys()]).toEqual(['p', 'q']);
    await h.flow.beforeSend(message('r', '稍后追加'));
    gate.resolve();
    await tick();
    expect(transferred.map(m => m.messageId)).toEqual(['p', 'q']);
    expect(h.delivered).toEqual([message('r', '稍后追加')]);
    expect(h.flow.busy).toBe(false);
    expect(h.error).not.toHaveBeenCalled();
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it.each(['reject', 'result'])('交接失败 %s 报旧文案并退回原顺序发送', async failure => {
    const h = setup();
    if (failure === 'reject') h.handoff.mockRejectedValueOnce(new Error('不可用'));
    else h.handoff.mockResolvedValueOnce({ ok: false, error: '不可用' });
    const id = await h.prompt();
    await h.flow.beforeSend(message('q', '第二条'));
    await h.flow.choose(id, 'handoff');
    await tick();
    expect(h.error.mock.calls).toEqual([['新会话交接启动失败，改为直接发送：不可用']]);
    expect(h.delivered.map(m => m.messageId)).toEqual(['p', 'q']);
    expect(h.held.release).toHaveBeenCalledTimes(1);
  });
});

describe('直入清单的发送受理与撤回', () => {
  it.each(['presend', 'manual'])('%s 等待受理，成功后不因清单中断撤销已接收输入', async origin => {
    const h = setup();
    h.precheck();
    const sent = deferred<SendResult>();
    h.send.mockReturnValueOnce(sent.promise);
    const draft = message('draft', origin === 'manual' ? '/compact 保留' : '第一条');
    const accepted = vi.fn();
    const calling = h.flow.beforeSend(draft).then(accepted);
    const extra = message('next', '明确接收');
    expect(await h.flow.beforeSend(extra)).toBe(true);
    await tick();
    expect(accepted).not.toHaveBeenCalled();
    expect([...h.provisional.keys()]).toEqual(origin === 'manual' ? [] : ['draft']);
    expect(h.delivered).toEqual([]);
    sent.resolve({ state: 'queued' });
    await calling;
    expect(accepted.mock.calls).toEqual([[true]]);
    expect(h.provisional.size).toBe(0);
    expect(h.delivered).toEqual([]);
    h.check();
    h.end('interrupted');
    expect(h.delivered).toEqual(origin === 'manual' ? [extra] : [draft, extra]);
    expect(h.held.release).toHaveBeenCalledTimes(1);
  });

  it.each(['throw', 'reject', 'duplicate'])('预检 %s 原调用可恢复，期间确认的输入仍按序发送', async kind => {
    const h = setup();
    h.precheck();
    const error = fault('CONFLICT', '清单未被接受');
    const draft = message('draft', '草稿');
    const extra = message('extra', '已确认追加');
    const later = message('later', '已确认末条');
    const withdrawn = message('undo', '已撤回');
    const accepted: Promise<boolean>[] = [];
    h.send.mockImplementationOnce(() => {
      accepted.push(h.flow.beforeSend(extra), h.flow.beforeSend(withdrawn), h.flow.beforeSend(later));
      h.flow.withdraw('undo');
      if (kind === 'throw') throw error;
      if (kind === 'reject') return Promise.reject(error);
      return Promise.resolve<SendResult>({ state: 'duplicate' });
    });
    const result = await h.flow.beforeSend(draft).catch(e => e);
    if (kind === 'duplicate') expect(result).toMatchObject({ error: { code: 'CONFLICT', message: '无法启动压缩' } });
    else expect(result).toBe(error);
    expect(await Promise.all(accepted)).toEqual([true, true, true]);
    expect(h.delivered).toEqual([extra, later]);
    expect(h.queue.size).toBe(0);
    expect(h.provisional.size).toBe(0);
    expect(h.restart).toEqual([]);
    expect(h.held.settle.mock.calls).toEqual([['draft', expect.any(String), false]]);
    expect(h.error).not.toHaveBeenCalled();
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.flow.busy).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('空闲手动异步拒绝由调用方处理，已确认的追加消息独立放行', async () => {
    const h = setup();
    const pending = deferred<SendResult>();
    const refused = new Error('原始拒绝');
    h.send.mockReturnValueOnce(pending.promise);
    const result = h.flow.beforeSend(message('manual', '/compact 重点')).catch(e => e);
    const user = message('u', '插话');
    expect(await h.flow.beforeSend(user)).toBe(true);
    pending.reject(refused);
    expect(await result).toBe(refused);
    expect(h.held.settle).not.toHaveBeenCalled();
    expect(h.delivered).toEqual([user]);
    expect(h.error).not.toHaveBeenCalled();
    expect(h.decisions.resetCycle).toHaveBeenCalledTimes(1);
  });

  it.each(['replace', 'withdraw', 'reuse'])('直入预检未决时 %s 不误删新版，也不复活已撤回内容', async action => {
    const h = setup();
    h.precheck();
    const pending = deferred<SendResult>();
    h.send.mockReturnValueOnce(pending.promise);
    const draft = message('same', '未确认');
    const newer = message('same', '用户重发版本');
    const second = message('second', '已确认');
    const result = h.flow.beforeSend(draft);
    expect(await h.flow.beforeSend(second)).toBe(true);
    if (action !== 'replace') expect(h.flow.withdraw('same')).toEqual(draft);
    if (action !== 'withdraw') expect(await h.flow.beforeSend(newer)).toBe(true);
    pending.reject(new Error('拒绝'));
    await expect(result).rejects.toThrow('拒绝');
    expect(h.delivered).toEqual(action === 'replace' ? [newer, second] : action === 'reuse' ? [second, newer] : [second]);
    expect(h.queue.size).toBe(0);
    expect(h.restart).toEqual([]);
  });

  it.each(['close', 'restart', 'timeout', 'quota'])('%s 未确认的触发者不能被恢复或转交，旧返回无效', async reason => {
    const h = setup();
    h.precheck();
    const pending = deferred<SendResult>();
    h.send.mockReturnValueOnce(pending.promise);
    const result = h.flow.beforeSend(message('draft', '未确认')).catch(e => e);
    const accepted = message('accepted', '已确认');
    await h.flow.beforeSend(accepted);
    if (reason === 'close') h.flow.close();
    else if (reason === 'timeout') await vi.advanceTimersByTimeAsync(COMPACT_TIMEOUT_MS);
    else h.flow.cancel(reason === 'quota' ? 'quota' : 'restart');
    expect(await result).toMatchObject({ error: { code: reason === 'timeout' ? 'TIMEOUT' : 'CANCELLED' } });
    pending.resolve({ state: 'started' });
    await tick();
    expect(h.held.settle).toHaveBeenCalledTimes(1);
    expect(h.provisional.size).toBe(0);
    expect([...h.queue.values()]).toEqual(reason === 'quota' ? [accepted] : []);
    expect(h.restart).toEqual(reason === 'quota' ? [] : [accepted]);
    expect(h.delivered).toEqual([]);
    expect(h.error).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('已开轮证明受理，迟到的发送拒绝不重发、不撤销', async () => {
    const h = setup();
    h.precheck();
    const pending = deferred<SendResult>();
    h.send.mockReturnValueOnce(pending.promise);
    const draft = message('draft', '已受理');
    const result = h.flow.beforeSend(draft);
    h.check();
    expect(await result).toBe(true);
    pending.reject(new Error('旧返回'));
    h.end('error');
    await tick();
    expect(h.held.settle.mock.calls).toEqual([['draft', expect.any(String), true]]);
    expect(h.delivered).toEqual([draft]);
    expect(h.error).not.toHaveBeenCalled();
  });

  it.each(['hold', 'commit', 'rollback'])('暂存写入 %s 失败也能收到原调用结果，拒绝的草稿不可恢复投递', async kind => {
    const h = setup();
    h.precheck();
    const storage = fault('CONFLICT', '队列写入失败');
    const rejected = fault('CONFLICT', '清单被拒');
    if (kind === 'hold') h.held.hold.mockImplementationOnce(() => { throw storage; });
    else h.held.settle.mockImplementationOnce(() => { throw storage; });
    if (kind === 'rollback') h.send.mockRejectedValueOnce(rejected);
    const result = await h.flow.beforeSend(message('draft', '待恢复草稿')).catch(e => e);
    expect(result).toBe(kind === 'rollback' ? rejected : storage);
    expect(h.error.mock.calls).toEqual(kind === 'rollback' ? [['队列写入失败']] : []);
    if (kind === 'hold') expect(h.send).not.toHaveBeenCalled();
    if (kind === 'commit') expect(h.held.settle.mock.calls.map(c => c[2])).toEqual([true, false]);
    h.flow.close();
    expect(h.delivered).toEqual([]);
    expect(h.restart).toEqual([]);
    expect([...h.provisional.keys()]).toEqual(kind === 'rollback' ? ['draft'] : []);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('取清单时关停即拒绝原调用，不调用发送也不恢复草稿', async () => {
    const h = setup();
    h.precheck();
    vi.mocked(h.decisions.compactContext).mockImplementationOnce(() => {
      h.flow.close();
      return checklist;
    });
    await expect(h.flow.beforeSend(message('draft', '未受理'))).rejects.toThrow('服务正在关闭');
    expect(h.send).not.toHaveBeenCalled();
    expect(h.provisional.size).toBe(0);
    expect(h.queue.size).toBe(0);
    expect(h.held.release).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['check', 'direct'] as const)('已确认的卡片 %s 启动失败仍按旧语义放行', async choice => {
    const h = setup();
    const id = await h.prompt();
    await h.flow.beforeSend(message('next', '后续'));
    const refused = fault('CONFLICT', '已确认后启动失败');
    if (choice === 'check') h.send.mockRejectedValueOnce(refused);
    else h.invoke.mockImplementationOnce(() => { throw refused; });
    await h.flow.choose(id, choice);
    await tick();
    expect(h.error.mock.calls).toEqual([['已确认后启动失败']]);
    expect(h.delivered.map(m => m.messageId)).toEqual(['p', 'next']);
    expect(h.held.settle).not.toHaveBeenCalled();
    expect(h.held.release).toHaveBeenCalledTimes(1);
  });
});

describe('边界、回合和调用返回的顺序', () => {
  it.each(['return', 'done', 'end'])('合成轮 %s 最后到，三项齐全才续接且只续接一次', async last => {
    const h = setup();
    const rpc = deferred<void>();
    h.invoke.mockReturnValueOnce(rpc.promise);
    h.ask('  保留\n状态 ');
    expect(h.invoke.mock.calls[0][0]).toBe('保留 状态');
    h.start('compact', null);
    h.boundary('running');
    const done = () => h.boundary('done', 'manual', 'compact');
    const finish = () => h.end('ok', true);
    if (last !== 'return') rpc.resolve();
    if (last !== 'done') done();
    if (last !== 'end') finish();
    await tick();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.flow.busy).toBe(true);
    if (last === 'return') rpc.resolve();
    if (last === 'done') done();
    if (last === 'end') finish();
    await tick();
    done();
    h.emit('turn.end', { outcome: 'ok' }, 'compact');
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.sent()).toMatchObject({
      source: 'system', content: [{ type: 'text', text: AUTO_CONTINUE_TEXT }], meta: { origin: 'continue' },
    });
    expect(h.phases.map(p => p.phase)).toEqual(['check', 'compact', 'restore', 'done']);
    expect(h.decisions.takeCompactRequest).toHaveBeenCalledTimes(1);
    expect(h.decisions.markCompacted).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['return', 'done'])('无合成轮 %s 先到不算完整成功，只有压缩事件也能收尾', async first => {
    const h = setup('events');
    const rpc = deferred<void>();
    h.invoke.mockReturnValueOnce(rpc.promise);
    h.ask();
    if (first === 'return') rpc.resolve();
    else h.boundary('done');
    await tick();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.flow.busy).toBe(true);
    if (first === 'done') rpc.resolve();
    else h.boundary('done');
    await tick();
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.flow.busy).toBe(false);
    expect(h.flow.snapshot()?.phase).toBe('done');
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['interrupted', 'error'] as const)('普通轮 %s 丢弃请求并复位，下一轮不触发旧请求', outcome => {
    const h = setup();
    h.start();
    h.request('过期重点');
    const event = h.end(outcome);
    h.flow.onEvent(event);
    h.start('next');
    h.end();
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.decisions.resetCycle).toHaveBeenCalledTimes(1);
    expect(h.decisions.takeCompactRequest).toHaveBeenCalledTimes(2);
    h.start('retry');
    expect(h.request()).toContain(checklist);
  });

  it.each(['interrupted', 'error'] as const)('已有 done 但合成轮 %s 时不续接，held 仍投递', async outcome => {
    const h = setup();
    h.ask();
    h.start('s', null);
    h.boundary('done');
    await tick();
    if (outcome === 'error') await h.flow.beforeSend(message('u', '待投'));
    h.end(outcome, true);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.flow.snapshot()?.phase).toBe('failed');
    expect(h.delivered).toEqual(outcome === 'error' ? [message('u', '待投')] : []);
    expect(h.decisions.markCompacted).toHaveBeenCalledTimes(1);
    expect(h.decisions.resetCycle).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['held', 'pending'])('request 成功优先投递已有 %s，禁止追加自动续跑', async kind => {
    const h = setup('events');
    h.ask();
    if (kind === 'held') {
      await h.flow.beforeSend(message('p', '等待投递'));
      h.queue.set('p', message('p', '新内容'));
    } else h.state.pending = true;
    h.boundary('done');
    await tick();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.delivered).toEqual(kind === 'held' ? [message('p', '新内容')] : []);
    expect(h.flow.snapshot()?.phase).toBe('done');
  });

  it.each(['throw', 'reject', 'event'])('启动失败 %s 与重复终态只复位一次，重试能发新清单', async mode => {
    const h = setup('events');
    const refused = fault('UNSUPPORTED', '压缩暂不可用');
    if (mode === 'throw') h.invoke.mockImplementationOnce(() => { throw refused; });
    else h.invoke.mockRejectedValueOnce(refused);
    h.ask();
    if (mode === 'event') h.boundary('failed', 'manual', undefined, { error: refused.error });
    await tick();
    h.boundary('failed');
    h.boundary('done');
    expect(h.error.mock.calls).toEqual(mode === 'event' ? [] : [['压缩暂不可用']]);
    expect(h.decisions.resetCycle).toHaveBeenCalledTimes(1);
    expect(h.decisions.markCompacted).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.flow.snapshot()?.phase).toBe('failed');
    expect(vi.getTimerCount()).toBe(0);
    h.start('next');
    expect(h.request()).toContain(checklist);
  });

  it('迟到的 RPC 拒绝不能终止新流程，已确认的 done 不足以越过拒绝自动续跑', async () => {
    const h = setup('events');
    const first = deferred<void>();
    const next = deferred<void>();
    h.invoke.mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise);
    h.ask('1');
    h.flow.cancel();
    h.ask('2', 'second');
    first.reject(new Error('迟到'));
    h.boundary('done');
    await tick();
    expect(h.flow.busy).toBe(true);
    expect(h.error).not.toHaveBeenCalled();
    expect(h.decisions.markCompacted).not.toHaveBeenCalled();
    h.boundary('running');
    h.boundary('done');
    next.reject(fault('ENGINE_UNAVAILABLE', '恢复驱动失败'));
    await tick();
    expect(h.error.mock.calls).toEqual([['恢复驱动失败']]);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.decisions.markCompacted).toHaveBeenCalledTimes(1);
    expect(h.decisions.resetCycle).toHaveBeenCalledTimes(1);
    expect(h.flow.snapshot()?.phase).toBe('failed');
  });

  it('未开轮与错误 ID 的轮末、其他会话、旧 epoch 和重放都不消费请求', async () => {
    const h = setup();
    const snapshot = createEngineSessionState();
    snapshot.lastTurn = { turnId: 'old', startedBy: 'engine', startedAt: 1, messageIds: [], outcome: 'ok', endedAt: 2 };
    snapshot.compaction = { trigger: 'manual', phase: 'done' };
    h.emit('snapshot', { state: snapshot, turnMessages: [] });
    h.emit('turn.end', { outcome: 'ok' }, 'old');
    await h.flow.beforeSend(message('m', '/compact'));
    h.start('wrong', 'wrong-message');
    h.end();
    expect(h.decisions.takeCompactRequest).not.toHaveBeenCalled();
    h.check();
    h.request();
    const end: EngineEvent = {
      v: 1, epoch: 'e', kind: 'turn.end', sessionId: sid, turnId: 'check',
      data: { outcome: 'ok' }, seq: 100, ts: Date.now(),
    };
    h.flow.onEvent({ ...end, epoch: 'another' });
    h.flow.onEvent({ ...end, sessionId: 'another' });
    h.flow.onEvent({ ...end, seq: 1 });
    expect(h.invoke).not.toHaveBeenCalled();
    h.end();
    await tick();
    h.boundary('done');
    h.emit('turn.end', { outcome: 'ok' }, 'unknown');
    h.start('not-synthetic', 'msg');
    h.end();
    expect(h.decisions.markCompacted).not.toHaveBeenCalled();
    expect(h.flow.busy).toBe(true);
    h.start('real', null);
    h.boundary('done', 'manual', 'wrong');
    h.boundary('done', 'auto');
    h.end();
    expect(h.flow.busy).toBe(true);
    h.boundary('done', 'manual', 'real');
    expect(h.flow.busy).toBe(false);
    expect(h.decisions.takeCompactRequest).toHaveBeenCalledTimes(1);
  });
});

describe('阈值、提醒和闲置', () => {
  it('后台忙保留阈值，达到安全点才消费一次，失败后无新用量不重发', async () => {
    const h = setup();
    h.state.hostThreshold = true;
    h.state.canReset = false;
    h.start();
    h.context(150_000, 1_000_000);
    h.context(150_000, 1_000_000);
    h.end();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.reminder).not.toHaveBeenCalled();
    h.state.canReset = true;
    h.start('next');
    h.end();
    await tick();
    expect(h.flow.snapshot()).toMatchObject({ phase: 'check', origin: 'threshold' });
    h.check();
    h.end('error');
    h.start('again');
    h.end();
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it('未被受理的阈值清单保留到下个安全点，发起时重新核对宿主策略', async () => {
    const h = setup();
    h.state.hostThreshold = true;
    h.start();
    h.context(130_000);
    h.send.mockRejectedValueOnce(new Error('未开启'));
    h.end();
    await tick();
    h.state.hostThreshold = false;
    h.start('native');
    h.end();
    expect(h.send).toHaveBeenCalledTimes(1);
    h.state.hostThreshold = true;
    h.start('host');
    h.end();
    expect(h.send).toHaveBeenCalledTimes(2);
  });

  it('低于阈值、原生策略和已确认自动压缩均不触发；提醒按旧档位且请求期间静默', () => {
    const h = setup();
    h.state.hostThreshold = true;
    h.start();
    h.context(130_000);
    h.context(129_999);
    h.end();
    expect(h.send).not.toHaveBeenCalled();
    h.state.hostThreshold = false;
    h.start('n');
    h.context(130_000);
    h.context(130_001);
    expect(h.reminder).toHaveBeenCalledTimes(1);
    expect(h.reminder.mock.calls[0][0]).toContain('Context: 130k of 200k tokens used.');
    h.context(156_000);
    expect(h.reminder.mock.calls[1][0]).toBe('Context: 156k of 200k tokens used. request_compaction remains available.');
    h.request();
    h.context(189_000);
    expect(h.reminder).toHaveBeenCalledTimes(2);
    h.end('interrupted');
    h.state.hostThreshold = true;
    h.start('auto');
    h.context(160_000);
    h.end('ok', true);
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    h.boundary('done', 'auto', 'auto');
    h.start('next');
    h.end();
    expect(h.send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['no-request', 'request', 'auto'])('闲置 %s 保持静默，不重复压缩也不续接', async kind => {
    const h = setup('events');
    h.state.hostThreshold = true;
    expect(h.flow.startIdle('看门狗原文')).toBe(true);
    expect(h.flow.startIdle('不可重入')).toBe(false);
    expect(h.sent()).toMatchObject({ source: 'system', meta: { origin: 'idle-check' },
      content: [{ type: 'text', text: '看门狗原文' }] });
    h.check();
    h.context(150_000);
    expect(h.flow.quiet).toBe(true);
    if (kind !== 'no-request') h.request('保留交接');
    if (kind === 'auto') h.boundary('done', 'auto');
    h.end();
    if (kind === 'request') {
      expect(h.flow.quiet).toBe(true);
      expect(h.flow.snapshot()).toMatchObject({ origin: 'idle', phase: 'compact' });
      h.boundary('done');
    }
    await tick();
    expect(h.invoke.mock.calls.map(call => call[0])).toEqual(kind === 'request' ? ['保留交接'] : []);
    expect(h.flow.quiet).toBe(false);
    expect(h.flow.busy).toBe(false);
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it('正在工作或有队列不发闲置检查，idle-check 被用户插话后不再静默', async () => {
    const h = setup('events');
    h.state.busy = true;
    expect(h.flow.startIdle('忙')).toBe(false);
    h.state.busy = false;
    h.state.pending = true;
    expect(h.flow.startIdle('队列')).toBe(false);
    h.state.pending = false;
    h.flow.startIdle('闲置');
    h.check();
    expect(await h.flow.beforeSend(message('p', '用户插话'))).toBe(false);
    expect(h.flow.quiet).toBe(false);
    h.request();
    h.end();
    expect(h.flow.quiet).toBe(false);
    await h.flow.beforeSend(message('q', '压缩期间追加'));
    h.boundary('done');
    await tick();
    expect(h.delivered).toEqual([message('q', '压缩期间追加')]);
    expect(h.send).toHaveBeenCalledTimes(1);
  });
});

describe('取消、竞争、超时和资源回收', () => {
  it.each(['no-turn', 'rpc', 'running', 'missing-done', 'restore'])('五分钟 %s 超时中断一次，迟到不能续跑', async kind => {
    const h = setup(kind === 'rpc' ? 'events' : 'turn');
    const rpc = deferred<void>();
    if (kind === 'rpc') h.invoke.mockReturnValueOnce(rpc.promise);
    h.ask();
    if (!['no-turn', 'rpc'].includes(kind)) h.start('s', null);
    if (kind === 'restore') h.boundary('done');
    if (kind === 'missing-done') h.end('ok', true);
    await vi.advanceTimersByTimeAsync(COMPACT_TIMEOUT_MS - 1);
    if (kind === 'running') {
      h.boundary('running');
      h.boundary('running');
    }
    expect(h.interrupt).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const waiting = kind === 'running' || kind === 'restore';
    expect(h.interrupt.mock.calls).toEqual(kind === 'missing-done' ? [] : [[waiting ? 's' : undefined]]);
    expect(h.invoke.mock.calls[0][1].aborted).toBe(true);
    expect(h.flow.snapshot()?.error).toBe('压缩超时');
    expect(h.flow.busy).toBe(waiting);
    rpc.resolve();
    h.boundary('done');
    h.end('ok', true);
    await vi.advanceTimersByTimeAsync(COMPACT_TIMEOUT_MS);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.decisions.markCompacted).toHaveBeenCalledTimes(kind === 'restore' ? 1 : 0);
    expect(h.decisions.resetCycle).toHaveBeenCalledTimes(kind === 'restore' ? 0 : 1);
    expect(h.interrupt).toHaveBeenCalledTimes(kind === 'missing-done' ? 0 : 1);
    expect(h.flow.snapshot()).toMatchObject({ phase: 'failed', error: '压缩超时' });
    expect(h.flow.busy).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('清单发送未开轮有上限，真实清单开轮后不按压缩计时', async () => {
    const h = setup();
    const previous = deferred<never>();
    h.send.mockReturnValueOnce(previous.promise);
    const result = expect(h.flow.beforeSend(message('m', '/compact'))).rejects.toThrow('压缩超时');
    await h.flow.beforeSend(message('u', '未开轮也不能丢'));
    await vi.advanceTimersByTimeAsync(COMPACT_TIMEOUT_MS);
    await result;
    expect(h.flow.snapshot()?.error).toBe('压缩超时');
    expect(h.delivered).toEqual([]);
    expect(h.restart).toEqual([message('u', '未开轮也不能丢')]);
    await h.flow.beforeSend(message('n', '/compact 新'));
    h.check();
    previous.reject(new Error('旧消息'));
    await vi.advanceTimersByTimeAsync(COMPACT_TIMEOUT_MS);
    expect(h.flow.snapshot()?.phase).toBe('check');
    expect(h.error).not.toHaveBeenCalled();
    expect(h.interrupt).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    h.end();
    expect(h.invoke.mock.calls[0][0]).toBe('新');
  });

  it('runtime 看门狗接手 running，TIMEOUT 后不重复中断、不续跑、只放行一次', async () => {
    const h = setup();
    h.io.runtimeWatchdog = true;
    h.ask();
    h.start('s', null);
    h.boundary('running');
    await h.flow.beforeSend(message('p', '消息'));
    expect(vi.getTimerCount()).toBe(0);
    h.boundary('failed', 'manual', 's', { error: fault('TIMEOUT', '压缩超时').error });
    h.boundary('done');
    expect(h.held.release).not.toHaveBeenCalled();
    expect(h.flow.busy).toBe(true);
    expect(h.flow.snapshot()).toMatchObject({ phase: 'compact', error: '压缩超时' });
    h.emit('turn.end', { outcome: 'interrupted' }, 'old');
    expect(h.held.release).not.toHaveBeenCalled();
    h.end('interrupted');
    await tick();
    expect(h.interrupt).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.flow.snapshot()).toMatchObject({ phase: 'failed', error: '压缩超时' });
    expect(h.held.release).toHaveBeenCalledTimes(1);
    expect(h.delivered).toEqual([message('p', '消息')]);
    expect(h.decisions.resetCycle).toHaveBeenCalledTimes(1);
  });

  it('主动取消与迟到事件幂等，旧回合不能污染新回合', async () => {
    const h = setup();
    h.ask();
    h.start('old', null);
    await h.flow.beforeSend(message('u', '保留'));
    h.flow.cancel();
    h.flow.cancel();
    expect(h.held.release).not.toHaveBeenCalled();
    h.end('interrupted');
    h.ask('新的', 'new');
    h.start('current', null);
    h.boundary('failed', 'manual', 'old');
    h.boundary('done', 'manual', 'old');
    h.emit('turn.end', { outcome: 'ok' }, 'old');
    await tick();
    expect(h.decisions.markCompacted).not.toHaveBeenCalled();
    expect(h.flow.busy).toBe(true);
    expect(h.delivered).toEqual([message('u', '保留')]);
    h.boundary('done');
    h.end();
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.decisions.resetCycle).toHaveBeenCalledTimes(1);
    expect(h.held.release).toHaveBeenCalledTimes(1);
  });

  it.each(['shutdown', 'switch', 'exit', 'restart'] as const)('%s 只转交重启队列一次，拒绝迟到回调', async reason => {
    const h = setup('events');
    const pending = deferred<void>();
    h.invoke.mockReturnValueOnce(pending.promise);
    h.ask();
    await h.flow.beforeSend(message('u', '保留'));
    if (reason === 'exit') h.emit('closed', { reason: 'crashed', resumable: true });
    else if (reason === 'restart') h.flow.cancel('restart');
    else h.flow.close(reason);
    h.flow.close();
    h.flow.close();
    pending.resolve();
    h.boundary('done');
    await tick();
    expect(h.invoke.mock.calls[0][1].aborted).toBe(true);
    expect(h.restart).toEqual([message('u', '保留')]);
    expect(h.held.release).toHaveBeenCalledTimes(1);
    expect(h.delivered).toEqual([]);
    expect(h.decisions.resetCycle).toHaveBeenCalledTimes(1);
    expect(h.decisions.markCompacted).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.flow.startIdle('关闭后')).toBe(false);
    expect(await h.flow.beforeSend(message('m', '/compact'))).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('交接中途切换中止旧交接，迟到失败不再转发', async () => {
    const h = setup();
    const handoff = deferred<{ ok: true }>();
    h.handoff.mockReturnValueOnce(handoff.promise);
    await h.flow.choose(await h.prompt(), 'handoff');
    h.flow.close('switch');
    expect(h.handoff.mock.calls[0][0].signal.aborted).toBe(true);
    handoff.reject(new Error('晚到'));
    await tick();
    expect(h.error).not.toHaveBeenCalled();
    expect(h.held.release.mock.calls).toEqual([['restart']]);
    expect(h.delivered).toEqual([]);
  });

  it('排空、关停与额度托管在卡片返回后再检查，额度期不消费事件、请求和暂存', async () => {
    for (const reason of ['restart', 'shutdown', 'quota'] as const) {
      const h = setup();
      const reply = h.flow.choose(await h.prompt(), 'direct');
      h.state.blocked = reason;
      await reply;
      await tick();
      h.start();
      h.boundary('running');
      h.boundary('done');
      h.end();
      expect(h.flow.startIdle('不可发送')).toBe(false);
      expect(await h.flow.beforeSend(message('m', '/compact'))).toBe(false);
      expect(h.invoke).not.toHaveBeenCalled();
      expect(h.send).not.toHaveBeenCalled();
      expect(h.held.release.mock.calls).toEqual(reason === 'quota' ? [] : [['restart']]);
      expect(h.decisions.takeCompactRequest).not.toHaveBeenCalled();
      expect(h.decisions.markCompacted).not.toHaveBeenCalled();
      expect(h.decisions.resetCycle).not.toHaveBeenCalled();
    }
  });

  it('同一宿主拒绝重复所有者，两个会话互不消费，关闭后可重建', async () => {
    const a = setup('events');
    expect(() => new CompactFlow(sid, a.io)).toThrow('会话正在压缩');
    const b = setup('events', a.decisions, '22222222-2222-4333-8444-555555555555');
    a.start();
    b.start();
    a.request('a');
    b.request('b');
    b.end();
    a.end();
    b.boundary('done');
    a.boundary('failed');
    await tick();
    expect(a.invoke.mock.calls[0][0]).toBe('a');
    expect(b.invoke.mock.calls[0][0]).toBe('b');
    expect(a.send).not.toHaveBeenCalled();
    expect(b.send).toHaveBeenCalledTimes(1);
    a.flow.close();
    expect(() => new CompactFlow(sid, a.io).close()).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('中断确认与延迟的手动命令', () => {
  it.each(['error', 'interrupted'] as const)('自动压缩后业务轮 %s 不再压第二次，手动等待项仍可撤', async outcome => {
    const h = setup();
    const command = message('m', '/compact 用户');
    h.start();
    h.request('本轮请求');
    await h.flow.beforeSend(command);
    h.boundary('running', 'auto');
    h.boundary('done', 'auto');
    h.end(outcome, true);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.flow.snapshot()).toMatchObject({ origin: 'manual', phase: 'waiting' });
    expect(h.flow.withdraw('m')).toEqual(command);
    expect(h.decisions.markCompacted).toHaveBeenCalledTimes(1);
    expect(h.decisions.resetCycle).not.toHaveBeenCalled();
    expect(h.flow.busy).toBe(false);
  });

  it.each(['restart', 'quota', 'switch'] as const)('等待手动命令时 %s 移交后不再发布假等待进度', async reason => {
    const h = setup();
    const command = message('m', '/compact 保留');
    h.start();
    await h.flow.beforeSend(command);
    if (reason === 'switch') h.flow.close(reason);
    else h.flow.cancel(reason);
    expect(h.flow.snapshot()).toBeUndefined();
    expect(h.flow.busy).toBe(false);
    expect(h.delivered).toEqual([]);
    expect(h.restart).toEqual(reason === 'quota' ? [] : [command]);
    expect([...h.queue.values()]).toEqual(reason === 'quota' ? [command] : []);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('等待轮末期间额度接管后超出上限，既不消耗托管项也不保留旧等待状态', async () => {
    const h = setup();
    const command = message('m', '/compact 保留');
    h.start();
    await h.flow.beforeSend(command);
    h.flow.cancel();
    h.state.blocked = 'quota';
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.flow.busy).toBe(false);
    expect(h.flow.snapshot()).toBeUndefined();
    expect([...h.queue.values()]).toEqual([command]);
    expect(h.decisions.takeCompactRequest).not.toHaveBeenCalled();
    expect(h.decisions.resetCycle).not.toHaveBeenCalled();
    expect(h.held.release).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['ok', 'error'] as const)('轮末 %s 手动出队写入失败保留原 ID，不把命令当正文放行', async outcome => {
    const h = setup();
    h.start();
    const command = message('m', '/compact 重要');
    h.request('模型重点');
    await h.flow.beforeSend(command);
    h.held.take.mockImplementationOnce(() => { throw fault('CONFLICT', '暂时无法出队'); });
    h.end(outcome);
    expect(h.error.mock.calls).toEqual([['暂时无法出队']]);
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.held.release).not.toHaveBeenCalled();
    expect(h.flow.snapshot()).toMatchObject({ phase: 'waiting', origin: 'manual' });
    expect(h.flow.withdraw('m')).toEqual(command);
    expect(h.flow.busy).toBe(false);
  });

  it.each(['reject', 'accept'])('中断后空闲提交替换命令 %s 只有真正受理才移除旧命令', async mode => {
    const h = setup();
    h.start();
    const original = message('old', '/compact 原命令');
    await h.flow.beforeSend(original);
    h.end('interrupted');
    const pending = deferred<SendResult>();
    h.send.mockReturnValueOnce(pending.promise);
    const result = h.flow.beforeSend(message('new', '/compact 新命令')).catch(e => e);
    expect([...h.queue.values()]).toEqual([original]);
    if (mode === 'reject') {
      const refused = new Error('新命令未受理');
      pending.reject(refused);
      expect(await result).toBe(refused);
      expect(h.flow.withdraw('old')).toEqual(original);
    } else {
      pending.resolve({ state: 'started' });
      expect(await result).toBe(true);
      expect(h.queue.size).toBe(0);
      h.check();
      h.end();
      expect(h.invoke.mock.calls.map(c => c[0])).toEqual(['新命令']);
    }
    expect(h.held.release).not.toHaveBeenCalled();
  });

  it('真实 runtime 看门狗五分钟先发 TIMEOUT 再中断，确认轮末前 held 不动', async () => {
    const h = setup();
    h.io.runtimeWatchdog = true;
    const order: string[] = [];
    const watchdog = new CompactionWatchdog({
      currentTurnId: () => h.state.busy ? 's' : undefined,
      publish: data => {
        order.push(data.error?.code ?? '');
        h.emit('compaction', data, 's');
      },
      interrupt: turn => {
        order.push(turn);
        expect(h.flow.busy).toBe(true);
        expect(h.held.release).not.toHaveBeenCalled();
      },
    });
    cleanup.push(() => watchdog.reset());
    h.ask();
    h.start('s', null);
    watchdog.running('manual');
    h.boundary('running');
    await h.flow.beforeSend(message('u', '确认后发送'));
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(299_999);
    watchdog.running('manual');
    h.boundary('running');
    expect(order).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(order).toEqual(['TIMEOUT', 's']);
    expect(h.interrupt).not.toHaveBeenCalled();
    expect(watchdog.terminal()).toBe(false);
    expect(h.held.release).not.toHaveBeenCalled();
    h.end('interrupted');
    expect(h.delivered).toEqual([message('u', '确认后发送')]);
    expect(h.held.release).toHaveBeenCalledTimes(1);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.flow.snapshot()).toMatchObject({ phase: 'failed', error: '压缩超时' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['ordinary', 'idle'])('%s 失败仍执行已排队的手动命令，使用最后一版用户重点', async kind => {
    const h = setup();
    if (kind === 'idle') {
      h.flow.startIdle('空闲判断');
      h.check('idle');
    } else h.start();
    h.request('作废的模型重点');
    await h.flow.beforeSend(message('m', '/compact 等待'));
    h.queue.set('m', message('m', '/compact 更新后'));
    h.end('error');
    expect(h.sent().meta?.origin).toBe('compact-check');
    expect(h.flow.snapshot()).toMatchObject({ origin: 'manual', phase: 'check' });
    expect(h.held.take.mock.calls).toEqual([['m']]);
    expect(h.delivered).toEqual([]);
    h.check();
    h.end();
    expect(h.invoke.mock.calls.map(c => c[0])).toEqual(['更新后']);
  });

  it.each(['ordinary', 'idle'])('%s 主动中断和重复取消都保留命令，下次正常轮末才执行', async kind => {
    const h = setup();
    if (kind === 'idle') {
      h.flow.startIdle('空闲判断');
      h.check('idle');
    } else h.start();
    h.request('过期');
    const command = message('m', '/compact 不丢');
    await h.flow.beforeSend(command);
    h.flow.cancel();
    h.flow.cancel();
    h.end('interrupted');
    h.flow.cancel();
    expect(h.held.take).not.toHaveBeenCalled();
    expect(h.held.release).not.toHaveBeenCalled();
    expect([...h.queue.values()]).toEqual([command]);
    expect(h.flow.snapshot()).toMatchObject({ origin: 'manual', phase: 'waiting' });
    expect(h.send).toHaveBeenCalledTimes(kind === 'idle' ? 1 : 0);
    h.start('next');
    h.end();
    expect(h.sent().meta?.origin).toBe('compact-check');
    expect(h.held.take.mock.calls).toEqual([['m']]);
    expect(h.decisions.resetCycle).toHaveBeenCalledTimes(1);
    expect(h.invoke).not.toHaveBeenCalled();
    h.check();
    h.end();
    expect(h.invoke.mock.calls.map(c => c[0])).toEqual(['不丢']);
  });

  it.each(['reject', 'timeout'])('idle 未开轮 %s 后保留已确认的手动命令，撤回后不复活', async reason => {
    const h = setup();
    const pending = deferred<SendResult>();
    h.send.mockReturnValueOnce(pending.promise);
    expect(h.flow.startIdle('空闲判断')).toBe(true);
    const command = message('m', '/compact 延迟');
    expect(await h.flow.beforeSend(command)).toBe(true);
    if (reason === 'reject') pending.reject(fault('CONFLICT', '闲置未开轮'));
    else await vi.advanceTimersByTimeAsync(COMPACT_TIMEOUT_MS);
    await tick();
    expect(h.flow.snapshot()).toMatchObject({ phase: 'waiting', origin: 'manual' });
    expect(h.held.take).not.toHaveBeenCalled();
    expect(h.held.release).not.toHaveBeenCalled();
    expect(h.flow.withdraw('m')).toEqual(command);
    pending.resolve({ state: 'started' });
    h.start('later');
    h.end();
    await tick();
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.flow.busy).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['ordinary', 'idle'])('%s 原生超时后等待命令可撤，期间其他输入轮末才放行', async kind => {
    const h = setup();
    if (kind === 'idle') {
      h.flow.startIdle('空闲判断');
      h.check('idle');
    } else h.start();
    const command = message('m', '/compact 等待');
    await h.flow.beforeSend(command);
    h.boundary('running', 'auto');
    await vi.advanceTimersByTimeAsync(COMPACT_TIMEOUT_MS);
    const extra = message('q', '中断期间的插话');
    await h.flow.beforeSend(extra);
    expect(h.interrupt.mock.calls).toEqual([[kind]]);
    expect(h.held.release).not.toHaveBeenCalled();
    expect(h.held.take).not.toHaveBeenCalled();
    h.boundary('done', 'auto');
    h.end('interrupted');
    expect(h.held.release.mock.calls).toEqual([['send', 'm']]);
    expect(h.delivered).toEqual([extra]);
    expect(h.flow.withdraw('m')).toEqual(command);
    expect(h.decisions.markCompacted).not.toHaveBeenCalled();
    expect(h.flow.busy).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['local', 'runtime'])('%s 超时后 5 秒仍未确认只转重启，迟到终态不能改结论', async owner => {
    const h = setup();
    h.io.runtimeWatchdog = owner === 'runtime';
    h.ask();
    h.start('s', null);
    h.boundary('running');
    const first = message('a', '第一条');
    const next = message('b', '第二条');
    await h.flow.beforeSend(first);
    if (owner === 'local') {
      h.interrupt.mockResolvedValueOnce(true);
      await vi.advanceTimersByTimeAsync(COMPACT_TIMEOUT_MS);
    } else {
      h.boundary('failed', 'manual', 's', { error: fault('TIMEOUT', '压缩超时').error });
    }
    await h.flow.beforeSend(next);
    h.flow.cancel();
    h.emit('turn.end', { outcome: 'interrupted' }, 'different');
    h.boundary('done');
    await vi.advanceTimersByTimeAsync(4_999);
    expect(h.flow.busy).toBe(true);
    expect(h.held.release).not.toHaveBeenCalled();
    expect(h.flow.snapshot()).toMatchObject({ phase: 'compact', error: '压缩超时' });
    await vi.advanceTimersByTimeAsync(1);
    expect(h.flow.busy).toBe(false);
    expect(h.flow.snapshot()).toMatchObject({ phase: 'failed', error: '压缩超时' });
    expect(h.restart).toEqual([first, next]);
    expect(h.delivered).toEqual([]);
    h.boundary('done', 'manual', 's');
    h.end('ok', true);
    await vi.advanceTimersByTimeAsync(COMPACT_TIMEOUT_MS);
    expect(h.held.release.mock.calls).toEqual([['restart']]);
    expect(h.decisions.markCompacted).not.toHaveBeenCalled();
    expect(h.decisions.resetCycle).toHaveBeenCalledTimes(1);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.interrupt).toHaveBeenCalledTimes(owner === 'local' ? 1 : 0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('中断同步触发轮末，按失败收尾一次，既不续跑也不重挂计时', async () => {
    const h = setup();
    h.ask();
    h.start('s', null);
    h.boundary('running');
    await h.flow.beforeSend(message('a', '消息'));
    h.interrupt.mockImplementationOnce(() => h.end('ok', true));
    await vi.advanceTimersByTimeAsync(COMPACT_TIMEOUT_MS);
    expect(h.held.release.mock.calls).toEqual([['send']]);
    expect(h.flow.snapshot()).toMatchObject({ phase: 'failed', error: '压缩超时' });
    expect(h.interrupt.mock.calls).toEqual([['s']]);
    expect(h.send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('等待轮末期间切换、退出和重复关闭不向旧驱动投递', async () => {
    const h = setup();
    h.ask();
    h.start('s', null);
    h.interrupt.mockRejectedValueOnce(fault('CONFLICT', '中断失败'));
    await h.flow.beforeSend(message('u', '待恢复'));
    await vi.advanceTimersByTimeAsync(COMPACT_TIMEOUT_MS);
    expect(h.error.mock.calls).toEqual([['中断失败']]);
    expect(h.held.release).not.toHaveBeenCalled();
    h.flow.close('switch');
    h.emit('closed', { reason: 'crashed', resumable: true });
    h.end('interrupted');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.held.release.mock.calls).toEqual([['restart']]);
    expect(h.interrupt).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('无轮号主动中断没有结束证明，后到消息转重启，旧调用与游离终态无效', async () => {
    const h = setup('events');
    const pending = deferred<void>();
    h.invoke.mockReturnValueOnce(pending.promise);
    h.ask();
    await h.flow.beforeSend(message('u', '后到'));
    h.flow.cancel();
    h.flow.cancel();
    pending.resolve();
    h.boundary('done');
    await tick();
    expect(h.held.release.mock.calls).toEqual([['restart']]);
    expect(h.delivered).toEqual([]);
    expect(h.decisions.markCompacted).not.toHaveBeenCalled();
    expect(h.interrupt).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('回调重入和无后续请求', () => {
  it('restore 同步关闭不重挂旧计时器，晚到的 RPC 也不能写回', async () => {
    const h = setup('events');
    h.io.progress = value => {
      if (value?.phase === 'restore') h.flow.close('switch');
    };
    h.ask();
    await h.flow.beforeSend(message('p', '保留'));
    h.boundary('done');
    await tick();
    expect(vi.getTimerCount()).toBe(0);
    expect(h.restart).toEqual([message('p', '保留')]);
    expect(h.send).not.toHaveBeenCalled();
  });

  it('原生清单后没有请求时撤下检查进度，下一周期重新发清单', () => {
    const h = setup();
    h.start();
    expect(h.flow.compactContext('before')).toContain(checklist);
    h.end();
    expect(h.flow.snapshot()).toBeUndefined();
    expect(h.decisions.resetCycle).toHaveBeenCalledTimes(1);
    expect(h.invoke).not.toHaveBeenCalled();
    h.start('retry');
    expect(h.request()).toContain(checklist);
  });

  it('无轮号的超时先中断旧调用再转重启，不能让新投递成为中断目标', async () => {
    const h = setup('events');
    h.ask();
    await h.flow.beforeSend(message('u', '后续'));
    await vi.advanceTimersByTimeAsync(COMPACT_TIMEOUT_MS);
    expect(h.interrupt.mock.invocationCallOrder[0]).toBeLessThan(h.held.release.mock.invocationCallOrder[0]);
    expect(h.delivered).toEqual([]);
    expect(h.restart).toEqual([message('u', '后续')]);
    expect(h.send).not.toHaveBeenCalled();
  });

  it('手动发送还未开轮时拒绝无归属的工具调用', async () => {
    const h = setup();
    await h.flow.beforeSend(message('m', '/compact'));
    expect(() => h.request()).toThrow('当前回合不能请求压缩');
    h.check();
    expect(h.request()).toBe(scheduled);
  });

  it('额度期驱动退出也不复位或放行托管中的请求和队列', async () => {
    const h = setup('events');
    h.ask();
    await h.flow.beforeSend(message('p', '待转交'));
    h.state.blocked = 'quota';
    h.emit('closed', { reason: 'crashed', resumable: true });
    expect(h.decisions.resetCycle).not.toHaveBeenCalled();
    expect(h.held.release).not.toHaveBeenCalled();
    expect(h.queue.size).toBe(1);
  });

  it('终态发布时同步关停，已有暂存改为重启恢复', async () => {
    const h = setup('events');
    h.ask();
    await h.flow.beforeSend(message('p', '保留'));
    h.io.progress = value => {
      if (value?.phase === 'done') h.flow.close();
    };
    h.boundary('done');
    await tick();
    expect(h.held.release.mock.calls).toEqual([['restart']]);
  });

  it('没有经过工具装饰的 DecisionHost 请求也只取一次，空重点依旧有效', async () => {
    const h = setup('events');
    h.start();
    h.decisions.request_compaction({ sessionId: sid, name: 'request_compaction', args: {} });
    h.end();
    h.boundary('done');
    await tick();
    expect(h.decisions.takeCompactRequest).toHaveBeenCalledTimes(1);
    expect(h.invoke.mock.calls.map(c => c[0])).toEqual(['']);
    expect(h.sent().meta?.origin).toBe('continue');
  });
});

describe('无回合适配器的调用归属', () => {
  it('超时后游离 running 不占会话，新调用开启前的旧 done 不放行', async () => {
    const h = setup('events');
    h.ask();
    await vi.advanceTimersByTimeAsync(COMPACT_TIMEOUT_MS);
    h.boundary('running');
    expect(h.flow.busy).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    h.ask('new', 'new');
    h.boundary('done');
    await tick();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.decisions.markCompacted).not.toHaveBeenCalled();
    h.boundary('running');
    h.boundary('done');
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.decisions.markCompacted).toHaveBeenCalledTimes(1);
  });

  it('只有终态时按调用 signal 匹配，旧监听不抬高新游标', async () => {
    const h = setup('events');
    h.ask();
    const previous = h.invoke.mock.calls[0][1];
    h.flow.cancel();
    h.ask('next', 'next');
    const current = h.invoke.mock.calls[1][1];
    const done: EngineEvent = {
      v: 1, epoch: 'e', sessionId: sid, seq: 10, ts: Date.now(),
      kind: 'compaction', data: { trigger: 'manual', phase: 'done' },
    };
    h.flow.onEvent({ ...done, seq: 11 }, previous);
    await tick();
    expect(h.decisions.markCompacted).not.toHaveBeenCalled();
    h.flow.onEvent(done, current);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.decisions.markCompacted).toHaveBeenCalledTimes(1);
  });

  it('RPC 在 done 之后返回时再次核对空闲性', async () => {
    const h = setup('events');
    h.ask();
    h.boundary('done');
    h.state.busy = true;
    await tick();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.flow.snapshot()?.phase).toBe('done');
  });
});

describe('异常恢复和接入约束', () => {
  it('普通轮报错仍处理已排队的手动命令，不复用失败回合的请求', async () => {
    const h = setup();
    h.start();
    h.request('失败焦点');
    await h.flow.beforeSend(message('m', '/compact 用户'));
    h.end('error');
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.queue.size).toBe(0);
    expect(h.decisions.resetCycle).toHaveBeenCalledTimes(1);
    h.check();
    h.end();
    expect(h.invoke.mock.calls.map(c => c[0])).toEqual(['用户']);
  });

  it('普通轮中断不启动等待命令，仍可从原队列撤回', async () => {
    const h = setup();
    h.start();
    await h.flow.beforeSend(message('m', '/compact 用户'));
    h.end('interrupted');
    expect(h.send).not.toHaveBeenCalled();
    expect(h.flow.snapshot()?.phase).toBe('waiting');
    expect(h.flow.withdraw('m')).toEqual(message('m', '/compact 用户'));
    expect(h.flow.busy).toBe(false);
  });

  it('正常放行写入失败留下原队列，退至重启恢复且不发自动续跑', async () => {
    const h = setup('events');
    h.ask();
    await h.flow.beforeSend(message('p', '保留'));
    h.held.release.mockImplementationOnce(() => { throw fault('CONFLICT', '队列暂不可写'); });
    h.boundary('done');
    await tick();
    expect(h.held.release.mock.calls).toEqual([['send'], ['restart']]);
    expect(h.restart).toEqual([message('p', '保留')]);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.error.mock.calls).toEqual([['队列暂不可写']]);
  });

  it('拒绝暂存时不吞掉错误、不开卡，不留假忙', async () => {
    const h = setup();
    h.expire();
    h.held.hold.mockImplementationOnce(() => { throw new Error('暂存拒绝'); });
    await expect(h.flow.beforeSend(message('p', '第一条'))).rejects.toThrow('暂存拒绝');
    expect(h.cards.list()).toEqual([]);
    expect(h.flow.busy).toBe(false);
    expect(await h.flow.beforeSend(message('p', '重试'))).toBe(true);
    expect(h.cards.list()).toHaveLength(1);
  });

  it('清单发送同步失败或被判重复，流程解除后只恢复一次', async () => {
    const h = setup();
    h.send.mockImplementationOnce(() => { throw fault('CONFLICT', '发送拒绝'); });
    await expect(h.flow.beforeSend(message('a', '/compact'))).rejects.toThrow('发送拒绝');
    expect(h.flow.busy).toBe(false);
    h.send.mockResolvedValueOnce({ state: 'duplicate' });
    const next = h.flow.beforeSend(message('b', '/compact'));
    expect(await h.flow.beforeSend(message('p', '用户消息'))).toBe(true);
    await expect(next).rejects.toThrow('无法启动压缩');
    expect(h.delivered).toEqual([message('p', '用户消息')]);
    expect(h.decisions.resetCycle).toHaveBeenCalledTimes(2);
    expect(h.error).not.toHaveBeenCalled();
    expect(h.flow.busy).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('普通帧不访问宿主队列、状态、纪要和费用', () => {
    const h = setup();
    for (let i = 0; i < 1000; i++) h.emit('message', { type: 'stream_event' });
    expect(h.io.state).not.toHaveBeenCalled();
    expect(h.held.any).not.toHaveBeenCalled();
    expect(h.decisions.takeCompactRequest).not.toHaveBeenCalled();
    expect(h.estimate).not.toHaveBeenCalled();
  });
});

describe('原生与外部接管', () => {
  it('原生轮外成功满足此前等待命令，不留假忙、不发第二次', async () => {
    const h = setup();
    h.boundary('running', 'auto');
    await h.flow.beforeSend(message('m', '/compact 用户'));
    h.boundary('done', 'auto');
    expect(h.flow.busy).toBe(false);
    expect(h.flow.snapshot()?.phase).toBe('done');
    expect(h.queue.size).toBe(0);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.delivered).toEqual([]);
  });

  it('自动边界后新排的手动命令不能被先前的边界消费', async () => {
    const h = setup();
    h.start();
    await h.flow.beforeSend(message('m', '/compact 旧'));
    h.boundary('done', 'auto');
    await h.flow.beforeSend(message('n', '/compact 新'));
    expect([...h.queue.keys()]).toEqual(['n']);
    h.end('ok', true);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.sent().meta?.origin).toBe('compact-check');
    expect(h.queue.size).toBe(0);
    h.check();
    h.end();
    expect(h.invoke.mock.calls.map(c => c[0])).toEqual(['新']);
  });

  it('只有轮末压缩提示时超期仍是失败，不中断已结束回合，不把迟到 done 当新周期', async () => {
    const h = setup();
    h.start();
    h.request();
    h.end('ok', true);
    await vi.advanceTimersByTimeAsync(COMPACT_TIMEOUT_MS);
    h.boundary('done', 'auto');
    expect(h.flow.snapshot()).toMatchObject({ phase: 'failed', error: '压缩超时' });
    expect(h.decisions.markCompacted).not.toHaveBeenCalled();
    expect(h.decisions.resetCycle).toHaveBeenCalledTimes(1);
    expect(h.interrupt).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it('轮外 auto 只接受同一原生周期的终态，manual 和旧起点不能改变归属', () => {
    const h = setup();
    h.boundary('running', 'auto', undefined, { startedAt: 4 });
    h.boundary('done', 'manual');
    h.boundary('failed', 'manual');
    h.boundary('done', 'auto', undefined, { startedAt: 3 });
    h.boundary('failed', 'auto', undefined, { startedAt: 2 });
    expect(h.decisions.markCompacted).not.toHaveBeenCalled();
    expect(h.decisions.resetCycle).not.toHaveBeenCalled();
    expect(h.flow.snapshot()).toMatchObject({ origin: 'native', phase: 'compact' });
    expect(vi.getTimerCount()).toBe(1);
    h.boundary('done', 'auto', undefined, { afterTokens: 123 });
    h.boundary('running', 'auto', undefined, { startedAt: 4 });
    h.boundary('done', 'auto', undefined, { startedAt: 1 });
    expect(h.decisions.markCompacted).toHaveBeenCalledTimes(1);
    expect(h.flow.snapshot()).toMatchObject({ phase: 'done', after: 123 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['ordinary', 'check', 'idle'])('同一 %s 轮两个 auto 周期分别复位，重复帧不重扣，不再调用压缩', async kind => {
    const h = setup();
    if (kind === 'ordinary') h.start();
    else {
      if (kind === 'check') await h.flow.beforeSend(message('m', '/compact'));
      else h.flow.startIdle('空闲检查');
      h.check();
    }
    h.request('模型请求');
    for (const startedAt of [10, 20]) {
      h.boundary('running', 'auto', undefined, { startedAt });
      h.boundary('running', 'auto', undefined, { startedAt });
      expect(h.flow.snapshot()?.phase).toBe('compact');
      expect(vi.getTimerCount()).toBe(1);
      h.boundary('done', 'auto', undefined, { startedAt, afterTokens: startedAt * 10 });
      h.boundary('done', 'auto', undefined, { startedAt, afterTokens: startedAt * 10 });
      expect(h.decisions.takeReminders('a', sid)).toHaveLength(1);
      expect(h.decisions.takeReminders('a', sid)).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      if (kind === 'ordinary' && startedAt === 10) {
        expect(h.flow.compactContext('before')).toEqual(expect.stringContaining(checklist));
        expect(h.flow.compactContext('before')).toBeNull();
        expect(h.request('新周期')).toBe(scheduled);
      }
    }
    h.end('ok', true);
    expect(h.decisions.takeCompactRequest).toHaveBeenCalledTimes(1);
    expect(h.decisions.markCompacted).toHaveBeenCalledTimes(2);
    expect(h.advisor.observeCompact).toHaveBeenCalledTimes(2);
    expect(h.decisions.resetCycle).not.toHaveBeenCalled();
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.sent().meta?.origin).toBe(kind === 'ordinary' ? 'continue' : kind === 'check' ? 'compact-check' : 'idle-check');
    expect(h.flow.snapshot()).toMatchObject({ phase: 'done', after: 200 });
  });

  it('同轮不带时间的第二次 running 仍是新周期，不能拿第一份 done 提前续跑', async () => {
    const h = setup();
    h.start();
    h.request();
    h.boundary('done', 'auto');
    h.boundary('done', 'auto');
    h.boundary('running', 'auto');
    h.end();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.decisions.markCompacted).toHaveBeenCalledTimes(1);
    h.boundary('done', 'auto', 'ordinary');
    await tick();
    expect(h.decisions.markCompacted).toHaveBeenCalledTimes(2);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it.each(['turn', 'standalone'])('Agy %s 无 running 的原生回落按边界去重，下一组独立复位', scope => {
    const h = setup();
    if (scope === 'turn') h.start();
    const one = { beforeTokens: 150_000, afterTokens: 50_000 };
    h.boundary('done', 'auto', undefined, one);
    h.boundary('done', 'auto', undefined, one);
    h.boundary('done', 'auto');
    expect(h.decisions.markCompacted).toHaveBeenCalledTimes(1);
    h.boundary('done', 'auto', undefined, { beforeTokens: 156_000, afterTokens: 40_000 });
    if (scope === 'turn') h.end('ok', true);
    expect(h.decisions.markCompacted).toHaveBeenCalledTimes(2);
    expect(h.advisor.observeCompact).toHaveBeenCalledTimes(2);
    expect(h.flow.snapshot()).toMatchObject({ origin: 'native', phase: 'done', after: 40_000 });
    expect(h.flow.busy).toBe(false);
    expect(h.send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('原生压缩后新一份清单未压缩，轮末只复位新标记，不带入下轮', () => {
    const h = setup();
    h.start();
    h.boundary('done', 'auto');
    expect(h.request('后到请求')).toContain(checklist);
    h.end('ok', true);
    expect(h.decisions.resetCycle).toHaveBeenCalledTimes(1);
    expect(h.decisions.markCompacted).toHaveBeenCalledTimes(1);
    expect(h.invoke).not.toHaveBeenCalled();
    h.start('next');
    expect(h.request()).toContain(checklist);
  });

  it('轮外原生超时隔离单独迟到的 done，新的 running 后恢复', async () => {
    const h = setup();
    h.boundary('running', 'auto');
    await vi.advanceTimersByTimeAsync(COMPACT_TIMEOUT_MS);
    h.boundary('done', 'auto', undefined, { beforeTokens: 10_000, afterTokens: 1_000 });
    expect(h.flow.snapshot()).toMatchObject({ phase: 'failed', error: '压缩超时' });
    expect(h.decisions.markCompacted).not.toHaveBeenCalled();
    h.boundary('running', 'auto');
    h.boundary('done', 'auto');
    expect(h.decisions.markCompacted).toHaveBeenCalledTimes(1);
    expect(h.decisions.resetCycle).toHaveBeenCalledTimes(1);
    expect(h.interrupt).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('无回合原生压缩接收 running 与 done，进度和提醒只结算一次', () => {
    const h = setup();
    h.advisor.observeContext(135_000, 200_000);
    h.boundary('running', 'auto');
    expect(h.flow.snapshot()).toMatchObject({ origin: 'native', phase: 'compact', before: 135_000 });
    h.boundary('done', 'auto', undefined, { afterTokens: 123 });
    h.boundary('done', 'auto');
    expect(h.flow.snapshot()).toMatchObject({ origin: 'native', phase: 'done', after: 123 });
    expect(h.decisions.markCompacted).toHaveBeenCalledTimes(1);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.flow.busy).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('无回合原生压缩失败用原文案，后续迟到完成不覆盖', () => {
    const h = setup();
    h.boundary('running', 'auto');
    h.boundary('failed', 'auto');
    h.boundary('done', 'auto');
    expect(h.flow.snapshot()).toMatchObject({ origin: 'native', phase: 'failed', error: '原生压缩未完成' });
    expect(h.decisions.markCompacted).not.toHaveBeenCalled();
    expect(h.decisions.resetCycle).toHaveBeenCalledTimes(1);
  });

  it('额度状态已接管时普通取消不再清请求或复位周期', () => {
    const h = setup();
    h.start();
    h.request('保留给接管者');
    h.state.blocked = 'quota';
    h.flow.cancel();
    expect(h.decisions.takeCompactRequest).not.toHaveBeenCalled();
    expect(h.decisions.resetCycle).not.toHaveBeenCalled();
    expect(h.decisions.takeCompactRequest(sid)).toBe('保留给接管者');
  });

  it('原生检查已发出时 request 不重复发布清单进度', () => {
    const h = setup();
    h.start();
    h.flow.compactContext('before');
    h.request();
    h.request('新重点');
    h.end();
    expect(h.phases.map(p => p.phase)).toEqual(['check', 'compact']);
    expect(h.invoke.mock.calls.map(c => c[0])).toEqual(['新重点']);
  });

  it('倒计时为零不设卡片定时器，显式选择后只建立压缩超时', async () => {
    const h = setup('events');
    h.io.countdown = () => 0;
    const id = await h.prompt();
    expect(h.cards.list()[0]).toMatchObject({ seconds: 0, deadline: null });
    expect(vi.getTimerCount()).toBe(0);
    await h.flow.choose(id, 'direct');
    expect(vi.getTimerCount()).toBe(1);
    h.boundary('done');
    await tick();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('原生周期重入与恢复阶段的归属', () => {
  it.each(['ordinary', 'standalone'])('%s 原生 restore 同步开始下一周期，旧计时和迟到失败不能收掉新周期', async scope => {
    const h = setup();
    if (scope === 'ordinary') h.start();
    const progress = h.io.progress;
    h.io.progress = value => {
      progress(value);
      if (value?.phase === 'restore' && value.after === 100) {
        h.boundary('running', 'auto', undefined, { startedAt: 20 });
      }
    };
    h.boundary('running', 'auto', undefined, { startedAt: 10 });
    await vi.advanceTimersByTimeAsync(COMPACT_TIMEOUT_MS - 1);
    h.boundary('done', 'auto', undefined, { afterTokens: 100 });
    h.boundary('failed', 'auto', undefined, { startedAt: 10 });
    expect(h.flow.snapshot()?.phase).toBe('compact');
    expect(h.flow.busy).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.interrupt).not.toHaveBeenCalled();
    expect(h.decisions.markCompacted).toHaveBeenCalledTimes(1);
    h.boundary('done', 'auto', undefined, { startedAt: 20, afterTokens: 50 });
    if (scope === 'ordinary') h.end('ok', true);
    expect(h.flow.snapshot()).toMatchObject({ phase: 'done', after: 50 });
    expect(h.decisions.markCompacted).toHaveBeenCalledTimes(2);
    expect(h.advisor.observeCompact).toHaveBeenCalledTimes(2);
    expect(h.decisions.resetCycle).not.toHaveBeenCalled();
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('普通轮只有 auto done，补发 compact 进度时同步收到新回落，保留新周期的 restore', () => {
    const h = setup('events');
    h.start();
    const progress = h.io.progress;
    h.io.progress = value => {
      progress(value);
      if (value?.phase === 'compact') {
        h.boundary('done', 'auto', undefined, { beforeTokens: 140_000, afterTokens: 40_000 });
      }
    };
    h.boundary('done', 'auto', undefined, { beforeTokens: 160_000, afterTokens: 60_000 });
    expect(h.phases.map(p => p.phase)).toEqual(['compact', 'restore']);
    expect(h.flow.snapshot()).toMatchObject({ phase: 'restore', before: 140_000, after: 40_000 });
    h.end('ok', true);
    expect(h.decisions.markCompacted).toHaveBeenCalledTimes(2);
    expect(h.decisions.resetCycle).not.toHaveBeenCalled();
    expect(h.advisor.observeCompact).toHaveBeenCalledTimes(2);
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('无合成轮的手动调用与 auto 信号交错，恢复时迟到失败不抢走 RPC 收尾', async () => {
    const h = setup('events');
    const rpc = deferred<void>();
    h.invoke.mockReturnValueOnce(rpc.promise);
    h.io.runtimeWatchdog = true;
    h.ask();
    await h.flow.beforeSend(message('q', '等恢复'));
    h.boundary('running', 'auto');
    expect(vi.getTimerCount()).toBe(1);
    h.boundary('running');
    h.boundary('done', 'auto');
    h.boundary('failed', 'auto', undefined, { error: fault('TIMEOUT', '过期').error });
    expect(vi.getTimerCount()).toBe(0);
    expect(h.decisions.markCompacted).not.toHaveBeenCalled();
    expect(h.flow.snapshot()?.phase).toBe('compact');
    h.boundary('done');
    h.boundary('failed');
    h.boundary('done');
    expect(h.flow.snapshot()?.phase).toBe('restore');
    expect(h.held.release).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    rpc.resolve();
    await tick();
    expect(h.flow.snapshot()?.phase).toBe('done');
    expect(h.decisions.markCompacted).toHaveBeenCalledTimes(1);
    expect(h.decisions.resetCycle).not.toHaveBeenCalled();
    expect(h.held.release).toHaveBeenCalledTimes(1);
    expect(h.delivered).toEqual([message('q', '等恢复')]);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.interrupt).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['mark', 'observe'])('%s 回调重入相同的 running 帧，新清单和等待命令归新周期，退出只移交一次', async source => {
    const h = setup();
    const running = { phase: 'running', trigger: 'auto' } as const;
    const manual = message('m', '/compact 新一轮');
    const mark = h.decisions.markCompacted;
    const observe = h.advisor.observeCompact;
    let waiting: Promise<boolean> | undefined;
    function reenter() {
      expect(vi.getTimerCount()).toBe(0);
      h.emit('compaction', running);
      expect(h.request('新周期')).toContain(checklist);
      waiting = h.flow.beforeSend(manual);
    }
    if (source === 'mark') h.decisions.markCompacted = id => { mark(id); reenter(); };
    else h.advisor.observeCompact = () => { observe.call(h.advisor); reenter(); };
    h.start();
    h.request('旧周期');
    h.emit('compaction', running);
    h.boundary('done', 'auto');
    expect(await waiting).toBe(true);
    expect(h.flow.snapshot()).toMatchObject({ origin: 'manual', phase: 'waiting' });
    expect(h.flow.compactContext('before')).toBeNull();
    expect(mark).toHaveBeenCalledTimes(1);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    if (source === 'mark') h.emit('closed', { reason: 'crashed', resumable: true });
    else h.flow.cancel('restart');
    h.boundary('failed', 'auto');
    h.flow.close();
    expect(h.restart).toEqual([manual]);
    expect(h.held.release).toHaveBeenCalledTimes(1);
    expect(h.delivered).toEqual([]);
    expect(h.flow.busy).toBe(false);
    expect(h.flow.snapshot()).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('顾问回调替换等待命令，旧边界只满足回调前的手动请求', async () => {
    const h = setup();
    h.start();
    await h.flow.beforeSend(message('m', '/compact 旧'));
    const observe = h.advisor.observeCompact;
    let waiting: Promise<boolean> | undefined;
    h.advisor.observeCompact = () => {
      observe.call(h.advisor);
      waiting = h.flow.beforeSend(message('n', '/compact 回调后'));
    };
    h.boundary('done', 'auto');
    expect(await waiting).toBe(true);
    h.end('ok', true);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.sent().meta?.origin).toBe('compact-check');
    h.check('later');
    h.end();
    expect(h.invoke.mock.calls.map(call => call[0])).toEqual(['回调后']);
    expect(h.delivered).toEqual([]);
  });

  it.each(['done', 'timeout'])('同刻竞争 %s 先到，runtime 和 restore 只有一方中断，轮末才放行', async first => {
    const h = setup();
    h.io.runtimeWatchdog = true;
    const interrupt = vi.fn();
    const watchdog = new CompactionWatchdog({
      currentTurnId: () => h.state.busy ? 's' : undefined,
      publish: data => h.emit('compaction', data, 's'),
      interrupt,
    });
    cleanup.push(() => watchdog.reset());
    h.ask();
    h.start('s', null);
    const done = () => { if (watchdog.terminal()) h.boundary('done'); };
    if (first === 'done') setTimeout(done, COMPACT_TIMEOUT_MS);
    watchdog.running('manual');
    h.boundary('running');
    if (first === 'timeout') setTimeout(done, COMPACT_TIMEOUT_MS);
    await h.flow.beforeSend(message('q', '保留'));
    await vi.advanceTimersByTimeAsync(COMPACT_TIMEOUT_MS);
    if (first === 'done') {
      expect(h.flow.snapshot()?.phase).toBe('restore');
      expect(vi.getTimerCount()).toBe(1);
      expect(interrupt).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(COMPACT_TIMEOUT_MS);
    }
    expect(interrupt.mock.calls).toEqual(first === 'timeout' ? [['s']] : []);
    expect(h.interrupt.mock.calls).toEqual(first === 'done' ? [['s']] : []);
    expect(h.held.release).not.toHaveBeenCalled();
    h.end('interrupted');
    expect(h.flow.snapshot()).toMatchObject({ phase: 'failed', error: '压缩超时' });
    expect(h.held.release).toHaveBeenCalledTimes(1);
    expect(h.delivered).toEqual([message('q', '保留')]);
    expect(h.decisions.markCompacted).toHaveBeenCalledTimes(first === 'done' ? 1 : 0);
    expect(h.decisions.resetCycle).toHaveBeenCalledTimes(first === 'timeout' ? 1 : 0);
    expect(h.send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
