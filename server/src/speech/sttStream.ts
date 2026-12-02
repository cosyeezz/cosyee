// 豆包流式语音识别桥接（前端 /api/stt/stream ↔ 豆包 bigmodel_async WebSocket）：
//
// 前端 ↔ 服务端协议（/api/stt/stream）：
// - 客户端 → 服务端：
//   - 文本 JSON：
//     - { t: 'start', rate?: number }  开启一轮识别会话（默认 16000Hz，非 16k 时服务端重采样）
//     - { t: 'end' }                   结束音频输入，服务端冲刷剩余 PCM 并发送最后一包（flags=0b0010），等待最终结果
//     - { t: 'cancel' }                立即中止当前会话并关闭上游连接
//   - 二进制帧：单声道 16-bit s16le PCM 音频块（建议 16kHz、200ms = 6400 字节）
// - 服务端 → 客户端（文本 JSON）：
//   - { t: 'ready', logid?: string }                       上游已连上并发送初始化配置
//   - { t: 'partial', text: string, definiteText: string } 实时增量结果（text=累计全文，definiteText=已定稿部分）
//   - { t: 'definite', text: string, definiteText: string } 某分句定稿（或二遍识别更新定稿文本）
//   - { t: 'final', text: string }                         收到 end 且上游返回最后一包后的最终全文
//   - { t: 'canceled' }                                    收到 cancel 后的确认
//   - { t: 'fallback', reason: string, message: string }   不可用/额度停用/上游异常，前端应回退本机整段识别
//   - { t: 'error', reason: string, message: string }      协议错误等不可回退异常
import crypto from 'node:crypto';
import type { SpeechSettings } from '@cosyee/shared';
import WebSocket, { type RawData } from 'ws';
import { buildHotwords } from './config.js';
import {
  DOUBAO_STT_CHUNK_BYTES,
  DOUBAO_STT_RESOURCE_ID,
  DOUBAO_STT_SAMPLE_RATE,
  DOUBAO_STT_URL,
  DoubaoError,
  type DoubaoWebSocketLike,
  decodeServerFrame,
  encodeAudioOnlyRequest,
  encodeFullClientRequest,
  rawDataToBuffer,
} from './doubao.js';
import type { FrontendWebSocketLike } from './stream.js';
import { resamplePcm16 } from './wav.js';

export const DOUBAO_STT_PACE_MS = 200;
export const DOUBAO_STT_CODE_IDLE_TIMEOUT = 45000081;
export const DOUBAO_STT_CODE_PROCESS_TOO_LONG = 55001010;

const CONNECT_TIMEOUT_MS = 10_000;
const FINALIZE_TIMEOUT_MS = 10_000;

/** 前端 → 服务端流式识别控制消息 */
export type SttStreamClientMsg =
  | { t: 'start'; rate?: number }
  | { t: 'end' }
  | { t: 'cancel' };

/** 服务端 → 前端流式识别消息 */
export type SttStreamServerMsg =
  | { t: 'ready'; logid?: string }
  | { t: 'partial'; text: string; definiteText: string }
  | { t: 'definite'; text: string; definiteText: string }
  | { t: 'final'; text: string }
  | { t: 'canceled' }
  | { t: 'fallback'; reason: string; message: string }
  | { t: 'error'; reason: string; message: string };

export interface DoubaoUtteranceRaw {
  text?: unknown;
  start_time?: unknown;
  end_time?: unknown;
  definite?: unknown;
}

export interface UtteranceUpdate {
  fullText: string;
  definiteText: string;
  partialChanged: boolean;
  definiteChanged: boolean;
}

/**
 * 追踪豆包流式识别返回的 utterances（支持二遍识别按 start_time / 下标覆盖，不追加重复文本）。
 */
export class UtteranceTracker {
  private readonly utterances = new Map<number, { text: string; definite: boolean }>();
  private lastFullText = '';
  private lastDefiniteText = '';
  private lastDefiniteCount = 0;

  get fullText(): string {
    return this.lastFullText;
  }

  get definiteText(): string {
    return this.lastDefiniteText;
  }

