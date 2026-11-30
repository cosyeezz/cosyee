// 会话花费：主线程每次请求（SessionMeta.cache 的点）按价格表算，
// 子代理优先取服务端算好的 SubagentCost，运行中或尚未落盘的用 run.cache 实时补齐（按 toolUseId 去重）。
// 纯函数，面板与测试共用。金额单位：美元。
import {
  ZERO_COST, addCost, costTotal, effectivePrices, findPrice, requestCost, uncachedCost,
  type AccountEntry, type CachePoint, type CompactMark, type DelegateRunRoute, type CostParts, type PriceTable,
  type SubagentAccountOption, type SubagentConfig, type SubagentCost, type SubagentRun, type Turn, type UsageBilling,
} from '@cosyee/shared';

export type CostSource = 'main' | 'native' | 'claude' | 'codex' | 'agy' | 'codebuddy' | 'dsh' | 'pi' | 'kirocli';
export type SubagentCostSource = Exclude<CostSource, 'main'>;

/** 单个子代理运行的花费摘要（用于点击打开浮层） */
export interface SubagentRunCostItem {
  toolUseId: string | null;
  turnId?: string;
  title: string;
  agentType: string;
  source: SubagentCostSource;
  cost: number;
  /** 按 credits 计量的消耗（Kiro CLI）；没有为 0 */
  credits: number;
  /** cost 按类别拆分 */
  parts: CostParts;
}

/** 按（来源 + 子代理类型）聚合的花费明细 */
export interface SubagentTypeCost {
  agentType: string;
  source: SubagentCostSource;
  count: number;
  cost: number;
  /** 按 credits 计量的消耗合计（Kiro CLI） */
  credits: number;
  toolUseIds: string[];
  runs: SubagentRunCostItem[];
  /** cost 按类别拆分 */
  parts: CostParts;
}

/** 按（主线程 / 子代理 + 模型）聚合的花费；金额按每次请求单独定价后相加 */
export interface ModelCost {
  side: 'main' | 'sub';
  /** 模型 id（原样）；未知时为 'unknown' */
  model: string;
  cost: number;
  credits: number;
}

export interface TurnCost {
  /** 第几轮（= turns 的下标，同 CachePoint.turn） */
  turn: number;
  /** 主线程的花费 */
  main: CostParts;
  /** 本轮派出的子代理的花费 */
  sub: CostParts;
  /** 主线程请求数（能定价的） */
  requests: number;
  /** 本轮有花费记录的子代理个数 */
  subRuns: number;
}

/** 下一次请求的预估：整段上下文都要再送一遍 */
export interface NextEstimate {
  /** 下一次请求的输入大小（token） */
  prompt: number;
  /** 缓存还热（命中缓存）时约多少钱 */
  warm: number;
  /** 缓存过期（全部重新写入缓存）时约多少钱 */
  cold: number;
  /** 其中消息历史（压缩能省掉的大头）按命中缓存算约多少钱；不知道消息历史有多大时为 null */
  history: number | null;
}

export interface SessionCost {
  /** 合计（主线程 + 子代理） */
  total: number;
  parts: CostParts;
  main: number;
  sub: number;
  /** 按来源拆分的花费合计 */
  bySource: Record<CostSource, number>;
  /** main 按类别拆分 */
  mainParts: CostParts;
  /** sub 按类别拆分 */
  subParts: CostParts;
  /** bySource 按类别拆分 */
  bySourceParts: Record<CostSource, CostParts>;
  /** 按模型拆分（主线程与子代理分开），按金额降序 */
  byModel: ModelCost[];
  /** 按子代理类型（含来源归属）聚合的明细，按金额降序 */
  byType: SubagentTypeCost[];
  /** 有花费且按订阅计费（等价 API 价）的来源列表 */
  subscriptionSources: CostSource[];
  /** 是否同时包含订阅计费与 API/第三方计费的有花费来源 */
  mixedBilling: boolean;
  /** 不用缓存（所有输入按未命中价）要花多少：只算能定价的请求 */
  uncached: number;
  /** 缓存省下的钱 = uncached − total（不会小于 0） */
  saved: number;
  /** 能定价的请求数（主线程 + 子代理） */
  requests: number;
  /** 模型不在价格表里、没算进来的请求数 */
  unpriced: number;
  /** 没算进来的模型（原样 id） */
  unpricedModels: string[];
  /** 按 credits 计量的消耗合计（Kiro CLI，走 Kiro 月额度，不折算美元） */
  credits: number;
  /** 按 credits 计量的请求数（不计入 requests / unpriced） */
  creditRequests: number;
  /** 每轮的花费，下标 = 第几轮；没有请求的轮也占一格 */
  turns: TurnCost[];
  /** 找不到所属轮的子代理（如压缩时的摘要代理）的花费 */
  other: CostParts;
  next: NextEstimate | null;
}

