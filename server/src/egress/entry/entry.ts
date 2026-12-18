import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import {
  EngineFault, fault, type NamespaceNetwork, type VmHost, type VmStatus,
} from '../../engine/contract.js';
import { readExact } from './io.js';
import { validNamespaceId } from './protocol.js';
import type { TunnelHost } from './tunnel.js';

export type NamespaceEntryStatus = 'up' | 'down' | 'error';

export interface NamespaceEntryState {
  status: NamespaceEntryStatus;
  reason?: string;
}

export interface NamespaceEntryEvent {
  namespaceId: string;
  status: NamespaceEntryStatus;
  reason?: string;
}

export interface NamespaceEntry {
  readonly namespaceId: string;
  /** 带基本认证凭据的 HTTP 代理地址（CONNECT 与普通 HTTP）。 */
  readonly httpProxyUrl: string;
  /** 带用户名密码的 SOCKS5 代理地址。 */
  readonly socksUrl: string;
  state(): NamespaceEntryState;
  onState(cb: (state: NamespaceEntryState) => void): () => void;
  close(): Promise<void>;
}

export interface NamespaceEntriesOptions {
  tunnel?: TunnelHost;
  /** 每个入口的连接上限，默认 256，只允许调低。 */
  maxConnections?: number;
  /** 从接入到开始打开隧道的总时限，默认 10 秒。 */
  handshakeTimeoutMs?: number;
  /** 首次读取 VM 状态的时限，默认 10 秒。 */
  vmInitTimeoutMs?: number;
  /** 可选：VM 状态来源；非 running 时入口返回 502 / SOCKS 失败码。 */
  vm?: Pick<VmHost, 'status' | 'onState'>;
  /** 可选：Namespace 网络状态来源；非 ok 时入口返回 502 / SOCKS 失败码。 */
  network?: Pick<NamespaceNetwork, 'state' | 'onState'>;
  /** 可选：额外的不可用原因（返回 null/undefined 表示可用）。 */
  unavailable?: (namespaceId: string) => string | null | undefined;
  /** 可选：全局状态事件回调（事件不含凭据）。 */
  onState?: (event: NamespaceEntryEvent) => void;
}

export interface NamespaceEntries {
  /** 每个 Namespace 一个入口；重复调用复用同一个入口，直到 close 后才会重建。 */
  namespaceEntry(namespaceId: string): Promise<NamespaceEntry>;
  state(namespaceId: string): NamespaceEntryState | undefined;
  onState(cb: (event: NamespaceEntryEvent) => void): () => void;
  close(): Promise<void>;
}

interface EntryInternal {
  getHandle(): NamespaceEntry;
  refresh(): void;
  closeInternal(): Promise<void>;
}

const MAX_CONNECTIONS = 256;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const VM_INIT_TIMEOUT_MS = 10_000;
const MAX_HTTP_HEAD = 64 * 1024;
const SOCKS_REP_GENERAL_FAILURE = 0x01;
const SOCKS_REP_COMMAND_NOT_SUPPORTED = 0x07;
const SOCKS_REP_ADDRESS_NOT_SUPPORTED = 0x08;

function sameBytes(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

function basicAuth(header: string | undefined, user: Buffer, pass: Buffer): boolean {
  if (!header) return false;
  const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header.trim());
  if (!match) return false;
  let decoded: string;
  try { decoded = Buffer.from(match[1], 'base64').toString('utf8'); } catch { return false; }
  const colon = decoded.indexOf(':');
  if (colon < 0) return false;
  const u = Buffer.from(decoded.slice(0, colon), 'utf8');
  const p = Buffer.from(decoded.slice(colon + 1), 'utf8');
  const okUser = sameBytes(u, user);
  const okPass = sameBytes(p, pass);
  return okUser && okPass;
}

function socksAuth(username: Buffer, password: Buffer, user: Buffer, pass: Buffer): boolean {
  const okUser = sameBytes(username, user);
  const okPass = sameBytes(password, pass);
  return okUser && okPass;
}

function vmReason(status: VmStatus | undefined): string | undefined {
  if (!status) return '虚拟机未运行';
  switch (status.state) {
    case 'running': return undefined;
    case 'stopped':
    case 'missing': return '虚拟机未运行';
    case 'starting': return '虚拟机正在启动';
    case 'installing': return '虚拟机未安装';
    case 'unsupported': return '虚拟机不可用';
    default: return '虚拟机故障';
  }
}

