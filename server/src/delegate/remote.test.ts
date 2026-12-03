import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ClientMsg, CollabInfo, ServerMsg, SessionDetail } from '@cosyee/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import type { Json } from '../transcript.js';
import { BackendError } from './backend.js';
import { formatRemotePrompt, RemoteBackend, type RemotePeerResolver } from './remote.js';

type SendMsg = Extract<ClientMsg, { t: 'send' }>;

interface FakePeerContext {
  url: string;
  info: CollabInfo;
  received: ClientMsg[];
  detailRequests: { sessionId: string; cwd: string | null; full: string | null }[];
  sockets: Set<WebSocket>;
  connectionCount: number;
  detailResponse: SessionDetail;
  rejectWs: boolean;
  onClientMsg?: (ws: WebSocket, msg: ClientMsg, connIndex: number) => void;
  close: () => Promise<void>;
}

async function startFakePeer(opts?: {
  info?: Partial<CollabInfo>;
  detail?: Partial<SessionDetail>;
  onClientMsg?: (ws: WebSocket, msg: ClientMsg, connIndex: number) => void;
}): Promise<FakePeerContext> {
  const info: CollabInfo = {
    version: '1.2.3',
    machine: 'mac-mini',
    workspace: '/Users/demo/collab',
    defaults: { model: 'sonnet', effort: 'medium', permissionMode: 'auto' },
    os: 'macOS',
    ...opts?.info,
  };
  const detailResponse: SessionDetail = {
    createdAt: 1000,
    lastMessageAt: 2000,
    userMessages: 1,
    toolCalls: 0,
    firstPrompt: 'hi',
    lastPrompt: null,
    lastReply: 'detail fallback reply',
    model: 'claude-sonnet-4-5',
    branch: null,
    contextTokens: 100,
    ...opts?.detail,
  };

  const ctx: FakePeerContext = {
    url: '',
    info,
    received: [],
    detailRequests: [],
    sockets: new Set(),
    connectionCount: 0,
    detailResponse,
    rejectWs: false,
    onClientMsg: opts?.onClientMsg,
    close: async () => {},
  };

  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && parsed.pathname === '/api/collab/info') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(ctx.info));
      return;
    }
    const detailMatch = /^\/api\/sessions\/([^/]+)\/detail$/.exec(parsed.pathname);
    if (req.method === 'GET' && detailMatch) {
      const full = parsed.searchParams.get('full');
      ctx.detailRequests.push({
        sessionId: decodeURIComponent(detailMatch[1]!),
        cwd: parsed.searchParams.get('cwd'),
        full,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      const body: SessionDetail =
        full === '1'
          ? ctx.detailResponse
          : (() => {
              const { lastReplyFull: _ignored, ...rest } = ctx.detailResponse;
              return rest;
            })();
      res.end(JSON.stringify(body));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (parsed.pathname !== '/ws' || ctx.rejectWs) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    const connIndex = ++ctx.connectionCount;
    ctx.sockets.add(ws);
    ws.on('close', () => ctx.sockets.delete(ws));
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString()) as ClientMsg;
      ctx.received.push(msg);
      ctx.onClientMsg?.(ws, msg, connIndex);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  ctx.url = `http://127.0.0.1:${port}`;
  ctx.close = async () => {
    for (const s of ctx.sockets) {
      try {
        s.terminate();
      } catch { /* ignore */ }
    }
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return ctx;
}

function sendServerMsg(ws: WebSocket, msg: ServerMsg): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function makePeers(map: Record<string, string>, self = 'win-desk'): RemotePeerResolver {
  return {
    resolve: (machine) => (map[machine] ? { name: machine, url: map[machine]! } : undefined),
    selfName: () => self,
  };
}

describe('RemoteBackend', () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('exposes metadata, availability, empty models, and prompt formatting', async () => {
    const backend = new RemoteBackend({ peers: makePeers({}) });
    expect(backend.id).toBe('remote');
    expect(backend.label).toBe('远端');
    expect(backend.available()).toBe(true);
    const models = await backend.models();
    expect(models.models).toEqual([]);
    expect(models.current).toBeNull();
    expect(typeof models.at).toBe('number');

    const withOrigin = formatRemotePrompt('win-desk', 'check disk', { sessionId: 's1', title: '部署排查' });
    expect(withOrigin).toContain('⟦跨机协同｜来自 win-desk｜会话「部署排查」⟧');
    expect(withOrigin).toContain('---\ncheck disk');

    const withoutOrigin = formatRemotePrompt('win-desk', 'check disk');
    expect(withoutOrigin).toContain('⟦跨机协同｜来自 win-desk⟧');
    expect(withoutOrigin).not.toContain('｜会话「');
  });

  it('throws BackendError when target machine is offline', async () => {
    const backend = new RemoteBackend({ peers: makePeers({}) });
    const ac = new AbortController();
    await expect(
      backend.run({
        cwd: 'F:/Cosyee',
        prompt: 'hello',
        routeAccountId: 'mac-mini',
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({
      name: 'BackendError',
      message: '机器 mac-mini 不在线',
      accountId: 'mac-mini',
    });
  });

  it('runs a complete new session turn with tool steps, model, updates, and result', async () => {
    const fake = await startFakePeer({
      onClientMsg: (ws, msg) => {
        if (msg.t === 'subscribe') {
          sendServerMsg(ws, { t: 'status', sessionId: msg.sessionId, status: 'idle' });
          sendServerMsg(ws, { t: 'queue', sessionId: msg.sessionId, items: [] });
        } else if (msg.t === 'send') {
          const sid = msg.sessionId;
          sendServerMsg(ws, {
            t: 'event',
            sessionId: sid,
            e: { type: 'cosyee_user', text: msg.text, at: Date.now(), id: msg.id, mode: 'start' },
          });
          sendServerMsg(ws, {
            t: 'event',
            sessionId: sid,
            e: { type: 'system', subtype: 'init', session_id: sid, model: 'claude-sonnet-4-5' },
          });
          sendServerMsg(ws, {
            t: 'event',
            sessionId: sid,
            e: {
              type: 'assistant',
              message: {
                id: 'msg_1',
                model: 'claude-sonnet-4-5',
                content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'uname -a' } }],
              },
            },
          });
          sendServerMsg(ws, {
            t: 'event',
            sessionId: sid,
            e: {
              type: 'user',
              message: {
                content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'Darwin arm64', is_error: false }],
              },
            },
          });
          sendServerMsg(ws, {
            t: 'event',
            sessionId: sid,
            e: {
              type: 'stream_event',
              api_message_id: 'msg_2',
              event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Mac is Darwin arm64.' } },
            },
          });
          sendServerMsg(ws, {
            t: 'event',
            sessionId: sid,
            e: {
              type: 'result',
              subtype: 'success',
              is_error: false,
              stop_reason: 'end_turn',
              result: 'Mac is Darwin arm64.',
              usage: { input_tokens: 120, output_tokens: 30 },
            },
          });
        }
      },
    });
    cleanups.push(fake.close);

    const backend = new RemoteBackend({ peers: makePeers({ 'mac-mini': fake.url }) });
    const sessions: { sid: string; acc?: string }[] = [];
    const models: { model: string; effort?: string | null }[] = [];
    const updates: Json[] = [];
    const ac = new AbortController();

    const res = await backend.run({
      cwd: 'F:/Cosyee',
      prompt: 'check uname',
      routeAccountId: 'mac-mini',
      origin: { sessionId: 'orig-1', title: '排查环境' },
      signal: ac.signal,
      onSession: (sid, acc) => sessions.push({ sid, acc }),
      onModel: (m) => models.push(m),
      onUpdate: (u) => updates.push(u),
    });

    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.acc).toBe('mac-mini');
    expect(res.sessionId).toBe(sessions[0]!.sid);
    expect(res.accountId).toBe('mac-mini');
    expect(res.stopReason).toBe('end_turn');
    expect(res.response).toBe('Mac is Darwin arm64.');
    expect(res.toolCalls).toBe(1);
    expect(res.usage).toEqual({ input_tokens: 120, output_tokens: 30 });

    expect(models).toEqual([{ model: 'claude-sonnet-4-5' }]);
    expect(updates.map((u) => u.sessionUpdate)).toEqual(['tool_call', 'tool_call_update', 'agent_message_chunk']);

    const sendReq = fake.received.find((m): m is SendMsg => m.t === 'send');
    expect(sendReq).toBeDefined();
    expect(sendReq!.isNew).toBe(true);
    expect(sendReq!.cwd).toBe('/Users/demo/collab');
    expect(sendReq!.config).toEqual(fake.info.defaults);
    expect(sendReq!.mode).toBe('later');
    expect(sendReq!.peer).toEqual({ machine: 'win-desk', sessionId: 'orig-1', title: '排查环境' });
    expect(sendReq!.text).toContain('⟦跨机协同｜来自 win-desk｜会话「排查环境」⟧');
    expect(sendReq!.text).toContain('check uname');
  });

  it('queues when B is busy, ignores prior turn events, and processes our turn once started', async () => {
    const fake = await startFakePeer({
      onClientMsg: (ws, msg) => {
        if (msg.t === 'subscribe') {
          sendServerMsg(ws, { t: 'status', sessionId: msg.sessionId, status: 'running' });
          sendServerMsg(ws, {
            t: 'replay',
            sessionId: msg.sessionId,
            status: 'running',
            events: [
              { type: 'cosyee_user', id: 'other-turn-1', text: 'user prompt on B', at: 1, mode: 'start' },
              {
                type: 'assistant',
                message: { id: 'other_m1', model: 'other-model', content: [{ type: 'text', text: 'other turn text' }] },
              },
            ],
          });
          sendServerMsg(ws, { t: 'queue', sessionId: msg.sessionId, items: [] });
        } else if (msg.t === 'send') {
          const sid = msg.sessionId;
          // 仍在跑别人那一轮：先排队，推送别人的工具和 result（都必须被忽略）
          sendServerMsg(ws, {
            t: 'queue',
            sessionId: sid,
            items: [{ id: msg.id, text: msg.text, mode: 'later', at: Date.now() }],
          });
          sendServerMsg(ws, {
            t: 'event',
            sessionId: sid,
            e: {
              type: 'assistant',
              message: {
                id: 'other_m2',
                model: 'other-model',
                content: [{ type: 'tool_use', id: 'other_tu', name: 'Read', input: { file_path: '/etc/hosts' } }],
              },
            },
          });
          sendServerMsg(ws, {
            t: 'event',
            sessionId: sid,
            e: {
              type: 'user',
              message: { content: [{ type: 'tool_result', tool_use_id: 'other_tu', content: '127.0.0.1' }] },
            },
          });
          sendServerMsg(ws, {
            t: 'event',
            sessionId: sid,
            e: { type: 'result', subtype: 'success', is_error: false, result: 'OTHER RESULT' },
          });

          // 现在轮到我们的排队消息：runner 先移出 queue，再发 cosyee_user(id: msg.id)
          sendServerMsg(ws, { t: 'queue', sessionId: sid, items: [] });
          sendServerMsg(ws, {
            t: 'event',
            sessionId: sid,
            e: { type: 'cosyee_user', id: msg.id, text: msg.text, at: Date.now(), mode: 'later' },
          });
          sendServerMsg(ws, {
            t: 'event',
            sessionId: sid,
            e: {
              type: 'assistant',
              message: { id: 'our_m1', model: 'claude-opus-4', content: [{ type: 'text', text: 'OUR REPLY' }] },
            },
          });
          sendServerMsg(ws, {
            t: 'event',
            sessionId: sid,
            e: { type: 'result', subtype: 'success', is_error: false, result: 'OUR REPLY' },
          });
        }
      },
    });
    cleanups.push(fake.close);

    const backend = new RemoteBackend({ peers: makePeers({ 'mac-mini': fake.url }) });
    const updates: Json[] = [];
    const models: string[] = [];

    const res = await backend.run({
      cwd: 'F:/Cosyee',
      prompt: 'my task',
      routeAccountId: 'mac-mini',
      signal: new AbortController().signal,
      onUpdate: (u) => updates.push(u),
      onModel: (m) => models.push(m.model),
    });

    expect(res.response).toBe('OUR REPLY');
    expect(res.toolCalls).toBe(0);
    expect(models).toEqual(['claude-opus-4']);
    expect(updates).toEqual([{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OUR REPLY' } }]);
  });

  it('sends interrupt on abort when turn has already started', async () => {
    let sawInterrupt!: () => void;
    const interruptPromise = new Promise<void>((r) => {
      sawInterrupt = r;
    });
    const ac = new AbortController();

    const fake = await startFakePeer({
      onClientMsg: (ws, msg) => {
        if (msg.t === 'send') {
          sendServerMsg(ws, {
            t: 'event',
            sessionId: msg.sessionId,
            e: { type: 'cosyee_user', id: msg.id, text: msg.text, at: Date.now(), mode: 'start' },
          });
          sendServerMsg(ws, {
            t: 'event',
            sessionId: msg.sessionId,
            e: {
              type: 'stream_event',
              api_message_id: 'm1',
              event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'working...' } },
            },
          });
        } else if (msg.t === 'interrupt') {
          sawInterrupt();
        }
      },
    });
    cleanups.push(fake.close);

    const backend = new RemoteBackend({ peers: makePeers({ 'mac-mini': fake.url }) });
    const runPromise = backend.run({
      cwd: 'F:/Cosyee',
      prompt: 'long task',
      routeAccountId: 'mac-mini',
      signal: ac.signal,
      onUpdate: () => {
        ac.abort();
      },
    });

    await expect(runPromise).rejects.toThrow('已取消');
    await interruptPromise;
    expect(fake.received.some((m) => m.t === 'interrupt')).toBe(true);
    expect(fake.received.some((m) => m.t === 'queue.cancel')).toBe(false);
  });

  it('sends queue.cancel on abort while still queued', async () => {
    let sawCancel!: (id: string) => void;
    const cancelPromise = new Promise<string>((r) => {
      sawCancel = r;
    });
    const ac = new AbortController();
    let sentMsgId = '';

    const fake = await startFakePeer({
      onClientMsg: (ws, msg) => {
        if (msg.t === 'send') {
          sentMsgId = msg.id;
          sendServerMsg(ws, {
            t: 'queue',
            sessionId: msg.sessionId,
            items: [{ id: msg.id, text: msg.text, mode: 'later', at: Date.now() }],
          });
          // 排队中触发中止
          setTimeout(() => ac.abort(), 20);
        } else if (msg.t === 'queue.cancel') {
          sawCancel(msg.id);
        }
      },
    });
    cleanups.push(fake.close);

    const backend = new RemoteBackend({ peers: makePeers({ 'mac-mini': fake.url }) });
    await expect(
      backend.run({
        cwd: 'F:/Cosyee',
        prompt: 'queued task',
        routeAccountId: 'mac-mini',
        signal: ac.signal,
      }),
    ).rejects.toThrow('已取消');

    const cancelledId = await cancelPromise;
    expect(cancelledId).toBe(sentMsgId);
    expect(fake.received.some((m) => m.t === 'interrupt')).toBe(false);
  });

  it('reconnects after disconnect and resolves from replay result without re-emitting updates', async () => {
    let savedMsgId = '';
    let savedSid = '';

    const fake = await startFakePeer({
      onClientMsg: (ws, msg, connIndex) => {
        if (connIndex === 1 && msg.t === 'send') {
          savedMsgId = msg.id;
          savedSid = msg.sessionId;
          sendServerMsg(ws, {
            t: 'event',
            sessionId: savedSid,
            e: { type: 'cosyee_user', id: savedMsgId, text: msg.text, at: Date.now(), mode: 'start' },
          });
          sendServerMsg(ws, {
            t: 'event',
            sessionId: savedSid,
            e: {
              type: 'stream_event',
              api_message_id: 'm1',
              event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'part1' } },
            },
          });
          // 模拟网络断线
          setTimeout(() => ws.terminate(), 15);
        } else if (connIndex === 2 && msg.t === 'subscribe') {
          sendServerMsg(ws, { t: 'status', sessionId: savedSid, status: 'idle' });
          sendServerMsg(ws, {
            t: 'replay',
            sessionId: savedSid,
            status: 'idle',
            events: [
              { type: 'cosyee_user', id: savedMsgId, text: 'prompt', at: 1, mode: 'start' },
              {
                type: 'assistant',
                message: {
                  id: 'm1',
                  content: [
                    { type: 'tool_use', id: 'tu_r', name: 'Read', input: { file_path: '/a' } },
                    { type: 'text', text: 'replayed text' },
                  ],
                },
              },
              {
                type: 'user',
                message: { content: [{ type: 'tool_result', tool_use_id: 'tu_r', content: 'ok' }] },
              },
              {
                type: 'result',
                subtype: 'success',
                is_error: false,
                stop_reason: 'end_turn',
                result: 'final from replay',
              },
            ],
          });
          sendServerMsg(ws, { t: 'queue', sessionId: savedSid, items: [] });
        }
      },
    });
    cleanups.push(fake.close);

    const updates: Json[] = [];
    const backend = new RemoteBackend({
      peers: makePeers({ 'mac-mini': fake.url }),
      backoffMs: [20, 40],
      reconnectBudgetMs: 2000,
    });

    const res = await backend.run({
      cwd: 'F:/Cosyee',
      prompt: 'do work',
      routeAccountId: 'mac-mini',
      signal: new AbortController().signal,
      onUpdate: (u) => updates.push(u),
    });

    expect(fake.connectionCount).toBe(2);
    expect(res.response).toBe('final from replay');
    expect(res.toolCalls).toBe(1);
    // replay 中的 tool_call / text 不应重复推给 onUpdate，只有断线前的 part1
    expect(updates).toEqual([{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'part1' } }]);
    expect(fake.detailRequests).toHaveLength(0);
  });

  it('falls back to GET /api/sessions/:id/detail lastReply when B is idle after reconnect without replay result', async () => {
    let savedSid = '';

    const fake = await startFakePeer({
      detail: { lastReply: 'recovered from detail lastReply' },
      onClientMsg: (ws, msg, connIndex) => {
        if (connIndex === 1 && msg.t === 'send') {
          savedSid = msg.sessionId;
          sendServerMsg(ws, {
            t: 'event',
            sessionId: savedSid,
            e: { type: 'cosyee_user', id: msg.id, text: msg.text, at: Date.now(), mode: 'start' },
          });
          setTimeout(() => ws.terminate(), 15);
        } else if (connIndex === 2 && msg.t === 'subscribe') {
          sendServerMsg(ws, { t: 'status', sessionId: savedSid, status: 'idle' });
          sendServerMsg(ws, { t: 'queue', sessionId: savedSid, items: [] });
        }
      },
    });
    cleanups.push(fake.close);

    const backend = new RemoteBackend({
      peers: makePeers({ 'mac-mini': fake.url }),
      backoffMs: [20],
      reconnectBudgetMs: 2000,
    });

    const res = await backend.run({
      cwd: 'F:/Cosyee',
      prompt: 'work',
      routeAccountId: 'mac-mini',
      signal: new AbortController().signal,
    });

    expect(res.response).toBe('recovered from detail lastReply');
    expect(res.stopReason).toBe('end_turn');
    expect(fake.detailRequests).toEqual([{ sessionId: savedSid, cwd: '/Users/demo/collab', full: '1' }]);
  });

  it('prefers lastReplyFull over lastReply when detail?full=1 returns both', async () => {
    let savedSid = '';

    const fake = await startFakePeer({
      detail: {
        lastReply: 'truncated summary...',
        lastReplyFull: 'line 1\nline 2\nfull untruncated reply',
      },
      onClientMsg: (ws, msg, connIndex) => {
        if (connIndex === 1 && msg.t === 'send') {
          savedSid = msg.sessionId;
          sendServerMsg(ws, {
            t: 'event',
            sessionId: msg.sessionId,
            e: { type: 'cosyee_user', id: msg.id, text: msg.text },
          });
          setTimeout(() => ws.terminate(), 10);
        }
        if (connIndex === 2 && msg.t === 'subscribe') {
          sendServerMsg(ws, { t: 'replay', sessionId: msg.sessionId, status: 'idle', events: [] });
          sendServerMsg(ws, { t: 'status', sessionId: msg.sessionId, status: 'idle' });
          sendServerMsg(ws, { t: 'queue', sessionId: msg.sessionId, items: [] });
        }
      },
    });
    cleanups.push(fake.close);

    const backend = new RemoteBackend({
      peers: makePeers({ 'mac-mini': fake.url }),
      backoffMs: [20, 40],
      reconnectBudgetMs: 5_000,
    });

    const res = await backend.run({
      cwd: 'F:/Cosyee',
      prompt: 'full reply please',
      routeAccountId: 'mac-mini',
      signal: new AbortController().signal,
    });

    expect(res.response).toBe('line 1\nline 2\nfull untruncated reply');
    expect(res.stopReason).toBe('end_turn');
    expect(fake.detailRequests).toEqual([{ sessionId: savedSid, cwd: '/Users/demo/collab', full: '1' }]);
  });

  it('rejects with BackendError when queued turn was cancelled on B while disconnected', async () => {
    let savedSid = '';

    const fake = await startFakePeer({
      onClientMsg: (ws, msg, connIndex) => {
        if (connIndex === 1 && msg.t === 'send') {
          savedSid = msg.sessionId;
          sendServerMsg(ws, {
            t: 'queue',
            sessionId: savedSid,
            items: [{ id: msg.id, text: msg.text, mode: 'later', at: Date.now() }],
          });
          setTimeout(() => ws.terminate(), 15);
        } else if (connIndex === 2 && msg.t === 'subscribe') {
          // 重连后 B 仍在跑别人的轮次，但我们的 msgId 已经不在排队里
          sendServerMsg(ws, { t: 'status', sessionId: savedSid, status: 'running' });
          sendServerMsg(ws, { t: 'queue', sessionId: savedSid, items: [] });
        }
      },
    });
    cleanups.push(fake.close);

    const backend = new RemoteBackend({
      peers: makePeers({ 'mac-mini': fake.url }),
      backoffMs: [20],
      reconnectBudgetMs: 2000,
    });

    await expect(
      backend.run({
        cwd: 'F:/Cosyee',
        prompt: 'queued then cancelled on B',
        routeAccountId: 'mac-mini',
        signal: new AbortController().signal,
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof BackendError && err.accountId === 'mac-mini' && err.sessionId === savedSid);
  });

  it('rejects with BackendError when reconnect budget is exceeded', async () => {
    const fake = await startFakePeer({
      onClientMsg: (ws, msg, connIndex) => {
        if (connIndex === 1 && msg.t === 'send') {
          sendServerMsg(ws, {
            t: 'event',
            sessionId: msg.sessionId,
            e: { type: 'cosyee_user', id: msg.id, text: msg.text, at: Date.now(), mode: 'start' },
          });
          fake.rejectWs = true;
          setTimeout(() => ws.terminate(), 10);
        }
      },
    });
    cleanups.push(fake.close);

    const backend = new RemoteBackend({
      peers: makePeers({ 'mac-mini': fake.url }),
      backoffMs: [20, 20],
      reconnectBudgetMs: 70,
    });

    await expect(
      backend.run({
        cwd: 'F:/Cosyee',
        prompt: 'disconnect forever',
        routeAccountId: 'mac-mini',
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({
      name: 'BackendError',
      message: '与 mac-mini 的连接中断',
      accountId: 'mac-mini',
    });
  });

  it('throws BackendError when B emits an error result', async () => {
    const fake = await startFakePeer({
      onClientMsg: (ws, msg) => {
        if (msg.t === 'send') {
          sendServerMsg(ws, {
            t: 'event',
            sessionId: msg.sessionId,
            e: { type: 'cosyee_user', id: msg.id, text: msg.text, at: Date.now(), mode: 'start' },
          });
          sendServerMsg(ws, {
            t: 'event',
            sessionId: msg.sessionId,
            e: { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'API overloaded' },
          });
        }
      },
    });
    cleanups.push(fake.close);

    const backend = new RemoteBackend({ peers: makePeers({ 'mac-mini': fake.url }) });
    await expect(
      backend.run({
        cwd: 'F:/Cosyee',
        prompt: 'fail please',
        routeAccountId: 'mac-mini',
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({
      name: 'BackendError',
      message: 'API overloaded',
      accountId: 'mac-mini',
    });
  });

  it('resumes an existing session with isNew=false using accountId instead of routeAccountId', async () => {
    const fake = await startFakePeer({
      onClientMsg: (ws, msg) => {
        if (msg.t === 'send') {
          sendServerMsg(ws, {
            t: 'event',
            sessionId: msg.sessionId,
            e: { type: 'cosyee_user', id: msg.id, text: msg.text, at: Date.now(), mode: 'start' },
          });
          sendServerMsg(ws, {
            t: 'event',
            sessionId: msg.sessionId,
            e: { type: 'result', subtype: 'success', is_error: false, result: 'continued reply' },
          });
        }
      },
    });
    cleanups.push(fake.close);

    const backend = new RemoteBackend({ peers: makePeers({ 'mac-mini': fake.url }) });
    const reported: { sid: string; acc?: string }[] = [];

    const res = await backend.run({
      cwd: 'F:/Cosyee',
      prompt: 'follow up',
      sessionId: 'existing-session-123',
      accountId: 'mac-mini',
      routeAccountId: 'other-machine-ignored',
      signal: new AbortController().signal,
      onSession: (sid, acc) => reported.push({ sid, acc }),
    });

    expect(reported).toEqual([{ sid: 'existing-session-123', acc: 'mac-mini' }]);
    expect(res.sessionId).toBe('existing-session-123');
    expect(res.accountId).toBe('mac-mini');
    expect(res.response).toBe('continued reply');

    const sendReq = fake.received.find((m): m is SendMsg => m.t === 'send');
    expect(sendReq).toBeDefined();
    expect(sendReq!.sessionId).toBe('existing-session-123');
    expect(sendReq!.isNew).toBe(false);
    expect(sendReq!.cwd).toBe('/Users/demo/collab');
    expect(sendReq!.config).toEqual(fake.info.defaults);
  });

  it('continues seamlessly when a queued turn starts while disconnected and closes WS after completion', async () => {
    let savedMsgId = '';
    let savedSid = '';

    const fake = await startFakePeer({
      onClientMsg: (ws, msg, connIndex) => {
        if (connIndex === 1 && msg.t === 'send') {
          savedMsgId = msg.id;
          savedSid = msg.sessionId;
          sendServerMsg(ws, {
            t: 'queue',
            sessionId: savedSid,
            items: [{ id: savedMsgId, text: msg.text, mode: 'later', at: Date.now() }],
          });
          setTimeout(() => ws.terminate(), 15);
        } else if (connIndex === 2 && msg.t === 'subscribe') {
          sendServerMsg(ws, { t: 'status', sessionId: savedSid, status: 'running' });
          sendServerMsg(ws, {
            t: 'replay',
            sessionId: savedSid,
            status: 'running',
            events: [
              { type: 'cosyee_user', id: savedMsgId, text: 'prompt', at: 1, mode: 'later' },
              {
                type: 'assistant',
                message: {
                  id: 'm1',
                  content: [{ type: 'tool_use', id: 'tu_mid', name: 'Bash', input: { command: 'ls' } }],
                },
              },
              {
                type: 'user',
                message: { content: [{ type: 'tool_result', tool_use_id: 'tu_mid', content: 'ok' }] },
              },
            ],
          });
          sendServerMsg(ws, { t: 'queue', sessionId: savedSid, items: [] });
          // 随后 B 实时推送最终 result
          setTimeout(() => {
            sendServerMsg(ws, {
              t: 'event',
              sessionId: savedSid,
              e: {
                type: 'stream_event',
                api_message_id: 'm2',
                event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'done live' } },
              },
            });
            sendServerMsg(ws, {
              t: 'event',
              sessionId: savedSid,
              e: { type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: 'done live' },
            });
          }, 15);
        }
      },
    });
    cleanups.push(fake.close);

    const updates: Json[] = [];
    const backend = new RemoteBackend({
      peers: makePeers({ 'mac-mini': fake.url }),
      backoffMs: [20],
      reconnectBudgetMs: 2000,
    });

    const res = await backend.run({
      cwd: 'F:/Cosyee',
      prompt: 'start while offline',
      routeAccountId: 'mac-mini',
      signal: new AbortController().signal,
      onUpdate: (u) => updates.push(u),
    });

    expect(res.response).toBe('done live');
    expect(res.toolCalls).toBe(1);
    // replay 里的工具调用不推 onUpdate，只推重连后的实时更新
    expect(updates).toEqual([{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done live' } }]);

    // 结束后客户端应主动关闭 WS
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.sockets.size).toBe(0);
  });
});
