// 豆包语音云端实现：
// - 朗读（TTS）：HTTP 单向流式接口（seed-tts-2.0），按行返回 NDJSON，PCM 24kHz → 复用本机后处理链生成 WAV
// - 识别（STT）：WebSocket 二进制帧协议（volc.seedasr.sauc.duration），16kHz PCM 按 200ms 分包发送，支持热词
import { proxyPending, waitProxyReady } from '../proxy/runtime.js';
import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import zlib from 'node:zlib';
import WebSocket, { type RawData } from 'ws';
import { speechAgent } from './speechAgent.js';
import { buildHotwords } from './config.js';
import { PAUSE_MS, type SpeechSegment, splitLong } from './text.js';
import { appendSilence, encodeWav, normalizeLoudness, pcm16ToFloat32, resamplePcm16, trimSilence } from './wav.js';

export const DOUBAO_TTS_URL = 'https://openspeech.bytedance.com/api/v3/tts/unidirectional';
export const DOUBAO_TTS_RESOURCE_ID = 'seed-tts-2.0';
export const DOUBAO_TTS_SAMPLE_RATE = 24000;
export const DOUBAO_TTS_MAX_SEG = 300;
export const DOUBAO_TTS_CODE_OK = 20000000;
export const DOUBAO_TTS_CODE_TEXT_TOO_LONG = 40402003;

export const DOUBAO_STT_URL = 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async';
export const DOUBAO_STT_RESOURCE_ID = 'volc.seedasr.sauc.duration';
export const DOUBAO_STT_SAMPLE_RATE = 16000;
/** 16kHz 单声道 16-bit PCM，每包 200ms = 6400 字节 */
export const DOUBAO_STT_CHUNK_BYTES = DOUBAO_STT_SAMPLE_RATE * 2 * 0.2;

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_SPLIT_RETRY_DEPTH = 3;

// WebSocket 二进制帧常量（大端）
export const FRAME_VERSION_HEADER = 0x11;
export const MSG_FULL_CLIENT_REQ = 0b0001;
export const MSG_AUDIO_ONLY_REQ = 0b0010;
export const MSG_FULL_SERVER_RES = 0b1001;
export const MSG_ERROR_RES = 0b1111;

export const FLAG_NONE = 0b0000;
export const FLAG_POS_SEQ = 0b0001;
export const FLAG_LAST_NO_SEQ = 0b0010;
export const FLAG_NEG_SEQ_LAST = 0b0011;

export const SER_RAW = 0b0000;
export const SER_JSON = 0b0001;
export const COMP_NONE = 0b0000;
export const COMP_GZIP = 0b0001;

export class DoubaoError extends Error {
  readonly code?: number;
  readonly httpStatus?: number;
  readonly logid?: string;
  readonly reasonKey: string;

  constructor(
    message: string,
    opts?: { code?: number; httpStatus?: number; logid?: string; reasonKey?: string },
  ) {
    super(message);
    this.name = 'DoubaoError';
    this.code = opts?.code;
    this.httpStatus = opts?.httpStatus;
    this.logid = opts?.logid;
    this.reasonKey =
      opts?.reasonKey ??
      (opts?.code !== undefined
        ? `code:${opts.code}`
        : opts?.httpStatus !== undefined
          ? `http:${opts.httpStatus}`
          : message.slice(0, 60));
  }
}

/** Cosyee 语速（0.5–2.0，默认 1.0）→ 豆包 speech_rate（[-50, 100]，100 = 2 倍速） */
export function speedToSpeechRate(speed: number): number {
  if (!Number.isFinite(speed)) return 0;
  return Math.max(-50, Math.min(100, Math.round((speed - 1.0) * 100)));
}

/** 尝试从非 2xx HTTP 响应体（单对象 JSON 或 NDJSON）里提取豆包错误码和消息 */
function extractDoubaoHttpError(raw: string): { code: number; message: string } | null {
  const tryLine = (s: string): { code: number; message: string } | null => {
    const trimmed = s.trim();
    if (!trimmed) return null;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (obj && typeof obj === 'object' && typeof obj.code === 'number' && obj.code !== 0) {
        return { code: obj.code, message: typeof obj.message === 'string' ? obj.message : '' };
      }
    } catch {
      // ignore non-JSON
    }
    return null;
  };
  const whole = tryLine(raw);
  if (whole) return whole;
  for (const line of raw.split(/\r?\n/)) {
    const hit = tryLine(line);
    if (hit) return hit;
  }
  return null;
}

