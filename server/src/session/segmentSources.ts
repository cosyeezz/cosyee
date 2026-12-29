import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { open } from 'node:fs/promises';
import { normalize } from 'node:path';
import type { EngineAdapter } from '../engine/contract.js';
import { isSafeId } from '../engine/shared/pathIds.js';
import type { Transcripts } from './transcripts.js';
import type { ParsedHistory } from '../engine/shared/history.js';
import type { BindingSegment } from './bindingSegments.js';
import type { SwitchIntent } from './coordinator/engineSwitchJournal.js';

export type Segment = Pick<BindingSegment, 'seq' | 'sessionId' | 'engine' | 'firstTurn' | 'requestId' | 'native'> &
  Pick<SwitchIntent, 'descriptionId'> & Partial<Pick<BindingSegment, 'endedAt'>>;

/** 分叉已复制当时的活动段；只读拼入此前已经封存的段，绝不引用来源后续追加。 */
export function forkHistoryPrefix(id: string, directory: (key: string) => readonly Segment[],
    forkOf: (key: string) => { src: string; at: number; until?: number } | undefined, depth: number) {
  const seen = new Set([id]);
  const prefix: Segment[][] = [];
  let cutoff = Infinity;
  while (depth-- > 0) {
    const fork = forkOf(id);
    if (!fork?.src || seen.has(fork.src)) break;
    cutoff = Math.min(cutoff, fork.until ?? fork.at);
    if (!Number.isFinite(cutoff) || cutoff <= 0) break;
    id = fork.src;
    seen.add(id);
    const sealed: Segment[] = [];
    for (const segment of directory(id)) {
      if (segment.endedAt == null || segment.endedAt > cutoff) break;
      sealed.push(segment);
    }
    if (sealed.length) prefix.push(sealed);
  }
  return prefix.reverse();
}

export interface ReadDiagnostics {
  badLines: boolean;
  /** null 表示没有可核验的身份。 */
  identityMatches: boolean | null;
}

export function segmentProjectionFile(sessionId: string, seq: number) {
  const id = seq === 0 ? sessionId : `${sessionId}-${seq}`;
  return { id, name: `${id}.jsonl` };
}

type Reference = Pick<Segment, 'sessionId' | 'engine' | 'native'> & { seq: number | null };
type Target = { root: EngineAdapter['history']; id: string };

function fileId(root: Target['root'], { sessionId, seq, native }: Reference) {
  if (native === null) return null;
  if (root === 'runtime') return segmentProjectionFile(sessionId, seq ?? 0).id;
  return native;
}

interface Ports {
  adapter(engine: Segment['engine']): Pick<EngineAdapter, 'history'>;
  // 两个 locate 分别限定在一个根内，不能用会跨根回退的 Transcripts.locate。
  native: Transcripts['locate'];
  runtime: Transcripts['locate'];
  stat(file: string): Promise<Pick<Stats, 'size' | 'mtimeMs' | 'dev' | 'ino'>>;
  parsedHistory(file: string, segment: Segment): Promise<ReadDiagnostics & { parsed?: ParsedHistory }>;
}

type Absent = { status: 'unopened' | 'missing' | 'empty' | 'corrupt' | 'mismatch' | 'duplicate'; range: null; file?: string; version: string };
type Located = { status: 'located'; file: string; key: string; version: string };
type Source = Absent | { status: 'ready'; file: string; version: string; parsed: ParsedHistory;
  range: { startLine: number; endLine: number } };

function digest(parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('base64url');
}
function failure(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'corrupt';
}

// 每次请求建一份计划。按需定位，不能为取最新一页先 stat 全部旧段。
export function segmentSources(segments: readonly Segment[], cwd: string, ports: Ports,
    owners = new Map<string, Segment>()) {
  return segments.map((segment, index) => {
    const { seq, engine, native, sessionId } = segment;
    if (seq !== index || sessionId !== segments[0]?.sessionId) throw new Error('分段目录不连续');
    const root = ports.adapter(engine).history;
    // 只有投影按宿主编号命名；原生分叉的文件编号可能与宿主不同。
    const id = fileId(root, segment);
    const identity = digest([root, cwd, id, engine, native, sessionId, seq, segment.firstTurn, segment.requestId, segment.descriptionId]);
    function absent(status: Absent['status'], file?: string, stamp?: string): Absent {
      return { status, file, range: null, version: digest([identity, file, status, stamp]) };
    }
    async function inspect(): Promise<Located | Absent> {
      if (id === null) return absent('unopened');
      if (!isSafeId(id)) return absent('corrupt');
      let file: string | undefined;
      try {
        file = (await ports[root](id, cwd))?.file;
        if (!file) return absent('missing');
        const { dev, ino, size, mtimeMs } = await ports.stat(file);
        const key = digest(ino ? [dev, ino] : [normalize(file)]);
        const version = digest([identity, file, key, size, mtimeMs]);
        if (!size) return absent('empty', file, version);
        return { status: 'located', file, key, version };
      } catch (error) {
        return absent(failure(error), file);
      }
    }
    let pending: ReturnType<typeof inspect> | undefined;
    const locate = () => pending ??= inspect();
    // 历史和用量均从新到旧；定位和版本探测不能抢占文件。
    // 分叉链各宿主的 seq 都从零开始；用本次计划中的段对象区分认领者。
    const duplicate = (key: string) => owners.has(key) && owners.get(key) !== segment;
    function claim(key: string) {
      if (duplicate(key)) return false;
      owners.set(key, segment);
      return true;
    }
    async function read(): Promise<Source> {
      const location = await locate();
      if (location.status !== 'located') return location;
      const { file, version, key } = location;
      if (duplicate(key)) return absent('duplicate', file, version);
      try {
        const { parsed, badLines, identityMatches } = await ports.parsedHistory(file, segment);
        if (identityMatches !== true) return absent('mismatch', file, version);
        if (!claim(key)) return absent('duplicate', file, version);
        if (badLines || !parsed) return absent('corrupt', file, version);
        const { active } = parsed;
        if (!active.length) return absent('empty', file, version);
        return { file, status: 'ready', parsed, version,
          range: { startLine: active[0]!.line, endLine: active[active.length - 1]!.line } };
      } catch (error) {
        return absent(failure(error), file, version);
      }
    }
    return { segment, root, id, identity, locate, read, adapter: ports.adapter, duplicate, claim, owns: (key: string) => owners.get(key) === segment };
  });
}

