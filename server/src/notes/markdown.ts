// 纪要的 Markdown 解析（只用于显示和拆条，不参与存盘）与旧版 JSON 读取。
import fs from 'node:fs';
import type { Decision } from '@cosyee/shared';

/** 文本内换行折成空格，去掉首尾空白 */
export function normalizeText(text: string): string {
  return text.replace(/\r?\n+/g, ' ').trim();
}

const heading = /^(?:【[^】]*】$|#)|^[\p{P}\s]+$/u;
// 独立段必须以空行隔开，段头只管下一帧。整理分界不改变原始尾部的解析规则。
const factHeader = '<!--cosyee:append:v2-->';
const frame = /^\+ <!--cosyee:fact:v1:(\d+)--> (.+)$/s;
const looksLikeTitle = (text: string) => heading.test(text) || /[：:]$/.test(text);

/** 追加没有详情授权。每个编号前的 n 个反斜杠编码为 2n+1 个，保留 Markdown 源文。 */
export function escapeTickets(text: string): string {
  return text.replace(/#(?=\d)/g, (_, at: number) => {
    let start = at;
    while (start && text[start - 1] === '\\') start--;
    return '\\'.repeat(at - start + 1) + '#';
  });
}

export function appendBullets(separate: boolean, texts: readonly string[]): string {
  return texts.map((text, i) => {
    const independent = (i === 0 && separate) || looksLikeTitle(text) || text === '已整理至此';
    return independent ? `\n${factHeader}\n+ <!--cosyee:fact:v1:${text.length}--> ${text}\n` : `- ${text}\n`;
  }).join('');
}

export function parseDecisionsMarkdown(raw: string): string[] {
  return parseNotes(raw).items;
}

/** 在原有拆条过程中同时判断末段是否可能吸收下一条，不另扫全文或依赖位置索引。 */
export function parseNotes(raw: string) {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const items: string[] = [];
  let start = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== factHeader || (i > 0 && lines[i - 1] !== '')) continue;
    const match = frame.exec(lines[i + 1] ?? '');
    if (!match || String(match[2]!.length) !== match[1]) continue;
    if (i > start) parseLegacyLines(lines.slice(start, i), items);
    if (match[2]!.trim()) items.push(match[2]!);
    i++;
    start = i + 1;
  }
  const separate = parseLegacyLines(start ? lines.slice(start) : lines, items);
  return { items, separate };
}

function parseLegacyLines(lines: string[], out: string[]) {
  const bullet = /^(\s*)-\s+/;
  let minIndent = Infinity;
  for (const line of lines) {
    const match = bullet.exec(line);
    if (match) minIndent = Math.min(minIndent, match[1]!.length);
  }
  if (minIndent === Infinity) {
    const prior = out.length;
    for (const line of lines) if (line.trim()) out.push(line.trim());
    return out.length !== prior;
  }

  // 落盘后再读，行首的 # 会让整条纪要再次被识别为标题。
  const asPrefix = (text: string) => text.replace(/^#+\s*(.*)$/, '【$1】');
  let prefix = '';
  let current = '';
  let hasChild = false;
  function flush() {
    if (!current) return;
    if (!hasChild && looksLikeTitle(current)) {
      prefix += asPrefix(current);
    } else {
      out.push(prefix + current);
      prefix = '';
    }
    current = '';
    hasChild = false;
  }

  for (const line of lines) {
    const match = bullet.exec(line);
    const text = line.slice(match?.[0].length ?? 0).trim();
    if (!text) continue;
    if (match && match[1]!.length === minIndent) {
      flush();
      current = text;
    } else if (match) {
      const separator = !current || /[；。，：;,.:]$/.test(current) ? '' : '；';
      current += separator + text;
      hasChild = true;
    } else if (heading.test(text) || (text.length <= 40 && /[：:]$/.test(text))) {
      flush();
      prefix += asPrefix(text);
    } else {
      current = current ? current + ' ' + text : text;
    }
  }
  flush();
  return minIndent > 0 || prefix.length > 0;
}

export function toBullets(texts: readonly string[]): string {
  return texts.map((text) => `- ${normalizeText(text)}\n`).join('');
}

/** 旧版 <id>.json：去掉被后来条目取代的，保留原记录时间 */
export function readLegacyJson(file: string): Decision[] {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
    const list = (raw as { items?: unknown }).items;
    if (!Array.isArray(list)) return [];
    const entries: { n: number; text: string; at: number; replaces?: number }[] = [];
    const seen = new Set<number>();
    for (const entry of list) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const r = entry as Record<string, unknown>;
      if (typeof r.n !== 'number' || !Number.isInteger(r.n) || r.n < 1 || seen.has(r.n)) continue;
      if (typeof r.decision !== 'string') continue;
      const text = normalizeText(r.decision);
      if (!text) continue;
      seen.add(r.n);
      const at = typeof r.at === 'number' && Number.isFinite(r.at) ? r.at : 0;
      const replaces = typeof r.replaces === 'number' && Number.isInteger(r.replaces) && r.replaces >= 1 ? r.replaces : undefined;
      entries.push({ n: r.n, text, at, ...(replaces !== undefined ? { replaces } : {}) });
    }
    entries.sort((a, b) => a.n - b.n);
    const replaced = new Set(entries.flatMap((e) => (e.replaces !== undefined ? [e.replaces] : [])));
    return entries.filter((e) => !replaced.has(e.n)).map((e) => ({ text: e.text, at: e.at }));
  } catch {
    return [];
  }
}
