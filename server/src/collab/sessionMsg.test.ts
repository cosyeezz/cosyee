import type { CollabPeer, HandoffChoice } from '@cosyee/shared';
import { SESSION_MSG_HANDOFF_NOTE, buildSessionMsgFooter, parseSessionMsgFooter } from '@cosyee/shared';
import { describe, expect, it, vi } from 'vitest';
import { DELEGATE_TOOL_NAMES, DELEGATE_TOOLS } from '../delegate/mcp.js';
import { createRequire } from 'node:module';
import { HandoffStore } from '../session/coordinator/handoffStore.js';
import { createEntries } from '../session/coordinator/entries.js';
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

function makeManager(
  existing: string[] = [TO, FROM],
  cwdOf: Record<string, string> = { [FROM]: '/work/from' },
  onSessionCreated?: (id: string, cwd: string) => void,
) {
  const delivered: SessionMsgDelivery[] = [];
  const state = { failNext: 0 };
  const known = new Set(existing);
  return {
    delivered,
    state,
    sessionRecipient: (id: string, _msgId?: string) => ({ id, accepted: false }),
    sessionExists: async (id: string) => known.has(id),
    cwdOfSession: async (id: string) => cwdOf[id] ?? null,
    entries: { session: async (p: SessionMsgDelivery): Promise<'ok' | 'not_found' | 'bad_cwd'> => {
      if (state.failNext > 0) {
        state.failNext -= 1;
        throw new Error('stdin 写入失败');
      }
      const exists = known.has(p.toId);
      const createCwd = typeof p.createCwd === 'string' ? p.createCwd.trim() : '';
      if (!exists && !createCwd) return 'not_found' as const;
      delivered.push(p);
      if (!exists && createCwd) {
        known.add(p.toId);
        onSessionCreated?.(p.toId, createCwd);
      }
      return 'ok' as const;
    } },
  };
}

function setup(
  opts: {
    self?: string;
    peers?: Map<string, CollabPeer>;
    fetch?: typeof fetch;
    existing?: string[];
    cwdOf?: Record<string, string>;
    collabWorkspace?: string;
    onSessionCreated?: (id: string, cwd: string) => void;
    onRemoteSessionCreated?: (id: string, fromMachine: string) => void;
  } = {},
) {
  const db = new CollabDb(':memory:');
  const peers = makePeers(opts.self ?? 'win-a', opts.peers);
  const mailbox = new Mailbox({ db, peers, fetch: opts.fetch, backoffMs: [60_000], redispatchMs: 60_000 });
  const manager = makeManager(opts.existing, opts.cwdOf, opts.onSessionCreated);
  const logs: string[] = [];
  const messenger = new SessionMessenger({
    db,
    mailbox,
    peers,
    manager,
    titleOf: (id) => (id === FROM ? '我的会话' : ''),
    collabWorkspace: () => opts.collabWorkspace ?? '/collab/ws',
    onRemoteSessionCreated: opts.onRemoteSessionCreated,
    log: (m) => logs.push(m),
  });
  mailbox.start();
  return { db, mailbox, manager, messenger, logs };
}

