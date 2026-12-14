// 豆包双向流式 TTS（wss://openspeech.bytedance.com/api/v3/tts/bidirection）与前端流式朗读通道。
// - 帧编解码：4 字节大端头 + int32 event + [session_id / connect_id] + uint32 payload 长度 + payload。
// - 单连接串行 session：同一连接绝不并发多个 session；打断或切轮时先发 CancelSession 等 151/152 再开下一轮。
// - 前端通道（/api/tts/stream）：接收 start / append / end / cancel，经 IncrementalSpeechCleaner 增量清洗后
//   推入豆包 TaskRequest，收到的 24kHz s16le PCM 原始块前加 4 字节 uint32 小端 seq 头以二进制帧流式回传前端连续播放。
import { proxyPending, waitProxyReady } from '../proxy/runtime.js';
import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import zlib from 'node:zlib';
import type { SpeechPronunciationRule, SpeechSettings } from '@cosyee/shared';
import WebSocket, { type RawData } from 'ws';
import { speechAgent } from './speechAgent.js';
import {
  COMP_GZIP,
  COMP_NONE,
  DOUBAO_TTS_RESOURCE_ID,
  DOUBAO_TTS_SAMPLE_RATE,
  DoubaoError,
  type DoubaoWebSocketLike,
  FRAME_VERSION_HEADER,
  MSG_ERROR_RES,
  MSG_FULL_CLIENT_REQ,
  MSG_FULL_SERVER_RES,
  SER_JSON,
  speedToSpeechRate,
} from './doubao.js';
import { Doubao3BidiTtsClient } from './doubao3.js';
import { IncrementalSpeechCleaner } from './text.js';

export const DOUBAO_BIDI_TTS_URL = 'wss://openspeech.bytedance.com/api/v3/tts/bidirection';
export const MSG_AUDIO_ONLY_RES = 0b1011;
export const FLAG_WITH_EVENT = 0b0100;

// 豆包双向流式 TTS 事件编号
export const EVENT_START_CONNECTION = 1;
export const EVENT_FINISH_CONNECTION = 2;
export const EVENT_CONNECTION_STARTED = 50;
export const EVENT_CONNECTION_FAILED = 51;
export const EVENT_CONNECTION_FINISHED = 52;
export const EVENT_START_SESSION = 100;
export const EVENT_CANCEL_SESSION = 101;
export const EVENT_FINISH_SESSION = 102;
export const EVENT_SESSION_STARTED = 150;
export const EVENT_SESSION_CANCELED = 151;
export const EVENT_SESSION_FINISHED = 152;
export const EVENT_SESSION_FAILED = 153;
export const EVENT_TASK_REQUEST = 200;
export const EVENT_TTS_SENTENCE_START = 350;
export const EVENT_TTS_SENTENCE_END = 351;
export const EVENT_TTS_RESPONSE = 352;

const CONNECTION_EVENTS = new Set<number>([
  EVENT_START_CONNECTION,
  EVENT_FINISH_CONNECTION,
  EVENT_CONNECTION_STARTED,
  EVENT_CONNECTION_FAILED,
  EVENT_CONNECTION_FINISHED,
]);

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_SESSION_TIMEOUT_MS = 10_000;
const DEFAULT_CANCEL_TIMEOUT_MS = 2_000;

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return Buffer.from(data as Uint8Array);
}

/**
 * 编码豆包双向流式客户端事件帧：
 * 4 字节 header (0x11 0x14 0x10 0x00) + int32BE event + [uint32BE sessionIdLen + sessionId] + uint32BE payloadLen + JSON
 * 连接类事件（1/2）不带 session_id；会话类事件（100/101/102/200）带 session_id。
 */
export function encodeBidiEventFrame(
  event: number,
  payload: Record<string, unknown> = {},
  sessionId?: string,
): Buffer {
  const payloadBytes = Buffer.from(JSON.stringify(payload), 'utf8');
  const hasSession = sessionId !== undefined && !CONNECTION_EVENTS.has(event);
  const sessionBytes = hasSession ? Buffer.from(sessionId, 'utf8') : null;

  const totalLen =
    4 + // header
    4 + // event
    (sessionBytes ? 4 + sessionBytes.length : 0) +
    4 + // payload length
    payloadBytes.length;

  const buf = Buffer.alloc(totalLen);
  buf[0] = FRAME_VERSION_HEADER; // 0x11
  buf[1] = (MSG_FULL_CLIENT_REQ << 4) | FLAG_WITH_EVENT; // 0x14
  buf[2] = (SER_JSON << 4) | COMP_NONE; // 0x10
  buf[3] = 0x00;

  let offset = 4;
  buf.writeInt32BE(event, offset);
  offset += 4;

  if (sessionBytes) {
    buf.writeUInt32BE(sessionBytes.length, offset);
    offset += 4;
    sessionBytes.copy(buf, offset);
    offset += sessionBytes.length;
  }

  buf.writeUInt32BE(payloadBytes.length, offset);
  offset += 4;
  payloadBytes.copy(buf, offset);
  return buf;
}