export interface CostInput {
  points: readonly CachePoint[] | undefined;
  /** 服务端算好的子代理花费；还没取到为 null / undefined */
  subs?: readonly SubagentCost[] | null;
  turns?: readonly Turn[];
  compactions?: readonly CompactMark[];
  table: PriceTable;
  /** 点里没有模型时用的模型（会话的模型） */
  fallbackModel?: string;
  /** 当前上下文里消息历史的 token（/context 的 Messages 分类）；不知道为 null */
  historyTokens?: number | null;
  /** 子代理配置：用于推断实时委派 run 的后端来源与计费方式 */
  subagents?: SubagentConfig | null;
  /** 委派可选账号列表（用于判断 Claude 委派账号是否为 API） */
  subagentAccounts?: readonly SubagentAccountOption[];
  /** 主会话账号列表（用于判断 Claude 委派账号的计费方式） */
  accounts?: readonly AccountEntry[];
  /** 主会话计费方式（用于判断是否混合计费以及哪些来源标「等价」） */
  billing?: UsageBilling;
}

const M = 1_000_000;

const usageOf = (p: CachePoint, fallbackModel?: string) => ({
  model: p.model ?? fallbackModel,
  input: p.input,
  create: p.create,
  create1h: p.create1h,
  read: p.read,
  output: p.output ?? 0,
  fast: p.fast,
  usGeo: p.usGeo,
});

const emptyTurn = (turn: number): TurnCost => ({ turn, main: ZERO_COST, sub: ZERO_COST, requests: 0, subRuns: 0 });

const emptyBySource = (): Record<CostSource, number> => ({ main: 0, native: 0, claude: 0, codex: 0, agy: 0, codebuddy: 0, dsh: 0, pi: 0, kirocli: 0 });

const emptyBySourceParts = (): Record<CostSource, CostParts> => ({
  main: ZERO_COST, native: ZERO_COST, claude: ZERO_COST, codex: ZERO_COST, agy: ZERO_COST,
  codebuddy: ZERO_COST, dsh: ZERO_COST, pi: ZERO_COST, kirocli: ZERO_COST,
});

/** 按 credits 计量的点（Kiro CLI）：没有 token，不按价格表定价 */
const creditsOf = (p: CachePoint): number => (typeof p.credits === 'number' && p.credits > 0 ? p.credits : 0);

/**
 * 推断一个 SubagentRun 的来源后端（花费与 token 用量共用）。按离真实数据由近到远：
 * 服务端上报的实际路线 → 带 credits 的点（只有 Kiro CLI 有）→ 当前设置里的路线 → 模型名 → claude。
 * 设置排在 credits 之后：设置可能在运行后改过；排在模型名之前：pi / dsh 等后端也会跑 gemini / gpt 模型。
 */
export function inferRunSource(run: SubagentRun, cfg?: SubagentConfig | null): SubagentCostSource {
  if (run.delegate !== true) return 'native';
  if (run.route?.backend) return run.route.backend;
  if (run.cache?.some((p) => creditsOf(p) > 0)) return 'kirocli';
  const route = (run.subagentType ? cfg?.delegate.agents?.[run.subagentType] : undefined) ?? cfg?.delegate.default;
  if (route) return route.backend;
  const m = (run.cache?.length ? run.cache[run.cache.length - 1]!.model : undefined) ?? run.model ?? '';
  if (/gemini/i.test(m)) return 'agy';
  if (/gpt|codex|^o[34]/i.test(m)) return 'codex';
  return 'claude';
}

