// 视频本地处理流水线：ffprobe 探测、场景抽帧、3x3 时间戳网格图、5 分钟分块语音转写、高清放大抽帧。

import fs from 'node:fs';
import path from 'node:path';
import type { Speech, TranscriptSegment } from '../speech/index.js';
import { pcm16ToFloat32 } from '../speech/wav.js';
import { type FrameMode, VideoFailure, type ZoomRequest, type ZoomResult } from './api.js';
import { type ProcResult, type RunProcessOpts, runProcess } from './proc.js';
import type { Segment } from './subtitles.js';
import { fmtTime } from './subtitles.js';

export { fmtTime, parseJson3, parseSrt, parseTime, parseVtt, type Segment } from './subtitles.js';
export {
  type IndexDoc,
  mergeShortSegments,
  type OutlineItem,
  renderIndex,
  type SheetInfo,
  TRANSCRIPT_MAX_CHARS,
  type TranscriptSource,
  writeIndex,
} from './indexDoc.js';

export interface FfmpegTools {
  ffmpeg: string;
  ffprobe: string;
}

export interface ProbeResult {
  duration: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  hasVideo: boolean;
}

export interface ExtractedFrame {
  path: string;
  time: number;
}

export interface ExtractFramesOptions {
  mode: FrameMode;
  outDir: string;
  maxSeconds?: number;
  duration: number;
  signal?: AbortSignal;
  onProgress?: (pct: number) => void;
}

export interface SheetResult {
  path: string;
  frames: Array<{ time: number; cell: number }>;
}

export interface SpeechLike {
  transcribeSamples: Speech['transcribeSamples'];
}

export interface TranscribeFileOptions {
  duration: number;
  maxSeconds?: number;
  signal?: AbortSignal;
  onProgress?: (pct: number) => void;
  /** 可选注入，用于测试 */
  runProc?: (cmd: string, args: string[], opts?: RunProcessOpts) => Promise<ProcResult>;
}

export const MAX_EXTRACT_FRAMES = 60;
export const FRAMES_PER_SHEET = 9;
export const MAX_ZOOM_FRAMES = 30;
export const DEFAULT_ZOOM_MAX_EDGE = 1280;
export const MAX_ZOOM_EDGE = 1920;
export const TRANSCRIBE_CHUNK_SECONDS = 300; // 5 分钟一大块

function parseFraction(raw: unknown): number {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : 0;
  if (typeof raw !== 'string') return 0;
  const s = raw.trim();
  if (!s) return 0;
  const parts = s.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0 && num > 0) {
      return num / den;
    }
    return 0;
  }
  const v = Number(s);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

function positiveNum(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** 解析 ffprobe JSON 输出 */
export function parseProbeJson(jsonStr: string): ProbeResult {
  const data = JSON.parse(jsonStr) as {
    streams?: Array<Record<string, unknown>>;
    format?: Record<string, unknown>;
  };
  const streams = Array.isArray(data.streams) ? data.streams : [];
  const videoStreams = streams.filter((s) => s.codec_type === 'video');
  // 优先选非封面图（attached_pic）的视频流
  const videoStream =
    videoStreams.find((s) => {
      const disp = s.disposition as Record<string, unknown> | undefined;
      return disp?.attached_pic !== 1;
    }) ?? videoStreams[0];
  const audioStream = streams.find((s) => s.codec_type === 'audio');

  const duration =
    positiveNum(data.format?.duration) ||
    positiveNum(videoStream?.duration) ||
    positiveNum(audioStream?.duration);

  const width = positiveNum(videoStream?.width);
  const height = positiveNum(videoStream?.height);
  const fps = parseFraction(videoStream?.avg_frame_rate) || parseFraction(videoStream?.r_frame_rate);

  return {
    duration,
    width,
    height,
    fps,
    hasAudio: Boolean(audioStream),
    hasVideo: Boolean(videoStream),
  };
}

/** 1. 使用 ffprobe 探测媒体元数据 */
export async function probe(
  tools: FfmpegTools,
  file: string,
  signal?: AbortSignal,
): Promise<ProbeResult> {
  const res = await runProcess(
    tools.ffprobe,
    ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file],
    { signal, timeoutMs: 30_000 },
  );
  if (res.code !== 0) {
    const tail = res.stderr.trim().split(/\r?\n/).pop() || `退出码 ${res.code}`;
    throw new Error(`ffprobe 探测失败：${tail}`);
  }
  return parseProbeJson(res.stdout);
}

