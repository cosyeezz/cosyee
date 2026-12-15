// 视频理解服务：任务管理（排队 / 进度 / 取消）、平台闸门、获取、本地处理（抽帧 / 网格图 / 字幕或转写 / index.md）、缓存与淘汰。
// 并发：联网获取全局 1 个（闸门保证），ffmpeg / 转写 1 个；同一视频的并发请求合并成一个任务。
import { proxyPending, waitProxyReady, gatewayUrl } from '../proxy/runtime.js';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SocialSiteStatus, VideoJobStage, VideoJobView, VideoPlatformStatus, VideoSettings, VideoStatus } from '@cosyee/shared';
import { DEFAULT_VIDEO_SETTINGS } from '@cosyee/shared';
import type { LoginStateResult } from '../browser/loginState.js';
import { SOCIAL_SITES, loggedInFrom } from '../browser/sites.js';
import { scheduler } from '../scheduler/index.js';
import { VideoFailure, type InspectOptions, type VideoApi, type VideoResult, type ZoomRequest, type ZoomResult } from './api.js';
import type { BrowserCookie } from './cookies.js';
import type { FfmpegEngine, FfmpegPair } from './ffmpegEngine.js';
import { fetchBilibili } from './fetchers/bilibiliFetch.js';
import { fetchDouyin } from './fetchers/douyin.js';
import type { FetchContext, FetchResult, Fetcher } from './fetchers/types.js';
import { fetchWithYtdlp } from './fetchers/ytdlp.js';
import { fetchXiaohongshu } from './fetchers/xiaohongshu.js';
import { PlatformGate } from './gate.js';
import { writeIndex, type IndexDoc, type SheetInfo, type TranscriptSource } from './indexDoc.js';
import { buildSheets, extractFrames, probe, transcribeFile, zoomFrames, type ProbeResult, type SpeechLike } from './pipeline.js';
import { ALL_PLATFORMS, PLATFORM_HOME, cacheKey, isShortLink, parseSource, resolveShortLink, type ParsedSource, type Platform } from './source.js';
import type { Segment } from './subtitles.js';
import type { YtdlpEngine } from './ytdlpEngine.js';

const DAY = 24 * 60 * 60 * 1000;
const CACHE_TTL_MS = 7 * DAY;
const CACHE_MAX_BYTES = 5 * 1024 ** 3;
const SWEEP_EVERY_MS = 6 * 60 * 60 * 1000;
let nextServiceId = 0;
/** 结束的任务在内存里保留多久（供 wait / 界面补拉） */
const FINISHED_KEEP_MS = 60 * 60 * 1000;
const MAX_JOBS = 50;
/** 进度推送节流 */
const EMIT_GAP_MS = 250;
const FALLBACK_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const META_VERSION = 1;

/** 内置浏览器（默认身份）需要的能力 */
export interface VideoBrowser {
  running(profile?: string): boolean;
  isUserControl(profile?: string): boolean;
  cdpUrl(profile?: string): Promise<string>;
  cookies(profile?: string): Promise<BrowserCookie[]>;
  userAgent(profile?: string): Promise<string | null>;
}

export interface VideoSpeech extends SpeechLike {
  ensureStt(signal?: AbortSignal): Promise<void>;
}

export interface VideoServiceOptions {
  /** <cosyeeHome>/video-cache */
  cacheDir: string;
  ffmpeg: Pick<FfmpegEngine, 'ensure' | 'locate'>;
  ytdlp: Pick<YtdlpEngine, 'ensure' | 'locate'>;
  browser: VideoBrowser;
  speech: VideoSpeech;
  settings: { get(): VideoSettings; set(patch: Partial<VideoSettings>): VideoSettings };
  onJob: (job: VideoJobView) => void;
  /** 测试注入 */
  fetchers?: Partial<Record<Platform, Fetcher>>;
  gate?: PlatformGate;
  /** 社交站点登录态检测（不启动浏览器）；不传则登录态全为未知 */
  loginStates?: { bivarianceHack(profile?: string): Promise<LoginStateResult> }['bivarianceHack'];
  now?: () => number;
}