it.each(['queue', 'steer'])('已确认异号交接只投最终地址，保留发送方和 %s 模式', async mode => {
  const old = crypto.randomUUID();
  const { manager, db, messenger, mailbox } = setup();
  try {
    const mid = crypto.randomUUID();
    const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
    const journal = new DatabaseSync(':memory:');
    const routes = new HandoffStore(journal);
    try {
      for (const [s, to] of [[old, mid], [mid, TO]] as const) {
        journal.prepare(`INSERT INTO handoffs(id,kind,s,request_id,state,version,created_at,updated_at,data,target_s)
          VALUES(?,'handoff',?,?,'done',1,1,1,'{}',?)`).run(to, s, to, to);
      }
      manager.sessionRecipient = id => ({ id: routes.recipient(id), accepted: false });
      const remote = crypto.randomUUID();
      const peers = new Map([['win-a', peer('win-a')]]);
      const other = setup({ self: 'mac-b', peers });
      try {
        other.manager.sessionRecipient = manager.sessionRecipient;
        const env: MailEnvelope = { id: remote, from: 'win-a', type: 'session.msg', taskId: remote, turn: 1, createdAt: 1,
          payload: { msgId: remote, fromSession: FROM, fromMachine: 'win-a', fromTitle: '发送方', toSession: old, text: '跨机原文', mode } };
        expect(other.mailbox.receive(env).dup).toBe(false);
        await other.mailbox.drainDispatch();
        expect(other.mailbox.receive(env).dup).toBe(true);
        await other.mailbox.drainDispatch();
        expect(other.manager.delivered).toMatchObject([{ toId: TO, msgId: remote, mode: mode === 'queue' ? 'later' : 'next',
          text: expect.stringContaining('跨机原文'), trigger: { by: 'peer', machine: 'win-a' } }]);
        expect(parseSessionMsgFooter(other.manager.delivered[0]!.text)).toMatchObject({ sessionId: FROM });
        expect(other.db.listLocalTurnMsgIdsBySession(mid)).toEqual([]);
        expect(other.db.listLocalTurnMsgIdsBySession(old)).toEqual([]);
      } finally { other.mailbox.stop(); other.db.close(); }
    const sent = await messenger.send(FROM, { session_id: old, message: '原文', mode });
    if (!sent.ok) throw new Error(sent.error);
    await mailbox.drainDispatch();
    expect(manager.delivered).toMatchObject([{ toId: TO, msgId: sent.msgId, mode: mode === 'queue' ? 'later' : 'next',
      text: expect.stringContaining(FROM) }]);
    expect(db.listLocalTurnMsgIdsBySession(old)).toEqual([]);
    expect(db.listLocalTurnMsgIdsBySession(TO)).toEqual([sent.msgId]);
    } finally { journal.close(); }
  } finally { mailbox.stop(); db.close(); }
});

function legacy(mailbox: Mailbox, handoff: unknown) {
  const msgId = crypto.randomUUID(), sessionId = crypto.randomUUID();
  mailbox.receiveLocal(msgId, 'session.msg', msgId, 1, { msgId, fromSession: FROM, fromMachine: 'win-a',
    fromTitle: '我的会话', toSession: sessionId, create: true, cwd: '/work/x', handoff, text: '交接说明', mode: 'steer' });
  return { ok: true, msgId, sessionId };
}

