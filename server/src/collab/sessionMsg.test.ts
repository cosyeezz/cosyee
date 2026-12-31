import type { CollabPeer } from '@cosyee/shared';
import { SESSION_MSG_HANDOFF_NOTE, buildSessionMsgFooter, parseSessionMsgFooter } from '@cosyee/shared';
import { describe, expect, it, vi } from 'vitest';
import { CollabDb } from './db.js';
import { Mailbox, type MailboxPeers, type MailEnvelope } from './mailbox.js';
import {
  buildSessionMsgFailedNotice,
  SessionMessenger,
  sessionSendOkText,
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
  const mailbox = new Mailbox({ db, peers, fetch: opts.fetch ?? (async () => new Response(null, { status: 503 })), backoffMs: [60_000], redispatchMs: 60_000 });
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
    expect(footer.split('\n')[0]).toBe(`⟦会话间消息｜来自会话「计划」｜machine: win-a｜sessionId: ${FROM}⟧`);
    expect(footer.split('\n')[1]).toContain(FROM);
    expect(footer).toContain('AgentAppend');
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

  it('不是来源行返回 null', () => {
    expect(parseSessionMsgFooter('普通消息')).toBeNull();
    expect(parseSessionMsgFooter('⟦会话间消息｜坏了⟧')).toBeNull();
  });
});

