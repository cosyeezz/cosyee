import { createHash } from 'node:crypto';
import type { HistoryPageOptions } from './transcripts.js';
import { locateHistoryTurns, sliceHistoryPage, type HistoryPage, type ParsedHistory } from '../engine/shared/history.js';
import type { segmentSources } from './segmentSources.js';

type Sources = ReturnType<typeof segmentSources>;

function hash(parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('base64url');
}

function turnsBefore(parsed: ParsedHistory, line?: number) {
  const { realTurnOpeners, active } = parsed;
  if (line === undefined) return realTurnOpeners.length;
  let lo = 0, hi = realTurnOpeners.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (active[realTurnOpeners[mid]!]!.line < line) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// 用拼接后的目录下标，不能用分叉后重新从零开始的本地段号。
const stride = 2 ** 32;
function cursor(seq: number, line: number) {
  const value = seq * stride + line;
  if (!Number.isSafeInteger(line) || line < 1 || line >= stride || !Number.isSafeInteger(value)) throw new Error('历史行号超过安全范围');
  return value;
}

export async function numericSegmentHistory(sources: Sources, query: HistoryPageOptions, since?: string | null) {
  const { before, locate, turns, limit } = query;
  const index = before === undefined ? sources.length - 1 : Math.floor(before / stride);
  if (!sources[index] || (before !== undefined && (!Number.isSafeInteger(before) || before <= 0 || !(before % stride)))) throw new Error('分段历史游标无效');
  // 目录与查询无关。复用原定位结果，不把活跃文件的大小、mtime 或页边界带入目录。
  const directory: unknown[] = ['segment-directory-4'];
  const stamps = [hash(['numeric-3', turns, limit, before, locate])];
  for (const source of sources) {
    const location = await source.locate();
    directory.push([source.identity, source.segment.endedAt ?? null, location.status,
      location.status === 'located' ? location.key : null]);
    stamps.push(location.version);
  }
  const encode = () => `s4.${hash(directory)}.${hash(stamps)}`;
  const version = encode();
  if (before === undefined && !locate && since === version) return { version, unchanged: true as const };
  let left = turns === 'all' || (turns === undefined && limit === undefined) ? Infinity : Math.max(1, turns ?? limit ?? 1);
  let totalTurns = 0, totalEntries = 0, hasMore = false, found = false;
  const parts: { page?: HistoryPage; seq: number; parsed: Pick<ParsedHistory, 'totalTurns' | 'meta'> }[] = [];
  for (let seq = sources.length - 1; seq >= 0; seq--) {
    const source = await sources[seq]!.read();
    const line = seq === index && before !== undefined ? before % stride : undefined;
    if (source.status !== 'ready') {
      if (source.status === 'empty' || source.status === 'unopened') continue;
      // 读取失败可能没有改变 stat；下次重连必须重新核验，不能命中健康版本。
      // 全部来源均会经过这里的状态检查，断点不随本页预算或定位命中位置变化。
      directory.push(['unavailable', seq, source.status]);
      stamps.push(source.version);
      totalEntries++;
      if (seq > index || line === 1) continue;
      if (found || left <= 0) { hasMore = true; continue; }
      const range = { startLine: 1, endLine: 1, startTurn: 0, endTurn: 0, totalTurns: 0, totalEntries: 1 };
      const entry = { type: 'system', subtype: 'segment_unavailable', reason: source.status,
        engine: sources[seq]!.segment.engine, seq, content: `第 ${seq + 1} 段历史不可用` };
      parts.push({ seq, parsed: { totalTurns: 0, meta: {} }, page: { entries: [entry], range, hasMore: false } });
      if (!locate && turns === undefined) left--;
      continue;
    }
    const { parsed } = source;
    cursor(seq, source.range.endLine);
    totalTurns += parsed.totalTurns;
    totalEntries += parsed.active.length;
    let page: HistoryPage | undefined;
    if (seq <= index && (line === undefined || line > source.range.startLine)) {
      if (found || left <= 0) hasMore = true;
      else {
        const count = locate ? locateHistoryTurns(parsed, locate, line) : undefined;
        found = count !== undefined;
        page = sliceHistoryPage(parsed, { before: line, limit: left, turns: count ?? (locate || left === Infinity ? 'all' : turns === undefined ? undefined : left) });
        if (page.hasMore) { left = 0; hasMore = true; }
        else if (!locate) left -= turns === undefined ? page.entries.length : turnsBefore(parsed, line);
      }
    }
    parts.push({ page, seq, parsed: { totalTurns: parsed.totalTurns, meta: parsed.meta } });
  }
  const entries: HistoryPage['entries'] = [];
  const meta: NonNullable<HistoryPage['meta']> = {};
  let offset = 0, startLine = 0, endLine = 0, startTurn = 0, endTurn = 0;
  for (const { page, seq, parsed } of parts.reverse()) {
    if (page && (!locate || found)) {
      if (!entries.length) { startLine = cursor(seq, page.range.startLine); startTurn = offset + page.range.startTurn; }
      endLine = cursor(seq, page.range.endLine);
      endTurn = offset + page.range.endTurn;
      for (const entry of page.entries) entries.push(entry);
    }
    if (before === undefined) {
      for (const p of parsed.meta.cache ?? []) (meta.cache ??= []).push({ ...p, turn: p.turn + offset });
      for (const p of parsed.meta.compactions ?? []) (meta.compactions ??= []).push({ ...p, turn: p.turn + offset });
    }
    offset += parsed.totalTurns;
  }
  const checked = stamps.length === sources.length + 1 ? version : encode();
  if (before === undefined && !locate && since === checked) return { version: checked, unchanged: true as const };
  return { version: checked, entries, hasMore,
    range: { startLine, endLine, startTurn, endTurn, totalEntries, totalTurns }, meta };
}
