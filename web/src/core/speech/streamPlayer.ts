// 通话模式流式 PCM 朗读播放器：
// - 通过 /api/tts/stream WebSocket 把回答文字增量推给服务端（豆包双向流式 TTS）；
// - 服务端流式返回「4 字节 uint32 小端 seq 头 + 24kHz 单声道 s16le 原始 PCM」二进制帧，
//   这里按当前 activeTurnSeq 过滤归属后用 WebAudio 按块无缝排队播放；
// - 支持瞬时打断（barge-in）：立即停止所有已排队的 AudioBufferSourceNode 并通知服务端 CancelSession；
// - 云端不可用或连接失败时通过 onFallback 通知调用方回退到 player.enqueue 按句合成。

export interface StreamSpeakState {
  /** 是否正处于流式朗读中（含等待首包与播放音频期间） */
  active: boolean;
  /** 是否已开始播放音频 */
  playing: boolean;
  /** 当前流式朗读的块 key */
  turnId: string | null;
}

export interface StartTurnOptions {
  sectionId?: string;
  onFallback?: (reason: string, message: string) => void;
  onError?: (reason: string, message: string) => void;
}

/** 服务端二进制 PCM 帧头字节数：4 字节 uint32 小端 turn 序号（seq） */
export const PCM_FRAME_HEADER_BYTES = 4;

type ServerCtrlMsg =
  | { t: 'ready'; turnId: string; seq?: number; sampleRate?: number; format?: string; logid?: string }
  | { t: 'done'; turnId: string }
  | { t: 'canceled'; turnId?: string }
  | { t: 'fallback'; turnId: string; reason: string; message: string }
  | { t: 'error'; turnId?: string; reason: string; message: string };

const DEFAULT_SAMPLE_RATE = 24000;
/** 起始调度提前量（秒），避免首块紧贴 currentTime 导致破音 */
const SCHEDULE_LEAD_SEC = 0.015;

let state: StreamSpeakState = { active: false, playing: false, turnId: null };
const listeners = new Set<() => void>();

let audioCtx: AudioContext | null = null;
let sampleRate = DEFAULT_SAMPLE_RATE;
let nextPlayTime = 0;
let carryByte: number | null = null;
const activeSources = new Set<AudioBufferSourceNode>();

let ws: WebSocket | null = null;
let outQueue: string[] = [];
let activeTurnId: string | null = null;
let turnSeqCounter = 0;
let activeTurnSeq = 0;
let serverDone = false;
let receivedAudio = false;
let activeCallbacks: { onFallback?: (reason: string, message: string) => void; onError?: (reason: string, message: string) => void } | null = null;

function setState(next: StreamSpeakState): void {
  if (state.active === next.active && state.playing === next.playing && state.turnId === next.turnId) return;
  state = next;
  listeners.forEach((fn) => fn());
}

export const subscribe = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

export const getState = (): StreamSpeakState => state;
export const isBusy = (): boolean => state.active;

function getAudioContextCtor(): typeof AudioContext | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
}

/** 当前运行环境是否支持 WebSocket + WebAudio 流式 PCM 播放 */
export function isSupported(): boolean {
  return typeof WebSocket !== 'undefined' && getAudioContextCtor() !== undefined;
}

