// 时间格式解析/格式化与字幕解析（VTT / YouTube json3 / SRT），含标签清洗与滚动字幕去重。

export interface Segment {
  start: number;
  end: number;
  text: string;
}

/**
 * 解析时间字符串或秒数为秒：
 * 支持 `'80'`、`'80.5'`、`'1:20'`、`'00:01:20'`、`'00:01:20.500'`、`'00:01:20,500'`。
 * 非法输入抛错。
 */
export function parseTime(input: string | number): number {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) {
      throw new Error(`无效的时间值：${String(input)}`);
    }
    return input;
  }
  const raw = String(input).trim().replace(',', '.');
  if (!raw) throw new Error('时间字符串不能为空');

  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const sec = Number(raw);
    if (!Number.isFinite(sec) || sec < 0) throw new Error(`无效的时间值：${input}`);
    return sec;
  }

  const parts = raw.split(':');
  if (parts.length !== 2 && parts.length !== 3) {
    throw new Error(`无效的时间格式：${input}`);
  }
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    const isLast = i === parts.length - 1;
    const valid = isLast ? /^\d+(?:\.\d+)?$/.test(p) : /^\d+$/.test(p);
    if (!valid) throw new Error(`无效的时间格式：${input}`);
  }

  const nums = parts.map(Number);
  if (parts.length === 2) {
    return nums[0]! * 60 + nums[1]!;
  }
  return nums[0]! * 3600 + nums[1]! * 60 + nums[2]!;
}

/** 将秒数格式化为 `HH:MM:SS`（负数或非有限数按 0 处理，向下取整） */
export function fmtTime(sec: number): string {
  const s = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

const HTML_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
};

