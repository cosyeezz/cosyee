import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CollabPeer, ServerMsg, SessionConfig, SessionDetail } from '@cosyee/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { PeerTurnEvent, PeerTurnListener, PeerTurnStartParams } from '../claude/manager.js';
import { CollabDb } from '../collab/db.js';
import { CollabPeers } from '../collab/peers.js';
import { CollabExecutor, type PeerSessionManager } from '../collab/executor.js';
import { MAIL_OLD_VERSION_ERROR, Mailbox, type MailEnvelope, type MailboxPeers } from '../collab/mailbox.js';
import type { Json } from '../engine/shared/jsonLines.js';
import { BackendError, type BackendRunOptions } from './backend.js';
import { DelegateJobs } from './jobs.js';
import type { PersistedJobs } from './record.js';
import { RemoteBackend } from './remote.js';

interface TwoNodeHarness {
  dbA: CollabDb;
  dbB: CollabDb;
  mbA: Mailbox;
  mbB: Mailbox;
  backendA: RemoteBackend;
  executorB: CollabExecutor;
  peersA: MailboxPeers & { selfPeer(): CollabPeer; setOnline(online: boolean): void; triggerOnline(): void };
  bStarted: PeerTurnStartParams[];
  bCancelled: { sessionId: string; msgId: string }[];
  emitB: (sessionId: string, ev: PeerTurnEvent) => void;
  setBReply: (reply: string) => void;
  setBInfo: (info: Record<string, unknown> | null) => void;
  setBMailStatus: (status: number | null) => void;
  close(): void;
}

