// 委派子代理工具调用事件的入参解析、摘要、后台标志与错误提取。
import type { Json } from '../engine/shared/jsonLines.js';

/** 进度提醒与工具摘要里当前命令最多显示多少字 */
export const CURRENT_SUMMARY_MAX = 300;

const BG_SUFFIX = ' run_in_background';

function parseRawInput(v: unknown): Json | string | null {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Json;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return null;
    try {
      const p = JSON.parse(s);
      if (p && typeof p === 'object' && !Array.isArray(p)) return p as Json;
    } catch { /* 非 JSON 字符串原样当摘要 */ }
    return s;
  }
  return null;
}

function clipSummaryWithSuffix(base: string, suffix: string, max = CURRENT_SUMMARY_MAX): string {
  const flat = base.replace(/\s+/g, ' ').trim();
  if (!suffix) return flat.slice(0, max);
  if (!flat) return suffix.trim().slice(0, max);
  const maxBase = Math.max(0, max - suffix.length);
  const clipped = flat.length > maxBase ? flat.slice(0, maxBase) : flat;
  return `${clipped}${suffix}`;
}

function formatReadRange(raw: Json): string {
  const num = (k: string): number | undefined => {
    const v = raw[k];
    return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
  };
  const startLine = num('StartLine') ?? num('start_line') ?? num('startLine');
  const endLine = num('EndLine') ?? num('end_line') ?? num('endLine');
  const byteOffset = num('ByteOffset') ?? num('byte_offset');
  if (startLine !== undefined || endLine !== undefined || byteOffset !== undefined) {
    let part = '';
    if (startLine !== undefined && endLine !== undefined) part = `${startLine}-${endLine}`;
    else if (startLine !== undefined) part = `${startLine}-`;
    else if (endLine !== undefined) part = `-${endLine}`;
    if (byteOffset !== undefined) part = part ? `${part}@${byteOffset}` : `@${byteOffset}`;
    return ` [${part}]`;
  }
  const offset = num('offset');
  const limit = num('limit');
  if (offset !== undefined || limit !== undefined) {
    const part =
      offset !== undefined && limit !== undefined
        ? `${offset}+${limit}`
        : offset !== undefined
          ? `${offset}+`
          : `+${limit}`;
    return ` [${part}]`;
  }
  const pages = typeof raw.pages === 'string' ? raw.pages.replace(/\s+/g, ' ').trim() : '';
  if (pages) return ` [p${pages}]`;
  return '';
}

function isRunInBackgroundRaw(raw: Json | string | null): boolean {
  return !!raw && typeof raw === 'object' && (raw.run_in_background === true || raw.IsDaemon === true);
}

function summarizeInput(raw: Json | string | null): string {
  if (!raw) return '';
  if (typeof raw === 'string') return raw;
  const bg = isRunInBackgroundRaw(raw);
  const str = (k: string) => (typeof raw[k] === 'string' ? raw[k].trim() : '');
  const cmd = str('command') || str('cmd') || str('CommandLine');
  if (cmd) return bg ? clipSummaryWithSuffix(cmd, BG_SUFFIX) : cmd;
  const pattern = str('pattern');
  const filePath = str('file_path') || str('notebook_path') || str('path') || str('Path') || str('filePath');
  if (pattern) return filePath ? `${pattern} (${filePath})` : pattern;
  if (filePath) {
    const range = formatReadRange(raw);
    return range ? clipSummaryWithSuffix(filePath, range) : filePath;
  }
  const url = str('url');
  if (url) return bg ? clipSummaryWithSuffix(url, BG_SUFFIX) : url;
  const query = str('query');
  if (query) return bg ? clipSummaryWithSuffix(query, BG_SUFFIX) : query;
  const desc = str('description');
  if (desc) return bg ? clipSummaryWithSuffix(desc, BG_SUFFIX) : desc;
  if (bg) return 'run_in_background';
  if (Object.keys(raw).length === 0) return '';
  try {
    return JSON.stringify(raw);
  } catch {
    return '';
  }
}

export function toolNameFromUpdate(u: Json): string {
  const metaName = u?._meta?.['codebuddy.ai/toolName'];
  const raw =
    (typeof u?.name === 'string' && u.name.trim()) ||
    (typeof metaName === 'string' && metaName.trim()) ||
    (typeof u?.title === 'string' && u.title.trim()) ||
    (typeof u?.kind === 'string' && u.kind.trim()) ||
    'tool';
  return raw.slice(0, 120);
}

export function toolSummaryFromUpdate(u: Json): string {
  const fromInput = summarizeInput(parseRawInput(u?.rawInput ?? u?.args));
  if (fromInput) return fromInput.replace(/\s+/g, ' ').trim().slice(0, CURRENT_SUMMARY_MAX);
  const title = typeof u?.title === 'string' ? u.title.trim() : '';
  const explicitName =
    (typeof u?.name === 'string' && u.name.trim()) ||
    (typeof u?._meta?.['codebuddy.ai/toolName'] === 'string' && u._meta['codebuddy.ai/toolName'].trim()) ||
    '';
  if (title && title !== explicitName) return title.replace(/\s+/g, ' ').trim().slice(0, CURRENT_SUMMARY_MAX);
  return '';
}

export function isRunInBackgroundInput(u: Json): boolean {
  return isRunInBackgroundRaw(parseRawInput(u?.rawInput ?? u?.args));
}

export function toolErrorFromUpdate(u: Json): string | undefined {
  if (typeof u?.error === 'string' && u.error.trim()) return u.error.trim().slice(0, 500);
  if (u?.error && typeof u.error === 'object' && typeof u.error.message === 'string' && u.error.message.trim()) {
    return u.error.message.trim().slice(0, 500);
  }
  const raw = u?.rawOutput;
  if (typeof raw === 'string' && raw.trim()) return raw.trim().slice(0, 500);
  if (raw && typeof raw === 'object') {
    for (const k of ['error', 'message', 'output', 'text']) {
      if (typeof raw[k] === 'string' && raw[k].trim()) return raw[k].trim().slice(0, 500);
    }
  }
  if (Array.isArray(u?.content)) {
    const parts: string[] = [];
    for (const c of u.content) {
      if (c?.type === 'content' && c.content?.type === 'text' && typeof c.content.text === 'string' && c.content.text.trim()) {
        parts.push(c.content.text.trim());
      }
    }
    if (parts.length) return parts.join('\n').slice(0, 500);
  }
  return undefined;
}
