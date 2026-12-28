import { describe, expect, it, vi } from 'vitest';
import type { ClientMsg } from '@cosyee/shared';
import { createPromptReplyTracker, promptReplyFallbackText } from './promptReply';

const SID = '11111111-1111-4111-8111-111111111111';
const OTHER_SID = '22222222-2222-4222-8222-222222222222';

describe('promptReplyFallbackText', () => {
  it('提取 revise 反馈与 answer 回答文本，approve / skip 返回空串', () => {
    expect(promptReplyFallbackText({ kind: 'revise', feedback: '  请补充测试  ' })).toBe('请补充测试');
    expect(promptReplyFallbackText({ kind: 'answer', answers: { '选哪个？': '方案 B' } })).toBe('方案 B');
    expect(promptReplyFallbackText({ kind: 'answer', answers: { Q1: 'A', Q2: 'B' } })).toBe('Q1：A\nQ2：B');
    expect(promptReplyFallbackText({ kind: 'approve' })).toBe('');
    expect(promptReplyFallbackText({ kind: 'skip' })).toBe('');
  });
});

describe('createPromptReplyTracker', () => {
  function setup(currentSession: () => string | null = () => SID) {
    const sent: ClientMsg[] = [];
    let seq = 0;
    const tracker = createPromptReplyTracker((m) => sent.push(m), () => `req-${++seq}`);
    const onApproveOk = vi.fn();
    const restoreText = vi.fn();
    const flash = vi.fn();
    const handlers = { currentSessionId: currentSession, onApproveOk, restoreText, flash };
    return { tracker, sent, handlers, onApproveOk, restoreText, flash };
  }

  it('approve 收到 ok 后才触发配置切换，发出时不会提前切换', () => {
    const { tracker, sent, handlers, onApproveOk, restoreText, flash } = setup();
    const reqId = tracker.send(SID, 'p1', { kind: 'approve' });

    expect(sent).toEqual([{ t: 'prompt.reply', sessionId: SID, id: 'p1', reqId, reply: { kind: 'approve' } }]);
    expect(onApproveOk).not.toHaveBeenCalled();

    tracker.handleResult({ t: 'prompt.reply.result', sessionId: SID, id: 'p1', reqId, ok: true }, handlers);
    expect(onApproveOk).toHaveBeenCalledWith(SID, true);
    expect(restoreText).not.toHaveBeenCalled();
    expect(flash).not.toHaveBeenCalled();
  });

  it('approve 收到 stale：不切配置，只给失效提示', () => {
    const { tracker, handlers, onApproveOk, restoreText, flash } = setup();
    const reqId = tracker.send(SID, 'p1', { kind: 'approve' });

    tracker.handleResult({ t: 'prompt.reply.result', sessionId: SID, id: 'p1', reqId, ok: false, reason: 'stale' }, handlers);
    expect(onApproveOk).not.toHaveBeenCalled();
    expect(restoreText).not.toHaveBeenCalled();
    expect(flash).toHaveBeenCalledWith('这个请求已失效');
  });

  it('revise 收到 stale：把修改意见放回输入框并提示', () => {
    const { tracker, handlers, onApproveOk, restoreText, flash } = setup();
    const reqId = tracker.send(SID, 'p1', { kind: 'revise', feedback: '第二步改成增量更新' });

    tracker.handleResult({ t: 'prompt.reply.result', sessionId: SID, id: 'p1', reqId, ok: false, reason: 'stale' }, handlers);
    expect(onApproveOk).not.toHaveBeenCalled();
    expect(restoreText).toHaveBeenCalledWith(SID, '第二步改成增量更新');
    expect(flash).toHaveBeenCalledWith('这个请求已失效，内容已放回输入框');
  });

  it('answer 收到 stale：把回答内容放回输入框并提示', () => {
    const { tracker, handlers, restoreText, flash } = setup();
    const reqId = tracker.send(SID, 'q1', { kind: 'answer', answers: { '端口？': '8080' } });

    tracker.handleResult({ t: 'prompt.reply.result', sessionId: SID, id: 'q1', reqId, ok: false, reason: 'stale' }, handlers);
    expect(restoreText).toHaveBeenCalledWith(SID, '8080');
    expect(flash).toHaveBeenCalledWith('这个请求已失效，内容已放回输入框');
  });

  it('已切走会话时：stale 不干扰当前会话输入框；approve ok 标记 isCurrent=false', () => {
    let cur: string | null = SID;
    const { tracker, handlers, onApproveOk, restoreText, flash } = setup(() => cur);
    const reqRevise = tracker.send(SID, 'p1', { kind: 'revise', feedback: '旧会话意见' });
    const reqApprove = tracker.send(SID, 'p2', { kind: 'approve' });

    cur = OTHER_SID;
    tracker.handleResult({ t: 'prompt.reply.result', sessionId: SID, id: 'p1', reqId: reqRevise, ok: false, reason: 'stale' }, handlers);
    expect(restoreText.mock.calls).toEqual([[SID, '旧会话意见']]);
    expect(flash).not.toHaveBeenCalled();

    tracker.handleResult({ t: 'prompt.reply.result', sessionId: SID, id: 'p2', reqId: reqApprove, ok: true }, handlers);
    expect(onApproveOk).toHaveBeenCalledWith(SID, false);
  });

  it('并行请求收到错会话或错问题编号时不消费，正确回执只生效一次', () => {
    const { tracker, handlers, onApproveOk, restoreText } = setup();
    const a = tracker.send(SID, 'a', { kind: 'approve' });
    const b = tracker.send(SID, 'b', { kind: 'revise', feedback: '改' });
    const ok = { t: 'prompt.reply.result', sessionId: SID, id: 'a', reqId: a, ok: true } as const;
    const stale = { ...ok, id: 'b', reqId: b, ok: false, reason: 'stale' } as const;
    tracker.handleResult({ ...ok, id: 'b' }, handlers);
    tracker.handleResult({ ...stale, sessionId: 'other' }, handlers);
    expect(onApproveOk).not.toHaveBeenCalled();
    for (const msg of [stale, ok, stale, ok]) tracker.handleResult(msg, handlers);
    expect(onApproveOk.mock.calls).toEqual([[SID, true]]);
    expect(restoreText.mock.calls).toEqual([[SID, '改']]);
  });

  it('未知或重复 reqId 的回执被忽略', () => {
    const { tracker, handlers, onApproveOk, flash } = setup();
    const reqId = tracker.send(SID, 'p1', { kind: 'approve' });
    tracker.handleResult({ t: 'prompt.reply.result', sessionId: SID, id: 'p1', reqId: 'other', ok: true }, handlers);
    expect(onApproveOk).not.toHaveBeenCalled();

    tracker.handleResult({ t: 'prompt.reply.result', sessionId: SID, id: 'p1', reqId, ok: true }, handlers);
    tracker.handleResult({ t: 'prompt.reply.result', sessionId: SID, id: 'p1', reqId, ok: false, reason: 'stale' }, handlers);
    expect(onApproveOk).toHaveBeenCalledTimes(1);
    expect(flash).not.toHaveBeenCalled();
  });
});