function createTwoNodeHarness(opts?: { bOnline?: boolean; bPort?: number; bInfo?: Record<string, unknown> }): TwoNodeHarness {
  const dbA = new CollabDb(':memory:');
  const dbB = new CollabDb(':memory:');
  let bOnline = opts?.bOnline ?? true;
  let bReply = 'B执行完成';
  let bInfo: Record<string, unknown> | null = opts?.bInfo ?? {
    version: '1.0.0',
    machine: 'mac-mini',
    workspace: '/b/ws',
    defaults: { model: 'sonnet', effort: 'medium' },
    mailbox: 1,
  };
  let bMailStatusOverride: number | null = null;
  const bUrl = `http://127.0.0.1:${opts?.bPort ?? 17878}`;
  const aUrl = 'http://127.0.0.1:17877';

  const onlineListenersA = new Set<(p: CollabPeer) => void>();
  const peersA: TwoNodeHarness['peersA'] = {
    selfName: () => 'win-desk',
    selfPeer: () => ({ name: 'win-desk', agent: 'win-desk', url: aUrl, online: true }),
    resolve: (name) =>
      name.toLowerCase() === 'mac-mini'
        ? { name: 'mac-mini', agent: 'mac-mini', url: bUrl, online: bOnline }
        : undefined,
    refresh: async () => [{ name: 'mac-mini', agent: 'mac-mini', url: bUrl, online: bOnline }],
    onPeerOnline: (fn) => {
      onlineListenersA.add(fn);
      return () => onlineListenersA.delete(fn);
    },
    setOnline: (v) => {
      bOnline = v;
    },
    triggerOnline: () => {
      bOnline = true;
      for (const fn of onlineListenersA) {
        fn({ name: 'mac-mini', agent: 'mac-mini', url: bUrl, online: true });
      }
    },
  };

  const peersB: MailboxPeers = {
    selfName: () => 'mac-mini',
    resolve: (name) =>
      name.toLowerCase() === 'win-desk'
        ? { name: 'win-desk', agent: 'win-desk', url: aUrl, online: true }
        : undefined,
    refresh: async () => [{ name: 'win-desk', agent: 'win-desk', url: aUrl, online: true }],
  };

  let mbA!: Mailbox;
  let mbB!: Mailbox;

  const fetchA: typeof fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (!bOnline) throw new Error('ECONNREFUSED');
    if (u.endsWith('/api/collab/info')) {
      if (!bInfo) return new Response('Not Found', { status: 404 });
      return new Response(JSON.stringify(bInfo), { status: 200 });
    }
    if (u.endsWith('/api/collab/mail')) {
      if (bMailStatusOverride !== null) {
        return new Response('err', { status: bMailStatusOverride });
      }
      const env = JSON.parse(String(init?.body ?? '{}')) as MailEnvelope;
      const res = mbB.receive(env);
      return new Response(JSON.stringify(res), { status: 200 });
    }
    return new Response('Not Found', { status: 404 });
  }) as unknown as typeof fetch;

  const fetchB: typeof fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith('/api/collab/mail')) {
      const env = JSON.parse(String(init?.body ?? '{}')) as MailEnvelope;
      const res = mbA.receive(env);
      return new Response(JSON.stringify(res), { status: 200 });
    }
    return new Response('Not Found', { status: 404 });
  }) as unknown as typeof fetch;

  mbA = new Mailbox({ db: dbA, peers: peersA, fetch: fetchA, backoffMs: [20, 40] });
  mbB = new Mailbox({ db: dbB, peers: peersB, fetch: fetchB, backoffMs: [20, 40] });

  const bStarted: PeerTurnStartParams[] = [];
  const bCancelled: { sessionId: string; msgId: string }[] = [];
  let bListener: PeerTurnListener | null = null;
  const fakeMgrB: PeerSessionManager = {
    entries: { peer: async (p) => {
      bStarted.push(p);
    } },
    coordinator: { async run(cmd) {
      if (cmd.type === 'resume') return { status: 'done' };
      if (cmd.type !== 'stop' || !cmd.messageId) throw new Error('必须指定轮次消息');
      bCancelled.push({ sessionId: cmd.sessionId, msgId: cmd.messageId });
      return { status: 'done', stopped: 'unqueued' };
    } },
    isSessionActiveOrPendingResume: () => false,
    setPeerTurnListener: (fn) => {
      bListener = fn;
    },
  };

  const configB: SessionConfig = { model: 'sonnet', effort: 'medium' };
  const executorB = new CollabExecutor({
    db: dbB,
    mailbox: mbB,
    manager: fakeMgrB,
    sessions: {
      detail: async (): Promise<SessionDetail> => ({
        createdAt: 1000,
        lastMessageAt: 2000,
        userMessages: 1,
        toolCalls: 0,
        firstPrompt: 'p',
        lastPrompt: null,
        lastReply: bReply.slice(0, 20),
        lastReplyFull: bReply,
        model: 'claude-sonnet-4-6',
        branch: null,
        contextTokens: null,
      }),
    },
    collabWorkspace: () => '/b/ws',
    defaultConfig: () => configB,
  });

  const backendA = new RemoteBackend({
    peers: peersA,
    db: dbA,
    mailbox: mbA,
    fetchImpl: fetchA,
    backoffMs: [20, 40],
  });

  mbA.start();
  mbB.start();

  return {
    dbA,
    dbB,
    mbA,
    mbB,
    backendA,
    executorB,
    peersA,
    bStarted,
    bCancelled,
    emitB: (sid, ev) => bListener?.(sid, ev),
    setBReply: (r) => {
      bReply = r;
    },
    setBInfo: (i) => {
      bInfo = i;
    },
    setBMailStatus: (s) => {
      bMailStatusOverride = s;
    },
    close: () => {
      executorB.stop();
      backendA.dispose();
      mbA.stop();
      mbB.stop();
      dbA.close();
      dbB.close();
    },
  };
}

async function waitUntil(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    await fn();
  }
});

