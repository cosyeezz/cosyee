// 本机语音服务：朗读（MeloTTS）和语音输入（SenseVoice），都用 sherpa-onnx 在本机 CPU 上跑。
// 运行库、模型首次使用时下载（见 assets.ts），加载后常驻内存；合成、识别都走原生扩展的异步接口，不阻塞事件循环。
import path from 'node:path';
import { createRequire } from 'node:module';
import type { SpeechAssetStatus, SpeechKind } from '@cosyee/shared';
import { ensureModel, ensureRuntime, modelDir, modelReady, numThreads, pendingBytes, runtimeDir, runtimeReady } from './assets.js';
import { PAUSE_MS, type SpeechSegment } from './text.js';
import { appendSilence, encodeWav, joinTranscripts, normalizeLoudness, pcm16ToFloat32, splitAudioChunks, trimSilence } from './wav.js';

/** 未下载好模型时调用合成 / 识别（HTTP 层转成 409） */
export class SpeechNotReady extends Error {}

/** 带时间戳的语音转写段落 */
export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
}

function abortError(): Error {
  const err = new Error('操作已取消');
  err.name = 'AbortError';
  return err;
}

function sleepSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 语音输入上限：3 分钟（超 20s 服务端自动按低能量点切块识别） */
export const MAX_STT_SECONDS = 180;

/** VITS 韵律稳定性参数：略降 noiseScale / noiseScaleW，固定语速 */
const TTS_NOISE_SCALE = 0.5;
const TTS_NOISE_SCALE_W = 0.6;
const TTS_SID = 0;

/** 朗读语速（优先用传入值，其次 COSYEE_TTS_SPEED，默认 1.0，范围 0.5–2.0） */
export function resolveLocalTtsSpeed(speed?: number): number {
  if (typeof speed === 'number' && Number.isFinite(speed) && speed >= 0.5 && speed <= 2.0) return speed;
  const raw = Number(process.env.COSYEE_TTS_SPEED);
  return Number.isFinite(raw) && raw >= 0.5 && raw <= 2.0 ? raw : 1.0;
}

/* sherpa-onnx-node 没有类型声明，只描述用到的部分 */
interface Generated {
  samples: Float32Array;
  sampleRate: number;
}
interface Tts {
  generateAsync(o: { text: string; sid: number; speed: number }): Promise<Generated>;
}
interface Stream {
  acceptWaveform(o: { samples: Float32Array; sampleRate: number }): void;
}
interface Recognizer {
  createStream(): Stream;
  decodeAsync(s: Stream): Promise<{ text?: string }>;
}
interface Sherpa {
  OfflineTts: { createAsync(c: unknown): Promise<Tts> };
  OfflineRecognizer: { createAsync(c: unknown): Promise<Recognizer> };
}

/** 44.1kHz → 22.05kHz（两两取平均）：人声足够清楚，传给手机的数据少一半 */
function halve(a: Generated): Generated {
  if (a.sampleRate < 32000) return a;
  const n = a.samples.length >> 1;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = (a.samples[2 * i]! + a.samples[2 * i + 1]!) / 2;
  return { samples: out, sampleRate: a.sampleRate / 2 };
}

export class LocalSpeech {
  private jobs: Partial<Record<SpeechKind, Promise<void>>> = {};
  private progress: Record<SpeechKind, { received: number; total: number }> = {
    tts: { received: 0, total: 0 },
    stt: { received: 0, total: 0 },
  };
  private errors: Partial<Record<SpeechKind, string>> = {};
  private sherpa: Sherpa | null = null;
  private tts: Promise<Tts> | null = null;
  private ttsLoadedSpeed: number | null = null;
  private stt: Promise<Recognizer> | null = null;
  /** 合成串行执行：同一个模型句柄并发调用不安全，而且排队也让前面的段先出来 */
  private ttsQueue: Promise<unknown> = Promise.resolve();

  ready(kind: SpeechKind): boolean {
    return runtimeReady() && modelReady(kind);
  }

  status(): Record<SpeechKind, SpeechAssetStatus> {
    const one = (kind: SpeechKind): SpeechAssetStatus => {
      if (this.jobs[kind]) return { phase: 'downloading', ...this.progress[kind] };
      if (this.ready(kind)) return { phase: 'ready' };
      const error = this.errors[kind];
      return error ? { phase: 'error', error } : { phase: 'missing' };
    };
    return { tts: one('tts'), stt: one('stt') };
  }

  /** 开始下载（已就绪或已在下载时什么都不做），立刻返回当前状态 */
  prepare(kind: SpeechKind): Record<SpeechKind, SpeechAssetStatus> {
    if (!this.ready(kind) && !this.jobs[kind]) {
      delete this.errors[kind];
      const p = this.progress[kind];
      p.received = 0;
      p.total = pendingBytes(kind);
      // 实际下载量超过估算时把分母跟着抬高，进度不会超过 100%
      const onBytes = (n: number) => {
        p.received = Math.max(0, p.received + n);
        if (p.received > p.total) p.total = p.received;
      };
      this.jobs[kind] = (async () => {
        try {
          await ensureRuntime(onBytes);
          await ensureModel(kind, onBytes);
        } catch (e) {
          this.errors[kind] = `语音模型下载失败：${e instanceof Error ? e.message : String(e)}`;
          console.error(`[speech] ${kind} 准备失败`, e);
        } finally {
          delete this.jobs[kind];
        }
      })();
    }
    return this.status();
  }

  private lib(): Sherpa {
    this.sherpa ??= createRequire(path.join(runtimeDir(), 'index.js'))('sherpa-onnx-node') as Sherpa;
    return this.sherpa;
  }

