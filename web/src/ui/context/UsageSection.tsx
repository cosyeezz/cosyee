// 上下文面板的「用量与花费」一节：
// - 顶部：节标题 + ⓘ（价格来源与说明）；
// - 主数字：总花费 + 总处理量；
// - 下方：每轮花费柱状图 + 可下钻的花费构成视图（面包屑 + 堆叠占比条 + 无缩进多行图例；主会话点击滚到顶部走势，有子级则下钻，单次调用点击内联展开 ContextTrend）。
// 数据来自 usageTree.ts；estimated > 0 的 token 数字前加「≈」；credits 单独显示，不折算美元、不计入 token 合计。
import { memo, useDeferredValue, useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import {
  cliCostMismatches, costTotal,
  type AccountEntry, type CachePoint, type CliModelCost, type CompactMark, type PriceTable, type SessionUsage,
  type SubagentAccountOption, type SubagentConfig, type SubagentCost, type SubagentRun, type TokenTotals, type Turn, type UsageTrack,
} from '@cosyee/shared';
import { prettyModel, runParams } from '../flow/format';
import { useActivitySummary } from '../../core/activitySummary';
import { BrandIcon } from '../icons/BrandIcon';
import { Icon } from '../icons/Icon';
import { CountUp } from '../motion/CountUp';
import { motionOK } from '../motion/reduced';
import { UsageBar } from './ContextPanel';
import { ContextTrend } from './ContextTrend';
import { CostChart } from './CostChart';
import { formatCredits, formatUsd, sourceBrand } from './cost';
import { Chevron, Reveal, revealInPanel } from './Fold';
import { formatPercent, formatTokens } from './formatTokens';
import { processedTokens } from './tokenUsage';
import { resolveSubagentContextWindow, useUsageStats } from './usageStats';
import { OTHER_HINT, computeUsageTree, type UsageNode } from './usageTree';

/** 计费方式：API 密钥（官方地址）/ 订阅账号（按额度，显示等价 API 价）/ 第三方接口地址（按官方价估算） */
export type Billing = 'api' | 'subscription' | 'thirdParty';

export interface UsageSectionProps {
  delegates?: readonly import('@cosyee/shared').DelegateJobInfo[];
  /** 服务端快照（GET /api/sessions/:id/usage）；未取到或失败时为 null/undefined */
  snapshot?: SessionUsage | null;
  points?: readonly CachePoint[];
  turns?: readonly Turn[];
  compactions?: readonly CompactMark[];
  /** 子代理花费（GET /api/sessions/:id/subagent-costs）；还没取到为 null */
  subs?: readonly SubagentCost[] | null;
  table: PriceTable;
  /** 点里没带模型时按这个模型算（会话的模型） */
  fallbackModel?: string;
  /** CLI result 报告的按模型花费，用来核对价格表 */
  cliCost?: readonly CliModelCost[];
  billing?: Billing;
  /** 子代理配置（推断实时委派子代理的来源与计费） */
  subagents?: SubagentConfig | null;
  /** 委派可选账号列表（判断 Claude 委派账号计费） */
  subagentAccounts?: readonly SubagentAccountOption[];
  /** 主会话账号列表（判断 Claude 委派账号计费） */
  accounts?: readonly AccountEntry[];
  intro?: boolean;
  onJumpTurn?: (turn: number) => void;
  /** 点击子代理行的打开图标按钮，打开子代理浮层 */
  onOpenSubagent?: (turnId: string, toolUseId: string) => void;
  /** 点击「主会话」行，滚动到顶部主会话上下文走势并短暂高亮 */
  onFocusMainTrend?: () => void;
}

/** 同 Fold.tsx 里 Reveal 的时长 */
const REVEAL_MS = 220;

const isEstimated = (t: TokenTotals) => (t.estimated ?? 0) > 0;
const fmtTok = (n: number, est: boolean) => `${est && n > 0 ? '≈' : ''}${formatTokens(n)}`;
const EST_HINT = '带 ≈ 的数值包含按本轮合计估算的请求';

/** 节点的金额文字：有美元显示美元，只有 credits 显示 credits，都没有（没定价）返回 null，不显示 $0 */
const amountOf = (n: UsageNode) => (n.noUsage ? '—' : n.cost > 0 ? formatUsd(n.cost) : n.credits > 0 ? formatCredits(n.credits) : null);

/** 复用 ContextPanel.css 已定义的语义色板，保证同级分块在深浅主题下都可区分 */
const SIBLING_PALETTE = [
  'var(--cz-ctx-sys-tools)',
  'var(--cz-ctx-sys-prompt)',
  'var(--cz-ctx-messages)',
  'var(--cz-ctx-agents)',
  'var(--cz-ctx-mcp-tools)',
  'var(--cz-ctx-skills)',
  'var(--cz-ctx-dsh)',
  'var(--cz-ctx-mcp-instr)',
  'var(--cz-ctx-kirocli)',
  'var(--cz-ctx-translate)',
];

function assignColors(items: readonly UsageNode[]): string[] {
  const defined = items.map((n) => n.color).filter((c): c is string => Boolean(c));
  const allSameColor = items.length > 1 && defined.length === items.length && new Set(defined).size === 1;
  if (allSameColor) {
    const first = defined[0]!;
    const pool = [first, ...SIBLING_PALETTE.filter((c) => c !== first)];
    return items.map((_, i) => pool[i % pool.length]!);
  }
  const used = new Set(defined);
  const fallback = SIBLING_PALETTE.filter((c) => !used.has(c));
  const pool = fallback.length > 0 ? fallback : SIBLING_PALETTE;
  let fi = 0;
  return items.map((n) => {
    if (n.color) return n.color;
    if (n.key === 'subs:other') return 'var(--cz-ctx-other)';
    const color = pool[fi % pool.length]!;
    fi++;
    return color;
  });
}

type MetricKind = 'cost' | 'tokens' | 'credits' | 'none';

function computeShares(items: readonly UsageNode[]): { metric: MetricKind; weights: number[]; total: number } {
  const costs = items.map((n) => Math.max(0, n.cost));
  const costSum = costs.reduce((a, b) => a + b, 0);
  if (costSum > 0) return { metric: 'cost', weights: costs, total: costSum };

  const toks = items.map((n) => Math.max(0, processedTokens(n.tokens)));
  const tokSum = toks.reduce((a, b) => a + b, 0);
  if (tokSum > 0) return { metric: 'tokens', weights: toks, total: tokSum };

  const creds = items.map((n) => Math.max(0, n.credits));
  const credSum = creds.reduce((a, b) => a + b, 0);
  if (credSum > 0) return { metric: 'credits', weights: creds, total: credSum };

  return { metric: 'none', weights: items.map(() => 0), total: 0 };
}

const pad = (n: number) => String(n).padStart(2, '0');
function formatWhen(ts: number): string {
  const d = new Date(ts);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 靠近底部的内容展开后在可视区外：展开完滚进来（首次挂载时已展开的不滚） */
function useScrollOnOpen(ref: RefObject<HTMLElement>, open: boolean) {
  const was = useRef(open);
  useEffect(() => {
    const opened = open && !was.current;
    was.current = open;
    if (!opened) return;
    const t = window.setTimeout(
      () => revealInPanel(ref.current, motionOK()),
      motionOK() ? REVEAL_MS : 0,
    );
    return () => window.clearTimeout(t);
  }, [open, ref]);
}

interface SubagentTrendData {
  points: CachePoint[];
  window: number | null;
  model?: string;
}

/** 子代理单次调用展开后的缓存与上下文走势（复用 ContextTrend + UsageBar） */
function SubagentTrend({
  points,
  window: windowTokens,
  billing,
  table,
  fallbackModel,
  turns,
}: {
  points: CachePoint[];
  window: number | null;
  billing: Billing;
  table: PriceTable;
  fallbackModel?: string;
  turns?: Turn[];
}) {
  const [hot, setHot] = useState<string | null>(null);
  const track = useMemo<UsageTrack>(
    () => ({ points, window: windowTokens, breakdown: null, billing }),
    [points, windowTokens, billing],
  );
  const stats = useUsageStats(track, {
    pricing: table,
    fallbackModel,
    mode: 'subagent',
  });
  const occDenom =
    stats.occupancy.window !== null
      ? Math.max(stats.occupancy.window, stats.occupancy.used, 1)
      : Math.max(stats.occupancy.used, 1);

  return (
    <div className="cz-ctx__usage-trend">
      <ContextTrend
        used={stats.occupancy.used}
        window={stats.occupancy.window}
        percent={stats.occupancy.percent}
        points={stats.trend}
        turns={turns}
        compact
        singleTurn
        creditsOnly={stats.creditsOnly}
        bar={
          <UsageBar
            segments={stats.occupancy.segments}
            denom={occDenom}
            hot={hot}
            onHot={setHot}
            ariaLabel={
              stats.occupancy.percent !== null
                ? `已用 ${formatPercent(stats.occupancy.percent)}`
                : `已用 ${formatTokens(stats.occupancy.used)}`
            }
          />
        }
      />
    </div>
  );
}

interface DrillRowProps {
  node: UsageNode;
  color: string;
  shareText: string | null;
  hot: boolean;
  onHot: (key: string | null) => void;
  onDrill: (key: string) => void;
  onFocusMainTrend?: () => void;
  open: boolean;
  onToggleRun: (key: string) => void;
  trendData?: SubagentTrendData;
  /** 调用节点自身没带模型时，按运行记录 / 子代理设置 / 服务端记录推断出的模型 */
  runModel?: string;
  billing: Billing;
  table: PriceTable;
  turns?: Turn[];
  onJumpTurn?: (turn: number) => void;
  onOpenSubagent?: (turnId: string, toolUseId: string) => void;
}

function rowKindClass(node: UsageNode): string {
  if (node.key === 'main') return 'is-main';
  if (node.key === 'subs') return 'is-subs';
  if (node.key === 'subs:other') return 'is-other';
  if (node.run) return 'is-run';
  if (node.key.startsWith('src:')) return 'is-source';
  return 'is-type';
}

function rowTestId(node: UsageNode): string | undefined {
  if (node.key === 'main') return 'usage-main';
  if (node.key === 'subs') return 'usage-subs';
  return undefined;
}

function DrillRow({
  node,
  color,
  shareText,
  hot,
  onHot,
  onDrill,
  onFocusMainTrend,
  open,
  onToggleRun,
  trendData,
  runModel,
  billing,
  table,
  turns,
  onJumpTurn,
  onOpenSubagent,
}: DrillRowProps) {
  const trendId = useId();
  const itemRef = useRef<HTMLLIElement>(null);
  const isRun = Boolean(node.run);
  const expandable = isRun && Boolean(trendData && trendData.points.length > 0);
  const isOpen = expandable && open;
  useScrollOnOpen(itemRef, isOpen);

  const amount = amountOf(node);
  const processed = processedTokens(node.tokens);
  const est = isEstimated(node.tokens);
  const tok = processed > 0 ? fmtTok(processed, est) : null;
  const kind = rowKindClass(node);
  const testId = rowTestId(node);

  // 来源行在名称前带品牌图标；调用行的品牌图标放在下方信息行
  const brand = kind === 'is-source' && node.source ? sourceBrand(node.source) : null;

  const topContent = (
    <span className="cz-ctx__usage-row-top">
      <span className="cz-ctx__usage-dot" style={{ background: color }} aria-hidden="true" />
      {brand && (
        <span className="cz-ctx__usage-brand">
          <BrandIcon kind={brand} size={12} />
        </span>
      )}
      <span className="cz-ctx__usage-name">
        <span className="cz-ctx__usage-label">{node.run ? node.run.title : node.label}</span>
        {node.equivalent && <span className="cz-ctx__cost-eq">等价</span>}
      </span>
      {(amount || shareText) && (
        <span className="cz-ctx__usage-vals">
          {amount && <span className="cz-ctx__usage-cost">{amount}</span>}
          {shareText && <span className="cz-ctx__usage-share">{shareText}</span>}
        </span>
      )}
      {node.children.length > 0 && (
        <span className="cz-ctx__usage-arrow" aria-hidden="true">
          <Icon name="chevron-right" size={11} />
        </span>
      )}
      {expandable && <Chevron open={isOpen} size={11} />}
    </span>
  );

  if (isRun) {
    const { turnId, toolUseId, turnIdx, title, agentType } = node.run!;
    const jumps = turnIdx !== undefined && Boolean(onJumpTurn);
    const opens = Boolean(turnId && toolUseId && onOpenSubagent);
    const showMeta = Boolean(tok || jumps || opens);
    const rawModel = node.run!.model ?? runModel;
    const modelText = prettyModel(rawModel);
    const runContent = (
      <>
        {topContent}
        <span className="cz-ctx__usage-info">
          {node.source && sourceBrand(node.source) && <BrandIcon kind={sourceBrand(node.source)!} size={12} />}
          {modelText && (
            <span className="cz-ctx__usage-model" title={rawModel !== modelText ? rawModel : undefined}>
              {modelText}
            </span>
          )}
          {agentType && (
            <span className="cz-ctx__usage-type" title={`子代理类型：${agentType}`}>
              {agentType}
            </span>
          )}
        </span>
      </>
    );
    return (
      <li
        ref={itemRef}
        className={`cz-ctx__usage-item is-run${hot ? ' is-hot' : ''}`}
        onMouseEnter={() => onHot(node.key)}
        onMouseLeave={() => onHot(null)}
      >
        {expandable ? (
          <button
            type="button"
            className={`cz-ctx__usage-row ${kind}`}
            aria-expanded={isOpen}
            aria-controls={isOpen ? trendId : undefined}
            onClick={() => onToggleRun(node.key)}
          >
            {runContent}
          </button>
        ) : (
          <div className={`cz-ctx__usage-row ${kind} is-static`}>
            {runContent}
          </div>
        )}
        {showMeta && (
          <div className="cz-ctx__usage-meta is-run-meta">
            {tok && (
              <span className="cz-ctx__usage-tok" title={est ? EST_HINT : undefined}>
                {tok}
              </span>
            )}
            {(jumps || opens) && (
              <span className="cz-ctx__usage-actions">
                {jumps && (
                  <button
                    type="button"
                    className="cz-ctx__usage-jump"
                    onClick={() => onJumpTurn!(turnIdx!)}
                    title={`跳到第 ${turnIdx! + 1} 轮`}
                    aria-label={`跳到第 ${turnIdx! + 1} 轮`}
                  >
                    #{turnIdx! + 1}
                  </button>
                )}
                {opens && (
                  <button
                    type="button"
                    className="cz-ctx__usage-open"
                    onClick={() => onOpenSubagent!(turnId!, toolUseId!)}
                    title={`打开子代理：${title}`}
                    aria-label="打开子代理"
                  >
                    <Icon name="open-external" size={12} />
                  </button>
                )}
              </span>
            )}
          </div>
        )}
        {expandable && (
          <Reveal open={isOpen} id={trendId}>
            <SubagentTrend
              points={trendData!.points}
              window={trendData!.window}
              billing={billing}
              table={table}
              fallbackModel={trendData!.model}
              turns={turns}
            />
          </Reveal>
        )}
      </li>
    );
  }

  const metaEl = tok ? (
    <span className="cz-ctx__usage-meta">
      <span className="cz-ctx__usage-tok" title={est ? EST_HINT : undefined}>
        {tok}
      </span>
    </span>
  ) : null;

  const isMain = node.key === 'main';
  const drills = node.children.length > 0;
  const clickable = isMain || drills;

  return (
    <li
      ref={itemRef}
      className={`cz-ctx__usage-item${hot ? ' is-hot' : ''}`}
      data-testid={testId}
      onMouseEnter={() => onHot(node.key)}
      onMouseLeave={() => onHot(null)}
    >
      {clickable ? (
        <button
          type="button"
          className={`cz-ctx__usage-row ${kind}`}
          onClick={() => (isMain ? onFocusMainTrend?.() : onDrill(node.key))}
          title={isMain ? '跳转到主会话上下文与缓存走势' : undefined}
        >
          {topContent}
          {metaEl}
        </button>
      ) : (
        <div
          className={`cz-ctx__usage-row ${kind} is-static`}
          title={node.key === 'subs:other' ? OTHER_HINT : undefined}
        >
          {topContent}
          {metaEl}
        </div>
      )}
    </li>
  );
}

export const UsageSection = memo(function UsageSection({
  delegates,
  snapshot,
  points,
  turns,
  compactions,
  subs,
  table,
  fallbackModel,
  cliCost,
  billing = 'api',
  subagents,
  subagentAccounts,
  accounts,
  intro = false,
  onJumpTurn,
  onOpenSubagent,
  onFocusMainTrend,
}: UsageSectionProps) {
  const [path, setPath] = useState<string[]>([]);
  const [navDir, setNavDir] = useState<'in' | 'out' | null>(null);
  const [openRuns, setOpenRuns] = useState<ReadonlySet<string>>(() => new Set());
  const [hotKey, setHotKey] = useState<string | null>(null);

  const deferredTurns = useDeferredValue(turns);

  // 服务端活动汇总：补上还没有用量、或所在轮没加载的子代理
  const activity = useActivitySummary();
  const tree = useMemo(
    () =>
      computeUsageTree({
        snapshot,
        points,
        turns: deferredTurns,
        subs,
        table,
        fallbackModel,
        subagents,
        subagentAccounts,
        accounts,
        billing,
        activity, delegates,
      }),
    [snapshot, points, deferredTurns, subs, table, fallbackModel, subagents, subagentAccounts, accounts, billing, activity, delegates],
  );
  const mismatches = useMemo(() => (cliCost?.length ? cliCostMismatches(table, cliCost) : []), [table, cliCost]);

  // 按 toolUseId 关联子代理的缓存走势点与上下文窗口（优先 SubagentRun.cache，退回 SubagentCost.points）
  const trendByTool = useMemo(() => {
    const runByTool = new Map<string, SubagentRun>();
    for (const t of deferredTurns ?? []) {
      for (const r of t.subagents) {
        runByTool.set(r.toolUseId, r);
      }
    }
    const costByTool = new Map<string, SubagentCost>();
    for (const s of subs ?? []) {
      if (s.toolUseId) costByTool.set(s.toolUseId, s);
    }
    const ids = new Set<string>([...runByTool.keys(), ...costByTool.keys()]);
    const out = new Map<string, SubagentTrendData>();
    for (const id of ids) {
      const subRun = runByTool.get(id);
      const subCost = costByTool.get(id);
      const pts = subRun?.cache?.length ? subRun.cache : subCost?.points;
      if (!pts?.length) continue;
      const model = subRun?.model ?? subCost?.models?.[subCost.models.length - 1] ?? fallbackModel;
      const windowTokens = resolveSubagentContextWindow({
        run: {
          contextWindow: subRun?.contextWindow,
          model: subRun?.model ?? subCost?.models?.[subCost.models.length - 1],
          cache: pts,
        },
        cliCost,
        fallbackModel,
      });
      out.set(id, { points: pts, window: windowTokens, model });
    }
    return out;
  }, [deferredTurns, subs, cliCost, fallbackModel]);

  // 调用节点没带模型时的推断，优先级：服务端记录的实际模型 > 按子代理设置推断（同子代理列表）
  const modelByTool = useMemo(() => {
    const out = new Map<string, string>();
    for (const t of deferredTurns ?? []) {
      for (const r of t.subagents) {
        const m = runParams(r, subagents).model;
        if (m) out.set(r.toolUseId, m);
      }
    }
    for (const s of subs ?? []) {
      const m = s.models?.[s.models.length - 1];
      if (s.toolUseId && m) out.set(s.toolUseId, m);
    }
    return out;
  }, [deferredTurns, subs, subagents]);

  const turnsArr = useMemo(() => (deferredTurns ? [...deferredTurns] : undefined), [deferredTurns]);

  // 根据当前 path 解析面包屑与展示的子节点；节点消失（如切换会话）时立刻回退到根层级
  const resolved = useMemo(() => {
    const rootItems: UsageNode[] = tree.subs.children.length > 0 ? [tree.main, tree.subs] : [tree.main];
    const crumbs: { key: string; label: string }[] = [{ key: 'root', label: '全部' }];
    let items: UsageNode[] = rootItems;
    for (const k of path) {
      const found = items.find((n) => n.key === k && n.children.length > 0);
      if (!found) {
        return { valid: false, crumbs: [{ key: 'root', label: '全部' }], items: rootItems, levelKey: 'root' };
      }
      crumbs.push({ key: found.key, label: found.label });
      items = found.children;
    }
    return { valid: true, crumbs, items, levelKey: path.length ? path.join('/') : 'root' };
  }, [tree, path]);

  useEffect(() => {
    if (!resolved.valid && path.length > 0) {
      setPath([]);
      setNavDir(null);
      setOpenRuns(new Set());
      setHotKey(null);
    }
  }, [resolved.valid, path.length]);

  const drillInto = (key: string) => {
    setNavDir('in');
    setPath((prev) => [...prev, key]);
    setOpenRuns(new Set());
    setHotKey(null);
  };

  const jumpCrumb = (idx: number) => {
    setNavDir('out');
    setPath((prev) => prev.slice(0, idx));
    setOpenRuns(new Set());
    setHotKey(null);
  };

  const toggleRun = (key: string) => {
    setOpenRuns((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const colors = useMemo(() => assignColors(resolved.items), [resolved.items]);
  const shares = useMemo(() => computeShares(resolved.items), [resolved.items]);

  const handleSegmentClick = (node: UsageNode) => {
    if (node.key === 'main') {
      onFocusMainTrend?.();
      return;
    }
    if (node.children.length > 0) {
      drillInto(node.key);
      return;
    }
    if (node.run?.toolUseId) {
      const td = trendByTool.get(node.run.toolUseId);
      if (td && td.points.length > 0) toggleRun(node.key);
    }
  };

  const isNodeActionable = (node: UsageNode) => {
    if (node.key === 'main' || node.children.length > 0) return true;
    if (node.run?.toolUseId) {
      const td = trendByTool.get(node.run.toolUseId);
      return Boolean(td && td.points.length > 0);
    }
    return false;
  };

  const c = tree.cost;
  const title = '用量与花费';

  const totals = tree.total.tokens;
  const est = isEstimated(totals);
  const processed = processedTokens(totals);

  const hasUncachedSubs = (turns ?? []).some((t) => t.subagents.some((r) => !r.cache?.length));
  const other = costTotal(c.other);
  const srcText =
    table.source === 'official' && table.fetchedAt !== null
      ? `价格来自 Anthropic 官方价格页，${formatWhen(table.fetchedAt)} 更新`
      : '价格来自内置价格表（暂时取不到官方最新价）';

  const infoTips: string[] = [srcText];
  if (c.credits > 0) {
    infoTips.push(`Kiro CLI 委派 ${c.creditRequests} 轮共用 ${formatCredits(c.credits)}，按 Kiro 月额度计，不折算成美元、不计入合计`);
  }
  if (hasUncachedSubs && subs == null) infoTips.push('子代理的花费还在读取，暂未计入');
  if (other > 0) infoTips.push(`其中 ${formatUsd(other)} 来自不属于某一轮的子代理（如压缩摘要），只计入合计`);
  const tipText = infoTips.join('\n');

  const warns: { key: string; text: string }[] = [];
  if (mismatches.length > 0) {
    const m = mismatches[0]!;
    warns.push({
      key: 'stale',
      text: `价格表可能过期：${m.model} 按价格表算 ${formatUsd(m.ours)}，CLI 报告 ${formatUsd(m.cli)}${mismatches.length > 1 ? `（另有 ${mismatches.length - 1} 个模型对不上）` : ''}`,
    });
  }
  if (c.unpriced > 0) {
    warns.push({ key: 'unpriced', text: `${c.unpriced} 次请求的模型不在价格表里（${c.unpricedModels.join('、')}），没有计入` });
  }

  const barHasHot = hotKey !== null && resolved.items.some((n, i) => n.key === hotKey && shares.weights[i]! > 0);

  return (
    <section className="cz-ctx__section cz-ctx__usage cz-ctx__cost" aria-label={title}>
      <div className="cz-ctx__sec-head cz-ctx__usage-head">
        <h3 className="cz-ctx__sub">{title}</h3>
        <span
          className="cz-ctx__info-tip"
          title={tipText}
          aria-label={tipText}
          tabIndex={0}
        >
          <Icon name="info" size={12} />
        </span>
      </div>

      {tree.empty ? (
        <div className="cz-ctx__cache-empty">发送消息后，这里显示这个会话花了多少钱</div>
      ) : (
        <>
          <div className="cz-ctx__usage-hero">
            <CountUp
              className="cz-ctx__used-big"
              testId="cost-total"
              value={c.total}
              format={formatUsd}
              play={intro}
              duration={1000}
              delay={240}
            />
            <span
              className="cz-ctx__usage-hero-tok"
              title={est && processed > 0 ? `处理量 = 读缓存 + 写缓存 + 未命中 + 输出\n${EST_HINT}` : '处理量 = 读缓存 + 写缓存 + 未命中 + 输出'}
            >
              <CountUp
                testId="usage-processed"
                value={processed}
                format={(n) => fmtTok(n, est)}
                play={intro}
                duration={1000}
                delay={240}
              />
            </span>
          </div>

          <CostChart turns={c.turns} flow={turns} compactions={compactions} intro={intro} onJump={onJumpTurn} />

          <div className="cz-ctx__usage-drill" data-testid="usage-drill">
            <nav className="cz-ctx__usage-crumb" aria-label="用量层级路径">
              {resolved.crumbs.map((cr, idx) => {
                const isLast = idx === resolved.crumbs.length - 1;
                return (
                  <span key={cr.key} className="cz-ctx__usage-crumb-item">
                    {idx > 0 && (
                      <span className="cz-ctx__usage-crumb-sep" aria-hidden="true">
                        ›
                      </span>
                    )}
                    {isLast ? (
                      <span className="cz-ctx__usage-crumb-cur" aria-current="page">
                        {cr.label}
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="cz-ctx__usage-crumb-btn"
                        onClick={() => jumpCrumb(idx)}
                      >
                        {cr.label}
                      </button>
                    )}
                  </span>
                );
              })}
            </nav>

            {shares.total > 0 && (
              <div
                className={`cz-ctx__usage-bar${barHasHot ? ' has-hot' : ''}`}
                role="group"
                aria-label="花费构成"
              >
                {resolved.items.map((node, i) => {
                  const w = shares.weights[i]!;
                  if (w <= 0) return null;
                  const pct = (w / shares.total) * 100;
                  const pctText = formatPercent(pct);
                  const amount = amountOf(node);
                  const tok = processedTokens(node.tokens) > 0 ? fmtTok(processedTokens(node.tokens), isEstimated(node.tokens)) : null;
                  const name = node.run ? node.run.title : node.label;
                  const segLabel = [name, amount ?? tok, pctText].filter(Boolean).join(' ');
                  const actionable = isNodeActionable(node);
                  return (
                    <button
                      key={node.key}
                      type="button"
                      className={`cz-ctx__usage-seg${hotKey === node.key ? ' is-hot' : ''}${actionable ? '' : ' is-static'}`}
                      style={{ width: `${pct}%`, background: colors[i] }}
                      aria-label={segLabel}
                      title={segLabel}
                      onMouseEnter={() => setHotKey(node.key)}
                      onMouseLeave={() => setHotKey(null)}
                      onFocus={() => setHotKey(node.key)}
                      onBlur={() => setHotKey(null)}
                      onClick={() => handleSegmentClick(node)}
                    />
                  );
                })}
              </div>
            )}

            <ul
              key={resolved.levelKey}
              className={`cz-ctx__usage-list${navDir ? ` is-${navDir}` : ''}`}
              aria-label="花费构成明细"
            >
              {resolved.items.map((node, i) => {
                const w = shares.weights[i]!;
                const showShare =
                  shares.total > 0 && !(shares.metric === 'cost' && node.cost <= 0 && node.credits > 0);
                const shareText = node.noUsage ? '—' : showShare ? formatPercent((w / shares.total) * 100) : null;
                const td = node.run?.toolUseId ? trendByTool.get(node.run.toolUseId) : undefined;
                return (
                  <DrillRow
                    key={node.key}
                    node={node}
                    color={colors[i]!}
                    shareText={shareText}
                    hot={hotKey === node.key}
                    onHot={setHotKey}
                    onDrill={drillInto}
                    onFocusMainTrend={onFocusMainTrend}
                    open={openRuns.has(node.key)}
                    onToggleRun={toggleRun}
                    trendData={td}
                    runModel={node.run?.toolUseId ? modelByTool.get(node.run.toolUseId) : undefined}
                    billing={billing}
                    table={table}
                    turns={turnsArr}
                    onJumpTurn={onJumpTurn}
                    onOpenSubagent={onOpenSubagent}
                  />
                );
              })}
            </ul>
          </div>
        </>
      )}

      {warns.map((n) => (
        <p key={n.key} className="cz-ctx__note is-warn">
          {n.text}
        </p>
      ))}
    </section>
  );
});
