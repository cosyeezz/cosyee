// 「用量与花费」合并的数据层：把 computeTokenUsage（token）与 sessionCost（金额）按 key 合成一棵树
// 合计 → 主线程 / 子代理 → 来源 → 子代理类型 → 单次调用（来源下只有一个类型时省掉类型层）。纯函数。
import { canOpenSubagent } from '../../core/delegateState';
import { ZERO_COST, addCost, type CostParts, type SubagentCost, type SubagentRun, type TokenTotals } from '@cosyee/shared';
import {
  COST_SOURCES, inferRunSource, sessionCost,
  type CostInput, type CostSource, type SessionCost, type SubagentCostSource, type SubagentRunCostItem,
} from './cost';
import {
  addTotals, computeTokenUsage, emptyTotals, processedTokens,
  type ModelUsageRow, type SubagentUsageRun, type TokenUsageInput,
} from './tokenUsage';

export interface UsageNode {
  /** 'total' | 'main' | 'subs' | `src:${source}` | `type:${source}:${agentType}` | `run:${toolUseId}` | `run:#${subs 下标}` | 'subs:other' */
  key: string;
  label: string;
  /** 来源色（COST_SOURCES） */
  color?: string;
  /** 子代理来源：来源 / 类型 / 调用节点有 */
  source?: SubagentCostSource;
  tokens: TokenTotals;
  /** 美元 */
  cost: number;
  parts: CostParts;
  credits: number;
  /** 子代理 / 来源 / 类型节点：调用次数 */
  count?: number;
  /** 混合计费下的订阅来源 → UI 显示「等价」 */
  equivalent?: boolean;
  /** 还没有任何用量的子代理（执行中刚派发、或没有落盘记录）：照样列出，金额 / 占比显示「—」 */
  noUsage?: boolean;
  /** 只有调用节点有 */
  run?: {
    toolUseId: string | null;
    turnId?: string;
    turnIdx?: number;
    title: string;
    model?: string;
    agentType: string;
  };
  children: UsageNode[];
}

export interface UsageModelRow extends ModelUsageRow {
  /** 美元；没有能定价的请求（价格表里没有、只报 credits、或对不上花费记录）时为 null */
  cost: number | null;
  credits: number;
}

export interface UsageTree {
  empty: boolean;
  fromSnapshot: boolean;
  total: UsageNode;
  main: UsageNode;
  subs: UsageNode;
  /** 顺序同 computeTokenUsage().models */
  models: UsageModelRow[];
  cost: SessionCost;
}

export const OTHER_HINT = '服务端统计到、但没有逐个子代理明细的用量（如压缩摘要）';

/** 金额差额超过它才单独列「其它」 */
const OTHER_MIN_USD = 0.0005;
/** 没有 toolUseId 的服务端记录临时用的 id 前缀（只在本文件内部出现） */
const ANON = '\u0000anon:';

const SOURCE_META = new Map(COST_SOURCES.map((s) => [s.key, s]));

const round4 = (n: number) => Math.round(n * 1e4) / 1e4;

interface RunLoc {
  turnIdx: number;
  turnId: string;
  run: SubagentRun;
}

/** 一次调用在两边的记录合并后的结果 */
interface MergedRun {
  tokenRun?: SubagentUsageRun;
  costRun?: SubagentRunCostItem;
  tokens: TokenTotals;
  cost: number;
  parts: CostParts;
  credits: number;
}

const byAmount = (a: UsageNode, b: UsageNode) =>
  b.cost - a.cost || processedTokens(b.tokens) - processedTokens(a.tokens) || b.credits - a.credits;

function sumNodes(nodes: readonly UsageNode[]): Pick<UsageNode, 'tokens' | 'cost' | 'parts' | 'credits'> {
  let tokens = emptyTotals();
  let cost = 0;
  let parts: CostParts = ZERO_COST;
  let credits = 0;
  for (const n of nodes) {
    tokens = addTotals(tokens, n.tokens);
    cost += n.cost;
    parts = addCost(parts, n.parts);
    credits += n.credits;
  }
  return { tokens, cost, parts, credits: round4(credits) };
}

