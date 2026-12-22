// 生成截短版：开头、结尾、省略部分的错误行和汇总行，加强提示。
import { setImmediate as breathe } from 'node:timers/promises';
import { ROW_CHARS, clip, rowText, rowWeight, tokensOf, toRows, type Rows } from './rows.js';
import { keyLine } from './rules.js';
import type { ToolResultSettings } from './settings.js';

export type ToolKind = 'command' | 'read' | 'search' | 'mcp' | 'web' | 'other';

export interface CutOptions {
  id: string;
  kind: ToolKind;
  /** 原文的 Token 数，由调用方算好传入 */
  tokens: number;
  settings: Pick<ToolResultSettings, 'headTokens' | 'tailTokens' | 'keyLines' | 'keyTokens' | 'scanMs'>;
  /** 模型看到的回查工具名 */
  searchTool: string;
  subagent?: boolean;
  exitCode?: number;
}

export interface Cut {
  /** 截短版全文 */
  text: string;
  tokens: number;
  /** 不带头尾的提示，供只能追加提示的失败命令使用 */
  notice: string;
}

type Key = { row: number; text: string; kind: 'summary' | 'error' };

const KEY_CHARS = 200;
const SLICE_MS = 8;
const count = (n: number) => n.toLocaleString('en-US');

/** 扫描省略部分；超过时限返回 null */
async function scan(rows: Rows, from: number, to: number, limitMs: number): Promise<Key[] | null> {
  const found: Key[] = [];
  let active = 0, slice = performance.now();
  for (let i = 0; i < rows.lines.length; i++) {
    if ((i & 127) === 0) {
      const spent = performance.now() - slice;
      if (active + spent > limitMs) return null;
      if (spent > SLICE_MS) {
        active += spent;
        await breathe();
        slice = performance.now();
      }
    }
    if (rows.starts[i + 1]! <= from) continue;
    if (rows.starts[i]! > to) break;
    const hit = keyLine(rows.lines[i]!);
    if (!hit) continue;
    const row = rows.starts[i]! + Math.floor(hit.at / ROW_CHARS);
    if (row < from || row > to) continue;
    const text = rowText(rows, row, i).trim();
    found.push({ row, kind: hit.kind, text: text.length > KEY_CHARS ? `${clipChars(text)}…` : text });
  }
  return found;
}

function clipChars(text: string): string {
  const code = text.charCodeAt(KEY_CHARS - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? KEY_CHARS - 1 : KEY_CHARS);
}

/** 汇总行先占名额，其余从两端往中间取；最后按行号排好 */
function choose(keys: Key[], limit: number, budget: number): Key[] {
  const summaries = keys.filter(k => k.kind === 'summary').slice(-Math.ceil(limit / 2));
  const errors = keys.filter(k => k.kind === 'error');
  const ends: Key[] = [];
  for (let i = 0, j = errors.length - 1; i <= j; i++, j--) {
    ends.push(errors[i]!);
    if (i !== j) ends.push(errors[j]!);
    if (ends.length >= limit) break;
  }
  const chosen: Key[] = [];
  let used = 0;
  for (const key of [...summaries.reverse(), ...ends]) {
    const cost = rowWeight(`${key.row}: ${key.text}`);
    if (chosen.length >= limit || used + cost > budget) break;
    chosen.push(key);
    used += cost;
  }
  return chosen.sort((a, b) => a.row - b.row);
}

function advice(o: CutOptions): string[] {
  const last = o.subagent
    ? '- 不要重跑命令看全文；必须通读时用 lines 分段读，只带回结论和行号。'
    : o.kind === 'read'
      ? '- 不要整份读大文件：先派子代理定位，只带回文件路径和起止行号，再按行号读原文。'
      : '- 不要逐页翻完，也不要重跑命令看全文；必须通读时派子代理，只带回结论和行号。';
  return [
    `- 够用就继续；不够用 ${o.searchTool} 查 id=${o.id}：find 正则查找，exclude 排除，lines 看行号范围。`,
    '- 没搜过全文，不要说“不存在”或“没有其他错误”。',
    last,
  ];
}

/** 头尾已经覆盖全部内容，或截短后并不更小时返回 null */
export async function cut(text: string, o: CutOptions): Promise<Cut | null> {
  const { settings: s } = o;
  const rows = toRows(text);
  const head: string[] = [], tail: string[] = [];
  let from = 1, to = rows.total;
  for (let used = 0; from <= to; from++) {
    const row = rowText(rows, from), cost = rowWeight(row);
    if (used + cost > s.headTokens) {
      // 第一行就放不下：留一段开头，这一行仍算作省略
      if (!head.length) head.push(clip(row, s.headTokens));
      break;
    }
    head.push(row);
    used += cost;
  }
  for (let used = 0; to >= from; to--) {
    const row = rowText(rows, to), cost = rowWeight(row);
    if (used + cost > s.tailTokens) {
      if (!tail.length) tail.push(clip(row, s.tailTokens, true));
      break;
    }
    tail.unshift(row);
    used += cost;
  }
  if (from > to) return null;

  const keys = s.keyLines ? await scan(rows, from, to, s.scanMs) : null;
  const listed = keys ? choose(keys, s.keyLines, s.keyTokens) : [];
  const range = from === to ? `第 ${count(from)} 行` : `第 ${count(from)}–${count(to)} 行`;
  const facts = [
    `共 ${count(rows.total)} 行，省略${range}`,
    ...(rows.folded ? ['过长的行已折成多行，行号按折行后计'] : []),
    ...(o.exitCode !== undefined ? [`退出码 ${o.exitCode}`] : []),
    ...(keys?.length ? [`省略部分有错误和汇总行 ${count(keys.length)} 条${listed.length ? `，${listed.length < keys.length ? '部分' : '全部'}如下：` : ''}`] : []),
  ].join('；');
  const notice = [
    `[结果不完整] ${facts}`,
    ...listed.map(k => `${k.row}: ${k.text}`),
    ...advice(o),
  ].join('\n');
  const short = [
    notice, '', ...head,
    `[…… 省略${range}，结果不完整，答案可能在省略部分；用 ${o.searchTool} 查 id=${o.id} ……]`,
    ...tail,
  ].join('\n');
  const tokens = tokensOf(short);
  return tokens < o.tokens ? { text: short, tokens, notice } : null;
}
