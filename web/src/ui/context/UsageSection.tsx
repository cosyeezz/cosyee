// 上下文面板的「用量与花费」一节：
// - 顶部：节标题 + ⓘ（价格来源与说明）；
// - 主数字：总花费 + 总处理量；
// - 下方：每轮花费柱状图 + 简洁层级列表（主会话点击滚到顶部上下文走势并高亮，子代理逐层展开，单次调用点击内联展开 ContextTrend）。
// 数据来自 usageTree.ts；estimated > 0 的 token 数字前加「≈」；credits 单独显示，不折算美元、不计入 token 合计。
import { useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import {
  cliCostMismatches, costTotal,
  type AccountEntry, type CachePoint, type CliModelCost, type CompactMark, type PriceTable, type SessionUsage,
  type SubagentAccountOption, type SubagentConfig, type SubagentCost, type SubagentRun, type TokenTotals, type Turn, type UsageTrack,
} from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { CountUp } from '../motion/CountUp';
import { motionOK } from '../motion/reduced';
import { UsageBar } from './ContextPanel';
import { ContextTrend } from './ContextTrend';
import { CostChart } from './CostChart';
import { formatCredits, formatUsd } from './cost';
import { Chevron, Reveal, revealInPanel } from './Fold';
import { formatPercent, formatTokens } from './formatTokens';
import { processedTokens } from './tokenUsage';
import { resolveSubagentContextWindow, useUsageStats } from './usageStats';
import { OTHER_HINT, computeUsageTree, type UsageNode } from './usageTree';

/** 计费方式：API 密钥（官方地址）/ 订阅账号（按额度，显示等价 API 价）/ 第三方接口地址（按官方价估算） */
export type Billing = 'api' | 'subscription' | 'thirdParty';

export interface UsageSectionProps {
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
const amountOf = (n: UsageNode) => (n.cost > 0 ? formatUsd(n.cost) : n.credits > 0 ? formatCredits(n.credits) : null);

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

/** 行右侧：$cost · tokens */
function RowValues({ node }: { node: UsageNode }) {
  const amount = amountOf(node);
  const processed = processedTokens(node.tokens);
  const est = isEstimated(node.tokens);
  const tok = processed > 0 ? fmtTok(processed, est) : null;
  if (!amount && !tok) return null;
  return (
    <span className="cz-ctx__usage-vals">
      {amount && <span className="cz-ctx__usage-cost">{amount}</span>}
      {amount && tok && <span className="cz-ctx__usage-sep" aria-hidden="true">·</span>}
      {tok && (
        <span className="cz-ctx__usage-tok" title={est ? EST_HINT : undefined}>
          {tok}
        </span>
      )}
    </span>
  );
}

interface TreeCtx {
  open: ReadonlySet<string>;
  toggle: (key: string) => void;
  trendByTool: ReadonlyMap<string, SubagentTrendData>;
  billing: Billing;
  table: PriceTable;
  turns?: Turn[];
  onJumpTurn?: (turn: number) => void;
  onOpenSubagent?: (turnId: string, toolUseId: string) => void;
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

/** 子代理顶层行：默认收起，点击展开来源 / 类型树 */
function SubsRow({ node, ctx }: { node: UsageNode; ctx: TreeCtx }) {
  const id = useId();
  const ref = useRef<HTMLLIElement>(null);
  const open = ctx.open.has(node.key);
  useScrollOnOpen(ref, open);
  return (
    <li ref={ref} role="treeitem" aria-level={1} data-testid="usage-subs">
      <button
        type="button"
        className="cz-ctx__usage-row is-subs"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => ctx.toggle(node.key)}
      >
        <Chevron open={open} size={11} />
        <span className="cz-ctx__usage-name" title={node.label}>
          <span className="cz-ctx__usage-label">{node.label}</span>
          {node.equivalent && <span className="cz-ctx__cost-eq">等价</span>}
        </span>
        <RowValues node={node} />
      </button>
      <Reveal open={open} id={id}>
        <ul className="cz-ctx__usage-group is-nested" role="group">
          {node.children.map((n) => (
            <TreeNode key={n.key} node={n} level={2} ctx={ctx} />
          ))}
        </ul>
      </Reveal>
    </li>
  );
}

function TreeNode({ node, level, ctx }: { node: UsageNode; level: number; ctx: TreeCtx }) {
  if (node.run) return <RunRow node={node} level={level} ctx={ctx} />;
  if (node.key === 'subs:other') {
    return (
      <li role="treeitem" aria-level={level}>
        <div className="cz-ctx__usage-row is-other" title={OTHER_HINT}>
          <span className="cz-ctx__usage-name">
            <span className="cz-ctx__usage-label">{node.label}</span>
          </span>
          <RowValues node={node} />
        </div>
      </li>
    );
  }
  return <BranchRow node={node} level={level} ctx={ctx} />;
}

/** 来源 / 类型行：可展开 */
function BranchRow({ node, level, ctx }: { node: UsageNode; level: number; ctx: TreeCtx }) {
  const id = useId();
  const ref = useRef<HTMLLIElement>(null);
  const open = ctx.open.has(node.key);
  useScrollOnOpen(ref, open);
  const kind = node.key.startsWith('src:') ? 'source' : 'type';
  return (
    <li ref={ref} role="treeitem" aria-level={level}>
      <button
        type="button"
        className={`cz-ctx__usage-row is-${kind}`}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => ctx.toggle(node.key)}
      >
        <Chevron open={open} size={11} />
        <span className="cz-ctx__usage-name" title={node.label}>
          <span className="cz-ctx__usage-label">{node.label}</span>
          {node.equivalent && <span className="cz-ctx__cost-eq">等价</span>}
        </span>
        <RowValues node={node} />
      </button>
      <Reveal open={open} id={id}>
        <ul className="cz-ctx__usage-group is-nested" role="group">
          {node.children.map((n) => (
            <TreeNode key={n.key} node={n} level={level + 1} ctx={ctx} />
          ))}
        </ul>
      </Reveal>
    </li>
  );
}

/** 单次调用：有缓存点时点击行展开内联 ContextTrend；行尾图标按钮打开子代理浮层，#n 跳到那一轮 */
function RunRow({ node, level, ctx }: { node: UsageNode; level: number; ctx: TreeCtx }) {
  const id = useId();
  const ref = useRef<HTMLLIElement>(null);
  const run = node.run!;
  const { turnId, toolUseId, turnIdx, title } = run;
  const trendData = toolUseId ? ctx.trendByTool.get(toolUseId) : undefined;
  const expandable = Boolean(trendData && trendData.points.length > 0);
  const open = expandable && ctx.open.has(node.key);
  useScrollOnOpen(ref, open);

  const opens = Boolean(turnId && toolUseId && ctx.onOpenSubagent);
  const jumps = turnIdx !== undefined && Boolean(ctx.onJumpTurn);

  return (
    <li ref={ref} className="cz-ctx__usage-run-item" role="treeitem" aria-level={level}>
      <div className="cz-ctx__usage-run-head">
        {expandable ? (
          <button
            type="button"
            className="cz-ctx__usage-row is-run"
            aria-expanded={open}
            aria-controls={open ? id : undefined}
            onClick={() => ctx.toggle(node.key)}
            title={title}
          >
            <Chevron open={open} size={11} />
            <span className="cz-ctx__usage-name">
              <span className="cz-ctx__usage-label">{title}</span>
            </span>
            <RowValues node={node} />
          </button>
        ) : (
          <div className="cz-ctx__usage-row is-run is-static" title={title}>
            <span className="cz-ctx__usage-name">
              <span className="cz-ctx__usage-label">{title}</span>
            </span>
            <RowValues node={node} />
          </div>
        )}
        {jumps && (
          <button
            type="button"
            className="cz-ctx__usage-jump"
            onClick={() => ctx.onJumpTurn!(turnIdx!)}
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
            onClick={() => ctx.onOpenSubagent!(turnId!, toolUseId!)}
            title={`打开子代理：${title}`}
            aria-label="打开子代理"
          >
            <Icon name="open-external" size={12} />
          </button>
        )}
      </div>
      {expandable && (
        <Reveal open={open} id={id}>
          <SubagentTrend
            points={trendData!.points}
            window={trendData!.window}
            billing={ctx.billing}
            table={ctx.table}
            fallbackModel={trendData!.model}
            turns={ctx.turns}
          />
        </Reveal>
      )}
    </li>
  );
}

export function UsageSection({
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
  const [openNodes, setOpenNodes] = useState<ReadonlySet<string>>(() => new Set());

  const tree = useMemo(
    () =>
      computeUsageTree({
        snapshot,
        points,
        turns,
        subs,
        table,
        fallbackModel,
        subagents,
        subagentAccounts,
        accounts,
        billing,
      }),
    [snapshot, points, turns, subs, table, fallbackModel, subagents, subagentAccounts, accounts, billing],
  );
  const mismatches = useMemo(() => (cliCost?.length ? cliCostMismatches(table, cliCost) : []), [table, cliCost]);

  // 按 toolUseId 关联子代理的缓存走势点与上下文窗口（优先 SubagentRun.cache，退回 SubagentCost.points）
  const trendByTool = useMemo(() => {
    const runByTool = new Map<string, SubagentRun>();
    for (const t of turns ?? []) {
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
  }, [turns, subs, cliCost, fallbackModel]);

  const turnsArr = useMemo(() => (turns ? [...turns] : undefined), [turns]);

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

  const treeCtx: TreeCtx = {
    open: openNodes,
    toggle: (key) =>
      setOpenNodes((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      }),
    trendByTool,
    billing,
    table,
    turns: turnsArr,
    onJumpTurn,
    onOpenSubagent,
  };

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

          <ul className="cz-ctx__usage-tree" role="tree" aria-label="用量层级">
            <li role="treeitem" aria-level={1} data-testid="usage-main">
              <button
                type="button"
                className="cz-ctx__usage-row is-main"
                onClick={onFocusMainTrend}
                title="跳转到主会话上下文与缓存走势"
              >
                <span className="cz-ctx__chev cz-ctx__usage-chev-pad" aria-hidden="true" />
                <span className="cz-ctx__usage-name">
                  <span className="cz-ctx__usage-label">{tree.main.label}</span>
                  {tree.main.equivalent && <span className="cz-ctx__cost-eq">等价</span>}
                </span>
                <RowValues node={tree.main} />
              </button>
            </li>
            {tree.subs.children.length > 0 && <SubsRow node={tree.subs} ctx={treeCtx} />}
          </ul>
        </>
      )}

      {warns.map((n) => (
        <p key={n.key} className="cz-ctx__note is-warn">
          {n.text}
        </p>
      ))}
    </section>
  );
}