/** 子代理合计里没有落到任何来源上的部分；没有可列的返回 null */
function otherNode(subs: UsageNode, sources: readonly UsageNode[]): UsageNode | null {
  const known = sumNodes(sources);
  const left = (a: number | undefined, b: number | undefined) => Math.max(0, (a ?? 0) - (b ?? 0));
  const tokens: TokenTotals = {
    requests: left(subs.tokens.requests, known.tokens.requests),
    input: left(subs.tokens.input, known.tokens.input),
    create: left(subs.tokens.create, known.tokens.create),
    read: left(subs.tokens.read, known.tokens.read),
    output: left(subs.tokens.output, known.tokens.output),
  };
  const estimated = left(subs.tokens.estimated, known.tokens.estimated);
  if (estimated > 0) tokens.estimated = estimated;
  const tokenCredits = round4(left(subs.tokens.credits, known.tokens.credits));
  if (tokenCredits > 0) tokens.credits = tokenCredits;

  const cost = subs.cost - known.cost;
  const hasTokens = tokens.requests > 0 || processedTokens(tokens) > 0 || tokenCredits > 0;
  if (!hasTokens && cost <= OTHER_MIN_USD) return null;
  return {
    key: 'subs:other',
    label: '其它',
    tokens,
    // 浮点误差不当成金额
    cost: cost > 1e-9 ? cost : 0,
    parts: cost > 1e-9
      ? {
          input: left(subs.parts.input, known.parts.input),
          write: left(subs.parts.write, known.parts.write),
          read: left(subs.parts.read, known.parts.read),
          output: left(subs.parts.output, known.parts.output),
        }
      : ZERO_COST,
    credits: round4(left(subs.credits, known.credits)),
    children: [],
  };
}

/** 轮 id 是 `t<全量序号>`（历史懒加载下本地下标不是全量序号）；解析不了时退回本地下标 */
function absTurnIdx(turnId: string | undefined, localIdx: number | undefined): number | undefined {
  if (turnId && /^t[0-9]+$/.test(turnId)) return Number(turnId.slice(1));
  return localIdx;
}

