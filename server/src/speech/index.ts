// 语音服务门面：Edge 免费首选，豆包云端（3.0 → 2.0）备用，本机 sherpa-onnx 兜底。
// - provider='doubao'（云端）且 edgeEnabled 时，朗读按 Edge → 豆包 3.0 → 豆包 2.0 → 本机顺序回退；
//   Edge 连续 2 段失败后熔断 2 分钟并降级到豆包/本机，不计豆包额度；豆包失败或达上限时切下一级。
// - 视频转写（transcribeSamples / ensureStt）仍固定走本机。
import crypto from 'node:crypto';
import {
  DEFAULT_SPEECH_SETTINGS,
  type SpeechCloudState,
  type SpeechKind,
  type SpeechPronunciationRule,
  type SpeechProvider,
  type SpeechSettings,
  type SpeechSettingsPatch,
  type SpeechSettingsView,
  type SpeechStatus,
  type SpeechTestOptions,
  type SpeechTestResult,
  type SpeechTtsEngine,
  type SpeechUsageKind,
  type SpeechUsageView,
  type TtsPrepared,
} from '@cosyee/shared';
import { sanitizeSpeechSettings } from '../workspaces.js';
import { MODELS } from './assets.js';
import { DEFAULT_HOTWORDS, doubaoConfigPath, doubaoKeyHint, readDoubaoConfig, writeDoubaoApiKey } from './config.js';
import { DOUBAO_TTS_MAX_SEG, DoubaoError, DoubaoSpeech, type DoubaoWebSocketLike } from './doubao.js';
import { DOUBAO3_TTS_MAX_SEG, Doubao3BidiTtsClient, Doubao3Speech } from './doubao3.js';
import { EDGE_TTS_MAX_SEG, EdgeError, EdgeSpeech } from './edge.js';
import { LocalSpeech, MAX_STT_SECONDS, SpeechNotReady, type TranscriptSegment, resolveLocalTtsSpeed } from './local.js';
import { hasPreviewOverride, runSpeechPreview } from './preview.js';
import {
  attachTtsStream,
  type BidiTtsClientLike,
  type DoubaoBidiTtsClient,
  type FrontendWebSocketLike,
} from './stream.js';
import { attachSttStream, DoubaoSttStreamSession } from './sttStream.js';
import { type SpeechSegment, speechSegments } from './text.js';
import { SpeechUsageStore, countTts2Chars, countTts3Chars } from './usage.js';

export {
  Doubao3BidiTtsClient,
  Doubao3Speech,
  DoubaoError,
  DoubaoSpeech,
  DoubaoSttStreamSession,
  EdgeError,
  EdgeSpeech,
  LocalSpeech,
  MAX_STT_SECONDS,
  SpeechNotReady,
  SpeechUsageStore,
  countTts2Chars,
  countTts3Chars,
  type TranscriptSegment,
};

/** 朗读文字上限：再长的交付也只念前面这些 */
const MAX_TEXT = 20_000;
/** 合成结果缓存：最多这么多段（每段几百 KB） */
const AUDIO_CACHE = 80;
const PREPARED_CACHE = 50;
const TEST_SAMPLE_TEXT = '你好，语音服务已就绪。';
/** Edge 连续失败后熔断时长（2 分钟内跳过 Edge，直接走豆包/本机） */
export const EDGE_CIRCUIT_MS = 2 * 60 * 1000;
/** Edge 连续失败多少段后触发熔断 */
export const EDGE_CIRCUIT_FAILURES = 2;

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
  engine: SpeechTtsEngine;
  edgeVoice: string;
  voice3: string;
  voice2: string;
  speed: number;
  pronunciation: SpeechPronunciationRule[];
}

export interface SpeechSettingsStore {
  get(): SpeechSettings;
  set(patch: Partial<SpeechSettings>): SpeechSettings;
}

