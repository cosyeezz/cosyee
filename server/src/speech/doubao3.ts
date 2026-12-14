// 豆包语音合成 3.0 实现：
// - HTTP 单向流式：POST https://voice.cn-beijing.volces.com/api/v3/text-to-speech/{voice_id}/streaming（JSONL）
// - WebSocket 双向流式：wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/{voice_id}/streaming-input（JSON 文本帧）
// - 鉴权头仅 X-Api-Key + X-Request-Id，不携带 X-Api-Resource-Id。
import { proxyPending, waitProxyReady } from '../proxy/runtime.js';
import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { SpeechPronunciationRule } from '@cosyee/shared';
import WebSocket, { type RawData } from 'ws';
import { speechAgent } from './speechAgent.js';
import { DoubaoError } from './doubao.js';
import { PAUSE_MS, type SpeechSegment, splitLong } from './text.js';
import { appendSilence, encodeWav, normalizeLoudness, pcm16ToFloat32, trimSilence } from './wav.js';

export const DOUBAO3_TTS_HTTP_BASE = 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech';
export const DOUBAO3_TTS_WS_BASE = 'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech';
export const DOUBAO3_TTS_MODEL_ID = 'doubao-seed-tts-3.0';
export const DOUBAO3_TTS_SAMPLE_RATE = 24000;
export const DOUBAO3_TTS_MAX_SEG = 300;

export const TTS3_FINAL_REASON_CLOSED = 'TTS_STREAM_FINAL_REASON_CLOSED';
export const TTS3_FINAL_REASON_FLUSHED = 'TTS_STREAM_FINAL_REASON_FLUSHED';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const MAX_SPLIT_RETRY_DEPTH = 3;

export function doubao3HttpUrl(voiceId: string): string {
  return `${DOUBAO3_TTS_HTTP_BASE}/${encodeURIComponent(voiceId)}/streaming`;
}

export function doubao3WsUrl(voiceId: string): string {
  return `${DOUBAO3_TTS_WS_BASE}/${encodeURIComponent(voiceId)}/streaming-input`;
}

export function clampTts3Speed(speed: number): number {
  if (!Number.isFinite(speed)) return 1.0;
  return Math.max(0.5, Math.min(2.0, Math.round(speed * 100) / 100));
}

/** 将发音词典条目转为 3.0 API 要求的 pronunciation_dictionary.tone（每条 `原词/修正内容`） */
export function buildPronunciationDictionary(
  rules?: readonly SpeechPronunciationRule[],
): { tone: string[] } | undefined {
  if (!rules || rules.length === 0) return undefined;
  const tone: string[] = [];
  for (const r of rules) {
    const word = r.word.trim();
    const say = r.say.trim();
    if (!word || !say || word.includes('/')) continue;
    tone.push(`${word}/${say}`);
  }
  return tone.length > 0 ? { tone } : undefined;
}

export type Doubao3ServerEvent =
  | { event: 'ready'; session_id?: string }
  | { event: 'audio'; audio: Buffer }
  | { event: 'alignment'; text?: string }
  | { event: 'final'; is_final?: boolean; reason?: string }
  | {
      event: 'error';
      type?: string;
      code?: string;
      message: string;
      param?: string | null;
      request_id?: string;
    };

function extractErrorObject(obj: Record<string, unknown>, fallbackRequestId?: string): Doubao3ServerEvent {
  const errObj =
    obj.error && typeof obj.error === 'object' && !Array.isArray(obj.error)
      ? (obj.error as Record<string, unknown>)
      : obj;
  const type = typeof errObj.type === 'string' ? errObj.type : undefined;
  const code = typeof errObj.code === 'string' ? errObj.code : undefined;
  const message =
    typeof errObj.message === 'string' && errObj.message
      ? errObj.message
      : code || type || '未知错误';
  const param = typeof errObj.param === 'string' ? errObj.param : errObj.param === null ? null : undefined;
  const request_id =
    typeof errObj.request_id === 'string' && errObj.request_id
      ? errObj.request_id
      : fallbackRequestId;
  return {
    event: 'error',
    ...(type ? { type } : {}),
    ...(code ? { code } : {}),
    message,
    ...(param !== undefined ? { param } : {}),
    ...(request_id ? { request_id } : {}),
  };
}

