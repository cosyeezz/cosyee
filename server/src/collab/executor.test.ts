import type { CollabPeer, SessionConfig, SessionDetail } from '@cosyee/shared';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { PeerTurnEvent, PeerTurnListener, PeerTurnStartParams } from '../claude/manager.js';
import { Recovery } from '../session/coordinator/recovery.js';
import { CompressionHost } from '../claude/compressionHost.js';
import { Manager } from '../claude/manager.js';
import { scanDetail } from '../engine/shared/history.js';
import { Store } from '../engine/runtime/store.js';
import { Transcripts } from '../session/transcripts.js';
import { AUTO_CONTINUE_TEXT } from '@cosyee/shared';
import { SessionMailbox } from '../session/mailbox.js';
import { RemoteBackend } from '../delegate/remote.js';
import { scheduler } from '../scheduler/index.js';
import { CollabDb } from './db.js';
import { CollabPeers } from './peers.js';
import { CollabExecutor, type PeerSessionManager } from './executor.js';
import { Mailbox, type MailEnvelope, type MailboxPeers } from './mailbox.js';

function makeFakeManager() {
  let listener: PeerTurnListener | null = null;
  const started: PeerTurnStartParams[] = [];
  const cancelImpl = vi.fn<(_: string, id: string, queuedOnly?: boolean) => Promise<'cancelled_queued' | 'interrupted' | 'noop'>>(async () => 'noop');
  const deliverPeerQueue = vi.fn(async (_: string) => {});
  const activeSessions = new Set<string>();

  const manager: PeerSessionManager & { cancelPeerTurn: Manager['stopDelivery'] } = {
    async cancelPeerTurn(sid, id, queuedOnly) {
      const action = await (queuedOnly ? cancelImpl(sid, id!, true) : cancelImpl(sid, id!));
      return action === 'cancelled_queued' ? 'queued' : action === 'noop' ? 'idle' : 'stopped';
    },
    entries: { peer: async (params) => {
      started.push(params);
    } },
    coordinator: { async run(cmd) {
      if (cmd.type === 'resume') { await deliverPeerQueue(cmd.sessionId); return { status: 'done' }; }
      if (cmd.type !== 'stop' || !cmd.messageId) throw new Error('必须指定轮次消息');
      return { status: 'done', stopped: await manager.cancelPeerTurn(cmd.sessionId, cmd.messageId, cmd.queuedOnly) };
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
  const origin = { sessionId: 'source' };

  it.each(['closed', 'stopped'])('%s 开闸清理不查询', async mode => {
    const h = makeHarness();
    try {
      const query = vi.spyOn(h.db, 'listTurnsByRoleAndStates');
      if (mode === 'closed') h.db.close(); else h.executor.stop();
      expect(await h.executor.rejectInvalidSources()).toEqual([]);
      expect(query).not.toHaveBeenCalled();
    } finally { h.executor.stop(); h.mailbox.stop(); h.db.close(); }
  });

  it('没有核销记录的合法轮保留在启动计划里', async () => {
    const h = makeHarness();
    try {
      await send(h, {});
      expect(await h.executor.rejectInvalidSources()).toMatchObject([{ task_id: 'task', state: 'queued' }]);
    } finally { h.executor.stop(); h.mailbox.stop(); h.db.close(); }
  });

  it('开闸跳过已确认及缺失消息，隔离未决凭证，合法消息只投一次', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-gate-'));
    const h = makeHarness({ file: path.join(dir, 'collab.db') });
    const store = new Store(path.join(dir, 'session.db'));
    for (const sessionId of ['sid', 'blocked']) store.save({ sessionId, cwd: dir, account: { machine: 'local', type: 'claude', accountId: 'a' }, model: 'sonnet', kind: 'chat', createdAt: 1, lastActiveAt: 1, revision: 1 });
    const sent: string[] = [];
    const box = new SessionMailbox({ store, startClosed: true, delivery: {
      prepare: async () => ({ status: 'ready', reservation: { kind: 'prompt' } }),
      deliver: async (_, item) => { sent.push(item.messageId); return { status: 'confirmed' }; },
    } });
    h.executor.attachReceipts(box);
    h.fakeMgr.manager.cancelPeerTurn = Manager.prototype['stopDelivery'].bind(Object.assign(Object.create(Manager.prototype), { runners: new Map(), dual: { local: { mailbox: box } } }));
    try {
      for (const id of ['confirmed', 'reserved', 'missing', 'invalid', 'good']) {
        const sid = id === 'reserved' ? 'blocked' : 'sid';
        h.db.insertTask({ task_id: id, role: 'in', peer: 'win-a', session_id: sid, origin: id === 'good' ? JSON.stringify(origin) : null, state: 'queued', created_at: 1, updated_at: 1 });
        h.db.upsertTurn({ task_id: id, turn: 1, msg_id: id, state: 'queued', updated_at: 1 });
        if (id === 'missing') continue;
        const item = { messageId: id, content: [], at: 1, mode: 'queue' as const };
        store.enqueue(sid, item);
        if (id === 'confirmed' || id === 'reserved') {
          const claim = store.receipts.reserve(sid, id, [item]);
          if (!claim) throw new Error('未取得凭证');
          if (id === 'confirmed') expect(store.receipts.confirm(claim, key => store.acknowledge(sid, key))).toBe(true);
        }
      }
      const [blocked] = h.db.listTurnsByRoleAndStates('in', ['queued'], 'blocked');
      expect(h.executor['reconcile'](blocked!)).toBeUndefined();

      await box.startup(path.join(dir, 'queues'), async () => {
        await expect(h.executor.rejectInvalidSources()).resolves.toEqual([expect.objectContaining({ msg_id: 'good' })]);
        return new Map([['sid', 'ready' as const], ['blocked', 'ready' as const]]);
      });
      expect(box.gateClosed).toBe(false);
      await box.pump('sid'); await box.pump('sid');
      expect(sent).toEqual(['good']);
      for (const id of ['confirmed', 'missing', 'invalid']) expect(h.db.getTurn(id, 1)?.state).toBe('error');
      expect(box.messageState('blocked', 'reserved')).toBe('unknown');
      expect(h.db.getTurn('reserved', 1)?.state).toBe('queued');
      expect(box.settleAttempt('blocked', 'reserved', 'resend', () => {})).toBe(false);
      expect(await box.resolve('blocked', 'reserved', 'resend')).toMatchObject({ ok: false, code: 409 });
      expect(await box.resolve('blocked', 'reserved', 'discard')).toEqual({ ok: true });
      expect(h.db.getTurn('reserved', 1)?.state).toBe('error');
    } finally {
      box.dispose(); store.close(); h.executor.stop(); h.mailbox.stop(); h.db.close();
      if (path.dirname(dir) === os.tmpdir() && path.basename(dir).startsWith('cosyee-gate-')) fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  const key = (peer: string) => JSON.stringify([peer, origin.sessionId]);
  const first: MailEnvelope = { id: 'in', from: 'win-a', taskId: 'task', turn: 1, type: 'task.new', payload: { prompt: '执行', origin }, createdAt: 1 };

  async function send(h: ReturnType<typeof makeHarness>, changes: Partial<MailEnvelope>) {
    h.mailbox.receive({ ...first, ...changes, payload: { origin, ...(changes.payload ?? first.payload) } });
    await h.mailbox.drainDispatch();
    expect(h.db.getMailIn(changes.id ?? first.id)?.error).toBeNull();
  }

  it('同机其他会话不能追加、取消或用提前取消抢占下一轮', async () => {
    const h = makeHarness();
    try {
      const payload = { prompt: '越权', origin: { sessionId: 'other' } };
      await send(h, { id: 'early', type: 'task.cancel', payload });
      await send(h, {});
      await send(h, { id: 'cancel', type: 'task.cancel', payload });
      await send(h, { id: 'append', type: 'task.append', turn: 2, payload });
      expect(h.db.getTurn('task', 2)).toBeNull();
      expect(h.fakeMgr.cancelImpl).not.toHaveBeenCalled();
      expect(h.fakeMgr.started).toHaveLength(1);
    } finally { h.executor.stop(); h.mailbox.stop(); h.db.close(); }
  });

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
    const backend = new RemoteBackend({ db, mailbox, peers, owns: () => true, fetchImpl: fetch, WebSocketImpl: sockets as unknown as typeof import('ws').WebSocket });
    const ctl = new AbortController();
    const opts = { cwd: '/a/work', origin: { sessionId: 'source', title: '' }, taskId: 'task', routeAccountId: ' REMOTE-FOO ', signal: ctl.signal, onUpdate: vi.fn() };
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
      const payload = { prompt: '执行', origin: { machine: 'fake', sessionId: 'source', title: '标题' } };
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
        expect(h.fakeMgr.started.map(s => s.peer)).toEqual(Array(2).fill({ machine: 'remote-foo', title: '标题', sessionId: 'source' }));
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
      expect(h.db.earlyCancel(key('win-a'), 'task', 1)).toBe('pending');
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
      h.db.updateTaskOrigin('task', JSON.stringify({ machine: 'fake', sessionId: 'source' }), 1);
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
      expect(h.db.earlyCancel(key('win-a'), 'task', 1)).toBe('pending');
      await send(h, {});
      await send(h, { id: 'duplicate' });
      expect(h.db.earlyCancel(key('win-a'), 'task', 1)).toBeNull();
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
      expect(h.db.earlyCancel(key('other'), 'task', 1)).toBe('pending');
      await send(h, {});
      expect(h.db.earlyCancel(key('other'), 'task', 1)).toBeNull();
      expect(h.fakeMgr.started).toHaveLength(1);
      await send(h, { id: 'cancel', type: 'task.cancel', turn: 2 });
      expect(h.db.earlyCancel(key('win-a'), 'task', 2)).toBe('pending');
      await send(h, { id: 'append', type: 'task.append', turn: 2 });
      await send(h, { id: 'late', type: 'task.cancel', turn: 2 });
      expect(h.db.earlyCancel(key('win-a'), 'task', 2)).toBeNull();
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
      expect(h.db.earlyCancel(key('win-a'), 'task', 2)).toBeNull();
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
      h.db.insertTask({ task_id: 'task', role: 'in', peer: 'win-a', session_id: 'sid', origin: JSON.stringify(origin), state: 'queued', created_at: 1, updated_at: 1 });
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
    h.db.insertTask({ task_id: 'task', role: 'in', peer: 'win-a', session_id: 'sid', origin: JSON.stringify(origin), cwd: taskDir, state: 'queued', created_at: 1, updated_at: 1 });
    h.db.upsertTurn({ task_id: 'task', turn: 2, msg_id: 'original', state: 'queued', updated_at: 1 });
    try {
      h.mailbox.receive({ ...first, turn: 2, type: 'task.append', payload: { text: '追加', cwd, origin } });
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
      payload: { text: '第二轮追加', origin: { sessionId: 'sa' } },
      createdAt: 2000,
    });
    // Duplicate turn 2 with different mail id
    h.mailbox.receive({
      id: 'm2-dup',
      from: 'win-a',
      type: 'task.append',
      taskId: 'dlg_task_2',
      turn: 2,
      payload: { text: '第二轮追加', origin: { sessionId: 'sa' } },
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
      payload: { origin: { sessionId: 's' } },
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
      payload: { origin: { sessionId: 's' } },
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
      payload: { origin: { sessionId: 's' } },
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

  it.each(['idle', 'resuming', 'queued', 'invalid'])('启动拒绝无有效来源的 %s 轮', async kind => {
    const h = makeHarness({ detailBySession: { sid: '不应补发' } });
    try {
      const state = kind === 'queued' ? 'queued' : 'running';
      if (kind === 'resuming') h.fakeMgr.activeSessions.add('sid');
      const origin = kind === 'idle' ? '{}' : kind === 'resuming' ? '{' : kind === 'invalid' ? '{"sessionId":"../other"}' : '{"sessionId":" "}';
      h.db.insertTask({ task_id: 'old', role: 'in', peer: 'win-a', session_id: 'sid', origin, state, created_at: 1, updated_at: 1 });
      h.db.upsertTurn({ task_id: 'old', turn: 1, msg_id: 'old-msg', state, updated_at: 1 });
      await h.executor.scanOnStartup();
      expect(h.db.getTurn('old', 1)).toMatchObject({ state: 'error', result_payload: expect.stringContaining('来源会话') });
      expect(h.db.getTask('old')?.state).toBe('error');
      expect(h.db.listTurnsByRoleAndStates('in', ['running', 'queued'])).toEqual([]);
      expect(h.fakeMgr.deliverPeerQueue).not.toHaveBeenCalled();
      expect(h.detailFn).not.toHaveBeenCalled();
      expect(h.sentToA).toEqual([]);
      if (state === 'queued') expect(h.fakeMgr.cancelImpl.mock.calls).toEqual([['sid', 'old-msg', true]]);
      else expect(h.fakeMgr.cancelImpl).not.toHaveBeenCalled();
    } finally { h.executor.stop(); h.mailbox.stop(); h.db.close(); }
  });

  it('普通信箱开闸或合法任务投递前先撤回同会话无来源消息', async () => {
    const h = makeHarness();
    const pending = new Set(['old', 'good']);
    h.fakeMgr.cancelImpl.mockImplementation(async (_, msg) => { pending.delete(msg); return 'cancelled_queued'; });
    h.fakeMgr.deliverPeerQueue.mockImplementation(async () => { expect([...pending]).toEqual(['good']); });
    try {
      for (const id of pending) {
        h.db.insertTask({ task_id: id, role: 'in', peer: 'win-a', session_id: 'sid', origin: id === 'good' ? '{"sessionId":"src"}' : null,
          state: 'queued', created_at: 1, updated_at: 1 });
        h.db.upsertTurn({ task_id: id, turn: 1, msg_id: id, state: 'queued', updated_at: 1 });
      }
      await h.executor.rejectInvalidSources();
      expect([...pending]).toEqual(['good']);
      await h.executor.scanOnStartup();
      expect(h.fakeMgr.deliverPeerQueue).toHaveBeenCalledWith('sid');
      h.fakeMgr.emit('sid', { kind: 'start', msgId: 'good' });
      expect(h.db.getTurn('good', 1)?.state).toBe('running');
      h.fakeMgr.emit('sid', { kind: 'end', info: { ok: true, interrupted: false, compactedInTurn: false, compactRequestedInTurn: false } });
      await h.executor.drain();
      await waitUntil(() => h.sentToA.some(m => m.type === 'task.result'));
      expect(h.sentToA.filter(m => m.type === 'task.result')).toMatchObject([{ taskId: 'good', turn: 1, payload: { status: 'done', text: 'B的完整回复' } }]);
      expect(h.fakeMgr.cancelImpl).toHaveBeenCalledOnce();
    } finally { h.executor.stop(); h.mailbox.stop(); h.db.close(); }
  });

  it.each(['confirm', 'discard', 'resend', 'auto', '关闭', '非法运行', '未决运行', '普通消息', '先写信箱', '已换号', '运行中确认'])('核销 %s 后按最终凭证幂等收尾', async mode => {
    const store = new Store(':memory:');
    const box = new SessionMailbox({ store, startClosed: true, delivery: {
      prepare: async () => ({ status: 'ready', reservation: { kind: 'prompt' } }),
      deliver: async () => ({ status: 'confirmed' }),
    } });
    const h = makeHarness({ detailReply: '核销正文' });
    try {
      const id = 'sid', key = 'old';
      store.save({ sessionId: id, cwd: '/dir', account: { machine: 'local', type: 'claude', accountId: 'a' }, model: 'sonnet', kind: 'chat', createdAt: 1, lastActiveAt: 1, revision: 1 });
      const item = { messageId: key, source: mode === '普通消息' ? 'user' as const : 'peer' as const, content: [], at: 1, mode: 'queue' as const };
      store.enqueue(id, item);
      const binding = JSON.stringify([JSON.stringify(['local', 'claude', 'a']), '/dir']);
      expect(store.receipts.reserve(id, 'attempt', [item], 'prompt', { binding })).toBeTruthy();
      if (mode === '普通消息') {
        h.executor.attachReceipts(box);
        h.db.close();
        expect(await box.resolve(id, key, 'resend')).toEqual({ ok: true });
        return;
      }
      const state = mode === '非法运行' || mode === '未决运行' ? 'running' : 'queued';
      h.db.insertTask({ task_id: key, role: 'in', peer: 'win-a', session_id: id, origin: mode === '非法运行' ? null : JSON.stringify(origin), state, created_at: 1, updated_at: 1 });
      h.db.upsertTurn({ task_id: key, turn: 1, msg_id: key, state, updated_at: 1 });
      h.executor.attachReceipts(box);
      if (mode === '未决运行') {
        await h.executor.scanOnStartup();
        expect(h.db.getTurn(key, 1)?.state).toBe('running');
        expect(h.detailFn).not.toHaveBeenCalled();
        return;
      }
      if (mode === '关闭' || mode === '非法运行') {
        if (mode === '关闭') h.db.close();
        expect(box.settleAttempt(id, 'attempt', 'resend', () => {})).toBe(false);
        expect(await box.resolve(id, key, 'resend')).toMatchObject({ ok: false, code: 409 });
        if (mode === '非法运行') {
          expect(await box.resolve(id, key, 'confirm')).toEqual({ ok: true });
          expect(h.db.getTurn(key, 1)?.state).toBe('error');
        }
        return;
      }
      if (mode === 'confirm') {
        const turn = { turnId: 'attempt', messageIds: [key], startedBy: 'message' as const, startedAt: 1 };
        store.start(id, turn);
        store.frame(store.get(id)!, 'attempt', { type: 'user', uuid: key, message: { content: '任务' } }, 1);
        store.end(id, turn, { outcome: 'ok', text: '已提交但原生尚未落盘' }, 2);
      }
      if (mode === '运行中确认') h.fakeMgr.activeSessions.add(id);
      if (mode === 'resend') {
        h.db.insertTask({ task_id: 'other', role: 'in', peer: 'win-a', session_id: id, origin: JSON.stringify(origin), state: 'running', created_at: 1, updated_at: 1 });
        h.db.upsertTurn({ task_id: 'other', turn: 1, msg_id: 'other', state: 'running', updated_at: 1 });
        const manager = Object.assign(Object.create(Manager.prototype), { runners: new Map(), dual: { local: { mailbox: box } } });
        h.fakeMgr.manager.cancelPeerTurn = Manager.prototype['stopDelivery'].bind(manager);
        h.mailbox.receive({ ...first, type: 'task.cancel', taskId: key, turn: 1, payload: { origin } });
        await waitUntil(() => h.db.getTurn(key, 1)?.state === 'queued' && h.executor['cancelRequested'].size === 1);
      }
      if (mode === '先写信箱') {
        const next = store.receipts.resolve(id, 'attempt', 'resend');
        if (!next) throw new Error('首次换号失败');
        expect(store.receipts.reserve(id, 'again', next, 'prompt', { binding })).toBeTruthy();
        expect(store.receipts.resolve(id, 'again', 'resend')).toBeTruthy();
      }
      else if (mode === 'auto') {
        expect(box.settleAttempt(id, 'attempt', 'resend', () => {})).toBeTruthy();
        box.publishSettlement(id, [key]);
      } else expect(await box.resolve(id, key, mode === '运行中确认' ? 'confirm' : mode === 'confirm' || mode === 'discard' ? mode : 'resend')).toEqual({ ok: true });
      if (mode === '先写信箱' || mode === '已换号') { await h.executor.scanOnStartup(); await h.executor.scanOnStartup(); }
      await h.executor.drain();
      if (mode === '运行中确认') {
        expect(h.db.getTurn(key, 1)?.state).toBe('running');
        expect(h.executor['trackers'].get(id)?.target.msg_id).toBe(key);
      }
      else if (mode === 'discard') expect(h.db.getTurn(key, 1)?.state).toBe('cancelled');
      else if (mode === 'confirm') {
        await waitUntil(() => h.sentToA.some(m => m.type === 'task.result'));
        expect(h.sentToA.find(m => m.type === 'task.result')?.payload).toMatchObject({ status: 'done', text: '已提交但原生尚未落盘' });
      } else {
        const replacement = store.receipts.stateOf(id, key)!.replacement!;
        const msgId = mode === '先写信箱' ? store.receipts.stateOf(id, replacement)!.replacement! : replacement;
        expect(msgId).toBeTruthy();
        expect(h.db.getTurn(key, 1)?.msg_id).toBe(msgId);
        h.fakeMgr.emit(id, { kind: 'start', msgId });
        expect(h.db.getTurn(key, 1)?.state).toBe('running');
        h.fakeMgr.emit(id, { kind: 'end', msgId }); await h.executor.drain();
        expect(h.detailFn).toHaveBeenCalledWith(id, expect.any(String), { full: true, replyTo: msgId });
        await waitUntil(() => h.sentToA.some(m => m.type === 'task.result'));
        expect(h.sentToA.find(m => m.type === 'task.result')?.payload.text).toBe('核销正文');
      }
    } finally { box.dispose(); store.close(); h.executor.stop(); h.mailbox.stop(); h.db.close(); }
  });

  it.each(['图片', '同文', '错误隔离', '未决匹配', '未决普通', '未决确认', '读取换号', '读取未决', '换号即开轮', '双运行', '确认后空闲', '无匹配空闲'])('真实历史与在线收尾：%s', async mode => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-peer-history-'));
    const file = path.join(dir, 'sid.jsonl');
    const sessions = new Transcripts(null, { titleFile: path.join(dir, 'titles.db') });
    sessions.locate = async () => ({ dir, file });
    const store = new Store(path.join(dir, 'session.db'));
    const box = new SessionMailbox({ store, startClosed: true, delivery: {
      prepare: async () => ({ status: 'ready', reservation: { kind: 'prompt' } }), deliver: async () => ({ status: 'confirmed' }),
    } });
    const h = makeHarness({ file: path.join(dir, 'collab.db') });
    try {
      h.executor.attachReceipts(box);
      h.detailFn.mockImplementation(sessions.detail.bind(sessions));
      const sid = 'sid';
      store.save({ sessionId: sid, cwd: dir, account: { machine: 'local', type: 'claude', accountId: 'a' }, model: 'sonnet', kind: 'chat', createdAt: 1, lastActiveAt: 1, revision: 1 });
      const reserve = () => {
        const item = { messageId: 'a', source: 'peer' as const, content: [], at: 1, mode: 'queue' as const };
        store.enqueue(sid, item);
        expect(store.receipts.reserve(sid, 'attempt', [item], 'prompt', { binding: JSON.stringify([JSON.stringify(['local', 'claude', 'a']), dir]) })).toBeTruthy();
      };
      const multi = ['双运行', '确认后空闲', '无匹配空闲'].includes(mode);
      for (const id of multi ? ['a', 'b'] : ['a']) {
        const state = mode === '确认后空闲' && id === 'a' ? 'queued' : 'running';
        h.db.insertTask({ task_id: id, role: 'in', peer: 'win-a', session_id: sid, origin: JSON.stringify(origin), state, created_at: 1, updated_at: 1 });
        h.db.upsertTurn({ task_id: id, turn: 1, msg_id: id, state, updated_at: 1 });
      }
      const rows = [
        { uuid: 'a', type: 'user', message: { content: 'task' } },
        { uuid: 'tool', type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't' }] } },
        { uuid: 'auto', type: 'user', origin: 'continue', message: { content: AUTO_CONTINUE_TEXT } },
        { uuid: 'meta', type: 'user', meta: { origin: 'continue' }, message: { content: '续接' } },
        { uuid: 'next', type: 'user', mode: 'next', message: { content: '插话' } },
        { uuid: 'f', type: 'assistant', message: { content: [{ type: 'text', text: 'first' }] } },
        { uuid: 'b', type: 'user', message: { content: mode === '图片' ? [{ type: 'image', source: { type: 'base64' } }] : mode === '同文' ? AUTO_CONTINUE_TEXT : 'second' } },
        { uuid: 'p', type: 'assistant', message: { content: [{ type: 'text', text: 'private' }] } },
      ];
      fs.writeFileSync(file, mode === '错误隔离' ? '' : rows.map((r, i) => JSON.stringify({ ...r, parentUuid: rows[i - 1]?.uuid ?? null })).join('\n') + '\n');
      const emit = (ev: PeerTurnEvent) => h.fakeMgr.emit(sid, ev);
      const result = (id: string) => h.sentToA.find(m => m.type === 'task.result' && m.taskId === id)?.payload;
      if (multi || mode === '错误隔离') h.fakeMgr.activeSessions.add(sid);
      if (mode.startsWith('未决') || mode === '确认后空闲') reserve();
      if (['读取换号', '读取未决', '换号即开轮'].includes(mode)) {
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        h.detailFn.mockImplementationOnce(async (...params) => { await gate; return sessions.detail(...params); });
        emit({ kind: 'end', msgId: 'a' });
        await waitUntil(() => h.detailFn.mock.calls.length > 0);
        reserve();
        if (mode !== '读取未决') expect(await box.resolve(sid, 'a', 'resend')).toEqual({ ok: true });
        if (mode === '换号即开轮') {
          const msgId = store.receipts.stateOf(sid, 'a')!.replacement!;
          emit({ kind: 'start', msgId });
          expect(h.db.getTurn('a', 1)?.state).toBe('running');
          release();
          await h.executor.drain();
          emit({ kind: 'end', msgId: 'a' });
          await h.executor.drain();
          expect(h.db.getTurn('a', 1)?.state).toBe('running');
          emit({ kind: 'end', msgId, info: { ok: true, text: '新编号', interrupted: false, compactedInTurn: false, compactRequestedInTurn: false } });
          await h.executor.drain();
          await waitUntil(() => !!result('a'));
          expect(result('a')).toMatchObject({ status: 'done', text: '新编号' });
          return;
        }
        release();
        if (mode === '读取未决') {
          await h.executor.drain();
          expect(h.db.getTurn('a', 1)?.state).toBe('running');
          expect(await box.resolve(sid, 'a', 'discard')).toEqual({ ok: true });
          expect(h.db.getTurn('a', 1)?.state).toBe('cancelled');
          return;
        }
      } else await h.executor.scanOnStartup();
      if (mode.startsWith('未决')) {
        emit({ kind: 'start', msgId: 'a' });
        emit({ kind: 'end', msgId: mode === '未决匹配' ? 'a' : 'b' });
        await h.executor.drain();
        expect(h.db.getTurn('a', 1)?.state).toBe('running');
        expect(h.detailFn).not.toHaveBeenCalled();
        if (mode === '未决确认') {
          expect(await box.resolve(sid, 'a', 'confirm')).toEqual({ ok: true });
          await h.executor.drain();
          expect(h.executor['trackers'].has(sid)).toBe(false);
          await waitUntil(() => !!result('a'));
          expect(result('a')).toMatchObject({ status: 'done', text: 'first' });
          return;
        }
        let release!: () => void;
        h.fakeMgr.cancelImpl.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve('cancelled_queued'); }));
        const cancel = send(h, { id: 'cancel', taskId: 'a', type: 'task.cancel' });
        await waitUntil(() => !!release);
        expect(await box.resolve(sid, 'a', 'resend')).toEqual({ ok: true });
        release();
        await cancel;
        expect(h.executor['trackers'].has(sid)).toBe(false);
        expect(h.executor['cancelRequested'].size).toBe(0);
      }
      if (mode.startsWith('未决') || mode === '读取换号') {
        await h.executor.drain();
        expect(h.db.getTurn('a', 1)).toMatchObject({ state: 'queued', msg_id: store.receipts.stateOf(sid, 'a')!.replacement });
        expect(result('a')).toBeUndefined();
        return;
      }
      if (multi || mode === '错误隔离') {
        if (mode === '确认后空闲') expect(await box.resolve(sid, 'a', 'confirm')).toEqual({ ok: true });
        const msgId = mode === '无匹配空闲' ? 'other' : 'b';
        emit({ kind: 'start', msgId });
        if (mode === '错误隔离') expect(h.executor['trackers'].has(sid)).toBe(false);
        emit({ kind: 'event', event: { type: 'result', is_error: true, result: 'private error' } });
        emit({ kind: 'end', msgId, info: { ok: mode !== '错误隔离', text: 'private', interrupted: false, compactedInTurn: false, compactRequestedInTurn: false } });
        h.fakeMgr.activeSessions.delete(sid);
        await h.executor.drain();
      }
      expect(h.db.getTurn('a', 1)?.state).toBe(mode === '错误隔离' ? 'error' : 'done');
      await waitUntil(() => !!result('a') && (!multi || !!result('b')));
      expect(result('a')).toMatchObject(mode === '错误隔离' ? { status: 'error', text: '未获取到回复' } : { status: 'done', text: 'first' });
      if (multi) expect(result('b')).toMatchObject({ status: 'done', text: 'private' });
    } finally {
      h.executor.stop(); h.mailbox.stop(); box.dispose(); store.close(); h.db.close(); sessions.titles.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('全局不强制索引，单会话统计前后均按会话索引定位', () => {
    const h = makeHarness();
    try {
      const sql = h.db['db'];
      for (let i = 0; i < 500; i++) {
        h.db.insertTask({ task_id: `${i}`, role: 'in', peer: 'win-a', session_id: `s${i}`, origin: null, state: 'queued', created_at: 1, updated_at: 1 });
        h.db.upsertTurn({ task_id: `${i}`, turn: 1, state: 'queued', updated_at: 1 });
      }
      const prepare = vi.spyOn(sql, 'prepare');
      for (const analyze of [false, true]) {
        if (analyze) sql.exec('ANALYZE');
        h.db.listTurnsByRoleAndStates('in', ['queued']);
        expect(prepare.mock.calls.at(-1)![0]).not.toMatch(/INDEXED BY/);
        h.db.listTurnsByRoleAndStates('in', ['queued'], 's2');
        const plan = sql.prepare('EXPLAIN QUERY PLAN ' + prepare.mock.calls.at(-1)![0]).all('in', 's2', 'queued');
        expect(JSON.stringify(plan)).toContain('idx_collab_task_session (role=? AND session_id=?)');
      }
    } finally { h.executor.stop(); h.mailbox.stop(); h.db.close(); }
  });

  it('插话和凭证续接不截断原任务，同文普通消息仍截断，缺编号不借最新回复', () => {
    const records = [
      { type: 'user', uuid: 'a', message: { content: 'task' } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'before' }] } },
      { type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', source_uuid: 's', prompt: '插话' } },
      { type: 'user', uuid: 'steer', steer: true, message: { content: '插话' } },
      { type: 'user', uuid: 'r', message: { content: '服务已重启，从中断处继续。' } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'after' }] } },
      { type: 'user', uuid: 'user', message: { content: '服务已重启，从中断处继续。' } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'private' }] } },
    ];
    const lines = records.map((e, i) => JSON.stringify({ ...e, uuid: e.uuid ?? `n${i}`,
      parentUuid: i ? records[i - 1]?.uuid ?? `n${i - 1}` : null }));
    const reply = (replyTo: string) => scanDetail(lines, { fullReply: true, replyTo, continuations: ['r'] }).lastReplyFull;
    expect(reply('a')).toBe('after');
    expect(reply('missing')).toBeNull();
    expect(reply('s')).toBeNull();
  });

  it.each(['连续', '普通消息', '重启', '启动失败', '未落盘', '缺正文', '未匹配'])('%s 按消息回传正文', async mode => {
    const h = makeHarness();
    try {
      const lines: string[] = [];
      let parentUuid: string | null = null;
      const push = (uuid: string, type: string, text: string) => {
        lines.push(JSON.stringify({ uuid, parentUuid, type, message: { content: [{ type: 'text', text }] } }));
        parentUuid = uuid;
      };
      h.detailFn.mockImplementation(async (_, __, opts?: { replyTo?: string; full?: boolean }) => {
        await new Promise(r => setTimeout(r, 5));
        return scanDetail(lines, { fullReply: true, replyTo: opts?.replyTo });
      });
      for (const id of ['a', 'b']) {
        const state = mode === '重启' ? 'running' : 'queued';
        h.db.insertTask({ task_id: id, role: 'in', peer: 'win-a', session_id: 'sid', origin: JSON.stringify(origin), state, created_at: 1, updated_at: 1 });
        h.db.upsertTurn({ task_id: id, turn: 1, msg_id: id, state, updated_at: 1 });
      }
      const end = (msgId: string, ok = true, text?: string) => h.fakeMgr.emit('sid', { kind: 'end', msgId, info: { ok, text, interrupted: false, compactedInTurn: false, compactRequestedInTurn: false } });
      push('a', 'user', 'A'); if (mode !== '缺正文') push('r1', 'assistant', 'first');
      if (mode === '启动失败') {
        end('private', false, 'private'); await h.executor.drain();
        expect(h.db.getTurn('a', 1)?.state).toBe('queued');
        end('b', false);
      } else if (mode !== '重启') {
        h.fakeMgr.emit('sid', { kind: 'start', msgId: 'a' });
        if (mode === '未匹配') end('unknown', true, 'private');
        else end('a', true, mode === '未落盘' ? '完整正文' : undefined);
      }
      push('b', 'user', 'B'); push('r2', 'assistant', 'second');
      if (mode === '连续') { h.fakeMgr.emit('sid', { kind: 'start', msgId: 'b' }); end('b'); }
      if (mode === '重启') {
        h.fakeMgr.activeSessions.add('sid');
        end('unknown'); await h.executor.drain();
        expect(h.db.getTurn('a', 1)?.state).toBe('running');
        h.fakeMgr.activeSessions.delete('sid');
        await h.executor.scanOnStartup();
      }
      push('private', 'user', 'user'); push('p', 'assistant', 'private');
      await h.executor.drain();
      await waitUntil(() => h.sentToA.filter(m => m.type === 'task.result').length === (['连续', '重启'].includes(mode) ? 2 : 1));
      const result = (id: string) => h.sentToA.find(m => m.type === 'task.result' && m.taskId === id)!.payload;
      if (mode === '缺正文') expect(result('a')).toMatchObject({ status: 'error', text: '未获取到回复' });
      else if (mode !== '启动失败') expect(result('a').text).toBe(mode === '未落盘' ? '完整正文' : 'first');
      if (['连续', '重启', '启动失败'].includes(mode)) expect(result('b').text).toBe('second');
    } finally { h.executor.stop(); h.mailbox.stop(); h.db.close(); }
  });

  function pair() {
    const h = makeHarness({ detailBySession: { sid: null } });
    const store = new Store(':memory:');
    const box = new SessionMailbox({ store, startClosed: true, delivery: {
      prepare: async () => ({ status: 'ready', reservation: { kind: 'prompt' } }), deliver: async () => ({ status: 'confirmed' }),
    } });
    h.executor.attachReceipts(box);
    const sid = 'sid';
    store.save({ sessionId: sid, cwd: '/dir', account: { machine: 'local', type: 'claude', accountId: 'a' }, model: 'sonnet', kind: 'chat', createdAt: 1, lastActiveAt: 1, revision: 1 });
    for (const id of ['a', 'b']) {
      h.db.insertTask({ task_id: id, role: 'in', peer: 'win-a', session_id: sid, origin: JSON.stringify(origin), state: 'running', created_at: 1, updated_at: 1 });
      h.db.upsertTurn({ task_id: id, turn: 1, msg_id: id, state: 'running', updated_at: 1 });
    }
    const runner = { alive: true, status: 'running', turnId: 'b', interrupt: vi.fn() };
    vi.spyOn(store, 'turnInput').mockImplementation((_, id) => [{ id, text: id }]);
    const manager = Object.assign(Object.create(Manager.prototype), { runners: new Map([[sid, runner]]), dual: { opened: { store }, local: { mailbox: box } } });
    h.fakeMgr.manager.cancelPeerTurn = Manager.prototype['stopDelivery'].bind(manager);
    const reserve = () => {
      const item = { messageId: 'a', source: 'peer' as const, content: [], at: 1, mode: 'queue' as const };
      store.enqueue(sid, item);
      const claim = store.receipts.reserve(sid, 'attempt', [item], 'prompt', { binding: JSON.stringify([JSON.stringify(['local', 'claude', 'a']), '/dir']) });
      if (!claim) throw new Error('预留失败');
      return claim;
    };
    const emit = (ev: PeerTurnEvent) => h.fakeMgr.emit(sid, ev);
    const close = () => { h.executor.stop(); h.mailbox.stop(); h.db.close(); box.dispose(); store.close(); };
    return { h, sid, runner, emit, reserve, close, box, store };
  }

  it('固定种子交错 320 组：续接、换号、撤回、迟到结束和忙闲', async () => {
    let seed = 0x18ab05;
    const pick = (n: number) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n;
    for (let i = 0; i < 320; i++) {
      const { h, sid, runner, emit, reserve, close, box } = pair();
      try {
        const sent = vi.spyOn(h.mailbox, 'enqueue');
        const choice = (['confirm', 'discard', 'resend', 'none'] as const)[pick(4)]!;
        const cancel = pick(3) === 0, error = pick(3) === 0, early = pick(3) === 0;
        const delayed = pick(3), continuation = pick(3) > 0;
        const ordinary = () => {
          emit({ kind: 'start', msgId: 'user' });
          emit({ kind: 'event', event: { type: 'result', is_error: true, result: 'private', usage: { input_tokens: 999 } } });
          emit({ kind: 'end', msgId: 'user' });
        };
        h.fakeMgr.activeSessions.add(sid);
        if (choice !== 'none') reserve();
        await h.executor.scanOnStartup();
        if (early) ordinary();
        runner.turnId = continuation ? 'r2' : 'b';
        vi.spyOn(box, 'continuations').mockImplementation((_, id) => continuation && id === 'b' ? ['r1', 'r2'] : []);
        emit({ kind: 'start', msgId: runner.turnId });
        const usage = { input_tokens: i + 1, output_tokens: 45 };
        emit({ kind: 'event', event: { type: 'result', usage, is_error: error, result: 'B-error' } });
        const finish = () => emit({ kind: 'end', msgId: runner.turnId, info: { ok: !error, text: error ? '' : 'B', interrupted: false, compactedInTurn: false, compactRequestedInTurn: false } });
        h.detailFn.mockImplementation(async (_, __, opts) => {
          for (let n = 0; n < delayed; n++) await Promise.resolve();
          return { lastReplyFull: (opts as { replyTo: string }).replyTo === 'a' ? 'A' : null } as never;
        });
        if (early) finish();
        if (cancel) await send(h, { type: 'task.cancel', taskId: 'a', turn: 1 });
        if (choice !== 'none') expect(await box.resolve(sid, 'a', choice)).toEqual({ ok: true });
        if (!early) finish();
        if (choice === 'resend') {
          const msgId = h.db.getTurn('a', 1)!.msg_id!;
          emit({ kind: 'start', msgId }); emit({ kind: 'end', msgId: 'a' });
          emit({ kind: 'end', msgId, info: { ok: true, text: 'new', interrupted: false, compactedInTurn: false, compactRequestedInTurn: false } });
        }
        if (!early) ordinary();
        if (pick(3)) await h.executor.drain();
        h.fakeMgr.activeSessions.delete(sid); emit({ kind: 'activity' }); await h.executor.drain();
        const results = sent.mock.calls.filter(c => c[1] === 'task.result');
        expect(results, `case ${i}`).toHaveLength(2);
        const a = results.find(c => c[2] === 'a')![4], b = results.find(c => c[2] === 'b')![4];
        const cancelled = choice === 'discard' || cancel && choice !== 'resend';
        expect(a).toMatchObject({ status: cancelled ? 'cancelled' : 'done', text: choice === 'discard' ? '' : choice === 'resend' ? 'new' : 'A' });
        expect(a).not.toHaveProperty('usage');
        expect(b).toMatchObject({ status: error ? 'error' : 'done', text: error ? 'B-error' : 'B', usage });
        expect(runner.interrupt).not.toHaveBeenCalled();
        expect(h.db.listTurnsByRoleAndStates('in', ['running', 'queued'])).toEqual([]);
        for (const key of ['trackers', 'ending', 'endChains', 'cancelRequested', 'waitingIdle'] as const) expect(h.executor[key].size).toBe(0);
        sent.mockRestore();
      } finally { close(); }
    }
  }, 120000);

  for (const outcome of ['interrupted', 'error', 'ok'] as const) {
    it.each(['reserved', 'confirm', 'discard'] as const)(`真实历史续接尾号 ${outcome} / %s`, async action => {
      const { h, sid, box, store, close } = pair();
      const dir = fs.mkdtempSync(path.join(process.env.COSYEE_HOME!, 'cosyee-r18h-history-'));
      const file = path.join(dir, 'sid.jsonl');
      const sessions = new Transcripts(null, { titleFile: path.join(dir, 'titles.db') });
      try {
        sessions.locate = async () => ({ dir, file });
        fs.writeFileSync(file, '{"uuid":"a","type":"user","message":{"content":"task"}}\n{"uuid":"f","parentUuid":"a","type":"assistant","message":{"content":[{"type":"text","text":"partial"}]}}\n');
        h.detailFn.mockImplementation(sessions.detail.bind(sessions));
        const item = { messageId: 'a', mode: 'queue' as const, source: 'peer' as const, content: [], at: 1 };
        store.enqueue(sid, item);
        const claim = store.receipts.reserve(sid, 'ta', [item], 'prompt');
        if (!claim) throw new Error('原轮预留失败');
        store.receipts.confirm(claim, id => store.acknowledge(sid, id));
        const turn = { turnId: 'ta', messageIds: ['a'], startedAt: 1, startedBy: 'message' as const };
        store.start(sid, turn);
        store.user(store.get(sid)!, turn.turnId, item, 'start');
        store.end(sid, turn, { outcome, text: 'partial' }, 2, true);
        expect(box.committedTurn(sid, 'a')?.outcome).toBe(outcome);
        expect(store.receipts.reserve(sid, 'tr', [{ ...item, source: 'system', messageId: 'r' }], 'prompt',
          { origin: { kind: 'interrupted', turnId: 'ta' } })).toBeTruthy();
        if (action !== 'reserved') expect(await box.resolve(sid, 'r', action)).toEqual({ ok: true });
        await h.executor.scanOnStartup();
        if (action === 'reserved') {
          expect(h.db.getTurn('a', 1)?.state).toBe('running');
          expect(await box.resolve(sid, 'r', 'discard')).toEqual({ ok: true });
          await h.executor.drain();
        }
        await waitUntil(() => h.sentToA.some(m => m.taskId === 'a'));
        const status = outcome === 'interrupted' ? 'cancelled' : outcome === 'error' || action === 'confirm' ? 'error' : 'done';
        expect(h.sentToA.filter(m => m.taskId === 'a')).toMatchObject([{ payload: { status, text: 'partial' } }]);
      } finally { sessions.titles.close(); close(); }
    });
  }

  function online() {
    const p = pair();
    const { h, sid, store, emit } = p;
    h.db.updateTurnState('b', 1, 'done', 1);
    h.fakeMgr.activeSessions.add(sid);
    const usage = { input_tokens: 120, output_tokens: 45 };
    const start = (msgId: string) => {
      p.runner.turnId = msgId;
      emit({ kind: 'start', msgId });
      emit({ kind: 'event', event: { type: 'result', usage } });
    };
    const end = (msgId: string | undefined, text: string, interrupted = false) => emit({ kind: 'end', msgId,
      info: { ok: !interrupted, text, interrupted, compactedInTurn: false, compactRequestedInTurn: false } });
    const idle = async () => { p.runner.status = 'idle'; h.fakeMgr.activeSessions.delete(sid); emit({ kind: 'activity' }); await h.executor.drain(); };
    const reserveSegment = (id: string) => {
      const item = { messageId: id, mode: 'queue' as const, source: id === 'a' ? 'peer' as const : 'system' as const, content: [], at: 1 };
      const turn = { turnId: 't' + id, messageIds: [id], startedAt: 1, startedBy: 'message' as const };
      if (id === 'a') store.enqueue(sid, item);
      const claim = store.receipts.reserve(sid, turn.turnId, [item], 'prompt', id === 'a' ? {} : { origin: { kind: 'interrupted', turnId: 'ta' } });
      if (!claim) throw new Error('预留失败');
      return () => {
        expect(store.receipts.confirm(claim, key => store.acknowledge(sid, key))).toBeTruthy();
        store.start(sid, turn);
        store.user(store.get(sid)!, turn.turnId, item, 'start');
        return (text: string, outcome: 'ok' | 'interrupted' = 'ok') => store.end(sid, turn, { outcome, text }, 2, id === 'a');
      };
    };
    const sent = vi.spyOn(h.mailbox, 'enqueue');
    const results = () => sent.mock.calls.filter(c => c[1] === 'task.result').map(c => c[4]);
    const cancel = () => send(h, { type: 'task.cancel', taskId: 'a', turn: 1 });
    return { ...p, usage, start, end, idle, reserveSegment, results, cancel };
  }

  it.each(['确认正文', '确认空', '放弃正文', '放弃空'])('在线未决尾号：%s', async mode => {
    const { h, sid, runner, box, start, end, idle, usage, cancel, results, reserveSegment, close } = online();
    try {
      const commit = reserveSegment('a')();
      start('a'); commit('A', 'interrupted');
      const confirm = reserveSegment('r');
      runner.turnId = '';
      if (mode.startsWith('确认')) await cancel();
      end('a', mode.endsWith('空') ? '' : 'A', true);
      await h.executor.drain();
      expect(results()).toEqual([]);
      expect(h.executor['trackers'].get(sid)?.resultUsage).toEqual(usage);
      if (mode.startsWith('确认')) {
        const finish = confirm();
        start('r'); await h.executor.drain();
        expect(runner.interrupt).toHaveBeenCalledOnce();
        finish('R'); end('r', 'R');
      } else {
        h.fakeMgr.activeSessions.delete(sid);
        expect(await box.resolve(sid, 'r', 'discard')).toEqual({ ok: true });
      }
      await h.executor.drain(); await idle();
      expect(results()).toMatchObject([{ status: 'cancelled', text: mode.startsWith('确认') ? 'R' : 'A', usage }]);
    } finally { close(); }
  });

  it.each(['正文', '空', '无编号', '已匹配', '缺结束', '未提交', '尾号正文'])('在线确认尾号：%s', async mode => {
    const { h, sid, start, end, idle, usage, results, reserveSegment, close } = online();
    try {
      if (mode !== '缺结束') await h.executor.scanOnStartup();
      reserveSegment('a')()('A');
      const finish = reserveSegment('r')();
      const matched = mode === '已匹配' || mode === '缺结束';
      if (matched) start('r');
      end(mode === '无编号' ? undefined : mode === '尾号正文' ? 'r' : 'a', mode === '空' ? '' : 'A');
      await h.executor.drain();
      expect(results()).toEqual([]);
      if (mode === '未提交') {
        await idle();
        expect(results()).toMatchObject([{ status: 'error', text: 'A' }]);
        return;
      }
      if (!matched) start('r');
      finish('R');
      if (mode !== '缺结束') end('r', 'R');
      await h.executor.drain(); await idle();
      expect(results()).toMatchObject([{ status: 'done', text: 'R', usage }]);
      expect(h.executor['trackers'].has(sid)).toBe(false);
    } finally { close(); }
  });

  it.each(['开轮', '中断', '保留', '未决', '迟到', '重复结束'])('在线空闲兜底：%s', async mode => {
    const { h, sid, runner, start, end, idle, cancel, results, reserveSegment, usage, close } = online();
    try {
      let commit = reserveSegment('a')();
      const cancelling = mode === '中断' || mode === '保留';
      if (cancelling) {
        runner.turnId = 'a';
        if (mode === '保留') h.fakeMgr.manager.cancelPeerTurn = vi.fn().mockResolvedValueOnce('reserved').mockResolvedValue('noop');
        await cancel();
      } else if (mode === '迟到' || mode === '未决') {
        commit('A');
        const confirm = reserveSegment('r');
        end(mode === '迟到' ? 'a' : undefined, 'A');
        await h.executor.drain();
        expect(results()).toEqual([]);
        expect(h.executor['waitingIdle'].has(sid)).toBe(true);
        confirm()('R');
      } else {
        start('a');
        if (mode === '重复结束') {
          commit('A'); commit = reserveSegment('r')(); start('r');
          end('r', 'A'); end('r', 'A');
          expect(h.executor['waitingIdle'].has(sid)).toBe(true);
          await h.executor.drain();
          expect(results()).toEqual([]);
        }
      }
      expect(h.executor['waitingIdle'].has(sid)).toBe(true);
      const continued = mode === '迟到' || mode === '未决';
      if (!continued) commit('A');
      await idle();
      expect(results()).toMatchObject([{ status: cancelling ? 'cancelled' : 'done', text: continued ? 'R' : 'A',
        ...(!continued && !cancelling && { usage }) }]);
      expect(h.executor['waitingIdle'].size).toBe(0);
      const queries = vi.spyOn(h.db, 'listTurnsByRoleAndStates');
      for (let i = 0; i < 10000; i++) h.fakeMgr.emit(sid, { kind: 'activity' });
      await h.executor.drain();
      expect(queries).not.toHaveBeenCalled();
    } finally { close(); }
  });

  it.each(['重复中断', '原轮正文', '尾号正文', '读取期间续接'])('空闲提交边界：%s', async mode => {
    const { h, sid, start, end, emit, cancel, reserveSegment, results, usage, close } = online();
    try {
      const commit = reserveSegment('a')();
      if (mode === '重复中断') {
        start('a'); await cancel(); commit('A', 'interrupted');
        h.fakeMgr.activeSessions.delete(sid); emit({ kind: 'activity' });
      } else if (mode === '读取期间续接') {
        h.fakeMgr.activeSessions.delete(sid);
        h.detailFn.mockImplementationOnce(async () => {
          reserveSegment('r');
          return { lastReplyFull: 'A' } as never;
        });
        await h.executor.scanOnStartup();
        expect(results()).toEqual([]);
        expect(h.executor['waitingIdle'].has(sid)).toBe(true);
        return;
      } else if (mode === '原轮正文') {
        start('a'); end('a', 'A');
      } else {
        commit('旧'); reserveSegment('r')(); start('r');
        h.fakeMgr.activeSessions.delete(sid); end('r', 'A');
      }
      await h.executor.drain();
      expect(results()).toMatchObject([{ status: mode === '重复中断' ? 'cancelled' : 'done', text: 'A', usage }]);
    } finally { close(); }
  });

  const sqliteFailure = () => Object.assign(new Error('数据库暂不可用'), { code: 'ERR_SQLITE_ERROR' });

  it.each(['写入', '查询', '结束读取', '空闲读取'])('收尾故障只等外部通知：%s', async mode => {
    const { h, sid, start, end, idle, cancel, reserveSegment, results, usage, close } = online();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const commit = reserveSegment('a')();
      start('a'); await cancel(); commit('A');
      const fail = () => { throw sqliteFailure(); };
      if (mode === '查询') vi.spyOn(h.db, 'listTurnsByRoleAndStates').mockImplementationOnce(fail);
      else if (mode === '写入') vi.spyOn(h.db, 'updateTaskState').mockImplementationOnce(fail);
      else vi.spyOn(h.db, 'getTurnForFinish').mockImplementationOnce(fail);
      if (mode === '查询' || mode === '空闲读取') await idle();
      else end('a', 'A');
      await h.executor.drain();
      expect(h.executor['endChains'].size).toBe(0);
      expect(h.db.getTurn('a', 1)?.state).toBe('running');
      expect(h.executor['cancelRequested'].size).toBe(1);
      expect(h.executor['trackers'].get(sid)?.resultUsage).toEqual(usage);
      expect(h.executor['waitingIdle'].has(sid)).toBe(true);
      expect(warn).toHaveBeenCalledOnce();
      await idle();
      expect(results().at(-1)).toMatchObject({ status: 'cancelled', text: 'A', usage });
      expect(h.db.getTurn('a', 1)?.state).toBe('cancelled');
      expect(h.executor['cancelRequested'].size).toBe(0);
      expect(h.executor['trackers'].size).toBe(0);
      expect(h.executor['waitingIdle'].size).toBe(0);
    } finally { warn.mockRestore(); close(); }
  });

  it('单行撤回数据库异常不阻断同批，匹配开轮重试仍告警', async () => {
    const { h, sid, emit, close } = pair();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      h.fakeMgr.manager.cancelPeerTurn = vi.fn().mockResolvedValueOnce('reserved').mockRejectedValue(sqliteFailure());
      await send(h, { type: 'task.cancel', taskId: 'a', turn: 1 });
      emit({ kind: 'activity' }); await h.executor.drain();
      expect(h.db.getTurn('b', 1)?.state).toBe('error');
      expect(h.db.getTurn('a', 1)?.state).toBe('running');
      expect(warn).toHaveBeenCalledOnce();
      expect(h.executor['waitingIdle'].has(sid)).toBe(true);
      emit({ kind: 'start', msgId: 'a' }); await h.executor.drain();
      expect(warn).toHaveBeenCalledTimes(2);
      expect(h.fakeMgr.manager.cancelPeerTurn).toHaveBeenCalledTimes(3);
    } finally { warn.mockRestore(); close(); }
  });

  it.each(['来源', '会话', '对端', '编号', '终态'])('撤回无效来源后重核%s', async change => {
    const { h, close } = pair();
    try {
      h.db.updateTaskOrigin('a', '{}', 2);
      h.db.updateTurnState('a', 1, 'queued', 2);
      h.fakeMgr.manager.cancelPeerTurn = async () => {
        if (change === '来源') h.db.updateTaskOrigin('a', JSON.stringify(origin), 3);
        if (change === '会话') h.db.updateTaskSession('a', 'other', 3);
        if (change === '对端') h.db['db'].prepare('UPDATE collab_task SET peer = ? WHERE task_id = ?').run('other', 'a');
        if (change === '编号') h.db.upsertTurn({ task_id: 'a', turn: 1, msg_id: 'new', state: 'queued', updated_at: 3 });
        if (change === '终态') h.db.updateTurnState('a', 1, 'done', 3);
        return 'idle';
      };
      await h.executor.rejectInvalidSources();
      expect(h.db.getTurn('a', 1)?.state).toBe(change === '终态' ? 'done' : 'queued');
      expect(h.db.getTask('a')?.state).toBe('running');
    } finally { close(); }
  });

  it('停机窗口只拦推断补发，精确结束仍保留内存取消请求和用量', async () => {
    const { h, sid, emit, close } = pair();
    try {
      const usage = { input_tokens: 120, output_tokens: 45 };
      emit({ kind: 'start', msgId: 'a' });
      emit({ kind: 'event', event: { type: 'result', usage } });
      h.detailFn.mockImplementationOnce(async () => {
        Object.assign(h.fakeMgr.manager, { peerStopping: true });
        return { lastReplyFull: 'old' } as never;
      });
      await send(h, { type: 'task.cancel', taskId: 'a', turn: 1 });
      expect(h.db.getTurn('a', 1)?.state).toBe('running');
      emit({ kind: 'end', msgId: 'a', info: { ok: true, text: 'A', interrupted: false, compactedInTurn: false, compactRequestedInTurn: false } });
      await h.executor.drain();
      await waitUntil(() => h.sentToA.some(m => m.taskId === 'a'));
      expect(h.sentToA.find(m => m.taskId === 'a')?.payload).toMatchObject({ status: 'cancelled', text: 'A', usage });
      expect(h.db.getTurn('b', 1)?.state).toBe('running');
      Object.assign(h.fakeMgr.manager, { peerStopping: false });
      await h.executor.scanOnStartup();
      expect(h.db.getTurn('b', 1)?.state).toBe('error');
    } finally { close(); }
  });

  it.each(['来源', '会话', '编号', '终态'])('补发写库前重核%s', async change => {
    const { h, sid, close } = pair();
    try {
      h.detailFn.mockImplementationOnce(async () => {
        if (change === '来源') h.db.updateTaskOrigin('a', '{}', 2);
        if (change === '会话') h.db.updateTaskSession('a', 'other', 2);
        if (change === '编号') h.db.updateTurnState('a', 1, 'running', 2, { msgId: 'new' });
        if (change === '终态') h.db.updateTurnState('a', 1, 'error', 2);
        return { lastReplyFull: 'old' } as never;
      });
      await h.executor['resumeIdle'](sid);
      expect(h.db.getTurn('a', 1)?.state).toBe(change === '终态' ? 'error' : 'running');
      await waitUntil(() => h.sentToA.some(m => m.taskId === 'b'));
      expect(h.sentToA.some(m => m.taskId === 'a')).toBe(false);
    } finally { close(); }
  });

  it.each(['启动', '空闲'])('补发不重复查轮和目录：%s', async mode => {
    const { h, sid, box, close } = pair();
    try {
      const chains = vi.spyOn(box, 'continuations');
      const task = vi.spyOn(h.db, 'getTask');
      const turn = vi.spyOn(h.db, 'getTurnForFinish');
      const separate = vi.spyOn(h.db, 'getTurn');
      if (mode === '启动') await h.executor.scanOnStartup();
      else await h.executor['resumeIdle'](sid);
      expect(h.detailFn).toHaveBeenCalledTimes(2);
      expect(task).not.toHaveBeenCalled();
      expect(turn).toHaveBeenCalledTimes(2);
      expect(chains).toHaveBeenCalledTimes(2);
      expect(separate).not.toHaveBeenCalled();
    } finally { close(); }
  });

  it.each(['读取中', '刚返回', '无结束'])('取消补发保留正文和用量：%s', async when => {
    const { h, emit, close } = pair();
    try {
      const usage = { input_tokens: 120, output_tokens: 45 };
      emit({ kind: 'start', msgId: 'a' });
      emit({ kind: 'event', event: { type: 'result', usage } });
      const finish = () => emit({ kind: 'end', msgId: 'a', info: { ok: true, text: 'A', interrupted: false, compactedInTurn: false, compactRequestedInTurn: false } });
      h.detailFn.mockImplementationOnce(async () => {
        if (when === '读取中') finish();
        if (when === '刚返回') queueMicrotask(() => queueMicrotask(finish));
        return { lastReplyFull: when === '无结束' ? 'A' : '旧正文' } as never;
      });
      await send(h, { type: 'task.cancel', taskId: 'a', turn: 1 });
      await h.executor.drain();
      await waitUntil(() => h.sentToA.some(m => m.taskId === 'a'));
      expect(h.sentToA.filter(m => m.taskId === 'a')).toMatchObject([{ payload: { status: 'cancelled', text: 'A', usage } }]);
    } finally { close(); }
  });

  it('早段续接迟到结束不能摘走后段用量', async () => {
    const { h, sid, emit, box, close } = pair();
    try {
      vi.spyOn(box, 'continuations').mockImplementation((_, id) => id === 'a' ? ['r1', 'r2'] : []);
      emit({ kind: 'start', msgId: 'r2' });
      emit({ kind: 'event', event: { type: 'result', usage: { input_tokens: 120, output_tokens: 45 } } });
      emit({ kind: 'end', msgId: 'r1' });
      expect(h.executor['trackers'].get(sid)?.matchedStart).toBe('r2');
      emit({ kind: 'end', msgId: 'r2', info: { ok: true, text: 'A', interrupted: false, compactedInTurn: false, compactRequestedInTurn: false } });
      await h.executor.drain();
      await waitUntil(() => h.sentToA.some(m => m.taskId === 'a'));
      expect(h.sentToA.find(m => m.taskId === 'a')?.payload).toMatchObject({ text: 'A', usage: { input_tokens: 120 } });
    } finally { close(); }
  });

  it.each(['读取前', '读取中', '刚返回'])('空闲补发让给精确结束：%s', async when => {
    const { h, emit, close } = pair();
    try {
      const finish = (msgId: string) => emit({ kind: 'end', msgId, info: { ok: true, text: 'native', interrupted: false, compactedInTurn: false, compactRequestedInTurn: false } });
      h.detailFn.mockImplementationOnce(async () => {
        if (when === '读取中') finish('a');
        if (when === '刚返回') queueMicrotask(() => queueMicrotask(() => finish('a')));
        return { lastReplyFull: null } as never;
      });
      finish('b');
      if (when === '读取前') finish('a');
      await h.executor.drain(); await h.executor.drain();
      await waitUntil(() => h.sentToA.filter(m => m.type === 'task.result').length === 2);
      expect(h.sentToA.filter(m => m.taskId === 'a')).toMatchObject([{ payload: { status: 'done', text: 'native' } }]);
    } finally { close(); }
  });

  it.each(['runner', 'checks', 'running', 'pendingResume', 'compact', 'quota'] as const)('最后一项解除后补发一次：%s', async last => {
    const { h, sid, emit, close, runner } = pair();
    try {
      const changed = (id: string) => h.fakeMgr.emit(id, { kind: 'activity' });
      const recovery = new Recovery({ changed } as never, {} as never, {} as never);
      const compression = new CompressionHost(changed);
      const quotaCompacts = new Map();
      const manager = Object.assign(Object.create(Manager.prototype), { runners: new Map([[sid, runner]]), coordinator: { recovery }, compactFlows: compression.active, quotaCompacts });
      h.fakeMgr.manager.isSessionActiveOrPendingResume = Manager.prototype.isSessionActiveOrPendingResume.bind(manager);
      runner.status = last === 'runner' ? 'running' : 'idle';
      if (last === 'quota') quotaCompacts.set(sid, {});
      else if (last === 'compact') compression.apply(sid, { phase: 'compact', startedAt: 1 } as never);
      else if (last !== 'runner') recovery[last].set(sid, {} as never);
      const scan = vi.spyOn(h.db, 'listTurnsByRoleAndStates');
      changed(sid); expect(scan).not.toHaveBeenCalled();
      await h.executor.scanOnStartup();
      emit({ kind: 'end', msgId: 'b' }); await h.executor.drain();
      expect(h.db.getTurn('a', 1)?.state).toBe('running');
      h.detailFn.mockResolvedValueOnce({ lastReplyFull: 'first' } as never);
      if (last === 'runner') { runner.status = 'idle'; changed(sid); }
      else if (last === 'quota') { quotaCompacts.delete(sid); changed(sid); }
      else if (last === 'compact') compression.finish(sid);
      else recovery[last].delete(sid);
      await h.executor.drain();
      expect(h.db.getTurn('a', 1)?.state).toBe('done');
      scan.mockClear(); changed(sid); await h.executor.drain(); expect(scan).not.toHaveBeenCalled();
      await waitUntil(() => h.sentToA.filter(m => m.type === 'task.result').length === 2);
      expect(h.sentToA.filter(m => m.taskId === 'a')).toHaveLength(1);
    } finally { close(); }
  });

  it.each(['confirm', 'discard', 'resend', '开轮', '执行确认'] as const)('未决取消等核销：%s', async mode => {
    const { h, sid, runner, emit, reserve, close, box, store } = pair();
    try {
      const claim = reserve();
      expect(await h.fakeMgr.manager.cancelPeerTurn(sid, 'a')).toBe('reserved');
      await send(h, { type: 'task.cancel', taskId: 'a', turn: 1 });
      expect(h.db.getTurn('a', 1)?.state).toBe('running');
      expect(h.detailFn).not.toHaveBeenCalled();
      const running = mode === '开轮' || mode === '执行确认';
      if (running) { runner.turnId = 'a'; h.fakeMgr.activeSessions.add(sid); }
      if (mode === '开轮') {
        expect(store.receipts.confirm(claim, id => store.acknowledge(sid, id))).toBeTruthy();
        emit({ kind: 'start', msgId: 'a' });
      } else expect(await box.resolve(sid, 'a', mode === '执行确认' ? 'confirm' : mode)).toEqual({ ok: true });
      await h.executor.drain();
      expect(runner.interrupt).toHaveBeenCalledTimes(running ? 1 : 0);
      if (running) { emit({ kind: 'end', msgId: 'a' }); await h.executor.drain(); }
      expect(h.db.getTurn('a', 1)?.state).toBe(mode === 'resend' ? 'queued' : 'cancelled');
      expect(h.executor['cancelRequested'].size).toBe(0);
    } finally { close(); }
  });

  it.each(['空闲', '开轮', '排队'])('撤回抛错保留请求并在%s重试', async mode => {
    const { h, sid, emit, close } = pair();
    try {
      if (mode === '排队') h.db.updateTurnState('a', 1, 'queued', 1);
      const cancel = vi.fn<Manager['stopDelivery']>().mockRejectedValueOnce(new Error('409'))
        .mockResolvedValue(mode === '开轮' ? 'stopped' : mode === '排队' ? 'queued' : 'idle');
      h.fakeMgr.manager.cancelPeerTurn = cancel;
      await send(h, { type: 'task.cancel', taskId: 'a', turn: 1 });
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(h.executor['waitingIdle'].has(sid)).toBe(true);
      emit(mode === '开轮' ? { kind: 'start', msgId: 'a' } : { kind: 'activity' });
      await h.executor.drain();
      expect(cancel).toHaveBeenCalledTimes(2);
      if (mode === '开轮') { emit({ kind: 'end', msgId: 'a' }); await h.executor.drain(); }
      expect(h.db.getTurn('a', 1)?.state).toBe('cancelled');
      expect(h.executor['cancelRequested'].size).toBe(0);
    } finally { close(); }
  });

  it('忙时取消等续接开轮并限定中断回合', async () => {
    const { h, sid, runner, emit, close, box } = pair();
    try {
      h.fakeMgr.activeSessions.add(sid);
      runner.turnId = '';
      await send(h, { type: 'task.cancel', taskId: 'a', turn: 1 });
      expect(h.db.getTurn('a', 1)?.state).toBe('running');
      vi.spyOn(box, 'continuations').mockReturnValue(['r']);
      runner.turnId = 'r';
      emit({ kind: 'start', msgId: 'r' }); await h.executor.drain();
      expect(runner.interrupt.mock.calls[0]?.[1]).toBe('r');
      emit({ kind: 'end', msgId: 'r' }); await h.executor.drain();
      expect(h.db.getTurn('a', 1)?.state).toBe('cancelled');
    } finally { close(); }
  });

  it.each(['核销覆盖', '双运行续接', '等待换轮'])('取消不打断另一轮：%s', async mode => {
    const { h, sid, runner, emit, reserve, close, box } = pair();
    try {
      h.fakeMgr.activeSessions.add(sid);
      if (mode === '双运行续接') {
        vi.spyOn(box, 'continuations').mockImplementation((_, id) => id === 'b' ? ['r'] : []);
        runner.turnId = 'r';
      }
      if (mode === '等待换轮') {
        runner.turnId = 'a';
        const pending = h.fakeMgr.manager.cancelPeerTurn(sid, 'a');
        runner.turnId = 'b';
        expect(await pending).toBe('idle');
      }
      emit({ kind: 'start', msgId: runner.turnId });
      if (mode === '核销覆盖') { reserve(); expect(await box.resolve(sid, 'a', 'confirm')).toEqual({ ok: true }); }
      await send(h, { type: 'task.cancel', taskId: 'a', turn: 1 });
      expect(runner.interrupt).not.toHaveBeenCalled();
      expect(h.executor['trackers'].get(sid)?.target.msg_id).toBe('b');
      emit({ kind: 'event', event: { type: 'result', is_error: true, result: 'b error' } });
      emit({ kind: 'end', msgId: runner.turnId, info: { ok: false, interrupted: false, compactedInTurn: false, compactRequestedInTurn: false } });
      await h.executor.drain();
      expect(h.db.getTurn('a', 1)?.state).toBe('running');
      h.fakeMgr.activeSessions.delete(sid); emit({ kind: 'activity' }); await h.executor.drain();
      expect(h.db.getTurn('a', 1)?.state).toBe('cancelled');
      await waitUntil(() => h.sentToA.some(m => m.taskId === 'b'));
      expect(h.sentToA.find(m => m.taskId === 'b')?.payload.text).toBe('b error');
    } finally { close(); }
  });

  it.each(['error', 'interrupted', 'ok', 'idle-error', 'idle-interrupted'])('多段续接归回原轮：%s', async mode => {
    const h = makeHarness();
    const store = new Store(':memory:');
    const box = new SessionMailbox({ store, startClosed: true, delivery: {
      prepare: async () => ({ status: 'ready', reservation: { kind: 'prompt' } }), deliver: async () => ({ status: 'confirmed' }),
    } });
    try {
      h.executor.attachReceipts(box);
      vi.spyOn(box, 'continuations').mockImplementation((_, id) => id === 'a' ? ['r1', 'r2'] : []);
      const outcome = mode.endsWith('error') ? 'error' : mode.endsWith('interrupted') ? 'interrupted' : 'ok';
      vi.spyOn(store, 'turnOfMessage').mockImplementation((_, id) => id === 'r2' ? { turnId: 'tr2', messageIds: [id], startedAt: 1, startedBy: 'message', endedAt: 2, outcome, text: '部分' } : undefined);
      h.db.insertTask({ task_id: 'a', role: 'in', peer: 'win-a', session_id: 'sid', origin: JSON.stringify(origin), state: 'running', created_at: 1, updated_at: 1 });
      h.db.upsertTurn({ task_id: 'a', turn: 1, msg_id: 'a', state: 'running', updated_at: 1 });
      const usage = { input_tokens: 120, output_tokens: 45 };
      if (mode.startsWith('idle')) await h.executor.scanOnStartup();
      else {
        h.fakeMgr.emit('sid', { kind: 'start', msgId: 'r2' });
        h.fakeMgr.emit('sid', { kind: 'event', event: { type: 'result', usage } });
        h.fakeMgr.emit('sid', { kind: 'end', msgId: 'r2', info: { ok: mode === 'ok', interrupted: mode === 'interrupted', text: '部分', compactedInTurn: false, compactRequestedInTurn: false } });
        await h.executor.drain();
      }
      await waitUntil(() => h.sentToA.some(m => m.type === 'task.result'));
      expect(h.sentToA.find(m => m.type === 'task.result')?.payload).toMatchObject({ text: '部分', status: outcome === 'ok' ? 'done' : outcome === 'error' ? 'error' : 'cancelled', ...(!mode.startsWith('idle') && { usage }) });
    } finally { h.executor.stop(); h.mailbox.stop(); h.db.close(); box.dispose(); store.close(); }
  });

  it('恢复跟踪未收到精确开轮时不采信流式错误，同会话排队消息等空闲才补投', async () => {
    const h = makeHarness({ detailBySession: { sid: null } });
    try {
      h.fakeMgr.activeSessions.add('sid');
      h.db.insertTask({ task_id: 'a', role: 'in', peer: 'win-a', session_id: 'sid', origin: JSON.stringify(origin), state: 'running', created_at: 1, updated_at: 1 });
      h.db.upsertTurn({ task_id: 'a', turn: 1, msg_id: 'a', state: 'running', updated_at: 1 });
      h.db.upsertTurn({ task_id: 'a', turn: 2, msg_id: 'b', state: 'queued', updated_at: 2 });
      await h.executor.scanOnStartup();
      expect(h.fakeMgr.deliverPeerQueue).not.toHaveBeenCalled();
      expect(h.executor['trackers'].get('sid')?.target.msg_id).toBe('a');
      h.fakeMgr.emit('sid', { kind: 'event', event: { type: 'result', is_error: true, result: '未核实的错误' } });
      expect(h.executor['trackers'].get('sid')?.lastErrorText).toBe('');
      h.fakeMgr.emit('sid', { kind: 'end', msgId: 'a', info: { ok: false, interrupted: false, compactedInTurn: false, compactRequestedInTurn: false } });
      await h.executor.drain();
      expect(h.executor['endChains'].size).toBe(0);
      await waitUntil(() => h.sentToA.some(m => m.type === 'task.result'));
      expect(h.sentToA.find(m => m.type === 'task.result')?.payload).toMatchObject({ status: 'error', text: '未获取到回复' });
    } finally { h.executor.stop(); h.mailbox.stop(); h.db.close(); }
  });

  it('只跟踪精确开轮的主线程错误，换轮隔离并释放快照和收尾链', async () => {
    const h = makeHarness({ detailBySession: { sid: null } });
    try {
      const emit = (ev: PeerTurnEvent) => h.fakeMgr.emit('sid', ev);
      h.db.insertTask({ task_id: 'a', role: 'in', peer: 'win-a', session_id: 'sid', origin: JSON.stringify(origin), state: 'running', created_at: 1, updated_at: 1 });
      for (const turn of [1, 2]) h.db.upsertTurn({ task_id: 'a', turn, msg_id: `m${turn}`, state: 'running', updated_at: 1 });
      emit({ kind: 'start', msgId: 'm1' });
      emit({ kind: 'start', msgId: 'm2' });
      emit({ kind: 'event', event: { type: 'result', is_error: true, result: '自己的错误' } });
      emit({ kind: 'event', event: { type: 'result', is_error: true, result: '内部错误', parent_tool_use_id: 'sub' } });
      emit({ kind: 'end', msgId: 'm2', info: { ok: false, interrupted: false, compactedInTurn: false, compactRequestedInTurn: false } });
      expect(h.executor['trackers'].get('sid')?.matchedStart).toBe('m2');
      await h.executor.drain();
      expect(h.executor['trackers'].has('sid')).toBe(false);
      expect(h.executor['endChains'].size).toBe(0);
      await waitUntil(() => h.sentToA.some(m => m.type === 'task.result' && m.turn === 2));
      expect(h.sentToA.find(m => m.type === 'task.result' && m.turn === 2)?.payload).toMatchObject({ status: 'error', text: '自己的错误' });
    } finally { h.executor.stop(); h.mailbox.stop(); h.db.close(); }
  });

  it('连续开轮不覆盖上一任务的收尾和用量，启动失败按编号匹配', async () => {
    const h = makeHarness();
    try {
      for (const id of ['a', 'b', 'c']) {
        h.db.insertTask({ task_id: id, role: 'in', peer: 'win-a', session_id: 'sid', origin: JSON.stringify(origin), state: 'queued', created_at: 1, updated_at: 1 });
        h.db.upsertTurn({ task_id: id, turn: 1, msg_id: id, state: 'queued', updated_at: 1 });
      }
      const end = (ok: boolean, msgId = 'c') => h.fakeMgr.emit('sid', { kind: 'end', msgId, info: { ok, interrupted: false, compactedInTurn: false, compactRequestedInTurn: false } });
      for (const msgId of ['b', 'a']) {
        h.fakeMgr.emit('sid', { kind: 'start', msgId });
        h.fakeMgr.emit('sid', { kind: 'event', event: { type: 'result', usage: { input_tokens: msgId === 'a' ? 1 : 2, output_tokens: 3 } } });
        end(true, msgId);
      }
      await h.executor.drain(); end(false); await h.executor.drain();
      await waitUntil(() => h.sentToA.filter(m => m.type === 'task.result').length === 3);
      expect(h.sentToA.filter(m => m.type === 'task.result')).toMatchObject([
        { taskId: 'b', payload: { usage: { input_tokens: 2 } } }, { taskId: 'a', payload: { usage: { input_tokens: 1 } } }, { taskId: 'c', payload: { status: 'error' } },
      ]);
    } finally { h.executor.stop(); h.mailbox.stop(); h.db.close(); }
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
    h.db.insertTask({ task_id: 't-idle-ok', role: 'in', peer: 'win-a', session_id: 'sess-idle-ok', origin: '{"sessionId":"src"}', state: 'running', created_at: now, updated_at: now });
    h.db.upsertTurn({ task_id: 't-idle-ok', turn: 1, msg_id: 'm-1', state: 'running', updated_at: now });

    // 2. running & idle without reply -> backfill error
    h.db.insertTask({ task_id: 't-idle-err', role: 'in', peer: 'win-a', session_id: 'sess-idle-empty', origin: '{"sessionId":"src"}', state: 'running', created_at: now, updated_at: now });
    h.db.upsertTurn({ task_id: 't-idle-err', turn: 1, msg_id: 'm-2', state: 'running', updated_at: now });

    // 3. running & pending resume -> wait until onPeerTurn(end)
    h.fakeMgr.activeSessions.add('sess-resuming');
    h.db.insertTask({ task_id: 't-resuming', role: 'in', peer: 'win-a', session_id: 'sess-resuming', origin: '{"sessionId":"src"}', state: 'running', created_at: now, updated_at: now });
    h.db.upsertTurn({ task_id: 't-resuming', turn: 1, msg_id: 'm-orig', state: 'running', updated_at: now });

    // 4. queued turn -> trigger deliverPeerQueue
    h.db.insertTask({ task_id: 't-queued', role: 'in', peer: 'win-a', session_id: 'sess-queued', origin: '{"sessionId":"src"}', state: 'queued', created_at: now, updated_at: now });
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
    h.mailbox.enqueue('mac-b', 'task.append', 'dlg_self_1', 2, { text: '继续', origin: { sessionId: 'main-1' } });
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
      payload: { text: '继续', origin: { sessionId: 'sess-a2' } },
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
      payload: { prompt: 'x', origin, cwd: path.join(os.tmpdir(), 'cosyee-no-such-dir-xyz') },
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
