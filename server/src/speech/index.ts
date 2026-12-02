// 语音服务门面：豆包云端优先、本机 sherpa-onnx 兜底。
// - provider='doubao' 且有密钥时优先走豆包朗读 / 识别；云端失败（无 key、网络、鉴权、额度、限流、超时）自动回退本机，同类原因只记一次警告。
// - 视频转写（transcribeSamples / ensureStt）仍固定走本机。
import crypto from 'node:crypto';
import {
  DEFAULT_SPEECH_SETTINGS,
  type SpeechCloudState,
  type SpeechKind,
  type SpeechProvider,
  type SpeechSettings,
  type SpeechSettingsPatch,
  type SpeechSettingsView,
  type SpeechStatus,
  type SpeechTestResult,
  type TtsPrepared,
} from '@cosyee/shared';
import { MODELS } from './assets.js';
import { DEFAULT_HOTWORDS, doubaoConfigPath, doubaoKeyHint, readDoubaoConfig, writeDoubaoApiKey } from './config.js';
import { DOUBAO_TTS_MAX_SEG, DoubaoError, DoubaoSpeech } from './doubao.js';
import { LocalSpeech, MAX_STT_SECONDS, SpeechNotReady, type TranscriptSegment, resolveLocalTtsSpeed } from './local.js';
import { attachTtsStream, type DoubaoBidiTtsClient, type FrontendWebSocketLike } from './stream.js';
import { type SpeechSegment, speechSegments } from './text.js';

export { DoubaoError, DoubaoSpeech, LocalSpeech, MAX_STT_SECONDS, SpeechNotReady, type TranscriptSegment };

/** 朗读文字上限：再长的交付也只念前面这些 */
const MAX_TEXT = 20_000;
/** 合成结果缓存：最多这么多段（每段几百 KB） */
const AUDIO_CACHE = 80;
const PREPARED_CACHE = 50;
const TEST_SAMPLE_TEXT = '你好，语音服务已就绪。';

/** 简单的 LRU：Map 保持插入顺序，命中时挪到末尾 */
function lruGet<K, V>(m: Map<K, V>, k: K): V | undefined {
  const v = m.get(k);
  if (v !== undefined) {
    m.delete(k);
    m.set(k, v);
  }
  return v;
}
function lruSet<K, V>(m: Map<K, V>, k: K, v: V, max: number): void {
  m.delete(k);
  m.set(k, v);
  while (m.size > max) m.delete(m.keys().next().value as K);
}

interface PreparedEntry {
  segs: SpeechSegment[];
  provider: SpeechProvider;
  voice: string;
  speed: number;
}

export interface SpeechSettingsStore {
  get(): SpeechSettings;
  set(patch: Partial<SpeechSettings>): SpeechSettings;
}

export interface SpeechOptions {
  settings?: SpeechSettingsStore;
  /** 豆包密钥文件路径（默认 ~/.cosyee/speech/doubao.json，测试可覆盖） */
  keyFile?: string;
  local?: LocalSpeech;
  doubao?: DoubaoSpeech;
  /** 警告输出函数（测试可注入） */
  warn?: (msg: string) => void;
}

function createMemorySettings(): SpeechSettingsStore {
  let current: SpeechSettings = { ...DEFAULT_SPEECH_SETTINGS, hotwords: [] };
  return {
    get: () => ({ ...current, hotwords: [...current.hotwords] }),
    set: (patch) => {
      current = {
        provider: patch.provider === 'doubao' || patch.provider === 'local' ? patch.provider : current.provider,
        voice: typeof patch.voice === 'string' && patch.voice.trim() ? patch.voice.trim() : current.voice,
        speed:
          typeof patch.speed === 'number' && Number.isFinite(patch.speed) && patch.speed >= 0.5 && patch.speed <= 2.0
            ? patch.speed
            : current.speed,
        hotwords: Array.isArray(patch.hotwords) ? patch.hotwords.map((w) => String(w).trim()).filter(Boolean) : [...current.hotwords],
      };
      return { ...current, hotwords: [...current.hotwords] };
    },
  };
}

/** 计算朗读缓存 id（纳入 provider + voice + speed + 分段内容） */
export function computeTtsCacheId(
  provider: SpeechProvider,
  voice: string,
  speed: number,
  segs: readonly SpeechSegment[],
): string {
  const payload = segs.map((s) => `${s.pause}\t${s.text}`).join('\n');
  return crypto
    .createHash('sha1')
    .update(provider)
    .update('\0')
    .update(voice)
    .update('\0')
    .update(String(speed))
    .update('\0')
    .update(payload)
    .digest('hex')
    .slice(0, 16);
}

export class Speech {
  readonly local: LocalSpeech;
  readonly doubao: DoubaoSpeech;
  private readonly settingsStore: SpeechSettingsStore;
  private readonly keyFile: string;
  private readonly warnLog: (msg: string) => void;