function networkReason(state: string | undefined): string | undefined {
  if (state === 'ok') return undefined;
  switch (state) {
    case 'idle': return 'Namespace 已停止';
    case 'applying': return 'Namespace 正在切换出口';
    case 'blocked': return 'Namespace 没有可用节点';
    case 'fault': return 'Namespace 网关故障';
    default: return 'Namespace 不可用';
  }
}

function errorReason(error: unknown): string {
  if (error instanceof EngineFault) {
    switch (error.code) {
      case 'TRANSPORT_LOST': return error.message || '隧道已断开';
      case 'EGRESS_BLOCKED': return error.message || 'Namespace 网关不可用';
      case 'TIMEOUT': return '连接超时';
      case 'CANCELLED': return '请求已取消';
      case 'RATE_LIMITED': return '连接数已达上限';
      default: return error.message && error.message.length <= 80 ? error.message : '隧道连接失败';
    }
  }
  return '隧道连接失败';
}

// 入口允许半关闭。拒绝请求时写完应答就释放连接，不依赖客户端回送 FIN。
function rejectClient(socket: Socket, reply: Buffer): void {
  if (!socket.destroyed) socket.end(reply, () => socket.destroy());
}

function respond(socket: Socket, status: number, reason: string, message: string, extraHeaders = ''): void {
  if (socket.destroyed) return;
  const body = Buffer.from(message, 'utf8');
  const head = `HTTP/1.1 ${status} ${reason}\r\n` +
    `Content-Type: text/plain; charset=utf-8\r\n` +
    `Content-Length: ${body.length}\r\n` +
    `Connection: close\r\n${extraHeaders}\r\n`;
  rejectClient(socket, Buffer.concat([Buffer.from(head, 'latin1'), body]));
}

function socksReply(socket: Socket, code: number): void {
  rejectClient(socket, Buffer.from([0x05, code, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]));
}

/** 去掉入口本地凭据头，避免把本地入口随机凭据转发进 Namespace。 */
function stripProxyAuth(head: Buffer): Buffer {
  const lines = head.toString('latin1').split('\r\n');
  const kept = lines.filter(line => {
    const index = line.indexOf(':');
    return !(index > 0 && line.slice(0, index).trim().toLowerCase() === 'proxy-authorization');
  });
  return Buffer.from(kept.join('\r\n'), 'latin1');
}

/** 在暂停态 socket 上读到 \r\n\r\n 为止，保留多余字节供转发，不丢普通 HTTP 的正文。 */
function readHttpHead(socket: Socket, first: Buffer): Promise<{ head: Buffer; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let buf = first;
    let settled = false;
    const finish = (error?: Error, value?: { head: Buffer; rest: Buffer }) => {
      if (settled) return;
      settled = true;
      socket.off('readable', onReadable);
      socket.off('error', onError);
      socket.off('end', onClosed);
      socket.off('close', onClosed);
      if (error) reject(error);
      else resolve(value!);
    };
    const check = () => {
      const index = buf.indexOf('\r\n\r\n');
      if (index >= 0) {
        if (index + 4 > MAX_HTTP_HEAD) {
          finish(fault('INVALID_ARGUMENT', 'HTTP 代理请求头过长'));
          return true;
        }
        finish(undefined, { head: buf.subarray(0, index + 4), rest: buf.subarray(index + 4) });
        return true;
      }
      if (buf.length > MAX_HTTP_HEAD) {
        finish(fault('INVALID_ARGUMENT', 'HTTP 代理请求头过长'));
        return true;
      }
      return false;
    };
    const drain = () => {
      while (!settled) {
        // read() 不带长度：带头部但正文还没到齐时，指定 16 KiB 会让 read(n) 返回 null 卡住。
        const chunk = socket.read() as Buffer | string | null;
        if (chunk === null) return;
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (!data.length) continue;
        buf = buf.length ? Buffer.concat([buf, data]) : data;
        if (check()) return;
      }
    };
    const onReadable = () => drain();
    const onError = (err: Error) => finish(fault('TRANSPORT_LOST', '读取代理请求失败', { cause: err }));
    const onClosed = () => finish(fault('CANCELLED', '客户端已关闭连接'));
    socket.on('readable', onReadable);
    socket.on('error', onError);
    socket.once('end', onClosed);
    socket.once('close', onClosed);
    if (check()) return;
    drain();
  });
}