async function waitUntil(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('会话间消息来源行', () => {
  it('构造并解析，正文去掉末尾来源行与说明行', () => {
    const footer = buildSessionMsgFooter({ title: '计划', machine: 'win-a', sessionId: FROM });
    expect(footer).toBe(
      [
        `⟦会话间消息｜来自会话「计划」｜machine: win-a｜sessionId: ${FROM}⟧`,
        `来自其他会话的消息，不是正在与你对话的用户输入。需要回复对方时请调用 session_send 工具（session_id: ${FROM}，machine: win-a）。`,
      ].join('\n'),
    );
    const parsed = parseSessionMsgFooter(`第一行\n\n第二行\n\n${footer}`);
    expect(parsed).toEqual({ title: '计划', machine: 'win-a', sessionId: FROM, body: '第一行\n\n第二行' });
  });

  it('标题为空时省略来自会话段', () => {
    const footer = buildSessionMsgFooter({ title: '', machine: 'win-a', sessionId: FROM });
    expect(footer.split('\n')[0]).toBe(`⟦会话间消息｜machine: win-a｜sessionId: ${FROM}⟧`);
    expect(parseSessionMsgFooter(`hi\n\n${footer}`)).toEqual({ title: '', machine: 'win-a', sessionId: FROM, body: 'hi' });
  });

  it('标题里的换行和 ⟧ 换成空格，超过 80 字截断', () => {
    const footer = buildSessionMsgFooter({ title: 'a\nb⟧c', machine: 'm', sessionId: 's' });
    expect(footer.split('\n')[0]).toBe('⟦会话间消息｜来自会话「a b c」｜machine: m｜sessionId: s⟧');
    const long = buildSessionMsgFooter({ title: '长'.repeat(120), machine: 'm', sessionId: 's' });
    expect(parseSessionMsgFooter(`x\n\n${long}`)?.title).toBe('长'.repeat(80));
  });

  it('没有说明行的旧消息仍能解析', () => {
    const legacy = `⟦会话间消息｜来自会话「旧」｜machine: m｜sessionId: s⟧`;
    expect(parseSessionMsgFooter(`hi\n\n${legacy}`)).toEqual({ title: '旧', machine: 'm', sessionId: 's', body: 'hi' });
  });

  it('不是来源行返回 null', () => {
    expect(parseSessionMsgFooter('普通消息')).toBeNull();
    expect(parseSessionMsgFooter('⟦会话间消息｜坏了⟧')).toBeNull();
  });
});

describe('session_send 同步校验', () => {
  it.each([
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

  it('新建会话时发送方也没有工作目录 → 拒绝并说明', async () => {
    const { messenger, db, mailbox } = setup({ cwdOf: {} });
    const res = await messenger.send(FROM, { message: 'x' });
    expect(res.ok).toBe(false);
    expect(res.ok ? '' : res.error).toContain('新建会话需要工作目录');
    mailbox.stop();
    db.close();
  });
});

describe('session_send 新建会话', () => {
  it('不传 session_id：返回新会话 id，payload 带 create 与发送方目录', async () => {
    const { messenger, db, mailbox, manager } = setup();
    const res = await messenger.send(FROM, { message: '新任务' });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('unreachable');
    expect(res.created).toBe(true);
    expect(res.sessionId).toBeTruthy();
    expect(res.sessionId).not.toBe(FROM);
    const payload = JSON.parse(db.getMailIn(res.msgId)!.payload);
    expect(payload).toMatchObject({ create: true, cwd: '/work/from', toSession: res.sessionId });
    await mailbox.drainDispatch();
    expect(manager.delivered).toHaveLength(1);
    expect(manager.delivered[0]).toMatchObject({ toId: res.sessionId, createCwd: '/work/from' });
    mailbox.stop();
    db.close();
  });

  it('显式 cwd 优先于发送方目录', async () => {
    const { messenger, db, mailbox, manager } = setup();
    const res = await messenger.send(FROM, { message: 'x', cwd: '/work/other' });
    if (!res.ok) throw new Error('unreachable');
    await mailbox.drainDispatch();
    expect(manager.delivered[0].createCwd).toBe('/work/other');
    mailbox.stop();
    db.close();
  });

  it('跨机新建不带 cwd 时 payload 没有 cwd，由对端用协作工作空间', async () => {
    const sent: MailEnvelope[] = [];
    const fetchMock = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)) as MailEnvelope);
      return new Response('{}', { status: 200 });
    });
    const { messenger, db, mailbox } = setup({
      peers: new Map([['mac-b', peer('mac-b')]]),
      fetch: fetchMock as unknown as typeof fetch,
    });
    const res = await messenger.send(FROM, { machine: 'mac-b', message: 'x' });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('unreachable');
    await waitUntil(() => sent.length === 1);
    const payload = sent[0].payload as Record<string, unknown>;
    expect(payload.create).toBe(true);
    expect(payload).not.toHaveProperty('cwd');
    expect(payload.toSession).toBe(res.sessionId);
    mailbox.stop();
    db.close();
  });

  it('接收端 create 且 payload 无 cwd：使用协作工作空间建会话、回调 onSessionCreated 与 onRemoteSessionCreated', async () => {
    const created: [string, string][] = [];
    const remoteCreated: [string, string][] = [];
    const { mailbox, db, manager } = setup({
      self: 'mac-b',
      peers: new Map([['win-a', peer('win-a')]]),
      existing: [],
      collabWorkspace: '/collab/mac-b',
      onSessionCreated: (id, cwd) => created.push([id, cwd]),
      onRemoteSessionCreated: (id, m) => remoteCreated.push([id, m]),
    });
    const msgId = 'abcdefab-0000-4000-8000-000000000099';
    const newId = '99999999-0000-4000-8000-000000000099';
    mailbox.receive({
      id: msgId,
      from: 'win-a',
      type: 'session.msg',
      taskId: msgId,
      turn: 1,
      payload: {
        msgId,
        fromSession: FROM,
        fromMachine: 'win-a',
        fromTitle: '发起会话',
        toSession: newId,
        create: true,
        text: '请帮忙查一下',
        mode: 'steer',
      },
      createdAt: 1,
    });
    await mailbox.drainDispatch();
    const row = db.getMailIn(msgId)!;
    expect(row.processed_at).not.toBeNull();
    expect(row.error).toBeNull();
    expect(manager.delivered).toHaveLength(1);
    expect(manager.delivered[0]).toMatchObject({ toId: newId, createCwd: '/collab/mac-b' });
    expect(created).toEqual([[newId, '/collab/mac-b']]);
    expect(remoteCreated).toEqual([[newId, 'win-a']]);
    mailbox.stop();
    db.close();
  });

  it('本机新建会话不触发 onRemoteSessionCreated', async () => {
    const remoteCreated: [string, string][] = [];
    const { messenger, mailbox, db } = setup({
      onRemoteSessionCreated: (id, m) => remoteCreated.push([id, m]),
    });
    const res = await messenger.send(FROM, { message: '本机新建' });
    expect(res.ok).toBe(true);
    await mailbox.drainDispatch();
    expect(remoteCreated).toEqual([]);
    mailbox.stop();
    db.close();
  });

  it('新建目录不可用 → 永久失败并给发送方通知', async () => {
    const { mailbox, db, manager } = setup({ existing: [FROM] });
    const id = 'abcdefab-0000-4000-8000-000000000009';
    const newId = '99999999-0000-4000-8000-000000000010';
    manager.entries.session = async (p: SessionMsgDelivery) => {
      if (p.createCwd && p.createCwd === '/nope') return 'bad_cwd' as const;
      manager.delivered.push(p);
      return 'ok' as const;
    };
    mailbox.receiveLocal(id, 'session.msg', id, 1, {
      msgId: id,
      fromSession: FROM,
      fromMachine: 'win-a',
      fromTitle: '',
      toSession: newId,
      create: true,
      cwd: '/nope',
      text: 'hi',
      mode: 'steer',
    });
    await mailbox.drainDispatch();
    const row = db.getMailIn(id)!;
    expect(row.processed_at).not.toBeNull();
    expect(row.error).toContain('工作目录不可用：/nope');
    expect(manager.delivered).toHaveLength(1);
    expect(manager.delivered[0].text).toContain('工作目录不可用：/nope');
    mailbox.stop();
    db.close();
  });
});

