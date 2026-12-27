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

function bySegment(sources: ReturnType<typeof segmentSources>, data: UsageData) {
  const starts = new Map(sources.flatMap(({ segment: s }) => s.firstTurn ? [[s.firstTurn, s.seq] as const] : []));
  const owners = new Map<TurnId, number>();
  let seq = 0;
  for (const turn of data.turns) {
    seq = starts.get(turn) ?? seq;
    owners.set(turn, seq);
  }
  const result = new Map<number, Map<string, CachePoint>>();
  const unassigned = new Map<string, CachePoint>();
  const assigned = new Set<string>();
  const started = new Set<number>(starts.values());
  for (const { turnId, point } of data.runtime) {
    const owner = owners.get(turnId);
    if (owner === undefined) {
      if (!assigned.has(point.id)) unassigned.set(point.id, point);
      continue;
    }
    // 回合归属不依赖补号；原生段的库点只能证明已开始，不能替代正文计费。
    started.add(owner);
    if (sources[owner]!.root !== 'runtime' || assigned.has(point.id)) continue;
    assigned.add(point.id);
    unassigned.delete(point.id);
    let points = result.get(owner);
    if (!points) result.set(owner, points = new Map());
    points.set(point.id, point);
  }
  return { runtime: result, unassigned, seen: assigned, started };
}

export type UsageStatus = 'complete' | 'partial' | 'missing';

export async function segmentUsage<T>(sources: ReturnType<typeof segmentSources>, load: () => UsageData | Promise<UsageData>,
    ports: Ports, legacy: () => Promise<T>) {
  if (!sources.length) return legacy();
  const data = await load();
  const { aggregatePoints } = ports;
  // 先保留可计入的运行库请求，再按物理文件认领顺序去重。
  const { runtime, unassigned, seen, started } = bySegment(sources, data);
  const main: CachePoint[][] = [];
  const readable: boolean[] = [];
  for (let i = sources.length - 1; i >= 0; i--) {
    const { segment, root, locate, duplicate, claim } = sources[i]!;
    const { seq } = segment;
    const db = runtime.get(seq);
    const source = await locate();
    let jsonl: CachePoint[] = [];
    let complete = source.status === 'empty' || (source.status === 'unopened' && (!started.has(seq) || !!db));
    if (source.status === 'located' && !duplicate(source.key)) {
      try {
        const read = await ports.readJsonlPoints(source.file, { skipSidechain: true, skipProjection: !!db }, segment);
        if (read.identityMatches === true && claim(source.key)) {
          // 投影消息号可能是随机值。同轮、同 token 数都不证明是同一次请求。
          jsonl = read.points.filter(p => {
            const mapped = root === 'runtime' ? read.projectionRequests?.get(p.id) : undefined;
            // readJsonlPoints 为无编号消息生成文件内序号，不能跨文件比较。
            if (!mapped && /^#\d+$/.test(p.id)) return true;
            const request = mapped ?? p.id;
            if (seen.has(request)) return false;
            // 运行投影只是库记录的副本；原生正文则可以证明迟到点的归属。
            if (root === 'runtime' && unassigned.has(request)) return false;
            unassigned.delete(request);
            seen.add(request);
            return true;
          });
          complete = !read.badLines;
        }
      } catch { /* 定位后消失或损坏，仍保留运行库记录。 */ }
    }
    main[i] = db ? [...jsonl, ...db.values()] : jsonl;
    readable[i] = complete;
  }
  // 旧段原生文件也可能认领迟到点，全部核对后再判断运行段是否降级。
  const rows = sources.map(({ segment: { seq, engine, native }, root }, i) => {
    const points = main[i]!;
    const uncertain = root === 'runtime' && unassigned.size > 0 && (native !== null || started.has(seq));
    const status: UsageStatus = readable[i] && !uncertain ? 'complete' : points.length ? 'partial' : 'missing';
    return { seq, engine, status, usage: aggregatePoints(points), ...ports.pricePoints(points, ports.prices(engine)) };
  });
  function* subs() {
    yield* data.nativeSubs;
    for (const record of data.delegates) yield* record.points;
    yield* data.translations;
  }
  const current = sources.at(-1)?.segment;
  const context = current?.native && data.context?.seq === current.seq ? data.context : undefined;
  function* allMain() {
    for (const points of main) yield* points;
    yield* unassigned.values();
  }
  return { segments: rows, main: aggregatePoints(allMain()), unassigned: aggregatePoints(unassigned.values()), subs: aggregatePoints(subs()), context };
}