export function createNamespaceEntries(options: NamespaceEntriesOptions): NamespaceEntries {
  const maxConnections = options.maxConnections ?? MAX_CONNECTIONS;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
  const vmInitTimeoutMs = options.vmInitTimeoutMs ?? VM_INIT_TIMEOUT_MS;
  if (!Number.isInteger(maxConnections) || maxConnections < 1 || maxConnections > MAX_CONNECTIONS) {
    throw fault('INVALID_ARGUMENT', '入口连接上限无效');
  }
  for (const ms of [handshakeTimeoutMs, vmInitTimeoutMs]) {
    if (!Number.isInteger(ms) || ms < 1 || ms > 0x7fffffff) throw fault('INVALID_ARGUMENT', '入口超时参数无效');
  }
  const entries = new Map<string, Promise<EntryInternal>>();
  const entryStates = new Map<string, NamespaceEntryState>();
  const listeners = new Set<(event: NamespaceEntryEvent) => void>();
  const offs: Array<() => void> = [];
  let closed = false;
  let closeAllPromise: Promise<void> | undefined;
  let vmStatus: VmStatus | undefined;
  let vmInit: Promise<void> | undefined;
  let cancelVmInit: (() => void) | undefined;
  const managerClosed = () => fault('CANCELLED', '入口管理器已关闭');

  const emit = (event: NamespaceEntryEvent) => {
    for (const cb of [...listeners]) {
      try { cb(event); } catch { /* 订阅者异常不能影响代理 */ }
    }
    try { options.onState?.(event); } catch { /* 订阅者异常不能影响代理 */ }
  };

  const setEntryState = (namespaceId: string, next: NamespaceEntryState) => {
    entryStates.set(namespaceId, next);
  };

  const availability = (namespaceId: string): string | undefined => {
    if (closed) return '入口管理器已关闭';
    if (options.vm) {
      const reason = vmReason(vmStatus);
      if (reason) return reason;
    }
    if (options.network) {
      const reason = networkReason(options.network.state(namespaceId));
      if (reason) return reason;
    }
    if (!options.tunnel) return '隧道未连接';
    const tunnelState = options.tunnel.state();
    if (tunnelState.state !== 'up') return tunnelState.reason ?? '隧道已断开';
    const extra = options.unavailable?.(namespaceId);
    return extra || undefined;
  };

  const refreshAll = () => {
    for (const pending of entries.values()) {
      void pending.then(entry => entry.refresh()).catch(() => {});
    }
  };

  if (options.tunnel) {
    offs.push(options.tunnel.onState(() => refreshAll()));
  }
  if (options.vm) {
    offs.push(options.vm.onState(status => {
      vmStatus = status;
      refreshAll();
    }));
  }
  if (options.network) {
    offs.push(options.network.onState(namespaceId => {
      const pending = entries.get(namespaceId);
      if (pending) void pending.then(entry => entry.refresh()).catch(() => {});
    }));
  }

  async function initVm(vm: Pick<VmHost, 'status'>): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      cancelVmInit = () => reject(managerClosed());
      timer = setTimeout(() => reject(fault('TIMEOUT', '虚拟机状态初始化超时', { retryable: true })), vmInitTimeoutMs);
    });
    try {
      // status() 不支持取消。只采纳本次等待内的结果，且状态事件优先。
      const status = await Promise.race([
        Promise.resolve().then(() => closed ? undefined : vm.status()).catch((): VmStatus =>
          ({ kind: 'none', state: 'fault', reason: '虚拟机状态不可用' })),
        deadline,
      ]);
      vmStatus ??= status;
    } catch (err) {
      vmInit = undefined;
      throw err;
    } finally {
      clearTimeout(timer);
      cancelVmInit = undefined;
    }
  }

  async function createEntry(namespaceId: string, removeSelf: () => void): Promise<EntryInternal> {
    if (options.vm) await (vmInit ??= initVm(options.vm));
    if (closed) throw managerClosed();
    const user = Buffer.from('c' + randomBytes(18).toString('base64url'), 'utf8');
    const pass = Buffer.from(randomBytes(24).toString('base64url'), 'utf8');
    const sockets = new Set<Socket>();
    const tunnels = new Set<Duplex>();
    const stateListeners = new Set<(state: NamespaceEntryState) => void>();
    let current: NamespaceEntryState = { status: 'down', reason: '入口启动中' };
    let entryClosed = false;
    let closing: Promise<void> | undefined;

    const updateState = (next: NamespaceEntryState) => {
      if (current.status === next.status && current.reason === next.reason) return;
      current = next;
      setEntryState(namespaceId, { ...current });
      for (const cb of [...stateListeners]) {
        try { cb({ ...current }); } catch { /* 订阅者异常不能影响代理 */ }
      }
      emit({ namespaceId, ...(current.reason === undefined
        ? { status: current.status } : { status: current.status, reason: current.reason }) });
    };
    const refresh = () => {
      if (entryClosed) return;
      const reason = availability(namespaceId);
      updateState(reason ? { status: 'down', reason } : { status: 'up' });
    };
    const tunnelFailure = (err: unknown) => {
      // 关闭隧道会取消打开中的流和活动流，取消错误不能覆盖已知的不可用原因。
      const state = options.tunnel?.state();
      const down = state?.state === 'down';
      const reason = down ? state.reason ?? '隧道已断开' : errorReason(err);
      if (!entryClosed && !closed) updateState({ status: down ? 'down' : 'error', reason });
      return reason;
    };

    const server: Server = createServer({ allowHalfOpen: true }, socket => {
      if (closed || entryClosed) { socket.destroy(); return; }
      if (sockets.size >= maxConnections) { socket.destroy(); return; }
      sockets.add(socket);
      // 一条连接共用一个截止时间，分片和握手阶段切换都不续期。
      const handshakeTimer = setTimeout(() => socket.destroy(), handshakeTimeoutMs);
      handshakeTimer.unref();
      let openAbort: AbortController | undefined;
      let activeTunnel: Duplex | undefined;
      socket.on('error', () => {});
      socket.once('close', () => {
        clearTimeout(handshakeTimer);
        sockets.delete(socket);
        openAbort?.abort();
        if (activeTunnel && !activeTunnel.destroyed) activeTunnel.destroy();
      });
      const bridge = (tunnel: Duplex) => {
        activeTunnel = tunnel;
        tunnels.add(tunnel);
        tunnel.once('close', () => tunnels.delete(tunnel));
        tunnel.on('error', err => {
          tunnelFailure(err);
          if (!socket.destroyed) socket.destroy();
        });
        tunnel.pipe(socket);
        socket.pipe(tunnel);
      };
      const openTunnel = async (): Promise<Duplex | undefined> => {
        clearTimeout(handshakeTimer);
        if (socket.destroyed) return undefined;
        const tunnel = options.tunnel;
        if (!tunnel) return undefined;
        const ctrl = new AbortController();
        openAbort = ctrl;
        if (socket.destroyed) ctrl.abort();
        try {
          const stream = await tunnel.open({ namespaceId }, { signal: ctrl.signal });
          if (socket.destroyed) {
            stream.destroy();
            return undefined;
          }
          if (stream.errored) throw stream.errored;
          if (stream.destroyed) throw fault('TRANSPORT_LOST', '隧道已断开', { retryable: true });
          activeTunnel = stream;
          tunnels.add(stream);
          stream.once('close', () => tunnels.delete(stream));
          updateState({ status: 'up' });
          return stream;
        } catch (err) {
          if (socket.destroyed) return undefined;
          throw err;
        } finally {
          if (openAbort === ctrl) openAbort = undefined;
        }
      };
      const failHttp = (reason: string) => {
        respond(socket, 502, 'Bad Gateway', `代理入口不可用：${reason}`);
      };
      const failSocks = () => socksReply(socket, SOCKS_REP_GENERAL_FAILURE);

      const handleHttp = async (first: Buffer) => {
        const { head, rest } = await readHttpHead(socket, first);
        const lines = head.toString('latin1').split('\r\n');
        const [method, target, version] = (lines[0] ?? '').split(' ');
        if (!method || !target || !version || !/^HTTP\/1\.[01]$/.test(version)) {
          respond(socket, 400, 'Bad Request', '代理请求格式无效');
          return;
        }
        let authorization: string | undefined;
        for (const line of lines.slice(1)) {
          if (!line) break;
          const index = line.indexOf(':');
          if (index <= 0) continue;
          if (line.slice(0, index).trim().toLowerCase() === 'proxy-authorization') {
            authorization = line.slice(index + 1).trim();
          }
        }
        if (!basicAuth(authorization, user, pass)) {
          respond(socket, 407, 'Proxy Authentication Required', '代理凭据无效',
            'Proxy-Authenticate: Basic realm="cosyee-egress"\r\n');
          return;
        }
        const reason = availability(namespaceId);
        if (reason) {
          updateState({ status: 'down', reason });
          failHttp(reason);
          return;
        }
        let tunnel: Duplex | undefined;
        try {
          tunnel = await openTunnel();
        } catch (err) {
          failHttp(tunnelFailure(err));
          return;
        }
        if (!tunnel) return;
        // CONNECT 与普通 HTTP 都由 Namespace 内的 mihomo 应答；入口只做本地鉴权、
        // 剥离本地凭据头并把整条请求原样转给 mihomo（否则 mihomo 看不到请求行）。
        const forwarded = stripProxyAuth(head);
        tunnel.write(rest.length ? Buffer.concat([forwarded, rest]) : forwarded);
        bridge(tunnel);
      };

      const handleSocks = async () => {
        const countBuf = await readExact(socket, 1);
        const methods = countBuf[0] ? await readExact(socket, countBuf[0]) : Buffer.alloc(0);
        if (!methods.includes(0x02)) {
          rejectClient(socket, Buffer.from([0x05, 0xff]));
          return;
        }
        socket.write(Buffer.from([0x05, 0x02]));
        const authHead = await readExact(socket, 2);
        if (authHead[0] !== 0x01 || authHead[1] === 0) {
          rejectClient(socket, Buffer.from([0x01, 0x01]));
          return;
        }
        const username = await readExact(socket, authHead[1]);
        const plenBuf = await readExact(socket, 1);
        const password = plenBuf[0] ? await readExact(socket, plenBuf[0]) : Buffer.alloc(0);
        if (!socksAuth(username, password, user, pass)) {
          rejectClient(socket, Buffer.from([0x01, 0x01]));
          return;
        }
        socket.write(Buffer.from([0x01, 0x00]));
        const header = await readExact(socket, 4);
        if (header[0] !== 0x05 || header[2] !== 0x00) {
          failSocks();
          return;
        }
        const command = header[1]!;
        const atyp = header[3]!;
        let address: Buffer;
        if (atyp === 0x01) address = await readExact(socket, 4);
        else if (atyp === 0x04) address = await readExact(socket, 16);
        else if (atyp === 0x03) {
          const len = await readExact(socket, 1);
          if (len[0] === 0) { failSocks(); return; }
          address = Buffer.concat([len, await readExact(socket, len[0])]);
        } else {
          socksReply(socket, SOCKS_REP_ADDRESS_NOT_SUPPORTED);
          return;
        }
        const port = await readExact(socket, 2);
        if (command !== 0x01) {
          socksReply(socket, SOCKS_REP_COMMAND_NOT_SUPPORTED);
          return;
        }
        const frame = Buffer.concat([header, address, port]);
        const reason = availability(namespaceId);
        if (reason) {
          updateState({ status: 'down', reason });
          failSocks();
          return;
        }
        let tunnel: Duplex | undefined;
        try {
          tunnel = await openTunnel();
        } catch (err) {
          tunnelFailure(err);
          failSocks();
          return;
        }
        if (!tunnel) { failSocks(); return; }
        try {
          tunnel.write(Buffer.from([0x05, 0x01, 0x00]));
          const selected = await readExact(tunnel, 2, { timeoutMs: 10_000 });
          if (selected[0] !== 0x05 || selected[1] !== 0x00) {
            tunnel.destroy();
            failSocks();
            return;
          }
          tunnel.write(frame);
        } catch (err) {
          tunnel.destroy();
          tunnelFailure(err);
          failSocks();
          return;
        }
        bridge(tunnel);
      };

      void (async () => {
        try {
          const first = await readExact(socket, 1);
          if (first[0] === 0x05) await handleSocks();
          else if (first[0] >= 0x41 && first[0] <= 0x5a) await handleHttp(first);
          else socket.destroy();
        } catch {
          if (!socket.destroyed) socket.destroy();
        }
      })();
    });
    server.on('error', () => {
      if (!entryClosed) updateState({ status: 'down', reason: '入口监听故障' });
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(fault('ENGINE_UNAVAILABLE', '代理入口监听失败', { cause: err }));
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(0, '127.0.0.1');
    });
    const port = (server.address() as AddressInfo).port;
    const encodedUser = encodeURIComponent(user.toString('utf8'));
    const encodedPass = encodeURIComponent(pass.toString('utf8'));
    const httpProxyUrl = `http://${encodedUser}:${encodedPass}@127.0.0.1:${port}`;
    const socksUrl = `socks5://${encodedUser}:${encodedPass}@127.0.0.1:${port}`;
    const handle: NamespaceEntry = {
      namespaceId,
      httpProxyUrl,
      socksUrl,
      state: () => ({ ...current }),
      onState(cb) {
        if (entryClosed) return () => {};
        stateListeners.add(cb);
        return () => { stateListeners.delete(cb); };
      },
      close: () => closeInternal(),
    };

    const closeInternal = (): Promise<void> => closing ??= (async () => {
      if (entryClosed) return;
      entryClosed = true;
      current = { status: 'down', reason: '入口已关闭' };
      setEntryState(namespaceId, { ...current });
      for (const cb of [...stateListeners]) {
        try { cb({ ...current }); } catch { /* ignore */ }
      }
      emit({ namespaceId, status: 'down', reason: '入口已关闭' });
      stateListeners.clear();
      for (const socket of [...sockets]) socket.destroy();
      sockets.clear();
      for (const tunnel of [...tunnels]) {
        if (!tunnel.destroyed) tunnel.destroy(fault('CANCELLED', '入口已关闭'));
      }
      tunnels.clear();
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
      });
      removeSelf();
    })();

    const initialReason = availability(namespaceId);
    updateState(initialReason ? { status: 'down', reason: initialReason } : { status: 'up' });
    return {
      getHandle() {
        if (closed) throw managerClosed();
        if (entryClosed) throw fault('CANCELLED', '入口已关闭');
        return handle;
      },
      refresh, closeInternal,
    };
  }

  const namespaceEntry = (namespaceId: string): Promise<NamespaceEntry> => {
    if (!validNamespaceId(namespaceId)) return Promise.reject(fault('INVALID_ARGUMENT', 'Namespace 标识无效'));
    if (closed) return Promise.reject(managerClosed());
    const existing = entries.get(namespaceId);
    if (existing) return existing.then(entry => entry.getHandle());
    let created!: Promise<EntryInternal>;
    created = createEntry(namespaceId, () => {
      if (entries.get(namespaceId) === created) entries.delete(namespaceId);
      if (entryStates.get(namespaceId)?.reason === '入口已关闭') entryStates.delete(namespaceId);
    }).catch(err => {
      if (entries.get(namespaceId) === created) {
        entries.delete(namespaceId);
        entryStates.delete(namespaceId);
      }
      throw err;
    });
    entries.set(namespaceId, created);
    return created.then(entry => entry.getHandle());
  };

  return {
    namespaceEntry,
    state: namespaceId => {
      const state = entryStates.get(namespaceId);
      return state ? { ...state } : undefined;
    },
    onState(cb) {
      if (closed) return () => {};
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
    close() {
      if (closeAllPromise) return closeAllPromise;
      closed = true;
      cancelVmInit?.();
      closeAllPromise = (async () => {
        for (const off of offs.splice(0)) off();
        const pending = [...entries.values()];
        entries.clear();
        const settled = await Promise.allSettled(pending);
        await Promise.allSettled(settled.map(result => {
          if (result.status === 'fulfilled') return result.value.closeInternal();
          return undefined;
        }));
        entryStates.clear();
        listeners.clear();
      })();
      return closeAllPromise;
    },
  };
}
