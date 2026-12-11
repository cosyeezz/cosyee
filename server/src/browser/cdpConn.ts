// 浏览器级常驻 CDP 连接：使用 flatten 会话，不调用 Runtime.enable（Runtime.evaluate 不需要它）。
import { WebSocket } from 'ws';

const MAX_PAYLOAD = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const CONNECT_TIMEOUT_MS = 5_000;

export type CdpEventHandler = (params: Record<string, unknown>, sessionId?: string) => void;

interface PendingReq {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class CdpConn {
  private nextId = 1;
  private pending = new Map<number, PendingReq>();
  private listeners = new Map<string, Set<CdpEventHandler>>();
  private closeListeners = new Set<() => void>();
  private closed = false;

  constructor(private readonly ws: WebSocket) {
    ws.on('message', (data) => this.onMessage(data));
    ws.on('close', () => this.handleClose('CDP 连接已关闭'));
    ws.on('error', (err) => this.handleClose(`CDP 连接出错：${err.message}`));
  }

  static connect(wsUrl: string, timeoutMs = CONNECT_TIMEOUT_MS): Promise<CdpConn> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(wsUrl, {
        perMessageDeflate: false,
        maxPayload: MAX_PAYLOAD,
        handshakeTimeout: timeoutMs,
        followRedirects: false,
      });
      const done = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const timer = setTimeout(() => {
        done(() => {
          ws.removeAllListeners();
          ws.on('error', () => { /* ignore */ });
          ws.terminate();
          reject(new Error('CDP 连接超时'));
        });
      }, timeoutMs);
      ws.once('open', () => {
        done(() => {
          ws.removeAllListeners('error');
          ws.removeAllListeners('close');
          resolve(new CdpConn(ws));
        });
      });
      ws.once('error', (err) => {
        done(() => {
          ws.removeAllListeners();
          ws.on('error', () => { /* ignore */ });
          ws.terminate();
          reject(err);
        });
      });
      ws.once('close', () => {
        done(() => {
          ws.removeAllListeners();
          reject(new Error('CDP 握手未完成连接已关闭'));
        });
      });
    });
  }

  isOpen(): boolean {
    return !this.closed && this.ws.readyState === WebSocket.OPEN;
  }

  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<T> {
    if (!this.isOpen()) {
      return Promise.reject(new Error('CDP 连接未打开'));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 调用超时：${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: resolve as (v: Record<string, unknown>) => void,
        reject,
        timer,
      });
      const payload: Record<string, unknown> = { id, method };
      if (params && Object.keys(params).length > 0) payload.params = params;
      if (sessionId) payload.sessionId = sessionId;
      this.ws.send(JSON.stringify(payload), (err) => {
        if (!err) return;
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        clearTimeout(p.timer);
        p.reject(err);
      });
    });
  }

  on(method: string, cb: CdpEventHandler): () => void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
      if (set && set.size === 0) this.listeners.delete(method);
    };
  }

  onClose(cb: () => void): () => void {
    this.closeListeners.add(cb);
    return () => {
      this.closeListeners.delete(cb);
    };
  }

  close(): void {
    if (this.closed) return;
    this.handleClose('CDP 连接已主动关闭');
    this.ws.removeAllListeners();
    this.ws.on('error', () => { /* ignore */ });
    if (this.ws.readyState === WebSocket.OPEN) this.ws.close();
    else this.ws.terminate();
  }

  private onMessage(data: unknown): void {
    let msg: {
      id?: unknown;
      method?: unknown;
      params?: Record<string, unknown>;
      sessionId?: unknown;
      result?: Record<string, unknown>;
      error?: { message?: unknown; code?: unknown };
    };
    try {
      msg = JSON.parse(String(data)) as typeof msg;
    } catch {
      return;
    }
    if (typeof msg.id === 'number') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) {
        const text = typeof msg.error.message === 'string' && msg.error.message ? msg.error.message : 'CDP 命令失败';
        p.reject(new Error(text));
      } else {
        p.resolve(msg.result ?? {});
      }
      return;
    }
    if (typeof msg.method === 'string') {
      const set = this.listeners.get(msg.method);
      if (!set || set.size === 0) return;
      const params = msg.params ?? {};
      const sid = typeof msg.sessionId === 'string' ? msg.sessionId : undefined;
      for (const cb of [...set]) {
        try {
          cb(params, sid);
        } catch { /* 单个事件监听异常不影响其他监听者 */ }
      }
    }
  }

  private handleClose(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    const err = new Error(reason);
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
    for (const cb of [...this.closeListeners]) {
      try {
        cb();
      } catch { /* ignore */ }
    }
  }
}