/** 构造抽帧用的 ffmpeg 参数（纯函数，便于单测） */
export function buildExtractArgs(
  video: string,
  outDir: string,
  opts: { mode: FrameMode; duration: number; maxSeconds?: number },
): string[] {
  const effectiveDuration =
    opts.maxSeconds && opts.maxSeconds > 0
      ? Math.min(opts.duration > 0 ? opts.duration : opts.maxSeconds, opts.maxSeconds)
      : opts.duration;

  const threshold = opts.mode === 'screen' ? 0.03 : 0.3;
  const baseInterval = opts.mode === 'screen' ? 8 : 15;
  const interval =
    effectiveDuration > 0 ? Math.max(baseInterval, Math.floor(effectiveDuration / 55)) : baseInterval;

  const selectExpr = `eq(n,0)+gt(scene,${threshold})+isnan(prev_selected_t)+gte(t-prev_selected_t,${interval})`;
  const scaleExpr = `scale='if(gte(iw,ih),min(768,iw),-2)':'if(gte(iw,ih),-2,min(768,ih))'`;
  const vf = `select='${selectExpr}',${scaleExpr},showinfo`;

  const args: string[] = ['-y', '-nostdin', '-i', video];
  if (opts.maxSeconds && opts.maxSeconds > 0) {
    args.push('-t', String(opts.maxSeconds));
  }
  args.push('-vf', vf, '-fps_mode', 'vfr', '-q:v', '3', path.join(outDir, 'frame-%04d.jpg'));
  return args;
}

const SHOWINFO_PTS_RE = /\bpts_time:\s*([0-9]+(?:\.[0-9]+)?)/;

/** 解析 ffmpeg showinfo 日志行中的 pts_time（秒）；不匹配返回 null */
export function parseShowinfoLine(line: string): number | null {
  if (!line.includes('pts_time:')) return null;
  if (!line.includes('showinfo') && !/\bn:\s*\d+/.test(line)) return null;
  const m = SHOWINFO_PTS_RE.exec(line);
  if (!m) return null;
  const t = Number(m[1]);
  return Number.isFinite(t) && t >= 0 ? t : null;
}

/**
 * 超出上限时按时间均匀挑选最多 max 项，首帧必留，保持原有时间顺序。
 */
export function selectEvenly<T extends { time: number }>(items: T[], max: number): T[] {
  if (max <= 0) return [];
  if (items.length <= max) return items.slice();
  if (max === 1) return [items[0]!];

  const firstTime = items[0]!.time;
  const lastTime = items[items.length - 1]!.time;
  const span = lastTime - firstTime;

  const chosen = new Set<number>([0]);
  // 尽量按时间均匀挑选，若时间戳无差异则退化为按索引均匀挑选
  for (let k = 1; k < max; k++) {
    const target = span > 0 ? firstTime + (span * k) / (max - 1) : null;
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = 1; i < items.length; i++) {
      if (chosen.has(i)) continue;
      const dist =
        target !== null
          ? Math.abs(items[i]!.time - target)
          : Math.abs(i - (k * (items.length - 1)) / (max - 1));
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) chosen.add(bestIdx);
  }

  return Array.from(chosen)
    .sort((a, b) => a - b)
    .map((idx) => items[idx]!);
}

