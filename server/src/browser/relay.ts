// 本机回环 CDP 中转：AI（agent-browser）的所有浏览器指令都经此转发到真实 Chrome。
// 路径：/api/browser/cdp/<token>/<profileId>/<main|callerId>
// 职责：补按压力度 force=0.5、拦截用户操作期间的 Input.*（放行松开）、拦截危险生命周期命令与保活目标、
// 短路有界面模式下的视口/UA 覆盖、子代理新目标强制独立隐藏窗口、主会话新建标签落主窗、记录最近指令供 AI 状态与空闲计时。
import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';

const MAX_PAYLOAD = 64 * 1024 * 1024;
const INSPECT_LIMIT = 256 * 1024;
const PREFIX = '/api/browser/cdp/';
const OVERRIDES = new Set([
  'Emulation.setDeviceMetricsOverride',
  'Emulation.setUserAgentOverride',
  'Network.setUserAgentOverride',
]);
const LOOPBACKS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export interface RelayCommandObservation {
  profileId: string;
  callerId: string;
  method: string;
  at: number;
}

export interface RelayProfileView {
  wsUrl: string | null;
  headless: boolean;
  keepaliveTargetId: string | null;
  userControl: boolean;
  canSeeTarget?: (callerId: string, targetId: string, info?: Record<string, unknown>) => boolean;
  beforeMainCreate?: (params: Record<string, unknown>) => Promise<void> | void;
  onChildTargetCreated?: (callerId: string, targetId: string, url?: string) => void;
  /** 收到 Target.targetCreated / Target.attachedToTarget 且带 openerId 时同步登记继承归属 */
  onTargetInherited?: (targetId: string, openerId: string, url?: string) => void;
  /** 每条带 targetId 的命令更新该调用方的当前页（纯内存查表） */
  onCommandTarget?: (callerId: string, targetId: string) => void;
}

export interface RelayOptions {
  token: string;
  fromLocal: (req: IncomingMessage) => boolean;
  getProfile: (profileId: string) => RelayProfileView | null;
  onCommand?: (obs: RelayCommandObservation) => void;
}

export interface CdpRelay {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  lastCommand(profileId: string): RelayCommandObservation | null;
  disconnectProfile(profileId: string): void;
  close(): void;
}

