import type { CollabPeer } from '@cosyee/shared';
import { buildSessionMsgFooter, parseSessionMsgFooter } from '@cosyee/shared';
import { describe, expect, it, vi } from 'vitest';
import { DELEGATE_TOOL_NAMES, DELEGATE_TOOLS } from '../delegate/mcp.js';
import { CollabDb } from './db.js';
import { Mailbox, type MailboxPeers, type MailEnvelope } from './mailbox.js';
import {
  buildSessionMsgFailedNotice,
  SESSION_SEND_FULL_NAME,
  SESSION_SEND_TOOL,
  SessionMessenger,
  type SessionMsgDelivery,
} from './sessionMsg.js';

const FROM = 'aaaaaaaa-0000-4000-8000-000000000001';
const TO = 'bbbbbbbb-0000-4000-8000-000000000002';

function makePeers(self: string, map = new Map<string, CollabPeer>()): MailboxPeers {
  return {
    selfName: () => self,
    resolve: (n) => map.get(n.toLowerCase()),
    refresh: async () => [...map.values()],
  };
}

function peer(name: string): CollabPeer {
  return { name, agent: name, url: `http://100.64.0.9:7878`, online: true };
}

function makeManager(existing: string[] = [TO, FROM]) {
  const delivered: SessionMsgDelivery[] = [];
  const state = { failNext: 0 };
  return {
    delivered,
    state,
    sessionExists: async (id: string) => existing.includes(id),
    deliverSessionMessage: async (p: SessionMsgDelivery) => {
      if (state.failNext > 0) {
        state.failNext -= 1;
        throw new Error('stdin 写入失败');
      }
      if (!existing.includes(p.toId)) return 'not_found' as const;
      delivered.push(p);
      return 'ok' as const;
    },
  };
}

function setup(opts: { self?: string; peers?: Map<string, CollabPeer>; fetch?: typeof fetch; existing?: string[] } = {}) {
  const db = new CollabDb(':memory:');
  const peers = makePeers(opts.self ?? 'win-a', opts.peers);
  const mailbox = new Mailbox({ db, peers, fetch: opts.fetch, backoffMs: [60_000], redispatchMs: 60_000 });
  const manager = makeManager(opts.existing);
  const logs: string[] = [];
  const messenger = new SessionMessenger({
    db,
    mailbox,
    peers,
    manager,
    titleOf: (id) => (id === FROM ? '我的会话' : ''),
    log: (m) => logs.push(m),
  });
  mailbox.start();
  return { db, mailbox, manager, messenger, logs };
}

