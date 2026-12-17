// 本机回环 CDP 中转：AI（agent-browser）的所有浏览器指令都经此转发到真实 Chrome。
// 路径：/api/browser/cdp/<token>/<profileId>/<main|callerId>
// 职责：补按压力度 force=0.5、拦截用户操作期间的 Input.*（放行松开）、拦截危险生命周期命令与保活目标、
// 短路有界面模式下的视口/UA 覆盖、代理新目标使用后台标签、用户入口新建标签落主窗、记录最近指令供 AI 状态与空闲计时。
import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';

const MAX_PAYLOAD = 64 * 1024 * 1024;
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
  mousePressed?: boolean;
  targetId?: string;
  at: number;
}

export interface RelayProfileView {
  wsUrl: string | null;
  headless: boolean;
  keepaliveTargetId: string | null;
  /** 指定页签是否正被用户暂停（按页签暂停，不影响其他页签） */
  isPaused?: (targetId: string) => boolean;
  canSeeTarget?: (callerId: string, targetId: string, info?: Record<string, unknown>) => boolean;
  beforeChildCreate?: () => Promise<void>;
  beforeMainCreate?: (params: Record<string, unknown>) => Promise<void> | void;
  onChildTargetCreated?: (callerId: string, targetId: string, url?: string) => void;
  /** 收到 Target.targetCreated / Target.attachedToTarget 时同步登记已见过与弹窗继承归属 */
  onTargetSeen?: (targetId: string, openerId?: string, url?: string) => void;
  /** 每条带 targetId 的命令更新该调用方的当前页（纯内存查表） */
  onCommandTarget?: (callerId: string, targetId: string) => void;
  /** AI 即将向网页发送输入前/回包后调用：临时放行网页接管遮罩，避免挡住 AI 自己的 CDP 输入 */
  beforeAiInput?: (callerId: string, targetId: string, method: string, inputType?: string) => Promise<void> | void;
  afterAiInput?: (callerId: string, targetId: string, method: string, inputType?: string) => void;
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
  /** 指定调用方在某身份下是否有活跃的中转连接（agent-browser 守护进程在线） */
  hasCaller(profileId: string, callerId: string): boolean;
  /** 移交前封住指定 targetId 并等待在途命令排空（最多 timeoutMs，默认 2 秒）；返回解除封锁函数 */
  sealTarget(profileId: string, targetId: string, timeoutMs?: number): Promise<() => void>;
  /** 归属切换后：向原主人连接合成 detached + targetDestroyed 并从 Chrome 侧 detach，向新主人连接合成 targetCreated */
  notifyTransfer(profileId: string, targetInfo: Record<string, unknown>, fromCaller: string, toCaller: string): Promise<void>;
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
  interface ConnRecord {
    profileId: string;
    callerId: string;
    sessionTargets: Map<string, string>;
    hiddenSessions: Set<string>;
    disconnect: () => void;
    detach: (sessionId: string) => Promise<void>;
    rejectPending: (targetId: string) => void;
    emitDownstream: (msg: Record<string, unknown>) => void;
    hasPending: (targetId: string) => boolean;
  }

  const connections = new Map<() => void, ConnRecord>();
  const sealedTargets = new Map<string, number>(); // key = `${profileId}\0${targetId}` -> refcount
  let internalCmdId = -2;
  const lastCommands = new Map<string, RelayCommandObservation>();
  const mainCreateQueues = new Map<string, Promise<void>>();
  let closed = false;

  const sealKey = (profileId: string, targetId: string): string => `${profileId}\0${targetId}`;
  const isSealed = (profileId: string, targetId: string): boolean => (sealedTargets.get(sealKey(profileId, targetId)) ?? 0) > 0;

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
    const pending = new Map<number, { targetId: string; sessionId?: string }>();
    const discarded = new Set<number>();
    const internalReplies = new Map<number, (error?: string) => void>();
    const sessionParents = new Map<string, string>();
    const pendingChildCreate = new Map<number, string>();
    const pendingInputReleases = new Map<number, () => void>();
    const hiddenSessions = new Set<string>();
    let queue = Promise.resolve();
    let queuedBytes = 0;
    let disconnected = false;

    const disconnect = (): void => {
      if (disconnected) return;
      disconnected = true;
      connections.delete(disconnect);
      for (const settle of internalReplies.values()) settle();
      for (const release of [...pendingInputReleases.values()]) release();
      pendingInputReleases.clear();
      if (upstream.readyState !== WebSocket.CLOSED) upstream.terminate();
      if (downstream) downstream.terminate();
      else rejectSocket(socket, '503 Service Unavailable');
    };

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

