import type { CollabPeer, SessionConfig, SessionDetail } from '@cosyee/shared';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { PeerTurnEvent, PeerTurnListener, PeerTurnStartParams } from '../claude/manager.js';
import { RemoteBackend } from '../delegate/remote.js';
import { scheduler } from '../scheduler/index.js';
import { CollabDb } from './db.js';
import { CollabPeers } from './peers.js';
import { CollabExecutor, type PeerSessionManager } from './executor.js';
import { Mailbox, type MailEnvelope, type MailboxPeers } from './mailbox.js';

function makeFakeManager() {
  let listener: PeerTurnListener | null = null;
  const started: PeerTurnStartParams[] = [];
  const cancelImpl = vi.fn<(_: string, id: string) => Promise<'cancelled_queued' | 'interrupted' | 'noop'>>(async () => 'noop');
  const deliverPeerQueue = vi.fn(async (_: string) => {});
  const activeSessions = new Set<string>();

  const manager: PeerSessionManager = {
    entries: { peer: async (params) => {
      started.push(params);
    } },
    coordinator: { async run(cmd) {
      if (cmd.type === 'resume') { await deliverPeerQueue(cmd.sessionId); return { status: 'done' }; }
      if (cmd.type !== 'stop' || !cmd.messageId) throw new Error('必须指定轮次消息');
      const action = await cancelImpl(cmd.sessionId, cmd.messageId);
      return { status: 'done', stopped: action === 'cancelled_queued' ? 'unqueued' : action === 'noop' ? 'unknown' : action };
    } },
    isSessionActiveOrPendingResume: (id) => activeSessions.has(id),
    setPeerTurnListener: (fn) => {
      listener = fn;
    },
  };

  return {
    manager,
    started,
    cancelImpl,
    deliverPeerQueue,
    activeSessions,
    emit: (sessionId: string, ev: PeerTurnEvent) => listener?.(sessionId, ev),
  };
}

function makeHarness(opts?: {
  file?: string;
  peers?: CollabPeers;
  backoffMs?: number[];
  detailReply?: string | null;
  detailBySession?: Record<string, string | null>;
  onSessionCreated?: (sessionId: string, cwd: string) => void;
}) {
  const db = new CollabDb(opts?.file ?? ':memory:');
  const sentToA: MailEnvelope[] = [];
  const peerMap = new Map<string, CollabPeer>([
    ['win-a', { name: 'win-a', agent: 'win-a', url: 'http://100.64.0.1:7878', online: true }],
  ]);
  const peers: MailboxPeers = {
    selfName: () => 'mac-b',
    resolve: (n) => peerMap.get(n.toLowerCase() === 'remote-win-a' ? 'win-a' : n.toLowerCase()),
    refresh: async () => [...peerMap.values()],
  };
  const mailbox = new Mailbox({
    db,
    peers: opts?.peers ?? peers,
    backoffMs: opts?.backoffMs,
    fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
      sentToA.push(JSON.parse(String(init?.body ?? '{}')) as MailEnvelope);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch,
  });
  const fakeMgr = makeFakeManager();
  const detailFn = vi.fn(async (id: string, _cwd: string, _opts?: { full?: boolean }): Promise<SessionDetail> => {
    const reply = opts?.detailBySession ? (opts.detailBySession[id] ?? null) : (opts?.detailReply ?? 'B的完整回复');
    return {
      createdAt: 1000,
      lastMessageAt: 2000,
      userMessages: 1,
      toolCalls: 0,
      firstPrompt: 'p',
      lastPrompt: null,
      lastReply: reply ? reply.slice(0, 20) : null,
      lastReplyFull: reply,
      model: 'claude-sonnet-4-6',
      branch: null,
      contextTokens: null,
    };
  });
  const config: SessionConfig = { model: 'sonnet', effort: 'medium' };
  const executor = new CollabExecutor({
    db,
    mailbox,
    manager: fakeMgr.manager,
    sessions: { detail: detailFn },
    collabWorkspace: () => '/collab/ws',
    defaultConfig: () => config,
    onSessionCreated: opts?.onSessionCreated,
  });
  mailbox.start();

  return { db, mailbox, executor, fakeMgr, sentToA, detailFn };
}

