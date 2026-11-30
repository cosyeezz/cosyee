// Token 用量纯函数汇总：
// 1. 优先以服务端完整快照（SessionUsage）为基线，叠加主会话 meta.cache 与子代理 run.cache 中 at > snapshot.at 的实时增量点；
// 2. 快照未到达或接口 404 / 失败（旧服务端）时，整体退回到前端点（meta.cache + SubagentCost.points + run.cache）求和；
// 3. 按子代理分组参考 cost.ts 的按 toolUseId / taskId 去重逻辑。
import type {
  CachePoint,
  ModelTokenTotals,
  SessionUsage,
  SubagentConfig,
  SubagentCost,
  SubagentRun,
  TokenTotals,
  Turn,
} from '@cosyee/shared';
import { COST_SOURCES, type SubagentCostSource } from './cost';

export interface TokenUsageInput {
  /** 服务端快照（GET /api/sessions/:id/usage）；未取到或失败时为 null/undefined */
  snapshot?: SessionUsage | null;
  /** 主会话前端点（SessionMeta.cache） */
  points?: readonly CachePoint[];
  /** 会话流（用于取子代理 run.cache、定位轮次与标题） */
  turns?: readonly Turn[];
  /** 服务端已落盘的子代理花费（含 points） */
  subs?: readonly SubagentCost[] | null;
  /** 子代理配置（推断实时委派子代理的来源） */
  subagents?: SubagentConfig | null;
  /** 点里没带模型时的兜底模型 */
  fallbackModel?: string;
}

export interface ModelUsageRow {
  side: 'main' | 'sub';
  model: string;
  totals: TokenTotals;
  /** 处理量 = input + create + read + output */
  processed: number;
  /** 新增量 = input + create + output */
  added: number;
  /** 命中率 0–100 = read / (input + create + read)；分母为 0 时为 null */
  hitRate: number | null;
}

export interface SubagentUsageRun {
  toolUseId: string | null;
  turnIdx?: number;
  turnId?: string;
  title: string;
  agentType: string;
  source: SubagentCostSource;
  model?: string;
  totals: TokenTotals;
  processed: number;
  added: number;
  hitRate: number | null;
}

export interface SubagentUsageGroup {
  key: string;
  agentType: string;
  source: SubagentCostSource;
  sourceLabel: string;
  sourceColor: string;
  count: number;
  totals: TokenTotals;
  processed: number;
  added: number;
  hitRate: number | null;
  runs: SubagentUsageRun[];
}

export interface SessionTokenUsage {
  /** 是否基于服务端快照（true = 快照 + 增量；false = 前端点求和） */
  fromSnapshot: boolean;
  main: TokenTotals;
  subs: TokenTotals;
  total: TokenTotals;
  /** 按模型拆分（主会话与子代理分开行），按处理量降序 */
  models: ModelUsageRow[];
  /** 按子代理（source + agentType）分组，按处理量降序 */
  bySubagent: SubagentUsageGroup[];
  /** 整张表是否为空（既无 token 请求也无 credits） */
  empty: boolean;
}

const SOURCE_META = Object.fromEntries(
  COST_SOURCES.filter((s) => s.key !== 'main').map((s) => [s.key, { label: s.label, color: s.color }]),
) as Record<SubagentCostSource, { label: string; color: string }>;

/** 空 TokenTotals */
export function emptyTotals(): TokenTotals {
  return { requests: 0, input: 0, create: 0, read: 0, output: 0 };
}

/** 处理量 = 未命中 + 写缓存 + 读缓存 + 输出 */
export function processedTokens(t: TokenTotals): number {
  return t.input + t.create + t.read + t.output;
}

/** 新增量 = 未命中 + 写缓存 + 输出 */
export function addedTokens(t: TokenTotals): number {
  return t.input + t.create + t.output;
}

/** 命中率 0–100 = 读缓存 / (未命中 + 写缓存 + 读缓存)；分母为 0 时返回 null */
export function hitRateOf(t: TokenTotals): number | null {
  const denom = t.input + t.create + t.read;
  return denom > 0 ? (t.read / denom) * 100 : null;
}