function accountBilling(acc: AccountEntry | undefined): UsageBilling {
  if (!acc?.api) return 'subscription';
  const base = acc.api.baseUrl.trim();
  return !base || /^https?:\/\/api\.anthropic\.com(\/|$)/i.test(base) ? 'api' : 'thirdParty';
}

/** 判断某子代理来源是否按订阅计费 */
function isSubSourceSubscription(
  src: SubagentCostSource,
  agentType: string | undefined,
  inp: Pick<CostInput, 'billing' | 'subagents' | 'accounts' | 'subagentAccounts'>,
  /** 服务端上报的实际路线；有它就按它的账号判断，没有才查设置 */
  actual?: DelegateRunRoute,
): boolean {
  const configured = (agentType ? inp.subagents?.delegate.agents?.[agentType] : undefined) ?? inp.subagents?.delegate.default;
  if (src === 'agy' || src === 'codex' || src === 'codebuddy' || src === 'kirocli') return true;
  if (src === 'native') return inp.billing === 'subscription';
  if (src === 'pi') {
    // Pi：订阅登录按订阅计，API Key / 自定义接口按量计
    const opt = actual?.backend === 'pi'
      ? inp.subagentAccounts?.find((a) => a.backend === 'pi' && a.id === actual.accountId)
      : inp.subagentAccounts?.find((a) => a.group === 'pi' && a.delegateDefault)
        ?? inp.subagentAccounts?.find((a) => a.group === 'pi');
    return opt?.subscription === true;
  }
  // claude 委派：有 actual 按 actual.accountId 查；否则按配置的账号类型判断
  if (actual?.backend === 'claude') {
    const acc = inp.accounts?.find((a) => a.id === actual.accountId);
    if (acc) return accountBilling(acc) === 'subscription';
    const opt = inp.subagentAccounts?.find((a) => a.backend === 'claude' && a.id === actual.accountId);
    if (opt) return opt.group !== 'api';
  } else if (configured?.backend === 'claude') {
    return configured.group !== 'api';
  }
  return inp.billing === 'subscription';
}