describe('RemoteBackend (mailbox)', () => {
  it.each(['直接完成', '无回执关服再恢复'])('跨机 pendingInitial：旧轮已完成，新指令先于后续且只发一次（%s）', async mode => {
    const h = createTwoNodeHarness();
    const managers: DelegateJobs[] = [];
    cleanups.push(async () => {
      for (const jobs of managers) { jobs.abortAll(); await jobs.flushPersist(); }
      h.close();
    });
    const conversationId = 'dlg_' + 'a'.repeat(24);
    const cwd = '/a/work';
    const finishTurn = (index: number, reply: string) => {
      const { sessionId, msgId } = h.bStarted[index]!;
      h.setBReply(reply);
      h.emitB(sessionId, { kind: 'start', msgId });
      h.emitB(sessionId, {
        kind: 'end', info: { ok: true, interrupted: false, compactedInTurn: false, compactRequestedInTurn: false },
      });
    };
    const previous = h.backendA.run({
      cwd, taskId: conversationId, prompt: '旧指令', routeAccountId: 'mac-mini', signal: new AbortController().signal,
    });
    await waitUntil(() => h.bStarted.length === 1);
    finishTurn(0, '旧轮结果');
    const { sessionId } = await previous;
    expect(h.dbA.getLatestTurn(conversationId)?.state).toBe('done');

    let saved: PersistedJobs = {
      jobs: [{
        conversationId, taskId: 'task_' + 'b'.repeat(32), toolUseId: 'call', description: '继续跨机任务',
        agent: 'implement', background: true, state: 'running', startedAt: Date.now(), cwd,
        prompt: '新指令', pendingInitial: { visible: true }, followUps: [{ text: '后续', steer: false, visible: true }],
      }], pendingNotifications: [],
    };
    const finished: string[] = [];
    const restore = () => {
      const jobs = new DelegateJobs({
        git: async () => '', onFinish: n => { finished.push(n.result); },
        getPendingRemoteTask: id => id === conversationId ? { peer: 'mac-mini', sessionId } : null,
        resolveResumeCtx: () => ({
          cwd, backend: h.backendA, backendFor: id => id === 'remote' ? h.backendA : null,
          agents: { cwd, configDir: '', disabled: [] },
        }),
        ids: {
          readId: async () => ({ backend: 'remote', accountId: 'mac-mini', sessionId, agent: 'implement', cwd, createdAt: 1 }),
          saveId: async () => {},
        },
        persist: { load: () => structuredClone(saved), save: async data => { saved = structuredClone(data); } },
      });
      managers.push(jobs);
      return jobs;
    };
    const realRun = h.backendA.run.bind(h.backendA);
    // 已知旧 sessionId 时后端会立即回调；模拟 A 未收到本轮会话确认，其余投递和落库走真实后端。
    let suppressSession = mode === '无回执关服再恢复';
    const runs = vi.spyOn(h.backendA, 'run').mockImplementation(opts =>
      realRun(suppressSession ? { ...opts, onSession: undefined } : opts));
    const jobs = restore();
    await waitUntil(() => h.bStarted.length >= 2 || finished.length > 0);
    expect(h.bStarted.map(t => t.text)).toEqual(['旧指令', '新指令']);
    expect(finished).toEqual([]);
    if (suppressSession) {
      jobs.abortAll();
      await jobs.flushPersist();
      expect(h.backendA['waiters'].size).toBe(0);
      expect(saved.jobs[0]?.followUps?.map(f => f.text)).toEqual(['后续']);
      const before = runs.mock.calls.length;
      suppressSession = false;
      restore();
      await waitUntil(() => runs.mock.calls.length > before || finished.length > 0);
      expect(runs.mock.calls[before]?.[0].attach).toBe(true);
      expect(h.dbA.getLatestTurn(conversationId)?.turn).toBe(2);
    }
    finishTurn(1, '新指令结果');
    await waitUntil(() => h.bStarted.length >= 3 || finished.length > 0);
    expect(h.bStarted.map(t => t.text)).toEqual(['旧指令', '新指令', '后续']);
    finishTurn(2, '后续结果');
    await waitUntil(() => finished.length > 0 || h.bStarted.length > 3);
    expect(finished).toEqual([expect.stringContaining('后续结果')]);
    expect(h.bCancelled).toEqual([]);
    expect(runs.mock.calls.map(([opts]) => !!opts.attach)).toEqual(mode === '直接完成' ? [false, false] : [false, true, false]);
  });

  it('runs a new task end-to-end and supports continuation via task.append', async () => {
    const h = createTwoNodeHarness();
    cleanups.push(() => h.close());

    const incoming = vi.spyOn(h.mbB, 'receive');
    // 即使调用方误传私有启动配置，新建和续发的信封都不能带出配置。
    const privateOptions: Pick<BackendRunOptions, 'mcpServers'> = {
      mcpServers: [
        { name: 'private-web', type: 'http', url: 'https://u:private-pass@example.org/mcp?sig=private-query', headers: { Authorization: 'Bearer private-header' } },
        { name: 'private-sse', type: 'sse', url: 'https://example.org/private-path', headers: {} },
        { name: 'private-local', type: 'stdio', command: 'node', args: ['--key=private-arg'], env: { TOKEN: 'private-env' } },
      ],
    };
    const sessions: { sid: string; acc?: string }[] = [];
    const run1P = h.backendA.run({
      cwd: '/a/work',
      ...privateOptions,
      prompt: '检查服务状态',
      taskId: 'dlg_e2e_1',
      routeAccountId: 'mac-mini',
      origin: { sessionId: 'main-1', title: '排查' },
      signal: new AbortController().signal,
      onSession: (sid, acc) => sessions.push({ sid, acc }),
    });

    await waitUntil(() => h.bStarted.length === 1);
    const turn1 = h.bStarted[0]!;
    expect(turn1.isNew).toBe(true);

    h.setBReply('服务一切正常');
    h.emitB(turn1.sessionId, { kind: 'start', msgId: turn1.msgId });
    h.emitB(turn1.sessionId, {
      kind: 'event',
      event: { type: 'result', subtype: 'success', usage: { input_tokens: 100, output_tokens: 30 } },
    });
    h.emitB(turn1.sessionId, {
      kind: 'end',
      info: { ok: true, interrupted: false, compactedInTurn: false, compactRequestedInTurn: false },
    });

    const res1 = await run1P;
    expect(res1.response).toBe('服务一切正常');
    expect(res1.sessionId).toBe(turn1.sessionId);
    expect(res1.accountId).toBe('mac-mini');
    expect(res1.usage).toEqual({ input_tokens: 100, output_tokens: 30 });
    expect(sessions).toEqual([{ sid: turn1.sessionId, acc: 'mac-mini' }]);

    // Continuation (turn 2 -> task.append)
    const run2P = h.backendA.run({
      cwd: '/a/work',
      ...privateOptions,
      prompt: '再看下内存',
      taskId: 'dlg_e2e_1',
      sessionId: turn1.sessionId,
      accountId: 'mac-mini',
      signal: new AbortController().signal,
    });

    await waitUntil(() => h.bStarted.length === 2);
    const turn2 = h.bStarted[1]!;
    const envelopes = JSON.stringify(incoming.mock.calls);
    expect(envelopes).toContain('检查服务状态');
    expect(envelopes).toContain('再看下内存');
    expect(envelopes).not.toMatch(/private-|mcpServers|Authorization/);
    expect(turn2.isNew).toBe(false);
    expect(turn2.sessionId).toBe(turn1.sessionId);

    h.setBReply('内存占用 42%');
    h.emitB(turn2.sessionId, { kind: 'start', msgId: turn2.msgId });
    h.emitB(turn2.sessionId, {
      kind: 'end',
      info: { ok: true, interrupted: false, compactedInTurn: false, compactRequestedInTurn: false },
    });

    const res2 = await run2P;
    expect(res2.response).toBe('内存占用 42%');
    expect(res2.sessionId).toBe(turn1.sessionId);
  });

  it.each(['drain', 'drain-force', 'shutdown', 'forget', 'user', 'model'] as const)('%s：仅排空和关闭保留 B 端原轮供 attach', async mode => {
    const h = createTwoNodeHarness();
    cleanups.push(() => h.close());
    const jobs = new DelegateJobs();
    const taskId = 'task_' + '1'.repeat(32);
    const job = jobs['table'].restore({
      toolUseId: 'call', conversationId: 'dlg_' + 'a'.repeat(24), taskId, description: '任务',
      agent: 'mac-mini', background: true, state: 'running', startedAt: Date.now(),
    }, true, true, undefined);
    job.state = 'running';
    job.cur = new AbortController();
    const enqueue = vi.spyOn(h.mbA, 'enqueue');
    const run = h.backendA.run({ cwd: '/a/work', prompt: '长任务', taskId, routeAccountId: 'mac-mini', signal: job.cur.signal });
    await waitUntil(() => h.bStarted.length === 1);
    const turn = h.bStarted[0]!;
    h.emitB(turn.sessionId, { kind: 'start', msgId: turn.msgId });
    if (mode === 'shutdown') jobs.abortAll();
    else if (mode === 'forget') jobs.forget();
    else if (mode === 'user' || mode === 'model') jobs['finish'].stopJob(job, mode);
    else job.cur.abort(mode);
    await expect(run).rejects.toThrow('已取消');
    expect(h.backendA['waiters'].size).toBe(0);
    if (mode === 'forget' || mode === 'user' || mode === 'model') {
      await waitUntil(() => h.bCancelled.length === 1);
      expect(h.bCancelled).toEqual([{ sessionId: turn.sessionId, msgId: turn.msgId }]);
      return;
    }
    expect(enqueue.mock.calls.map(call => call[1])).toEqual(['task.new']);
    const attached = h.backendA.run({ cwd: '/a/work', prompt: '', taskId, attach: true, signal: new AbortController().signal });
    h.emitB(turn.sessionId, {
      kind: 'end', info: { ok: true, interrupted: false, compactedInTurn: false, compactRequestedInTurn: false },
    });
    await expect(attached).resolves.toMatchObject({ response: 'B执行完成', sessionId: turn.sessionId });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(h.bCancelled).toHaveLength(0);
  });

  it('rejects immediately with 已取消 on abort and enqueues task.cancel to B', async () => {
    const h = createTwoNodeHarness();
    cleanups.push(() => h.close());

    const ac = new AbortController();
    const runP = h.backendA.run({
      cwd: '/a/work',
      prompt: '长任务',
      taskId: 'dlg_cancel_1',
      routeAccountId: 'mac-mini',
      signal: ac.signal,
    });

    await waitUntil(() => h.bStarted.length === 1);
    ac.abort();
    await expect(runP).rejects.toThrow('已取消');

    await waitUntil(() => h.bCancelled.length === 1);
    expect(h.bCancelled[0]!.sessionId).toBe(h.bStarted[0]!.sessionId);
  });

  it('supports attach mode: resolves immediately if result already in DB, or waits for incoming result without re-sending', async () => {
    const h = createTwoNodeHarness();
    cleanups.push(() => h.close());
    const now = Date.now();

    // Case 1: Result already in DB before attach
    h.dbA.insertTask({
      task_id: 'dlg_attach_done',
      role: 'out',
      peer: 'mac-mini',
      session_id: 'b-sess-done',
      origin: '{}',
      state: 'done',
      created_at: now,
      updated_at: now,
    });
    h.dbA.upsertTurn({
      task_id: 'dlg_attach_done',
      turn: 1,
      msg_id: 'm1',
      state: 'done',
      result_payload: JSON.stringify({ status: 'done', text: '重启前已送达的结果', sessionId: 'b-sess-done' }),
      updated_at: now,
    });

    const r1 = await h.backendA.run({
      cwd: '/a/work',
      prompt: '',
      taskId: 'dlg_attach_done',
      attach: true,
      signal: new AbortController().signal,
    });
    expect(r1.response).toBe('重启前已送达的结果');
    expect(r1.sessionId).toBe('b-sess-done');
    expect(h.bStarted).toHaveLength(0);

    // Case 2: Result arrives after attach
    h.dbA.insertTask({
      task_id: 'dlg_attach_wait',
      role: 'out',
      peer: 'mac-mini',
      session_id: 'b-sess-wait',
      origin: '{}',
      state: 'running',
      created_at: now,
      updated_at: now,
    });
    h.dbA.upsertTurn({
      task_id: 'dlg_attach_wait',
      turn: 1,
      msg_id: 'm2',
      state: 'running',
      updated_at: now,
    });

    const r2P = h.backendA.run({
      cwd: '/a/work',
      prompt: '',
      taskId: 'dlg_attach_wait',
      attach: true,
      signal: new AbortController().signal,
    });

    // No mail sent to B
    await new Promise((r) => setTimeout(r, 30));
    expect(h.bStarted).toHaveLength(0);

    // Deliver task.result from B
    h.mbA.receive({
      id: 'res-wait-1',
      from: 'mac-mini',
      type: 'task.result',
      taskId: 'dlg_attach_wait',
      turn: 1,
      payload: { status: 'done', text: '重启后到达的结果', sessionId: 'b-sess-wait' },
      createdAt: now + 10,
    });

    const r2 = await r2P;
    expect(r2.response).toBe('重启后到达的结果');
    expect(r2.sessionId).toBe('b-sess-wait');
  });

  it('rejects immediately when target /api/collab/info lacks mailbox capability', async () => {
    const h = createTwoNodeHarness({
      bInfo: { version: '0.9.0', machine: 'mac-mini', workspace: '/b/ws', defaults: { model: 'sonnet', effort: 'medium' } },
    });
    cleanups.push(() => h.close());

    await expect(
      h.backendA.run({
        cwd: '/a/work',
        prompt: 'hello old peer',
        taskId: 'dlg_old_1',
        routeAccountId: 'mac-mini',
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({
      name: 'BackendError',
      message: MAIL_OLD_VERSION_ERROR,
    });
    expect(h.dbA.getTask('dlg_old_1')).toBeNull();
    expect(h.bStarted).toHaveLength(0);
  });

  it('emits 等待送达 progress when peer is offline, delivers on online, and errors on 404 mail endpoint', async () => {
    const h = createTwoNodeHarness({ bOnline: false });
    cleanups.push(() => h.close());

    const updates: Json[] = [];
    const runP = h.backendA.run({
      cwd: '/a/work',
      prompt: '离线时派发的任务',
      taskId: 'dlg_offline_1',
      routeAccountId: 'mac-mini',
      signal: new AbortController().signal,
      onUpdate: (u) => updates.push(u),
    });

    await waitUntil(() => updates.length > 0);
    expect(JSON.stringify(updates[0])).toContain('等待送达 mac-mini');
    expect(h.bStarted).toHaveLength(0);

    // Peer comes back online -> mailbox flushes -> B runs -> result arrives
    h.setBReply('上线后完成');
    h.peersA.triggerOnline();
    await waitUntil(() => h.bStarted.length === 1);
    const t = h.bStarted[0]!;
    h.emitB(t.sessionId, { kind: 'start', msgId: t.msgId });
    h.emitB(t.sessionId, {
      kind: 'end',
      info: { ok: true, interrupted: false, compactedInTurn: false, compactRequestedInTurn: false },
    });

    const res = await runP;
    expect(res.response).toBe('上线后完成');

    // Now simulate an offline peer that comes online with 404 on /api/collab/mail
    h.peersA.setOnline(false);
    h.setBMailStatus(404);
    const run404P = h.backendA.run({
      cwd: '/a/work',
      prompt: 'old peer offline',
      taskId: 'dlg_offline_404',
      routeAccountId: 'mac-mini',
      signal: new AbortController().signal,
    });
    h.peersA.triggerOnline();
    await expect(run404P).rejects.toThrow(BackendError);
    await expect(run404P).rejects.toThrow(MAIL_OLD_VERSION_ERROR);
  });

  it('streams best-effort WS progress filtered by msgId and survives WS disconnect without failing the task', async () => {
    const server = http.createServer();
    const wss = new WebSocketServer({ server, path: '/ws' });
    const sockets: WebSocket[] = [];
    let subscribedSessionId = '';
    let subscribedOmitImages: boolean | undefined;
    wss.on('connection', (ws) => {
      sockets.push(ws);
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as { t?: string; sessionId?: string; omitImages?: boolean };
        if (msg.t === 'subscribe' && msg.sessionId) {
          subscribedSessionId = msg.sessionId;
          subscribedOmitImages = msg.omitImages;
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as AddressInfo).port;
    cleanups.push(async () => {
      for (const s of sockets) s.terminate();
      wss.close();
      await new Promise<void>((r) => server.close(() => r()));
    });

    const h = createTwoNodeHarness({ bPort: port });
    cleanups.push(() => h.close());

    const updates: Json[] = [];
    const models: string[] = [];
    const runP = h.backendA.run({
      cwd: '/a/work',
      prompt: '带进度任务',
      taskId: 'dlg_ws_prog',
      routeAccountId: 'mac-mini',
      signal: new AbortController().signal,
      onUpdate: (u) => updates.push(u),
      onModel: (m) => models.push(m.model),
    });

    await waitUntil(() => h.bStarted.length === 1);
    const t = h.bStarted[0]!;
    await waitUntil(() => subscribedSessionId === t.sessionId && sockets.length > 0);
    expect(subscribedOmitImages).toBe(true);

    const ws = sockets[0]!;
    const send = (m: ServerMsg) => ws.send(JSON.stringify(m));

    // Unrelated turn event before our msgId -> ignored
    send({ t: 'event', sessionId: t.sessionId, e: { type: 'cosyee_user', id: 'other-msg' } });
    send({
      t: 'event',
      sessionId: t.sessionId,
      e: { type: 'assistant', message: { id: 'm-other', model: 'wrong-model', content: [{ type: 'text', text: 'noise' }] } },
    });

    // Our turn starts
    send({ t: 'event', sessionId: t.sessionId, e: { type: 'cosyee_user', id: t.msgId } });
    send({
      t: 'event',
      sessionId: t.sessionId,
      e: { type: 'assistant', message: { id: 'm-ours', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: '正在检查...' }] } },
    });

    await waitUntil(() => updates.some((u) => JSON.stringify(u).includes('正在检查')));
    expect(models).toEqual(['claude-sonnet-4-6']);
    expect(updates.some((u) => JSON.stringify(u).includes('noise'))).toBe(false);

    // Drop WS connection forcefully — task must NOT fail!
    ws.terminate();
    await new Promise((r) => setTimeout(r, 30));

    // Result arrives via mailbox
    h.setBReply('断网后依然通过信箱拿到结果');
    h.emitB(t.sessionId, { kind: 'start', msgId: t.msgId });
    h.emitB(t.sessionId, {
      kind: 'end',
      info: { ok: true, interrupted: false, compactedInTurn: false, compactRequestedInTurn: false },
    });

    const res = await runP;
    expect(res.response).toBe('断网后依然通过信箱拿到结果');
  });

  it.each(['task.status', 'task.result'] as const)('%s 带不认识的状态时忽略并确认，不反复重试', async type => {
    const h = createTwoNodeHarness();
    cleanups.push(() => h.close());
    h.dbA.insertTask({ task_id: 'task', role: 'out', peer: 'mac-mini', session_id: null, origin: null, state: 'sent', created_at: 1, updated_at: 1 });
    h.dbA.upsertTurn({ task_id: 'task', turn: 1, state: 'sent', updated_at: 1 });
    const task = h.dbA.getTask('task');
    h.mbA.receive({ id: 'odd', from: 'mac-mini', taskId: 'task', turn: 1, type, createdAt: 1,
      payload: { state: 'later', status: 'later', sessionId: 'sid', msgId: 'msg' } });
    await h.mbA.drainDispatch();
    expect(h.dbA.getMailIn('odd')).toMatchObject({ processed_at: expect.any(Number), error: null });
    expect(h.dbA.getTask('task')).toEqual(task);
    expect(h.dbA.getTurn('task', 1)?.state).toBe('sent');
  });

  it.each(['task.status', 'task.result'] as const)('%s 拒绝非目标机器的回执', async type => {
    const h = createTwoNodeHarness();
    cleanups.push(() => h.close());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      h.dbA.insertTask({ task_id: 'task', role: 'out', peer: 'mac-mini', session_id: null, origin: null, state: 'sent', created_at: 1, updated_at: 1 });
      h.dbA.upsertTurn({ task_id: 'task', turn: 1, state: 'sent', updated_at: 1 });
      const task = h.dbA.getTask('task');
      const turn = h.dbA.getTurn('task', 1);
      h.mbA.receive({ id: 'wrong', from: 'other', taskId: 'task', turn: 1, type, createdAt: 1,
        payload: { state: 'running', status: 'done', sessionId: 'sid', msgId: 'msg', origin: { machine: 'mac-mini' } } });
      await h.mbA.drainDispatch();
      expect(h.dbA.getTask('task')).toEqual(task);
      expect(h.dbA.getTurn('task', 1)).toEqual(turn);
      expect(warn.mock.calls).toEqual([['[collab] 任务来源不符', JSON.stringify(['task', 'mac-mini', 'other'])]]);
    } finally { warn.mockRestore(); }
  });

  it.each(['task.status', 'task.result'] as const)('%s 不接受与离线目标同名的代理回执', async type => {
    const peers = new CollabPeers({ env: { COSYEE_COLLAB_PEERS: 'foo=http://100.64.0.1' },
      hostname: () => 'local', localAgentNames: () => ['foo'], overview: async () => { throw new Error(); },
      fetch: async () => new Response('', { status: 404 }) });
    await peers.refresh();
    expect(peers.resolve('remote-foo')?.name).toBe('foo');
    const db = new CollabDb(':memory:');
    const fetch = vi.fn<typeof globalThis.fetch>();
    const mailbox = new Mailbox({ db, peers, fetch });
    const backend = new RemoteBackend({ db, peers, mailbox, fetchImpl: fetch });
    const ctl = new AbortController();
    const run = backend.run({ cwd: '/a/work', prompt: '任务', taskId: 'task', routeAccountId: ' REMOTE-FOO ', signal: ctl.signal });
    try {
      expect(db.getTask('task')?.peer).toBe('remote-foo');
      mailbox.receive({ id: 'wrong', from: 'foo', taskId: 'task', turn: 1, type, createdAt: 1,
        payload: { state: 'running', status: 'done', sessionId: 'sid', msgId: 'msg' } });
      await mailbox.drainDispatch();
      expect(db.getMailIn('wrong')?.processed_at).toBeTypeOf('number');
      expect(db.getTask('task')).toMatchObject({ state: 'sent', session_id: null });
      expect(db.getTurn('task', 1)).toMatchObject({ state: 'sent', msg_id: null });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      ctl.abort(); await run.catch(() => {});
      backend.dispose(); mailbox.stop(); db.close();
    }
  });

  it('恢复已有 sessionId 和 msgId 的任务，进度订阅拒绝同名代理', async () => {
    const peers = new CollabPeers({ env: { COSYEE_COLLAB_PEERS: 'foo=http://100.64.0.1' },
      hostname: () => 'local', localAgentNames: () => ['foo'], overview: async () => { throw new Error(); },
      fetch: async () => new Response('', { status: 404 }) });
    await peers.refresh();
    expect(peers.resolve('remote-foo')?.name).toBe('foo');
    const resolve = vi.spyOn(peers, 'resolve');
    const db = new CollabDb(':memory:');
    const mailbox = new Mailbox({ db, peers, fetch: vi.fn() });
    const sockets = vi.fn(function () { throw new Error('不实际连接'); });
    const backend = new RemoteBackend({ db, mailbox, peers, WebSocketImpl: sockets as unknown as typeof WebSocket });
    db.insertTask({ task_id: 'task', role: 'out', peer: 'remote-foo', session_id: 'sid', origin: null, state: 'running', created_at: 1, updated_at: 1 });
    db.upsertTurn({ task_id: 'task', turn: 1, msg_id: 'msg', state: 'running', updated_at: 1 });
    const ctl = new AbortController();
    const run = backend.run({ cwd: '/a/work', prompt: '', taskId: 'task', attach: true, signal: ctl.signal });
    try {
      expect(resolve).toHaveBeenCalledWith('remote-foo');
      expect(sockets).not.toHaveBeenCalled();
    } finally {
      ctl.abort(); await run.catch(() => {});
      backend.dispose(); mailbox.stop(); db.close();
    }
  });

  it('enforces monotonic task.status and ignores duplicate task.result', async () => {
    const h = createTwoNodeHarness();
    cleanups.push(() => h.close());

    const runP = h.backendA.run({
      cwd: '/a/work',
      prompt: '去重测试',
      taskId: 'dlg_mono_1',
      routeAccountId: 'mac-mini',
      signal: new AbortController().signal,
    });
    await waitUntil(() => h.bStarted.length === 1);

    h.mbA.receive({
      id: 'st-run',
      from: 'mac-mini',
      type: 'task.status',
      taskId: 'dlg_mono_1',
      turn: 1,
      payload: { state: 'running', sessionId: 'b-s1', msgId: 'b-m1' },
      createdAt: 1000,
    });
    await h.mbA.drainDispatch();
    expect(h.dbA.getTurn('dlg_mono_1', 1)?.state).toBe('running');

    // Out-of-order stale queued must NOT regress state
    h.mbA.receive({
      id: 'st-stale-q',
      from: 'mac-mini',
      type: 'task.status',
      taskId: 'dlg_mono_1',
      turn: 1,
      payload: { state: 'queued', sessionId: 'b-s1', msgId: 'b-m1' },
      createdAt: 1001,
    });
    await h.mbA.drainDispatch();
    expect(h.dbA.getTurn('dlg_mono_1', 1)?.state).toBe('running');

    // First result wins; second result for same turn is ignored
    h.mbA.receive({
      id: 'res-1',
      from: 'mac-mini',
      type: 'task.result',
      taskId: 'dlg_mono_1',
      turn: 1,
      payload: { status: 'done', text: '第一次结果', sessionId: 'b-s1' },
      createdAt: 1002,
    });
    h.mbA.receive({
      id: 'res-2',
      from: 'mac-mini',
      type: 'task.result',
      taskId: 'dlg_mono_1',
      turn: 1,
      payload: { status: 'error', text: '重复结果应被忽略', sessionId: 'b-s1' },
      createdAt: 1003,
    });

    const res = await runP;
    expect(res.response).toBe('第一次结果');
    await h.mbA.drainDispatch();
    expect(h.dbA.getTurn('dlg_mono_1', 1)?.state).toBe('done');
  });
});