async function waitUntil(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('CollabExecutor', () => {
  const first: MailEnvelope = { id: 'in', from: 'win-a', taskId: 'task', turn: 1, type: 'task.new', payload: { prompt: '执行' }, createdAt: 1 };

  async function send(h: ReturnType<typeof makeHarness>, changes: Partial<MailEnvelope>) {
    h.mailbox.receive({ ...first, ...changes });
    await h.mailbox.drainDispatch();
    expect(h.db.getMailIn(changes.id ?? first.id)?.error).toBeNull();
  }

  it.each(['task.new', 'task.append', 'task.cancel'] as const)('%s 拒绝冒用来源，不改任务或轮次', async type => {
    const h = makeHarness();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      h.db.insertTask({ task_id: 'task', role: 'in', peer: 'win-a', session_id: 'sid', origin: null, state: 'queued', created_at: 1, updated_at: 1 });
      h.db.upsertTurn({ task_id: 'task', turn: 1, msg_id: 'original', state: 'queued', updated_at: 1 });
      const task = h.db.getTask('task');
      const turns = h.db.listTurns('task');
      await send(h, { type, from: 'other', turn: type === 'task.append' ? 2 : 1,
        payload: { prompt: 'x', origin: { machine: 'win-a' } } });
      expect(h.fakeMgr.started).toHaveLength(0);
      expect(h.fakeMgr.cancelImpl).not.toHaveBeenCalled();
      expect(h.db.getTask('task')).toEqual(task);
      expect(h.db.listTurns('task')).toEqual(turns);
      expect(h.sentToA).toHaveLength(0);
      expect(warn.mock.calls).toEqual([['[collab] 任务来源不符', JSON.stringify(['task', 'win-a', 'other'])]]);
    } finally {
      warn.mockRestore(); h.executor.stop(); h.mailbox.stop(); h.db.close();
    }
  });

  it.each(['task.new', 'task.append', 'task.cancel'] as const)('%s 不把离线机器名重新解释成在线机器的代理名', async type => {
    const env = { COSYEE_COLLAB_PEERS: 'foo=http://100.64.0.1' };
    const peers = new CollabPeers({ env, hostname: () => 'mac-b', localAgentNames: () => ['foo'],
      overview: async () => { throw new Error(); }, fetch: async () => new Response('', { status: 404 }) });
    await peers.refresh();
    expect(peers.resolve('remote-foo')?.name).toBe('foo');
    const h = makeHarness({ peers });
    try {
      h.db.insertTask({ task_id: 'task', role: 'in', peer: 'remote-foo', session_id: 'sid', origin: null, state: 'queued', created_at: 1, updated_at: 1 });
      h.db.upsertTurn({ task_id: 'task', turn: 1, msg_id: 'original', state: 'queued', updated_at: 1 });
      await send(h, { type, from: 'foo', turn: type === 'task.append' ? 2 : 1 });
      expect(h.db.getMailIn('in')?.processed_at).not.toBeNull();
      expect(h.fakeMgr.started).toHaveLength(0);
      expect(h.fakeMgr.cancelImpl).not.toHaveBeenCalled();
      expect(h.db.listTurns('task')).toMatchObject([{ state: 'queued' }]);
    } finally { h.executor.stop(); h.mailbox.stop(); h.db.close(); }
  });

  async function collidingPeers() {
    const peers = new CollabPeers({ env: { COSYEE_COLLAB_PEERS: 'foo=http://100.64.0.1' },
      hostname: () => 'remote-foo', localAgentNames: () => ['foo'], selfUrl: () => 'http://127.0.0.1:7890',
      overview: async () => { throw new Error(); }, fetch: async () => new Response('', { status: 404 }) });
    await peers.refresh();
    expect(peers.selfName()).toBe('remote-foo');
    expect(peers.resolve('remote-foo')?.name).toBe('foo');
    return peers;
  }

  it('本机名撞远端代理：新建、追加各受理一次，状态、结果和取消走本机原编号', async () => {
    const peers = await collidingPeers();
    const h = makeHarness({ peers });
    const { db, mailbox, fakeMgr } = h;
    const resolve = vi.spyOn(peers, 'resolve');
    const fetch = vi.fn<typeof globalThis.fetch>();
    const sockets = vi.fn(function () { throw new Error('不实际连接'); });
    const backend = new RemoteBackend({ db, mailbox, peers, fetchImpl: fetch, WebSocketImpl: sockets as unknown as typeof import('ws').WebSocket });
    const ctl = new AbortController();
    const opts = { cwd: '/a/work', taskId: 'task', routeAccountId: ' REMOTE-FOO ', signal: ctl.signal, onUpdate: vi.fn() };
    const run = backend.run({ ...opts, prompt: '首轮' });
    try {
      await waitUntil(() => db.getTurn('task', 1)?.state === 'queued');
      const firstTurn = fakeMgr.started[0]!;
      expect(firstTurn.peer.machine).toBe('remote-foo');
      expect(db.getTask('task')).toMatchObject({ role: 'out', peer: 'remote-foo', session_id: firstTurn.sessionId });
      expect(db.getTask('task#local')).toMatchObject({ role: 'in', peer: 'remote-foo', session_id: firstTurn.sessionId });
      expect(db.getMailIn(firstTurn.msgId)).toMatchObject({ type: 'task.status', peer: 'remote-foo', task_id: 'task' });
      fakeMgr.emit(firstTurn.sessionId, { kind: 'start', msgId: firstTurn.msgId });
      await waitUntil(() => db.getTurn('task', 1)?.state === 'running');
      fakeMgr.emit(firstTurn.sessionId, { kind: 'end', info: { ok: true, interrupted: false, compactedInTurn: false, compactRequestedInTurn: false } });
      await waitUntil(() => db.getTurn('task', 1)?.state === 'done');
      expect(await run).toMatchObject({ response: 'B的完整回复', sessionId: firstTurn.sessionId });
      fakeMgr.cancelImpl.mockResolvedValueOnce('cancelled_queued');
      const next = backend.run({ ...opts, prompt: '追加', sessionId: firstTurn.sessionId });
      const cancelled = expect(next).rejects.toThrow('已取消');
      await waitUntil(() => db.getTurn('task', 2)?.state === 'queued');
      ctl.abort();
      await cancelled;
      await waitUntil(() => db.getTurn('task', 2)?.state === 'cancelled');
      await mailbox.drainDispatch();
      expect(fakeMgr.started).toMatchObject([{ text: '首轮' }, { text: '追加', sessionId: firstTurn.sessionId, peer: { machine: 'remote-foo' } }]);
      expect(fakeMgr.cancelImpl.mock.calls).toEqual([[firstTurn.sessionId, fakeMgr.started[1]!.msgId]]);
      expect(db.listTurns('task#local')).toMatchObject([{ state: 'done' }, { state: 'cancelled' }]);
      expect(sockets).toHaveBeenCalled();
      for (const call of sockets.mock.calls) expect(call).toEqual([expect.stringMatching(/^ws:\/\/127\.0\.0\.1:7890\//)]);
      expect(opts.onUpdate).not.toHaveBeenCalled();
      expect(resolve).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(h.sentToA).toEqual([]);
    } finally {
      ctl.abort(); await run.catch(() => {});
      backend.dispose(); h.executor.stop(); mailbox.stop(); db.close();
    }
  });

  it('远端信封别名撞本机名仍按远端机器受理，真实同名不能自投', async () => {
    const peers = await collidingPeers();
    const h = makeHarness({ peers });
    try {
      await send(h, { from: 'remote-foo' });
      expect(h.fakeMgr.started).toMatchObject([{ peer: { machine: 'foo' } }]);
      expect(h.db.getTask('task')?.peer).toBe('foo');
      expect(h.db.getTask('task#local')).toBeNull();
      await waitUntil(() => h.sentToA.length === 1);
      expect(h.sentToA[0]).toMatchObject({ taskId: 'task', type: 'task.status' });
      vi.spyOn(peers, 'resolve').mockReturnValue(peers.selfPeer());
      h.mailbox.receive({ ...first, id: 'same', taskId: 'same', from: 'REMOTE-FOO' });
      await h.mailbox.drainDispatch();
      expect(h.db.getMailIn('same')?.error).toBe('远端任务来源与本机同名');
      expect(h.db.getTask('same#local')).toBeNull();
      expect(h.fakeMgr.started).toHaveLength(1);
    } finally { h.executor.stop(); h.mailbox.stop(); h.db.close(); }
  });

  it('入箱后发现缓存改变，信封身份不变，正文不能改写新建和追加来源', async () => {
    const env = { COSYEE_COLLAB_PEERS: 'remote-foo=http://100.64.0.2' };
    const peers = new CollabPeers({ env, hostname: () => 'mac-b', localAgentNames: () => ['foo'],
      overview: async () => { throw new Error(); }, fetch: async () => new Response('', { status: 404 }) });
    await peers.refresh();
    const h = makeHarness({ peers });
    try {
      h.mailbox.stop();
      const payload = { prompt: '执行', origin: { machine: 'fake', title: '标题' } };
      h.mailbox.receive({ ...first, from: 'REMOTE-FOO', payload });
      h.mailbox.receive({ ...first, id: 'append', type: 'task.append', turn: 2, from: 'remote-foo', payload });
      expect(h.db.getMailIn('in')?.peer).toBe('remote-foo');
      env.COSYEE_COLLAB_PEERS = 'foo=http://100.64.0.1';
      await peers.refresh(true);
      expect(peers.resolve('remote-foo')?.name).toBe('foo');
      const fetch = vi.fn<typeof globalThis.fetch>();
      const mailbox = new Mailbox({ db: h.db, peers, fetch });
      const executor = new CollabExecutor({ db: h.db, mailbox, manager: h.fakeMgr.manager, sessions: { detail: h.detailFn },
        collabWorkspace: () => '/collab/ws', defaultConfig: () => ({ model: 'sonnet', effort: 'medium' }) });
      try {
        await mailbox.drainDispatch();
        expect(h.db.getTask('task')?.peer).toBe('remote-foo');
        expect(h.fakeMgr.started.map(s => s.peer)).toEqual(Array(2).fill({ machine: 'remote-foo', title: '标题', sessionId: '' }));
        expect(fetch).not.toHaveBeenCalled();
      } finally { executor.stop(); mailbox.stop(); }
    } finally { h.executor.stop(); h.mailbox.stop(); h.db.close(); }
  });

  it('取消回执写盘失败仅暂扣同任务，自动重试后顺序执行且不重复受理或回执', async () => {
    const h = makeHarness({ backoffMs: [100, 150] });
    scheduler.startForTest();
    try {
      await send(h, { id: 'cancel', type: 'task.cancel' });
      const write = vi.spyOn(h.db, 'insertMailOut').mockImplementationOnce(() => { throw new Error('写回执失败'); });
      await send(h, {});
      expect(h.db.getMailIn('in')?.processed_at).toBeNull();
      expect(h.db.getTask('task')).toBeNull();
      expect(h.db.earlyCancel('win-a', 'task', 1)).toBe('pending');
      await send(h, { id: 'append', turn: 2, type: 'task.append' });
      await send(h, { id: 'other', taskId: 'other' });
      expect(h.db.getMailIn('append')?.processed_at).toBeNull();
      expect(h.db.getMailIn('other')?.processed_at).toBeTypeOf('number');
      expect(write).toHaveBeenCalledTimes(2);
      expect(h.mailbox.receive(first).dup).toBe(true);
      await waitUntil(() => h.db.getMailIn('append')?.processed_at != null);
      expect(h.db.getMailIn('in')?.processed_at).toBeTypeOf('number');
      expect(h.db.listTurns('task')).toMatchObject([{ state: 'cancelled' }, { state: 'queued' }]);
      expect(h.fakeMgr.started.map(p => p.msgId)).toEqual([h.db.getTurn('other', 1)?.msg_id, h.db.getTurn('task', 2)?.msg_id]);
      expect(h.sentToA.filter(m => m.taskId === 'task')).toMatchObject([{ type: 'task.result', payload: { status: 'cancelled' } }, { type: 'task.status', turn: 2 }]);
    } finally { h.executor.stop(); h.mailbox.stop(); h.db.close(); await scheduler.shutdown(); }
  });

  it('会话侧受理和取消遇到数据库异常，不误判为执行失败或已取消', async () => {
    const h = makeHarness({ backoffMs: [30] });
    scheduler.startForTest();
    try {
      const busy = Object.assign(new Error('busy'), { code: 'ERR_SQLITE_ERROR' });
      const start = vi.spyOn(h.fakeMgr.manager.entries, 'peer').mockRejectedValueOnce(busy);
      await send(h, {});
      expect(h.db.getMailIn('in')?.processed_at).toBeNull();
      await waitUntil(() => h.db.getMailIn('in')?.processed_at != null);
      expect(h.fakeMgr.started).toEqual([start.mock.calls[0]![0]]);
      h.fakeMgr.cancelImpl.mockRejectedValueOnce(busy).mockResolvedValueOnce('cancelled_queued');
      await send(h, { id: 'cancel', type: 'task.cancel' });
      expect(h.db.getMailIn('cancel')?.processed_at).toBeNull();
      expect(h.db.getTurn('task', 1)?.state).toBe('queued');
      await waitUntil(() => h.db.getMailIn('cancel')?.processed_at != null);
      expect(h.db.getTurn('task', 1)?.state).toBe('cancelled');
      expect(h.sentToA).toMatchObject([{ type: 'task.status' }, { type: 'task.result', payload: { status: 'cancelled' } }]);
    } finally { h.executor.stop(); h.mailbox.stop(); h.db.close(); await scheduler.shutdown(); }
  });

  it('确认来信写盘失败时复用原受理和回执', async () => {
    const h = makeHarness({ backoffMs: [20] });
    scheduler.startForTest();
    try {
      vi.spyOn(h.db, 'markMailInProcessed').mockImplementationOnce(() => { throw new Error('确认失败'); });
      await send(h, {});
      expect(h.db.getMailIn('in')?.processed_at).toBeNull();
      await waitUntil(() => h.db.getMailIn('in')?.processed_at != null);
      expect(h.fakeMgr.started).toHaveLength(1);
      expect(h.sentToA).toMatchObject([{ id: h.fakeMgr.started[0]!.msgId, type: 'task.status' }]);
    } finally { h.executor.stop(); h.mailbox.stop(); h.db.close(); await scheduler.shutdown(); }
  });

  it('写回执失败后重启，未处理来信继续，非法和来源不符来信不重试', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-retry-'));
    const file = path.join(dir, 'collab.db');
    let h = makeHarness({ file });
    try {
      await send(h, { id: 'cancel', type: 'task.cancel' });
      vi.spyOn(h.db, 'insertMailOut').mockImplementationOnce(() => { throw new Error('写回执失败'); });
      await send(h, {});
      expect(h.db.getMailIn('in')?.processed_at).toBeNull();
      h.executor.stop(); h.mailbox.stop(); h.db.close();
      h = makeHarness({ file });
      await h.mailbox.drainDispatch();
      await send(h, { id: 'bad', type: 'task.append', turn: 2, payload: {} });
      await send(h, { id: 'wrong', from: 'other', type: 'task.cancel', turn: 2 });
      expect(h.db.listUnprocessedMailIn()).toEqual([]);
      expect(h.db.getTurn('task', 1)?.state).toBe('cancelled');
      expect(h.sentToA).toMatchObject([{ type: 'task.result', turn: 1 }]);
      expect(h.fakeMgr.started).toEqual([]);
    } finally {
      h.executor.stop(); h.mailbox.stop(); h.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['task.new', 'task.append'] as const)('%s 登记事务内再次检查提前取消', async type => {
    const h = makeHarness({ backoffMs: [20] });
    scheduler.startForTest();
    try {
      const turn = type === 'task.new' ? 1 : 2;
      if (turn === 2) await send(h, { id: 'first' });
      vi.spyOn(h.db, 'earlyCancel').mockImplementationOnce((peer, id, n) => {
        h.db.recordEarlyCancel(peer, id, n, 1);
        return null;
      });
      await send(h, { type, turn });
      expect(h.db.getTurn('task', turn)).toBeNull();
      expect(h.db.getMailIn('in')?.processed_at).toBeNull();
      await waitUntil(() => h.db.getMailIn('in')?.processed_at != null);
      expect(h.db.getTurn('task', turn)?.state).toBe('cancelled');
      expect(h.fakeMgr.started).toHaveLength(turn - 1);
      expect(h.sentToA.filter(m => m.type === 'task.result')).toMatchObject([{ turn, payload: { status: 'cancelled' } }]);
    } finally { h.executor.stop(); h.mailbox.stop(); h.db.close(); await scheduler.shutdown(); }
  });

  it('首轮取消、第二轮执行后第三轮断电重放沿用会话，不再新建', async () => {
    const h = makeHarness();
    try {
      await send(h, { id: 'cancel', type: 'task.cancel' });
      await send(h, {});
      await send(h, { id: 'second', type: 'task.append', turn: 2 });
      const { sessionId, msgId } = h.fakeMgr.started[0]!;
      h.fakeMgr.emit(sessionId, { kind: 'start', msgId });
      h.fakeMgr.emit(sessionId, { kind: 'end', info: { ok: true, interrupted: false, compactedInTurn: false, compactRequestedInTurn: false } });
      await h.executor.drain();
      expect(h.db.getTurn('task', 2)?.state).toBe('done');
      h.db.upsertTurn({ task_id: 'task', turn: 3, msg_id: 'third', state: 'queued', updated_at: 1 });
      h.db.updateTaskOrigin('task', JSON.stringify({ machine: 'fake' }), 1);
      await send(h, { id: 'third', type: 'task.append', turn: 3 });
      expect(h.fakeMgr.started).toMatchObject([{ sessionId, isNew: true }, { sessionId, isNew: false, msgId: 'third', peer: { machine: 'win-a' } }]);
    } finally { h.executor.stop(); h.mailbox.stop(); h.db.close(); }
  });

  it('提前取消跨重启保留，命中清理后仍去重，下一轮才建会话', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-cancel-'));
    const file = path.join(dir, 'collab.db');
    let h = makeHarness({ file });
    try {
      for (const id of ['cancel', 'again']) {
        await send(h, { id, type: 'task.cancel', from: 'REMOTE-WIN-A', payload: {} });
      }
      expect(h.db.getTask('task')).toBeNull();
      h.executor.stop(); h.mailbox.stop(); h.db.close();
      h = makeHarness({ file });
      await h.executor.scanOnStartup();
      expect(h.db.earlyCancel('win-a', 'task', 1)).toBe('pending');
      await send(h, {});
      await send(h, { id: 'duplicate' });
      expect(h.db.earlyCancel('win-a', 'task', 1)).toBeNull();
      expect(h.db.getTask('task')?.session_id).toBeNull();
      expect(h.db.getTurn('task', 1)?.state).toBe('cancelled');
      expect(h.fakeMgr.started).toHaveLength(0);
      expect(h.sentToA).toMatchObject([{ type: 'task.result', turn: 1, payload: { status: 'cancelled' } }]);
      await send(h, { id: 'next', type: 'task.append', turn: 2 });
      expect(h.fakeMgr.started).toMatchObject([{ isNew: true, msgId: h.db.getTurn('task', 2)?.msg_id }]);
    } finally {
      h.executor.stop(); h.mailbox.stop(); h.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('别机提前取消无效；追加命中只取消指定轮，终态再取消不留记录', async () => {
    const h = makeHarness();
    try {
      await send(h, { id: 'other', type: 'task.cancel', from: 'other' });
      expect(h.db.earlyCancel('other', 'task', 1)).toBe('pending');
      await send(h, {});
      expect(h.db.earlyCancel('other', 'task', 1)).toBeNull();
      expect(h.fakeMgr.started).toHaveLength(1);
      await send(h, { id: 'cancel', type: 'task.cancel', turn: 2 });
      expect(h.db.earlyCancel('win-a', 'task', 2)).toBe('pending');
      await send(h, { id: 'append', type: 'task.append', turn: 2 });
      await send(h, { id: 'late', type: 'task.cancel', turn: 2 });
      expect(h.db.earlyCancel('win-a', 'task', 2)).toBeNull();
      expect(h.db.getTurn('task', 2)?.state).toBe('cancelled');
      expect(h.db.getTurn('task', 1)?.state).toBe('queued');
      expect(h.fakeMgr.started).toHaveLength(1);
      expect(h.fakeMgr.cancelImpl).not.toHaveBeenCalled();
      expect(h.sentToA.filter(m => m.type === 'task.result')).toMatchObject([{ turn: 2, payload: { status: 'cancelled' } }]);
    } finally { h.executor.stop(); h.mailbox.stop(); h.db.close(); }
  });

  it('追加与取消都早于首轮，回执一次且不抢占首轮', async () => {
    const h = makeHarness();
    try {
      await send(h, { id: 'cancel', type: 'task.cancel', turn: 2 });
      await send(h, { id: 'append', type: 'task.append', turn: 2 });
      await send(h, { id: 'replay', type: 'task.append', turn: 2 });
      expect(h.db.getMailIn('replay')?.processed_at).not.toBeNull();
      expect(h.db.getTask('task')).toBeNull();
      expect(h.sentToA).toMatchObject([{ type: 'task.result', turn: 2, payload: { status: 'cancelled' } }]);
      await send(h, {});
      expect(h.db.getTurn('task', 2)?.state).toBe('cancelled');
      expect(h.db.earlyCancel('win-a', 'task', 2)).toBeNull();
      await send(h, { id: 'duplicate', type: 'task.append', turn: 2 });
      expect(h.fakeMgr.started).toMatchObject([{ isNew: true }]);
      expect(h.sentToA).toHaveLength(2);
    } finally { h.executor.stop(); h.mailbox.stop(); h.db.close(); }
  });

  it('启动扫描和未处理来信重放只按原编号补受理一次', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-resume-'));
    const file = path.join(dir, 'collab.db');
    let h = makeHarness({ file });
    try {
      h.mailbox.stop();
      h.mailbox.receive(first);
      h.db.insertTask({ task_id: 'task', role: 'in', peer: 'win-a', session_id: 'sid', origin: null, state: 'queued', created_at: 1, updated_at: 1 });
      h.db.upsertTurn({ task_id: 'task', turn: 1, msg_id: 'original', state: 'queued', updated_at: 1 });
      h.executor.stop(); h.db.close();
      h = makeHarness({ file });
      await h.executor.scanOnStartup();
      await h.mailbox.drainDispatch();
      await send(h, { id: 'duplicate' });
      expect(h.fakeMgr.started).toMatchObject([{ sessionId: 'sid', msgId: 'original' }]);
      expect(h.db.getMailOut('original')?.type).toBe('task.status');
      expect(h.db.getMailIn(first.id)?.processed_at).toBeTypeOf('number');
    } finally {
      h.executor.stop(); h.mailbox.stop(); h.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['受理前', '受理后回执前'] as const)('%s断电：用原会话、来源和编号补受理及排队回执', async point => {
    const created = vi.fn();
    const h = makeHarness({ onSessionCreated: created });
    const peer = { machine: 'win-a', sessionId: 'source', title: '原来源' };
    const isNew = point === '受理前';
    const turn = isNew ? 1 : 2;
    h.db.insertTask({ task_id: 'task', role: 'in', peer: 'win-a', session_id: 'sid', origin: JSON.stringify(peer), cwd: process.cwd(), state: 'queued', created_at: 1, updated_at: 1 });
    h.db.upsertTurn({ task_id: 'task', turn, msg_id: 'original', state: 'queued', updated_at: 1 });
    const received = new Set(isNew ? [] : ['original']);
    const accept = vi.spyOn(h.fakeMgr.manager.entries, 'peer').mockImplementation(async p => { received.add(p.msgId); });
    h.mailbox.receive({ ...first, turn, type: isNew ? 'task.new' : 'task.append' });
    await h.mailbox.drainDispatch();
    expect(accept).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sid', peer, msgId: 'original', isNew, cwd: process.cwd() }));
    expect([...received]).toEqual(['original']);
    expect(created).toHaveBeenCalledTimes(isNew ? 1 : 0);
    expect(JSON.parse(h.db.getMailOut('original')!.payload)).toEqual({ state: 'queued', sessionId: 'sid', msgId: 'original' });
    h.executor.stop(); h.mailbox.stop(); h.db.close();
  });

  it.each(['可用', '已删除'])('追加轮写库后受理前断电：重放时来信另指定的目录%s', async state => {
    const h = makeHarness();
    const taskDir = process.cwd();
    const cwd = state === '可用' ? path.dirname(taskDir) : path.join(taskDir, 'missing-append-dir');
    h.db.insertTask({ task_id: 'task', role: 'in', peer: 'win-a', session_id: 'sid', origin: '{}', cwd: taskDir, state: 'queued', created_at: 1, updated_at: 1 });
    h.db.upsertTurn({ task_id: 'task', turn: 2, msg_id: 'original', state: 'queued', updated_at: 1 });
    try {
      h.mailbox.receive({ ...first, turn: 2, type: 'task.append', payload: { text: '追加', cwd } });
      await h.mailbox.drainDispatch();
      if (state === '可用') {
        expect(h.fakeMgr.started).toEqual([expect.objectContaining({ sessionId: 'sid', msgId: 'original', isNew: false, cwd })]);
        expect(h.db.getMailOut('original')?.type).toBe('task.status');
      } else {
        expect(h.fakeMgr.started).toEqual([]);
        expect(h.db.getTurn('task', 2)?.state).toBe('error');
        expect(h.db.getMailOut('original')).toBeNull();
        await waitUntil(() => h.sentToA.length > 0);
        expect(h.sentToA).toMatchObject([{ type: 'task.result', taskId: 'task', turn: 2, payload: { status: 'error', text: `工作目录不可用：${cwd}` } }]);
      }
      expect(h.db.getTask('task')?.cwd).toBe(taskDir);
    } finally {
      h.executor.stop(); h.mailbox.stop(); h.db.close();
    }
  });

  it.each(['running', 'done'] as const)('已 %s 的重复来信不再受理或回执', async state => {
    const h = makeHarness();
    h.db.insertTask({ task_id: 'task', role: 'in', peer: 'win-a', session_id: 'sid', origin: '{}', state, created_at: 1, updated_at: 1 });
    h.db.upsertTurn({ task_id: 'task', turn: 1, msg_id: 'original', state, updated_at: 1 });
    h.mailbox.receive(first);
    await h.mailbox.drainDispatch();
    expect(h.fakeMgr.started).toEqual([]);
    expect(h.db.getMailOut('original')).toBeNull();
    expect(h.db.getTurn('task', 1)?.state).toBe(state);
    h.executor.stop(); h.mailbox.stop(); h.db.close();
  });

  it.each(['取消', '停机', '抛错'])('受理途中%s：不提前确认，完成后核对状态', async action => {
    const h = makeHarness();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const accept = vi.spyOn(h.fakeMgr.manager.entries, 'peer').mockImplementation(async () => {
      await gate;
      if (action === '抛错') throw new Error('未受理');
    });
    h.mailbox.receive(first);
    const dispatch = h.mailbox.drainDispatch();
    await waitUntil(() => accept.mock.calls.length === 1);
    expect(h.db.getMailIn('in')?.processed_at).toBeNull();
    const { sessionId, msgId } = accept.mock.calls[0]![0];
    if (action === '停机') h.executor.stop();
    if (action === '取消') {
      h.fakeMgr.cancelImpl.mockResolvedValueOnce('cancelled_queued');
      h.mailbox.receive({ ...first, id: 'cancel', type: 'task.cancel' });
      expect(h.fakeMgr.cancelImpl).not.toHaveBeenCalled();
    }
    release();
    await dispatch;
    if (action === '取消') expect(h.fakeMgr.cancelImpl).toHaveBeenCalledWith(sessionId, msgId);
    else expect(h.db.getMailOut(msgId)).toBeNull();
    if (action === '停机') expect(h.db.getMailIn('in')?.processed_at).toBeNull();
    expect(h.db.getTurn('task', 1)?.state).toBe(action === '停机' ? 'queued' : action === '取消' ? 'cancelled' : 'error');
    h.executor.stop(); h.mailbox.stop(); h.db.close();
  });

  it('handles task.new -> start -> event(usage) -> end -> task.result and ignores duplicate task.new', async () => {
    const h = makeHarness({ detailReply: '最终详细结论\n第二行' });

    h.mailbox.receive({
      id: 'm-new-1',
      from: 'win-a',
      type: 'task.new',
      taskId: 'dlg_task_1',
      turn: 1,
      payload: { prompt: '检查磁盘空间', origin: { machine: 'win-a', sessionId: 'sess-a1', title: '运维排查' } },
      createdAt: 1000,
    });
    // Duplicate task.new with a different mail id must be ignored by (task_id) idempotency
    h.mailbox.receive({
      id: 'm-new-2',
      from: 'win-a',
      type: 'task.new',
      taskId: 'dlg_task_1',
      turn: 1,
      payload: { prompt: '检查磁盘空间', origin: { machine: 'win-a', sessionId: 'sess-a1', title: '运维排查' } },
      createdAt: 1001,
    });

    await h.mailbox.drainDispatch();
    expect(h.fakeMgr.started).toHaveLength(1);
    const startCall = h.fakeMgr.started[0]!;
    expect(startCall.isNew).toBe(true);
    expect(startCall.cwd).toBe('/collab/ws');
    expect(startCall.peer).toEqual({ machine: 'win-a', sessionId: 'sess-a1', title: '运维排查' });
    // Raw prompt without envelope header
    expect(startCall.text).toBe('检查磁盘空间');
    // Inbound turn msg_id is recorded in collab.db for history peerMsgIds lookup
    expect(h.db.listInTurnMsgIdsBySession(startCall.sessionId)).toEqual([startCall.msgId]);

    await waitUntil(() => h.sentToA.some((m) => m.type === 'task.status' && m.payload.state === 'queued'));

    // Runner starts the turn (cosyee_user)
    h.fakeMgr.emit(startCall.sessionId, { kind: 'start', msgId: startCall.msgId });
    await waitUntil(() => h.sentToA.some((m) => m.type === 'task.status' && m.payload.state === 'running'));

    // Runner emits result event with usage and finishes turn
    h.fakeMgr.emit(startCall.sessionId, {
      kind: 'event',
      event: {
        type: 'result',
        subtype: 'success',
        usage: { input_tokens: 120, output_tokens: 45 },
      },
    });
    h.fakeMgr.emit(startCall.sessionId, {
      kind: 'end',
      info: { ok: true, interrupted: false, compactedInTurn: false, compactRequestedInTurn: false },
    });

    await h.executor.drain();
    await waitUntil(() => h.sentToA.some((m) => m.type === 'task.result'));

    const resMail = h.sentToA.find((m) => m.type === 'task.result')!;
    expect(resMail.taskId).toBe('dlg_task_1');
    expect(resMail.turn).toBe(1);
    expect(resMail.payload).toMatchObject({
      status: 'done',
      text: '最终详细结论\n第二行',
      sessionId: startCall.sessionId,
      usage: { input_tokens: 120, output_tokens: 45 },
    });

    h.executor.stop();
    h.mailbox.stop();
    h.db.close();
  });

  it('handles task.append on same session and deduplicates (task_id, turn)', async () => {
    const h = makeHarness({ detailReply: '第二轮回复' });

    h.mailbox.receive({
      id: 'm1',
      from: 'win-a',
      type: 'task.new',
      taskId: 'dlg_task_2',
      turn: 1,
      payload: { prompt: '第一轮', origin: { machine: 'win-a', sessionId: 'sa', title: 'T1' } },
      createdAt: 1000,
    });
    await h.mailbox.drainDispatch();
    const sid = h.fakeMgr.started[0]!.sessionId;

    h.mailbox.receive({
      id: 'm2',
      from: 'win-a',
      type: 'task.append',
      taskId: 'dlg_task_2',
      turn: 2,
      payload: { text: '第二轮追加' },
      createdAt: 2000,
    });
    // Duplicate turn 2 with different mail id
    h.mailbox.receive({
      id: 'm2-dup',
      from: 'win-a',
      type: 'task.append',
      taskId: 'dlg_task_2',
      turn: 2,
      payload: { text: '第二轮追加' },
      createdAt: 2001,
    });
    await h.mailbox.drainDispatch();

    expect(h.fakeMgr.started).toHaveLength(2);
    expect(h.fakeMgr.started[1]!.sessionId).toBe(sid);
    expect(h.fakeMgr.started[1]!.isNew).toBe(false);
    expect(h.fakeMgr.started[1]!.text).toBe('第二轮追加');
    expect(h.db.listInTurnMsgIdsBySession(sid)).toEqual([
      h.fakeMgr.started[0]!.msgId,
      h.fakeMgr.started[1]!.msgId,
    ]);

    h.executor.stop();
    h.mailbox.stop();
    h.db.close();
  });

  it('handles task.cancel for both queued and running turns and ignores cancel on finished turn', async () => {
    const h = makeHarness({ detailReply: 'partial' });

    // Queued cancel
    h.fakeMgr.cancelImpl.mockResolvedValueOnce('cancelled_queued');
    h.mailbox.receive({
      id: 'c-new-1',
      from: 'win-a',
      type: 'task.new',
      taskId: 'dlg_cancel_q',
      turn: 1,
      payload: { prompt: 'queued task', origin: { machine: 'win-a', sessionId: 's', title: '' } },
      createdAt: 1000,
    });
    await h.mailbox.drainDispatch();
    h.mailbox.receive({
      id: 'c-cancel-1',
      from: 'win-a',
      type: 'task.cancel',
      taskId: 'dlg_cancel_q',
      turn: 1,
      payload: {},
      createdAt: 1001,
    });
    await h.mailbox.drainDispatch();
    await waitUntil(() => h.sentToA.some((m) => m.taskId === 'dlg_cancel_q' && m.type === 'task.result'));
    expect(h.sentToA.find((m) => m.taskId === 'dlg_cancel_q' && m.type === 'task.result')?.payload.status).toBe('cancelled');

    // Duplicate cancel after finished must not call cancelPeerTurn again
    const callsBefore = h.fakeMgr.cancelImpl.mock.calls.length;
    h.mailbox.receive({
      id: 'c-cancel-dup',
      from: 'win-a',
      type: 'task.cancel',
      taskId: 'dlg_cancel_q',
      turn: 1,
      payload: {},
      createdAt: 1002,
    });
    await h.mailbox.drainDispatch();
    expect(h.fakeMgr.cancelImpl.mock.calls.length).toBe(callsBefore);

    // Running cancel -> interrupted -> end event yields cancelled
    h.fakeMgr.cancelImpl.mockResolvedValueOnce('interrupted');
    h.mailbox.receive({
      id: 'c-new-2',
      from: 'win-a',
      type: 'task.new',
      taskId: 'dlg_cancel_r',
      turn: 1,
      payload: { prompt: 'running task', origin: { machine: 'win-a', sessionId: 's', title: '' } },
      createdAt: 2000,
    });
    await h.mailbox.drainDispatch();
    const runCall = h.fakeMgr.started[1]!;
    h.fakeMgr.emit(runCall.sessionId, { kind: 'start', msgId: runCall.msgId });
    h.mailbox.receive({
      id: 'c-cancel-2',
      from: 'win-a',
      type: 'task.cancel',
      taskId: 'dlg_cancel_r',
      turn: 1,
      payload: {},
      createdAt: 2001,
    });
    await h.mailbox.drainDispatch();
    h.fakeMgr.emit(runCall.sessionId, {
      kind: 'end',
      info: { ok: false, interrupted: true, compactedInTurn: false, compactRequestedInTurn: false },
    });
    await h.executor.drain();
    await waitUntil(() => h.sentToA.some((m) => m.taskId === 'dlg_cancel_r' && m.type === 'task.result'));
    expect(h.sentToA.find((m) => m.taskId === 'dlg_cancel_r' && m.type === 'task.result')?.payload.status).toBe('cancelled');

    h.executor.stop();
    h.mailbox.stop();
    h.db.close();
  });

  it('attributes resumed turn completion to running turn and performs startup scan accurately', async () => {
    const h = makeHarness({
      detailBySession: {
        'sess-idle-ok': '重启前已落盘的回复',
        'sess-idle-empty': null,
        'sess-resuming': '续跑后的最终回复',
      },
    });
    const now = Date.now();
    // 1. running & idle with reply -> backfill done
    h.db.insertTask({ task_id: 't-idle-ok', role: 'in', peer: 'win-a', session_id: 'sess-idle-ok', origin: '{}', state: 'running', created_at: now, updated_at: now });
    h.db.upsertTurn({ task_id: 't-idle-ok', turn: 1, msg_id: 'm-1', state: 'running', updated_at: now });

    // 2. running & idle without reply -> backfill error
    h.db.insertTask({ task_id: 't-idle-err', role: 'in', peer: 'win-a', session_id: 'sess-idle-empty', origin: '{}', state: 'running', created_at: now, updated_at: now });
    h.db.upsertTurn({ task_id: 't-idle-err', turn: 1, msg_id: 'm-2', state: 'running', updated_at: now });

    // 3. running & pending resume -> wait until onPeerTurn(end)
    h.fakeMgr.activeSessions.add('sess-resuming');
    h.db.insertTask({ task_id: 't-resuming', role: 'in', peer: 'win-a', session_id: 'sess-resuming', origin: '{}', state: 'running', created_at: now, updated_at: now });
    h.db.upsertTurn({ task_id: 't-resuming', turn: 1, msg_id: 'm-orig', state: 'running', updated_at: now });

    // 4. queued turn -> trigger deliverPeerQueue
    h.db.insertTask({ task_id: 't-queued', role: 'in', peer: 'win-a', session_id: 'sess-queued', origin: '{}', state: 'queued', created_at: now, updated_at: now });
    h.db.upsertTurn({ task_id: 't-queued', turn: 1, msg_id: 'm-q', state: 'queued', updated_at: now });

    await h.executor.scanOnStartup();

    await waitUntil(() => h.sentToA.filter((m) => m.type === 'task.result').length === 2);
    expect(h.sentToA.find((m) => m.taskId === 't-idle-ok')?.payload).toMatchObject({ status: 'done', text: '重启前已落盘的回复' });
    expect(h.sentToA.find((m) => m.taskId === 't-idle-err')?.payload).toMatchObject({ status: 'error' });
    expect(h.fakeMgr.deliverPeerQueue).toHaveBeenCalledWith('sess-queued');
    // t-resuming has not finished yet
    expect(h.sentToA.find((m) => m.taskId === 't-resuming')).toBeUndefined();

    // recoverInterrupted sends a resume prompt with a brand-new msgId, then finishes
    h.fakeMgr.emit('sess-resuming', { kind: 'start', msgId: 'resume-msg-new-id' });
    h.fakeMgr.emit('sess-resuming', {
      kind: 'end',
      info: { ok: true, interrupted: false, compactedInTurn: false, compactRequestedInTurn: false },
    });
    await h.executor.drain();
    await waitUntil(() => h.sentToA.some((m) => m.taskId === 't-resuming' && m.type === 'task.result'));
    expect(h.sentToA.find((m) => m.taskId === 't-resuming')?.payload).toMatchObject({
      status: 'done',
      text: '续跑后的最终回复',
    });

    h.executor.stop();
    h.mailbox.stop();
    h.db.close();
  });

  it('runs a task from the local machine under a derived id even when the out row already exists, and replies with the wire id', async () => {
    const h = makeHarness({ detailReply: '本机执行结果' });
    const results: Array<{ taskId: string; turn: number; payload: Record<string, unknown> }> = [];
    h.mailbox.registerHandler('task.result', (mail, payload) => {
      results.push({ taskId: mail.task_id, turn: mail.turn, payload });
    });
    // A 侧（RemoteBackend）已在同一个库里写了 out 行
    h.db.insertTask({
      task_id: 'dlg_self_1',
      role: 'out',
      peer: 'mac-b',
      session_id: null,
      origin: null,
      state: 'running',
      created_at: 1,
      updated_at: 1,
    });

    // 本机 → 本机：信箱本机分支不走 HTTP（fetch 不应被调用）
    h.mailbox.enqueue('mac-b', 'task.new', 'dlg_self_1', 1, {
      prompt: '本机任务',
      origin: { machine: 'mac-b', sessionId: 'main-1', title: '主会话' },
    });
    await waitUntil(() => h.fakeMgr.started.length === 1);
    expect(h.sentToA).toHaveLength(0);

    const call = h.fakeMgr.started[0]!;
    expect(call.text).toBe('本机任务');
    expect(call.peer.machine).toBe('mac-b');
    expect(h.db.getTask('dlg_self_1')?.role).toBe('out');
    const inTask = h.db.getTask('dlg_self_1#local');
    expect(inTask?.role).toBe('in');
    expect(inTask?.session_id).toBe(call.sessionId);
    expect(h.db.getTurn('dlg_self_1#local', 1)?.msg_id).toBe(call.msgId);
    expect(h.db.getTurn('dlg_self_1', 1)).toBeNull();

    h.fakeMgr.emit(call.sessionId, { kind: 'start', msgId: call.msgId });
    h.fakeMgr.emit(call.sessionId, {
      kind: 'end',
      info: { ok: true, interrupted: false, compactedInTurn: false, compactRequestedInTurn: false },
    });
    await h.executor.drain();
    await waitUntil(() => results.length === 1);
    await h.mailbox.drainDispatch();

    // 回发用原 task_id，不带派生后缀
    expect(results[0]!.taskId).toBe('dlg_self_1');
    expect(results[0]!.payload).toMatchObject({ status: 'done', text: '本机执行结果', sessionId: call.sessionId });
    expect(h.db.getTurn('dlg_self_1#local', 1)?.state).toBe('done');
    expect(h.sentToA).toHaveLength(0);

    // 追加一轮：仍按原 id 寻址，落到派生 id 的任务上
    h.mailbox.enqueue('mac-b', 'task.append', 'dlg_self_1', 2, { text: '继续' });
    await waitUntil(() => h.fakeMgr.started.length === 2);
    expect(h.fakeMgr.started[1]!.sessionId).toBe(call.sessionId);
    expect(h.db.getTurn('dlg_self_1#local', 2)).not.toBeNull();

    h.executor.stop();
    h.mailbox.stop();
    h.db.close();
  });

  it('task.new 带 cwd 时按它建会话并写入任务记录，后续轮沿用', async () => {
    const h = makeHarness({ detailReply: '目录结果' });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-exec-cwd-'));
    h.mailbox.receive({
      id: 'm-cwd-1',
      from: 'win-a',
      type: 'task.new',
      taskId: 'dlg_cwd_1',
      turn: 1,
      payload: { prompt: '在指定目录干活', cwd: dir, origin: { machine: 'win-a', sessionId: 'sess-a2', title: '' } },
      createdAt: 1000,
    });
    await h.mailbox.drainDispatch();
    expect(h.fakeMgr.started).toHaveLength(1);
    const first = h.fakeMgr.started[0]!;
    expect(first.cwd).toBe(dir);
    expect(h.db.getTask('dlg_cwd_1')?.cwd).toBe(dir);

    h.fakeMgr.emit(first.sessionId, { kind: 'start', msgId: first.msgId });
    h.fakeMgr.emit(first.sessionId, {
      kind: 'end',
      info: { ok: true, interrupted: false, compactedInTurn: false, compactRequestedInTurn: false },
    });
    await h.executor.drain();

    // 后续轮 payload 不再给 cwd：沿用任务建立时的目录
    h.mailbox.receive({
      id: 'm-cwd-2',
      from: 'win-a',
      type: 'task.append',
      taskId: 'dlg_cwd_1',
      turn: 2,
      payload: { text: '继续' },
      createdAt: 1001,
    });
    await h.mailbox.drainDispatch();
    expect(h.fakeMgr.started).toHaveLength(2);
    expect(h.fakeMgr.started[1]!.cwd).toBe(dir);

    fs.rmSync(dir, { recursive: true, force: true });
    h.executor.stop();
    h.mailbox.stop();
    h.db.close();
  });

  it('task.new 的 cwd 不可用 → 永久失败回执，不建会话', async () => {
    const h = makeHarness();
    h.mailbox.receive({
      id: 'm-cwd-bad',
      from: 'win-a',
      type: 'task.new',
      taskId: 'dlg_cwd_bad',
      turn: 1,
      payload: { prompt: 'x', cwd: path.join(os.tmpdir(), 'cosyee-no-such-dir-xyz') },
      createdAt: 1000,
    });
    await h.mailbox.drainDispatch();
    expect(h.fakeMgr.started).toHaveLength(0);
    await waitUntil(() => h.sentToA.some((m) => m.type === 'task.result'));
    const res = h.sentToA.find((m) => m.type === 'task.result')!;
    expect(res.payload).toMatchObject({ status: 'error' });
    expect(String(res.payload.text)).toContain('工作目录不可用');
    expect(h.db.getMailIn('m-cwd-bad')).toMatchObject({ processed_at: expect.any(Number), error: null });
    h.executor.stop();
    h.mailbox.stop();
    h.db.close();
  });

  it('task.new 指定非协作目录时回调 onSessionCreated，使用默认协作目录时不回调', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-exec-cb-'));
    const created: [string, string][] = [];
    const h = makeHarness({ onSessionCreated: (id, cwd) => created.push([id, cwd]) });

    // 1. 不传 cwd → 默认协作目录，不触发 onSessionCreated
    h.mailbox.receive({
      id: 'm-cb-default',
      from: 'win-a',
      type: 'task.new',
      taskId: 'dlg_cb_default',
      turn: 1,
      payload: { prompt: '默认目录', origin: { machine: 'win-a', sessionId: 's1', title: '' } },
      createdAt: 1000,
    });
    // 2. 指定自定义目录 → 触发 onSessionCreated
    h.mailbox.receive({
      id: 'm-cb-custom',
      from: 'win-a',
      type: 'task.new',
      taskId: 'dlg_cb_custom',
      turn: 1,
      payload: { prompt: '指定目录', cwd: dir, origin: { machine: 'win-a', sessionId: 's2', title: '' } },
      createdAt: 1001,
    });
    await h.mailbox.drainDispatch();
    expect(h.fakeMgr.started).toHaveLength(2);
    expect(created).toEqual([[h.fakeMgr.started[1]!.sessionId, dir]]);

    fs.rmSync(dir, { recursive: true, force: true });
    h.executor.stop();
    h.mailbox.stop();
    h.db.close();
  });
});