export function sessionCost(inp: CostInput): SessionCost {
  const points = inp.points ?? [];
  const turnList = inp.turns ?? [];
  let parts: CostParts = ZERO_COST;
  let main = 0;
  let sub = 0;
  let uncached = 0;
  let requests = 0;
  let unpriced = 0;
  let credits = 0;
  let creditRequests = 0;
  const unpricedModels = new Set<string>();
  const bySource = emptyBySource();
  const bySourceParts = emptyBySourceParts();
  let mainParts: CostParts = ZERO_COST;
  let subParts: CostParts = ZERO_COST;
  const modelMap = new Map<string, ModelCost>();
  const addModel = (side: ModelCost['side'], model: string | undefined, cost: number, cr = 0) => {
    const name = model || 'unknown';
    const k = `${side}:${name}`;
    let m = modelMap.get(k);
    if (!m) {
      m = { side, model: name, cost: 0, credits: 0 };
      modelMap.set(k, m);
    }
    m.cost += cost;
    m.credits += cr;
  };
  const maxTurn = Math.max(turnList.length - 1, ...points.map((p) => p.turn));
  const turns: TurnCost[] = Array.from({ length: Math.max(0, maxTurn + 1) }, (_, i) => emptyTurn(i));

  for (const p of points) {
    const cr = creditsOf(p);
    if (cr > 0) {
      credits += cr;
      creditRequests++;
      addModel('main', p.model || inp.fallbackModel, 0, cr);
      continue;
    }
    const u = usageOf(p, inp.fallbackModel);
    const c = requestCost(inp.table, u);
    if (!c) {
      unpriced++;
      unpricedModels.add(u.model ?? '未知模型');
      continue;
    }
    requests++;
    parts = addCost(parts, c);
    const v = costTotal(c);
    main += v;
    mainParts = addCost(mainParts, c);
    addModel('main', u.model, v);
    uncached += uncachedCost(inp.table, u) ?? 0;
    const t = turns[p.turn];
    if (t) {
      t.main = addCost(t.main, c);
      t.requests++;
    }
  }
  bySource.main = main;
  bySourceParts.main = mainParts;

  // 子代理 → 所属轮（同一 toolUseId 跨轮复制时以最新一轮为准，其 cache 最全）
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

  const typeMap = new Map<string, SubagentTypeCost>();
  const subBillBySource: Partial<Record<SubagentCostSource, { sub: boolean; nonSub: boolean }>> = {};

  const recordType = (item: SubagentRunCostItem, actual?: DelegateRunRoute) => {
    const k = `${item.source}:${item.agentType}`;
    let g = typeMap.get(k);
    if (!g) {
      g = { agentType: item.agentType, source: item.source, count: 0, cost: 0, credits: 0, toolUseIds: [], runs: [], parts: ZERO_COST };
      typeMap.set(k, g);
    }
    g.count++;
    g.cost += item.cost;
    g.credits += item.credits;
    g.parts = addCost(g.parts, item.parts);
    if (item.toolUseId && !g.toolUseIds.includes(item.toolUseId)) g.toolUseIds.push(item.toolUseId);
    g.runs.push(item);

    const isSub = isSubSourceSubscription(item.source, item.agentType, inp, actual);
    const flag = (subBillBySource[item.source] ??= { sub: false, nonSub: false });
    if (isSub) flag.sub = true;
    else flag.nonSub = true;
  };

  let other: CostParts = ZERO_COST;
  const seenToolIds = new Set<string>();
  const seenTaskIds = new Set<string>();

  // 1) 服务端已落盘的子代理花费（含原生与委派）
  for (const s of inp.subs ?? []) {
    if (s.toolUseId) seenToolIds.add(s.toolUseId);
    if (s.agentId) seenTaskIds.add(s.agentId);
    unpriced += s.unpriced;
    if (s.unpriced > 0) for (const m of s.models) if (!findPrice(inp.table, m)) unpricedModels.add(m);
    const priced = s.requests - s.unpriced;
    const sCredits = s.credits ?? 0;
    if (sCredits > 0) {
      credits += sCredits;
      creditRequests += s.points?.filter((p) => creditsOf(p) > 0).length ?? 0;
    }
    if (priced <= 0 && sCredits <= 0) continue;
    const sc = priced > 0 ? costTotal(s.cost) : 0;
    if (priced > 0) {
      requests += priced;
      parts = addCost(parts, s.cost);
      subParts = addCost(subParts, s.cost);
      sub += sc;
      uncached += s.uncached;
    }
    const hit = (s.toolUseId !== null ? byTool.get(s.toolUseId) : undefined) ?? byTask.get(s.agentId);
    const src: SubagentCostSource = s.source ?? (hit ? inferRunSource(hit.run, inp.subagents) : 'native');
    bySource[src] += sc;
    if (priced > 0) bySourceParts[src] = addCost(bySourceParts[src], s.cost);

    // 按模型：有逐次记录就逐次定价（长上下文价按单次请求判断），否则整笔记到第一个模型
    let creditsByPoint = false;
    if (s.points?.length) {
      const fallback = hit?.run.model ?? s.models[0] ?? inp.fallbackModel;
      for (const p of s.points) {
        const cr = creditsOf(p);
        if (cr > 0) {
          if (sCredits > 0) {
            addModel('sub', p.model || fallback, 0, cr);
            creditsByPoint = true;
          }
          continue;
        }
        if (priced <= 0) continue;
        const u = usageOf(p, fallback);
        const c = requestCost(inp.table, u);
        if (c) addModel('sub', u.model || fallback, costTotal(c));
      }
    } else if (priced > 0) {
      addModel('sub', s.models[0], sc);
    }
    if (sCredits > 0 && !creditsByPoint) addModel('sub', s.models[0], 0, sCredits);

    const t = hit !== undefined ? turns[hit.turnIdx] : undefined;
    if (priced > 0) {
      if (t) {
        t.sub = addCost(t.sub, s.cost);
        t.subRuns++;
      } else {
        other = addCost(other, s.cost);
      }
    }
    const agentType = s.agentType || hit?.run.subagentType || '其它';
    recordType({
      toolUseId: s.toolUseId ?? hit?.run.toolUseId ?? null,
      turnId: hit?.turnId,
      title: hit?.run.title || agentType,
      agentType,
      source: src,
      cost: sc,
      credits: sCredits,
      parts: priced > 0 ? s.cost : ZERO_COST,
    }, hit?.run.route);
  }

  // 2) 运行中或 subCosts 尚未覆盖的子代理：用实时 run.cache 补算，按 toolUseId 去重
  for (const [toolUseId, loc] of byTool) {
    if (seenToolIds.has(toolUseId)) continue;
    if (loc.run.taskId && seenTaskIds.has(loc.run.taskId)) continue;
    const runPts = loc.run.cache;
    if (!runPts?.length) continue;
    seenToolIds.add(toolUseId);
    if (loc.run.taskId) seenTaskIds.add(loc.run.taskId);

    let runParts: CostParts = ZERO_COST;
    let runUncached = 0;
    let runPriced = 0;
    let runCredits = 0;
    for (const p of runPts) {
      const cr = creditsOf(p);
      if (cr > 0) {
        runCredits += cr;
        creditRequests++;
        addModel('sub', p.model || (loc.run.model ?? inp.fallbackModel), 0, cr);
        continue;
      }
      const u = usageOf(p, loc.run.model ?? inp.fallbackModel);
      const c = requestCost(inp.table, u);
      if (!c) {
        unpriced++;
        unpricedModels.add(u.model ?? '未知模型');
        continue;
      }
      runPriced++;
      runParts = addCost(runParts, c);
      addModel('sub', u.model, costTotal(c));
      runUncached += uncachedCost(inp.table, u) ?? 0;
    }
    credits += runCredits;
    if (runPriced <= 0 && runCredits <= 0) continue;
    const sc = costTotal(runParts);
    if (runPriced > 0) {
      requests += runPriced;
      parts = addCost(parts, runParts);
      subParts = addCost(subParts, runParts);
      sub += sc;
      uncached += runUncached;
    }
    const src = inferRunSource(loc.run, inp.subagents);
    bySource[src] += sc;
    bySourceParts[src] = addCost(bySourceParts[src], runParts);
    const t = turns[loc.turnIdx];
    if (runPriced > 0) {
      if (t) {
        t.sub = addCost(t.sub, runParts);
        t.subRuns++;
      } else {
        other = addCost(other, runParts);
      }
    }
    const agentType = loc.run.subagentType || '其它';
    recordType({
      toolUseId,
      turnId: loc.turnId,
      title: loc.run.title || agentType,
      agentType,
      source: src,
      cost: sc,
      credits: runCredits,
      parts: runParts,
    }, loc.run.route);
  }

  const byType = [...typeMap.values()].sort((a, b) => b.cost - a.cost || b.credits - a.credits);

  // 统计各来源的订阅 / 非订阅分布，判断是否混合计费
  const subscriptionSources: CostSource[] = [];
  let hasSubBilling = false;
  let hasNonSubBilling = false;
  if (inp.billing) {
    if (bySource.main > 0) {
      if (inp.billing === 'subscription') {
        subscriptionSources.push('main');
        hasSubBilling = true;
      } else {
        hasNonSubBilling = true;
      }
    }
    for (const src of ['native', 'claude', 'codex', 'agy', 'codebuddy', 'dsh', 'pi', 'kirocli'] as const) {
      if (bySource[src] <= 0) continue;
      const flag = subBillBySource[src];
      if (flag?.sub) {
        subscriptionSources.push(src);
        hasSubBilling = true;
      }
      if (flag?.nonSub) hasNonSubBilling = true;
    }
  }

  const total = main + sub;
  return {
    total,
    parts,
    main,
    sub,
    bySource,
    mainParts,
    subParts,
    bySourceParts,
    byModel: [...modelMap.values()]
      .map((m) => ({ ...m, credits: Math.round(m.credits * 1e4) / 1e4 }))
      .sort((a, b) => b.cost - a.cost || b.credits - a.credits),
    byType,
    subscriptionSources,
    mixedBilling: hasSubBilling && hasNonSubBilling,
    uncached,
    saved: Math.max(0, uncached - total),
    requests,
    unpriced,
    unpricedModels: [...unpricedModels],
    credits: Math.round(credits * 1e4) / 1e4,
    creditRequests,
    turns,
    other,
    next: nextEstimate(points, inp),
  };
}

