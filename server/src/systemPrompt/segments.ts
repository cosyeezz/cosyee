// 主会话系统提示词切段：先按已知的本应用追加段定位，剩余部分是 CLI 内置，按行首「# 」一级标题切。
import type { SpSegment, SystemPromptVersion } from '@cosyee/shared';
import {
  APP_GUIDANCE_DESC,
  APP_MODE_DESC,
  APP_PATH_DESC,
  APP_PEER_DESC,
  APP_REPORT_DESC,
  APP_REPORT_TITLE,
  CLI_HEADINGS,
  CLI_INTRO,
  langOf,
  NO_DESC,
  USER_CAVEMAN_TITLE,
  USER_GLOBAL_TITLE,
} from './describe.js';

/** 本应用当前会追加到系统提示的各段原文（空串 = 未启用） */
export interface AppParts {
  path?: string;
  mode?: string;
  guidance?: string;
  global?: string;
  caveman?: string;
  peer?: string;
  /** 提示词尾部的问题上报段（开启自我优化时） */
  report?: string;
}

const GLOBAL_MARK = '用户全局偏好：';
const CAVEMAN_MARK = '回复精简模式';

interface Hit {
  start: number;
  end: number;
  seg: Omit<SpSegment, 'text' | 'start'>;
}

const APP_DEFS: Array<{
  key: keyof AppParts;
  seg: Omit<SpSegment, 'text' | 'lang' | 'start'>;
  /** 精确子串找不到时，用开头标志定位到段尾 */
  mark?: string;
}> = [
  { key: 'path', seg: { id: 'app:path', title: '文件引用约定', source: 'app', channel: 'system', descZh: APP_PATH_DESC } },
  { key: 'mode', seg: { id: 'app:mode', title: '计划模式约定', source: 'app', channel: 'system', descZh: APP_MODE_DESC } },
  { key: 'guidance', seg: { id: 'app:guidance', title: '委派指引', source: 'app', channel: 'system', descZh: APP_GUIDANCE_DESC } },
  { key: 'global', mark: GLOBAL_MARK, seg: { id: 'user:global', title: USER_GLOBAL_TITLE, source: 'user', channel: 'system' } },
  { key: 'caveman', mark: CAVEMAN_MARK, seg: { id: 'user:caveman', title: USER_CAVEMAN_TITLE, source: 'user', channel: 'system' } },
  { key: 'peer', seg: { id: 'app:peer', title: '跨机委派说明', source: 'app', channel: 'system', descZh: APP_PEER_DESC } },
  { key: 'report', seg: { id: 'app:report', title: APP_REPORT_TITLE, source: 'app', channel: 'system', descZh: APP_REPORT_DESC } },
];

/** Windows 下 .cmd 转发会把换行压成空格，两种形态都试 */
function findPart(full: string, part: string): [number, number] | null {
  for (const p of new Set([part, part.replace(/[\r\n]+/g, ' ')])) {
    const i = full.indexOf(p);
    if (i >= 0) return [i, i + p.length];
  }
  return null;
}

function locateApp(full: string, app: AppParts): Hit[] {
  const hits: Hit[] = [];
  const pending: Array<{ def: (typeof APP_DEFS)[number]; start: number }> = [];
  for (const def of APP_DEFS) {
    const part = app[def.key];
    const exact = part ? findPart(full, part) : null;
    if (exact) {
      hits.push({ start: exact[0], end: exact[1], seg: { ...def.seg, lang: langOf(full.slice(exact[0], exact[1])) } });
    } else if (def.mark) {
      // 当前值与当时值不同：按开头标志定位，段尾待定
      const i = full.indexOf(def.mark);
      if (i >= 0) pending.push({ def, start: i });
    }
  }
  const starts = [...hits.map((h) => h.start), ...pending.map((p) => p.start)].sort((a, b) => a - b);
  for (const p of pending) {
    if (hits.some((h) => p.start >= h.start && p.start < h.end)) continue;
    const next = starts.find((s) => s > p.start);
    const end = next ?? full.length;
    hits.push({ start: p.start, end, seg: { ...p.def.seg, lang: 'zh' } });
  }
  hits.sort((a, b) => a.start - b.start);
  // 去掉重叠（保留先出现的）
  const out: Hit[] = [];
  for (const h of hits) {
    if (out.length && h.start < out[out.length - 1]!.end) continue;
    out.push(h);
  }
  return out;
}