async function waitUntil(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('会话间消息来源行', () => {
  it('构造并解析，正文去掉末尾来源行', () => {
    const footer = buildSessionMsgFooter({ title: '计划', machine: 'win-a', sessionId: FROM });
    expect(footer).toBe(`⟦会话间消息｜来自会话「计划」｜machine: win-a｜sessionId: ${FROM}⟧`);
    const parsed = parseSessionMsgFooter(`第一行\n\n第二行\n\n${footer}`);
    expect(parsed).toEqual({ title: '计划', machine: 'win-a', sessionId: FROM, body: '第一行\n\n第二行' });
  });

  it('标题为空时省略来自会话段', () => {
    const footer = buildSessionMsgFooter({ title: '', machine: 'win-a', sessionId: FROM });
    expect(footer).toBe(`⟦会话间消息｜machine: win-a｜sessionId: ${FROM}⟧`);
    expect(parseSessionMsgFooter(`hi\n\n${footer}`)).toEqual({ title: '', machine: 'win-a', sessionId: FROM, body: 'hi' });
  });

  it('标题里的换行和 ⟧ 换成空格，超过 80 字截断', () => {
    const footer = buildSessionMsgFooter({ title: 'a\nb⟧c', machine: 'm', sessionId: 's' });
    expect(footer).toBe('⟦会话间消息｜来自会话「a b c」｜machine: m｜sessionId: s⟧');
    const long = buildSessionMsgFooter({ title: '长'.repeat(120), machine: 'm', sessionId: 's' });
    expect(parseSessionMsgFooter(`x\n\n${long}`)?.title).toBe('长'.repeat(80));
  });

  it('不是来源行返回 null', () => {
    expect(parseSessionMsgFooter('普通消息')).toBeNull();
    expect(parseSessionMsgFooter('⟦会话间消息｜坏了⟧')).toBeNull();
  });
});

describe('session_send 同步校验', () => {
  it.each([
    ['session_id 为空', { session_id: '', message: 'x' }, 'session_id 不能为空'],
    ['session_id 非法', { session_id: '../x', message: 'x' }, 'session_id 不合法'],
    ['message 为空', { session_id: TO, message: '  ' }, 'message 不能为空'],
    ['mode 非法', { session_id: TO, message: 'x', mode: 'now' }, 'mode 只能是 steer 或 queue'],
    ['发给自己（machine 空）', { session_id: FROM, message: 'x' }, '不能把消息发给自己'],
    ['发给自己（machine 等于本机）', { session_id: FROM, message: 'x', machine: 'WIN-A' }, '不能把消息发给自己'],
    ['本机目标不存在', { session_id: 'cccccccc-0000-4000-8000-000000000003', message: 'x' }, '目标会话不存在'],
    ['未知机器', { session_id: TO, message: 'x', machine: 'nobody' }, '未知的协作机器'],
  ])('%s', async (_name, args, text) => {
    const { messenger, db, mailbox } = setup();
    const res = await messenger.send(FROM, args);
    expect(res.ok).toBe(false);
    expect(res.ok ? '' : res.error).toContain(text);
    expect(db.listUnprocessedMailIn()).toHaveLength(0);
    expect(db.listPendingMailOutPeers()).toHaveLength(0);
    mailbox.stop();
    db.close();
  });
});

describe('本机 session.msg', () => {
  it('写盘后立即返回 msgId，投递成功才标 processed，并带来源行与 local_turn', async () => {
    const { messenger, manager, db, mailbox } = setup();
    const res = await messenger.send(FROM, { session_id: TO, message: '请改用方案 B' });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('unreachable');
    expect(db.getMailIn(res.msgId)).not.toBeNull();
    await mailbox.drainDispatch();
    expect(db.getMailIn(res.msgId)?.processed_at).not.toBeNull();
    expect(manager.delivered).toHaveLength(1);
    const d = manager.delivered[0];
    expect(d).toMatchObject({ toId: TO, msgId: res.msgId, mode: 'next', source: 'peer' });
    expect(d.text).toBe(
      `请改用方案 B\n\n⟦会话间消息｜来自会话「我的会话」｜machine: win-a｜sessionId: ${FROM}⟧`,
    );
    expect(db.listLocalTurnMsgIdsBySession(TO)).toEqual([res.msgId]);
    mailbox.stop();
    db.close();
  });

  it('mode：steer（默认）→ next，queue → later', async () => {
    const { messenger, manager, db, mailbox } = setup();
    await messenger.send(FROM, { session_id: TO, message: 'a' });
    await messenger.send(FROM, { session_id: TO, message: 'b', mode: 'steer' });
    await messenger.send(FROM, { session_id: TO, message: 'c', mode: 'queue' });
    await mailbox.drainDispatch();
    expect(manager.delivered.map((d) => d.mode)).toEqual(['next', 'next', 'later']);
    mailbox.stop();
    db.close();
  });

  it('本机入箱按 id 去重，重复入箱与重分发不产生重复投递', async () => {
    const { messenger, manager, db, mailbox } = setup();
    const res = await messenger.send(FROM, { session_id: TO, message: 'once' });
    if (!res.ok) throw new Error('unreachable');
    await mailbox.drainDispatch();
    const row = db.getMailIn(res.msgId)!;
    const again = mailbox.receiveLocal(res.msgId, 'session.msg', res.msgId, 1, JSON.parse(row.payload));
    expect(again.dup).toBe(true);
    await mailbox.drainDispatch();
    expect(manager.delivered).toHaveLength(1);
    mailbox.stop();
    db.close();
  });

  it('临时失败保留未处理，重试成功后只投递一次', async () => {
    const { messenger, manager, db, mailbox } = setup();
    manager.state.failNext = 1;
    const res = await messenger.send(FROM, { session_id: TO, message: 'retry me' });
    if (!res.ok) throw new Error('unreachable');
    await mailbox.drainDispatch();
    expect(db.getMailIn(res.msgId)?.processed_at).toBeNull();
    expect(manager.delivered).toHaveLength(0);
    await mailbox.drainDispatch();
    expect(db.getMailIn(res.msgId)?.processed_at).not.toBeNull();
    expect(db.getMailIn(res.msgId)?.error).toBeNull();
    expect(manager.delivered).toHaveLength(1);
    mailbox.stop();
    db.close();
  });

  it('目标会话在分发时已不存在 → 标失败并给发送方插入失败通知', async () => {
    const { mailbox, db, manager } = setup({ existing: [FROM] });
    const id = 'dddddddd-0000-4000-8000-000000000004';
    const r = mailbox.receiveLocal(id, 'session.msg', id, 1, {
      msgId: id,
      fromSession: FROM,
      fromMachine: 'win-a',
      fromTitle: '',
      toSession: TO,
      text: 'hi',
      mode: 'steer',
    });
    expect(r.dup).toBe(false);
    await mailbox.drainDispatch();
    const row = db.getMailIn(id)!;
    expect(row.processed_at).not.toBeNull();
    expect(row.error).toContain('目标会话不存在');
    expect(manager.delivered).toHaveLength(1);
    expect(manager.delivered[0]).toMatchObject({ toId: FROM, mode: 'next', source: 'system' });
    expect(manager.delivered[0].text).toBe(
      buildSessionMsgFailedNotice({ msgId: id, toSession: TO, reason: `目标会话不存在：${TO}` }),
    );
    mailbox.stop();
    db.close();
  });

  it('发送方会话也不存在时失败通知只记日志', async () => {
    const { mailbox, db, manager, logs } = setup({ existing: [] });
    const id = 'eeeeeeee-0000-4000-8000-000000000005';
    mailbox.receiveLocal(id, 'session.msg', id, 1, {
      msgId: id,
      fromSession: FROM,
      fromMachine: 'win-a',
      fromTitle: '',
      toSession: TO,
      text: 'hi',
      mode: 'steer',
    });
    await mailbox.drainDispatch();
    expect(manager.delivered).toHaveLength(0);
    expect(logs.some((l) => l.includes('失败通知送不到发送方会话'))).toBe(true);
    mailbox.stop();
    db.close();
  });
});

describe('跨机 session.msg', () => {
  it('发件走 mail_out → POST /api/collab/mail，envelope id 即 msgId，对端离线不算失败', async () => {
    const sent: MailEnvelope[] = [];
    const fetchMock = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)) as MailEnvelope);
      return new Response('{}', { status: 200 });
    });
    const { messenger, db, mailbox } = setup({
      peers: new Map([['mac-b', peer('mac-b')]]),
      fetch: fetchMock as unknown as typeof fetch,
    });
    const res = await messenger.send(FROM, { session_id: TO, machine: 'mac-b', message: '跨机', mode: 'queue' });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('unreachable');
    await waitUntil(() => sent.length === 1);
    expect(sent[0]).toMatchObject({ id: res.msgId, type: 'session.msg', from: 'win-a' });
    expect(sent[0].payload).toMatchObject({
      msgId: res.msgId,
      fromSession: FROM,
      fromMachine: 'win-a',
      fromTitle: '我的会话',
      toSession: TO,
      text: '跨机',
      mode: 'queue',
    });
    mailbox.stop();
    db.close();
  });

  it('对端离线只退避重试，不生成失败通知', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    const { messenger, db, mailbox, manager } = setup({
      peers: new Map([['mac-b', peer('mac-b')]]),
      fetch: fetchMock as unknown as typeof fetch,
    });
    const res = await messenger.send(FROM, { session_id: TO, machine: 'mac-b', message: 'x' });
    if (!res.ok) throw new Error('unreachable');
    await waitUntil(() => fetchMock.mock.calls.length >= 1);
    await new Promise((r) => setTimeout(r, 30));
    expect(db.getMailOut(res.msgId)?.failed_at).toBeNull();
    expect(manager.delivered).toHaveLength(0);
    mailbox.stop();
    db.close();
  });

  it('对端 404（版本过旧）→ 给发送方会话插入失败通知', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 404 }));
    const { messenger, db, mailbox, manager } = setup({
      peers: new Map([['mac-b', peer('mac-b')]]),
      fetch: fetchMock as unknown as typeof fetch,
    });
    const res = await messenger.send(FROM, { session_id: TO, machine: 'mac-b', message: 'x' });
    if (!res.ok) throw new Error('unreachable');
    await waitUntil(() => manager.delivered.length === 1);
    expect(manager.delivered[0]).toMatchObject({ toId: FROM, mode: 'next' });
    expect(manager.delivered[0].text).toBe(
      buildSessionMsgFailedNotice({ msgId: res.msgId, toSession: TO, reason: '对方版本过旧，不支持跨机信箱' }),
    );
    mailbox.stop();
    db.close();
  });

  it('接收跨机 session.msg：投递带来源行，重复邮件不重复投递', async () => {
    const { mailbox, db, manager } = setup({ self: 'mac-b', peers: new Map([['win-a', peer('win-a')]]) });
    const id = 'ffffffff-0000-4000-8000-000000000006';
    const env: MailEnvelope = {
      id,
      from: 'win-a',
      type: 'session.msg',
      taskId: id,
      turn: 1,
      payload: { msgId: id, fromSession: FROM, fromMachine: 'win-a', fromTitle: '远端会话', toSession: TO, text: '你好', mode: 'steer' },
      createdAt: 1,
    };
    expect(mailbox.receive(env).dup).toBe(false);
    expect(mailbox.receive(env).dup).toBe(true);
    await mailbox.drainDispatch();
    expect(manager.delivered).toHaveLength(1);
    expect(parseSessionMsgFooter(manager.delivered[0].text)).toEqual({
      title: '远端会话',
      machine: 'win-a',
      sessionId: FROM,
      body: '你好',
    });
    expect(db.listLocalTurnMsgIdsBySession(TO)).toEqual([id]);
    mailbox.stop();
    db.close();
  });

  it('接收方目标不存在 → 回发 session.msg.failed 给来源机器', async () => {
    const { mailbox, db, manager } = setup({ self: 'mac-b', peers: new Map([['win-a', peer('win-a')]]), existing: [] });
    const id = '11111111-0000-4000-8000-000000000007';
    mailbox.receive({
      id,
      from: 'win-a',
      type: 'session.msg',
      taskId: id,
      turn: 1,
      payload: { msgId: id, fromSession: FROM, fromMachine: 'win-a', fromTitle: '', toSession: TO, text: 'x', mode: 'steer' },
      createdAt: 1,
    });
    await mailbox.drainDispatch();
    expect(manager.delivered).toHaveLength(0);
    const out = db.nextPendingMailOutForPeer('win-a');
    expect(out?.type).toBe('session.msg.failed');
    expect(JSON.parse(out!.payload)).toEqual({ msgId: id, toSession: TO, reason: `目标会话不存在：${TO}`, fromSession: FROM });
    mailbox.stop();
    db.close();
  });

  it('来源机器收到 session.msg.failed → 给发送方会话插入失败通知', async () => {
    const { mailbox, db, manager } = setup({ peers: new Map([['mac-b', peer('mac-b')]]) });
    const id = '22222222-0000-4000-8000-000000000008';
    mailbox.receive({
      id: 'mail-failed-1',
      from: 'mac-b',
      type: 'session.msg.failed',
      taskId: id,
      turn: 1,
      payload: { msgId: id, toSession: TO, reason: `目标会话不存在：${TO}`, fromSession: FROM },
      createdAt: 1,
    });
    await mailbox.drainDispatch();
    expect(manager.delivered).toHaveLength(1);
    expect(manager.delivered[0]).toMatchObject({ toId: FROM, mode: 'next' });
    expect(manager.delivered[0].text).toBe(buildSessionMsgFailedNotice({ msgId: id, toSession: TO, reason: `目标会话不存在：${TO}` }));
    expect(db.getMailIn('mail-failed-1')?.processed_at).not.toBeNull();
    mailbox.stop();
    db.close();
  });
});