/**
 * 下一次请求的预估：最后一次请求的输入 + 它的输出（会成为下一次的输入）；
 * 最后一次请求之后压缩过，就按压缩后的大小。用最后一次请求的模型和计费方式（fast / 美国境内）。
 */
function nextEstimate(points: readonly CachePoint[], inp: CostInput): NextEstimate | null {
  const last = points[points.length - 1];
  if (!last) return null;
  const mp = findPrice(inp.table, last.model ?? inp.fallbackModel);
  if (!mp) return null;
  const mark = inp.compactions?.[inp.compactions.length - 1];
  const compacted = mark && mark.after === last.id && mark.post !== null ? mark.post : null;
  const prompt = compacted ?? last.input + last.create + last.read + (last.output ?? 0);
  if (prompt <= 0) return null;
  // 长上下文价按整次请求的输入判断：把 prompt 当作输入传进去
  const t = effectivePrices(mp, { input: prompt, create: 0, read: 0, fast: last.fast, usGeo: last.usGeo });
  const history = inp.historyTokens != null && inp.historyTokens >= 0 ? (Math.min(inp.historyTokens, prompt) * t.read) / M : null;
  return {
    prompt,
    warm: (prompt * t.read) / M,
    cold: (prompt * (last.create1h ? t.write1h : t.write5m)) / M,
    history,
  };
}