/** 一段 CLI 文本按行首「# 」切；围栏代码块里的不算标题。返回 [标题行|null, 正文] 列表 */
function splitHeadings(chunk: string): Array<{ heading: string | null; text: string }> {
  const lines = chunk.split('\n');
  const parts: Array<{ heading: string | null; lines: string[] }> = [{ heading: null, lines: [] }];
  let fence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) fence = !fence;
    if (!fence && /^# \S/.test(line)) parts.push({ heading: line.trim(), lines: [line] });
    else parts[parts.length - 1]!.lines.push(line);
  }
  return parts.map((p) => ({ heading: p.heading, text: p.lines.join('\n').trim() })).filter((p) => p.text);
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9一-鿿]+/g, '-').replace(/^-+|-+$/g, '') || 'section';
}

/**
 * 把一份完整系统提示词切成段。app 里的各段按精确子串查找，找不到就跳过；
 * 余下部分是 CLI 内置：第一个标题之前是开场段，之后每个一级标题一段。
 */
export function splitSystemPrompt(full: string, app: AppParts = {}): SpSegment[] {
  const hits = locateApp(full, app);
  const segs: Array<Omit<SpSegment, 'start'>> = [];
  const used = new Set<string>();
  const uniq = (id: string): string => {
    let n = id;
    for (let i = 2; used.has(n); i++) n = `${id}-${i}`;
    used.add(n);
    return n;
  };
  const pushCli = (chunk: string, first: boolean) => {
    for (const [k, part] of splitHeadings(chunk).entries()) {
      const lang = langOf(part.text);
      if (part.heading === null) {
        // 开头的无标题段是身份与安全开场；其它位置的无标题段（夹在本应用段之间）单列
        if (first && k === 0) {
          segs.push({ id: uniq(`cli:${CLI_INTRO.id}`), title: CLI_INTRO.title, source: 'cli', lang, descZh: CLI_INTRO.descZh, text: part.text, channel: 'system' });
        } else {
          segs.push({ id: uniq('cli:other'), title: '其它内置文本', source: 'cli', lang, descZh: NO_DESC, text: part.text, channel: 'system' });
        }
        continue;
      }
      const name = part.heading.replace(/^#\s+/, '').trim();
      const known = CLI_HEADINGS[name.toLowerCase()];
      segs.push({
        id: uniq(`cli:${known?.id ?? slug(name)}`),
        title: known?.title ?? name,
        heading: part.heading,
        source: 'cli',
        lang,
        descZh: known?.descZh ?? NO_DESC,
        text: part.text,
        channel: 'system',
      });
    }
  };
  let pos = 0;
  let first = true;
  for (const h of hits) {
    const gap = full.slice(pos, h.start);
    if (gap.trim()) pushCli(gap, first);
    if (gap.trim() || segs.length) first = false;
    const text = full.slice(h.start, h.end).trim();
    segs.push({ ...h.seg, id: uniq(h.seg.id), lang: h.seg.lang, text });
    first = false;
    pos = h.end;
  }
  const tail = full.slice(pos);
  if (tail.trim()) pushCli(tail, first);
  // 中文段不需要说明
  for (const s of segs) if (s.lang === 'zh' && s.source !== 'cli') delete s.descZh;
  return withStarts(full, segs);
}

/** 按顺序在全文里找每段（段文本是全文的子串，去过首尾空白）的起始位置 */
export function withStarts(full: string, segs: Array<Omit<SpSegment, 'start'>>): SpSegment[] {
  let cur = 0;
  return segs.map((s) => {
    const i = full.indexOf(s.text, cur);
    const start = i >= 0 ? i : cur;
    if (i >= 0) cur = i + s.text.length;
    return { ...s, start };
  });
}

export function makeVersion(hash: string, at: number | null, full: string, app: AppParts): SystemPromptVersion {
  return { hash, at, segments: splitSystemPrompt(full, app), text: full, chars: full.length };
}

/** 没有落盘记录时，按当前配置重拼本应用追加的段（顺序同 runner buildArgs） */
export function reconstructAppParts(app: AppParts): string {
  return [app.path, app.mode, app.guidance, app.global, app.caveman, app.peer, app.report].filter(Boolean).join(' ');
}