  apply(payload: Record<string, unknown>): UtteranceUpdate {
    const result = payload.result as Record<string, unknown> | undefined;
    const rawList = Array.isArray(result?.utterances) ? (result.utterances as DoubaoUtteranceRaw[]) : null;

    if (rawList) {
      for (let i = 0; i < rawList.length; i++) {
        const u = rawList[i];
        if (!u || typeof u !== 'object') continue;
        const text = typeof u.text === 'string' ? u.text : '';
        const definite = u.definite === true;
        const key = typeof u.start_time === 'number' && Number.isFinite(u.start_time) ? u.start_time : i;
        this.utterances.set(key, { text, definite });
      }
    }

    const sorted = [...this.utterances.entries()].sort((a, b) => a[0] - b[0]);
    let definiteCount = 0;
    const definiteParts: string[] = [];
    const allParts: string[] = [];
    for (const [, entry] of sorted) {
      allParts.push(entry.text);
      if (entry.definite) {
        definiteCount++;
        definiteParts.push(entry.text);
      }
    }

    const definiteText = definiteParts.join('');
    const fullText = typeof result?.text === 'string' ? result.text : allParts.join('');

    const partialChanged = fullText !== this.lastFullText || definiteText !== this.lastDefiniteText;
    const definiteChanged =
      definiteCount > this.lastDefiniteCount || (definiteCount > 0 && definiteText !== this.lastDefiniteText);

    this.lastFullText = fullText;
    this.lastDefiniteText = definiteText;
    this.lastDefiniteCount = definiteCount;

    return { fullText, definiteText, partialChanged, definiteChanged };
  }
}

export function mapDoubaoSttError(code: number, message: string, logid?: string): DoubaoError {
  if (code === DOUBAO_STT_CODE_IDLE_TIMEOUT) {
    return new DoubaoError('豆包流式识别超时（长时间未收到音频）', {
      code,
      logid,
      reasonKey: `code:${code}`,
    });
  }
  if (code === DOUBAO_STT_CODE_PROCESS_TOO_LONG) {
    return new DoubaoError('豆包流式识别处理超时', {
      code,
      logid,
      reasonKey: `code:${code}`,
    });
  }
  return new DoubaoError(`豆包流式识别失败 (${code}): ${message || '未知错误'}`, {
    code,
    logid,
  });
}

export interface DoubaoSttStreamCallbacks {
  onReady?: (logid?: string) => void;
  onPartial?: (text: string, definiteText: string) => void;
  onDefinite?: (text: string, definiteText: string) => void;
  onFinal?: (text: string) => void;
  onError?: (err: DoubaoError) => void;
  /** 会话结束（正常、取消或异常）时回调实际送出的音频秒数 */
  onAudioSent?: (seconds: number) => void;
}

export interface DoubaoSttStreamOptions {
  apiKey: string;
  hotwords?: readonly string[];
  /** 输入 PCM 采样率（默认 16000，非 16k 时自动重采样） */
  rate?: number;
  uid?: string;
  /** 发包最小间隔毫秒数（默认 200ms） */
  paceMs?: number;
  connectTimeoutMs?: number;
  finalizeTimeoutMs?: number;
  createWebSocket?: (url: string, headers: Record<string, string>) => DoubaoWebSocketLike;
}

/**
 * 单轮豆包流式识别会话（bigmodel_async）：
 * - 建连后发送 full client request（含 show_utterances / end_window_size / force_to_speech_time / enable_nonstream / 热词）；
 * - 按 200ms（6400 字节）分包及节奏发送 PCM；
 * - 解析 utterances 上抛 partial / definite；
 * - end() 冲刷余量并以 flags=0b0010 结束，等待服务端最后一包后回调 onFinal。
 */
export class DoubaoSttStreamSession {
  private readonly ws: DoubaoWebSocketLike;
  private readonly inputRate: number;
  private readonly paceMs: number;
  private readonly finalizeTimeoutMs: number;
  private readonly callbacks: DoubaoSttStreamCallbacks;
  private readonly tracker = new UtteranceTracker();