/** 解析豆包单向流式 TTS 返回的按行 JSON（NDJSON），拼出原始 PCM 并校验结束帧 code=20000000 */
export function parseTtsNdjson(raw: string, logid?: string): Buffer {
  const chunks: Buffer[] = [];
  let finished = false;
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      throw new DoubaoError('豆包朗读返回了非法 JSON', { logid, reasonKey: 'tts-bad-json' });
    }
    const code = typeof obj.code === 'number' ? obj.code : 0;
    const message = typeof obj.message === 'string' ? obj.message : '';
    if (code === DOUBAO_TTS_CODE_OK) {
      finished = true;
      continue;
    }
    if (code !== 0) {
      throw new DoubaoError(`豆包朗读失败 (${code}): ${message || '未知错误'}`, { code, logid });
    }
    if (typeof obj.data === 'string' && obj.data.length > 0) {
      chunks.push(Buffer.from(obj.data, 'base64'));
    }
  }
  if (!finished) {
    throw new DoubaoError('豆包朗读未收到结束帧', { logid, reasonKey: 'tts-incomplete' });
  }
  return Buffer.concat(chunks);
}

/** 编码 STT full client request 帧（4 字节 header + uint32BE 长度 + JSON） */
export function encodeFullClientRequest(payload: Record<string, unknown>): Buffer {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const buf = Buffer.alloc(8 + body.length);
  buf[0] = FRAME_VERSION_HEADER;
  buf[1] = (MSG_FULL_CLIENT_REQ << 4) | FLAG_NONE;
  buf[2] = (SER_JSON << 4) | COMP_NONE;
  buf[3] = 0x00;
  buf.writeUInt32BE(body.length, 4);
  body.copy(buf, 8);
  return buf;
}

/** 编码 STT audio-only 帧（最后一包 flags=0b0010） */
export function encodeAudioOnlyRequest(pcmChunk: Buffer, isLast: boolean): Buffer {
  const buf = Buffer.alloc(8 + pcmChunk.length);
  buf[0] = FRAME_VERSION_HEADER;
  buf[1] = (MSG_AUDIO_ONLY_REQ << 4) | (isLast ? FLAG_LAST_NO_SEQ : FLAG_NONE);
  buf[2] = (SER_RAW << 4) | COMP_NONE;
  buf[3] = 0x00;
  buf.writeUInt32BE(pcmChunk.length, 4);
  pcmChunk.copy(buf, 8);
  return buf;
}

export type DecodedServerFrame =
  | {
      kind: 'response';
      sequence?: number;
      isLast: boolean;
      payload: Record<string, unknown>;
      text?: string;
    }
  | {
      kind: 'error';
      code: number;
      message: string;
    };

/** 解码 STT 服务端二进制帧（支持 full server response 与 error frame，兼容 gzip 压缩） */
export function decodeServerFrame(buf: Buffer): DecodedServerFrame {
  if (buf.length < 4) {
    throw new DoubaoError(`豆包识别帧长度不足 (${buf.length})`, { reasonKey: 'stt-short-frame' });
  }
  const headerSize = (buf[0]! & 0x0f) * 4;
  const msgType = (buf[1]! >> 4) & 0x0f;
  const flags = buf[1]! & 0x0f;
  const serialization = (buf[2]! >> 4) & 0x0f;
  const compression = buf[2]! & 0x0f;

  if (headerSize < 4 || buf.length < headerSize) {
    throw new DoubaoError('豆包识别帧头非法', { reasonKey: 'stt-bad-header' });
  }

  let offset = headerSize;

  if (msgType === MSG_ERROR_RES) {
    if (buf.length < offset + 8) {
      throw new DoubaoError('豆包识别错误帧截断', { reasonKey: 'stt-truncated-error' });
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
      // 纯文本错误消息
    }
    return { kind: 'error', code, message };
  }

  if (msgType !== MSG_FULL_SERVER_RES) {
    throw new DoubaoError(`未知豆包识别帧类型: ${msgType}`, { reasonKey: `stt-msg:${msgType}` });
  }

  let sequence: number | undefined;
  if ((flags & FLAG_POS_SEQ) !== 0) {
    if (buf.length < offset + 4) {
      throw new DoubaoError('豆包识别响应缺少序号', { reasonKey: 'stt-truncated-seq' });
    }
    sequence = buf.readInt32BE(offset);
    offset += 4;
  }

  if (buf.length < offset + 4) {
    throw new DoubaoError('豆包识别响应缺少负载长度', { reasonKey: 'stt-truncated-len' });
  }
  const payloadSize = buf.readUInt32BE(offset);
  offset += 4;
  const rawPayload = buf.subarray(offset, offset + payloadSize);
  const body = compression === COMP_GZIP ? zlib.gunzipSync(rawPayload) : rawPayload;

  let payload: Record<string, unknown> = {};
  if (serialization === SER_JSON && body.length > 0) {
    try {
      payload = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
    } catch {
      throw new DoubaoError('豆包识别响应 JSON 非法', { reasonKey: 'stt-bad-json' });
    }
  }

  const result = payload.result as Record<string, unknown> | undefined;
  const text = typeof result?.text === 'string' ? result.text : undefined;
  const isLast =
    (flags & FLAG_LAST_NO_SEQ) !== 0 ||
    (sequence !== undefined && sequence < 0) ||
    payload.is_last_package === true;

  return {
    kind: 'response',
    ...(sequence !== undefined ? { sequence } : {}),
    isLast,
    payload,
    ...(text !== undefined ? { text } : {}),
  };
}