export interface SpeechOptions {
  settings?: SpeechSettingsStore;
  /** 豆包密钥文件路径（默认 ~/.cosyee/speech/doubao.json，测试可覆盖） */
  keyFile?: string;
  /** 用量记录文件路径（默认 ~/.cosyee/speech/usage.json，测试可覆盖） */
  usageFile?: string;
  local?: LocalSpeech;
  edge?: EdgeSpeech;
  doubao?: DoubaoSpeech;
  doubao3?: Doubao3Speech;
  usage?: SpeechUsageStore;
  /** 警告输出函数（测试可注入） */
  warn?: (msg: string) => void;
  /** 当前时间戳（毫秒，测试可注入用于验证熔断） */
  now?: () => number;
}

function cloneSettings(s: SpeechSettings): SpeechSettings {
  return {
    ...s,
    hotwords: [...s.hotwords],
    pronunciation: s.pronunciation.map((p) => ({ ...p })),
  };
}

function createMemorySettings(): SpeechSettingsStore {
  let current: SpeechSettings = cloneSettings(DEFAULT_SPEECH_SETTINGS);
  return {
    get: () => cloneSettings(current),
    set: (patch) => {
      current = sanitizeSpeechSettings(patch, current);
      return cloneSettings(current);
    },
  };
}

/** 计算朗读缓存 id（纳入引擎 + 音色 + 语速 + 发音词典 + 分段内容） */
export function computeTtsCacheId(
  engine: SpeechTtsEngine | SpeechProvider,
  voice: string,
  speed: number,
  segs: readonly SpeechSegment[],
  pronunciation?: readonly SpeechPronunciationRule[],
): string {
  const payload = segs.map((s) => `${s.pause}\t${s.text}`).join('\n');
  const h = crypto
    .createHash('sha1')
    .update(engine)
    .update('\0')
    .update(voice)
    .update('\0')
    .update(String(speed))
    .update('\0')
    .update(payload);
  if (pronunciation && pronunciation.length > 0) {
    h.update('\0').update(pronunciation.map((p) => `${p.word}=${p.say}`).join('\n'));
  }
  return h.digest('hex').slice(0, 16);
}

export class Speech {
  readonly local: LocalSpeech;
  readonly edge: EdgeSpeech;
  readonly doubao: DoubaoSpeech;
  readonly doubao3: Doubao3Speech;
  readonly usage: SpeechUsageStore;
  private readonly settingsStore: SpeechSettingsStore;
  private readonly keyFile: string;
  private readonly warnLog: (msg: string) => void;
  private readonly nowFn: () => number;

  private prepared = new Map<string, PreparedEntry>();
  private audio = new Map<string, Promise<Buffer>>();
  private edgeAhead = new Map<string, { wanted: boolean; job: Promise<Buffer | null> }>();
  private edgeFallback = new Set<string>();
  private cloudError: string | null = null;
  private edgeBlockedUntil = 0;
  private edgeFailures = 0;
  private warnedReasons = new Set<string>();

  constructor(opts: SpeechOptions = {}) {
    this.local = opts.local ?? new LocalSpeech();
    this.edge = opts.edge ?? new EdgeSpeech();
    this.doubao = opts.doubao ?? new DoubaoSpeech();
    this.doubao3 = opts.doubao3 ?? new Doubao3Speech();
    this.usage = opts.usage ?? new SpeechUsageStore(opts.usageFile ? { file: opts.usageFile } : {});
    this.settingsStore = opts.settings ?? createMemorySettings();
    this.keyFile = opts.keyFile ?? doubaoConfigPath();
    this.warnLog = opts.warn ?? ((msg) => console.warn(msg));
    this.nowFn = opts.now ?? (() => Date.now());
  }

  private getApiKey(): string | null {
    return readDoubaoConfig(this.keyFile)?.apiKey ?? null;
  }

  private isEdgeAvailable(settings: SpeechSettings): boolean {
    return settings.provider === 'doubao' && settings.edgeEnabled && this.nowFn() >= this.edgeBlockedUntil;
  }

  private cloudState(): SpeechCloudState {
    if (!this.getApiKey()) return 'no-key';
    if (this.cloudError) return 'error';
    return 'ok';
  }