/** 两个 TokenTotals 相加，返回新对象 */
export function addTotals(a: TokenTotals, b: TokenTotals): TokenTotals {
  const out: TokenTotals = {
    requests: a.requests + b.requests,
    input: a.input + b.input,
    create: a.create + b.create,
    read: a.read + b.read,
    output: a.output + b.output,
  };
  const est = (a.estimated ?? 0) + (b.estimated ?? 0);
  if (est > 0) out.estimated = est;
  const cr = (a.credits ?? 0) + (b.credits ?? 0);
  if (cr > 0) out.credits = cr;
  return out;
}

function cloneTotals(t: TokenTotals): TokenTotals {
  const out: TokenTotals = {
    requests: t.requests,
    input: t.input,
    create: t.create,
    read: t.read,
    output: t.output,
  };
  if (t.estimated && t.estimated > 0) out.estimated = t.estimated;
  if (t.credits && t.credits > 0) out.credits = t.credits;
  return out;
}

function isCreditsOnlyPoint(p: CachePoint): boolean {
  return (
    typeof p.credits === 'number' &&
    Number.isFinite(p.credits) &&
    p.credits > 0 &&
    p.input + p.create + p.read + (p.output ?? 0) === 0
  );
}

/** 把单个 CachePoint 就地累加到 TokenTotals */
function accumulatePoint(acc: TokenTotals, p: CachePoint): void {
  if (isCreditsOnlyPoint(p)) {
    acc.credits = (acc.credits ?? 0) + p.credits!;
    return;
  }
  const output = typeof p.output === 'number' && Number.isFinite(p.output) && p.output > 0 ? p.output : 0;
  const sum = p.input + p.create + p.read + output;
  if (sum <= 0) {
    if (typeof p.credits === 'number' && Number.isFinite(p.credits) && p.credits > 0) {
      acc.credits = (acc.credits ?? 0) + p.credits;
    }
    return;
  }
  acc.requests += 1;
  acc.input += p.input;
  acc.create += p.create;
  acc.read += p.read;
  acc.output += output;
  if (p.estimated) acc.estimated = (acc.estimated ?? 0) + 1;
  if (typeof p.credits === 'number' && Number.isFinite(p.credits) && p.credits > 0) {
    acc.credits = (acc.credits ?? 0) + p.credits;
  }
}

/** 推算实时 SubagentRun 的来源（与 cost.ts 一致） */
function inferRunSource(run: SubagentRun, subagents?: SubagentConfig | null): SubagentCostSource {
  if (run.delegate !== true) return 'native';
  if (run.route?.backend) return run.route.backend;
  const route = (run.subagentType ? subagents?.delegate.agents?.[run.subagentType] : undefined) ?? subagents?.delegate.default;
  return route?.backend ?? 'claude';
}

function addModelPoint(map: Map<string, TokenTotals>, p: CachePoint, fallbackModel?: string): void {
  const model = p.model || fallbackModel || 'unknown';
  let cur = map.get(model);
  if (!cur) {
    cur = emptyTotals();
    map.set(model, cur);
  }
  accumulatePoint(cur, p);
}

function seedModels(list: readonly ModelTokenTotals[]): Map<string, TokenTotals> {
  const map = new Map<string, TokenTotals>();
  for (const m of list) {
    const prev = map.get(m.model);
    map.set(m.model, prev ? addTotals(prev, m) : cloneTotals(m));
  }
  return map;
}

function hasAnyUsage(t: TokenTotals): boolean {
  return t.requests > 0 || processedTokens(t) > 0 || (t.credits ?? 0) > 0;
}