/** 可注入的 WebSocket 最小接口（默认使用 ws） */
export interface DoubaoWebSocketLike {
  on(event: 'open', listener: () => void): unknown;
  on(event: 'message', listener: (data: RawData) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): unknown;
  on(event: 'upgrade', listener: (res: IncomingMessage) => void): unknown;
  send(data: Buffer): void;
  close(): void;
}

export interface DoubaoSpeechOptions {
  fetch?: typeof globalThis.fetch;
  createWebSocket?: (url: string, headers: Record<string, string>) => DoubaoWebSocketLike;
  timeoutMs?: number;
  uid?: string;
}

export interface DoubaoTtsParams {
  apiKey: string;
  voice: string;
  speed: number;
}

export interface DoubaoSttParams {
  apiKey: string;
  hotwords?: readonly string[];
}

export function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return Buffer.from(data as Uint8Array);
}

export class DoubaoSpeech {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly wsFactory: (url: string, headers: Record<string, string>) => DoubaoWebSocketLike;
  private readonly timeoutMs: number;
  private readonly uid: string;

  constructor(opts: DoubaoSpeechOptions = {}) {
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.wsFactory = opts.createWebSocket ?? ((url, headers) => new WebSocket(url, { agent: speechAgent(url), headers }));
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.uid = opts.uid ?? 'cosyee';
  }