/** 缓存条目的 meta.json */
interface EntryMeta {
  v: number;
  key: string;
  source: string;
  platform: Platform | 'file';
  mode: 'screen' | 'general';
  transcript: boolean;
  createdAt: number;
  lastUsed: number;
  /** 本地文件：大小 + 修改时间，变了就重新处理 */
  stamp?: string;
  title?: string;
  duration?: number;
  videoPath?: string;
  images?: string[];
  sheets: string[];
  indexPath: string;
  note?: string;
}

interface Job {
  profile: string;
  view: VideoJobView;
  ac: AbortController;
  result?: VideoResult;
  waiters: Set<() => void>;
  lastEmit: number;
  emitTimer: ReturnType<typeof setTimeout> | null;
}

const sha1 = (s: string) => createHash('sha1').update(s).digest('hex');
const isFinished = (s: VideoJobStage) => s === 'done' || s === 'error' || s === 'cancelled';

/** 简单互斥：ffmpeg / 转写同一时刻只跑一个 */
class Mutex {
  private tail: Promise<void> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const r = this.tail.then(fn, fn);
    this.tail = r.then(() => undefined, () => undefined);
    return r;
  }
}

export { loggedInFrom } from '../browser/sites.js';

async function dirSizeAsync(dir: string): Promise<number> {
  const dirs = [dir];
  const files: string[] = [];
  while (dirs.length > 0) {
    const batch = dirs.splice(0, 16);
    const lists = await Promise.all(
      batch.map(async (cur) => {
        try {
          return { cur, list: await fs.promises.readdir(cur, { withFileTypes: true }) };
        } catch {
          return { cur, list: [] as fs.Dirent[] };
        }
      }),
    );
    for (const { cur, list } of lists) {
      for (const d of list) {
        const p = path.join(cur, d.name);
        if (d.isDirectory()) dirs.push(p);
        else files.push(p);
      }
    }
  }
  let total = 0;
  let idx = 0;
  const workers = Array.from({ length: Math.min(16, files.length) }, async () => {
    while (idx < files.length) {
      const f = files[idx++]!;
      try {
        const st = await fs.promises.stat(f);
        total += st.size;
      } catch { /* 忽略 */ }
    }
  });
  await Promise.all(workers);
  return total;
}

function dirSize(dir: string): number {
  let total = 0;
  let list: fs.Dirent[];
  try {
    list = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const d of list) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) total += dirSize(p);
    else {
      try { total += fs.statSync(p).size; } catch { /* 忽略 */ }
    }
  }
  return total;
}

function fileStamp(file: string): string | null {
  try {
    const st = fs.statSync(file);
    return st.isFile() ? `${st.size}:${Math.floor(st.mtimeMs)}` : null;
  } catch {
    return null;
  }
}

function toFailure(e: unknown): VideoFailure {
  if (e instanceof VideoFailure) return e;
  const err = e as { name?: string; message?: string } | null;
  if (err?.name === 'AbortError' || err?.name === 'ProcCancelled') return new VideoFailure('CANCELLED', '已取消');
  return new VideoFailure('INTERNAL', err?.message ? String(err.message).slice(0, 500) : '处理失败');
}

export function videoProxyFor(): string | null {
  return gatewayUrl();
}

export class VideoService implements VideoApi {
  private readonly jobs = new Map<string, Job>();
  readonly gate: PlatformGate;
  private readonly local = new Mutex();
  private readonly now: () => number;
  private readonly fetchers: Record<Platform, Fetcher>;
  private aliases: Record<string, string> = {};
  private sizeCache: { at: number; bytes: number } | null = null;
  private sizeInflight: Promise<number> | null = null;
  private sizeGen = 0;
  private readonly schedulerKey = String(++nextServiceId);
  private readonly schedulerOwner = `video:${this.schedulerKey}`;

