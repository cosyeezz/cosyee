import type { CachePoint, EngineUsage, PriceTable } from '@cosyee/shared';
import type { DelegateUsageRecord } from '../delegate/record.js';
import type { DualApplication } from '../engine/host/application.js';
import type { aggregatePoints, readJsonlPoints, Transcripts } from './transcripts.js';
import type { ReadDiagnostics, Segment, segmentSources } from './segmentSources.js';

type TurnId = NonNullable<EngineUsage['turnId']>;
interface UsageData {
  // 使用引擎库的回合顺序和 usages.t，不能按请求上报时间或可缺省的 data.turnId 推断。
  turns: Iterable<TurnId>;
  // 只传主用量（scope=main），排除整理、委派等非主请求；保留回退后迟到的点。
  runtime: Iterable<{ turnId: TurnId; point: CachePoint }>;
  delegates: Iterable<Pick<DelegateUsageRecord, 'points'>>;
  translations: Iterable<CachePoint>;
  nativeSubs: Iterable<CachePoint>;
  context?: NonNullable<ReturnType<DualApplication['savedContext']>> & { seq: number };
}
interface Ports {
  readJsonlPoints(file: string, opts: Parameters<typeof readJsonlPoints>[1], segment: Segment):
    Promise<ReadDiagnostics & {
      points: CachePoint[];
      // 投影写入方保留的 message.id → requestId；未映射的点须已用请求编号或确认为独立历史。
      projectionRequests?: ReadonlyMap<string, string>;
    }>;
  aggregatePoints: typeof aggregatePoints;
  prices(engine: Segment['engine']): PriceTable;
  pricePoints: Transcripts['pricePoints'];
}

function bySegment(segments: readonly Segment[], data: UsageData) {
  const starts = new Map(segments.flatMap(s => s.firstTurn ? [[s.firstTurn, s.seq] as const] : []));
  const owners = new Map<TurnId, number>();
  let seq = 0;
  for (const turn of data.turns) {
    seq = starts.get(turn) ?? seq;
    owners.set(turn, seq);
  }
  const result = new Map<number, Map<string, CachePoint>>();
  const unassigned: CachePoint[] = [];
  const lateIds = new Set<string>();
  for (const { turnId, point } of data.runtime) {
    const owner = owners.get(turnId);
    if (owner === undefined) {
      unassigned.push(point);
      lateIds.add(point.id);
      continue;
    }
    let points = result.get(owner);
    if (!points) result.set(owner, points = new Map());
    points.set(point.id, point);
  }
  return { runtime: result, unassigned, lateIds };
}

export type UsageStatus = 'complete' | 'partial' | 'missing';

export async function segmentUsage<T>(sources: ReturnType<typeof segmentSources>, load: () => UsageData | Promise<UsageData>,
    ports: Ports, legacy: () => Promise<T>) {
  if (!sources.length) return legacy();
  const data = await load();
  const { aggregatePoints } = ports;
  const { runtime, unassigned, lateIds } = bySegment(sources.map(s => s.segment), data);
  const main: CachePoint[][] = [];
  const rows = [];
  for (let i = sources.length - 1; i >= 0; i--) {
    const { segment, root, locate, duplicate, claim } = sources[i]!;
    const uncertain = root === 'runtime' && unassigned.length > 0;
    const { seq, engine } = segment;
    const db = root === 'runtime' && segment.native != null ? runtime.get(seq) : undefined;
    const source = await locate();
    let jsonl: CachePoint[] = [];
    let complete = source.status === 'unopened' || source.status === 'empty';
    if (source.status === 'located' && !duplicate(source.key)) {
      try {
        const read = await ports.readJsonlPoints(source.file, { skipSidechain: true, skipProjection: !!db }, segment);
        if (read.identityMatches === true && claim(source.key)) {
          // 投影消息号可能是随机值。同轮、同 token 数都不证明是同一次请求。
          jsonl = root === 'runtime' && (db || uncertain) ? read.points.filter(p => {
            const request = read.projectionRequests?.get(p.id) ?? p.id;
            return !lateIds.has(request) && !db?.has(request);
          }) : read.points;
          complete = !read.badLines;
        }
      } catch { /* 定位后消失或损坏，仍保留运行库记录。 */ }
    }
    const points = db ? [...jsonl, ...db.values()] : jsonl;
    main[i] = points;
    const status: UsageStatus = complete && !uncertain ? 'complete' : points.length ? 'partial' : 'missing';
    rows[i] = { seq, engine, status, usage: aggregatePoints(points), ...ports.pricePoints(points, ports.prices(engine)) };
  }
  function* subs() {
    yield* data.nativeSubs;
    for (const record of data.delegates) yield* record.points;
    yield* data.translations;
  }
  const current = sources.at(-1)?.segment;
  const context = current?.native && data.context?.seq === current.seq ? data.context : undefined;
  function* allMain() {
    for (const points of main) yield* points;
    yield* unassigned;
  }
  return { segments: rows, main: aggregatePoints(allMain()), unassigned: aggregatePoints(unassigned), subs: aggregatePoints(subs()), context };
}
