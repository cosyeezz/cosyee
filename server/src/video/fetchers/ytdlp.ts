// yt-dlp 获取（YouTube / TikTok / B站视频 / 其他网站）：只运行一次，同时拿视频（≤720p）、字幕和 info.json。
// 参数全部按「像人打开一个视频」取保守值：请求间隔、单连接、限速、不重试平台接口；时长超限用 match-filter 直接跳过下载。
import fs from 'node:fs';
import path from 'node:path';
import { VideoFailure } from '../api.js';
import { exportCookies } from '../cookies.js';
import { runProcess } from '../proc.js';
import { classifyYtdlpError } from '../risk.js';
import { cookieDomains } from '../source.js';
import { parseJson3, parseSrt, parseVtt, type Segment } from '../subtitles.js';
import { formatEpoch, overLimitNote, type FetchContext, type FetchResult } from './types.js';

/** 字幕语言：中文优先，其次英文；只列具体语言，避免拉一堆自动翻译轨道 */
const SUB_LANGS = 'zh-Hans,zh-CN,zh,zh-Hant,zh-TW,en,en-US,en-GB';
const VIDEO_EXTS = ['mp4', 'mkv', 'webm', 'mov'];
/** 整个 yt-dlp 进程的上限（含限速下载） */
const YTDLP_TIMEOUT_MS = 40 * 60 * 1000;

export interface YtdlpArgsInput {
  url: string;
  outDir: string;
  ua: string;
  cookieFile?: string;
  ffmpegDir?: string;
  proxy: string | null;
  maxSeconds: number;
  wantSubs: boolean;
}

/** 组装 yt-dlp 参数（纯函数，便于测试） */
export function buildYtdlpArgs(o: YtdlpArgsInput): string[] {
  const args = [
    '--ignore-config',
    '--no-playlist',
    '--no-update',
    '--no-mtime',
    '--newline',
    '--encoding', 'utf-8',
    '--progress-template', 'download:@@%(progress.downloaded_bytes)s/%(progress.total_bytes,progress.total_bytes_estimate)s',
    '--sleep-requests', '2',
    '--sleep-interval', '3',
    '--max-sleep-interval', '8',
    '--retries', '1',
    '--extractor-retries', '0',
    '--fragment-retries', '3',
    '--limit-rate', '4M',
    '--concurrent-fragments', '1',
    '--socket-timeout', '30',
    '--user-agent', o.ua,
    '--match-filter', `!is_live & duration <= ${Math.max(1, Math.floor(o.maxSeconds))}`,
    '-f', 'bv*[height<=720]+ba/b[height<=720]/bv*+ba/b',
    '--merge-output-format', 'mp4',
    '--write-info-json',
    '--no-write-comments',
    '--no-write-thumbnail',
    '-o', path.join(o.outDir, 'video.%(ext)s'),
  ];
  if (o.cookieFile) args.push('--cookies', o.cookieFile);
  if (o.ffmpegDir) args.push('--ffmpeg-location', o.ffmpegDir);
  if (o.proxy !== null) args.push('--proxy', o.proxy);
  if (o.wantSubs) {
    args.push('--write-subs', '--write-auto-subs', '--sub-langs', SUB_LANGS, '--sub-format', 'json3/vtt/srt/best', '--sleep-subtitles', '2');
  }
  args.push('--', o.url);
  return args;
}

/** 进度行 `@@已下载/总量` → 百分比（总量未知返回 null） */
export function parseYtdlpProgress(line: string): number | null | undefined {
  const m = /^@@(\d+)\/(\d+(?:\.\d+)?|NA|None)\s*$/.exec(line.trim());
  if (!m) return undefined;
  const done = Number(m[1]);
  const total = Number(m[2]);
  if (!Number.isFinite(total) || total <= 0) return null;
  return Math.max(0, Math.min(100, (done / total) * 100));
}

/** match-filter 跳过时的输出：`[download] 标题 does not pass filter (...), skipping ..` */
export function parseFilteredTitle(stdout: string): string | null {
  const m = /^\[download\]\s+(.*?)\s+does not pass filter\b/m.exec(stdout);
  return m ? m[1]!.trim() : null;
}

interface InfoJson {
  id?: string;
  title?: string;
  uploader?: string;
  channel?: string;
  creator?: string;
  timestamp?: number;
  upload_date?: string;
  duration?: number;
  description?: string;
}

function readInfo(dir: string): InfoJson | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'video.info.json'), 'utf8')) as InfoJson;
  } catch {
    return null;
  }
}

