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
    const restoreText = vi.fn();
    const flash = vi.fn();
    const handlers = { currentSessionId: currentSession, restoreText, flash };
    return { tracker, sent, handlers, restoreText, flash };
  }

  it('旧回调等待换号后迟到也不能批准、修改或消费请求号', async () => {
    const { tracker, sent, handlers, restoreText, flash } = setup();
    let finish!: () => void;
    const switched = new Promise<void>(resolve => { finish = resolve; });
    const late = switched.then(() => tracker.send(SID, 'p', { kind: 'approve' }));
    tracker.disconnect(new Set());
    finish();
    expect(await late).toBeUndefined();
    expect(tracker.send(SID, 'p', { kind: 'revise', feedback: '修改' })).toBeUndefined();
    expect(sent).toEqual([]);
    tracker.handleResult({ t: 'prompt.reply.result', sessionId: SID, id: 'p', reqId: 'req-1', ok: true }, handlers);
    expect(restoreText).not.toHaveBeenCalled();
    expect(flash).not.toHaveBeenCalled();
    expect(tracker.send(SID, 'q', { kind: 'skip' })).toBe('req-1');
  });

  it('意图确认成功只消费一次；并行问答忽略错会话、错编号、未知及重复回执', () => {
    const { tracker, sent, handlers, restoreText, flash } = setup();
    const a = tracker.send(SID, 'a', { kind: 'intentConfirm' })!;
    const b = tracker.send(SID, 'b', { kind: 'answer', answers: { '端口？': '8080' } })!;
    expect(sent).toHaveLength(2);
    const ok = { t: 'prompt.reply.result', sessionId: SID, id: 'a', reqId: a, ok: true } as const;
    const stale = { ...ok, id: 'b', reqId: b, ok: false, reason: 'stale' } as const;
    tracker.handleResult({ ...stale, reqId: 'unknown' }, handlers);
    tracker.handleResult({ ...stale, id: 'a' }, handlers);
    tracker.handleResult({ ...stale, sessionId: OTHER_SID }, handlers);
    expect(restoreText).not.toHaveBeenCalled();
    for (const msg of [ok, stale, { ...stale, id: 'a', reqId: a }, stale]) tracker.handleResult(msg, handlers);
    expect(restoreText.mock.calls).toEqual([[SID, '8080']]);
    expect(flash.mock.calls).toEqual([['这个请求已失效，内容已放回输入框']]);
  });

  it('切走后失效的意图纠正只恢复到原会话，不打扰当前会话', () => {
    const { tracker, handlers, restoreText, flash } = setup(() => OTHER_SID);
    const reqId = tracker.send(SID, 'i', { kind: 'intentCorrect', text: '旧会话意见' })!;
    tracker.handleResult({ t: 'prompt.reply.result', sessionId: SID, id: 'i', reqId, ok: false, reason: 'stale' }, handlers);
    expect(restoreText.mock.calls).toEqual([[SID, '旧会话意见']]);
    expect(flash).not.toHaveBeenCalled();
  });
});