function decodeEntities(text: string): string {
  return text
    .replace(/&(?:amp|lt|gt|quot|#39|apos|nbsp);/gi, (m) => HTML_ENTITIES[m.toLowerCase()] ?? m)
    .replace(/&#(\d+);/g, (_m, n: string) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    });
}

/** 去除 HTML / VTT / ASS 标签并清理多余空白 */
function cleanLine(line: string): string {
  return decodeEntities(line.replace(/<[^>]+>/g, '').replace(/\{\\[^}]*\}/g, ''))
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

interface RawCue {
  start: number;
  end: number;
  lines: string[];
}

/**
 * 清洗并去重滚动字幕（特别是 YouTube 自动字幕的多行滚动重复与渐进式重复）。
 */
function dedupCues(cues: RawCue[]): Segment[] {
  const out: Segment[] = [];
  let prevLines: string[] = [];

  for (const cue of cues) {
    const cleanedLines: string[] = [];
    for (const rawLine of cue.lines) {
      const l = cleanLine(rawLine);
      if (l) cleanedLines.push(l);
    }
    if (cleanedLines.length === 0) continue;

    // 计算当前 cue 开头与上一条末尾重叠的最大行数
    let overlap = 0;
    const maxCheck = Math.min(prevLines.length, cleanedLines.length);
    for (let k = maxCheck; k >= 1; k--) {
      let match = true;
      for (let i = 0; i < k; i++) {
        if (prevLines[prevLines.length - k + i] !== cleanedLines[i]) {
          match = false;
          break;
        }
      }
      if (match) {
        overlap = k;
        break;
      }
    }

    const freshLines = overlap > 0 ? cleanedLines.slice(overlap) : cleanedLines;
    prevLines = cleanedLines;

    if (freshLines.length === 0) {
      if (out.length > 0) {
        const last = out[out.length - 1]!;
        last.end = Math.max(last.end, cue.end);
      }
      continue;
    }

    const text = freshLines.join(' ').replace(/\s+/g, ' ').trim();
    if (!text) continue;

    const last = out[out.length - 1];
    if (last) {
      if (last.text === text) {
        last.end = Math.max(last.end, cue.end);
        continue;
      }
      // 渐进式打字字幕：当前文本是上一条的超集（且时间相邻或重叠）
      if (cue.start - last.end <= 0.5 && text.startsWith(last.text)) {
        last.text = text;
        last.end = Math.max(last.end, cue.end);
        continue;
      }
      // 当前文本是上一条的尾部子串（常见于滚动残影 cue）
      if (cue.start - last.end <= 0.5 && last.text.endsWith(text)) {
        last.end = Math.max(last.end, cue.end);
        continue;
      }
    }

    out.push({
      start: cue.start,
      end: Math.max(cue.start, cue.end),
      text,
    });
  }

  return out;
}

const TIMING_LINE_RE =
  /^((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3})\s*-->\s*((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3})(?:\s+.*)?$/;

/** 解析 WebVTT 字幕 */
export function parseVtt(text: string): Segment[] {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const cues: RawCue[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!.trim();
    // 跳过 NOTE / STYLE / REGION / WEBVTT 区块
    if (
      !line ||
      line === 'WEBVTT' ||
      line.startsWith('WEBVTT ') ||
      line.startsWith('WEBVTT\t') ||
      line.startsWith('NOTE') ||
      line === 'STYLE' ||
      line === 'REGION' ||
      line.startsWith('Kind:') ||
      line.startsWith('Language:')
    ) {
      if (line.startsWith('NOTE') || line === 'STYLE' || line === 'REGION') {
        i++;
        while (i < lines.length && lines[i]!.trim() !== '') i++;
      } else {
        i++;
      }
      continue;
    }

    const m = TIMING_LINE_RE.exec(line);
    if (!m) {
      i++;
      continue;
    }
    const start = parseTime(m[1]!);
    const end = parseTime(m[2]!);
    i++;
    const body: string[] = [];
    while (i < lines.length && lines[i]!.trim() !== '') {
      body.push(lines[i]!);
      i++;
    }
    if (body.length > 0) {
      cues.push({ start, end, lines: body });
    }
  }

  return dedupCues(cues);
}

/** 解析 SRT 字幕 */
export function parseSrt(text: string): Segment[] {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const cues: RawCue[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!.trim();
    const m = TIMING_LINE_RE.exec(line);
    if (!m) {
      i++;
      continue;
    }
    const start = parseTime(m[1]!);
    const end = parseTime(m[2]!);
    i++;
    const body: string[] = [];
    while (i < lines.length && lines[i]!.trim() !== '') {
      body.push(lines[i]!);
      i++;
    }
    if (body.length > 0) {
      cues.push({ start, end, lines: body });
    }
  }

  return dedupCues(cues);
}

/** 解析 YouTube json3 字幕（events[].tStartMs / dDurationMs / segs[].utf8） */
export function parseJson3(json: string | unknown): Segment[] {
  let data: unknown = json;
  if (typeof json === 'string') {
    if (!json.trim()) return [];
    data = JSON.parse(json) as unknown;
  }
  if (!data || typeof data !== 'object') return [];
  const events = (data as { events?: unknown }).events;
  if (!Array.isArray(events)) return [];

  const cues: RawCue[] = [];
  for (const raw of events) {
    if (!raw || typeof raw !== 'object') continue;
    const ev = raw as { tStartMs?: unknown; dDurationMs?: unknown; segs?: unknown };
    if (typeof ev.tStartMs !== 'number' || !Number.isFinite(ev.tStartMs)) continue;
    if (!Array.isArray(ev.segs) || ev.segs.length === 0) continue;

    let combined = '';
    for (const seg of ev.segs) {
      if (seg && typeof seg === 'object' && typeof (seg as { utf8?: unknown }).utf8 === 'string') {
        combined += (seg as { utf8: string }).utf8;
      }
    }
    const rawLines = combined.split(/\r?\n/);
    const start = Math.max(0, ev.tStartMs / 1000);
    const durMs = typeof ev.dDurationMs === 'number' && Number.isFinite(ev.dDurationMs) && ev.dDurationMs > 0
      ? ev.dDurationMs
      : 0;
    const end = start + durMs / 1000;
    cues.push({ start, end, lines: rawLines });
  }

  return dedupCues(cues);
}