/** 解析单行 3.0 服务端事件 JSON（适用于 HTTP JSONL 与 WebSocket 文本消息） */
export function parseDoubao3EventLine(line: string, fallbackRequestId?: string): Doubao3ServerEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    throw new DoubaoError('豆包 3.0 朗读返回了非法 JSON', {
      logid: fallbackRequestId,
      reasonKey: 'tts3-bad-json',
    });
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new DoubaoError('豆包 3.0 朗读返回了非对象事件', {
      logid: fallbackRequestId,
      reasonKey: 'tts3-bad-event',
    });
  }
  const ev = obj.event;
  if (ev === 'ready') {
    return {
      event: 'ready',
      ...(typeof obj.session_id === 'string' && obj.session_id ? { session_id: obj.session_id } : {}),
    };
  }
  if (ev === 'audio') {
    const b64 = typeof obj.audio === 'string' ? obj.audio : '';
    return {
      event: 'audio',
      audio: b64 ? Buffer.from(b64, 'base64') : Buffer.alloc(0),
    };
  }
  if (ev === 'alignment') {
    return {
      event: 'alignment',
      ...(typeof obj.text === 'string' ? { text: obj.text } : {}),
    };
  }
  if (ev === 'final') {
    return {
      event: 'final',
      ...(typeof obj.is_final === 'boolean' ? { is_final: obj.is_final } : {}),
      ...(typeof obj.reason === 'string' ? { reason: obj.reason } : {}),
    };
  }
  if (ev === 'error' || obj.error) {
    return extractErrorObject(obj, fallbackRequestId);
  }
  return null;
}

/** 将 3.0 error 事件转为 DoubaoError */
export function doubao3ErrorFromEvent(
  ev: Extract<Doubao3ServerEvent, { event: 'error' }>,
  httpStatus?: number,
): DoubaoError {
  const codePart = ev.code ? ` (${ev.code})` : ev.type ? ` (${ev.type})` : '';
  return new DoubaoError(`豆包 3.0 朗读失败${codePart}: ${ev.message}`, {
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(ev.request_id ? { logid: ev.request_id } : {}),
    reasonKey: ev.code ? `tts3:${ev.code}` : httpStatus !== undefined ? `http:${httpStatus}` : 'tts3-error',
  });
}

/** 解析 3.0 HTTP 单向流式 JSONL 响应，拼接原始 PCM 并校验 final 结束事件 */
export function parseDoubao3Jsonl(
  raw: string,
  fallbackRequestId?: string,
): { pcm: Buffer; sessionId?: string } {
  const chunks: Buffer[] = [];
  let finished = false;
  let sessionId: string | undefined;

  for (const line of raw.split(/\r?\n/)) {
    const ev = parseDoubao3EventLine(line, fallbackRequestId);
    if (!ev) continue;
    if (ev.event === 'ready') {
      if (ev.session_id) sessionId = ev.session_id;
    } else if (ev.event === 'audio') {
      if (ev.audio.length > 0) chunks.push(ev.audio);
    } else if (ev.event === 'final') {
      if (ev.reason === TTS3_FINAL_REASON_CLOSED || ev.is_final === true) {
        finished = true;
      }
    } else if (ev.event === 'error') {
      throw doubao3ErrorFromEvent(ev);
    }
  }

  if (!finished) {
    throw new DoubaoError('豆包 3.0 朗读未收到结束帧', {
      logid: fallbackRequestId,
      reasonKey: 'tts3-incomplete',
    });
  }
  return { pcm: Buffer.concat(chunks), ...(sessionId ? { sessionId } : {}) };
}

// ───────────── 3.0 WebSocket 客户端事件编码 ─────────────

export interface Doubao3InitPayloadParams {
  speed: number;
  sessionId?: string;
  languageCode?: string;
  pronunciation?: readonly SpeechPronunciationRule[];
  sampleRate?: number;
}

export function buildDoubao3InitEvent(params: Doubao3InitPayloadParams): Record<string, unknown> {
  const dict = buildPronunciationDictionary(params.pronunciation);
  return {
    event: 'init',
    model_id: DOUBAO3_TTS_MODEL_ID,
    output_format: {
      format: 'pcm',
      sample_rate: params.sampleRate ?? DOUBAO3_TTS_SAMPLE_RATE,
    },
    voice_settings: {
      speed: clampTts3Speed(params.speed),
    },
    ...(params.sessionId ? { session_id: params.sessionId } : {}),
    ...(params.languageCode ? { language_code: params.languageCode } : {}),
    ...(dict ? { pronunciation_dictionary: dict } : {}),
  };
}