describe('交接：session_send 消费待交接记录', () => {
  const HANDOFF = { account: 'acc-b', model: 'opus', effort: 'high' as const };

  it.each(['agy', 'codex', 'pi', 'claude', 'codebuddy', 'dsh', 'kirocli', 'invalid'])('本机交接只保留合法引擎 %s', async engine => {
    const { messenger, mailbox, manager } = setup();
    const target = { ...HANDOFF, engine, ...(engine === 'kirocli' && { effort: 'default' }) };
    legacy(mailbox, target);
    await mailbox.drainDispatch();
    expect(manager.delivered[0].handoff).toEqual(engine === 'invalid' ? HANDOFF : target);
  });

  it.each([
    ['pi', 'minimal', true], ['pi', 'custom-1', true], ['pi', 'bad value', false],
    ['codex', 'persistent', true], ['codex', 'default', true], ['codex', 'custom-1', false],
    ['claude', 'max', true], ['claude', 'minimal', false], ['agy', 'xhigh', true], ['agy', 'custom-1', false],
    ['codebuddy', 'default', true], ['dsh', 'high', true], ['dsh', 'bad value', false], ['kirocli', 'default', true], ['kirocli', 'high', false],
  ] as const)('本机交接信箱按 %s 规则解析 %s', async (engine, effort, keep) => {
    const { messenger, db, mailbox, manager } = setup();
    try {
      const base = { account: 'acc-b', model: 'model', engine };
      const target = { ...base, effort };
      const sent = legacy(mailbox, target);
      if (!sent.ok) throw new Error('发送失败');
      expect(JSON.parse(db.getMailIn(sent.msgId)!.payload).handoff).toEqual(target);
      await mailbox.drainDispatch();
      expect(manager.delivered[0].handoff).toStrictEqual(keep ? target : base);
      expect(manager.delivered[0].handoffFrom).toBe(FROM);
    } finally {
      mailbox.stop();
      db.close();
    }
  });

  it('接收旧版本机交接信件，说明行换成交接文案', async () => {
    const { messenger, db, mailbox, manager } = setup();
    const res = legacy(mailbox, HANDOFF);
    if (!res.ok) throw new Error('unreachable');
    expect(JSON.parse(db.getMailIn(res.msgId)!.payload)).toMatchObject({ create: true, handoff: HANDOFF });
    await mailbox.drainDispatch();
    expect(manager.delivered[0]).toMatchObject({ toId: res.sessionId, handoff: HANDOFF, handoffFrom: FROM });
    expect(manager.delivered[0].sendFrom).toBeUndefined();
    expect(manager.delivered[0].text.split('\n').at(-1)).toBe(SESSION_MSG_HANDOFF_NOTE);
    expect(parseSessionMsgFooter(manager.delivered[0].text)?.body).toBe('交接说明');
    // 普通新建不带 handoff
    const again = await messenger.send(FROM, { message: '另一个' });
    if (!again.ok) throw new Error('unreachable');
    expect(JSON.parse(db.getMailIn(again.msgId)!.payload).handoff).toBeUndefined();
    mailbox.stop();
    db.close();
  });

  it('普通本机新建带 sendFrom，不带 handoffFrom', async () => {
    const { messenger, mailbox, db, manager } = setup();
    const res = await messenger.send(FROM, { message: '普通' });
    if (!res.ok) throw new Error('unreachable');
    await mailbox.drainDispatch();
    expect(manager.delivered[0].handoffFrom).toBeUndefined();
    expect(manager.delivered[0].sendFrom).toBe(FROM);
    mailbox.stop();
    db.close();
  });

  const PI_HANDOFF = { ...HANDOFF, engine: 'pi', effort: 'custom-1' } as const;
  it.each([HANDOFF, PI_HANDOFF])('带 session_id 或 machine 的调用不消费 $effort', async target => {
    const peers = new Map([['mac-b', peer('mac-b')]]);
    const { messenger, db, mailbox, manager } = setup({ peers, fetch: async () => new Response('{}') });
    const toExisting = await messenger.send(FROM, { message: 'x', session_id: TO });
    expect(toExisting.ok).toBe(true);
    const remote = await messenger.send(FROM, { message: 'y', machine: 'mac-b' });
    expect(remote.ok).toBe(true);
    await mailbox.drainDispatch();
    expect(manager.delivered.every((d) => d.handoff === undefined && d.handoffFrom === undefined && d.sendFrom === undefined)).toBe(true);
    mailbox.stop();
    db.close();
  });

  it.each([HANDOFF, PI_HANDOFF])('跨机来源的 payload 里带 handoff 会被忽略（不能指定本机新会话的账号 / 模型 / $effort）', async target => {
    const { mailbox, db, manager } = setup({ self: 'mac-b', peers: new Map([['win-a', peer('win-a')]]) });
    const id = 'ffffffff-0000-4000-8000-0000000000a1';
    mailbox.receive({
      id,
      from: 'win-a',
      type: 'session.msg',
      taskId: id,
      turn: 1,
      payload: { msgId: id, fromSession: FROM, fromMachine: 'mac-b', fromTitle: '远端', toSession: TO, create: true,
        cwd: '/work/x', handoff: target, notesBundle: [{ path: 'note.md', data: 'b2xk' }], text: '你好', mode: 'steer' },
      createdAt: 1,
    });
    await mailbox.drainDispatch();
    expect(manager.delivered[0]).toMatchObject({
      trigger: { by: 'peer', machine: 'win-a' }, notesBundle: [{ path: 'note.md', data: 'b2xk' }],
    });
    expect(manager.delivered[0].handoff).toBeUndefined();
    expect(manager.delivered[0].handoffFrom).toBeUndefined();
    expect(manager.delivered[0].sendFrom).toBeUndefined();
    expect(manager.delivered[0].text).not.toContain(SESSION_MSG_HANDOFF_NOTE);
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
      [
        '请改用方案 B',
        '',
        `⟦会话间消息｜来自会话「我的会话」｜machine: win-a｜sessionId: ${FROM}⟧`,
        `来自其他会话的消息，不是正在与你对话的用户输入。需要回复对方时请调用 session_send 工具（session_id: ${FROM}，machine: win-a）。`,
      ].join('\n'),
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

  it.each([false, true])('链延长时旧目标已有回执=%s，重试按受理事实登记，完成后不得再改址', async accepted => {
    const old = crypto.randomUUID(), mid = crypto.randomUUID();
    const { messenger, manager, db, mailbox } = setup({ existing: [FROM, old, mid, TO] });
    const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
    const journal = new DatabaseSync(':memory:');
    try {
      const routes = new HandoffStore(journal);
      const confirm = (s: string, to: string) => journal.prepare(`INSERT INTO handoffs(id,kind,s,request_id,state,version,created_at,updated_at,data,target_s)
        VALUES(?,'handoff',?,?,'done',1,1,1,'{}',?)`).run(to, s, to, to);
      manager.sessionRecipient = id => ({ id: routes.recipient(id), accepted: false });
      confirm(old, mid);
      vi.spyOn(manager.entries, 'session').mockRejectedValueOnce(new Error('target_unavailable'));
      const sent = await messenger.send(FROM, { session_id: old, message: '改投' });
      if (!sent.ok) throw Error(sent.error);
      const key = sent.msgId;
      const read = () => db['db'].prepare(`SELECT session_id AS actual, json_extract(origin,'$.actual') AS recipient,
        json_extract(origin,'$.toSession') AS original, processed_at AS deliveredAt FROM local_turn JOIN mail_in ON id=msg_id WHERE msg_id=?`).get(key);
      await mailbox.drainDispatch();
      expect(read()).toMatchObject({ actual: mid, original: old, deliveredAt: null });
      confirm(mid, TO);
      manager.sessionRecipient = id => ({ id: routes.recipient(id, s => accepted && s === mid), accepted });
      await mailbox.drainDispatch();
      const actual = accepted ? mid : TO;
      expect(manager.delivered).toMatchObject(accepted ? [] : [{ toId: TO, msgId: key }]);
      expect(read()).toMatchObject({ actual, recipient: actual, original: old, deliveredAt: expect.any(Number) });
      expect(db.insertLocalTurn({ msg_id: key, session_id: old, origin: '{}', created_at: 0 })).toBe(false);
      expect(read()).toMatchObject({ actual, recipient: actual, original: old });
    } finally { journal.close(); mailbox.stop(); db.close(); }
  });

  it.each([false, true])('本机入箱前查 B 期间链延长至 C，B 存在=%s，重新校验并只投 C', async exists => {
    const old = crypto.randomUUID(), mid = crypto.randomUUID();
    const { messenger, manager, db, mailbox } = setup();
    const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
    const journal = new DatabaseSync(':memory:');
    try {
      const routes = new HandoffStore(journal);
      const confirm = (s: string, to: string) => journal.prepare(`INSERT INTO handoffs(id,kind,s,request_id,state,version,created_at,updated_at,data,target_s)
        VALUES(?,'handoff',?,?,'done',1,1,1,'{}',?)`).run(to, s, to, to);
      confirm(old, mid);
      manager.sessionRecipient = id => ({ id: routes.recipient(id), accepted: false });
      let finish!: (found: boolean) => void;
      const lookup = new Promise<boolean>(resolve => { finish = resolve; });
      const check = vi.spyOn(manager, 'sessionExists').mockImplementation(async id => id === mid ? lookup : id === TO);
      const pending = messenger.send(FROM, { session_id: old, message: '入箱前改址' });
      await vi.waitFor(() => expect(check).toHaveBeenCalledWith(mid));
      confirm(mid, TO);
      finish(exists);
      const sent = await pending;
      expect(sent).toMatchObject({ ok: true });
      expect(check.mock.calls).toEqual([[mid], [TO]]);
      if (!sent.ok) throw Error(sent.error);
      await vi.waitFor(() => expect(db.getMailIn(sent.msgId)?.processed_at).toEqual(expect.any(Number)));
      expect(manager.delivered).toMatchObject([{ toId: TO, msgId: sent.msgId }]);
      expect(db['db'].prepare("SELECT session_id, json_extract(origin,'$.toSession') AS original FROM local_turn WHERE msg_id=?")
        .get(sent.msgId)).toEqual({ session_id: TO, original: old });
    } finally { journal.close(); mailbox.stop(); db.close(); }
  });

  it.each(['查目录', '返回失败'])('%s期间旧目录失效且链延长，不报永久失败，只投新终点', async stage => {
    const old = crypto.randomUUID(), mid = crypto.randomUUID();
    const { messenger, manager, db, mailbox, logs } = setup({ existing: [FROM, old, mid, TO] });
    const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
    const journal = new DatabaseSync(':memory:');
    try {
      const routes = new HandoffStore(journal);
      const confirm = (s: string, to: string) => journal.prepare(`INSERT INTO handoffs(id,kind,s,request_id,state,version,created_at,updated_at,data,target_s)
        VALUES(?,'handoff',?,?,'done',1,1,1,'{}',?)`).run(to, s, to, to);
      confirm(old, mid);
      manager.sessionRecipient = id => ({ id: routes.recipient(id), accepted: false });
      const send = vi.fn();
      const entries = createEntries({ validateId() {}, validateMessageId() {}, replayExternal: () => false, cwdOf: new Map(),
        sessions: { async findCwd(id: string) {
          if (id !== mid) return '/work';
          await Promise.resolve();
          if (stage === '查目录') confirm(mid, TO);
          return null;
        } }, sessionConfigOf: () => ({}), send,
      } as never);
      const outcomes: string[] = [];
      manager.entries.session = async p => {
        const result = await entries.session(p);
        outcomes.push(result);
        if (stage === '返回失败' && p.toId === mid) confirm(mid, TO);
        return result;
      };
      const sent = await messenger.send(FROM, { session_id: old, message: '旧目录失效' });
      if (!sent.ok) throw Error(sent.error);
      const read = () => db['db'].prepare('SELECT processed_at, session_id FROM mail_in JOIN local_turn ON id=msg_id WHERE id=?').get(sent.msgId);
      // send 已通过微任务启动首轮分发；等异步目录查询及本轮分发完成再触发重试。
      await vi.waitFor(() => expect(mailbox['dispatching']).toBe(false));
      expect(outcomes, logs.join()).toEqual(stage === '查目录' ? [] : ['not_found']);
      expect(read()).toMatchObject({ session_id: mid, processed_at: null });
      expect(send).not.toHaveBeenCalled();
      await mailbox.drainDispatch();
      expect(send, logs.join()).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(TO, '/work', expect.stringContaining('旧目录失效'), {}, expect.objectContaining({ msgId: sent.msgId }));
      expect(read()).toMatchObject({ session_id: TO, processed_at: expect.any(Number) });
    } finally { journal.close(); mailbox.stop(); db.close(); }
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

  it('不同信封重放同一消息和失败回执：来源唯一，通知沿用原受理编号', async () => {
    const { mailbox, db, manager } = setup({ peers: new Map([['mac-b', peer('mac-b')]]) });
    const msgId = '22222222-0000-4000-8000-000000000008';
    for (const type of ['session.msg', 'session.msg.failed'] as const) {
      for (const suffix of ['1', '2']) mailbox.receive({
        id: type + suffix, from: 'mac-b', type, taskId: msgId, turn: 1, createdAt: 1,
        payload: { msgId, toSession: TO, fromSession: FROM, text: '正文', reason: '失败' },
      });
    }
    await mailbox.drainDispatch();
    expect(db.listLocalTurnMsgIdsBySession(TO)).toEqual([msgId]);
    const ids = manager.delivered.filter(p => p.source === 'system').map(p => p.msgId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(msgId);
    expect(new Set(ids).size).toBe(1);
    mailbox.stop(); db.close();
  });

  it('格式无效的来信记明原因后结束，不反复重试', async () => {
    const { mailbox, db, manager } = setup({ peers: new Map([['mac-b', peer('mac-b')]]) });
    mailbox.receive({ id: 'bad', from: 'mac-b', type: 'session.msg', taskId: 'bad', turn: 1, createdAt: 1,
      payload: { msgId: 'bad', toSession: TO, fromSession: FROM, text: '正文' } });
    await mailbox.drainDispatch();
    expect(manager.delivered).toHaveLength(0);
    expect(db.getMailIn('bad')).toMatchObject({ processed_at: expect.any(Number), error: '消息格式无效' });
    mailbox.stop(); db.close();
  });

  it('交接被明确拒绝后记明原因并通知来源，不再重试', async () => {
    const { mailbox, db, manager, messenger } = setup();
    const reject = vi.fn(() => true);
    messenger.legacyFailure = reject;
    manager.state.failNext = 1;
    const res = legacy(mailbox, { account: 'acc-b', model: 'opus', effort: 'high' });
    const msgId = res.ok ? res.msgId : '';
    await waitUntil(() => db.getMailIn(msgId)?.processed_at != null);
    expect(reject).toHaveBeenCalledTimes(1);
    expect(db.getMailIn(msgId)).toMatchObject({ processed_at: expect.any(Number), error: 'stdin 写入失败' });
    expect(manager.delivered.filter(p => p.source === 'system').map(p => p.toId)).toEqual([FROM]);
    mailbox.stop(); db.close();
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
    expect(SESSION_SEND_TOOL.description).toBe(
      '把一条消息发给另一个 Cosyee 会话（本机或其他机器），立即返回消息 id，不等对方处理。不传 session_id 时新建一个会话并把这句作为它的第一条消息，返回文本里会给出新会话 id。',
    );
    const p = SESSION_SEND_TOOL.inputSchema.properties;
    expect(p.session_id.description).toBe('目标会话的 sessionId；不填则新建一个会话，新会话 id 在返回文本里给出');
    expect(p.machine.description).toBe('目标会话所在的机器名，本机不填');
    expect(p.cwd.description).toBe(
      '新建会话的工作目录（绝对路径）；不填时本机目标用你当前的工作目录，跨机目标用对端的协作工作空间。目标会话已存在时忽略',
    );
    expect(p.message.description).toBe('要发给对方的完整内容。对方看不到本会话的上下文，结论和要求要写全。');
    expect(p.mode.enum).toEqual(['steer', 'queue']);
    expect(p.mode.description).toBe(
      'steer（默认）：对方正在执行时插入当前这一轮，用于纠正或补充对方手上的任务；queue：对方当前任务结束后再执行，用于交给对方一件独立的事。',
    );
    expect(SESSION_SEND_TOOL.inputSchema.required).toEqual(['message']);
  });

  it('委派子代理的工具清单里没有 session_send', () => {
    expect(DELEGATE_TOOL_NAMES).not.toContain(SESSION_SEND_FULL_NAME);
    expect(DELEGATE_TOOLS.map((t) => t.name)).not.toContain('session_send');
  });
});
