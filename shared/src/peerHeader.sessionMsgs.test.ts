import { describe, expect, it } from 'vitest';
import { SESSION_MSG_HANDOFF_NOTE, appendSessionMsgFooter, buildSessionMsgFooter, isSessionMsgNoteLine, parseSessionMsgFailures, parseSessionMsgFooter, parseSessionSendMsgId, parseSessionSendNewId, splitSessionMsgs } from './peerHeader.ts';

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
  it('新建会话结果里的新会话 id', () => {
    const text = '消息 id：aaaaaaaa-0000-4000-8000-000000000001；已新建会话，sessionId：bbbbbbbb-0000-4000-8000-000000000002';
    expect(parseSessionSendMsgId(text)).toBe('aaaaaaaa-0000-4000-8000-000000000001');
    expect(parseSessionSendNewId(text)).toBe('bbbbbbbb-0000-4000-8000-000000000002');
    expect(parseSessionSendNewId('消息 id：aaaaaaaa-0000-4000-8000-000000000001')).toBeUndefined();
  });
});

describe('交接任务的说明行', () => {
  it('handoff 选项换成交接说明，第一行不变', () => {
    const normal = buildSessionMsgFooter(A).split('\n');
    const handoff = buildSessionMsgFooter(A, { handoff: true }).split('\n');
    expect(handoff).toHaveLength(2);
    expect(handoff[0]).toBe(normal[0]);
    expect(handoff[1]).toBe(SESSION_MSG_HANDOFF_NOTE);
    expect(handoff[1]).toContain('除非用户明确要求，不要给原会话发任何消息');
    expect(handoff[1]).not.toContain('session_send');
  });
  it('appendSessionMsgFooter 带 handoff', () => {
    expect(appendSessionMsgFooter('正文', A, { handoff: true })).toBe(`正文\n\n${buildSessionMsgFooter(A, { handoff: true })}`);
  });
  it('parseSessionMsgFooter 同时识别新旧说明行', () => {
    expect(parseSessionMsgFooter(appendSessionMsgFooter('交接说明', A, { handoff: true }))).toEqual({ ...A, body: '交接说明' });
    expect(parseSessionMsgFooter(appendSessionMsgFooter('普通', A))).toEqual({ ...A, body: '普通' });
  });
  it('splitSessionMsgs 剥离交接说明行', () => {
    const text = `第一条\n\n${buildSessionMsgFooter(A, { handoff: true })}\n第二条\n\n${buildSessionMsgFooter(B)}`;
    expect(splitSessionMsgs(text)).toEqual([
      { ...A, body: '第一条' },
      { ...B, body: '第二条' },
    ]);
  });
  it('isSessionMsgNoteLine 只认两种说明行', () => {
    expect(isSessionMsgNoteLine(SESSION_MSG_HANDOFF_NOTE)).toBe(true);
    expect(isSessionMsgNoteLine('请调用 session_send 工具回复')).toBe(true);
    expect(isSessionMsgNoteLine('别的行')).toBe(false);
  });
  it('旧版交接说明行仍能识别', () => {
    const legacy = '这是从其他会话交接过来的任务，不是正在与你对话的用户输入。按说明继续完成，不需要回复原会话。';
    expect(isSessionMsgNoteLine(legacy)).toBe(true);
    const footerLine = buildSessionMsgFooter(A).split('\n')[0];
    expect(parseSessionMsgFooter(`交接说明\n\n${footerLine}\n${legacy}`)).toEqual({ ...A, body: '交接说明' });
  });
});