describe('工具定义', () => {
  it('文字与参数一字不差', () => {
    expect(SESSION_SEND_FULL_NAME).toBe('mcp__cosyee__session_send');
    expect(SESSION_SEND_TOOL.description).toBe('把一条消息发给另一个 Cosyee 会话（本机或其他机器），立即返回消息 id，不等对方处理。');
    const p = SESSION_SEND_TOOL.inputSchema.properties;
    expect(p.session_id.description).toBe('目标会话的 sessionId');
    expect(p.machine.description).toBe('目标会话所在的机器名，本机不填');
    expect(p.message.description).toBe('要发给对方的完整内容。对方看不到本会话的上下文，结论和要求要写全。');
    expect(p.mode.enum).toEqual(['steer', 'queue']);
    expect(p.mode.description).toBe(
      'steer（默认）：对方正在执行时插入当前这一轮，用于纠正或补充对方手上的任务；queue：对方当前任务结束后再执行，用于交给对方一件独立的事。',
    );
    expect(SESSION_SEND_TOOL.inputSchema.required).toEqual(['session_id', 'message']);
  });

  it('委派子代理的工具清单里没有 session_send', () => {
    expect(DELEGATE_TOOL_NAMES).not.toContain(SESSION_SEND_FULL_NAME);
    expect(DELEGATE_TOOLS.map((t) => t.name)).not.toContain('session_send');
  });
});