export function encodeDoubao3InitEvent(params: Doubao3InitPayloadParams): string {
  return JSON.stringify(buildDoubao3InitEvent(params));
}

export function encodeDoubao3TextEvent(content: string): string {
  return JSON.stringify({ event: 'text', content });
}

export function encodeDoubao3FlushEvent(): string {
  return JSON.stringify({ event: 'flush' });
}

export function encodeDoubao3InterruptEvent(): string {
  return JSON.stringify({ event: 'interrupt' });
}

export function encodeDoubao3CloseEvent(): string {
  return JSON.stringify({ event: 'close' });
}

// ───────────── HTTP 单向流式客户端 ─────────────

export interface Doubao3SpeechOptions {
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

export interface Doubao3TtsParams {
  apiKey: string;
  voice: string;
  speed: number;
  languageCode?: string;
  pronunciation?: readonly SpeechPronunciationRule[];
  sessionId?: string;
}

export class Doubao3Speech {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutMs: number;

  constructor(opts: Doubao3SpeechOptions = {}) {
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** 合成单段文本为 24kHz 16-bit PCM；遇 text_too_long 自动切小重试 */
  async synthesizePcm(
    text: string,
    params: Doubao3TtsParams,
    depth = 0,
  ): Promise<{ pcm: Buffer; requestId: string; sessionId?: string }> {
    const requestId = crypto.randomUUID();
    const dict = buildPronunciationDictionary(params.pronunciation);
    const body: Record<string, unknown> = {
      text,
      model_id: DOUBAO3_TTS_MODEL_ID,
      output_format: {
        format: 'pcm',
        sample_rate: DOUBAO3_TTS_SAMPLE_RATE,
      },
      voice_settings: {
        speed: clampTts3Speed(params.speed),
      },
      ...(params.languageCode ? { language_code: params.languageCode } : {}),
      ...(dict ? { pronunciation_dictionary: dict } : {}),
      ...(params.sessionId ? { session_id: params.sessionId } : {}),
    };

    let res: Response;
    try {
      res = await this.fetchImpl(doubao3HttpUrl(params.voice), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': params.apiKey,
          'X-Request-Id': requestId,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      const isTimeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      throw new DoubaoError(
        isTimeout ? '豆包 3.0 朗读请求超时' : `豆包 3.0 朗读网络异常: ${e instanceof Error ? e.message : String(e)}`,
        { logid: requestId, reasonKey: isTimeout ? 'timeout' : 'network' },
      );
    }

    const respReqId = res.headers.get('x-request-id') ?? res.headers.get('x-tt-logid') ?? requestId;
    const rawText = await res.text();

    if (!res.ok) {
      let err: DoubaoError | null = null;
      try {
        const parsed = parseDoubao3EventLine(rawText, respReqId);
        if (parsed && parsed.event === 'error') {
          err = doubao3ErrorFromEvent(parsed, res.status);
        }
      } catch {
        // 非 JSON 错误体，回退通用 HTTP 错误
      }
      if (!err) {
        err = new DoubaoError(`豆包 3.0 朗读 HTTP ${res.status}: ${rawText.slice(0, 200)}`, {
          httpStatus: res.status,
          logid: respReqId,
        });
      }
      if (err.reasonKey === 'tts3:text_too_long' && depth < MAX_SPLIT_RETRY_DEPTH && text.length > 40) {
        return this.splitAndSynthesize(text, params, depth);
      }
      throw err;
    }

    try {
      const parsed = parseDoubao3Jsonl(rawText, respReqId);
      return { pcm: parsed.pcm, requestId: respReqId, ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}) };
    } catch (e) {
      if (
        e instanceof DoubaoError &&
        e.reasonKey === 'tts3:text_too_long' &&
        depth < MAX_SPLIT_RETRY_DEPTH &&
        text.length > 40
      ) {
        return this.splitAndSynthesize(text, params, depth);
      }
      throw e;
    }
  }

