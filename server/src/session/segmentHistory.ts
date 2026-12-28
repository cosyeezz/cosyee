import { createHash } from 'node:crypto';
import type { HistoryPageOptions, Transcripts } from './transcripts.js';
import { locateHistoryTurns, sliceHistoryPage, type HistoryPage, type ParsedHistory } from '../engine/shared/history.js';
import type { Segment, segmentSources } from './segmentSources.js';

export type SegmentQuery = Omit<HistoryPageOptions, 'before'> & { before?: number | string; since?: string | null };
type Sources = ReturnType<typeof segmentSources>;
type Header = Pick<Segment, 'seq' | 'engine'>;
type HistoryRecord = Header & (
  | ({ type: 'page' } & HistoryPage)
  | { type: 'switch'; descriptionId?: string }
  | { type: 'unavailable'; reason: 'missing' | 'corrupt' | 'mismatch' | 'duplicate' }
);
interface Result {
  records: HistoryRecord[];
  version: string;
  before?: string;
  unchanged?: true;
  invalidCursor?: true;
}

function hash(parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('base64url');
}

function decode(value: SegmentQuery['before'], directory: string, length: number) {
  if (typeof value !== 'string' || value.length > 140 + 44 * length) return;
  const [format, index, start, signature, ...keys] = value.split('.');
  if (format !== 's1' || !index || !start || !/^\d+$/.test(index) || !/^\d+$/.test(start)) return;
  const seq = Number(index);
  const line = Number(start);
  if (seq >= length || !Number.isSafeInteger(line) || !line || keys.length > length - seq - 1) return;
  if (keys.some(key => !/^[\w-]{43}$/.test(key))) return;
  return { seq, line, keys: new Set(keys), valid: (version: string) => signature === hash([directory, seq, line, version, keys]) };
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

// 对外仍是 1-based 数字行号。高位是封存后不变的段序号，低 32 位为文件行号。
// 逐段读取，不复制整份历史再切页；旧段只累计轮次、条目数及元数据。
export async function numericSegmentHistory(sources: Sources, query: HistoryPageOptions, since?: string | null) {
  const stride = 2 ** 32;
  const { before, locate, turns, limit } = query;
  const index = before === undefined ? sources.length - 1 : Math.floor(before / stride);
  if (!sources[index] || (before !== undefined && (!Number.isSafeInteger(before) || !(before % stride)))) throw new Error('分段历史游标无效');
  const stamps = [hash([turns, limit, before, locate])];
  for (const source of sources) stamps.push((await source.locate()).version);
  const version = hash(stamps);
  if (before === undefined && !locate && since === version) return { version, unchanged: true as const };
  let left = turns === 'all' || (turns === undefined && limit === undefined) ? Infinity : Math.max(1, turns ?? limit ?? 1);
  let totalTurns = 0, totalEntries = 0, hasMore = false, found = false;
  const parts: { page?: HistoryPage; seq: number; parsed: Pick<ParsedHistory, 'totalTurns' | 'meta'> }[] = [];
  for (let seq = sources.length - 1; seq >= 0; seq--) {
    const source = await sources[seq]!.read();
    if (source.status !== 'ready') continue;
    const { parsed } = source;
    if (source.range.endLine >= stride || !Number.isSafeInteger(seq * stride + source.range.endLine)) throw new Error('历史行号超过安全范围');
    totalTurns += parsed.totalTurns;
    totalEntries += parsed.active.length;
    const line = seq === index && before !== undefined ? before % stride : undefined;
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
      if (!entries.length) { startLine = seq * stride + page.range.startLine; startTurn = offset + page.range.startTurn; }
      endLine = seq * stride + page.range.endLine;
      endTurn = offset + page.range.endTurn;
      for (const entry of page.entries) entries.push(entry);
    }
    if (before === undefined) {
      for (const p of parsed.meta.cache ?? []) (meta.cache ??= []).push({ ...p, turn: p.turn + offset });
      for (const p of parsed.meta.compactions ?? []) (meta.compactions ??= []).push({ ...p, turn: p.turn + offset });
    }
    offset += parsed.totalTurns;
  }
  return { version, entries, hasMore, range: { startLine, endLine, startTurn, endTurn, totalEntries, totalTurns }, meta };
}

