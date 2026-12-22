// 在全文里按正则和行号范围找内容。放在工作线程里跑，正则再慢也不会卡住服务。
import { ROW_CHARS, clip, lineAt, rowText, rowWeight, toRows } from './rows.ts';

export interface SearchQuery {
  find?: string;
  exclude?: string;
  from?: number;
  to?: number;
  maxTokens: number;
}

export interface SearchResult {
  total: number;
  folded: boolean;
  hits: number;
  /** 已带行号的原文；命中行用冒号，前后文用短横 */
  shown: { text: string; hit: boolean; tokens: number }[];
  /** 正则写错，已按普通文字查找的参数 */
  literal: ('find' | 'exclude')[];
}

const CONTEXT_LIMIT = 20;

/** 写错的正则按普通文字搜索 */
export function compile(source: string): { regex: RegExp; literal: boolean } {
  const body = source.replace(/^\(\?[ims]+\)/, '');
  try {
    return { regex: new RegExp(body, 'gi'), literal: false };
  } catch {
    return { regex: new RegExp(source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), literal: true };
  }
}

export function search(text: string, query: SearchQuery): SearchResult {
  const rows = toRows(text);
  const from = Math.max(1, query.from ?? 1), to = Math.min(rows.total, query.to ?? rows.total);
  const find = query.find ? compile(query.find) : null, exclude = query.exclude ? compile(query.exclude) : null;
  const hits: number[] = [];
  const excluded = (line: number) => {
    if (!exclude) return false;
    exclude.regex.lastIndex = 0;
    return exclude.regex.test(rows.lines[line]!);
  };
  if (from <= to) {
    for (let line = lineAt(rows, from); line < rows.lines.length && rows.starts[line]! <= to; line++) {
      if (excluded(line)) continue;
      const first = rows.starts[line]!, count = rows.starts[line + 1]! - first, value = rows.lines[line]!;
      const add = (row: number) => { if (row >= from && row <= to && hits[hits.length - 1] !== row) hits.push(row); };
      if (!find) {
        for (let i = 0; i < count; i++) add(first + i);
        continue;
      }
      find.regex.lastIndex = 0;
      if (count === 1) {
        if (find.regex.test(value)) add(first);
        continue;
      }
      // 在完整的原始行上匹配，跨折行处也能找到
      const marked = new Set<number>();
      for (let m = find.regex.exec(value); m; m = find.regex.exec(value)) {
        const last = Math.max(m.index, m.index + m[0].length - 1);
        for (let i = Math.floor(m.index / ROW_CHARS); i <= Math.floor(last / ROW_CHARS) && i < count; i++) marked.add(i);
        if (!m[0]) find.regex.lastIndex++;
        if (marked.size === count) break;
      }
      for (const i of [...marked].sort((a, b) => a - b)) add(first + i);
    }
  }
  const matched = new Set(hits);
  let picked = hits;
  if (find && hits.length <= CONTEXT_LIMIT) {
    const around = new Set<number>();
    for (const row of hits) for (let r = row - 1; r <= row + 1; r++) {
      if (r >= from && r <= to && (matched.has(r) || !excluded(lineAt(rows, r)))) around.add(r);
    }
    picked = [...around].sort((a, b) => a - b);
  }
  const fill = (list: number[]) => {
    const shown: SearchResult['shown'] = [];
    let used = 0;
    for (const row of list) {
      const hit = matched.has(row);
      let value = `${row}${hit ? ':' : '-'} ${rowText(rows, row)}`, cost = rowWeight(value);
      if (used + cost > query.maxTokens) {
        if (shown.length) break;
        value = clip(value, query.maxTokens - 2);
        cost = rowWeight(value);
      }
      shown.push({ text: value, hit, tokens: cost });
      used += cost;
    }
    return shown;
  };
  let shown = fill(picked);
  // 放不下时先保命中行，不带前后文
  if (picked !== hits && shown.filter(row => row.hit).length < hits.length) shown = fill(hits);
  return {
    total: rows.total, folded: rows.folded, hits: hits.length, shown,
    literal: [...(find?.literal ? ['find' as const] : []), ...(exclude?.literal ? ['exclude' as const] : [])],
  };
}
