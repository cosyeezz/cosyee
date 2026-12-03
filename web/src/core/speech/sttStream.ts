// 前端流式语音识别客户端：通过 /api/stt/stream WebSocket 推 16kHz s16le PCM，接收 partial / definite / flushed / final / fallback。
// 每句话 / 每次听写对应一个独立会话，避免 8 秒无音频断连与跨轮串扰。

export const MAX_STT_CONTEXT_CHARS = 800;

/**
 * 从最近对话轮次中提取最多 maxTurns 轮纯文本（按从新到旧排序，符合豆包 dialog_ctx 约定），总长截断至 maxChars。
 */
export function buildSttContext(
  turns: readonly { userText?: string; answer?: string }[],
  maxTurns = 3,
  maxChars = MAX_STT_CONTEXT_CHARS,
): string[] {
  if (!turns || turns.length === 0 || maxTurns <= 0 || maxChars <= 0) return [];
  const recent = turns.slice(-maxTurns);
  const out: string[] = [];
  let total = 0;
  for (let i = recent.length - 1; i >= 0 && total < maxChars; i--) {
    const turn = recent[i];
    if (!turn) continue;
    for (const raw of [turn.answer, turn.userText]) {
      if (total >= maxChars) break;
      if (typeof raw !== 'string') continue;
      const cleaned = raw.replace(/\s+/g, ' ').trim();
      if (!cleaned) continue;
      const remain = maxChars - total;
      const piece = cleaned.length > remain ? cleaned.slice(0, remain) : cleaned;
      out.push(piece);
      total += piece.length;
    }
  }
  return out;
}

/** 计算原始 Float32Array 音频帧缓冲的总时长（秒） */
export function chunksDurationSeconds(chunks: readonly Float32Array[], rate: number): number {
  if (!Number.isFinite(rate) || rate <= 0) return 0;
  let samples = 0;
  for (const c of chunks) samples += c.length;
  return samples / rate;
}

function serverFinalizeBudgetMs(audioSeconds: number): number {
  const secs = Number.isFinite(audioSeconds) && audioSeconds > 0 ? audioSeconds : 0;
  return Math.min(60_000, Math.max(10_000, Math.round(secs * 500 + 8_000)));
}

/** 收到服务端 flushed 后，等待 final 的时长（与服务端动态超时对齐并多留 3s 余量） */
export function computeSttFinalWaitMs(audioSeconds: number): number {
  return serverFinalizeBudgetMs(audioSeconds) + 3_000;
}

/** 调用 end() 后若迟迟未收到 flushed 的总上限兜底（音频时长相关 + 30s） */
export function computeSttEndCapMs(audioSeconds: number): number {
  return serverFinalizeBudgetMs(audioSeconds) + 30_000;
}

export interface SttStreamCallbacks {
  onReady?: (logid?: string) => void;
  onPartial?: (text: string, definiteText: string) => void;
  onDefinite?: (text: string, definiteText: string) => void;
  onFlushed?: () => void;
  onFinal?: (text: string) => void;
  onFallback?: (reason: string, message: string) => void;
  onError?: (reason: string, message: string) => void;
}

export interface SttStreamSessionOptions {
  /** PCM 采样率（默认 16000） */
  rate?: number;
  /** 最近对话上下文纯文本（按从新到旧） */
  context?: readonly string[];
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
  | { t: 'flushed' }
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
    JSON.stringify({
      t: 'start',
      ...(opts.rate ? { rate: opts.rate } : {}),
      ...(opts.context && opts.context.length > 0 ? { context: [...opts.context] } : {}),
    }),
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
      case 'flushed':
        callbacks.onFlushed?.();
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
