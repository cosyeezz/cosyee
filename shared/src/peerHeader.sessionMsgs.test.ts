import { describe, expect, it } from 'vitest';
import { buildSessionMsgFooter, parseSessionMsgFailures, parseSessionSendMsgId, splitSessionMsgs } from './peerHeader.ts';

const A = { title: '甲', machine: 'pc-a', sessionId: '11111111-1111-4111-8111-111111111111' };
const B = { title: '', machine: 'pc-b', sessionId: '22222222-2222-4222-8222-222222222222' };

describe('splitSessionMsgs', () => {
  it('普通文本没有会话间消息', () => {
    expect(splitSessionMsgs('你好')).toEqual([]);
  });
  it('拆出拼在一起的多条消息，正文去掉来源行与说明行', () => {
    const text = `第一条\n多行\n\n${buildSessionMsgFooter(A)}\n第二条\n\n${buildSessionMsgFooter(B)}`;
    expect(splitSessionMsgs(text)).toEqual([
      { ...A, body: '第一条\n多行' },
      { ...B, body: '第二条' },
    ]);
  });
  it('没有说明行的旧格式也能拆', () => {
    const footer = buildSessionMsgFooter(A).split('\n')[0];
    expect(splitSessionMsgs(`旧消息\n${footer}`)).toEqual([{ ...A, body: '旧消息' }]);
  });
});

describe('会话间消息结果解析', () => {
  it('送达失败通知', () => {
    expect(parseSessionMsgFailures('⟦会话间消息送达失败｜消息 id: m1｜目标 sessionId: s1｜原因：对端离线⟧')).toEqual([
      { msgId: 'm1', toSession: 's1', reason: '对端离线' },
    ]);
  });
  it('成功结果里的消息 id', () => {
    expect(parseSessionSendMsgId('消息 id：aaaaaaaa-0000-4000-8000-000000000001')).toBe('aaaaaaaa-0000-4000-8000-000000000001');
    expect(parseSessionSendMsgId('别的')).toBeUndefined();
  });
});