/** 2. 按场景切换 + 定时间隔抽帧（长边 ≤ 768px，JPEG q=3，总数上限 60） */
export async function extractFrames(
  tools: FfmpegTools,
  video: string,
  opts: ExtractFramesOptions,
): Promise<ExtractedFrame[]> {
  fs.mkdirSync(opts.outDir, { recursive: true });
  // 清理旧的 frame-*.jpg
  for (const name of fs.readdirSync(opts.outDir)) {
    if (/^frame-\d+\.jpg$/.test(name)) {
      try { fs.rmSync(path.join(opts.outDir, name), { force: true }); } catch { /* 忽略 */ }
    }
  }

  const effectiveDuration =
    opts.maxSeconds && opts.maxSeconds > 0
      ? Math.min(opts.duration > 0 ? opts.duration : opts.maxSeconds, opts.maxSeconds)
      : opts.duration;

  const times: number[] = [];
  const args = buildExtractArgs(video, opts.outDir, {
    mode: opts.mode,
    duration: opts.duration,
    maxSeconds: opts.maxSeconds,
  });

  const res = await runProcess(tools.ffmpeg, args, {
    signal: opts.signal,
    onLine: (_stream, line) => {
      const t = parseShowinfoLine(line);
      if (t !== null) {
        times.push(t);
        if (opts.onProgress && effectiveDuration > 0) {
          opts.onProgress(Math.min(99, Math.round((t / effectiveDuration) * 100)));
        }
      }
    },
  });

  if (res.code !== 0) {
    const tail = res.stderr.trim().split(/\r?\n/).pop() || `退出码 ${res.code}`;
    throw new Error(`抽帧失败：${tail}`);
  }

  const files = fs
    .readdirSync(opts.outDir)
    .filter((f) => /^frame-\d+\.jpg$/.test(f))
    .sort();

  const all: ExtractedFrame[] = files.map((f, i) => ({
    path: path.join(opts.outDir, f),
    time: times[i] ?? 0,
  }));

  const kept = selectEvenly(all, MAX_EXTRACT_FRAMES);
  if (kept.length < all.length) {
    const keepSet = new Set(kept.map((f) => f.path));
    for (const f of all) {
      if (!keepSet.has(f.path)) {
        try { fs.rmSync(f.path, { force: true }); } catch { /* 忽略 */ }
      }
    }
  }

  opts.onProgress?.(100);
  return kept;
}

/** 将帧按每张最多 perSheet 格分组（默认 9 格 3x3） */
export function groupFramesForSheets<T>(frames: T[], perSheet = FRAMES_PER_SHEET): T[][] {
  if (frames.length === 0 || perSheet <= 0) return [];
  const groups: T[][] = [];
  for (let i = 0; i < frames.length; i += perSheet) {
    groups.push(frames.slice(i, i + perSheet));
  }
  return groups;
}