  private warnOnce(reasonKey: string, detail: string, prefix = '[speech] 豆包云端不可用，已回退本机语音'): void {
    if (this.warnedReasons.has(reasonKey)) return;
    this.warnedReasons.add(reasonKey);
    this.warnLog(`${prefix}（${detail}）`);
  }

  private resetEdgeCircuit(): void {
    this.edgeBlockedUntil = 0;
    this.edgeFailures = 0;
  }

  private recordEdgeFailure(err: unknown): void {
    this.edgeFailures += 1;
    if (this.edgeFailures >= EDGE_CIRCUIT_FAILURES) {
      this.edgeBlockedUntil = this.nowFn() + EDGE_CIRCUIT_MS;
      this.edgeFailures = 0;
    }
    const msg = err instanceof Error ? err.message : String(err);
    const reasonKey = err instanceof EdgeError ? err.reasonKey : `edge:${msg.slice(0, 60)}`;
    this.warnOnce(reasonKey, msg, '[speech] Edge 朗读暂不可用，已回退');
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

  private resolveTtsEngine(settings: SpeechSettings, hasKey: boolean, usageView: SpeechUsageView): SpeechTtsEngine {
    if (settings.provider !== 'doubao') return 'local';
    if (this.isEdgeAvailable(settings)) return 'edge';
    if (!hasKey) return 'local';
    if (!usageView.items.tts3.stopped) return 'tts3';
    if (!usageView.items.tts2.stopped) return 'tts2';
    return 'local';
  }

  status(): SpeechStatus {
    const settings = this.settingsStore.get();
    const localSt = this.local.status();
    const cloud = this.cloudState();
    const hasKey = cloud !== 'no-key';
    const usageView = this.usage.view(settings);
    const stopped: Record<SpeechUsageKind, boolean> = {
      tts3: usageView.items.tts3.stopped,
      tts2: usageView.items.tts2.stopped,
      asr: usageView.items.asr.stopped,
    };

    const edgeReady = this.isEdgeAvailable(settings);
    const engine: SpeechTtsEngine = edgeReady
      ? 'edge'
      : cloud === 'ok'
        ? this.resolveTtsEngine(settings, hasKey, usageView)
        : 'local';
    const ttsCloudReady = engine !== 'local';
    const sttCloudReady = settings.provider === 'doubao' && cloud === 'ok' && !stopped.asr;
    const quotaExhausted = settings.provider === 'doubao' && (usageView.ttsStopped || usageView.asrStopped);
    const tts3Reason = usageView.items.tts3.stopReason;
    const quotaNotice =
      settings.provider !== 'doubao' || engine === 'edge'
        ? undefined
        : usageView.ttsStopped
          ? settings.billing === 'allow-paid'
            ? '豆包云端本月费用已达上限，已自动切换为本机朗读'
            : '豆包云端免费朗读额度已用完，已自动切换为本机朗读'
          : stopped.tts3
            ? tts3Reason === 'free-quota'
              ? '豆包 3.0 免费额度已用完，朗读已改用 2.0 备用音色'
              : tts3Reason === 'expired'
                ? '豆包 3.0 免费期已过，朗读已改用 2.0 备用音色'
                : '豆包 3.0 已达费用上限，朗读已改用 2.0 备用音色'
            : undefined;

    return {
      tts: ttsCloudReady ? { phase: 'ready' } : localSt.tts,
      stt: sttCloudReady ? { phase: 'ready' } : localSt.stt,
      provider: settings.provider,
      cloud,
      ...(cloud === 'error' && this.cloudError ? { cloudError: this.cloudError } : {}),
      engine,
      quotaExhausted,
      stopped,
      ...(quotaNotice ? { quotaNotice } : {}),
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
    if (patch.edgeEnabled === true || patch.edgeVoice !== undefined) {
      this.resetEdgeCircuit();
      for (const k of [...this.warnedReasons]) {
        if (k.startsWith('edge')) this.warnedReasons.delete(k);
      }
    }
    if (patch.billing !== undefined || patch.monthlyCapYuan !== undefined) {
      this.warnedReasons.delete('quota-tts-all');
      this.warnedReasons.delete('quota-asr');
    }
    return this.getSettings();
  }

  /** 读取当前云端用量与免费额度状态 */
  getUsage(): SpeechUsageView {
    return this.usage.view(this.settingsStore.get());
  }

  /** 按控制台剩余免费额度校准偏移量并返回最新视图 */
  calibrateUsage(kind: SpeechUsageKind, remaining: number): SpeechUsageView {
    this.usage.calibrate(kind, remaining);
    this.warnedReasons.delete('quota-tts-all');
    this.warnedReasons.delete('quota-asr');
    return this.getUsage();
  }

  /** 用当前配置合成一句短文本校验（按 Edge → 3.0 → 2.0 链路，不回退本机，用于设置页自检）；带 engine+voice 时走临时试听 */
  async test(opts?: SpeechTestOptions): Promise<SpeechTestResult> {
    if (hasPreviewOverride(opts)) {
      return runSpeechPreview(
        {
          getSettings: () => this.settingsStore.get(),
          getApiKey: () => this.getApiKey(),
          edge: this.edge,
          doubao: this.doubao,
          doubao3: this.doubao3,
          usage: this.usage,
          defaultText: TEST_SAMPLE_TEXT,
        },
        opts,
      );
    }

    const settings = this.settingsStore.get();
    if (settings.provider === 'doubao') {
      let lastErr: unknown = null;
      if (settings.edgeEnabled) {
        try {
          await this.edge.synthesizeMp3(TEST_SAMPLE_TEXT, {
            voice: settings.edgeVoice,
            speed: settings.speed,
            pronunciation: settings.pronunciation,
          });
          this.resetEdgeCircuit();
          return { ok: true, provider: 'doubao', engine: 'edge' };
        } catch (e) {
          lastErr = e;
        }
      }

      const apiKey = this.getApiKey();
      if (!apiKey) {
        if (lastErr) {
          return {
            ok: false,
            provider: 'doubao',
            engine: 'edge',
            error: lastErr instanceof Error ? lastErr.message : String(lastErr),
          };
        }
        return { ok: false, provider: 'doubao', error: '未配置豆包 API Key' };
      }
      const usageView = this.usage.view(settings);
      if (usageView.ttsStopped) {
        if (lastErr) {
          return {
            ok: false,
            provider: 'doubao',
            engine: 'edge',
            error: lastErr instanceof Error ? lastErr.message : String(lastErr),
          };
        }
        return { ok: false, provider: 'doubao', error: '豆包云端朗读额度已用完' };
      }

      if (!usageView.items.tts3.stopped) {
        try {
          const res = await this.doubao3.synthesizePcm(TEST_SAMPLE_TEXT, {
            apiKey,
            voice: settings.voice3,
            speed: settings.speed,
            pronunciation: settings.pronunciation,
          });
          this.usage.record('tts3', countTts3Chars(TEST_SAMPLE_TEXT));
          this.cloudError = null;
          return { ok: true, provider: 'doubao', engine: 'tts3', logid: res.requestId };
        } catch (e) {
          lastErr = e;
        }
      }
      if (!usageView.items.tts2.stopped) {
        try {
          const res = await this.doubao.synthesizePcm(TEST_SAMPLE_TEXT, {
            apiKey,
            voice: settings.voice,
            speed: settings.speed,
          });
          this.usage.record('tts2', countTts2Chars(TEST_SAMPLE_TEXT));
          this.cloudError = null;
          return {
            ok: true,
            provider: 'doubao',
            engine: 'tts2',
            ...(res.logid ? { logid: res.logid } : {}),
          };
        } catch (e) {
          lastErr = e;
        }
      }
      const msg = lastErr instanceof Error ? lastErr.message : String(lastErr ?? '豆包朗读测试失败');
      const logid = lastErr instanceof DoubaoError ? lastErr.logid : undefined;
      this.cloudError = msg;
      return { ok: false, provider: 'doubao', ...(logid ? { logid } : {}), error: msg };
    }

    try {
      await this.local.synthesizeSegment({ text: TEST_SAMPLE_TEXT, pause: 'sentence' }, settings.speed);
      return { ok: true, provider: 'local', engine: 'local' };
    } catch (e) {
      return { ok: false, provider: 'local', engine: 'local', error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** 清洗、分句，返回段数；同样的文字 + 引擎 + 音色得到同样的 id，重复点朗读直接用缓存 */
  ttsPrepare(markdown: string): TtsPrepared {
    const settings = this.settingsStore.get();
    const hasKey = Boolean(this.getApiKey());
    const usageView = this.usage.view(settings);

    let engine: SpeechTtsEngine = 'local';
    if (settings.provider === 'doubao') {
      if (this.isEdgeAvailable(settings)) {
        engine = 'edge';
      } else if (!hasKey) {
        this.warnOnce('no-key', '未配置豆包 API Key');
      } else if (!usageView.items.tts3.stopped) {
        engine = 'tts3';
      } else if (!usageView.items.tts2.stopped) {
        engine = 'tts2';
      } else {
        this.warnOnce('quota-tts-all', '豆包云端朗读额度已用完');
      }
    }

    if (engine === 'local' && !this.local.ready('tts')) {
      throw new SpeechNotReady('朗读模型还没有下载');
    }

    const maxSeg =
      engine === 'edge'
        ? EDGE_TTS_MAX_SEG
        : engine === 'tts3'
          ? DOUBAO3_TTS_MAX_SEG
          : engine === 'tts2'
            ? DOUBAO_TTS_MAX_SEG
            : undefined;
    const segs = speechSegments(markdown.slice(0, MAX_TEXT), maxSeg);
    if (!segs.length) return { id: '', count: 0 };

    const speed = engine === 'local' ? resolveLocalTtsSpeed(settings.speed) : settings.speed;
    const voice =
      engine === 'edge'
        ? settings.edgeVoice
        : engine === 'tts3'
          ? settings.voice3
          : engine === 'tts2'
            ? settings.voice
            : MODELS.tts.name;
    const pronunciation = engine === 'edge' || engine === 'tts3' ? settings.pronunciation : [];
    const id = computeTtsCacheId(engine, voice, speed, segs, pronunciation);

    lruSet(
      this.prepared,
      id,
      {
        segs,
        engine,
        edgeVoice: settings.edgeVoice,
        voice3: settings.voice3,
        voice2: settings.voice,
        speed,
        pronunciation: pronunciation.map((p) => ({ ...p })),
      },
      PREPARED_CACHE,
    );
    if (engine === 'edge') {
      const prefix = `${id}:`;
      for (const k of this.edgeFallback) {
        if (k.startsWith(prefix)) {
          this.audio.delete(k);
          this.edgeFallback.delete(k);
        } else if (!this.audio.has(k)) {
          this.edgeFallback.delete(k);
        }
      }
    }
    if (engine === 'local') {
      void this.local.loadTts(speed).catch(() => {}); // 提前加载本机模型（首次约 3 秒）
    }
    return { id, count: segs.length };
  }

  /** 第 i 段的音频；id 过期或越界返回 null。顺带开始合成下一段，播完这段时下一段已经好了。 */
  ttsAudio(id: string, i: number): Promise<Buffer> | null {
    const entry = lruGet(this.prepared, id);
    if (!entry || !Number.isInteger(i) || i < 0 || i >= entry.segs.length) return null;
    const cur = this.segment(id, entry, i);
    if (i + 1 < entry.segs.length) this.lookahead(id, entry, i + 1);
    return cur;
  }

  /** 该段音频是否可由浏览器长期缓存（Edge 回退到豆包/本机得到的音频不缓存） */
  ttsCacheable(id: string, i: number): boolean {
    return !this.edgeFallback.has(`${id}:${i}`);
  }

  private async synthesizeEdge(
    entry: PreparedEntry,
    seg: SpeechSegment,
    background?: () => boolean,
  ): Promise<Buffer> {
    const buf = await this.edge.synthesizeMp3(seg.text, {
      voice: entry.edgeVoice,
      speed: entry.speed,
      pronunciation: entry.pronunciation,
      ...(background ? { background } : {}),
    });
    this.edgeFailures = 0;
    return buf;
  }

  private lookahead(id: string, entry: PreparedEntry, i: number): void {
    if (entry.engine !== 'edge') {
      void this.segment(id, entry, i).catch(() => {});
      return;
    }
    const key = `${id}:${i}`;
    if (this.audio.has(key) || this.edgeAhead.has(key) || this.nowFn() < this.edgeBlockedUntil) {
      return;
    }
    const seg = entry.segs[i]!;
    const ahead: { wanted: boolean; job: Promise<Buffer | null> } = {
      wanted: false,
      job: Promise.resolve(null),
    };
    ahead.job = this.synthesizeEdge(entry, seg, () => !ahead.wanted)
      .then((buf) => {
        if (!this.audio.has(key)) {
          lruSet(this.audio, key, Promise.resolve(buf), AUDIO_CACHE);
        }
        return buf;
      })
      .catch(() => null)
      .finally(() => {
        if (this.edgeAhead.get(key) === ahead) {
          this.edgeAhead.delete(key);
        }
      });
    this.edgeAhead.set(key, ahead);
  }

  private segment(id: string, entry: PreparedEntry, i: number): Promise<Buffer> {
    const key = `${id}:${i}`;
    const hit = lruGet(this.audio, key);
    if (hit) return hit;
    const seg = entry.segs[i]!;
    const job = this.synthesizeSegment(entry, seg, key);
    job.catch(() => this.audio.delete(key)); // 失败的不缓存
    lruSet(this.audio, key, job, AUDIO_CACHE);
    return job;
  }

  private async synthesizeSegment(entry: PreparedEntry, seg: SpeechSegment, key: string): Promise<Buffer> {
    if (entry.engine === 'local') {
      return this.local.synthesizeSegment(seg, entry.speed);
    }

    if (entry.engine === 'edge') {
      const ahead = this.edgeAhead.get(key);
      if (ahead) {
        ahead.wanted = true;
        const buf = await ahead.job;
        if (buf) return buf;
      }
      if (this.nowFn() >= this.edgeBlockedUntil) {
        try {
          return await this.synthesizeEdge(entry, seg);
        } catch (e) {
          this.recordEdgeFailure(e);
        }
      }
      // Edge 失败或已熔断：同段依次尝试豆包 3.0 → 2.0 → 本机，标记为回退音频
      const apiKey = this.getApiKey();
      if (apiKey) {
        const settings = this.settingsStore.get();
        for (const eng of ['tts3', 'tts2'] as const) {
          if (this.usage.isStopped(eng, settings)) continue;
          if (eng === 'tts3') {
            try {
              const res = await this.doubao3.synthesizeWav(seg, {
                apiKey,
                voice: entry.voice3,
                speed: entry.speed,
                pronunciation: entry.pronunciation,
              });
              this.usage.record('tts3', countTts3Chars(seg.text));
              this.cloudError = null;
              this.edgeFallback.add(key);
              return res.wav;
            } catch (e) {
              this.recordCloudFailure(e);
            }
          } else {
            try {
              const res = await this.doubao.synthesizeWav(seg, {
                apiKey,
                voice: entry.voice2,
                speed: entry.speed,
              });
              this.usage.record('tts2', countTts2Chars(seg.text));
              this.cloudError = null;
              this.edgeFallback.add(key);
              return res.wav;
            } catch (e) {
              this.recordCloudFailure(e);
            }
          }
        }
      }
      const wav = await this.local.synthesizeSegment(seg, entry.speed);
      this.edgeFallback.add(key);
      return wav;
    }

    const apiKey = this.getApiKey();
    if (!apiKey) {
      this.warnOnce('no-key', '未配置豆包 API Key');
      return this.local.synthesizeSegment(seg, entry.speed);
    }

    const settings = this.settingsStore.get();
    const chain: Array<'tts3' | 'tts2'> = entry.engine === 'tts3' ? ['tts3', 'tts2'] : ['tts2'];

    for (const eng of chain) {
      if (this.usage.isStopped(eng, settings)) continue;
      if (eng === 'tts3') {
        try {
          const res = await this.doubao3.synthesizeWav(seg, {
            apiKey,
            voice: entry.voice3,
            speed: entry.speed,
            pronunciation: entry.pronunciation,
          });
          this.usage.record('tts3', countTts3Chars(seg.text));
          this.cloudError = null;
          return res.wav;
        } catch (e) {
          this.recordCloudFailure(e);
        }
      } else {
        try {
          const res = await this.doubao.synthesizeWav(seg, {
            apiKey,
            voice: entry.voice2,
            speed: entry.speed,
          });
          this.usage.record('tts2', countTts2Chars(seg.text));
          this.cloudError = null;
          return res.wav;
        } catch (e) {
          this.recordCloudFailure(e);
        }
      }
    }

    return this.local.synthesizeSegment(seg, entry.speed);
  }

  /** 识别一段单声道 16 位 PCM：豆包优先，额度停用或任何云端错误自动回退本机 */
  async transcribe(pcm: Buffer, rate: number): Promise<string> {
    const settings = this.settingsStore.get();
    if (settings.provider === 'doubao') {
      const apiKey = this.getApiKey();
      if (!apiKey) {
        this.warnOnce('no-key', '未配置豆包 API Key');
        return this.local.transcribe(pcm, rate);
      }
      if (this.usage.isStopped('asr', settings)) {
        this.warnOnce('quota-asr', '豆包云端识别额度已用完');
        return this.local.transcribe(pcm, rate);
      }
      try {
        const res = await this.doubao.transcribe(pcm, rate, {
          apiKey,
          hotwords: settings.hotwords,
        });
        if (res.audioSeconds > 0) {
          this.usage.record('asr', res.audioSeconds);
        }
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

  /** 挂载前端流式朗读 WebSocket 通道（/api/tts/stream → 豆包 3.0 → 2.0 双向流式 TTS） */
  attachStream(
    ws: FrontendWebSocketLike,
    opts?: {
      createBidi3Client?: (apiKey: string) => BidiTtsClientLike;
      createBidiClient?: (apiKey: string) => DoubaoBidiTtsClient;
    },
  ): () => void {
    return attachTtsStream(ws, {
      getSettings: () => this.settingsStore.get(),
      getApiKey: () => this.getApiKey(),
      warnOnce: (reasonKey, detail) => this.warnOnce(reasonKey, detail),
      recordCloudFailure: (err) => this.recordCloudFailure(err),
      recordCloudSuccess: () => {
        this.cloudError = null;
      },
      isEngineAllowed: (engine) => !this.usage.isStopped(engine, this.settingsStore.get()),
      recordUsage: (engine, text) => {
        const amt = engine === 'tts3' ? countTts3Chars(text) : countTts2Chars(text);
        this.usage.record(engine, amt);
      },
      ...(opts?.createBidi3Client ? { createBidi3Client: opts.createBidi3Client } : {}),
      ...(opts?.createBidiClient ? { createBidiClient: opts.createBidiClient } : {}),
    });
  }

  /** 挂载前端流式识别 WebSocket 通道（/api/stt/stream → 豆包 bigmodel_async） */
  attachSttStream(
    ws: FrontendWebSocketLike,
    opts?: {
      createWebSocket?: (url: string, headers: Record<string, string>) => DoubaoWebSocketLike;
      paceMs?: number;
    },
  ): () => void {
    return attachSttStream(ws, {
      getSettings: () => this.settingsStore.get(),
      getApiKey: () => this.getApiKey(),
      warnOnce: (reasonKey, detail) => this.warnOnce(reasonKey, detail),
      recordCloudFailure: (err) => this.recordCloudFailure(err),
      recordCloudSuccess: () => {
        this.cloudError = null;
      },
      isAsrAllowed: () => !this.usage.isStopped('asr', this.settingsStore.get()),
      recordUsage: (seconds) => {
        this.usage.record('asr', seconds);
      },
      ...(opts?.createWebSocket ? { createWebSocket: opts.createWebSocket } : {}),
      ...(opts?.paceMs !== undefined ? { paceMs: opts.paceMs } : {}),
    });
  }
}