  private async splitAndSynthesize(
    text: string,
    params: Doubao3TtsParams,
    depth: number,
  ): Promise<{ pcm: Buffer; requestId: string; sessionId?: string }> {
    const parts = splitLong(text, Math.max(40, Math.floor(text.length / 2)));
    if (parts.length <= 1) {
      throw new DoubaoError('豆包 3.0 朗读文本超长且无法继续拆分', { reasonKey: 'tts3:text_too_long' });
    }
    const pcms: Buffer[] = [];
    let lastReqId = '';
    let lastSessionId: string | undefined;
    for (const part of parts) {
      const sub = await this.synthesizePcm(part, params, depth + 1);
      pcms.push(sub.pcm);
      lastReqId = sub.requestId;
      if (sub.sessionId) lastSessionId = sub.sessionId;
    }
    return { pcm: Buffer.concat(pcms), requestId: lastReqId, ...(lastSessionId ? { sessionId: lastSessionId } : {}) };
  }

  /** 合成单段为 WAV（复用 trimSilence / normalizeLoudness / appendSilence / encodeWav） */
  async synthesizeWav(
    seg: SpeechSegment,
    params: Doubao3TtsParams,
  ): Promise<{ wav: Buffer; requestId: string; sessionId?: string }> {
    const { pcm, requestId, sessionId } = await this.synthesizePcm(seg.text, params);
    const samples = pcm16ToFloat32(pcm);
    const trimmed = trimSilence(samples, DOUBAO3_TTS_SAMPLE_RATE);
    const normalized = normalizeLoudness(trimmed);
    const withPause = appendSilence(normalized, DOUBAO3_TTS_SAMPLE_RATE, PAUSE_MS[seg.pause]);
    return {
      wav: encodeWav(withPause, DOUBAO3_TTS_SAMPLE_RATE),
      requestId,
      ...(sessionId ? { sessionId } : {}),
    };
  }
}

// ───────────── WebSocket 双向流式客户端 ─────────────

export interface Doubao3WebSocketLike {
  on(event: 'open', listener: () => void): unknown;
  on(event: 'message', listener: (data: RawData) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): unknown;
  on(event: 'upgrade', listener: (res: IncomingMessage) => void): unknown;
  send(data: string | Buffer): void;
  close(): void;
}

export interface Doubao3BidiClientOptions {
  apiKey: string;
  createWebSocket?: (url: string, headers: Record<string, string>) => Doubao3WebSocketLike;
  connectTimeoutMs?: number;
  /** finishSession 时是否直接发送 close（默认 false，发送 flush 以便复用连接） */
  closeOnFinish?: boolean;
}

export interface Doubao3BidiSessionParams {
  voice: string;
  speed: number;
  sectionId?: string;
  languageCode?: string;
  pronunciation?: readonly SpeechPronunciationRule[];
  onAudio: (pcm: Buffer) => void;
  onDone: () => void;
  onError: (err: DoubaoError) => void;
}

interface Active3Session {
  id: string;
  ready: boolean;
  canceling: boolean;
  finishing: boolean;
  pendingTexts: string[];
  finishRequested: boolean;
  finishClose: boolean;
  onAudio: (pcm: Buffer) => void;
  onDone: () => void;
  onError: (err: DoubaoError) => void;
}

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return Buffer.from(data as Uint8Array).toString('utf8');
}

/**
 * 豆包 3.0 双向流式 TTS 客户端：
 * - 连接 wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/{voice_id}/streaming-input
 * - 发送 init → 等待 ready → 发送 text 增量 → 发送 flush（复用连接）或 close（结束连接）
 * - cancelSession 时发送 interrupt 并重置连接（避免打断后同连接状态不确定）
 */
export class Doubao3BidiTtsClient {
  private readonly apiKey: string;
  private readonly wsFactory: (url: string, headers: Record<string, string>) => Doubao3WebSocketLike;
  private readonly connectTimeoutMs: number;
  private readonly closeOnFinish: boolean;

  private ws: Doubao3WebSocketLike | null = null;
  private wsReady = false;
  private initKey: string | null = null;
  private closed = false;
  private _requestId: string | undefined;
  private _sessionId: string | undefined;
  private session: Active3Session | null = null;

  constructor(opts: Doubao3BidiClientOptions) {
    this.apiKey = opts.apiKey;
    this.wsFactory = opts.createWebSocket ?? ((url, headers) => new WebSocket(url, { agent: speechAgent(url), headers }));
    this.connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.closeOnFinish = opts.closeOnFinish ?? false;
  }

  get logid(): string | undefined {
    return this._requestId;
  }

  get sessionId(): string | undefined {
    return this._sessionId;
  }