// 两根均用顶层 sessionId。只信完整行；首条消息过大或前导元数据太长时宁可保留文件。
type OpenPrefix = (file: string) => Promise<{ read(buffer: Buffer): Promise<{ bytesRead: number }>; close(): Promise<void> }>;
const conflictingIdentity = Symbol('conflictingIdentity');
type PurgeIdentity = string | typeof conflictingIdentity | null;
export async function readPurgeIdentity(file: string, openPrefix: OpenPrefix = name => open(name, 'r')): Promise<PurgeIdentity> {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const handle = await openPrefix(file);
  try {
    const { bytesRead } = await handle.read(buffer);
    const lines = buffer.toString('utf8', 0, bytesRead).replace(/^\uFEFF/, '').split('\n');
    lines.pop(); // 前缀末尾可能只包含半行。
    let owner: string | null = null;
    let invalid = false;
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const id = JSON.parse(line)?.sessionId;
        if (id === undefined) continue;
        if (typeof id !== 'string' || !id) invalid = true;
        else if (owner !== null && owner !== id) return conflictingIdentity;
        else owner = id;
      } catch { invalid = true; }
    }
    return invalid ? null : owner;
  } finally { await handle.close(); }
}

interface PurgePorts {
  otherBindings(sessionId: string): Iterable<Reference>;
  readIdentity(file: string): Promise<PurgeIdentity>;
}

// 只交付文件身份；回收站仍须在删除前核对根、文件及附属目录，不能用原生引用拼路径。
export async function segmentPurgeTargets(sources: ReturnType<typeof segmentSources>, ports: PurgePorts) {
  const targets: Target[] = [];
  const skipped: (Target & { reason: 'unknown' | 'mismatch' | 'shared' })[] = [];
  const first = sources[0];
  if (!first) return { targets, skipped };
  const candidates = new Set<string>();
  for (const { root, id } of sources) {
    if (id === null) continue;
    if (!isSafeId(id)) throw new Error('转录文件编号不合法');
    candidates.add(`${root}:${id}`);
  }
  const shared = new Set<string>();
  let known = true;
  try {
    for (const ref of ports.otherBindings(first.segment.sessionId)) {
      const root = first.adapter(ref.engine).history;
      const id = fileId(root, ref);
      if (id === null) continue;
      if (!isSafeId(id) || (root !== 'runtime' && root !== 'native')) throw new Error('无效的转录引用');
      const key = `${root}:${id}`;
      if (candidates.has(key)) shared.add(key);
      // 对旧零段保守保护宿主同名文件，但不把它当作分叉正文或自身删除目标。
      if (root === 'native' && ref.seq === 0) {
        const host = `${root}:${ref.sessionId}`;
        if (candidates.has(host)) shared.add(host);
      }
    }
  } catch { known = false; }
  for (const { root, id, segment, locate } of sources) {
    if (id === null) continue;
    const location = await locate();
    if (location.status === 'missing') continue;
    if (!known || shared.has(`${root}:${id}`)) {
      skipped.push({ root, id, reason: known ? 'shared' : 'unknown' });
      continue;
    }
    let match: boolean | null = null;
    if (location.status === 'located') {
      try {
        const owner = await ports.readIdentity(location.file);
        match = owner ? owner === (root === 'runtime' ? segment.sessionId : id) : null;
      }
      catch (error) { if (failure(error) === 'missing') continue; }
    }
    if (match !== true) skipped.push({ root, id, reason: match === false ? 'mismatch' : 'unknown' });
    else targets.push({ root, id });
  }
  return { targets, skipped };
}