/** 加载或生成 32 字节随机中转令牌，持久化在 <dataDir>/relay-token（0600） */
export function loadRelayTokenSync(dataDir: string): string {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(dataDir, 'relay-token');
  try {
    fs.writeFileSync(file, randomBytes(32).toString('hex') + '\n', { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  const token = fs.readFileSync(file, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(token)) {
    const fresh = randomBytes(32).toString('hex');
    fs.writeFileSync(file, fresh + '\n', { mode: 0o600 });
    return fresh;
  }
  return token;
}

function rejectSocket(socket: Duplex, status: string): void {
  if (!socket.destroyed) {
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }
}

export function createRelay(opts: RelayOptions): CdpRelay {
  if (!/^[a-f0-9]{64}$/.test(opts.token)) {
    throw new Error('Expected a 32-byte hex relay token');
  }
  const expected = Buffer.from(opts.token, 'hex');
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });
  const connections = new Map<() => void, string>();
  const lastCommands = new Map<string, RelayCommandObservation>();
  const mainCreateQueues = new Map<string, Promise<void>>();
  let closed = false;

  function serializeMainCreate(profileId: string, fn: () => Promise<void>): Promise<void> {
    const prev = mainCreateQueues.get(profileId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    mainCreateQueues.set(profileId, next.catch(() => {}));
    return next;
  }

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const url = req.url ?? '';
    if (!url.startsWith(PREFIX)) return false;
    const route = /^\/api\/browser\/cdp\/([a-f0-9]{64})\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(url);
    const remote = req.socket?.remoteAddress ?? '';
    if (
      !route ||
      !LOOPBACKS.has(remote) ||
      !opts.fromLocal(req) ||
      !timingSafeEqual(Buffer.from(route[1]!, 'hex'), expected)
    ) {
      rejectSocket(socket, '403 Forbidden');
      return true;
    }

    const profileId = route[2]!;
    const callerId = route[3]!;
    const profile = !closed ? opts.getProfile(profileId) : null;
    if (!profile?.wsUrl) {
      rejectSocket(socket, '503 Service Unavailable');
      return true;
    }

    const upstream = new WebSocket(profile.wsUrl, {
      maxPayload: MAX_PAYLOAD,
      handshakeTimeout: 4_000,
      perMessageDeflate: false,
      followRedirects: false,
    });
    let downstream: WebSocket | null = null;
    const sessionTargets = new Map<string, string>();
    const pendingAttach = new Map<number, string>();
    const pendingChildCreate = new Map<number, string>();
    const hiddenSessions = new Set<string>();
    let queue = Promise.resolve();
    let queuedBytes = 0;
    let disconnected = false;

    const disconnect = (): void => {
      if (disconnected) return;
      disconnected = true;
      connections.delete(disconnect);
      if (upstream.readyState !== WebSocket.CLOSED) upstream.terminate();
      if (downstream) downstream.terminate();
      else rejectSocket(socket, '503 Service Unavailable');
    };

    connections.set(disconnect, profileId);
    socket.once('close', disconnect);
    socket.once('error', disconnect);
    upstream.once('close', disconnect);
    upstream.on('error', disconnect);

    const send = (ws: WebSocket | null, value: string | Buffer | ArrayBuffer | Buffer[], binary = false): void => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (ws.bufferedAmount > MAX_PAYLOAD) {
        disconnect();
        return;
      }
      ws.send(value, { binary }, (err) => {
        if (err) disconnect();
      });
    };

    const reply = (msg: { id?: number; sessionId?: string }, error: string | null, result: Record<string, unknown> = {}): void => {
      if (msg.id === undefined) return;
      const body = error ? { error: { code: -32000, message: error } } : { result };
      send(downstream, JSON.stringify({ id: msg.id, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), ...body }));
    };

    const currentProfile = (): RelayProfileView => opts.getProfile(profileId) ?? profile;

    const visible = (targetId: string | undefined, info?: Record<string, unknown>): boolean => {
      if (!targetId) return true;
      const cur = currentProfile();
      if (targetId === cur.keepaliveTargetId) return false;
      return cur.canSeeTarget?.(callerId, targetId, info) ?? true;
    };

    const handleCommand = async (data: Buffer | ArrayBuffer | Buffer[], binary: boolean): Promise<void> => {
      if (disconnected) return;
      const cur = currentProfile();
      const msg = JSON.parse(String(data)) as {
        id?: number;
        method?: unknown;
        params?: Record<string, unknown>;
        sessionId?: string;
      };
      const method = msg.method;
      if (typeof method !== 'string') return reply(msg, 'CDP method required');
      const params = (msg.params ??= {});
      const obs: RelayCommandObservation = { profileId, callerId, method, at: Date.now() };
      lastCommands.set(profileId, obs);
      opts.onCommand?.(obs);

      const targetId = typeof params.targetId === 'string' ? params.targetId : msg.sessionId ? sessionTargets.get(msg.sessionId) : undefined;
      if (!visible(targetId) || (msg.sessionId && hiddenSessions.has(msg.sessionId))) {
        return reply(msg, 'Target is unavailable');
      }
      if (targetId) {
        cur.onCommandTarget?.(callerId, targetId);
      }
      if (method === 'Target.sendMessageToTarget') {
        return reply(msg, 'Use flattened CDP sessions');
      }
      if (method === 'Browser.close' || method === 'Browser.crash') {
        return reply(msg, 'Browser lifecycle is managed by the server');
      }
      if (
        cur.userControl &&
        method.startsWith('Input.') &&
        !(method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') &&
        !(method === 'Input.dispatchKeyEvent' && params.type === 'keyUp')
      ) {
        return reply(msg, 'The user is operating the browser');
      }
      if (OVERRIDES.has(method) && !(cur.headless && method === 'Emulation.setDeviceMetricsOverride')) {
        return reply(msg, null);
      }
      if (
        method === 'Input.dispatchMouseEvent' &&
        (params.type === 'mousePressed' || (params.type === 'mouseMoved' && Number(params.buttons) > 0))
      ) {
        params.force ??= 0.5;
      }
      if (method === 'Target.createTarget') {
        if (callerId !== 'main') {
          Object.assign(params, { newWindow: true, background: true });
          if (typeof msg.id === 'number') {
            pendingChildCreate.set(msg.id, typeof params.url === 'string' ? params.url : '');
          }
        } else if (cur.beforeMainCreate) {
          await serializeMainCreate(profileId, async () => {
            await cur.beforeMainCreate?.(params);
          });
        }
      }
      if (method === 'Target.attachToTarget' && typeof targetId === 'string' && typeof msg.id === 'number') {
        pendingAttach.set(msg.id, targetId);
      }
      send(upstream, JSON.stringify(msg), binary);
    };

    upstream.on('message', (data, binary) => {
      if (!downstream || disconnected) return;
      const len = Buffer.isBuffer(data) ? data.length : Array.isArray(data) ? data.reduce((a, b) => a + b.length, 0) : data.byteLength;
      if (len > INSPECT_LIMIT) {
        send(downstream, data, binary);
        return;
      }
      let msg: {
        id?: number;
        method?: string;
        sessionId?: string;
        params?: Record<string, unknown>;
        result?: Record<string, unknown>;
      };
      try {
        msg = JSON.parse(String(data)) as typeof msg;
      } catch {
        disconnect();
        return;
      }
      const params = msg.params;
      const targetInfo = (params?.targetInfo ?? msg.result?.targetInfo) as Record<string, unknown> | undefined;
      const targetId =
        typeof targetInfo?.targetId === 'string'
          ? targetInfo.targetId
          : typeof params?.targetId === 'string'
            ? params.targetId
            : undefined;

      if (typeof msg.id === 'number' && pendingAttach.has(msg.id)) {
        const attached = pendingAttach.get(msg.id)!;
        pendingAttach.delete(msg.id);
        if (typeof msg.result?.sessionId === 'string') sessionTargets.set(msg.result.sessionId, attached);
      }
      if (typeof msg.id === 'number' && pendingChildCreate.has(msg.id)) {
        const createdUrl = pendingChildCreate.get(msg.id) ?? '';
        pendingChildCreate.delete(msg.id);
        if (typeof msg.result?.targetId === 'string') {
          try {
            currentProfile().onChildTargetCreated?.(callerId, msg.result.targetId, createdUrl);
          } catch { /* ignore */ }
        }
      }
      if (
        (msg.method === 'Target.targetCreated' || msg.method === 'Target.attachedToTarget') &&
        targetInfo
      ) {
        const tid = typeof targetInfo.targetId === 'string' ? targetInfo.targetId : undefined;
        const openerId = typeof targetInfo.openerId === 'string' && targetInfo.openerId ? targetInfo.openerId : undefined;
        if (tid && openerId) {
          try {
            currentProfile().onTargetInherited?.(tid, openerId, typeof targetInfo.url === 'string' ? targetInfo.url : undefined);
          } catch { /* ignore */ }
        }
      }
      if (msg.method === 'Target.attachedToTarget' && typeof params?.sessionId === 'string' && targetInfo) {
        const tid = typeof targetInfo.targetId === 'string' ? targetInfo.targetId : undefined;
        if (tid) sessionTargets.set(params.sessionId, tid);
        if (!visible(tid, targetInfo)) {
          hiddenSessions.add(params.sessionId);
          send(
            upstream,
            JSON.stringify({
              id: -1,
              method: 'Target.detachFromTarget',
              params: { sessionId: params.sessionId },
              ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
            }),
          );
          return;
        }
      }
      if (msg.id === -1) return;
      if (msg.method === 'Target.detachedFromTarget' && typeof params?.sessionId === 'string') {
        sessionTargets.delete(params.sessionId);
        if (hiddenSessions.delete(params.sessionId)) return;
      }
      if (!visible(targetId, targetInfo) || (msg.sessionId && hiddenSessions.has(msg.sessionId))) return;
      if (Array.isArray(msg.result?.targetInfos)) {
        msg.result.targetInfos = (msg.result.targetInfos as Record<string, unknown>[]).filter((info) =>
          visible(typeof info.targetId === 'string' ? info.targetId : undefined, info),
        );
        send(downstream, JSON.stringify(msg));
      } else {
        send(downstream, data, binary);
      }
    });

    upstream.once('open', () => {
      if (disconnected || socket.destroyed) return disconnect();
      wss.handleUpgrade(req, socket, head, (ws) => {
        downstream = ws;
        ws.on('error', disconnect);
        ws.once('close', disconnect);
        ws.on('message', (data, binary) => {
          const len = Buffer.isBuffer(data) ? data.length : Array.isArray(data) ? data.reduce((a, b) => a + b.length, 0) : data.byteLength;
          queuedBytes += len;
          if (queuedBytes > MAX_PAYLOAD) return disconnect();
          queue = queue
            .then(() => handleCommand(data, binary))
            .catch(disconnect)
            .finally(() => {
              queuedBytes -= len;
            });
        });
      });
    });

    return true;
  }

  return {
    handleUpgrade,
    lastCommand(profileId: string) {
      return lastCommands.get(profileId) ?? null;
    },
    disconnectProfile(profileId: string) {
      for (const [disc, pid] of [...connections.entries()]) {
        if (pid === profileId) disc();
      }
    },
    close() {
      closed = true;
      for (const disc of [...connections.keys()]) disc();
      connections.clear();
      wss.close();
    },
  };
}