  /** 合成单段文本为 24kHz 16-bit PCM；遇 40402003 文本超长自动切小重试 */
  async synthesizePcm(
    text: string,
    params: DoubaoTtsParams,
    depth = 0,
  ): Promise<{ pcm: Buffer; logid?: string }> {
    const requestId = crypto.randomUUID();
    const body = {
      user: { uid: this.uid },
      req_params: {
        text,
        speaker: params.voice,
        audio_params: {
          format: 'pcm',
          sample_rate: DOUBAO_TTS_SAMPLE_RATE,
          speech_rate: speedToSpeechRate(params.speed),
        },
        additions: JSON.stringify({ explicit_language: 'zh-cn' }),
      },
    };

    let res: Response;
    try {
      res = await this.fetchImpl(DOUBAO_TTS_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': params.apiKey,
          'X-Api-Resource-Id': DOUBAO_TTS_RESOURCE_ID,
          'X-Api-Request-Id': requestId,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      const isTimeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      throw new DoubaoError(
        isTimeout ? '豆包朗读请求超时' : `豆包朗读网络异常: ${e instanceof Error ? e.message : String(e)}`,
        { reasonKey: isTimeout ? 'timeout' : 'network' },
      );
    }

    const logid = res.headers.get('x-tt-logid') ?? undefined;
    const rawText = await res.text();
    if (!res.ok) {
      const parsed = extractDoubaoHttpError(rawText);
      if (parsed) {
        throw new DoubaoError(`豆包朗读失败 (${parsed.code}): ${parsed.message || '未知错误'}`, {
          code: parsed.code,
          httpStatus: res.status,
          logid,
        });
      }
      throw new DoubaoError(`豆包朗读 HTTP ${res.status}: ${rawText.slice(0, 200)}`, {
        httpStatus: res.status,
        logid,
      });
    }

    try {
      const pcm = parseTtsNdjson(rawText, logid);
      return { pcm, logid };
    } catch (e) {
      if (
        e instanceof DoubaoError &&
        e.code === DOUBAO_TTS_CODE_TEXT_TOO_LONG &&
        depth < MAX_SPLIT_RETRY_DEPTH &&
        text.length > 40
      ) {
        const parts = splitLong(text, Math.max(40, Math.floor(text.length / 2)));
        if (parts.length > 1) {
          const pcms: Buffer[] = [];
          let lastLogid = logid;
          for (const part of parts) {
            const sub = await this.synthesizePcm(part, params, depth + 1);
            pcms.push(sub.pcm);
            if (sub.logid) lastLogid = sub.logid;
          }
          return { pcm: Buffer.concat(pcms), logid: lastLogid };
        }
      }
      throw e;
    }
  }

  /** 合成单段为 WAV（复用 trimSilence / normalizeLoudness / appendSilence / encodeWav） */
  async synthesizeWav(
    seg: SpeechSegment,
    params: DoubaoTtsParams,
  ): Promise<{ wav: Buffer; logid?: string }> {
    const { pcm, logid } = await this.synthesizePcm(seg.text, params);
    const samples = pcm16ToFloat32(pcm);
    const trimmed = trimSilence(samples, DOUBAO_TTS_SAMPLE_RATE);
    const normalized = normalizeLoudness(trimmed);
    const withPause = appendSilence(normalized, DOUBAO_TTS_SAMPLE_RATE, PAUSE_MS[seg.pause]);
    return { wav: encodeWav(withPause, DOUBAO_TTS_SAMPLE_RATE), logid };
  }

  /** 识别单声道 16-bit PCM（非 16kHz 自动重采样，按 200ms 分包发送） */
  async transcribe(
    pcm: Buffer,
    rate: number,
    params: DoubaoSttParams,
  ): Promise<{ text: string; logid?: string; audioSeconds: number }> {
    const pcm16k = resamplePcm16(pcm, rate, DOUBAO_STT_SAMPLE_RATE);
    if (pcm16k.length < DOUBAO_STT_CHUNK_BYTES) {
      return { text: '', audioSeconds: 0 };
    }
    const audioSeconds = pcm16k.length / (DOUBAO_STT_SAMPLE_RATE * 2);

    const requestId = crypto.randomUUID();
    const headers: Record<string, string> = {
      'X-Api-Key': params.apiKey,
      'X-Api-Resource-Id': DOUBAO_STT_RESOURCE_ID,
      'X-Api-Request-Id': requestId,
      'X-Api-Sequence': '-1',
    };

    const hotwords = buildHotwords(params.hotwords ?? []);
    const fullReq = {
      user: { uid: this.uid },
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
        ...(hotwords.length > 0 ? { corpus: { context: JSON.stringify({ hotwords }) } } : {}),
      },
    };

    if (proxyPending()) await waitProxyReady();
    return new Promise<{ text: string; logid?: string; audioSeconds: number }>((resolve, reject) => {
      let settled = false;
      let logid: string | undefined;
      let latestText = '';

      const ws = this.wsFactory(DOUBAO_STT_URL, headers);

      const finish = (err: Error | null, text?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          ws.close();
        } catch {
          // 忽略关闭异常
        }
        if (err) reject(err);
        else resolve({ text: (text ?? '').trim(), logid, audioSeconds });
      };

      const timer = setTimeout(() => {
        finish(new DoubaoError('豆包识别请求超时', { logid, reasonKey: 'timeout' }));
      }, this.timeoutMs);

      ws.on('upgrade', (res) => {
        const hdr = res.headers['x-tt-logid'];
        if (typeof hdr === 'string' && hdr) logid = hdr;
        else if (Array.isArray(hdr) && hdr[0]) logid = hdr[0];
      });

      ws.on('open', () => {
        try {
          ws.send(encodeFullClientRequest(fullReq));
          const total = pcm16k.length;
          for (let offset = 0; offset < total; offset += DOUBAO_STT_CHUNK_BYTES) {
            const end = Math.min(total, offset + DOUBAO_STT_CHUNK_BYTES);
            const isLast = end >= total;
            ws.send(encodeAudioOnlyRequest(pcm16k.subarray(offset, end), isLast));
          }
        } catch (e) {
          finish(
            new DoubaoError(`豆包识别发送失败: ${e instanceof Error ? e.message : String(e)}`, {
              logid,
              reasonKey: 'stt-send',
            }),
          );
        }
      });

      ws.on('message', (data) => {
        try {
          const frame = decodeServerFrame(rawDataToBuffer(data));
          if (frame.kind === 'error') {
            finish(
              new DoubaoError(`豆包识别失败 (${frame.code}): ${frame.message || '未知错误'}`, {
                code: frame.code,
                logid,
              }),
            );
            return;
          }
          if (frame.text !== undefined) {
            latestText = frame.text;
          }
          if (frame.isLast) {
            finish(null, latestText);
          }
        } catch (e) {
          finish(
            e instanceof DoubaoError
              ? e
              : new DoubaoError(`豆包识别解析失败: ${e instanceof Error ? e.message : String(e)}`, {
                  logid,
                  reasonKey: 'stt-parse',
                }),
          );
        }
      });

      ws.on('error', (err) => {
        finish(
          new DoubaoError(`豆包识别连接失败: ${err.message}`, {
            logid,
            reasonKey: 'network',
          }),
        );
      });

      ws.on('close', (code) => {
        if (!settled) {
          finish(
            new DoubaoError(`豆包识别连接提前关闭 (${code})`, {
              logid,
              reasonKey: `stt-close:${code}`,
            }),
          );
        }
      });
    });
  }
}