  /** 开启新一轮合成会话；同配置且连接可用时复用长连接，否则建立新连接并完成 init → ready 握手 */
  async startSession(params: Doubao3BidiSessionParams): Promise<string> {
    if (this.closed) {
      throw new DoubaoError('豆包 3.0 流式朗读客户端已关闭', { reasonKey: 'tts3-closed' });
    }
    if (this.session) {
      await this.cancelSession();
    }

    const key = JSON.stringify([
      params.voice,
      clampTts3Speed(params.speed),
      params.sectionId ?? '',
      params.languageCode ?? '',
      params.pronunciation ?? [],
    ]);

    const sessId = crypto.randomUUID();
    const sess: Active3Session = {
      id: sessId,
      ready: false,
      canceling: false,
      finishing: false,
      pendingTexts: [],
      finishRequested: false,
      finishClose: this.closeOnFinish,
      onAudio: params.onAudio,
      onDone: params.onDone,
      onError: params.onError,
    };

    // 连接已就绪且配置未变：直接复用
    if (this.ws && this.wsReady && this.initKey === key) {
      sess.ready = true;
      this.session = sess;
      return this._sessionId ?? sessId;
    }

    if (proxyPending()) await waitProxyReady();
    // 配置变更或尚无连接：重建连接并完成 init → ready
    this.resetConnection();
    this.session = sess;
    await this.openAndInit(params, key, sess);
    return this._sessionId ?? sessId;
  }

  private openAndInit(
    params: Doubao3BidiSessionParams,
    key: string,
    sess: Active3Session,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const requestId = crypto.randomUUID();
      this._requestId = requestId;
      this._sessionId = undefined;

      const headers: Record<string, string> = {
        'X-Api-Key': this.apiKey,
        'X-Request-Id': requestId,
      };
      const ws = this.wsFactory(doubao3WsUrl(params.voice), headers);
      this.ws = ws;
      this.wsReady = false;
      this.initKey = key;

      const finishHandshake = (err: DoubaoError | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          if (this.ws === ws) this.resetConnection();
          if (this.session === sess) this.session = null;
          reject(err);
        } else {
          resolve();
        }
      };

      const timer = setTimeout(() => {
        finishHandshake(
          new DoubaoError('豆包 3.0 流式朗读连接超时', {
            logid: this._requestId,
            reasonKey: 'timeout',
          }),
        );
      }, this.connectTimeoutMs);

      ws.on('upgrade', (res: IncomingMessage) => {
        const hdr = res.headers['x-request-id'] ?? res.headers['x-tt-logid'];
        if (typeof hdr === 'string' && hdr) this._requestId = hdr;
        else if (Array.isArray(hdr) && hdr[0]) this._requestId = hdr[0];
      });

      ws.on('open', () => {
        if (this.ws !== ws) return;
        try {
          ws.send(
            encodeDoubao3InitEvent({
              speed: params.speed,
              sessionId: params.sectionId,
              languageCode: params.languageCode,
              pronunciation: params.pronunciation,
            }),
          );
        } catch (e) {
          finishHandshake(
            new DoubaoError(
              `豆包 3.0 流式朗读发送 init 失败: ${e instanceof Error ? e.message : String(e)}`,
              { logid: this._requestId, reasonKey: 'tts3-send' },
            ),
          );
        }
      });

      ws.on('message', (data) => {
        if (this.ws !== ws) return;
        this.handleMessage(ws, data, settled ? null : finishHandshake);
      });

      ws.on('error', (err) => {
        const dErr = new DoubaoError(`豆包 3.0 流式朗读连接失败: ${err.message}`, {
          logid: this._requestId,
          reasonKey: 'network',
        });
        if (!settled) {
          finishHandshake(dErr);
        } else if (this.ws === ws) {
          this.handleDisconnect(dErr);
        }
      });