    connections.set(disconnect, {
      profileId,
      callerId,
      sessionTargets,
      hiddenSessions,
      disconnect,
      detach: (sessionId) => new Promise<void>((resolve, reject) => {
        const id = internalCmdId--;
        const settle = (error?: string): void => {
          clearTimeout(timer);
          internalReplies.delete(id);
          if (error && !/session with given id not found/i.test(error)) reject(new Error(error));
          else resolve();
        };
        const timer = setTimeout(() => settle('Chrome detach timed out'), 2_000);
        internalReplies.set(id, settle);
        const parent = sessionParents.get(sessionId);
        send(upstream, JSON.stringify({
          id, method: 'Target.detachFromTarget', params: { sessionId },
          ...(parent ? { sessionId: parent } : {}),
        }));
      }),
      rejectPending: (targetId) => {
        for (const [id, cmd] of pending) {
          if (cmd.targetId !== targetId) continue;
          reply({ id, sessionId: cmd.sessionId }, 'Target was transferred');
          pending.delete(id);
          discarded.add(id);
          const release = pendingInputReleases.get(id);
          if (release) {
            pendingInputReleases.delete(id);
            release();
          }
        }
      },
      emitDownstream: (m) => send(downstream, JSON.stringify(m)),
      hasPending: (targetId) => [...pending.values()].some((cmd) => cmd.targetId === targetId),
    });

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
      const targetId = typeof params.targetId === 'string' ? params.targetId : msg.sessionId ? sessionTargets.get(msg.sessionId) : undefined;
      const obs: RelayCommandObservation = {
        profileId,
        callerId,
        method,
        ...(method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed' ? { mousePressed: true } : {}),
        ...(targetId ? { targetId } : {}),
        at: Date.now(),
      };
      if (targetId && isSealed(profileId, targetId) && method !== 'Target.detachFromTarget') {
        return reply(msg, 'Target is being transferred');
      }
      if (!visible(targetId) || (msg.sessionId && hiddenSessions.has(msg.sessionId))) {
        return reply(msg, 'Target is unavailable');
      }
      if (method === 'Target.sendMessageToTarget') {
        return reply(msg, 'Use flattened CDP sessions');
      }
      if (method === 'Browser.close' || method === 'Browser.crash') {
        return reply(msg, 'Browser lifecycle is managed by the server');
      }
      const isPauseBlocked =
        (method.startsWith('Input.') &&
          !(method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') &&
          !(method === 'Input.dispatchKeyEvent' && params.type === 'keyUp') &&
          !(method === 'Input.dispatchTouchEvent' && (params.type === 'touchEnd' || params.type === 'touchCancel'))) ||
        method === 'Page.navigate' ||
        method === 'Page.reload' ||
        method === 'Page.navigateToHistoryEntry' ||
        method === 'Target.closeTarget';
      if (targetId && isPauseBlocked && cur.isPaused?.(targetId)) {
        return reply(msg, 'The user is operating the browser');
      }
      lastCommands.set(profileId, obs);
      opts.onCommand?.(obs);
      if (targetId) cur.onCommandTarget?.(callerId, targetId);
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
          if (cur.beforeChildCreate) {
            try {
              await cur.beforeChildCreate();
            } catch {
              return reply(msg, 'Failed to prepare browser window');
            }
          }
          // 普通标签不接受独立窗口的位置、尺寸和状态参数。
          for (const key of ['left', 'top', 'width', 'height', 'windowState']) delete params[key];
          Object.assign(params, { newWindow: false, background: true });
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
      if (targetId && typeof msg.id === 'number') pending.set(msg.id, { targetId, sessionId: msg.sessionId });
      let releaseInput: (() => void) | undefined;
      if (targetId && method.startsWith('Input.') && cur.beforeAiInput) {
        const inputType = typeof params.type === 'string' ? params.type : undefined;
        try {
          await cur.beforeAiInput(callerId, targetId, method, inputType);
        } catch { /* 遮罩放行失败不应拦住 AI 输入 */ }
        releaseInput = () => {
          try { cur.afterAiInput?.(callerId, targetId, method, inputType); } catch { /* ignore */ }
        };
      }
      if (releaseInput) {
        if (typeof msg.id === 'number') pendingInputReleases.set(msg.id, releaseInput);
        else releaseInput();
      }
      send(upstream, JSON.stringify(msg), binary);
    };

    upstream.on('message', (data, binary) => {
      if (!downstream || disconnected) return;
      let msg: {
        id?: number;
        method?: string;
        sessionId?: string;
        params?: Record<string, unknown>;
        result?: Record<string, unknown>;
        error?: { message?: string };
      };
      try {
        msg = JSON.parse(String(data)) as typeof msg;
      } catch {
        disconnect();
        return;
      }
      if (typeof msg.id === 'number') {
        if (msg.id < 0) {
          internalReplies.get(msg.id)?.(msg.error?.message);
          return;
        }
        pending.delete(msg.id);
        const releaseInput = pendingInputReleases.get(msg.id);
        if (releaseInput) {
          pendingInputReleases.delete(msg.id);
          releaseInput();
        }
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
        if (typeof msg.result?.sessionId === 'string') {
          const sid = msg.result.sessionId;
          if (discarded.has(msg.id) || !visible(attached)) {
            hiddenSessions.add(sid);
            send(upstream, JSON.stringify({ id: internalCmdId--, method: 'Target.detachFromTarget', params: { sessionId: sid } }));
          } else {
            sessionTargets.set(sid, attached);
          }
        }
      }
      if (typeof msg.id === 'number' && discarded.delete(msg.id)) return;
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
        if (tid && (targetInfo.type === undefined || targetInfo.type === 'page')) {
          try {
            currentProfile().onTargetSeen?.(tid, openerId, typeof targetInfo.url === 'string' ? targetInfo.url : undefined);
          } catch { /* ignore */ }
        }
      }
      if (msg.method === 'Target.attachedToTarget' && typeof params?.sessionId === 'string' && targetInfo) {
        const tid = typeof targetInfo.targetId === 'string' ? targetInfo.targetId : undefined;
        if (tid) sessionTargets.set(params.sessionId, tid);
        if (msg.sessionId) sessionParents.set(params.sessionId, msg.sessionId);
        if (!visible(tid, targetInfo)) {
          hiddenSessions.add(params.sessionId);
          send(
            upstream,
            JSON.stringify({
              id: internalCmdId--,
              method: 'Target.detachFromTarget',
              params: { sessionId: params.sessionId },
              ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
            }),
          );
          return;
        }
      }
      if (msg.method === 'Target.detachedFromTarget' && typeof params?.sessionId === 'string') {
        sessionTargets.delete(params.sessionId);
        sessionParents.delete(params.sessionId);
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
    hasCaller(profileId: string, callerId: string) {
      for (const c of connections.values()) {
        if (c.profileId === profileId && c.callerId === callerId) return true;
      }
      return false;
    },
    async sealTarget(profileId: string, targetId: string, timeoutMs = 2_000) {
      const key = sealKey(profileId, targetId);
      sealedTargets.set(key, (sealedTargets.get(key) ?? 0) + 1);
      let released = false;
      const unseal = (): void => {
        if (released) return;
        released = true;
        const n = (sealedTargets.get(key) ?? 1) - 1;
        if (n <= 0) sealedTargets.delete(key);
        else sealedTargets.set(key, n);
      };
      const deadline = Date.now() + timeoutMs;
      while ([...connections.values()].some((c) => c.profileId === profileId && c.hasPending(targetId))) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(10, remaining)));
      }
      // 先唤醒可能阻塞在旧指令上的守护进程，之后的 tab / close 才能执行。
      for (const c of connections.values()) {
        if (c.profileId === profileId) c.rejectPending(targetId);
      }
      return unseal;
    },
    async notifyTransfer(profileId: string, targetInfo: Record<string, unknown>, fromCaller: string, toCaller: string) {
      const tid = typeof targetInfo.targetId === 'string' ? targetInfo.targetId : '';
      if (!tid) return;
      const detaches: Promise<void>[] = [];
      for (const c of connections.values()) {
        if (c.profileId !== profileId || c.callerId !== fromCaller) continue;
        c.rejectPending(tid);
        for (const [sid, mappedTid] of [...c.sessionTargets.entries()]) {
          if (mappedTid !== tid) continue;
          c.sessionTargets.delete(sid);
          c.hiddenSessions.add(sid);
          c.emitDownstream({ method: 'Target.detachedFromTarget', params: { sessionId: sid, targetId: tid } });
          detaches.push(c.detach(sid));
        }
        c.emitDownstream({ method: 'Target.targetDestroyed', params: { targetId: tid } });
      }
      await Promise.all(detaches);
      for (const c of connections.values()) {
        if (c.profileId !== profileId || c.callerId !== toCaller) continue;
        c.emitDownstream({ method: 'Target.targetCreated', params: { targetInfo } });
      }
    },
    disconnectProfile(profileId: string) {
      for (const [disc, rec] of [...connections.entries()]) {
        if (rec.profileId === profileId) disc();
      }
    },
    close() {
      closed = true;
      for (const disc of [...connections.keys()]) disc();
      connections.clear();
      sealedTargets.clear();
      wss.close();
    },
  };
}
