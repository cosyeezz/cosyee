// 纪要的 Markdown 解析（只用于显示和拆条，不参与存盘）与旧版 JSON 读取。
import fs from 'node:fs';
import type { Decision } from '@cosyee/shared';

/** 文本内换行折成空格，去掉首尾空白 */
export function normalizeText(text: string): string {
  return text.replace(/\r?\n+/g, ' ').trim();
}

/** 最浅缩进的列表项分条，子项并入父项，独立标题留给下一条。 */
export function parseDecisionsMarkdown(raw: string): string[] {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const bullet = /^(\s*)-\s+/;
  let minIndent = Infinity;
  for (const line of lines) {
    const match = bullet.exec(line);
    if (match) minIndent = Math.min(minIndent, match[1]!.length);
  }
  if (minIndent === Infinity) return lines.map((line) => line.trim()).filter(Boolean);

  const out: string[] = [];
  const heading = /^(?:【[^】]*】$|#)|^[\p{P}\s]+$/u;
  // 落盘后再读，行首的 # 会让整条纪要再次被识别为标题。
  const asPrefix = (text: string) => text.replace(/^#+\s*(.*)$/, '【$1】');
  let prefix = '';
  let current = '';
  let hasChild = false;
  function flush() {
    if (!current) return;
    if (!hasChild && (heading.test(current) || /[：:]$/.test(current))) {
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
  return out;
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