      ws.on('close', (code) => {
        const dErr = new DoubaoError(`豆包 3.0 流式朗读连接关闭 (${code})`, {
          logid: this._requestId,
          reasonKey: `tts3-close:${code}`,
        });
        if (!settled) {
          finishHandshake(dErr);
        } else if (this.ws === ws) {
          this.handleDisconnect(dErr);
        }
      });
    });
  }

  /** 向当前会话追加增量文本 */
  sendText(text: string): void {
    const sess = this.session;
    if (!sess || sess.canceling || sess.finishing || !text) return;
    if (!sess.ready || !this.ws || !this.wsReady) {
      sess.pendingTexts.push(text);
      return;
    }
    this.ws.send(encodeDoubao3TextEvent(text));
  }

  /** 通知当前轮文本已全部发送完毕（默认发送 flush 复用连接；close=true 时发送 close） */
  finishSession(opts?: { close?: boolean }): void {
    const sess = this.session;
    if (!sess || sess.canceling || sess.finishing) return;
    sess.finishing = true;
    const shouldClose = opts?.close ?? sess.finishClose;
    sess.finishClose = shouldClose;
    if (!sess.ready || !this.ws || !this.wsReady) {
      sess.finishRequested = true;
      return;
    }
    this.ws.send(shouldClose ? encodeDoubao3CloseEvent() : encodeDoubao3FlushEvent());
  }

  /** 取消当前会话：发送 interrupt 并断开连接，保证下一轮从干净连接开始 */
  async cancelSession(): Promise<void> {
    const sess = this.session;
    if (!sess) return;
    sess.canceling = true;
    sess.pendingTexts = [];
    this.session = null;
    if (this.ws && this.wsReady) {
      try {
        this.ws.send(encodeDoubao3InterruptEvent());
      } catch {
        /* ignore */
      }
    }
    this.resetConnection();
  }

  /** 关闭整个客户端与底层连接 */
  close(): void {
    this.closed = true;
    if (this.session) {
      this.session.canceling = true;
      this.session = null;
    }
    if (this.ws && this.wsReady) {
      try {
        this.ws.send(encodeDoubao3CloseEvent());
      } catch {
        /* ignore */
      }
    }
    this.resetConnection();
  }

  private resetConnection(): void {
    const ws = this.ws;
    this.ws = null;
    this.wsReady = false;
    this.initKey = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
  }

  private handleDisconnect(err: DoubaoError): void {
    this.ws = null;
    this.wsReady = false;
    this.initKey = null;
    const sess = this.session;
    if (sess) {
      this.session = null;
      if (!sess.canceling) sess.onError(err);
    }
  }

  private handleMessage(
    ws: Doubao3WebSocketLike,
    data: RawData,
    finishHandshake: ((err: DoubaoError | null) => void) | null,
  ): void {
    let ev: Doubao3ServerEvent | null;
    try {
      ev = parseDoubao3EventLine(rawDataToString(data), this._requestId);
    } catch (e) {
      const dErr =
        e instanceof DoubaoError
          ? e
          : new DoubaoError(`豆包 3.0 流式朗读解析失败: ${e instanceof Error ? e.message : String(e)}`, {
              logid: this._requestId,
              reasonKey: 'tts3-parse',
            });
      if (finishHandshake) {
        finishHandshake(dErr);
      } else {
        this.handleDisconnect(dErr);
      }
      return;
    }
    if (!ev) return;

    if (ev.event === 'ready') {
      if (ev.session_id) this._sessionId = ev.session_id;
      this.wsReady = true;
      const sess = this.session;
      if (sess && !sess.canceling) {
        sess.ready = true;
        const queued = sess.pendingTexts.splice(0);
        for (const chunk of queued) {
          ws.send(encodeDoubao3TextEvent(chunk));
        }
        if (sess.finishRequested) {
          sess.finishRequested = false;
          ws.send(sess.finishClose ? encodeDoubao3CloseEvent() : encodeDoubao3FlushEvent());
        }
      }
      finishHandshake?.(null);
      return;
    }

    if (ev.event === 'audio') {
      const sess = this.session;
      if (!sess || sess.canceling) return;
      if (ev.audio.length > 0) sess.onAudio(ev.audio);
      return;
    }

    if (ev.event === 'final') {
      const sess = this.session;
      const isClosed = ev.reason === TTS3_FINAL_REASON_CLOSED;
      if (isClosed) {
        this.resetConnection();
      }
      if (!sess) return;
      this.session = null;
      if (!sess.canceling) sess.onDone();
      return;
    }

    if (ev.event === 'error') {
      const dErr = doubao3ErrorFromEvent(ev);
      if (finishHandshake) {
        finishHandshake(dErr);
      } else {
        const sess = this.session;
        this.session = null;
        this.resetConnection();
        if (sess && !sess.canceling) sess.onError(dErr);
      }
    }
  }
}