  private prepared = new Map<string, PreparedEntry>();
  private audio = new Map<string, Promise<Buffer>>();
  private cloudError: string | null = null;
  private warnedReasons = new Set<string>();

  constructor(opts: SpeechOptions = {}) {
    this.local = opts.local ?? new LocalSpeech();
    this.doubao = opts.doubao ?? new DoubaoSpeech();
    this.settingsStore = opts.settings ?? createMemorySettings();
    this.keyFile = opts.keyFile ?? doubaoConfigPath();
    this.warnLog = opts.warn ?? ((msg) => console.warn(msg));
  }

  private getApiKey(): string | null {
    return readDoubaoConfig(this.keyFile)?.apiKey ?? null;
  }

  private cloudState(): SpeechCloudState {
    if (!this.getApiKey()) return 'no-key';
    if (this.cloudError) return 'error';
    return 'ok';
  }

  private warnOnce(reasonKey: string, detail: string): void {
    if (this.warnedReasons.has(reasonKey)) return;
    this.warnedReasons.add(reasonKey);
    this.warnLog(`[speech] 豆包云端不可用，已回退本机语音（${detail}）`);
  }

  private recordCloudFailure(err: unknown): void {
    if (err instanceof DoubaoError) {
      this.cloudError = err.message;
      const logPart = err.logid ? `, logid=${err.logid}` : '';
      this.warnOnce(err.reasonKey, `${err.message}${logPart}`);
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      this.cloudError = msg;
      this.warnOnce(msg.slice(0, 60), msg);
    }
  }

  status(): SpeechStatus {
    const settings = this.settingsStore.get();
    const localSt = this.local.status();
    const cloud = this.cloudState();
    const cloudReady = settings.provider === 'doubao' && cloud === 'ok';
    return {
      tts: cloudReady ? { phase: 'ready' } : localSt.tts,
      stt: cloudReady ? { phase: 'ready' } : localSt.stt,
      provider: settings.provider,
      cloud,
      ...(cloud === 'error' && this.cloudError ? { cloudError: this.cloudError } : {}),
    };
  }

  /** 开始下载本机兜底模型（已就绪或已在下载时什么都不做），立刻返回当前状态 */
  prepare(kind: SpeechKind): SpeechStatus {
    this.local.prepare(kind);
    return this.status();
  }

  getSettings(): SpeechSettingsView {
    const settings = this.settingsStore.get();
    const key = this.getApiKey();
    return {
      ...settings,
      hasKey: Boolean(key),
      keyHint: doubaoKeyHint(key),
      defaultHotwords: [...DEFAULT_HOTWORDS],
    };
  }

  updateSettings(patch: SpeechSettingsPatch): SpeechSettingsView {
    if (typeof patch.apiKey === 'string' && patch.apiKey.trim().length > 0) {
      writeDoubaoApiKey(patch.apiKey, this.keyFile);
      this.cloudError = null;
      this.warnedReasons.clear();
    }
    const { apiKey: _ignore, ...rest } = patch;
    const next = this.settingsStore.set(rest);
    if (next.provider === 'doubao') {
      this.cloudError = null;
    }
    return this.getSettings();
  }