/** 转义 ffmpeg drawtext 的 fontfile 路径（Windows 冒号转 `\:`，反斜杠转 `/`） */
export function escapeDrawtextFontPath(fontPath: string): string {
  return fontPath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

/** 转义 drawtext 文本中的冒号与单引号 */
function escapeDrawtextText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

/** 查找系统可用字体文件路径；找不到返回 null */
export async function findSystemFont(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const candidates: string[] = [];
  if (platform === 'win32') {
    const winRoot = (env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows').replace(/\\/g, '/');
    candidates.push(
      `${winRoot}/Fonts/msyh.ttc`,
      `${winRoot}/Fonts/msyh.ttf`,
      `${winRoot}/Fonts/arial.ttf`,
      `${winRoot}/Fonts/consola.ttf`,
    );
  } else if (platform === 'darwin') {
    candidates.push(
      '/System/Library/Fonts/Helvetica.ttc',
      '/System/Library/Fonts/PingFang.ttc',
      '/System/Library/Fonts/Supplemental/Arial.ttf',
      '/Library/Fonts/Arial.ttf',
    );
  } else {
    try {
      const r = await runProcess('fc-match', ['-f', '%{file}', 'sans'], { timeoutMs: 3_000 });
      const p = r.stdout.trim();
      if (r.code === 0 && p && fs.existsSync(p)) return p;
    } catch { /* fc-match 不可用 */ }
    candidates.push(
      '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
      '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
      '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
    );
  }

  for (const p of candidates) {
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch { /* 不存在 */ }
  }
  return null;
}

/** 3. 将关键帧合成为 3x3 网格图，并在每格左上角烧录 HH:MM:SS 时间戳（找不到字体时不烧） */
export async function buildSheets(
  tools: FfmpegTools,
  frames: ExtractedFrame[],
  outDir: string,
  signal?: AbortSignal,
): Promise<SheetResult[]> {
  if (frames.length === 0) return [];
  fs.mkdirSync(outDir, { recursive: true });

  const fontPath = await findSystemFont();
  const escapedFont = fontPath ? escapeDrawtextFontPath(fontPath) : null;
  const groups = groupFramesForSheets(frames, FRAMES_PER_SHEET);
  const results: SheetResult[] = [];

  for (let g = 0; g < groups.length; g++) {
    const group = groups[g]!;
    const outPath = path.join(outDir, `sheet-${String(g + 1).padStart(2, '0')}.jpg`);
    const cols = Math.min(3, group.length);
    const rows = Math.ceil(group.length / cols);

    const args: string[] = ['-y', '-nostdin'];
    for (const f of group) {
      args.push('-i', f.path);
    }

    const filterParts: string[] = [];
    for (let i = 0; i < group.length; i++) {
      const ts = escapeDrawtextText(fmtTime(group[i]!.time));
      let chain = `[${i}:v]scale=480:360:force_original_aspect_ratio=decrease,pad=480:360:(ow-iw)/2:(oh-ih)/2:black`;
      if (escapedFont) {
        chain += `,drawtext=fontfile='${escapedFont}':text='${ts}':x=8:y=8:fontsize=20:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=4`;
      }
      chain += `[v${i}]`;
      filterParts.push(chain);
    }

    if (group.length === 1) {
      args.push('-filter_complex', filterParts.join(';'), '-map', '[v0]');
    } else {
      const inputs = group.map((_, i) => `[v${i}]`).join('');
      filterParts.push(
        `${inputs}concat=n=${group.length}:v=1:a=0,tile=${cols}x${rows}:padding=4:margin=4:color=black[out]`,
      );
      args.push('-filter_complex', filterParts.join(';'), '-map', '[out]');
    }

    args.push('-frames:v', '1', '-q:v', '3', outPath);

    const res = await runProcess(tools.ffmpeg, args, { signal });
    if (res.code !== 0) {
      const tail = res.stderr.trim().split(/\r?\n/).pop() || `退出码 ${res.code}`;
      throw new Error(`生成网格图失败：${tail}`);
    }

    results.push({
      path: outPath,
      frames: group.map((f, idx) => ({ time: f.time, cell: idx + 1 })),
    });
  }

  return results;
}

const NO_AUDIO_RE = /does not contain any stream|matches no streams|Stream specifier .* matches no streams/i;

/** 4. 按 5 分钟大块用 ffmpeg 解码 16k 单声道 PCM 并交给 Speech 转写；无音轨返回 [] */
export async function transcribeFile(
  tools: FfmpegTools,
  video: string,
  speech: SpeechLike,
  opts: TranscribeFileOptions,
): Promise<Segment[]> {
  const totalSec =
    opts.maxSeconds && opts.maxSeconds > 0
      ? Math.min(opts.duration > 0 ? opts.duration : opts.maxSeconds, opts.maxSeconds)
      : opts.duration;
  if (!Number.isFinite(totalSec) || totalSec <= 0) {
    opts.onProgress?.(100);
    return [];
  }

  const exec = opts.runProc ?? runProcess;
  const allSegments: Segment[] = [];

  for (let offset = 0; offset < totalSec; offset += TRANSCRIBE_CHUNK_SECONDS) {
    if (opts.signal?.aborted) {
      const err = new Error('操作已取消');
      err.name = 'AbortError';
      throw err;
    }
    const len = Math.min(TRANSCRIBE_CHUNK_SECONDS, totalSec - offset);
    const pcmChunks: Buffer[] = [];

    const res = await exec(
      tools.ffmpeg,
      [
        '-v',
        'error',
        '-nostdin',
        '-ss',
        String(offset),
        '-t',
        String(len),
        '-i',
        video,
        '-map',
        '0:a:0',
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-f',
        's16le',
        'pipe:1',
      ],
      {
        signal: opts.signal,
        onStdoutData: (chunk) => pcmChunks.push(chunk),
      },
    );

    if (res.code !== 0) {
      if (NO_AUDIO_RE.test(res.stderr)) {
        opts.onProgress?.(100);
        return [];
      }
      const tail = res.stderr.trim().split(/\r?\n/).pop() || `退出码 ${res.code}`;
      throw new Error(`音频解码失败：${tail}`);
    }

    const pcm = Buffer.concat(pcmChunks);
    if (pcm.length === 0) continue;

    const samples = pcm16ToFloat32(pcm);
    const segs: TranscriptSegment[] = await speech.transcribeSamples(
      samples,
      16000,
      (subPct) => {
        if (!opts.onProgress) return;
        const pct = Math.min(99, Math.round(((offset + (len * subPct) / 100) / totalSec) * 100));
        opts.onProgress(pct);
      },
      opts.signal,
    );

    for (const seg of segs) {
      allSegments.push({
        start: seg.start + offset,
        end: seg.end + offset,
        text: seg.text,
      });
    }
  }

  opts.onProgress?.(100);
  return allSegments;
}

/** 7. 放大抽帧：在 [from, to] 区间按 fps 或 count 均匀抽帧（最多 30 张，长边默认 1280、上限 1920），同参数复用 */
export async function zoomFrames(
  tools: FfmpegTools,
  video: string,
  req: ZoomRequest,
  duration: number,
  outDir: string,
  signal?: AbortSignal,
): Promise<ZoomResult> {
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new VideoFailure('EMPTY_RESULT', '视频时长无效，无法抽取局部帧');
  }
  if (!Number.isFinite(req.from) || !Number.isFinite(req.to)) {
    throw new VideoFailure('EMPTY_RESULT', '起止时间无效');
  }

  const from = Math.max(0, Math.min(duration, req.from));
  const to = Math.max(0, Math.min(duration, req.to));
  const span = to - from;
  if (span <= 0) {
    throw new VideoFailure('EMPTY_RESULT', '时间范围无效或超出视频时长', '请确保开始时间小于结束时间且在视频时长范围内');
  }

  const maxEdge = Math.min(
    MAX_ZOOM_EDGE,
    Math.max(64, Math.round(req.maxEdge ?? DEFAULT_ZOOM_MAX_EDGE)),
  );

  let count: number;
  if (req.count !== undefined) {
    if (!Number.isFinite(req.count) || req.count <= 0) {
      throw new VideoFailure('EMPTY_RESULT', '帧数参数 count 必须为正数');
    }
    count = Math.min(MAX_ZOOM_FRAMES, Math.max(1, Math.round(req.count)));
  } else if (req.fps !== undefined) {
    if (!Number.isFinite(req.fps) || req.fps <= 0) {
      throw new VideoFailure('EMPTY_RESULT', '帧率参数 fps 必须为正数');
    }
    count = Math.min(MAX_ZOOM_FRAMES, Math.max(1, Math.round(span * req.fps)));
  } else {
    count = Math.min(MAX_ZOOM_FRAMES, Math.max(1, Math.min(12, Math.ceil(span))));
  }

  const dirName = `${Math.round(from * 1000)}-${Math.round(to * 1000)}-n${count}-e${maxEdge}`;
  const subDir = path.join(outDir, dirName);
  const metaPath = path.join(subDir, 'meta.json');

  // 同参数已存在且帧文件完整时直接复用
  if (fs.existsSync(metaPath)) {
    try {
      const cached = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { frames?: ExtractedFrame[] };
      if (
        Array.isArray(cached.frames) &&
        cached.frames.length > 0 &&
        cached.frames.every((f) => typeof f.path === 'string' && fs.existsSync(f.path))
      ) {
        return { dir: subDir, frames: cached.frames };
      }
    } catch { /* 缓存损坏，重新抽取 */ }
  }

  fs.mkdirSync(subDir, { recursive: true });
  for (const name of fs.readdirSync(subDir)) {
    if (/^frame-\d+\.jpg$/.test(name)) {
      try { fs.rmSync(path.join(subDir, name), { force: true }); } catch { /* 忽略 */ }
    }
  }

  const scaleExpr = `scale='if(gte(iw,ih),min(${maxEdge},iw),-2)':'if(gte(iw,ih),-2,min(${maxEdge},ih))'`;
  const vf =
    count === 1
      ? `${scaleExpr},showinfo`
      : `fps=${(count / span).toFixed(6)},${scaleExpr},showinfo`;

  const relTimes: number[] = [];
  const args: string[] = [
    '-y',
    '-nostdin',
    '-ss',
    String(from),
    '-t',
    String(span),
    '-i',
    video,
    '-vf',
    vf,
    '-frames:v',
    String(count),
    '-q:v',
    '2',
    path.join(subDir, 'frame-%03d.jpg'),
  ];

  const res = await runProcess(tools.ffmpeg, args, {
    signal,
    onLine: (_stream, line) => {
      const t = parseShowinfoLine(line);
      if (t !== null) relTimes.push(t);
    },
  });

  if (res.code !== 0) {
    const tail = res.stderr.trim().split(/\r?\n/).pop() || `退出码 ${res.code}`;
    throw new Error(`放大抽帧失败：${tail}`);
  }

  const files = fs
    .readdirSync(subDir)
    .filter((f) => /^frame-\d+\.jpg$/.test(f))
    .sort();

  if (files.length === 0) {
    throw new VideoFailure('EMPTY_RESULT', '该时间段内未能抽取到画面帧');
  }

  const frames: ExtractedFrame[] = files.map((f, i) => ({
    path: path.join(subDir, f),
    time: from + (relTimes[i] ?? (files.length > 1 ? (span * i) / (files.length - 1) : 0)),
  }));

  fs.writeFileSync(metaPath, JSON.stringify({ frames }, null, 2), 'utf8');
  return { dir: subDir, frames };
}
