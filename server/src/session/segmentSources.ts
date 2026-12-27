import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { normalize } from 'node:path';
import type { EngineAdapter } from '../engine/contract.js';
import { isSafeId } from '../engine/shared/pathIds.js';
import type { Transcripts } from './transcripts.js';
import type { ParsedHistory } from '../engine/shared/history.js';
import type { BindingSegment } from './bindingSegments.js';
import type { SwitchIntent } from './coordinator/engineSwitchJournal.js';

export type Segment = Pick<BindingSegment, 'seq' | 'sessionId' | 'engine' | 'firstTurn' | 'requestId' | 'native'> &
  Pick<SwitchIntent, 'descriptionId'>;

export interface ReadDiagnostics {
  badLines: boolean;
  identityMatches: boolean;
}

export function segmentProjectionFile(sessionId: string, seq: number) {
  const id = seq === 0 ? sessionId : `${sessionId}-${seq}`;
  return { id, name: `${id}.jsonl` };
}

interface Ports {
  adapter(engine: Segment['engine']): Pick<EngineAdapter, 'history'>;
  // 两个 locate 分别限定在一个根内，不能用会跨根回退的 Transcripts.locate。
  native: Transcripts['locate'];
  runtime: Transcripts['locate'];
  stat(file: string): Promise<Pick<Stats, 'size' | 'mtimeMs' | 'dev' | 'ino'>>;
  parsedHistory(file: string, segment: Segment): Promise<ReadDiagnostics & { parsed: ParsedHistory }>;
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
export function segmentSources(segments: readonly Segment[], cwd: string, ports: Ports) {
  const owners = new Map<string, number>();
  return segments.map((segment, index) => {
    const { seq, engine, native, sessionId } = segment;
    if (seq !== index || sessionId !== segments[0]?.sessionId) throw new Error('分段目录不连续');
    const root = ports.adapter(engine).history;
    // 第零段沿用原宿主编号。非原生投影按宿主编号和段号命名，不信任原生路径。
    const id = native === null ? null : root === 'runtime' ? segmentProjectionFile(sessionId, seq).id : seq === 0 ? sessionId : native;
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
        const owner = owners.get(key);
        if (owner !== undefined && owner !== seq) return absent('duplicate', file, version);
        owners.set(key, seq);
        if (!size) return absent('empty', file, version);
        return { status: 'located', file, key, version };
      } catch (error) {
        return absent(failure(error), file);
      }
    }
    let pending: ReturnType<typeof inspect> | undefined;
    const locate = () => pending ??= inspect();
    async function read(): Promise<Source> {
      const location = await locate();
      if (location.status !== 'located') return location;
      const { file, version } = location;
      try {
        const { parsed, badLines, identityMatches } = await ports.parsedHistory(file, segment);
        if (!identityMatches) return absent('mismatch', file, version);
        if (badLines) return absent('corrupt', file, version);
        const { active } = parsed;
        if (!active.length) return absent('empty', file, version);
        return { file, status: 'ready', parsed, version,
          range: { startLine: active[0]!.line, endLine: active[active.length - 1]!.line } };
      } catch (error) {
        return absent(failure(error), file, version);
      }
    }
    return { segment, root, id, identity, locate, read };
  });
}

// 只交付文件身份；回收站仍须在删除前核对根、文件及附属目录，不能用原生引用拼路径。
export function segmentPurgeTargets(sources: ReturnType<typeof segmentSources>) {
  return sources.flatMap(({ root, id }) => {
    if (id === null) return [];
    if (!isSafeId(id)) throw new Error('转录文件编号不合法');
    return [{ root, id }];
  });
}