  /** 用当前配置合成一句短文本校验（不回退，用于设置页自检） */
  async test(): Promise<SpeechTestResult> {
    const settings = this.settingsStore.get();
    if (settings.provider === 'doubao') {
      const apiKey = this.getApiKey();
      if (!apiKey) {
        return { ok: false, provider: 'doubao', error: '未配置豆包 API Key' };
      }
      try {
        const res = await this.doubao.synthesizePcm(TEST_SAMPLE_TEXT, {
          apiKey,
          voice: settings.voice,
          speed: settings.speed,
        });
        this.cloudError = null;
        return { ok: true, provider: 'doubao', ...(res.logid ? { logid: res.logid } : {}) };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const logid = e instanceof DoubaoError ? e.logid : undefined;
        this.cloudError = msg;
        return { ok: false, provider: 'doubao', ...(logid ? { logid } : {}), error: msg };
      }
    }

    try {
      await this.local.synthesizeSegment({ text: TEST_SAMPLE_TEXT, pause: 'sentence' }, settings.speed);
      return { ok: true, provider: 'local' };
    } catch (e) {
      return { ok: false, provider: 'local', error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** 清洗、分句，返回段数；同样的文字 + 配置得到同样的 id，重复点朗读直接用缓存 */
  ttsPrepare(markdown: string): TtsPrepared {
    const settings = this.settingsStore.get();
    const hasKey = Boolean(this.getApiKey());
    let provider: SpeechProvider = settings.provider;
    if (provider === 'doubao' && !hasKey) {
      this.warnOnce('no-key', '未配置豆包 API Key');
      provider = 'local';
    }

    if (provider === 'local' && !this.local.ready('tts')) {
      throw new SpeechNotReady('朗读模型还没有下载');
    }

    const maxSeg = provider === 'doubao' ? DOUBAO_TTS_MAX_SEG : undefined;
    const segs = speechSegments(markdown.slice(0, MAX_TEXT), maxSeg);
    if (!segs.length) return { id: '', count: 0 };

    const speed = provider === 'local' ? resolveLocalTtsSpeed(settings.speed) : settings.speed;
    const voice = provider === 'doubao' ? settings.voice : MODELS.tts.name;
    const id = computeTtsCacheId(provider, voice, speed, segs);

    lruSet(this.prepared, id, { segs, provider, voice, speed }, PREPARED_CACHE);
    if (provider === 'local') {
      void this.local.loadTts(speed).catch(() => {}); // 提前加载本机模型（首次约 3 秒）
    }
    return { id, count: segs.length };
  }

  /** 第 i 段的 WAV；id 过期或越界返回 null。顺带开始合成下一段，播完这段时下一段已经好了。 */
  ttsAudio(id: string, i: number): Promise<Buffer> | null {
    const entry = lruGet(this.prepared, id);
    if (!entry || !Number.isInteger(i) || i < 0 || i >= entry.segs.length) return null;
    const cur = this.segment(id, entry, i);
    if (i + 1 < entry.segs.length) void this.segment(id, entry, i + 1).catch(() => {});
    return cur;
  }

  private segment(id: string, entry: PreparedEntry, i: number): Promise<Buffer> {
    const key = `${id}:${i}`;
    const hit = lruGet(this.audio, key);
    if (hit) return hit;
    const seg = entry.segs[i]!;
    const job = this.synthesizeSegment(entry, seg);
    job.catch(() => this.audio.delete(key)); // 失败的不缓存
    lruSet(this.audio, key, job, AUDIO_CACHE);
    return job;
  }

  private async synthesizeSegment(entry: PreparedEntry, seg: SpeechSegment): Promise<Buffer> {
    if (entry.provider === 'doubao') {
      const apiKey = this.getApiKey();
      if (!apiKey) {
        this.warnOnce('no-key', '未配置豆包 API Key');
        return this.local.synthesizeSegment(seg, entry.speed);
      }
      try {
        const res = await this.doubao.synthesizeWav(seg, {
          apiKey,
          voice: entry.voice,
          speed: entry.speed,
        });
        this.cloudError = null;
        return res.wav;
      } catch (e) {
        this.recordCloudFailure(e);
        return this.local.synthesizeSegment(seg, entry.speed);
      }
    }
    return this.local.synthesizeSegment(seg, entry.speed);
  }

  /** 识别一段单声道 16 位 PCM：豆包优先，任何云端错误自动回退本机 */
  async transcribe(pcm: Buffer, rate: number): Promise<string> {
    const settings = this.settingsStore.get();
    if (settings.provider === 'doubao') {
      const apiKey = this.getApiKey();
      if (!apiKey) {
        this.warnOnce('no-key', '未配置豆包 API Key');
        return this.local.transcribe(pcm, rate);
      }
      try {
        const res = await this.doubao.transcribe(pcm, rate, {
          apiKey,
          hotwords: settings.hotwords,
        });
        this.cloudError = null;
        return res.text;
      } catch (e) {
        this.recordCloudFailure(e);
        return this.local.transcribe(pcm, rate);
      }
    }
    return this.local.transcribe(pcm, rate);
  }

  /** 视频转写：固定走本机（长音频、带时间戳） */
  transcribeSamples(
    samples: Float32Array,
    sampleRate: 16000 = 16000,
    onProgress?: (pct: number) => void,
    signal?: AbortSignal,
  ): Promise<TranscriptSegment[]> {
    return this.local.transcribeSamples(samples, sampleRate, onProgress, signal);
  }

  /** 确保本机语音识别模型已就绪（供视频转写调用） */
  ensureStt(signal?: AbortSignal): Promise<void> {
    return this.local.ensureStt(signal);
  }

  /** 挂载前端流式朗读 WebSocket 通道（/api/tts/stream → 豆包双向流式 TTS） */
  attachStream(
    ws: FrontendWebSocketLike,
    opts?: { createBidiClient?: (apiKey: string) => DoubaoBidiTtsClient },
  ): () => void {
    return attachTtsStream(ws, {
      getSettings: () => this.settingsStore.get(),
      getApiKey: () => this.getApiKey(),
      warnOnce: (reasonKey, detail) => this.warnOnce(reasonKey, detail),
      recordCloudFailure: (err) => this.recordCloudFailure(err),
      recordCloudSuccess: () => {
        this.cloudError = null;
      },
      ...(opts?.createBidiClient ? { createBidiClient: opts.createBidiClient } : {}),
    });
  }
}