  private logid: string | undefined;
  private opened = false;
  private ending = false;
  private lastSent = false;
  private settled = false;
  private usageReported = false;
  private pendingBuf: Buffer = Buffer.alloc(0);
  private sentBytes = 0;
  private lastSendAt = 0;
  private paceTimer: ReturnType<typeof setTimeout> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private finalizeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: DoubaoSttStreamOptions, callbacks: DoubaoSttStreamCallbacks) {
    this.callbacks = callbacks;
    this.inputRate = opts.rate && opts.rate > 0 ? opts.rate : DOUBAO_STT_SAMPLE_RATE;
    this.paceMs = opts.paceMs ?? DOUBAO_STT_PACE_MS;
    this.finalizeTimeoutMs = opts.finalizeTimeoutMs ?? FINALIZE_TIMEOUT_MS;

    const requestId = crypto.randomUUID();
    const headers: Record<string, string> = {
      'X-Api-Key': opts.apiKey,
      'X-Api-Resource-Id': DOUBAO_STT_RESOURCE_ID,
      'X-Api-Request-Id': requestId,
      'X-Api-Sequence': '-1',
    };

    const hotwords = buildHotwords(opts.hotwords ?? []);
    const fullReq: Record<string, unknown> = {
      user: { uid: opts.uid ?? 'cosyee' },
      audio: {
        format: 'pcm',
        rate: DOUBAO_STT_SAMPLE_RATE,
        bits: 16,
        channel: 1,
      },
      request: {
        model_name: 'bigmodel',
        enable_itn: true,
        enable_punc: true,
        enable_nonstream: true,
        result_type: 'full',
        show_utterances: true,
        end_window_size: 800,
        force_to_speech_time: 1000,
        ...(hotwords.length > 0 ? { corpus: { context: JSON.stringify({ hotwords }) } } : {}),
      },
    };

    const wsFactory = opts.createWebSocket ?? ((url, hdrs) => new WebSocket(url, { headers: hdrs }));
    this.ws = wsFactory(DOUBAO_STT_URL, headers);

    this.connectTimer = setTimeout(() => {
      if (!this.opened && !this.settled) {
        this.fail(new DoubaoError('豆包流式识别连接超时', { logid: this.logid, reasonKey: 'timeout' }));
      }
    }, opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);

    this.ws.on('upgrade', (res) => {
      const hdr = res.headers['x-tt-logid'];
      if (typeof hdr === 'string' && hdr) this.logid = hdr;
      else if (Array.isArray(hdr) && hdr[0]) this.logid = hdr[0];
    });

    this.ws.on('open', () => {
      if (this.settled) return;
      this.clearConnectTimer();
      this.opened = true;
      try {
        this.ws.send(encodeFullClientRequest(fullReq));
      } catch (e) {
        this.fail(
          new DoubaoError(`豆包流式识别初始化发送失败: ${e instanceof Error ? e.message : String(e)}`, {
            logid: this.logid,
            reasonKey: 'stt-send',
          }),
        );
        return;
      }
      this.callbacks.onReady?.(this.logid);
      this.drain();
    });

    this.ws.on('message', (data) => {
      if (this.settled) return;
      try {
        const frame = decodeServerFrame(rawDataToBuffer(data));
        if (frame.kind === 'error') {
          this.fail(mapDoubaoSttError(frame.code, frame.message, this.logid));
          return;
        }
        const upd = this.tracker.apply(frame.payload);
        if (upd.partialChanged) {
          this.callbacks.onPartial?.(upd.fullText, upd.definiteText);
        }
        if (upd.definiteChanged) {
          this.callbacks.onDefinite?.(upd.fullText, upd.definiteText);
        }
        if (frame.isLast) {
          const finalText = (upd.fullText || frame.text || this.tracker.fullText).trim();
          this.finishSuccess(finalText);
        }
      } catch (e) {
        this.fail(
          e instanceof DoubaoError
            ? e
            : new DoubaoError(`豆包流式识别响应解析失败: ${e instanceof Error ? e.message : String(e)}`, {
                logid: this.logid,
                reasonKey: 'stt-parse',
              }),
        );
      }
    });

    this.ws.on('error', (err) => {
      this.fail(
        new DoubaoError(`豆包流式识别连接失败: ${err.message}`, {
          logid: this.logid,
          reasonKey: 'network',
        }),
      );
    });

    this.ws.on('close', (code) => {
      if (!this.settled) {
        this.fail(
          new DoubaoError(`豆包流式识别连接提前关闭 (${code})`, {
            logid: this.logid,
            reasonKey: `stt-close:${code}`,
          }),
        );
      }
    });
  }

  /** 推入原始单声道 s16le PCM */
  pushPcm(pcm: Buffer): void {
    if (this.settled || this.ending || pcm.length === 0) return;
    const pcm16k =
      this.inputRate === DOUBAO_STT_SAMPLE_RATE ? pcm : resamplePcm16(pcm, this.inputRate, DOUBAO_STT_SAMPLE_RATE);
    if (pcm16k.length === 0) return;
    this.pendingBuf = this.pendingBuf.length === 0 ? pcm16k : Buffer.concat([this.pendingBuf, pcm16k]);
    if (this.opened) this.drain();
  }

  /** 结束输入：冲刷缓冲并以 flags=0b0010 发最后一包，等待服务端最终结果 */
  end(): void {
    if (this.settled || this.ending) return;
    this.ending = true;
    if (this.opened) this.drain();
  }

  /** 立即取消会话并关闭上游连接（不触发 onFinal / onError） */
  cancel(): void {
    if (this.settled) return;
    this.settled = true;
    this.cleanupTimers();
    this.reportUsageOnce();
    this.closeWsQuietly();
  }

  private drain(): void {
    if (this.settled || !this.opened || this.lastSent) return;
    if (this.paceTimer) return;

    const hasFullChunk = this.pendingBuf.length >= DOUBAO_STT_CHUNK_BYTES;
    if (!hasFullChunk && !this.ending) return;

    const now = Date.now();
    if (this.paceMs > 0 && this.lastSendAt > 0) {
      const wait = this.paceMs - (now - this.lastSendAt);
      if (wait > 0) {
        this.paceTimer = setTimeout(() => {
          this.paceTimer = null;
          this.drain();
        }, wait);
        return;
      }
    }

    let chunk: Buffer;
    let isLast = false;

    if (hasFullChunk) {
      chunk = this.pendingBuf.subarray(0, DOUBAO_STT_CHUNK_BYTES);
      this.pendingBuf = this.pendingBuf.subarray(DOUBAO_STT_CHUNK_BYTES);
      if (this.ending && this.pendingBuf.length === 0) {
        isLast = true;
      }
    } else {
      // ending === true 且剩余不足一包（可能为空）
      chunk = this.pendingBuf;
      this.pendingBuf = Buffer.alloc(0);
      isLast = true;
    }

    try {
      this.ws.send(encodeAudioOnlyRequest(chunk, isLast));
      this.sentBytes += chunk.length;
      this.lastSendAt = Date.now();
    } catch (e) {
      this.fail(
        new DoubaoError(`豆包流式识别音频发送失败: ${e instanceof Error ? e.message : String(e)}`, {
          logid: this.logid,
          reasonKey: 'stt-send',
        }),
      );
      return;
    }

    if (isLast) {
      this.lastSent = true;
      this.finalizeTimer = setTimeout(() => {
        if (!this.settled) {
          this.fail(new DoubaoError('豆包流式识别等待最终结果超时', { logid: this.logid, reasonKey: 'timeout' }));
        }
      }, this.finalizeTimeoutMs);
      return;
    }

    // 仍有后续数据需要发送，按 paceMs 节奏继续排程
    if (this.pendingBuf.length >= DOUBAO_STT_CHUNK_BYTES || this.ending) {
      if (this.paceMs <= 0) {
        this.drain();
      } else {
        this.paceTimer = setTimeout(() => {
          this.paceTimer = null;
          this.drain();
        }, this.paceMs);
      }
    }
  }

  private finishSuccess(finalText: string): void {
    if (this.settled) return;
    this.settled = true;
    this.cleanupTimers();
    this.reportUsageOnce();
    this.closeWsQuietly();
    this.callbacks.onFinal?.(finalText);
  }

  private fail(err: DoubaoError): void {
    if (this.settled) return;
    this.settled = true;
    this.cleanupTimers();
    this.reportUsageOnce();
    this.closeWsQuietly();
    this.callbacks.onError?.(err);
  }

  private reportUsageOnce(): void {
    if (this.usageReported) return;
    this.usageReported = true;
    if (this.sentBytes > 0) {
      const seconds = this.sentBytes / (DOUBAO_STT_SAMPLE_RATE * 2);
      this.callbacks.onAudioSent?.(seconds);
    }
  }

  private clearConnectTimer(): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private cleanupTimers(): void {
    this.clearConnectTimer();
    if (this.paceTimer) {
      clearTimeout(this.paceTimer);
      this.paceTimer = null;
    }
    if (this.finalizeTimer) {
      clearTimeout(this.finalizeTimer);
      this.finalizeTimer = null;
    }
  }

  private closeWsQuietly(): void {
    try {
      this.ws.close();
    } catch {
      /* 忽略关闭异常 */
    }
  }
}