/** 金额显示：$12.34；不到 1 美分保留到 0.1 美分；更小的写「<$0.001」；上千用千分位 */
export function formatUsd(v: number): string {
  if (!Number.isFinite(v) || v <= 0) return '$0';
  if (v < 0.001) return '<$0.001';
  if (v < 0.01) return `$${v.toFixed(3)}`;
  if (v < 1000) return `$${v.toFixed(2)}`;
  return `$${Math.round(v).toLocaleString('en-US')}`;
}

/** credits 显示（Kiro CLI）：「12.35 credits」，最多两位小数、去掉末尾 0 */
export function formatCredits(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 credits';
  const s = n < 0.01 ? '<0.01' : n.toFixed(2).replace(/\.?0+$/, '');
  return `${s} credits`;
}

/** 花费的四个类别（分段条与明细共用；顺序 = 条里从左到右） */
export const COST_KINDS: { key: keyof CostParts; label: string; hint: string }[] = [
  { key: 'read', label: '读缓存', hint: '命中缓存的输入（最便宜）' },
  { key: 'write', label: '写缓存', hint: '写入缓存的输入（比普通输入贵）' },
  { key: 'output', label: '输出', hint: '模型生成的文字、思考与工具调用' },
  { key: 'input', label: '未缓存输入', hint: '没命中也没写入缓存的输入' },
];

/** 花费的来源（分段条与图例共用；颜色复用 ContextPanel.css 变量） */
export const COST_SOURCES: { key: CostSource; label: string; color: string }[] = [
  { key: 'main', label: '主线程', color: 'var(--cz-ctx-messages)' },
  { key: 'native', label: '原生子代理', color: 'var(--cz-ctx-sys-tools)' },
  { key: 'claude', label: 'Claude 委派', color: 'var(--cz-ctx-sys-prompt)' },
  { key: 'codex', label: 'Codex', color: 'var(--cz-ctx-skills)' },
  { key: 'agy', label: 'Antigravity', color: 'var(--cz-ctx-agents)' },
  { key: 'codebuddy', label: 'CodeBuddy', color: 'var(--cz-ctx-mcp-tools)' },
  { key: 'dsh', label: 'DeepSeek', color: 'var(--cz-ctx-dsh)' },
  { key: 'pi', label: 'Pi', color: 'var(--cz-ctx-mcp-instr)' },
  { key: 'kirocli', label: 'Kiro CLI', color: 'var(--cz-ctx-kirocli)' },
];
