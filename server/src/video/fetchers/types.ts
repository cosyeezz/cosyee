// 各平台获取器的公共约定：服务层准备好上下文（闸门节奏、cookies、UA、代理、组件），获取器只负责把视频 / 图片 / 平台字幕拿到本地。
import type { BrowserCookie } from '../cookies.js';
import type { FfmpegPair } from '../ffmpegEngine.js';
import type { OutlineItem, TranscriptSource } from '../indexDoc.js';
import type { Platform } from '../source.js';
import type { Segment } from '../subtitles.js';

export interface FetchContext {
  platform: Platform;
  url: string;
  id?: string;
  /** 缓存目录：视频存为 video.<ext>，图片存 images/ */
  dir: string;
  /** 临时文件目录（cookies 文件） */
  tmpDir: string;
  ua: string;
  /** yt-dlp 代理参数：null = 跟随系统（不传），'' = 强制直连，其它为代理地址 */
  proxy: string | null;
  /** 时长上限（秒），超过只出概览不下载 */
  maxSeconds: number;
  /** 是否需要平台字幕 */
  wantSubs: boolean;
  signal: AbortSignal;
  /** 任务内请求间隔（2–5 秒随机） */
  pace: () => Promise<void>;
  report: (stage: 'opening' | 'downloading', pct?: number | null, detail?: string) => void;
  cookies: () => Promise<BrowserCookie[]>;
  cdpUrl: () => Promise<string>;
  browserBusy: () => boolean;
  ytdlp: () => Promise<string>;
  ffmpeg: () => Promise<FfmpegPair>;
}

export interface FetchResult {
  title?: string;
  author?: string;
  publishedAt?: string;
  /** 秒 */
  duration?: number;
  description?: string;
  aiSummary?: string;
  outline?: OutlineItem[];
  videoPath?: string;
  /** 图文笔记的图片（本地路径） */
  images?: string[];
  /** 平台字幕 */
  segments?: Segment[];
  transcriptSource?: TranscriptSource;
  /** 超过时长上限，只拿了元数据 */
  overviewOnly?: boolean;
  note?: string;
}

export type Fetcher = (ctx: FetchContext) => Promise<FetchResult>;

/** 秒级 Unix 时间 → YYYY-MM-DD HH:mm（本地时区） */
export function formatEpoch(sec: number | undefined): string | undefined {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return undefined;
  const d = new Date(sec * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function overLimitNote(maxSeconds: number): string {
  return `视频超过时长上限（${Math.round(maxSeconds / 60)} 分钟），只给出概览，未下载视频。可在视频设置里调高时长上限后重试。`;
}