  loadTts(speed?: number): Promise<Tts> {
    if (!this.ready('tts')) throw new SpeechNotReady('朗读模型还没有下载');
    const targetSpeed = resolveLocalTtsSpeed(speed);
    if (this.tts && this.ttsLoadedSpeed !== targetSpeed) {
      this.tts = null;
    }
    this.ttsLoadedSpeed = targetSpeed;
    this.tts ??= (async () => {
      const d = modelDir('tts');
      const f = (n: string) => path.join(d, n);
      return this.lib().OfflineTts.createAsync({
        model: {
          vits: {
            model: f('model.onnx'),
            lexicon: f('lexicon.txt'),
            tokens: f('tokens.txt'),
            dictDir: f('dict'),
            noiseScale: TTS_NOISE_SCALE,
            noiseScaleW: TTS_NOISE_SCALE_W,
            lengthScale: 1 / targetSpeed,
          },
          numThreads: numThreads(),
          provider: 'cpu',
          debug: false,
        },
        // 日期、电话、数字读法和多音字规则
        ruleFsts: ['date.fst', 'phone.fst', 'number.fst', 'new_heteronym.fst'].map(f).join(','),
        maxNumSentences: 1,
      });
    })().catch((e) => {
      this.tts = null; // 下次再试
      this.ttsLoadedSpeed = null;
      throw e;
    });
    return this.tts;
  }

  loadStt(): Promise<Recognizer> {
    if (!this.ready('stt')) throw new SpeechNotReady('识别模型还没有下载');
    this.stt ??= (async () => {
      const d = modelDir('stt');
      return this.lib().OfflineRecognizer.createAsync({
        featConfig: { sampleRate: 16000, featureDim: 80 },
        modelConfig: {
          senseVoice: { model: path.join(d, 'model.int8.onnx'), useInverseTextNormalization: 1 },
          tokens: path.join(d, 'tokens.txt'),
          numThreads: numThreads(),
          provider: 'cpu',
          debug: 0,
        },
      });
    })().catch((e) => {
      this.stt = null;
      throw e;
    });
    return this.stt;
  }

  /** 串行合成单段文本为 WAV */
  synthesizeSegment(seg: SpeechSegment, speed?: number): Promise<Buffer> {
    const job = this.ttsQueue.then(async () => {
      const tts = await this.loadTts(speed);
      const a = halve(await tts.generateAsync({ text: seg.text, sid: TTS_SID, speed: 1.0 }));
      const trimmed = trimSilence(a.samples, a.sampleRate);
      const normalized = normalizeLoudness(trimmed);
      const withPause = appendSilence(normalized, a.sampleRate, PAUSE_MS[seg.pause]);
      return encodeWav(withPause, a.sampleRate);
    });
    this.ttsQueue = job.catch(() => {});
    return job;
  }

  /** 识别一段单声道 16 位 PCM（超 20s 自动按低能量点切块识别再拼接） */
  async transcribe(pcm: Buffer, rate: number): Promise<string> {
    const rec = await this.loadStt();
    const samples = pcm16ToFloat32(pcm);
    if (samples.length < rate * 0.2) return '';
    const chunks = splitAudioChunks(samples, rate);
    const parts: string[] = [];
    for (const chunk of chunks) {
      if (chunk.length < rate * 0.2) continue;
      const s = rec.createStream();
      s.acceptWaveform({ samples: chunk, sampleRate: rate });
      const r = await rec.decodeAsync(s);
      const text = (r.text ?? '').trim();
      if (text) parts.push(text);
    }
    return joinTranscripts(parts);
  }

  /**
   * 识别 16kHz 单声道浮点样本，按低能量点切块（每块 ≤ 25 秒）并记录每块起止时间（秒）。
   * 空文本块会丢弃；模型未就绪时抛 SpeechNotReady。
   */
  async transcribeSamples(
    samples: Float32Array,
    sampleRate: 16000 = 16000,
    onProgress?: (pct: number) => void,
    signal?: AbortSignal,
  ): Promise<TranscriptSegment[]> {
    if (signal?.aborted) throw abortError();
    const rec = await this.loadStt();
    if (signal?.aborted) throw abortError();
    if (samples.length < sampleRate * 0.2) {
      onProgress?.(100);
      return [];
    }
    const chunks = splitAudioChunks(samples, sampleRate);
    const segments: TranscriptSegment[] = [];
    let offset = 0;
    for (const chunk of chunks) {
      if (signal?.aborted) throw abortError();
      const start = offset / sampleRate;
      const end = (offset + chunk.length) / sampleRate;
      offset += chunk.length;
      if (chunk.length >= sampleRate * 0.2) {
        const s = rec.createStream();
        s.acceptWaveform({ samples: chunk, sampleRate });
        const r = await rec.decodeAsync(s);
        if (signal?.aborted) throw abortError();
        const text = (r.text ?? '').trim();
        if (text) segments.push({ start, end, text });
      }
      onProgress?.(Math.min(100, Math.round((offset / samples.length) * 100)));
    }
    return segments;
  }

  /** 确保语音识别模型已就绪：若尚未下载则触发 prepare('stt') 并轮询直到 ready 或报错 */
  async ensureStt(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw abortError();
    if (this.ready('stt')) return;
    this.prepare('stt');
    for (;;) {
      if (signal?.aborted) throw abortError();
      const st = this.status().stt;
      if (st.phase === 'ready') return;
      if (st.phase === 'error') {
        throw new Error(st.error || '语音识别模型下载失败');
      }
      if (st.phase === 'missing') {
        this.prepare('stt');
      }
      await sleepSignal(250, signal);
    }
  }
}