function ensureAudioContext(): AudioContext | null {
  const Ctor = getAudioContextCtor();
  if (!Ctor) return null;
  if (!audioCtx || audioCtx.state === 'closed') {
    audioCtx = new Ctor();
  }
  if (audioCtx.state === 'suspended') {
    void audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

/** 在用户手势中调用以解锁 AudioContext */
export function unlock(): void {
  ensureAudioContext();
}

function stopAudioNodes(): void {
  for (const src of activeSources) {
    src.onended = null;
    try {
      src.stop();
    } catch {
      /* already stopped */
    }
    try {
      src.disconnect();
    } catch {
      /* ignore */
    }
  }
  activeSources.clear();
  nextPlayTime = 0;
  carryByte = null;
}

function checkDrained(): void {
  if (serverDone && activeSources.size === 0) {
    activeTurnId = null;
    activeTurnSeq = 0;
    activeCallbacks = null;
    serverDone = false;
    receivedAudio = false;
    nextPlayTime = 0;
    carryByte = null;
    setState({ active: false, playing: false, turnId: null });
  }
}

/** 把一段 24kHz 单声道 s16le 原始 PCM 块解码并无缝排队到 WebAudio */
export function enqueuePcmChunk(raw: ArrayBuffer | Uint8Array): void {
  const ctx = ensureAudioContext();
  if (!ctx) return;

  const incoming = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (incoming.byteLength === 0) return;

  let bytes: Uint8Array;
  if (carryByte !== null) {
    bytes = new Uint8Array(1 + incoming.byteLength);
    bytes[0] = carryByte;
    bytes.set(incoming, 1);
    carryByte = null;
  } else {
    bytes = incoming;
  }

  if (bytes.byteLength % 2 === 1) {
    carryByte = bytes[bytes.byteLength - 1]!;
    bytes = bytes.subarray(0, bytes.byteLength - 1);
  }
  const frames = bytes.byteLength >> 1;
  if (frames === 0) return;

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const float32 = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    float32[i] = dv.getInt16(i * 2, true) / 32768;
  }

  const audioBuf = ctx.createBuffer(1, frames, sampleRate);
  audioBuf.getChannelData(0).set(float32);

  const src = ctx.createBufferSource();
  src.buffer = audioBuf;
  src.connect(ctx.destination);

  const now = ctx.currentTime;
  const startAt = Math.max(now + SCHEDULE_LEAD_SEC, nextPlayTime);
  nextPlayTime = startAt + audioBuf.duration;

  activeSources.add(src);
  src.onended = () => {
    activeSources.delete(src);
    checkDrained();
  };
  src.start(startAt);
}

function buildWsUrl(): string {
  const proto = typeof location !== 'undefined' && location.protocol === 'https:' ? 'wss:' : 'ws:';
  const host = typeof location !== 'undefined' && location.host ? location.host : '127.0.0.1';
  return `${proto}//${host}/api/tts/stream`;
}

function triggerFallback(reason: string, message: string): void {
  const cb = activeCallbacks?.onFallback;
  stopAudioNodes();
  activeTurnId = null;
  activeTurnSeq = 0;
  activeCallbacks = null;
  serverDone = false;
  receivedAudio = false;
  setState({ active: false, playing: false, turnId: null });
  cb?.(reason, message);
}

function handleBinaryFrame(buf: ArrayBuffer): void {
  if (!activeTurnId || activeTurnSeq === 0) return;
  if (buf.byteLength < PCM_FRAME_HEADER_BYTES) return;
  const dv = new DataView(buf);
  const frameSeq = dv.getUint32(0, true);
  if (frameSeq !== activeTurnSeq) return;
  const payload = new Uint8Array(buf, PCM_FRAME_HEADER_BYTES);
  if (payload.byteLength === 0) return;
  receivedAudio = true;
  if (!state.playing) {
    setState({ active: true, playing: true, turnId: activeTurnId });
  }
  enqueuePcmChunk(payload);
}

function handleServerControl(msg: ServerCtrlMsg): void {
  switch (msg.t) {
    case 'ready':
      if (msg.turnId !== activeTurnId) return;
      if (typeof msg.seq === 'number' && msg.seq !== activeTurnSeq) return;
      if (typeof msg.sampleRate === 'number' && msg.sampleRate > 0) {
        sampleRate = msg.sampleRate;
      }
      return;

    case 'done':
      if (msg.turnId !== activeTurnId) return;
      serverDone = true;
      checkDrained();
      return;

    case 'canceled':
      return;

    case 'fallback':
      if (msg.turnId !== activeTurnId) return;
      if (!receivedAudio) {
        triggerFallback(msg.reason, msg.message);
      } else {
        const onErr = activeCallbacks?.onError;
        stopAudioNodes();
        activeTurnId = null;
        activeTurnSeq = 0;
        activeCallbacks = null;
        serverDone = false;
        receivedAudio = false;
        setState({ active: false, playing: false, turnId: null });
        onErr?.(msg.reason, msg.message);
      }
      return;

    case 'error':
      if (msg.turnId && msg.turnId !== activeTurnId) return;
      if (!receivedAudio) {
        triggerFallback(msg.reason, msg.message);
      } else {
        const onErr = activeCallbacks?.onError;
        stopAudioNodes();
        activeTurnId = null;
        activeTurnSeq = 0;
        activeCallbacks = null;
        serverDone = false;
        receivedAudio = false;
        setState({ active: false, playing: false, turnId: null });
        onErr?.(msg.reason, msg.message);
      }
      return;
  }
}

function ensureSocket(): WebSocket | null {
  if (typeof WebSocket === 'undefined') return null;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return ws;
  }

  let sock: WebSocket;
  try {
    sock = new WebSocket(buildWsUrl());
  } catch {
    return null;
  }
  sock.binaryType = 'arraybuffer';
  ws = sock;

  sock.onopen = () => {
    if (ws !== sock) return;
    const pending = outQueue.splice(0);
    for (const raw of pending) {
      try {
        sock.send(raw);
      } catch {
        break;
      }
    }
  };

  sock.onmessage = (ev: MessageEvent) => {
    if (ws !== sock) return;
    if (typeof ev.data === 'string') {
      try {
        const msg = JSON.parse(ev.data) as ServerCtrlMsg;
        if (msg && typeof msg === 'object' && typeof msg.t === 'string') {
          handleServerControl(msg);
        }
      } catch {
        /* ignore bad json */
      }
      return;
    }
    if (!activeTurnId) return;
    if (ev.data instanceof ArrayBuffer) {
      handleBinaryFrame(ev.data);
    } else if (typeof Blob !== 'undefined' && ev.data instanceof Blob) {
      const turnForBlob = activeTurnId;
      const seqForBlob = activeTurnSeq;
      void ev.data.arrayBuffer().then((buf) => {
        if (ws !== sock || activeTurnId !== turnForBlob || activeTurnSeq !== seqForBlob) return;
        handleBinaryFrame(buf);
      });
    }
  };

  sock.onerror = () => {
    if (ws !== sock) return;
    // onclose 会紧随触发；这里仅清理无法送出的队列
  };

  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    outQueue = [];
    if (activeTurnId) {
      if (!receivedAudio) {
        triggerFallback('ws-closed', '流式朗读连接已断开');
      } else {
        stopAudioNodes();
        activeTurnId = null;
        activeTurnSeq = 0;
        activeCallbacks = null;
        serverDone = false;
        receivedAudio = false;
        setState({ active: false, playing: false, turnId: null });
      }
    }
  };

  return sock;
}

