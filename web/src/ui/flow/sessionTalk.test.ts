import { describe, expect, it } from 'vitest';
import { buildSessionMsgFooter, type SessionActivity, type Turn } from '@cosyee/shared';
import { collectSessionMsgs, groupTalkThreads, mergeSessionMsgs } from './sessionTalk';

const P = '22222222-2222-4222-8222-222222222222';
const Q = '33333333-3333-4333-8333-333333333333';

function turn(over: Partial<Turn>): Turn {
  return { id: 't', userText: '', attachments: [], status: 'done', statusText: '', steps: [], answer: '', subagents: [], skills: [], startedAt: 1000, ...over } as Turn;
}
const sendStep = (id: string, to: string, message: string, result?: { content: string; isError: boolean }) => ({
  kind: 'tool' as const, id, name: 'mcp__cosyee__session_send', input: { session_id: to, message }, summary: '', ...(result ? { result } : {}),
});

describe('collectSessionMsgs', () => {
  it('收集收到 / 发出，发送状态跟着工具结果；进行中的轮没结果算发送中，已结束算失败', () => {
    const turns = [
      turn({ id: 'a', userText: `嗨\n\n${buildSessionMsgFooter({ title: '对方', machine: 'm', sessionId: P })}`, steps: [
        sendStep('s1', P, '回你', { content: '消息 id：aaaaaaaa-0000-4000-8000-000000000001', isError: false }),
        sendStep('s2', Q, '丢了'),
      ] }),
      turn({ id: 'b', status: 'running', steps: [sendStep('s3', P, '再说')] }),
    ];
    const msgs = collectSessionMsgs(turns, 5);
    expect(msgs.map((m) => [m.dir, m.peer, m.text, m.status ?? null, m.turn])).toEqual([
      ['in', P, '嗨', null, 5],
      ['out', P, '回你', 'sent', 5],
      ['out', Q, '丢了', 'failed', 5],
      ['out', P, '再说', 'sending', 6],
    ]);
  });
});

describe('新建会话的发送', () => {
  it('不传 session_id 时对方 id 取自工具结果的「已新建会话，sessionId」；结果到达前不单独成组', () => {
    const newId = 'bbbbbbbb-0000-4000-8000-000000000002';
    const okText = `消息 id：aaaaaaaa-0000-4000-8000-000000000001；已新建会话，sessionId：${newId}`;
    const step = { kind: 'tool' as const, id: 's-nav', name: 'mcp__cosyee__session_send', input: { message: '新建一个' }, summary: '', result: { content: okText, isError: false, summary: '' } };
    const msgs = collectSessionMsgs([turn({ steps: [step] })], 0);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.peer).toBe(newId);
    expect(msgs[0]!.status).toBe('sent');
    // 结果还没回来的发送：peer 为空，不单独成组
    const pending = collectSessionMsgs([turn({ status: 'running', steps: [{ ...step, id: 's-p', result: undefined }] })], 0);
    expect(pending[0]!.peer).toBe('');
    expect(groupTalkThreads(pending)).toEqual([]);
  });
});

describe('mergeSessionMsgs / groupTalkThreads', () => {
  it('没加载的轮用汇总补在前面，已加载的取汇总的精确时间；按对方分组', () => {
    const local = collectSessionMsgs([turn({ steps: [sendStep('s9', P, '新的', { content: '消息 id：x', isError: false })] })], 2);
    const summary = {
      sessionMsgs: [
        { dir: 'in', peer: P, text: '旧的', turn: 0, at: 10 },
        { dir: 'out', peer: Q, text: '给 Q', turn: 1, toolUseId: 's0', status: 'sent', at: 20 },
        { dir: 'out', peer: P, text: '新的', turn: 2, toolUseId: 's9', status: 'sent', at: 30 },
      ],
    } as unknown as SessionActivity;
    const merged = mergeSessionMsgs(local, summary, 2);
    expect(merged.map((m) => [m.text, m.at])).toEqual([['旧的', 10], ['给 Q', 20], ['新的', 30]]);
    const threads = groupTalkThreads(merged);
    expect(threads.map((t) => [t.peer, t.sent, t.received])).toEqual([[Q, 1, 0], [P, 1, 1]]);
  });
});
