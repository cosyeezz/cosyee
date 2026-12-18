import type { Duplex } from 'node:stream';
import { EngineFault, fault, type Link } from '../../engine/contract.js';
import { readExact } from './io.js';
import {
  parseTunnelTarget, TUNNEL_ACK, TUNNEL_MAX_STREAMS, TUNNEL_OPEN_TIMEOUT_MS, TUNNEL_STREAM,
  type TunnelTarget,
} from './protocol.js';

export interface TunnelState {
  state: 'up' | 'down';
  reason?: string;
}

export interface TunnelHostOptions {
  /** 并发流上限，默认 256（不超过 Link 的 256）。 */
  maxStreams?: number;
  openTimeoutMs?: number;
  /** close() 时是否同时关闭底层 Link，默认不关闭（Link 的所有者负责）。 */
  closeLink?: boolean;
}

export interface TunnelHost {
  state(): TunnelState;
  /** 打开到指定 Namespace mihomo 的双工字节流；失败时抛 EngineFault。 */
  open(target: TunnelTarget, options?: { signal?: AbortSignal }): Promise<Duplex>;
  onState(cb: (state: TunnelState) => void): () => void;
  /** 终止所有在途流并解除监听；不保证关闭 Link。 */
  close(): void;
}

/**
 * 宿主侧通用流隧道：复用 Link 的多路字节流（64 KiB 窗口流控、半关闭、
 * reset 双向传播、单流与总量上限），在其上只增加白名单目标的 ack 确认、
 * 并发上限和断开语义（链路一旦不处于 open，所有流以错误结束）。
 */
export function createTunnelHost(link: Link, options: TunnelHostOptions = {}): TunnelHost {
  const maxStreams = options.maxStreams ?? TUNNEL_MAX_STREAMS;
  if (!Number.isInteger(maxStreams) || maxStreams < 1 || maxStreams > TUNNEL_MAX_STREAMS) {
    throw fault('INVALID_ARGUMENT', '隧道并发流上限无效');
  }
  const openTimeoutMs = options.openTimeoutMs ?? TUNNEL_OPEN_TIMEOUT_MS;
  if (!Number.isSafeInteger(openTimeoutMs) || openTimeoutMs < 1) throw fault('INVALID_ARGUMENT', '隧道打开超时参数无效');

  const active = new Set<Duplex>();
  const openingStreams = new Set<Duplex>();
  const listeners = new Set<(state: TunnelState) => void>();
  let opening = 0;
  let closed = false;
  let everOpened = link.state === 'open';

  const snapshot = (): TunnelState => {
    if (closed) return { state: 'down', reason: '隧道已关闭' };
    if (link.state === 'open') return { state: 'up' };
    if (link.state === 'closed' || everOpened) return { state: 'down', reason: '隧道已断开' };
    return { state: 'down', reason: '隧道未连接' };
  };
  let last = snapshot();

  const notify = (state: TunnelState) => {
    for (const cb of [...listeners]) {
      try {
        const result: unknown = cb(state);
        if (result instanceof Promise) void result.catch(() => {});
      } catch { /* 订阅者异常不能影响隧道 */ }
    }
  };
  const failActive = () => {
    const error = fault('TRANSPORT_LOST', last.reason ?? '隧道已断开', { retryable: true });
    for (const stream of [...active]) stream.destroy(error);
    active.clear();
  };
  const onLinkState = (state: Link['state']) => {
    if (state === 'open') everOpened = true;
    if (state !== 'open') failActive();
    const next = snapshot();
    if (next.state === last.state && next.reason === last.reason) return;
    last = next;
    notify(next);
  };
  const offState = link.state === 'closed' ? undefined : link.onState(onLinkState);
  // 初始就已经断开的链路也要同步一次，订阅者从第一次 onState 就能看到真实状态。

  const open = async (raw: TunnelTarget, o: { signal?: AbortSignal } = {}): Promise<Duplex> => {
    if (closed) throw fault('CANCELLED', '隧道已关闭');
    const target = parseTunnelTarget(raw);
    if (!target) throw fault('INVALID_ARGUMENT', '隧道目标只接受 namespaceId');
    if (o.signal?.aborted) throw fault('CANCELLED', '打开隧道流已取消');
    const now = snapshot();
    if (now.state !== 'up') throw fault('TRANSPORT_LOST', now.reason ?? '隧道已断开', { retryable: true });
    if (opening + active.size >= maxStreams) throw fault('RATE_LIMITED', '隧道并发流已达上限', { retryable: true });

    opening++;
    let stream: Duplex | undefined;
    let cancelled = false;
    const onAbort = () => {
      cancelled = true;
      if (stream && !stream.destroyed) stream.destroy(fault('CANCELLED', '打开隧道流已取消'));
    };
    o.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const pending = link.openStream(TUNNEL_STREAM, { namespaceId: target.namespaceId });
      // 取消发生在 openStream 尚未 resolve 时，等它返回后立即销毁，避免遗留流。
      pending.then(io => {
        stream ??= io;
        if ((cancelled || closed || o.signal?.aborted) && !io.destroyed) {
          io.destroy(fault('CANCELLED', closed ? '隧道已关闭' : '打开隧道流已取消'));
        }
      }, () => {});
      stream = await pending;
      if (closed) throw fault('CANCELLED', '隧道已关闭');
      if (cancelled || o.signal?.aborted) throw fault('CANCELLED', '打开隧道流已取消');
      openingStreams.add(stream);
      const ack = await readExact(stream, 1, { signal: o.signal, timeoutMs: openTimeoutMs });
      if (ack[0] !== TUNNEL_ACK) throw fault('TRANSPORT_LOST', '隧道确认帧无效');
      if (closed) throw fault('CANCELLED', '隧道已关闭');
      if (link.state !== 'open') throw fault('TRANSPORT_LOST', snapshot().reason ?? '隧道已断开', { retryable: true });
      openingStreams.delete(stream);
      active.add(stream);
      stream.once('close', () => { active.delete(stream!); });
      return stream;
    } catch (err) {
      if (stream) openingStreams.delete(stream);
      if (stream && !stream.destroyed) stream.destroy();
      if (err instanceof EngineFault) {
        if (closed && err.code === 'CANCELLED' && err.message !== '隧道已关闭') {
          throw fault('CANCELLED', '隧道已关闭');
        }
        throw err;
      }
      throw fault('TRANSPORT_LOST', '隧道打开失败', { cause: err, retryable: true });
    } finally {
      opening--;
      o.signal?.removeEventListener('abort', onAbort);
      if (cancelled && stream && !stream.destroyed) stream.destroy(fault('CANCELLED', '打开隧道流已取消'));
    }
  };

  return {
    state: () => snapshot(),
    open,
    onState(cb) {
      if (closed) return () => {};
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
    close() {
      if (closed) return;
      closed = true;
      offState?.();
      notify(snapshot());
      listeners.clear();
      for (const stream of [...openingStreams]) {
        if (!stream.destroyed) stream.destroy(fault('CANCELLED', '隧道已关闭'));
      }
      openingStreams.clear();
      for (const stream of [...active]) stream.destroy(fault('CANCELLED', '隧道已关闭'));
      active.clear();
      if (options.closeLink) link.close();
    },
  };
}
