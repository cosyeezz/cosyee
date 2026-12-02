// 前端流式语音识别客户端：通过 /api/stt/stream WebSocket 推 16kHz s16le PCM，接收 partial / definite / final / fallback。
// 每句话 / 每次听写对应一个独立会话，避免 8 秒无音频断连与跨轮串扰。

export interface SttStreamCallbacks {
  onReady?: (logid?: string) => void;
  onPartial?: (text: string, definiteText: string) => void;
  onDefinite?: (text: string, definiteText: string) => void;
  onFinal?: (text: string) => void;
  onFallback?: (reason: string, message: string) => void;
  onError?: (reason: string, message: string) => void;
}

export interface SttStreamSessionOptions {
  /** PCM 采样率（默认 16000） */
  rate?: number;
  /** 测试可注入自定义 WebSocket 工厂 */
  createWebSocket?: (url: string) => WebSocket;
}

export interface SttStreamSession {
  readonly active: boolean;
  sendPcm(pcm: Int16Array): void;
  end(): void;
  cancel(): void;
}

type ServerMsg =
  | { t: 'ready'; logid?: string }
  | { t: 'partial'; text: string; definiteText: string }
  | { t: 'definite'; text: string; definiteText: string }
  | { t: 'final'; text: string }
  | { t: 'canceled' }
  | { t: 'fallback'; reason: string; message: string }
  | { t: 'error'; reason: string; message: string };

export function buildSttWsUrl(): string {
  const proto = typeof location !== 'undefined' && location.protocol === 'https:' ? 'wss:' : 'ws:';
  const host = typeof location !== 'undefined' && location.host ? location.host : '127.0.0.1';
  return `${proto}//${host}/api/stt/stream`;
}

export function isSupported(): boolean {
  return typeof WebSocket !== 'undefined';
}

/** 创建并启动一条流式识别会话（自动发 start；建连前推入的音频会在 onopen 时按序冲刷） */
export function startSession(
  callbacks: SttStreamCallbacks,
  opts: SttStreamSessionOptions = {},
): SttStreamSession | null {
  const factory = opts.createWebSocket ?? (typeof WebSocket !== 'undefined' ? (u: string) => new WebSocket(u) : null);
  if (!factory) return null;

  let ws: WebSocket;
  try {
    ws = factory(buildSttWsUrl());
  } catch {
    return null;
  }
  ws.binaryType = 'arraybuffer';

  let closed = false;
  let ended = false;
  const outQueue: Array<string | ArrayBuffer> = [
    JSON.stringify({ t: 'start', ...(opts.rate ? { rate: opts.rate } : {}) }),
  ];

  const closeQuietly = () => {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  };

  const flushQueue = () => {
    if (closed || ws.readyState !== WebSocket.OPEN) return;
    const pending = outQueue.splice(0);
    for (const item of pending) {
      try {
        ws.send(item);
      } catch {
        break;
      }
    }
  };

  const sendRaw = (payload: string | ArrayBuffer) => {
    if (closed) return;
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(payload);
      } catch {
        /* onclose 会接管回退 */
      }
    } else if (ws.readyState === WebSocket.CONNECTING) {
      outQueue.push(payload);
    }
  };

  ws.onopen = () => {
    flushQueue();
  };

  ws.onmessage = (ev: MessageEvent) => {
    if (closed || typeof ev.data !== 'string') return;
    let msg: ServerMsg;
    try {
      msg = JSON.parse(ev.data) as ServerMsg;
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return;

    switch (msg.t) {
      case 'ready':
        callbacks.onReady?.(msg.logid);
        return;
      case 'partial':
        callbacks.onPartial?.(msg.text ?? '', msg.definiteText ?? '');
        return;
      case 'definite':
        callbacks.onDefinite?.(msg.text ?? '', msg.definiteText ?? '');
        return;
      case 'final':
        closed = true;
        closeQuietly();
        callbacks.onFinal?.(msg.text ?? '');
        return;
      case 'canceled':
        closed = true;
        closeQuietly();
        return;
      case 'fallback':
        closed = true;
        closeQuietly();
        callbacks.onFallback?.(msg.reason || 'fallback', msg.message || '流式识别不可用');
        return;
      case 'error':
        closed = true;
        closeQuietly();
        callbacks.onError?.(msg.reason || 'error', msg.message || '流式识别失败');
        return;
    }
  };

  ws.onerror = () => {
    // onclose 会紧随触发并通知 fallback
  };

  ws.onclose = () => {
    if (closed) return;
    closed = true;
    outQueue.length = 0;
    callbacks.onFallback?.('ws-closed', '流式识别连接已断开');
  };

  return {
    get active() {
      return !closed;
    },
    sendPcm(pcm: Int16Array) {
      if (closed || ended || pcm.length === 0) return;
      const buf = pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength) as ArrayBuffer;
      sendRaw(buf);
    },
    end() {
      if (closed || ended) return;
      ended = true;
      sendRaw(JSON.stringify({ t: 'end' }));
    },
    cancel() {
      if (closed) return;
      closed = true;
      outQueue.length = 0;
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ t: 'cancel' }));
        } catch {
          /* ignore */
        }
      }
      closeQuietly();
    },
  };
}