export type DecodedBidiFrame =
  | {
      kind: 'event';
      event: number;
      connectId?: string;
      sessionId?: string;
      payload: Record<string, unknown>;
    }
  | {
      kind: 'audio';
      event: number;
      sessionId?: string;
      audio: Buffer;
    }
  | {
      kind: 'error';
      code: number;
      message: string;
    };

/**
 * 判断从 offset 起是否包含「uint32 idLen + idBytes + uint32 payloadLen + payloadBytes」两段结构，
 * 用来兼容 ConnectionFailed 等可能省略 connect_id 的连接事件帧。
 */
function hasLengthPrefixedId(buf: Buffer, offset: number): boolean {
  if (offset + 8 > buf.length) return false;
  const idLen = buf.readUInt32BE(offset);
  const payloadLenOffset = offset + 4 + idLen;
  if (payloadLenOffset + 4 > buf.length) return false;
  const payloadLen = buf.readUInt32BE(payloadLenOffset);
  return payloadLenOffset + 4 + payloadLen === buf.length;
}

/** 解码豆包双向流式服务端二进制帧（支持 full server response、audio-only response、error frame 及 gzip） */
export function decodeBidiServerFrame(buf: Buffer): DecodedBidiFrame {
  if (buf.length < 4) {
    throw new DoubaoError(`豆包流式朗读帧长度不足 (${buf.length})`, { reasonKey: 'bidi-short-frame' });
  }
  const headerSize = (buf[0]! & 0x0f) * 4;
  const msgType = (buf[1]! >> 4) & 0x0f;
  const flags = buf[1]! & 0x0f;
  const serialization = (buf[2]! >> 4) & 0x0f;
  const compression = buf[2]! & 0x0f;

  if (headerSize < 4 || buf.length < headerSize) {
    throw new DoubaoError('豆包流式朗读帧头非法', { reasonKey: 'bidi-bad-header' });
  }

  let offset = headerSize;

  if (msgType === MSG_ERROR_RES) {
    if (buf.length < offset + 8) {
      throw new DoubaoError('豆包流式朗读错误帧截断', { reasonKey: 'bidi-truncated-error' });
    }
    const code = buf.readUInt32BE(offset);
    offset += 4;
    const msgSize = buf.readUInt32BE(offset);
    offset += 4;
    const rawMsg = buf.subarray(offset, offset + msgSize);
    const body = compression === COMP_GZIP ? zlib.gunzipSync(rawMsg) : rawMsg;
    const text = body.toString('utf8');
    let message = text;
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (typeof parsed.message === 'string' && parsed.message) message = parsed.message;
    } catch {
      // 纯文本错误
    }
    return { kind: 'error', code, message };
  }

  if (msgType !== MSG_FULL_SERVER_RES && msgType !== MSG_AUDIO_ONLY_RES) {
    throw new DoubaoError(`未知豆包流式朗读帧类型: ${msgType}`, { reasonKey: `bidi-msg:${msgType}` });
  }

  let event = 0;
  if ((flags & FLAG_WITH_EVENT) !== 0) {
    if (buf.length < offset + 4) {
      throw new DoubaoError('豆包流式朗读帧缺少事件号', { reasonKey: 'bidi-truncated-event' });
    }
    event = buf.readInt32BE(offset);
    offset += 4;
  }

  let connectId: string | undefined;
  let sessionId: string | undefined;

  if (CONNECTION_EVENTS.has(event)) {
    if (hasLengthPrefixedId(buf, offset)) {
      const idLen = buf.readUInt32BE(offset);
      offset += 4;
      connectId = buf.subarray(offset, offset + idLen).toString('utf8');
      offset += idLen;
    }
  } else if (event !== 0) {
    if (buf.length < offset + 4) {
      throw new DoubaoError('豆包流式朗读帧缺少 session_id 长度', { reasonKey: 'bidi-truncated-sid-len' });
    }
    const sidLen = buf.readUInt32BE(offset);
    offset += 4;
    if (buf.length < offset + sidLen) {
      throw new DoubaoError('豆包流式朗读帧 session_id 截断', { reasonKey: 'bidi-truncated-sid' });
    }
    sessionId = buf.subarray(offset, offset + sidLen).toString('utf8');
    offset += sidLen;
  }

  if (buf.length < offset + 4) {
    throw new DoubaoError('豆包流式朗读帧缺少负载长度', { reasonKey: 'bidi-truncated-len' });
  }
  const payloadSize = buf.readUInt32BE(offset);
  offset += 4;
  const rawPayload = buf.subarray(offset, offset + payloadSize);
  const body = compression === COMP_GZIP ? zlib.gunzipSync(rawPayload) : rawPayload;

  if (msgType === MSG_AUDIO_ONLY_RES) {
    return {
      kind: 'audio',
      event,
      ...(sessionId !== undefined ? { sessionId } : {}),
      audio: body,
    };
  }

  let payload: Record<string, unknown> = {};
  if (serialization === SER_JSON && body.length > 0) {
    try {
      payload = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
    } catch {
      throw new DoubaoError('豆包流式朗读响应 JSON 非法', { reasonKey: 'bidi-bad-json' });
    }
  }

  return {
    kind: 'event',
    event,
    ...(connectId !== undefined ? { connectId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    payload,
  };
}

export interface DoubaoBidiClientOptions {
  apiKey: string;
  createWebSocket?: (url: string, headers: Record<string, string>) => DoubaoWebSocketLike;
  uid?: string;
  connectTimeoutMs?: number;
  sessionTimeoutMs?: number;
  cancelTimeoutMs?: number;
}

export interface BidiSessionParams {
  voice: string;
  speed: number;
  sectionId?: string;
  pronunciation?: readonly SpeechPronunciationRule[];
  onAudio: (pcm: Buffer) => void;
  onDone: () => void;
  onError: (err: DoubaoError) => void;
}

/** 3.0 / 2.0 双向流式 TTS 客户端统一接口 */
export interface BidiTtsClientLike {
  readonly logid: string | undefined;
  startSession(params: BidiSessionParams): Promise<string>;
  sendText(text: string): void;
  finishSession(): void;
  cancelSession(): Promise<void>;
  close(): void;
}

interface ActiveBidiSession {
  id: string;
  started: boolean;
  canceling: boolean;
  finishing: boolean;
  pendingTexts: string[];
  finishRequested: boolean;
  onAudio: (pcm: Buffer) => void;
  onDone: () => void;
  onError: (err: DoubaoError) => void;
  settleEnd: () => void;
  endedPromise: Promise<void>;
  startTimer?: ReturnType<typeof setTimeout>;
}

/**
 * 豆包双向流式 TTS 单连接客户端：
 * 维护一条长连接，支持多轮串行 StartSession → TaskRequest → FinishSession / CancelSession。
 */
export class DoubaoBidiTtsClient {
  private readonly apiKey: string;
  private readonly wsFactory: (url: string, headers: Record<string, string>) => DoubaoWebSocketLike;
  private readonly uid: string;
  private readonly connectTimeoutMs: number;
  private readonly sessionTimeoutMs: number;
  private readonly cancelTimeoutMs: number;

  private ws: DoubaoWebSocketLike | null = null;
  private connected = false;
  private connecting: Promise<void> | null = null;
  private closed = false;
  private _logid: string | undefined;
  private session: ActiveBidiSession | null = null;
  private onConnectStarted: (() => void) | null = null;
  private onConnectFailed: ((err: DoubaoError) => void) | null = null;

  constructor(opts: DoubaoBidiClientOptions) {
    this.apiKey = opts.apiKey;
    this.wsFactory = opts.createWebSocket ?? ((url, headers) => new WebSocket(url, { agent: speechAgent(url), headers }));
    this.uid = opts.uid ?? 'cosyee';
    this.connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.sessionTimeoutMs = opts.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS;
    this.cancelTimeoutMs = opts.cancelTimeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS;
  }

  get logid(): string | undefined {
    return this._logid;
  }

  /** 建立 WebSocket 连接并完成 StartConnection → ConnectionStarted 握手 */
  async connect(): Promise<void> {
    if (proxyPending()) await waitProxyReady();
    if (this.closed) {
      throw new DoubaoError('豆包流式朗读客户端已关闭', { reasonKey: 'bidi-closed' });
    }
    if (this.connected && this.ws) return;
    if (this.connecting) return this.connecting;

    this.connecting = new Promise<void>((resolve, reject) => {
      let settled = false;
      const connectId = crypto.randomUUID();
      const headers: Record<string, string> = {
        'X-Api-Key': this.apiKey,
        'X-Api-Resource-Id': DOUBAO_TTS_RESOURCE_ID,
        'X-Api-Connect-Id': connectId,
      };

      const ws = this.wsFactory(DOUBAO_BIDI_TTS_URL, headers);
      this.ws = ws;

      const finish = (err: DoubaoError | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.onConnectStarted = null;
        this.onConnectFailed = null;
        this.connecting = null;
        if (err) {
          this.connected = false;
          if (this.ws === ws) this.ws = null;
          try {
            ws.close();
          } catch {
            /* ignore */
          }
          reject(err);
        } else {
          this.connected = true;
          resolve();
        }
      };

      const timer = setTimeout(() => {
        finish(new DoubaoError('豆包流式朗读连接超时', { logid: this._logid, reasonKey: 'timeout' }));
      }, this.connectTimeoutMs);

      this.onConnectStarted = () => finish(null);
      this.onConnectFailed = (err) => finish(err);

      ws.on('upgrade', (res: IncomingMessage) => {
        const hdr = res.headers['x-tt-logid'];
        if (typeof hdr === 'string' && hdr) this._logid = hdr;
        else if (Array.isArray(hdr) && hdr[0]) this._logid = hdr[0];
      });

      ws.on('open', () => {
        try {
          ws.send(encodeBidiEventFrame(EVENT_START_CONNECTION, {}));
        } catch (e) {
          finish(
            new DoubaoError(`豆包流式朗读发送握手失败: ${e instanceof Error ? e.message : String(e)}`, {
              logid: this._logid,
              reasonKey: 'bidi-send',
            }),
          );
        }
      });

      ws.on('message', (data) => {
        this.handleMessage(ws, data);
      });

      ws.on('error', (err) => {
        const dErr = new DoubaoError(`豆包流式朗读连接失败: ${err.message}`, {
          logid: this._logid,
          reasonKey: 'network',
        });
        if (!settled) {
          finish(dErr);
        } else if (this.ws === ws) {
          this.handleDisconnect(dErr);
        }
      });

      ws.on('close', (code) => {
        const dErr = new DoubaoError(`豆包流式朗读连接关闭 (${code})`, {
          logid: this._logid,
          reasonKey: `bidi-close:${code}`,
        });
        if (!settled) {
          finish(dErr);
        } else if (this.ws === ws) {
          this.handleDisconnect(dErr);
        }
      });
    });

    return this.connecting;
  }

  /** 开启新一轮合成会话：若上一轮仍在运行，先 CancelSession 并等 151/152 后再 StartSession */
  async startSession(params: BidiSessionParams): Promise<string> {
    if (this.session) {
      await this.cancelSession();
    }
    await this.connect();
    if (!this.ws || !this.connected) {
      throw new DoubaoError('豆包流式朗读连接不可用', { logid: this._logid, reasonKey: 'network' });
    }

    const sessionId = crypto.randomUUID();
    let settleEnd!: () => void;
    const endedPromise = new Promise<void>((r) => {
      settleEnd = r;
    });

    const sess: ActiveBidiSession = {
      id: sessionId,
      started: false,
      canceling: false,
      finishing: false,
      pendingTexts: [],
      finishRequested: false,
      onAudio: params.onAudio,
      onDone: params.onDone,
      onError: params.onError,
      settleEnd,
      endedPromise,
    };

    sess.startTimer = setTimeout(() => {
      if (this.session === sess && !sess.started) {
        const err = new DoubaoError('豆包流式朗读开启会话超时', { logid: this._logid, reasonKey: 'timeout' });
        this.clearSession(sess);
        sess.onError(err);
      }
    }, this.sessionTimeoutMs);

    this.session = sess;

    const additions: Record<string, unknown> = { explicit_language: 'zh-cn' };
    if (params.sectionId) additions.section_id = params.sectionId;

    const payload = {
      user: { uid: this.uid },
      event: EVENT_START_SESSION,
      namespace: 'BidirectionalTTS',
      req_params: {
        speaker: params.voice,
        audio_params: {
          format: 'pcm',
          sample_rate: DOUBAO_TTS_SAMPLE_RATE,
          speech_rate: speedToSpeechRate(params.speed),
        },
        additions: JSON.stringify(additions),
      },
    };

    try {
      this.ws.send(encodeBidiEventFrame(EVENT_START_SESSION, payload, sessionId));
    } catch (e) {
      this.clearSession(sess);
      throw new DoubaoError(`豆包流式朗读发送 StartSession 失败: ${e instanceof Error ? e.message : String(e)}`, {
        logid: this._logid,
        reasonKey: 'bidi-send',
      });
    }

    return sessionId;
  }

  /** 向当前会话追加增量文本（若 SessionStarted 尚未到达则自动排队等待） */
  sendText(text: string): void {
    const sess = this.session;
    if (!sess || sess.canceling || sess.finishing || !text) return;
    if (!sess.started) {
      sess.pendingTexts.push(text);
      return;
    }
    this.sendTaskRequest(sess.id, text);
  }

  /** 通知当前会话文本已全部发送完毕（发送 FinishSession） */
  finishSession(): void {
    const sess = this.session;
    if (!sess || sess.canceling || sess.finishing) return;
    sess.finishing = true;
    if (!sess.started) {
      sess.finishRequested = true;
      return;
    }
    this.sendFinishFrame(sess.id);
  }

  /** 取消当前会话并等待服务端返回 SessionCanceled(151) / SessionFinished(152)；超时则重连以防串台 */
  async cancelSession(): Promise<void> {
    const sess = this.session;
    if (!sess) return;
    sess.canceling = true;
    sess.pendingTexts = [];
    if (sess.startTimer) {
      clearTimeout(sess.startTimer);
      sess.startTimer = undefined;
    }
    if (this.ws && this.connected) {
      try {
        this.ws.send(encodeBidiEventFrame(EVENT_CANCEL_SESSION, {}, sess.id));
      } catch {
        this.forceResetConnection();
        this.clearSession(sess);
        return;
      }
    } else {
      this.clearSession(sess);
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      sess.endedPromise.then(() => false),
      new Promise<boolean>((r) => {
        timer = setTimeout(() => r(true), this.cancelTimeoutMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (timedOut && this.session === sess) {
      // 超时仍未收到 151/152，直接断开重建连接，确保下一轮不与旧 session 并发
      this.forceResetConnection();
      this.clearSession(sess);
    }
  }

  /** 关闭整个连接 */
  close(): void {
    this.closed = true;
    const sess = this.session;
    if (sess) {
      sess.canceling = true;
      this.clearSession(sess);
    }
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      if (this.connected) {
        try {
          ws.send(encodeBidiEventFrame(EVENT_FINISH_CONNECTION, {}));
        } catch {
          /* ignore */
        }
      }
      this.connected = false;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
  }

  private sendTaskRequest(sessionId: string, text: string): void {
    if (!this.ws || !this.connected) return;
    const payload = {
      user: { uid: this.uid },
      event: EVENT_TASK_REQUEST,
      namespace: 'BidirectionalTTS',
      req_params: { text },
    };
    this.ws.send(encodeBidiEventFrame(EVENT_TASK_REQUEST, payload, sessionId));
  }

  private sendFinishFrame(sessionId: string): void {
    if (!this.ws || !this.connected) return;
    this.ws.send(encodeBidiEventFrame(EVENT_FINISH_SESSION, {}, sessionId));
  }

  private clearSession(sess: ActiveBidiSession): void {
    if (sess.startTimer) {
      clearTimeout(sess.startTimer);
      sess.startTimer = undefined;
    }
    if (this.session === sess) this.session = null;
    sess.settleEnd();
  }

  private forceResetConnection(): void {
    const ws = this.ws;
    this.ws = null;
    this.connected = false;
    if (ws) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
  }

  private handleDisconnect(err: DoubaoError): void {
    this.connected = false;
    this.ws = null;
    const sess = this.session;
    if (sess) {
      const wasCanceling = sess.canceling;
      this.clearSession(sess);
      if (!wasCanceling) sess.onError(err);
    }
  }

  private handleMessage(ws: DoubaoWebSocketLike, data: RawData): void {
    if (this.ws !== ws) return;
    let frame: DecodedBidiFrame;
    try {
      frame = decodeBidiServerFrame(rawDataToBuffer(data));
    } catch (e) {
      const dErr =
        e instanceof DoubaoError
          ? e
          : new DoubaoError(`豆包流式朗读解析失败: ${e instanceof Error ? e.message : String(e)}`, {
              logid: this._logid,
              reasonKey: 'bidi-parse',
            });
      if (this.onConnectFailed) {
        this.onConnectFailed(dErr);
      } else if (this.session && !this.session.canceling) {
        const sess = this.session;
        this.clearSession(sess);
        sess.onError(dErr);
      }
      return;
    }

    if (frame.kind === 'error') {
      const dErr = new DoubaoError(`豆包流式朗读失败 (${frame.code}): ${frame.message || '未知错误'}`, {
        code: frame.code,
        logid: this._logid,
      });
      if (this.onConnectFailed) {
        this.onConnectFailed(dErr);
      } else if (this.session) {
        const sess = this.session;
        const wasCanceling = sess.canceling;
        this.clearSession(sess);
        if (!wasCanceling) sess.onError(dErr);
      }
      return;
    }

    if (frame.kind === 'audio') {
      const sess = this.session;
      if (!sess || sess.canceling) return;
      if (frame.sessionId && frame.sessionId !== sess.id) return;
      if (frame.audio.length > 0) sess.onAudio(frame.audio);
      return;
    }

    // frame.kind === 'event'
    switch (frame.event) {
      case EVENT_CONNECTION_STARTED:
        this.onConnectStarted?.();
        return;

      case EVENT_CONNECTION_FAILED: {
        const msg =
          typeof frame.payload.message === 'string' && frame.payload.message
            ? frame.payload.message
            : '连接握手被拒绝';
        const code = typeof frame.payload.status_code === 'number' ? frame.payload.status_code : undefined;
        const dErr = new DoubaoError(`豆包流式朗读连接失败: ${msg}`, {
          ...(code !== undefined ? { code } : {}),
          logid: this._logid,
        });
        this.onConnectFailed?.(dErr);
        return;
      }

      case EVENT_CONNECTION_FINISHED:
        this.connected = false;
        return;

      case EVENT_SESSION_STARTED: {
        const sess = this.session;
        if (!sess || (frame.sessionId && frame.sessionId !== sess.id)) return;
        if (sess.startTimer) {
          clearTimeout(sess.startTimer);
          sess.startTimer = undefined;
        }
        sess.started = true;
        if (sess.canceling) return;
        const queued = sess.pendingTexts.splice(0);
        for (const chunk of queued) {
          this.sendTaskRequest(sess.id, chunk);
        }
        if (sess.finishRequested) {
          sess.finishRequested = false;
          this.sendFinishFrame(sess.id);
        }
        return;
      }

      case EVENT_SESSION_FINISHED:
      case EVENT_SESSION_CANCELED: {
        const sess = this.session;
        if (!sess || (frame.sessionId && frame.sessionId !== sess.id)) return;
        const wasCanceling = sess.canceling;
        this.clearSession(sess);
        if (!wasCanceling) sess.onDone();
        return;
      }

      case EVENT_SESSION_FAILED: {
        const sess = this.session;
        if (!sess || (frame.sessionId && frame.sessionId !== sess.id)) return;
        const wasCanceling = sess.canceling;
        this.clearSession(sess);
        if (!wasCanceling) {
          const msg =
            typeof frame.payload.message === 'string' && frame.payload.message
              ? frame.payload.message
              : '会话合成失败';
          const code = typeof frame.payload.status_code === 'number' ? frame.payload.status_code : undefined;
          sess.onError(
            new DoubaoError(`豆包流式朗读会话失败: ${msg}`, {
              ...(code !== undefined ? { code } : {}),
              logid: this._logid,
            }),
          );
        }
        return;
      }

      case EVENT_TTS_SENTENCE_START:
      case EVENT_TTS_SENTENCE_END:
      default:
        return;
    }
  }
}

/** 前端二进制 PCM 帧头字节数：4 字节 uint32 小端 turn 序号（seq） */
export const TTS_PCM_HEADER_BYTES = 4;

/** 前端 → 服务端流式朗读控制消息 */
export type TtsStreamClientMsg =
  | { t: 'start'; turnId: string; seq?: number; sectionId?: string }
  | { t: 'append'; turnId: string; text: string }
  | { t: 'end'; turnId: string }
  | { t: 'cancel'; turnId?: string };

/** 服务端 → 前端流式朗读控制消息（音频块走二进制帧：4 字节 uint32 小端 seq 头 + 24kHz 单声道 s16le PCM） */
export type TtsStreamServerMsg =
  | { t: 'ready'; turnId: string; seq: number; sampleRate: number; format: 'pcm_s16le'; logid?: string }
  | { t: 'done'; turnId: string }
  | { t: 'canceled'; turnId?: string }
  | { t: 'fallback'; turnId: string; reason: string; message: string }
  | { t: 'error'; turnId?: string; reason: string; message: string };

export interface FrontendWebSocketLike {
  readonly readyState: number;
  on(event: 'message', listener: (data: RawData, isBinary?: boolean) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  send(data: string | Buffer): void;
  close(): void;
}

export interface SpeechStreamDeps {
  getSettings(): SpeechSettings;
  getApiKey(): string | null;
  warnOnce(reasonKey: string, detail: string): void;
  recordCloudFailure(err: unknown): void;
  recordCloudSuccess(): void;
  /** 判断指定云端朗读引擎当前是否允许使用（未被额度/上限策略停用）；未提供时默认允许 */
  isEngineAllowed?: (engine: 'tts3' | 'tts2') => boolean;
  /** 本轮流式朗读成功出声后记录实际送出的文本用量 */
  recordUsage?: (engine: 'tts3' | 'tts2', text: string) => void;
  createBidi3Client?: (apiKey: string) => BidiTtsClientLike;
  createBidiClient?: (apiKey: string) => DoubaoBidiTtsClient;
}

/**
 * 把一条前端 WebSocket（/api/tts/stream）桥接到豆包双向流式 TTS（按 3.0 → 2.0 → 本机回退链路）：
 * - 按 start / append / end / cancel 串行管理会话；
 * - 增量 Markdown 经 IncrementalSpeechCleaner 清洗后直推豆包双向流式接口；
 * - provider=local、无 Key、额度停用、建连/会话失败时发送 fallback 通知前端回退按句本地合成。
 */
export function attachTtsStream(ws: FrontendWebSocketLike, deps: SpeechStreamDeps): () => void {
  let client3: BidiTtsClientLike | null = null;
  let client2: BidiTtsClientLike | null = null;
  let client3ApiKey: string | null = null;
  let client2ApiKey: string | null = null;
  let activeClient: BidiTtsClientLike | null = null;
  let activeEngine: 'tts3' | 'tts2' | null = null;
  let activeTurnId: string | null = null;
  let activeGen = 0;
  let cleaner = new IncrementalSpeechCleaner();
  let hadSpeakableText = false;
  let sentTexts: string[] = [];
  let receivedAudio = false;
  let usageRecorded = false;
  let opChain: Promise<void> = Promise.resolve();
  let disposed = false;

  const sendJson = (msg: TtsStreamServerMsg) => {
    if (disposed || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      /* 连接已断 */
    }
  };

  const sendPcm = (turnSeq: number, pcm: Buffer) => {
    if (disposed || ws.readyState !== WebSocket.OPEN) return;
    const frame = Buffer.allocUnsafe(TTS_PCM_HEADER_BYTES + pcm.length);
    frame.writeUInt32LE(turnSeq >>> 0, 0);
    pcm.copy(frame, TTS_PCM_HEADER_BYTES);
    try {
      ws.send(frame);
    } catch {
      /* 连接已断 */
    }
  };

  const flushUsageOnce = () => {
    if (usageRecorded || !activeEngine || !deps.recordUsage) return;
    const text = sentTexts.join('');
    if (!text) return;
    usageRecorded = true;
    deps.recordUsage(activeEngine, text);
  };

  const ensureClient = (engine: 'tts3' | 'tts2', apiKey: string): BidiTtsClientLike => {
    if (engine === 'tts3') {
      if (client3 && client3ApiKey === apiKey) return client3;
      client3?.close();
      client3ApiKey = apiKey;
      client3 = deps.createBidi3Client ? deps.createBidi3Client(apiKey) : new Doubao3BidiTtsClient({ apiKey });
      return client3;
    }
    if (client2 && client2ApiKey === apiKey) return client2;
    client2?.close();
    client2ApiKey = apiKey;
    client2 = deps.createBidiClient ? deps.createBidiClient(apiKey) : new DoubaoBidiTtsClient({ apiKey });
    return client2;
  };

  const handleStart = async (turnId: string, sectionId?: string, clientSeq?: number): Promise<void> => {
    // 先递增 activeGen 并清掉 activeTurnId，确保 cancelSession 最多 2 秒等待窗口内旧会话音频绝不再转发
    const myGen = ++activeGen;
    const prevClient = activeClient;
    const hadPrevTurn = activeTurnId !== null;
    if (hadPrevTurn && receivedAudio) flushUsageOnce();
    activeTurnId = null;
    activeClient = null;
    activeEngine = null;
    cleaner = new IncrementalSpeechCleaner();
    hadSpeakableText = false;
    sentTexts = [];
    receivedAudio = false;
    usageRecorded = false;

    if (prevClient && hadPrevTurn) {
      await prevClient.cancelSession().catch(() => {});
      if (disposed || myGen !== activeGen) return;
    }

    const turnSeq =
      typeof clientSeq === 'number' && Number.isInteger(clientSeq) && clientSeq > 0
        ? clientSeq >>> 0
        : myGen >>> 0;
    activeTurnId = turnId;

    const settings = deps.getSettings();
    if (settings.provider !== 'doubao') {
      activeTurnId = null;
      sendJson({ t: 'fallback', turnId, reason: 'provider-local', message: '当前使用本机语音' });
      return;
    }

    const apiKey = deps.getApiKey();
    if (!apiKey) {
      deps.warnOnce('no-key', '未配置豆包 API Key');
      activeTurnId = null;
      sendJson({ t: 'fallback', turnId, reason: 'no-key', message: '未配置豆包 API Key' });
      return;
    }

    const isAllowed = deps.isEngineAllowed ?? (() => true);
    const candidates: Array<'tts3' | 'tts2'> = [];
    if (isAllowed('tts3')) candidates.push('tts3');
    if (isAllowed('tts2')) candidates.push('tts2');

    if (candidates.length === 0) {
      deps.warnOnce('quota-tts-all', '豆包云端朗读额度已用完');
      activeTurnId = null;
      sendJson({ t: 'fallback', turnId, reason: 'quota-exhausted', message: '豆包云端朗读额度已用完' });
      return;
    }

    let lastErr: unknown = null;
    for (const engine of candidates) {
      const bidi = ensureClient(engine, apiKey);
      const voice = engine === 'tts3' ? settings.voice3 : settings.voice;
      try {
        await bidi.startSession({
          voice,
          speed: settings.speed,
          ...(sectionId ? { sectionId } : {}),
          ...(engine === 'tts3' && settings.pronunciation.length > 0
            ? { pronunciation: settings.pronunciation }
            : {}),
          onAudio: (pcm) => {
            if (disposed || myGen !== activeGen || activeTurnId !== turnId) return;
            receivedAudio = true;
            deps.recordCloudSuccess();
            sendPcm(turnSeq, pcm);
          },
          onDone: () => {
            if (disposed || myGen !== activeGen || activeTurnId !== turnId) return;
            if (receivedAudio) flushUsageOnce();
            activeTurnId = null;
            sendJson({ t: 'done', turnId });
          },
          onError: (err) => {
            if (disposed || myGen !== activeGen || activeTurnId !== turnId) return;
            deps.recordCloudFailure(err);
            if (receivedAudio) flushUsageOnce();
            activeTurnId = null;
            if (!receivedAudio) {
              sendJson({ t: 'fallback', turnId, reason: err.reasonKey, message: err.message });
            } else {
              sendJson({ t: 'error', turnId, reason: err.reasonKey, message: err.message });
            }
          },
        });
        if (disposed || myGen !== activeGen) return;
        activeClient = bidi;
        activeEngine = engine;
        sendJson({
          t: 'ready',
          turnId,
          seq: turnSeq,
          sampleRate: DOUBAO_TTS_SAMPLE_RATE,
          format: 'pcm_s16le',
          ...(bidi.logid ? { logid: bidi.logid } : {}),
        });
        return;
      } catch (e) {
        if (disposed || myGen !== activeGen) return;
        lastErr = e;
        deps.recordCloudFailure(e);
      }
    }

    activeTurnId = null;
    const reason = lastErr instanceof DoubaoError ? lastErr.reasonKey : 'connect-error';
    const message = lastErr instanceof Error ? lastErr.message : String(lastErr ?? '连接失败');
    sendJson({ t: 'fallback', turnId, reason, message });
  };

  const handleAppend = (turnId: string, text: string): void => {
    if (disposed || activeTurnId !== turnId || !activeClient) return;
    const cleaned = cleaner.push(text);
    if (cleaned) {
      hadSpeakableText = true;
      sentTexts.push(cleaned);
      activeClient.sendText(cleaned);
    }
  };

  const handleEnd = async (turnId: string): Promise<void> => {
    if (disposed || activeTurnId !== turnId || !activeClient) return;
    const tail = cleaner.flush();
    if (tail) {
      hadSpeakableText = true;
      sentTexts.push(tail);
      activeClient.sendText(tail);
    }
    if (!hadSpeakableText) {
      // 整轮没有任何可朗读文字（例如纯分隔线或空白）：取消空会话并直接返回 done
      const myGen = activeGen;
      await activeClient.cancelSession();
      if (!disposed && myGen === activeGen && activeTurnId === turnId) {
        activeTurnId = null;
        sendJson({ t: 'done', turnId });
      }
      return;
    }
    activeClient.finishSession();
  };

  const handleCancel = async (turnId?: string): Promise<void> => {
    if (turnId && activeTurnId && turnId !== activeTurnId) return;
    const canceledTurn = turnId ?? activeTurnId ?? undefined;
    if (receivedAudio) flushUsageOnce();
    activeGen++;
    activeTurnId = null;
    cleaner.reset();
    if (activeClient) {
      await activeClient.cancelSession();
    }
    sendJson({ t: 'canceled', ...(canceledTurn ? { turnId: canceledTurn } : {}) });
  };

  const enqueue = (fn: () => Promise<void> | void) => {
    opChain = opChain
      .then(() => fn())
      .catch(() => {
        /* 单次操作错误已在各自 handler 内处理 */
      });
  };

  ws.on('message', (data) => {
    if (disposed) return;
    let msg: TtsStreamClientMsg;
    try {
      msg = JSON.parse(rawDataToBuffer(data).toString('utf8')) as TtsStreamClientMsg;
    } catch {
      sendJson({ t: 'error', reason: 'bad-json', message: '消息不是合法 JSON' });
      return;
    }
    if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return;
    switch (msg.t) {
      case 'start':
        if (typeof msg.turnId === 'string' && msg.turnId) {
          const seq = typeof msg.seq === 'number' ? msg.seq : undefined;
          enqueue(() =>
            handleStart(msg.turnId, typeof msg.sectionId === 'string' ? msg.sectionId : undefined, seq),
          );
        }
        break;
      case 'append':
        if (typeof msg.turnId === 'string' && typeof msg.text === 'string') {
          enqueue(() => handleAppend(msg.turnId, msg.text));
        }
        break;
      case 'end':
        if (typeof msg.turnId === 'string') {
          enqueue(() => handleEnd(msg.turnId));
        }
        break;
      case 'cancel':
        enqueue(() => handleCancel(typeof msg.turnId === 'string' ? msg.turnId : undefined));
        break;
    }
  });

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    activeGen++;
    activeTurnId = null;
    activeClient = null;
    activeEngine = null;
    client3?.close();
    client3 = null;
    client2?.close();
    client2 = null;
  };

  ws.on('close', cleanup);
  ws.on('error', cleanup);
  return cleanup;
}