/** 计算整个会话的 Token 用量（总览 + 按模型 + 按子代理） */
export function computeTokenUsage(inp: TokenUsageInput): SessionTokenUsage {
  const turnList = inp.turns ?? [];

  // 1) 建立子代理定位索引（同一 toolUseId 跨轮复制时以最新一轮为准）
  interface RunLoc {
    turnIdx: number;
    turnId: string;
    run: SubagentRun;
  }
  const byTool = new Map<string, RunLoc>();
  const byTask = new Map<string, RunLoc>();
  turnList.forEach((t, i) => {
    for (const r of t.subagents) {
      const loc: RunLoc = { turnIdx: i, turnId: t.id, run: r };
      byTool.set(r.toolUseId, loc);
      if (r.taskId) byTask.set(r.taskId, loc);
    }
  });

  // 2) 按子代理汇总（参考 cost.ts：先服务端 SubagentCost.points，再用 run.cache 补齐未覆盖项）
  const groupMap = new Map<string, SubagentUsageGroup>();
  const seenToolIds = new Set<string>();
  const seenTaskIds = new Set<string>();
  const allSubPoints: { point: CachePoint; fallbackModel?: string }[] = [];

  const recordRun = (runItem: SubagentUsageRun) => {
    const key = `${runItem.source}:${runItem.agentType}`;
    let g = groupMap.get(key);
    if (!g) {
      const meta = SOURCE_META[runItem.source] ?? { label: runItem.source, color: 'var(--cz-ctx-agents)' };
      g = {
        key,
        agentType: runItem.agentType,
        source: runItem.source,
        sourceLabel: meta.label,
        sourceColor: meta.color,
        count: 0,
        totals: emptyTotals(),
        processed: 0,
        added: 0,
        hitRate: null,
        runs: [],
      };
      groupMap.set(key, g);
    }
    g.count += 1;
    g.totals = addTotals(g.totals, runItem.totals);
    g.processed = processedTokens(g.totals);
    g.added = addedTokens(g.totals);
    g.hitRate = hitRateOf(g.totals);
    g.runs.push(runItem);
  };

  // 2a) 服务端 SubagentCost
  for (const s of inp.subs ?? []) {
    if (s.toolUseId) seenToolIds.add(s.toolUseId);
    if (s.agentId) seenTaskIds.add(s.agentId);
    const hit = (s.toolUseId !== null ? byTool.get(s.toolUseId) : undefined) ?? byTask.get(s.agentId);
    const src: SubagentCostSource = s.source ?? (hit ? inferRunSource(hit.run, inp.subagents) : 'native');
    const agentType = s.agentType || hit?.run.subagentType || '其它';
    const pts = s.points?.length ? s.points : hit?.run.cache ?? [];
    const fallback = hit?.run.model ?? s.models[0] ?? inp.fallbackModel;
    const totals = emptyTotals();
    if (pts.length > 0) {
      for (const p of pts) {
        accumulatePoint(totals, p);
        allSubPoints.push({ point: p, fallbackModel: fallback });
      }
    } else if (typeof s.credits === 'number' && s.credits > 0) {
      totals.credits = s.credits;
    }
    if (!hasAnyUsage(totals)) continue;
    recordRun({
      toolUseId: s.toolUseId ?? hit?.run.toolUseId ?? null,
      turnIdx: hit?.turnIdx,
      turnId: hit?.turnId,
      title: hit?.run.title || agentType,
      agentType,
      source: src,
      model: pts[pts.length - 1]?.model ?? fallback,
      totals,
      processed: processedTokens(totals),
      added: addedTokens(totals),
      hitRate: hitRateOf(totals),
    });
  }

  // 2b) 实时 run.cache 补齐未覆盖的子代理
  for (const [toolUseId, loc] of byTool) {
    if (seenToolIds.has(toolUseId)) continue;
    if (loc.run.taskId && seenTaskIds.has(loc.run.taskId)) continue;
    const pts = loc.run.cache;
    if (!pts?.length) continue;
    seenToolIds.add(toolUseId);
    if (loc.run.taskId) seenTaskIds.add(loc.run.taskId);
    const fallback = loc.run.model ?? inp.fallbackModel;
    const totals = emptyTotals();
    for (const p of pts) {
      accumulatePoint(totals, p);
      allSubPoints.push({ point: p, fallbackModel: fallback });
    }
    if (!hasAnyUsage(totals)) continue;
    const src = inferRunSource(loc.run, inp.subagents);
    const agentType = loc.run.subagentType || '其它';
    recordRun({
      toolUseId,
      turnIdx: loc.turnIdx,
      turnId: loc.turnId,
      title: loc.run.title || agentType,
      agentType,
      source: src,
      model: pts[pts.length - 1]?.model ?? fallback,
      totals,
      processed: processedTokens(totals),
      added: addedTokens(totals),
      hitRate: hitRateOf(totals),
    });
  }

  const bySubagent = [...groupMap.values()].sort(
    (a, b) => b.processed - a.processed || (b.totals.credits ?? 0) - (a.totals.credits ?? 0),
  );
  for (const g of bySubagent) {
    g.runs.sort((a, b) => b.processed - a.processed || (b.totals.credits ?? 0) - (a.totals.credits ?? 0));
  }

  // 3) 总览 & 按模型：有服务端快照时 = 快照 + at > snapshot.at 增量；否则退回前端点求和
  let mainTotals: TokenTotals;
  let subTotals: TokenTotals;
  let mainModels: Map<string, TokenTotals>;
  let subModels: Map<string, TokenTotals>;
  const fromSnapshot = !!inp.snapshot;

  if (inp.snapshot) {
    const snap = inp.snapshot;
    mainTotals = cloneTotals(snap.main.total);
    subTotals = cloneTotals(snap.subs.total);
    mainModels = seedModels(snap.main.models);
    subModels = seedModels(snap.subs.models);

    for (const p of inp.points ?? []) {
      if (typeof p.at === 'number' && p.at > snap.at) {
        accumulatePoint(mainTotals, p);
        addModelPoint(mainModels, p, inp.fallbackModel);
      }
    }

    // 子代理增量：遍历所有 live run.cache，按点 id 去重且仅取 at > snap.at
    const seenDeltaSubPts = new Set<string>();
    for (const loc of byTool.values()) {
      const fallback = loc.run.model ?? inp.fallbackModel;
      for (const p of loc.run.cache ?? []) {
        if (typeof p.at !== 'number' || p.at <= snap.at) continue;
        const k = `${loc.run.toolUseId}:${p.id}`;
        if (seenDeltaSubPts.has(k)) continue;
        seenDeltaSubPts.add(k);
        accumulatePoint(subTotals, p);
        addModelPoint(subModels, p, fallback);
      }
    }
  } else {
    mainTotals = emptyTotals();
    subTotals = emptyTotals();
    mainModels = new Map();
    subModels = new Map();

    for (const p of inp.points ?? []) {
      accumulatePoint(mainTotals, p);
      addModelPoint(mainModels, p, inp.fallbackModel);
    }
    for (const { point, fallbackModel } of allSubPoints) {
      accumulatePoint(subTotals, point);
      addModelPoint(subModels, point, fallbackModel);
    }
    // 无 points 但有 credits 的旧 SubagentCost 补进 subTotals
    for (const s of inp.subs ?? []) {
      if (!s.points?.length && typeof s.credits === 'number' && s.credits > 0) {
        const hit = (s.toolUseId !== null ? byTool.get(s.toolUseId) : undefined) ?? byTask.get(s.agentId);
        if (!hit?.run.cache?.length) {
          subTotals.credits = (subTotals.credits ?? 0) + s.credits;
          const m = s.models[0] ?? 'unknown';
          const cur = subModels.get(m) ?? emptyTotals();
          cur.credits = (cur.credits ?? 0) + s.credits;
          subModels.set(m, cur);
        }
      }
    }
  }

  const total = addTotals(mainTotals, subTotals);
  const models: ModelUsageRow[] = [];
  for (const [model, totals] of mainModels) {
    if (!hasAnyUsage(totals)) continue;
    models.push({
      side: 'main',
      model,
      totals,
      processed: processedTokens(totals),
      added: addedTokens(totals),
      hitRate: hitRateOf(totals),
    });
  }
  for (const [model, totals] of subModels) {
    if (!hasAnyUsage(totals)) continue;
    models.push({
      side: 'sub',
      model,
      totals,
      processed: processedTokens(totals),
      added: addedTokens(totals),
      hitRate: hitRateOf(totals),
    });
  }
  models.sort(
    (a, b) =>
      b.processed - a.processed ||
      (b.totals.credits ?? 0) - (a.totals.credits ?? 0) ||
      (a.side === b.side ? a.model.localeCompare(b.model) : a.side === 'main' ? -1 : 1),
  );

  return {
    fromSnapshot,
    main: mainTotals,
    subs: subTotals,
    total,
    models,
    bySubagent,
    empty: !hasAnyUsage(total),
  };
}
