// 生成视频理解的 index.md（供模型先读文字概览与网格图，再按需放大某段）。
// 面向模型的文本严格不出现品牌名，只保留命令行工具名 cosyee-video。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fmtTime, type Segment } from './subtitles.js';

export interface SheetInfo {
  path: string;
  frames: Array<{ time: number; cell: number }>;
}

export interface OutlineItem {
  time?: number;
  title: string;
  summary?: string;
}

export type TranscriptSource = 'platform_sub' | 'ai_sub' | 'local_stt' | 'none';

export interface IndexDoc {
  /** 来源（链接或本地路径） */
  source: string;
  /** 平台（如 youtube / bilibili / douyin / xiaohongshu / tiktok / generic / local） */
  platform?: string;
  /** 缓存键 */
  key: string;
  title?: string;
  author?: string;
  publishedAt?: string;
  /** 时长（秒） */
  duration?: number;
  width?: number;
  height?: number;
  description?: string;
  /** 平台 AI 总结 */
  aiSummary?: string;
  /** 平台 AI 大纲（带时间戳） */
  outline?: OutlineItem[];
  /** 字幕/转写来源 */
  transcriptSource?: TranscriptSource;
  /** 按时间排列的字幕或转写段落 */
  segments?: Segment[];
  /** 网格图列表 */
  sheets?: SheetInfo[];
  /** 图文笔记图片列表 */
  images?: string[];
  /** 视频文件路径 */
  videoPath?: string;
  /** 超长只出概览、只处理了前 N 分钟等说明 */
  note?: string;
}

/** 字幕/转写文本输出字符上限（约 60k 字符） */
export const TRANSCRIPT_MAX_CHARS = 60_000;

const TRANSCRIPT_SOURCE_LABEL: Record<TranscriptSource, string> = {
  platform_sub: '平台字幕',
  ai_sub: 'AI 字幕',
  local_stt: '本地转写',
  none: '无',
};

function joinText(a: string, b: string): string {
  const needSpace = /[A-Za-z0-9]$/.test(a) && /^[A-Za-z0-9]/.test(b);
  return needSpace ? `${a} ${b}` : `${a}${b}`;
}

/** 合并相邻的短字幕/转写段落，减少零碎时间戳行 */
export function mergeShortSegments(
  segments: Segment[],
  opts: { maxGapSec?: number; maxChars?: number; maxSpanSec?: number } = {},
): Segment[] {
  const maxGap = opts.maxGapSec ?? 2;
  const maxChars = opts.maxChars ?? 80;
  const maxSpan = opts.maxSpanSec ?? 20;
  const out: Segment[] = [];

  for (const raw of segments) {
    const text = raw.text.trim();
    if (!text) continue;
    const start = Math.max(0, raw.start);
    const end = Math.max(start, raw.end);
    const prev = out[out.length - 1];
    if (
      prev &&
      start - prev.end <= maxGap &&
      end - prev.start <= maxSpan &&
      prev.text.length + text.length + 1 <= maxChars
    ) {
      prev.text = joinText(prev.text, text);
      prev.end = Math.max(prev.end, end);
    } else {
      out.push({ start, end, text });
    }
  }
  return out;
}

/** 渲染 index.md 全文 */
export function renderIndex(doc: IndexDoc): string {
  const lines: string[] = [];
  const heading = doc.title?.trim() || '视频内容索引';
  lines.push(`# ${heading}`, '');

  lines.push('## 基本信息', '');
  lines.push(`- 来源：${doc.source}`);
  if (doc.platform) lines.push(`- 平台：${doc.platform}`);
  lines.push(`- 缓存键：\`${doc.key}\``);
  if (doc.author) lines.push(`- 作者：${doc.author}`);
  if (doc.publishedAt) lines.push(`- 发布时间：${doc.publishedAt}`);
  if (typeof doc.duration === 'number' && Number.isFinite(doc.duration) && doc.duration > 0) {
    lines.push(`- 时长：${fmtTime(doc.duration)}（${Math.round(doc.duration)} 秒）`);
  }
  if (doc.width && doc.height) {
    lines.push(`- 分辨率：${doc.width}x${doc.height}`);
  }
  if (doc.videoPath) {
    lines.push(`- 视频文件：\`${doc.videoPath}\``);
  }
  lines.push('');

  if (doc.note?.trim()) {
    lines.push('## 说明', '', doc.note.trim(), '');
  }

  if (doc.description?.trim()) {
    lines.push('## 简介', '', doc.description.trim(), '');
  }

  if (doc.aiSummary?.trim() || (doc.outline && doc.outline.length > 0)) {
    lines.push('## 平台 AI 总结与大纲', '');
    if (doc.aiSummary?.trim()) {
      lines.push(doc.aiSummary.trim(), '');
    }
    if (doc.outline && doc.outline.length > 0) {
      for (const item of doc.outline) {
        const ts = typeof item.time === 'number' && Number.isFinite(item.time) ? `[${fmtTime(item.time)}] ` : '';
        const detail = item.summary?.trim() ? `：${item.summary.trim()}` : '';
        lines.push(`- ${ts}${item.title.trim()}${detail}`);
      }
      lines.push('');
    }
  }

  if (doc.sheets && doc.sheets.length > 0) {
    lines.push('## 关键帧网格图', '');
    for (const sheet of doc.sheets) {
      const name = path.basename(sheet.path);
      const cells = sheet.frames.map((f) => `${f.cell}=${fmtTime(f.time)}`).join(' ');
      lines.push(`- ${name}：${cells}`);
      lines.push(`  - 路径：\`${sheet.path}\``);
    }
    lines.push('');
  }

  if (doc.images && doc.images.length > 0) {
    lines.push('## 图片列表', '');
    for (let i = 0; i < doc.images.length; i++) {
      lines.push(`${i + 1}. \`${doc.images[i]!}\``);
    }
    lines.push('');
  }

  const src: TranscriptSource = doc.transcriptSource ?? (doc.segments && doc.segments.length > 0 ? 'platform_sub' : 'none');
  lines.push(`## 字幕与转写（来源：${TRANSCRIPT_SOURCE_LABEL[src]}）`, '');
  const merged = doc.segments && doc.segments.length > 0 ? mergeShortSegments(doc.segments) : [];
  if (merged.length === 0) {
    lines.push('（无字幕或语音转写内容）', '');
  } else {
    let charCount = 0;
    let truncated = false;
    for (const seg of merged) {
      const row = `[${fmtTime(seg.start)}] ${seg.text}`;
      if (charCount + row.length > TRANSCRIPT_MAX_CHARS) {
        truncated = true;
        break;
      }
      lines.push(row);
      charCount += row.length + 1;
    }
    if (truncated) {
      lines.push('', `……（内容超过约 ${TRANSCRIPT_MAX_CHARS.toLocaleString('en-US')} 字符，已截断）`);
    }
    lines.push('');
  }

  lines.push('## 查看建议', '');
  lines.push('1. 先阅读上方文字与网格图，掌握全片结构与关键画面。');
  lines.push('2. 需要细看某段时间或放大清晰度时，执行以下命令抽取高清帧：');
  lines.push('');
  lines.push('```bash');
  lines.push(`cosyee-video frames ${doc.key} --from HH:MM:SS --to HH:MM:SS [--count N|--fps F] [--max-edge 1280]`);
  lines.push('```');
  lines.push('');

  return lines.join('\n');
}

/** 生成并原子写入 index.md */
export function writeIndex(file: string, doc: IndexDoc): void {
  const content = renderIndex(doc);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, content, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 忽略 */ }
    throw e;
  }
}