describe('普通会话消息 同步校验', () => {
  it.each([
    ['空目标不能变成新建', { session_id: ' ', message: 'x' }, 'session_id 不合法'],
    ['不能借普通信箱追加子会话', { session_id: 'dlg_abcdef', message: 'x' }, 'session_id 不合法'],
    ['机器类型错误不能降级为本机', { machine: 1, message: 'x' }, 'machine 不合法'],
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

describe('普通会话消息 新建会话', () => {
  it('不传 session_id：返回新会话 id，payload 带 create 与发送方目录', async () => {
    const { messenger, db, mailbox, manager } = setup();
    const res = await messenger.send(FROM, { message: '新任务' });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('unreachable');
    expect(res).toMatchObject({ created: true, status: 'queued' });
    expect(sessionSendOkText(res)).toContain(`消息 id：${res.msgId}；新建请求已入信箱，预分配 sessionId：${res.sessionId}`);
    expect(sessionSendOkText(res)).not.toContain('已新建会话');
    expect(res.sessionId).toBeTruthy();
    expect(res.sessionId).not.toBe(FROM);
    const payload = JSON.parse(db.getMailIn(res.msgId)!.payload);
    expect(payload).toMatchObject({ create: true, cwd: '/work/from', toSession: res.sessionId });
    await mailbox.drainDispatch();
    expect(manager.delivered).toHaveLength(2);
    expect(manager.delivered[0]).toMatchObject({ toId: res.sessionId, createCwd: '/work/from' });
    expect(manager.delivered[1]).toMatchObject({ toId: FROM, source: 'system', text: expect.stringContaining(`消息 id: ${res.msgId}｜目标 sessionId: ${res.sessionId}｜仅确认首条消息已受理`) });
    const append = await messenger.send(FROM, { session_id: res.sessionId, message: '再核对', mode: 'queue' });
    expect(append).toMatchObject({ ok: true, sessionId: res.sessionId, status: 'queued', mode: 'queue' });
    if (!append.ok) throw new Error('unreachable');
    expect(sessionSendOkText(append)).toContain('追加请求（queue）已入信箱');
    await mailbox.drainDispatch();
    expect(manager.delivered[2]).toMatchObject({ toId: res.sessionId, msgId: append.msgId, mode: 'later' });
    mailbox.stop();
    db.close();
  });

  it('显式资源缺失或引擎不支持时不回退默认独立会话', async () => {
    const { messenger, mailbox, db } = setup();
    const args = { message: 'x', machine: 'win-a', cwd: '/work', account_id: 'acct' };
    for (const binding of [{ engine: 'pi' }, { engine: 'other', model: 'x' }]) {
      expect(await messenger.send(FROM, { ...args, ...binding })).toMatchObject({ ok: false });
    }
    expect(db.listUnprocessedMailIn()).toHaveLength(0);
    mailbox.stop(); db.close();
  });

  it('子会话不得借普通入口启动独立任务或追加', async () => {
    const { messenger, mailbox, db } = setup();
    for (const args of [{ cwd: '/work' }, { session_id: TO }]) {
      expect(await messenger.send('dlg_child', { ...args, message: 'x' })).toMatchObject({ ok: false });
    }
    expect(db.listUnprocessedMailIn()).toHaveLength(0);
    mailbox.stop(); db.close();
  });

  it('对端实际受理后才发确认；追加不能冒充新建回执', async () => {
    const sent: MailEnvelope[] = [];
    const fetchMock: typeof fetch = async (_, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response('{}');
    };
    const a = setup({ peers: new Map([['mac-b', peer('mac-b')]]), fetch: fetchMock });
    const b = setup({ self: 'mac-b', peers: new Map([['win-a', peer('win-a')]]), fetch: fetchMock });
    try {
      const start = await a.messenger.send(FROM, { machine: 'mac-b', message: '新任务' });
      if (!start.ok) throw new Error(start.error);
      await waitUntil(() => sent.length === 1);
      expect(a.manager.delivered).toHaveLength(0);
      b.mailbox.receive(sent[0]);
      await b.mailbox.drainDispatch();
      await waitUntil(() => sent.length === 2);
      expect(sent[1]).toMatchObject({ type: 'session.create.accepted', payload: { msgId: start.msgId } });
      a.mailbox.receive(sent[1]);
      await a.mailbox.drainDispatch();
      expect(a.manager.delivered[0]).toMatchObject({ toId: FROM, source: 'system', text: expect.stringContaining(start.sessionId) });
      const append = await a.messenger.send(FROM, { machine: 'mac-b', session_id: start.sessionId, message: '追加' });
      if (!append.ok) throw new Error(append.error);
      a.mailbox.receive({ ...sent[1], id: 'forged', taskId: append.msgId, payload: { msgId: append.msgId } });
      await a.mailbox.drainDispatch();
      expect(a.db.getMailIn('forged')?.error).toBe('会话回执与原信不符');
      expect(a.manager.delivered).toHaveLength(1);
    } finally {
      a.mailbox.stop(); b.mailbox.stop(); a.db.close(); b.db.close();
    }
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
    expect(payload).toMatchObject({ create: true, requestAcceptance: true });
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

describe('普通会话消息与程序交接隔离', () => {
  const HANDOFF = { account: 'acc-b', model: 'opus', effort: 'high' as const };

  it('本机普通信件不能指定交接配置，只有程序交接使用交接说明', async () => {
    const { messenger, db, mailbox, manager } = setup();
    mailbox.receiveLocal(TO, 'session.msg', TO, 1, { msgId: TO, fromSession: FROM, toSession: TO,
      create: true, cwd: '/work/x', handoff: HANDOFF, text: '普通' });
    await mailbox.drainDispatch();
    expect(manager.delivered[0]).toMatchObject({ toId: TO, sendFrom: FROM });
    expect(manager.delivered[0].handoff).toBeUndefined();
    expect(manager.delivered[0].handoffFrom).toBeUndefined();
    expect(manager.delivered[0].text).not.toContain(SESSION_MSG_HANDOFF_NOTE);
    const text = messenger.handoffText(FROM, '交接说明', TO, crypto.randomUUID());
    expect(text.split('\n').at(-1)).toBe(SESSION_MSG_HANDOFF_NOTE);
    expect(parseSessionMsgFooter(text)?.body).toBe('交接说明');
    mailbox.stop();
    db.close();
  });

  it('本机名撞远端别名时普通本机新建仍带 sendFrom，不带 handoffFrom', async () => {
    const { messenger, mailbox, db, manager } = setup({ peers: new Map([['win-a', peer('mac-b')]]) });
    const res = await messenger.send(FROM, { message: '普通' });
    if (!res.ok) throw new Error('unreachable');
    await mailbox.drainDispatch();
    expect(manager.delivered[0].handoffFrom).toBeUndefined();
    expect(manager.delivered[0].sendFrom).toBe(FROM);
    expect(manager.delivered[0].trigger).toEqual({ by: 'tool', sessionId: FROM });
    expect(parseSessionMsgFooter(manager.delivered[0].text)?.machine).toBe('win-a');
    mailbox.stop();
    db.close();
  });

  const PI_HANDOFF = { ...HANDOFF, engine: 'pi', effort: 'custom-1' } as const;
  it('带 session_id 或 machine 的调用不附带本机新建来源', async () => {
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

  it('远端规范名与本机同名时不投递，不能借用本机交接权限', async () => {
    const { mailbox, db, manager } = setup({ self: 'mac-b', peers: new Map([['alias', peer('MAC-B')]]) });
    try {
      mailbox.receive({ id: TO, from: 'alias', type: 'session.msg', taskId: TO, turn: 1, createdAt: 1,
        payload: { msgId: TO, fromSession: FROM, toSession: TO, create: true, handoff: HANDOFF, text: '你好' } });
      await mailbox.drainDispatch();
      expect(db.getMailIn(TO)).toMatchObject({ processed_at: expect.any(Number), error: expect.any(String) });
      expect(manager.delivered).toHaveLength(0);
      expect(db.hasLocalTurn(TO)).toBe(false);
    } finally { mailbox.stop(); db.close(); }
  });

  it.each([HANDOFF, PI_HANDOFF])('远端别名撞本机名，只认规范来源，忽略正文机器名与交接设置 $effort', async target => {
    const onRemoteSessionCreated = vi.fn();
    const { mailbox, db, manager } = setup({ self: 'mac-b', peers: new Map([['mac-b', peer('win-a')]]),
      existing: [], onRemoteSessionCreated });
    const insert = vi.spyOn(db, 'insertLocalTurn');
    const id = 'ffffffff-0000-4000-8000-0000000000a1';
    mailbox.receive({
      id,
      from: 'mac-b',
      type: 'session.msg',
      taskId: id,
      turn: 1,
      payload: { msgId: id, fromSession: FROM, fromMachine: 'mac-b', fromTitle: '远端', toSession: TO, create: true,
        cwd: '/work/x', handoff: target, notesBundle: [{ path: 'note.md', data: 'b2xk' }], text: '你好', mode: 'steer' },
      createdAt: 1,
    });
    await mailbox.drainDispatch();
    expect(db.getMailIn(id)?.peer).toBe('win-a');
    expect(JSON.parse(insert.mock.calls[0][0].origin).machine).toBe('win-a');
    expect(parseSessionMsgFooter(manager.delivered[0].text)?.machine).toBe('win-a');
    expect(onRemoteSessionCreated).toHaveBeenCalledWith(TO, 'win-a');
    expect(manager.delivered[0]).toMatchObject({
      trigger: { by: 'peer', machine: 'win-a' },
    });
    expect(manager.delivered[0]).not.toHaveProperty('notesBundle');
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
    expect(d.text).toBe(`请改用方案 B\n\n${buildSessionMsgFooter({ title: '我的会话', machine: 'win-a', sessionId: FROM })}`);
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

  it('不同信封重放同一消息和失败回执：来源唯一，通知沿用原受理编号', async () => {
    const { mailbox, db, manager } = setup({ peers: new Map([['mac-b', peer('mac-b')]]) });
    const msgId = '22222222-0000-4000-8000-000000000008';
    mailbox.enqueue('mac-b', 'session.msg', msgId, 1, { msgId, fromSession: FROM, toSession: TO }, undefined, msgId);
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

  it('来源机器收到 session.msg.failed → 给发送方会话插入失败通知', async () => {
    const { mailbox, db, manager } = setup({ peers: new Map([['mac-b', peer('mac-b')]]) });
    const id = '22222222-0000-4000-8000-000000000008';
    mailbox.enqueue('mac-b', 'session.msg', id, 1, { msgId: id, fromSession: FROM, toSession: TO }, undefined, id);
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
