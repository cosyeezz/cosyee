import { createHash } from 'node:crypto';
import type { HistoryPageOptions, Transcripts } from './transcripts.js';
import type { Json } from '../engine/shared/jsonLines.js';
import { sliceHistoryPage, type HistoryPage, type ParsedHistory } from '../engine/shared/history.js';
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

function matches(entry: Json, target: string) {
  const content = entry.message?.content;
  return entry.uuid === target || entry.message?.id === target || entry.attachment?.source_uuid === target ||
    Array.isArray(content) && content.some(block => block?.type === 'tool_use' && block.id === target);
}

// 定位命中时补到所在提问轮，没命中时整段暂存，直到更早段命中才返回。
function locateTurns(parsed: ParsedHistory, target: string, before?: number) {
  const { active, realTurnOpeners } = parsed;
  const index = active.findIndex(({ line, entry }) => (before === undefined || line < before) && matches(entry, target));
  if (index < 0) return;
  let count = 1;
  for (let i = realTurnOpeners.length - 1; i >= 0; i--) {
    const opener = realTurnOpeners[i]!;
    if (opener <= index) break;
    if (before === undefined || active[opener]!.line < before) count++;
  }
  return count;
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
      const count = locate ? locateTurns(parsed, locate, line) : undefined;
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
      seen.add(location.key);
    } else if (source.status === 'empty' || source.status === 'unopened') {
      if (!records.length && !cursor && seq > 0) records.push({ type: 'switch', seq, engine, descriptionId });
    } else {
      records.push({ type: 'unavailable', seq, engine, reason: source.status });
      if (seq > 0) records.push({ type: 'switch', seq, engine, descriptionId });
    }
  }
  const version = `v1.${scope}.${oldest}.${hash(versions)}`;
  if (!cursor && !locate && query.since === version) return { version, unchanged: true, records: [] };
  return { records: locate && !found ? [] : records.reverse(), version, before };
}