function uploadDate(info: InfoJson): string | undefined {
  if (info.timestamp) return formatEpoch(info.timestamp);
  const d = info.upload_date;
  return d && /^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}` : undefined;
}

/** 选字幕：人工字幕优先于自动字幕（yt-dlp 文件名一样，只能按语言偏好），中文优先 */
export function pickSubtitle(files: string[]): string | null {
  const subs = files.filter((f) => /^video\.[\w-]+\.(json3|vtt|srt)$/i.test(f));
  if (!subs.length) return null;
  const lang = (f: string) => f.split('.')[1]!.toLowerCase();
  const rank = (f: string) => {
    const l = lang(f);
    if (l === 'zh-hans' || l === 'zh-cn' || l === 'zh') return 0;
    if (l.startsWith('zh')) return 1;
    if (l.startsWith('en')) return 2;
    return 3;
  };
  return subs.sort((a, b) => rank(a) - rank(b))[0]!;
}

function readSubtitle(file: string): Segment[] {
  const text = fs.readFileSync(file, 'utf8');
  if (/\.json3$/i.test(file)) return parseJson3(text);
  if (/\.vtt$/i.test(file)) return parseVtt(text);
  return parseSrt(text);
}

/** 运行一次 yt-dlp；失败按 stderr 分类成错误码（风控 → SECURITY_BLOCK，由服务层进入冷却） */
export async function fetchWithYtdlp(ctx: FetchContext, o: { wantVideo?: boolean } = {}): Promise<FetchResult> {
  const bin = await ctx.ytdlp();
  const { ffmpeg } = await ctx.ffmpeg();
  fs.mkdirSync(ctx.dir, { recursive: true });
  const domains = cookieDomains(ctx.platform, ctx.url);
  const cookies = domains.length ? await exportCookies(ctx.cookies, domains, ctx.tmpDir) : null;
  try {
    const args = buildYtdlpArgs({
      url: ctx.url,
      outDir: ctx.dir,
      ua: ctx.ua,
      cookieFile: cookies && cookies.count > 0 ? cookies.file : undefined,
      ffmpegDir: path.dirname(ffmpeg),
      proxy: ctx.proxy,
      maxSeconds: ctx.maxSeconds,
      wantSubs: ctx.wantSubs,
    });
    if (o.wantVideo === false) args.splice(args.indexOf('-f'), 2, '--skip-download');
    ctx.report('downloading', null, '连接平台');
    let lastPct = -1;
    const r = await runProcess(bin, args, {
      cwd: ctx.dir,
      signal: ctx.signal,
      timeoutMs: YTDLP_TIMEOUT_MS,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      onLine: (stream, line) => {
        if (stream !== 'stdout') return;
        const pct = parseYtdlpProgress(line);
        if (pct === undefined) return;
        if (pct === null) { if (lastPct !== -2) { lastPct = -2; ctx.report('downloading', null); } return; }
        const rounded = Math.floor(pct);
        if (rounded !== lastPct) { lastPct = rounded; ctx.report('downloading', rounded); }
      },
    });
    if (r.timedOut) throw new VideoFailure('NETWORK', '下载超时', '网络较慢时可稍后再试');
    const files = fs.readdirSync(ctx.dir);
    const info = readInfo(ctx.dir);
    const videoFile = files.find((f) => VIDEO_EXTS.some((e) => f === `video.${e}`));

    if (r.code !== 0 && !videoFile) {
      const c = classifyYtdlpError(r.stderr, ctx.platform);
      const last = r.stderr.split(/\r?\n/).filter((l) => /ERROR:/.test(l)).pop()?.replace(/^.*?ERROR:\s*/, '') ?? '';
      if (c?.code === 'NETWORK' && last) throw new VideoFailure(c.code, `${c.message}（${last.slice(0, 200)}）`, c.hint);
      if (c) throw new VideoFailure(c.code, c.message, c.hint);
      throw new VideoFailure('INTERNAL', `视频提取失败${last ? `：${last.slice(0, 300)}` : ''}`, '平台可能改版了，可以到「本机组件」更新 yt-dlp 后再试');
    }

    const filteredTitle = parseFilteredTitle(r.stdout);
    const base: FetchResult = info
      ? {
          title: info.title,
          author: info.uploader ?? info.channel ?? info.creator,
          publishedAt: uploadDate(info),
          duration: info.duration,
          description: info.description,
        }
      : { title: filteredTitle ?? undefined };

    if (!videoFile && o.wantVideo !== false) {
      if (filteredTitle !== null) return { ...base, overviewOnly: true, note: overLimitNote(ctx.maxSeconds) };
      throw new VideoFailure('EMPTY_RESULT', '没有拿到视频文件', '可能是直播、需要登录或平台限制');
    }

    const sub = ctx.wantSubs ? pickSubtitle(files) : null;
    let segments: Segment[] | undefined;
    if (sub) {
      try {
        const s = readSubtitle(path.join(ctx.dir, sub));
        if (s.length) segments = s;
      } catch { /* 字幕解析失败就走本地转写 */ }
    }
    return {
      ...base,
      ...(videoFile ? { videoPath: path.join(ctx.dir, videoFile) } : {}),
      ...(segments ? { segments, transcriptSource: 'platform_sub' as const } : {}),
    };
  } finally {
    cookies?.cleanup();
  }
}