// 旧会话在解码段游标之前分流，调用方闭包保留原 historyVersioned 的全部实参。
export function segmentHistory(sources: Sources, query: SegmentQuery, legacy: () => ReturnType<Transcripts['historyVersioned']>) {
  return sources.length ? readSegments(sources, query) : legacy();
}

async function readSegments(sources: Sources, query: SegmentQuery): Promise<Result> {
  const directory = hash(sources.map(s => s.identity));
  const cursor = decode(query.before, directory, sources.length);
  // 只携带已翻过文件的指纹，跨页识别硬链接时不必重新扫描所有新段。
  const seen = cursor?.keys ?? new Set<string>();
  const invalid: Result = { invalidCursor: true, records: [], version: '' };
  if (query.before !== undefined && (!cursor || !sources[cursor.seq])) return invalid;
  const { locate } = query;
  const turns = query.turns;
  const all = turns === 'all' || (turns === undefined && query.limit === undefined && !cursor);
  let left = typeof turns === 'number' ? Math.min(200, Math.max(1, Math.floor(turns))) :
    Math.min(2000, Math.max(1, Math.floor(query.limit ?? 120)));
  const scope = hash([directory, turns, query.limit, query.before, locate]);
  const versions = [scope];
  if (!cursor && !locate && query.since) {
    const match = /^v1\.([\w-]{43})\.(\d+)\.([\w-]{43})$/.exec(query.since);
    const start = Number(match?.[2]);
    if (match?.[1] === scope && start >= 0 && start < sources.length) {
      const stamps = [...versions];
      for (let i = sources.length - 1; i >= start; i--) stamps.push((await sources[i]!.locate()).version);
      if (hash(stamps) === match[3]) return { version: query.since, unchanged: true, records: [] };
    }
  }
  const records: HistoryRecord[] = [];
  let oldest = 0;
  let before: string | undefined;
  let found = false;
  for (let i = cursor?.seq ?? sources.length - 1; i >= 0; i--) {
    const { segment, read } = sources[i]!;
    const { seq, engine, descriptionId } = segment;
    oldest = seq;
    const location = await sources[i]!.locate();
    const source = location.status === 'located' && seen.has(location.key)
      ? { status: 'duplicate' as const, version: location.version } : await read();
    versions.push(source.version);
    const line = cursor?.seq === seq ? cursor.line : undefined;
    if (cursor && line !== undefined && (!cursor.valid(source.version) || source.status !== 'ready')) return invalid;
    if (source.status === 'ready') {
      const { parsed } = source;
      if (location.status !== 'located') return invalid;
      if (line === source.range.startLine) {
        seen.add(location.key);
        continue;
      }
      const count = locate ? locateHistoryTurns(parsed, locate, line) : undefined;
      found = count !== undefined;
      const page = sliceHistoryPage(parsed, { before: line, limit: left,
        turns: count ?? (locate || all ? 'all' : turns === undefined ? undefined : left) });
      if (!page.entries.length) return invalid;
      records.push({ type: 'page', seq, engine, ...page });
      // 只有段内已读到底时才要扣掉本段真实轮数；命令轮不消耗跨段预算。
      if (!page.hasMore && !all && !locate) left -= turns === undefined ? page.entries.length : turnsBefore(parsed, line);
      if (!page.hasMore && seq > 0) records.push({ type: 'switch', seq, engine, descriptionId });
      if (page.hasMore || left <= 0 || found) {
        if (page.hasMore || seq > 0) {
          const start = page.range.startLine;
          const signature = hash([directory, seq, start, source.version, [...seen]]);
          before = ['s1', seq, start, signature, ...seen].join('.');
        }
        break;
      }
    } else if (source.status === 'empty' || source.status === 'unopened') {
      if (!records.length && !cursor && seq > 0) records.push({ type: 'switch', seq, engine, descriptionId });
    } else {
      records.push({ type: 'unavailable', seq, engine, reason: source.status });
      if (seq > 0) records.push({ type: 'switch', seq, engine, descriptionId });
    }
    if (location.status === 'located' && sources[i]!.owns(location.key)) seen.add(location.key);
  }
  const version = `v1.${scope}.${oldest}.${hash(versions)}`;
  if (!cursor && !locate && query.since === version) return { version, unchanged: true, records: [] };
  return { records: locate && !found ? [] : records.reverse(), version, before };
}