export interface SttStreamDeps {
  getSettings(): SpeechSettings;
  getApiKey(): string | null;
  warnOnce(reasonKey: string, detail: string): void;
  recordCloudFailure(err: unknown): void;
  recordCloudSuccess(): void;
  /** 判断云端识别（asr）当前是否允许使用；未提供时默认允许 */
  isAsrAllowed?: () => boolean;
  /** 会话结束时记录实际送出的音频秒数 */
  recordUsage?: (seconds: number) => void;
  createWebSocket?: (url: string, headers: Record<string, string>) => DoubaoWebSocketLike;
  paceMs?: number;
}

/**
 * 把一条前端 WebSocket（/api/stt/stream）桥接到豆包流式识别（bigmodel_async）。
 * - 支持同一连接上多轮 start → 二进制 PCM → end / cancel；
 * - provider=local、无 Key、asr 额度停用或上游建连/识别失败时发送 fallback 通知前端回退本机识别。
 */
export function attachSttStream(ws: FrontendWebSocketLike, deps: SttStreamDeps): () => void {
  let active: DoubaoSttStreamSession | null = null;
  let activeGen = 0;
  let disposed = false;

  const sendJson = (msg: SttStreamServerMsg) => {
    if (disposed || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      /* 连接已断 */
    }
  };

  const cancelActive = () => {
    if (active) {
      active.cancel();
      active = null;
    }
    activeGen++;
  };

  const handleStart = (rate?: number) => {
    cancelActive();
    const myGen = ++activeGen;

    const settings = deps.getSettings();
    if (settings.provider !== 'doubao') {
      sendJson({ t: 'fallback', reason: 'provider-local', message: '当前使用本机语音' });
      return;
    }

    const apiKey = deps.getApiKey();
    if (!apiKey) {
      deps.warnOnce('no-key', '未配置豆包 API Key');
      sendJson({ t: 'fallback', reason: 'no-key', message: '未配置豆包 API Key' });
      return;
    }

    if (deps.isAsrAllowed && !deps.isAsrAllowed()) {
      deps.warnOnce('quota-asr', '豆包云端识别额度已用完');
      sendJson({ t: 'fallback', reason: 'quota-asr', message: '豆包云端识别额度已用完' });
      return;
    }

    const session = new DoubaoSttStreamSession(
      {
        apiKey,
        hotwords: settings.hotwords,
        rate,
        ...(deps.paceMs !== undefined ? { paceMs: deps.paceMs } : {}),
        ...(deps.createWebSocket ? { createWebSocket: deps.createWebSocket } : {}),
      },
      {
        onReady: (logid) => {
          if (disposed || myGen !== activeGen) return;
          sendJson({ t: 'ready', ...(logid ? { logid } : {}) });
        },
        onPartial: (text, definiteText) => {
          if (disposed || myGen !== activeGen) return;
          deps.recordCloudSuccess();
          sendJson({ t: 'partial', text, definiteText });
        },
        onDefinite: (text, definiteText) => {
          if (disposed || myGen !== activeGen) return;
          deps.recordCloudSuccess();
          sendJson({ t: 'definite', text, definiteText });
        },
        onFinal: (text) => {
          if (disposed || myGen !== activeGen) return;
          active = null;
          deps.recordCloudSuccess();
          sendJson({ t: 'final', text });
        },
        onError: (err) => {
          if (disposed || myGen !== activeGen) return;
          active = null;
          deps.recordCloudFailure(err);
          sendJson({ t: 'fallback', reason: err.reasonKey, message: err.message });
        },
        onAudioSent: (seconds) => {
          if (seconds > 0) deps.recordUsage?.(seconds);
        },
      },
    );

    active = session;
  };

  ws.on('message', (data: RawData, isBinary?: boolean) => {
    if (disposed) return;
    const binary = isBinary !== undefined ? isBinary : typeof data !== 'string';
    if (binary) {
      if (active) {
        active.pushPcm(rawDataToBuffer(data));
      }
      return;
    }

    const text = typeof data === 'string' ? data : rawDataToBuffer(data).toString('utf8');
    let msg: SttStreamClientMsg;
    try {
      msg = JSON.parse(text) as SttStreamClientMsg;
    } catch {
      sendJson({ t: 'error', reason: 'bad-json', message: '流式识别消息不是合法 JSON' });
      return;
    }
    if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') {
      sendJson({ t: 'error', reason: 'bad-msg', message: '流式识别消息格式非法' });
      return;
    }

    switch (msg.t) {
      case 'start': {
        const rate = typeof msg.rate === 'number' && Number.isFinite(msg.rate) && msg.rate > 0 ? msg.rate : undefined;
        handleStart(rate);
        return;
      }
      case 'end':
        active?.end();
        return;
      case 'cancel':
        cancelActive();
        sendJson({ t: 'canceled' });
        return;
      default:
        sendJson({ t: 'error', reason: 'unknown-type', message: `未知流式识别消息类型: ${(msg as { t: string }).t}` });
    }
  });

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    cancelActive();
  };

  ws.on('close', dispose);
  ws.on('error', dispose);

  return dispose;
}