export function computeUsageTree(
  inp: TokenUsageInput & CostInput & { delegates?: readonly import('@cosyee/shared').DelegateJobInfo[] },
): UsageTree {
  const turnList = inp.turns ?? [];
  const summary = new Map(inp.activity?.subagents.map(s => [s.toolUseId, s]));
  const jobs = new Map(inp.delegates?.map(j => [j.toolUseId, j]));
  // 同一 toolUseId 跨轮复制时以最新一轮为准（同 cost.ts / tokenUsage.ts）
  const byTool = new Map<string, RunLoc>();
  const taskIds = new Set<string>();
  turnList.forEach((t, i) => {
    for (const r of t.subagents) {
      byTool.set(r.toolUseId, { turnIdx: i, turnId: t.id, run: r });
      if (r.taskId) taskIds.add(r.taskId);
    }
  });

  // 两边各自的调用列表顺序不同（token 侧按处理量重排、过滤条件也不一样），没法按下标对齐：
  // 给找不到 toolUseId 的服务端记录先编一个临时 id，两边就能按 id 精确合并
  const subsIn: SubagentCost[] | null | undefined = inp.subs?.map((s, i) =>
    s.toolUseId === null && !taskIds.has(s.agentId) ? { ...s, toolUseId: `${ANON}${i}` } : s,
  );
  const input = { ...inp, subs: subsIn };
  const u = computeTokenUsage(input);
  const rawCost = sessionCost(input);

  const isAnon = (id: string | null) => id !== null && id.startsWith(ANON);
  const realId = (id: string | null) => (isAnon(id) ? null : id);
  const c: SessionCost = {
    ...rawCost,
    byType: rawCost.byType.map((g) => ({
      ...g,
      toolUseIds: g.toolUseIds.filter((id) => !isAnon(id)),
      runs: g.runs.map((r) => ({ ...r, toolUseId: realId(r.toolUseId) })),
    })),
  };

  // 1) 按 id 合并两边的调用
  const merged = new Map<string, MergedRun>();
  const mergedRun = (id: string): MergedRun => {
    let m = merged.get(id);
    if (!m) {
      m = { tokens: emptyTotals(), cost: 0, parts: ZERO_COST, credits: 0 };
      merged.set(id, m);
    }
    return m;
  };
  for (const g of u.bySubagent) {
    for (const r of g.runs) {
      const m = mergedRun(r.toolUseId!);
      m.tokenRun ??= r;
      m.tokens = addTotals(m.tokens, r.totals);
    }
  }
  for (const g of rawCost.byType) {
    for (const r of g.runs) {
      const m = mergedRun(r.toolUseId!);
      m.costRun ??= r;
      m.cost += r.cost;
      m.parts = addCost(m.parts, r.parts);
      m.credits += r.credits;
    }
  }

  // 2) 按（来源, 类型）分组生成调用节点
  const tree = new Map<SubagentCostSource, Map<string, UsageNode[]>>();
  for (const [id, m] of merged) {
    const loc = byTool.get(id);
    const { tokenRun, costRun } = m;
    const agentType = (costRun ?? tokenRun)!.agentType;
    // 两边共用 cost.ts 的 inferRunSource，来源一致
    const source: SubagentCostSource = (costRun ?? tokenRun)!.source;
    const title = (tokenRun ?? costRun)!.title;
    const sub = summary.get(id);
    const turnId = tokenRun?.turnId ?? costRun?.turnId ?? (sub ? `t${sub.turn}` : undefined);
    const canOpen = canOpenSubagent(sub?.delegate || loc?.run.delegate, sub?.owned, jobs.get(id));
    let turnIdx = tokenRun?.turnIdx;
    if (turnIdx === undefined && turnId !== undefined) {
      const i = turnList.findIndex((t) => t.id === turnId);
      if (i >= 0) turnIdx = i;
    }
    const node: UsageNode = {
      key: isAnon(id) ? `run:#${id.slice(ANON.length)}` : `run:${id}`,
      label: title,
      color: SOURCE_META.get(source)?.color,
      source,
      tokens: m.tokens,
      cost: m.cost,
      parts: m.parts,
      credits: round4(m.credits),
      run: { toolUseId: realId(id), turnId: canOpen ? turnId : undefined, turnIdx: absTurnIdx(turnId, turnIdx), title, model: tokenRun?.model ?? loc?.run.model, agentType },
      children: [],
    };
    let types = tree.get(source);
    if (!types) tree.set(source, (types = new Map()));
    const runs = types.get(agentType);
    if (runs) runs.push(node);
    else types.set(agentType, [node]);
  }

  // 2b) 还没有用量的子代理（执行中刚派发、没有落盘记录，或在没加载的轮里）：也列出来，金额 / 占比显示「—」，不计入合计
  let noUsageCount = 0;
  const addNoUsage = (run: SubagentRun, turnId: string | undefined, turnIdx: number | undefined) => {
    if (merged.has(run.toolUseId) || (run.taskId && taskIdsWithUsage.has(run.taskId))) return;
    merged.set(run.toolUseId, { tokens: emptyTotals(), cost: 0, parts: ZERO_COST, credits: 0 });
    noUsageCount++;
    const source = inferRunSource(run, inp.subagents);
    const agentType = run.subagentType || '其它';
    const title = run.title || agentType;
    const node: UsageNode = {
      key: `run:${run.toolUseId}`,
      label: title,
      color: SOURCE_META.get(source)?.color,
      source,
      tokens: emptyTotals(),
      cost: 0,
      parts: ZERO_COST,
      credits: 0,
      noUsage: true,
      run: { toolUseId: run.toolUseId, turnId: canOpenSubagent(run.delegate, summary.get(run.toolUseId)?.owned, jobs.get(run.toolUseId)) ? turnId : undefined, turnIdx, title, model: run.model, agentType },
      children: [],
    };
    let types = tree.get(source);
    if (!types) tree.set(source, (types = new Map()));
    const runs = types.get(agentType);
    if (runs) runs.push(node);
    else types.set(agentType, [node]);
  };
  const taskIdsWithUsage = new Set<string>();
  for (const s of subsIn ?? []) if (s.agentId) taskIdsWithUsage.add(s.agentId);
  for (const s of inp.activity?.subagents ?? []) {
    const loc = byTool.get(s.toolUseId);
    const run: SubagentRun = loc?.run ?? ({
      toolUseId: s.toolUseId,
      title: s.title,
      status: s.status,
      ...(s.subagentType ? { subagentType: s.subagentType } : {}),
      ...(s.delegate ? { delegate: true } : {}),
      ...(s.taskId ? { taskId: s.taskId } : {}),
      ...(s.model ? { model: s.model } : {}),
      ...(s.route ? { route: s.route } : {}),
    } as SubagentRun);
    addNoUsage(run, loc?.turnId ?? `t${s.turn}`, s.turn);
  }
  for (const [, loc] of byTool) addNoUsage(loc.run, loc.turnId, absTurnIdx(loc.turnId, loc.turnIdx));

  const equivalent = (src: CostSource) => c.mixedBilling && c.subscriptionSources.includes(src);

  // 3) 类型 → 来源
  const sources: UsageNode[] = [];
  for (const [source, types] of tree) {
    const typeNodes: UsageNode[] = [...types].map(([agentType, runs]) => ({
      key: `type:${source}:${agentType}`,
      label: agentType,
      color: SOURCE_META.get(source)?.color,
      source,
      ...sumNodes(runs),
      count: runs.length,
      children: runs.sort(byAmount),
    }));
    typeNodes.sort(byAmount);
    const only = typeNodes.length === 1 ? typeNodes[0]! : null;
    sources.push({
      key: `src:${source}`,
      label: SOURCE_META.get(source)?.label ?? source,
      color: SOURCE_META.get(source)?.color,
      source,
      ...sumNodes(typeNodes),
      count: typeNodes.reduce((n, t) => n + (t.count ?? 0), 0),
      equivalent: equivalent(source),
      children: only ? only.children : typeNodes,
    });
  }
  sources.sort(byAmount);

  const sideCredits = (side: 'main' | 'sub') => round4(c.byModel.reduce((n, m) => n + (m.side === side ? m.credits : 0), 0));

  const main: UsageNode = {
    key: 'main',
    label: '主会话',
    color: SOURCE_META.get('main')!.color,
    tokens: u.main,
    cost: c.main,
    parts: c.mainParts,
    credits: sideCredits('main'),
    equivalent: equivalent('main'),
    children: [],
  };
  const subs: UsageNode = {
    key: 'subs',
    label: '子代理',
    tokens: u.subs,
    cost: c.sub,
    parts: c.subParts,
    credits: sideCredits('sub'),
    count: merged.size,
    children: sources,
  };
  const other = otherNode(subs, sources);
  if (other) subs.children = [...sources, other];

  const total: UsageNode = {
    key: 'total',
    label: '合计',
    tokens: u.total,
    cost: c.total,
    parts: c.parts,
    credits: c.credits,
    children: [main, subs],
  };

  // 4) 按模型：金额是逐次请求定价后累加的，这里只做合并，不能用合计 token 重新定价
  const modelCosts = new Map(c.byModel.map((m) => [`${m.side}:${m.model}`, m]));
  const models: UsageModelRow[] = u.models.map((row) => {
    const m = modelCosts.get(`${row.side}:${row.model}`);
    return {
      ...row,
      cost: m && !(m.cost === 0 && m.credits > 0) ? m.cost : null,
      credits: m?.credits ?? 0,
    };
  });

  return {
    empty: u.empty && c.requests === 0 && c.unpriced === 0 && c.credits <= 0,
    fromSnapshot: u.fromSnapshot,
    total,
    main,
    subs,
    models,
    cost: c,
  };
}