function sendCtrl(msg: Record<string, unknown>): boolean {
  const sock = ensureSocket();
  if (!sock) return false;
  const raw = JSON.stringify(msg);
  if (sock.readyState === WebSocket.OPEN) {
    try {
      sock.send(raw);
      return true;
    } catch {
      return false;
    }
  }
  if (sock.readyState === WebSocket.CONNECTING) {
    outQueue.push(raw);
    return true;
  }
  return false;
}

/** 开始一轮流式朗读；返回 false 表示环境或连接不支持，调用方应回退按句合成 */
export function startTurn(turnId: string, opts: StartTurnOptions = {}): boolean {
  if (!isSupported()) return false;
  // 仅允许同一交付内接续排空音频，跨交付必须先停掉旧音频，绝不混播
  const keepDrainingAudio = activeTurnId === turnId && serverDone && activeSources.size > 0;
  if (activeTurnId && activeTurnId !== turnId) {
    cancel();
  }
  if (!keepDrainingAudio) {
    stopAudioNodes();
  }
  sampleRate = DEFAULT_SAMPLE_RATE;
  turnSeqCounter = (turnSeqCounter + 1) >>> 0 || 1;
  activeTurnSeq = turnSeqCounter;
  activeTurnId = turnId;
  serverDone = false;
  receivedAudio = false;
  activeCallbacks = { onFallback: opts.onFallback, onError: opts.onError };
  setState({ active: true, playing: activeSources.size > 0, turnId });

  const ok = sendCtrl({
    t: 'start',
    turnId,
    seq: activeTurnSeq,
    ...(opts.sectionId ? { sectionId: opts.sectionId } : {}),
  });
  if (!ok) {
    activeTurnId = null;
    activeTurnSeq = 0;
    activeCallbacks = null;
    if (!keepDrainingAudio) setState({ active: false, playing: false, turnId: null });
    return false;
  }
  return true;
}

/** 追加增量 Markdown 文本 */
export function appendText(turnId: string, delta: string): void {
  if (!delta || activeTurnId !== turnId) return;
  sendCtrl({ t: 'append', turnId, text: delta });
}

/** 结束当前轮文本输入（等待剩余 PCM 播完后自动回到 idle） */
export function endTurn(turnId: string): void {
  if (activeTurnId !== turnId) return;
  sendCtrl({ t: 'end', turnId });
}

/** 立即停止播放并取消服务端当前流式朗读会话（用于 barge-in / 停止 / 切会话） */
export function cancel(): void {
  const prevTurn = activeTurnId;
  stopAudioNodes();
  activeTurnId = null;
  activeTurnSeq = 0;
  activeCallbacks = null;
  serverDone = false;
  receivedAudio = false;
  // 清空尚未发出的 start/append/end，避免取消后又把旧消息发出去
  outQueue = [];
  if (prevTurn && ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify({ t: 'cancel', turnId: prevTurn }));
    } catch {
      /* ignore */
    }
  }
  setState({ active: false, playing: false, turnId: null });
}

/** 挂断通话时释放全部资源（停止播放、关 WebSocket、关 AudioContext） */
export function dispose(): void {
  cancel();
  turnSeqCounter = 0;
  if (ws) {
    const sock = ws;
    ws = null;
    sock.onopen = null;
    sock.onmessage = null;
    sock.onerror = null;
    sock.onclose = null;
    try {
      sock.close();
    } catch {
      /* ignore */
    }
  }
  outQueue = [];
  if (audioCtx) {
    const ctx = audioCtx;
    audioCtx = null;
    void ctx.close().catch(() => {});
  }
}