  constructor(private readonly o: VideoServiceOptions) {
    this.now = o.now ?? Date.now;
    fs.mkdirSync(o.cacheDir, { recursive: true });
    this.gate = o.gate ?? new PlatformGate({ file: path.join(o.cacheDir, 'gate.json'), limit: () => this.settings().dailyLimit });
    this.fetchers = {
      youtube: fetchWithYtdlp,
      tiktok: fetchWithYtdlp,
      generic: fetchWithYtdlp,
      bilibili: fetchBilibili,
      douyin: fetchDouyin,
      xiaohongshu: fetchXiaohongshu,
      ...o.fetchers,
    };
    try {
      this.aliases = JSON.parse(fs.readFileSync(this.aliasFile, 'utf8')) as Record<string, string>;
    } catch { /* 没有别名表 */ }
    // 清掉上次异常退出留下的 cookies 临时文件
    try { fs.rmSync(this.tmpDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
    scheduler.upsertKeyed({
      id: 'video.startup-sweep',
      owner: this.schedulerOwner,
      title: '启动后清理过期视频缓存',
      group: 'infra',
      lane: 'disk',
      cost: 'medium',
      schedule: { kind: 'delay', delayMs: 30_000 },
      run: () => this.sweep(),
    }, this.schedulerKey);
    scheduler.upsertKeyed({
      id: 'video.sweep',
      owner: this.schedulerOwner,
      title: '定期清理过期视频缓存',
      group: 'infra',
      lane: 'disk',
      cost: 'medium',
      schedule: { kind: 'interval', everyMs: SWEEP_EVERY_MS },
      run: () => this.sweep(),
    }, this.schedulerKey);
  }

  dispose(): void {
    scheduler.disposeOwner(this.schedulerOwner);
    for (const j of this.jobs.values()) if (!isFinished(j.view.stage)) j.ac.abort();
  }

  private get tmpDir() { return path.join(this.o.cacheDir, 'tmp'); }
  private get aliasFile() { return path.join(this.o.cacheDir, 'aliases.json'); }
  private entryDir(key: string) { return path.join(this.o.cacheDir, 'entries', sha1(key)); }

  // ───────────── 设置 ─────────────

  settings(): VideoSettings {
    try {
      return this.o.settings.get();
    } catch {
      return { ...DEFAULT_VIDEO_SETTINGS };
    }
  }

  setSettings(patch: Partial<VideoSettings>): VideoSettings {
    return this.o.settings.set(patch);
  }

  // ───────────── 任务 ─────────────

  inspect(input: string, opts: InspectOptions): VideoJobView {
    const src = parseSource(input);
    if (src.kind === 'file' && !fileStamp(src.path)) {
      throw new VideoFailure('UNAVAILABLE', `找不到视频文件：${src.path}`);
    }
    let key = cacheKey(src);
    key = this.aliases[key] ?? key;
    const mode = opts.mode ?? 'general';
    const transcript = opts.transcript !== false;
    const profile = (opts.profile ?? '').trim() || 'default';

    // 同一视频正在处理：合并
    for (const j of this.jobs.values()) {
      if (j.view.key === key && j.profile === profile && !isFinished(j.view.stage)) return j.view;
    }

    const id = `v_${randomBytes(6).toString('hex')}`;
    const t = this.now();
    const job: Job = {
      profile,
      view: {
        id, key, source: src.kind === 'file' ? src.path : src.url, platform: src.kind === 'file' ? 'file' : src.platform,
        sessionId: opts.sessionId ?? null, stage: 'queued', createdAt: t, updatedAt: t,
      },
      ac: new AbortController(),
      waiters: new Set(),
      lastEmit: 0,
      emitTimer: null,
    };

    // 缓存命中：直接完成，不联网
    const hit = this.cached(key, mode, transcript, src);
    if (hit) {
      job.view = { ...job.view, stage: 'done', title: hit.title, updatedAt: t };
      job.result = this.resultOf(hit);
      this.addJob(job);
      this.emit(job, true);
      return job.view;
    }

    this.addJob(job);
    this.emit(job, true);
    void this.run(job, src, mode, transcript);
    return job.view;
  }

  job(id: string): VideoJobView | null {
    return this.jobs.get(id)?.view ?? null;
  }

  result(id: string): VideoResult | null {
    return this.jobs.get(id)?.result ?? null;
  }

  wait(id: string, ms: number): Promise<VideoJobView | null> {
    const j = this.jobs.get(id);
    if (!j) return Promise.resolve(null);
    if (isFinished(j.view.stage)) return Promise.resolve(j.view);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        j.waiters.delete(done);
        resolve(j.view);
      };
      const timer = setTimeout(done, Math.max(0, ms));
      j.waiters.add(done);
    });
  }

  cancel(id: string): boolean {
    const j = this.jobs.get(id);
    if (!j || isFinished(j.view.stage)) return false;
    j.ac.abort();
    this.update(j, { stage: 'cancelled', detail: undefined, pct: undefined, waitMs: undefined }, true);
    return true;
  }

  private addJob(job: Job): void {
    this.jobs.set(job.view.id, job);
    const cutoff = this.now() - FINISHED_KEEP_MS;
    for (const [id, j] of this.jobs) {
      if (this.jobs.size <= MAX_JOBS && j.view.updatedAt >= cutoff) break;
      if (isFinished(j.view.stage) && (this.jobs.size > MAX_JOBS || j.view.updatedAt < cutoff)) this.jobs.delete(id);
    }
  }

  private emit(job: Job, force = false): void {
    const t = this.now();
    if (!force && t - job.lastEmit < EMIT_GAP_MS) {
      if (!job.emitTimer) {
        job.emitTimer = setTimeout(() => {
          job.emitTimer = null;
          this.emit(job, true);
        }, EMIT_GAP_MS - (t - job.lastEmit));
      }
      return;
    }
    if (job.emitTimer) {
      clearTimeout(job.emitTimer);
      job.emitTimer = null;
    }
    job.lastEmit = t;
    try { this.o.onJob(job.view); } catch { /* 推送失败不影响任务 */ }
  }

  private update(job: Job, patch: Partial<VideoJobView>, force = false): void {
    if (isFinished(job.view.stage)) return;
    const stageChanged = patch.stage !== undefined && patch.stage !== job.view.stage;
    const next: VideoJobView = { ...job.view, ...patch, updatedAt: this.now() };
    for (const k of Object.keys(next) as (keyof VideoJobView)[]) if (next[k] === undefined) delete next[k];
    job.view = next;
    this.emit(job, force || stageChanged);
    if (isFinished(next.stage)) for (const w of [...job.waiters]) w();
  }

  private progress(job: Job, stage: VideoJobStage, pct?: number | null, detail?: string): void {
    if (job.ac.signal.aborted) return;
    this.update(job, {
      stage,
      pct: pct === undefined ? undefined : pct === null ? null : Math.max(0, Math.min(100, Math.round(pct))),
      detail,
      waitMs: undefined,
    });
  }

  private async run(job: Job, src: ParsedSource, mode: 'screen' | 'general', transcript: boolean): Promise<void> {
    const signal = job.ac.signal;
    try {
      const tools = await this.o.ffmpeg.ensure((pct, detail) => this.progress(job, 'installing', pct, detail || '安装 FFmpeg'), signal);
      if (signal.aborted) throw new VideoFailure('CANCELLED', '已取消');
      const maxSeconds = this.settings().maxMinutes * 60;

      let key = job.view.key;
      let fetched: FetchResult;
      let platform: Platform | 'file' = job.view.platform;
      if (src.kind === 'file') {
        fetched = { videoPath: src.path, title: path.basename(src.path) };
      } else {
        const got = await this.fetchRemote(job, src, maxSeconds, transcript);
        key = got.key;
        fetched = got.result;
        platform = got.platform;
        // 短链展开后发现已有缓存
        if (got.cached) {
          job.result = this.resultOf(got.cached);
          this.update(job, { stage: 'done', key, title: got.cached.title, pct: undefined, detail: undefined }, true);
          return;
        }
      }
      if (fetched.title) this.update(job, { title: fetched.title, key });

      const meta = await this.local.run(() => this.processLocal(job, key, platform, src, fetched, mode, transcript, tools, maxSeconds));
      job.result = this.resultOf(meta);
      this.invalidateSizeCache();
      this.update(job, { stage: 'done', pct: undefined, detail: undefined, waitMs: undefined }, true);
    } catch (e) {
      const f = toFailure(e);
      if (signal.aborted || f.code === 'CANCELLED') {
        this.update(job, { stage: 'cancelled', pct: undefined, detail: undefined, waitMs: undefined }, true);
      } else {
        this.update(job, { stage: 'error', error: f.toView(), pct: undefined, detail: undefined, waitMs: undefined }, true);
      }
    }
  }

  /** 联网获取：过闸门（串行 + 间隔 + 冷却 + 每日上限）→ 展开短链 → 平台获取器；命中风控立即进入冷却 */
  private async fetchRemote(
    job: Job,
    src: Extract<ParsedSource, { kind: 'url' }>,
    maxSeconds: number,
    transcript: boolean,
  ): Promise<{ key: string; platform: Platform; result: FetchResult; cached?: EntryMeta }> {
    const signal = job.ac.signal;
    let platform = src.platform;
    const release = await this.gate.acquire(platform, signal, (ms) => {
      this.update(job, { stage: 'waiting', waitMs: ms > 0 ? ms : undefined, pct: undefined, detail: ms > 0 ? undefined : '前一个视频处理中' }, true);
    });
    try {
      const ua = (await this.o.browser.userAgent(job.profile).catch(() => null)) || FALLBACK_UA;
      let cur: Extract<ParsedSource, { kind: 'url' }> = src;
      if (isShortLink(src.url)) {
        this.progress(job, 'opening', null, '展开短链接');
        const full = await this.guard(platform, () => resolveShortLink(src.url, ua, signal), signal);
        const re = parseSource(full);
        if (re.kind !== 'url') throw new VideoFailure('UNSUPPORTED_URL', '短链接没有指向视频');
        cur = re;
        platform = re.platform;
        const realKey = cacheKey(re);
        const shortKey = job.view.key;
        if (realKey !== shortKey) {
          this.aliases[shortKey] = realKey;
          this.saveAliases();
          this.update(job, { key: realKey, source: re.url });
        }
        const hit = this.cached(realKey, null, transcript, re);
        if (hit) return { key: realKey, platform, result: {}, cached: hit };
        await this.gate.pace(platform, signal);
      }
      const key = cacheKey(cur);
      const dir = this.entryDir(key);
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
      const settings = this.settings();
      if (proxyPending()) await waitProxyReady();
      const proxy = videoProxyFor();
      const ctx: FetchContext = {
        platform,
        url: cur.url,
        ...(cur.id ? { id: cur.id } : {}),
        dir,
        tmpDir: this.tmpDir,
        ua,
        proxy,
        maxSeconds,
        wantSubs: transcript,
        signal,
        pace: () => this.gate.pace(platform, signal),
        report: (stage, pct, detail) => this.progress(job, stage, pct, detail),
        cookies: () => this.o.browser.cookies(job.profile),
        cdpUrl: () => this.o.browser.cdpUrl(job.profile),
        browserBusy: () => this.o.browser.isUserControl(job.profile),
        ytdlp: () => this.o.ytdlp.ensure((pct, detail) => this.progress(job, 'installing', pct, detail || '安装 yt-dlp'), signal),
        ffmpeg: () => this.o.ffmpeg.ensure(undefined, signal),
      };
      const fetcher = this.fetchers[platform];
      const result = await this.guard(platform, () => fetcher(ctx), signal);
      if (!result.videoPath && !result.images?.length && !result.overviewOnly) {
        throw new VideoFailure('EMPTY_RESULT', '没有拿到视频或图片');
      }
      return { key, platform, result };
    } finally {
      release();
    }
  }

  /** 纯网络错误重试一次；风控 → 冷却 60 分钟、不重试 */
  private async guard<T>(platform: Platform, fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
    try {
      return await this.gate.withNetworkRetry(fn, signal);
    } catch (e) {
      if (e instanceof VideoFailure && e.code === 'SECURITY_BLOCK') this.gate.markBlocked(platform, e.message);
      throw e;
    }
  }

  /** 本地处理：探测 → 抽帧 → 网格图 → 字幕或转写 → index.md */
  private async processLocal(
    job: Job,
    key: string,
    platform: Platform | 'file',
    src: ParsedSource,
    fetched: FetchResult,
    mode: 'screen' | 'general',
    transcript: boolean,
    tools: FfmpegPair,
    maxSeconds: number,
  ): Promise<EntryMeta> {
    const signal = job.ac.signal;
    const dir = this.entryDir(key);
    fs.mkdirSync(dir, { recursive: true });
    for (const sub of ['frames', 'sheets', 'zoom']) fs.rmSync(path.join(dir, sub), { recursive: true, force: true });

    let info: ProbeResult | null = null;
    let sheets: SheetInfo[] = [];
    let segments: Segment[] | undefined = fetched.segments;
    let transcriptSource: TranscriptSource = fetched.transcriptSource ?? 'none';
    const notes: string[] = [];
    if (fetched.note) notes.push(fetched.note);

    if (fetched.videoPath) {
      this.progress(job, 'frames', null, '读取视频信息');
      info = await probe(tools, fetched.videoPath, signal);
      if (!info.hasVideo) throw new VideoFailure('EMPTY_RESULT', '文件里没有视频画面');
      const limit = src.kind === 'file' && info.duration > maxSeconds ? maxSeconds : undefined;
      if (limit) notes.push(`视频时长超过上限，只处理了前 ${Math.round(maxSeconds / 60)} 分钟。`);

      this.progress(job, 'frames', 0, '抽取关键帧');
      const frames = await extractFrames(tools, fetched.videoPath, {
        mode,
        outDir: path.join(dir, 'frames'),
        duration: info.duration,
        ...(limit ? { maxSeconds: limit } : {}),
        signal,
        onProgress: (pct) => this.progress(job, 'frames', pct * 0.8, '抽取关键帧'),
      });
      this.progress(job, 'frames', 85, '生成网格图');
      sheets = await buildSheets(tools, frames, path.join(dir, 'sheets'), signal);

      if (transcript && !segments?.length && info.hasAudio) {
        this.progress(job, 'transcribing', null, '准备语音识别模型');
        try {
          await this.o.speech.ensureStt(signal);
          this.progress(job, 'transcribing', 0);
          const segs = await transcribeFile(tools, fetched.videoPath, this.o.speech, {
            duration: info.duration,
            ...(limit ? { maxSeconds: limit } : {}),
            signal,
            onProgress: (pct) => this.progress(job, 'transcribing', pct),
          });
          if (segs.length) {
            segments = segs;
            transcriptSource = 'local_stt';
          }
        } catch (e) {
          if (signal.aborted) throw e;
          notes.push(`语音转写失败：${e instanceof Error ? e.message : String(e)}`);
        }
      } else if (transcript && !segments?.length && !info.hasAudio) {
        notes.push('视频没有音轨。');
      }
    }

    const indexPath = path.join(dir, 'index.md');
    const doc: IndexDoc = {
      source: job.view.source,
      platform: platform === 'file' ? 'local' : platform,
      key,
      ...(fetched.title ? { title: fetched.title } : {}),
      ...(fetched.author ? { author: fetched.author } : {}),
      ...(fetched.publishedAt ? { publishedAt: fetched.publishedAt } : {}),
      ...((info?.duration ?? fetched.duration) ? { duration: info?.duration ?? fetched.duration } : {}),
      ...(info ? { width: info.width, height: info.height } : {}),
      ...(fetched.description ? { description: fetched.description } : {}),
      ...(fetched.aiSummary ? { aiSummary: fetched.aiSummary } : {}),
      ...(fetched.outline ? { outline: fetched.outline } : {}),
      transcriptSource: segments?.length ? transcriptSource : 'none',
      ...(segments?.length ? { segments } : {}),
      ...(sheets.length ? { sheets } : {}),
      ...(fetched.images?.length ? { images: fetched.images } : {}),
      ...(fetched.videoPath ? { videoPath: fetched.videoPath } : {}),
      ...(notes.length ? { note: notes.join('\n') } : {}),
    };
    writeIndex(indexPath, doc);

    const t = this.now();
    const meta: EntryMeta = {
      v: META_VERSION,
      key,
      source: job.view.source,
      platform,
      mode,
      transcript,
      createdAt: t,
      lastUsed: t,
      ...(src.kind === 'file' ? { stamp: fileStamp(src.path) ?? undefined } : {}),
      ...(fetched.title ? { title: fetched.title } : {}),
      ...((info?.duration ?? fetched.duration) ? { duration: info?.duration ?? fetched.duration } : {}),
      ...(fetched.videoPath ? { videoPath: fetched.videoPath } : {}),
      ...(fetched.images?.length ? { images: fetched.images } : {}),
      sheets: sheets.map((s) => s.path),
      indexPath,
      ...(doc.note ? { note: doc.note } : {}),
    };
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
    return meta;
  }

  // ───────────── 缓存 ─────────────

  private readMeta(key: string): EntryMeta | null {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(this.entryDir(key), 'meta.json'), 'utf8')) as EntryMeta;
      return m.v === META_VERSION && m.key === key ? m : null;
    } catch {
      return null;
    }
  }

  /** 可复用的缓存：同一视频、处理参数一致（mode 为 null 表示不挑）、本地文件没改过、文件都还在 */
  private cached(key: string, mode: 'screen' | 'general' | null, transcript: boolean, src: ParsedSource): EntryMeta | null {
    const m = this.readMeta(key);
    if (!m) return null;
    if (mode && m.mode !== mode && m.videoPath) return null;
    if (transcript && !m.transcript) return null;
    if (src.kind === 'file' && m.stamp !== fileStamp(src.path)) return null;
    if (!fs.existsSync(m.indexPath) || m.sheets.some((s) => !fs.existsSync(s))) return null;
    if (m.videoPath && !fs.existsSync(m.videoPath)) return null;
    m.lastUsed = this.now();
    try { fs.writeFileSync(path.join(this.entryDir(key), 'meta.json'), JSON.stringify(m, null, 2)); } catch { /* 忽略 */ }
    return m;
  }

  private resultOf(m: EntryMeta): VideoResult {
    return {
      key: m.key,
      dir: path.dirname(m.indexPath),
      indexPath: m.indexPath,
      sheets: m.sheets,
      ...(m.videoPath ? { videoPath: m.videoPath } : {}),
      ...(m.images?.length ? { images: m.images } : {}),
      ...(m.note ? { note: m.note } : {}),
    };
  }

  private saveAliases(): void {
    const keys = Object.keys(this.aliases);
    if (keys.length > 2000) for (const k of keys.slice(0, keys.length - 2000)) delete this.aliases[k];
    try {
      fs.writeFileSync(this.aliasFile, JSON.stringify(this.aliases));
    } catch { /* 忽略 */ }
  }

  private activeKeys(): Set<string> {
    const s = new Set<string>();
    for (const j of this.jobs.values()) if (!isFinished(j.view.stage)) s.add(sha1(j.view.key));
    return s;
  }

  /** 淘汰：超过 7 天没用的删掉；总量超过 5 GB 时按最近使用从旧到新删 */
  sweep(): void {
    const root = path.join(this.o.cacheDir, 'entries');
    let names: string[];
    try {
      names = fs.readdirSync(root);
    } catch {
      return;
    }
    const active = this.activeKeys();
    const now = this.now();
    const entries: { dir: string; used: number; size: number }[] = [];
    for (const n of names) {
      if (active.has(n)) continue;
      const dir = path.join(root, n);
      let used = 0;
      try {
        used = (JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')) as EntryMeta).lastUsed || 0;
      } catch {
        try { used = fs.statSync(dir).mtimeMs; } catch { continue; }
      }
      if (now - used > CACHE_TTL_MS) {
        fs.rmSync(dir, { recursive: true, force: true });
        continue;
      }
      entries.push({ dir, used, size: dirSize(dir) });
    }
    let total = entries.reduce((a, e) => a + e.size, 0);
    for (const e of entries.sort((a, b) => a.used - b.used)) {
      if (total <= CACHE_MAX_BYTES) break;
      fs.rmSync(e.dir, { recursive: true, force: true });
      total -= e.size;
    }
    this.invalidateSizeCache();
  }

  async clearCache(): Promise<void> {
    const root = path.join(this.o.cacheDir, 'entries');
    const active = this.activeKeys();
    let names: string[] = [];
    try { names = fs.readdirSync(root); } catch { /* 空 */ }
    for (const n of names) if (!active.has(n)) fs.rmSync(path.join(root, n), { recursive: true, force: true });
    this.aliases = {};
    this.saveAliases();
    this.invalidateSizeCache();
  }

  // ───────────── 放大 ─────────────

  async frames(req: ZoomRequest): Promise<ZoomResult> {
    const m = this.readMeta(this.aliases[req.key] ?? req.key);
    if (!m) throw new VideoFailure('EMPTY_RESULT', '没有这个视频的缓存，请先用 inspect 处理', '缓存保留 7 天');
    if (!m.videoPath || !fs.existsSync(m.videoPath)) {
      throw new VideoFailure('EMPTY_RESULT', m.images?.length ? '这是图文笔记，没有视频可以放大' : '缓存里的视频文件不在了，请重新 inspect');
    }
    const tools = await this.o.ffmpeg.ensure();
    const duration = m.duration && m.duration > 0 ? m.duration : (await probe(tools, m.videoPath)).duration;
    if (req.from >= duration) throw new VideoFailure('UNSUPPORTED_URL', `开始时间超过视频时长（${Math.floor(duration)} 秒）`);
    // 同参数的放大结果由 zoomFrames 按目录名复用
    const out = path.join(path.dirname(m.indexPath), 'zoom');
    const r = await this.local.run(() => zoomFrames(tools, m.videoPath!, req, duration, out));
    m.lastUsed = this.now();
    try { fs.writeFileSync(path.join(path.dirname(m.indexPath), 'meta.json'), JSON.stringify(m, null, 2)); } catch { /* 忽略 */ }
    this.invalidateSizeCache();
    return r;
  }

  // ───────────── 状态 ─────────────

  private invalidateSizeCache(): void {
    this.sizeCache = null;
    this.sizeInflight = null;
    this.sizeGen++;
  }

  /** 缓存体积（字节，60 秒内复用上次结果） */
  cacheBytes(): Promise<number> {
    return this.cacheBytesAsync();
  }

  private async cacheBytesAsync(): Promise<number> {
    const t = this.now();
    if (this.sizeCache && t - this.sizeCache.at < 60_000) return this.sizeCache.bytes;
    if (this.sizeInflight) return this.sizeInflight;
    const gen = this.sizeGen;
    const p = dirSizeAsync(path.join(this.o.cacheDir, 'entries')).then((bytes) => {
      if (this.sizeGen === gen) {
        this.sizeCache = { at: this.now(), bytes };
      }
      if (this.sizeInflight === p) this.sizeInflight = null;
      return bytes;
    });
    this.sizeInflight = p;
    return p;
  }

  async status(): Promise<VideoStatus> {
    const gate = this.gate.status();
    // 登录态、组件探测与缓存体积并行异步查询，避免阻塞事件循环
    const [login, ff, yt, cacheBytes] = await Promise.all([
      this.o.loginStates?.('default').catch(() => null) ?? Promise.resolve(null),
      this.o.ffmpeg.locate().catch(() => null),
      this.o.ytdlp.locate().catch(() => null),
      this.cacheBytesAsync(),
    ]);
    const platforms: VideoPlatformStatus[] = ALL_PLATFORMS.map((p) => ({
      platform: p,
      cooldownUntil: gate[p].cooldownUntil,
      ...(gate[p].cooldownReason ? { cooldownReason: gate[p].cooldownReason } : {}),
      today: gate[p].today,
      limit: gate[p].limit,
      loggedIn: login ? (login.states as Partial<Record<string, boolean | null>>)[p] ?? null : null,
      homeUrl: PLATFORM_HOME[p],
    }));
    const sites: SocialSiteStatus[] = SOCIAL_SITES.map((s) => {
      const g = gate[s.platform];
      const video = s.category === 'video';
      return {
        platform: s.platform,
        name: s.name,
        category: s.category,
        login: s.login,
        cooldownUntil: g.cooldownUntil,
        ...(g.cooldownReason ? { cooldownReason: g.cooldownReason } : {}),
        ...(video ? { today: g.today, limit: g.limit } : {}),
        loggedIn: s.login === 'none' ? null : (login?.states[s.platform] ?? null),
        homeUrl: s.home,
        checkedAt: login?.checkedAt ?? null,
        source: login?.source ?? 'none',
      };
    });
    const cutoff = this.now() - FINISHED_KEEP_MS;
    return {
      settings: this.settings(),
      platforms,
      sites,
      components: { ffmpeg: !!ff, ytdlp: !!yt },
      cacheBytes,
      jobs: [...this.jobs.values()].map((j) => j.view).filter((v) => !isFinished(v.stage) || v.updatedAt >= cutoff),
    };
  }
}
