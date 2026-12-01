// 上下文面板的「用量与花费」一节：
// - 整体卡片：花费、处理量 / 新增量、四色占比条、四项明细（token · 金额）与统计行，点击展开层级树；
// - 层级视图：主会话 / 子代理 → 来源 → 子代理类型 → 单次调用（逐层 Reveal 展开），点调用打开子代理浮层，点 #n 跳到那一轮；
// - 模型视图：每个模型一行，列出请求数、四项、命中率与金额；
// - 下方常驻：每轮花费柱状图、价格来源与警告。
// 数据来自 usageTree.ts；estimated > 0 的 token 数字前加「≈」；credits 单独显示，不折算美元、不计入 token 合计。
import { Fragment, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import {
  cliCostMismatches, costTotal,
  type AccountEntry, type CachePoint, type CliModelCost, type CompactMark, type CostParts, type PriceTable, type SessionUsage,
  type SubagentAccountOption, type SubagentConfig, type SubagentCost, type TokenTotals, type Turn,
} from '@cosyee/shared';
import { prettyModel } from '../flow/format';
import { Icon } from '../icons/Icon';
import { CountUp } from '../motion/CountUp';
import { LiquidCapsule } from '../motion/LiquidCapsule';
import { motionOK } from '../motion/reduced';
import { CostChart } from './CostChart';
import { formatCredits, formatUsd } from './cost';
import { Chevron, Reveal, revealInPanel } from './Fold';
import { formatPercent, formatTokens } from './formatTokens';
import { addedTokens, hitRateOf, processedTokens } from './tokenUsage';
import { OTHER_HINT, computeUsageTree, type UsageModelRow, type UsageNode } from './usageTree';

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
  /** 点击层级里的具体调用打开子代理浮层 */
  onOpenSubagent?: (turnId: string, toolUseId: string) => void;
}

type View = 'tree' | 'models';

const VIEWS: readonly { key: View; label: string }[] = [
  { key: 'tree', label: '层级' },
  { key: 'models', label: '模型' },
];

const STORE_KEY = 'cz-ctx-usage';
/** 同 Fold.tsx 里 Reveal 的时长 */
const REVEAL_MS = 220;

function readPrefs(): { open: boolean; view: View } {
  try {
    const v = JSON.parse(localStorage.getItem(STORE_KEY) ?? 'null') as { open?: unknown; view?: unknown } | null;
    return { open: v?.open === true, view: v?.view === 'models' ? 'models' : 'tree' };
  } catch {
    return { open: false, view: 'tree' };
  }
}

function writePrefs(prefs: { open: boolean; view: View }) {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(prefs));
  } catch {
    // 存储不可用时只是不记住展开状态
  }
}

const PARTS: readonly { key: 'input' | 'create' | 'read' | 'output'; cost: keyof CostParts; label: string; color: string }[] = [
  { key: 'read', cost: 'read', label: '读缓存', color: 'var(--cz-ctx-cc-read)' },
  { key: 'create', cost: 'write', label: '写缓存', color: 'var(--cz-ctx-cc-create)' },
  { key: 'input', cost: 'input', label: '未命中', color: 'var(--cz-ctx-cc-input)' },
  { key: 'output', cost: 'output', label: '输出', color: 'var(--cz-ctx-cc-output)' },
];

const isEstimated = (t: TokenTotals) => (t.estimated ?? 0) > 0;
const fmtTok = (n: number, est: boolean) => `${est && n > 0 ? '≈' : ''}${formatTokens(n)}`;
const EST_HINT = '带 ≈ 的数值包含按本轮合计估算的请求';

/** 节点的金额文字：有美元显示美元，只有 credits 显示 credits，都没有（没定价）返回 null，不显示 $0 */
const amountOf = (n: UsageNode) => (n.cost > 0 ? formatUsd(n.cost) : n.credits > 0 ? formatCredits(n.credits) : null);

const rowStyle = (i: number) => ({ '--row-i': Math.min(i, 7) }) as CSSProperties;

const pad = (n: number) => String(n).padStart(2, '0');
function formatWhen(ts: number): string {
  const d = new Date(ts);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function modelDisplayName(id: string): string {
  if (!id || id === 'unknown') return '未知模型';
  return prettyModel(id) || id;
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

/** 四色占比条：每段只动 transform（translateX + scaleX），首次从 scaleX(0) 错开 60ms 长出，数据刷新平滑过渡不重播 */
function TokenBar({ totals, compact = false }: { totals: TokenTotals; compact?: boolean }) {
  const sum = processedTokens(totals);
  let cursor = 0;
  const segs = sum > 0
    ? PARTS.map((p) => {
        const ratio = totals[p.key] / sum;
        const start = cursor;
        cursor += ratio;
        return { ...p, value: totals[p.key], start, ratio };
      }).filter((s) => s.value > 0)
    : [];

  return (
    <span
      className={`cz-ctx__bar cz-ctx__tok-bar${compact ? ' is-compact' : ''}`}
      role="img"
      aria-label={
        segs.length > 0
          ? segs.map((s) => `${s.label} ${formatTokens(s.value)}`).join('，')
          : '暂无 token 用量'
      }
    >
      {segs.map((s, idx) => (
        <span
          key={s.key}
          className="cz-ctx__tok-seg"
          style={
            {
              background: s.color,
              '--s': s.start,
              '--p': s.ratio,
              '--seg-i': idx,
            } as CSSProperties
          }
          title={`${s.label}：${formatTokens(s.value)}`}
        />
      ))}
    </span>
  );
}

/** 四项明细：token · 金额（没有金额的项只列 token） */
function Parts({ node }: { node: UsageNode }) {
  const est = isEstimated(node.tokens);
  return (
    <span className="cz-ctx__usage-parts">
      {PARTS.map((p) => (
        <span key={p.key} className="cz-ctx__usage-part" data-part={p.key}>
          <i className="cz-ctx__tok-dot" style={{ background: p.color }} />
          <span className="cz-ctx__usage-part-k">{p.label}</span>
          <span className="cz-ctx__usage-part-v" title={est && node.tokens[p.key] > 0 ? EST_HINT : undefined}>
            {fmtTok(node.tokens[p.key], est)}
            {node.parts[p.cost] > 0 ? ` · ${formatUsd(node.parts[p.cost])}` : ''}
          </span>
        </span>
      ))}
    </span>
  );
}

/** 行右侧：金额 + 处理量 */
function RowValues({ node }: { node: UsageNode }) {
  const amount = amountOf(node);
  const processed = processedTokens(node.tokens);
  const est = isEstimated(node.tokens);
  return (
    <span className="cz-ctx__usage-vals">
      {amount && <span className="cz-ctx__usage-cost">{amount}</span>}
      {processed > 0 && (
        <span className="cz-ctx__usage-tok" title={est ? EST_HINT : undefined}>
          {fmtTok(processed, est)}
        </span>
      )}
    </span>
  );
}

interface TreeCtx {
  open: ReadonlySet<string>;
  toggle: (key: string) => void;
  onJumpTurn?: (turn: number) => void;
  onOpenSubagent?: (turnId: string, toolUseId: string) => void;
}

/** 主会话 / 子代理两行 */
function SideRow({ node, index, ctx, children }: { node: UsageNode; index: number; ctx: TreeCtx; children?: readonly UsageNode[] }) {
  return (
    <li className="cz-ctx__usage-side cz-ctx__tok-enter" role="treeitem" aria-level={1} data-testid={`usage-${node.key}`} style={rowStyle(index)}>
      <div className="cz-ctx__usage-side-head">
        <span className={`cz-ctx__swatch is-${node.key}`} style={node.color ? { background: node.color } : undefined} />
        <span className="cz-ctx__usage-name">
          <span className="cz-ctx__usage-label">{node.label}</span>
          {node.equivalent && <span className="cz-ctx__cost-eq">等价</span>}
        </span>
        <RowValues node={node} />
      </div>
      <TokenBar totals={node.tokens} compact />
      <Parts node={node} />
      {children && (
        <ul className="cz-ctx__usage-group" role="group">
          {children.map((n, i) => (
            <TreeNode key={n.key} node={n} index={i} level={2} ctx={ctx} />
          ))}
        </ul>
      )}
    </li>
  );
}

function TreeNode({ node, index, level, ctx }: { node: UsageNode; index: number; level: number; ctx: TreeCtx }) {
  if (node.run) return <RunRow node={node} index={index} level={level} ctx={ctx} />;
  if (node.key === 'subs:other') {
    return (
      <li className="cz-ctx__tok-enter" role="treeitem" aria-level={level} style={rowStyle(index)}>
        <div className="cz-ctx__usage-row is-other" title={OTHER_HINT}>
          <span className="cz-ctx__usage-gap" />
          <span className="cz-ctx__swatch is-other" />
          <span className="cz-ctx__usage-name">
            <span className="cz-ctx__usage-label">{node.label}</span>
          </span>
          <RowValues node={node} />
        </div>
      </li>
    );
  }
  return <BranchRow node={node} index={index} level={level} ctx={ctx} />;
}

/** 来源 / 类型行：可展开 */
function BranchRow({ node, index, level, ctx }: { node: UsageNode; index: number; level: number; ctx: TreeCtx }) {
  const id = useId();
  const ref = useRef<HTMLLIElement>(null);
  const open = ctx.open.has(node.key);
  useScrollOnOpen(ref, open);
  const kind = node.key.startsWith('src:') ? 'source' : 'type';
  return (
    <li ref={ref} className="cz-ctx__tok-enter" role="treeitem" aria-level={level} style={rowStyle(index)}>
      <button
        type="button"
        className={`cz-ctx__usage-row is-${kind}`}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => ctx.toggle(node.key)}
      >
        <Chevron open={open} size={11} />
        {kind === 'source' && <span className="cz-ctx__swatch" style={{ background: node.color }} />}
        <span className="cz-ctx__usage-name" title={node.label}>
          <span className="cz-ctx__usage-label">{node.label}</span>
          {node.equivalent && <span className="cz-ctx__cost-eq">等价</span>}
          {node.count !== undefined && <span className="cz-ctx__usage-count">×{node.count}</span>}
        </span>
        <RowValues node={node} />
      </button>
      <Reveal open={open} id={id}>
        <ul className="cz-ctx__usage-group is-nested" role="group">
          {node.children.map((n, i) => (
            <TreeNode key={n.key} node={n} index={i} level={level + 1} ctx={ctx} />
          ))}
        </ul>
      </Reveal>
    </li>
  );
}

/** 单次调用：点行打开子代理浮层（打不开时退回跳到那一轮），#n 单独跳到那一轮 */
function RunRow({ node, index, level, ctx }: { node: UsageNode; index: number; level: number; ctx: TreeCtx }) {
  const run = node.run!;
  const { onOpenSubagent, onJumpTurn } = ctx;
  const { turnId, toolUseId, turnIdx, title } = run;
  const opens = Boolean(turnId && toolUseId && onOpenSubagent);
  const jumps = turnIdx !== undefined && Boolean(onJumpTurn);
  const est = isEstimated(node.tokens);
  const processed = processedTokens(node.tokens);
  const added = addedTokens(node.tokens);
  const meta = [
    run.agentType,
    run.model && modelDisplayName(run.model),
    node.tokens.requests > 0 && `${node.tokens.requests} 次`,
    added > 0 && `新增 ${fmtTok(added, est)}`,
  ].filter(Boolean).join(' · ');

  return (
    <li className="cz-ctx__usage-run-row cz-ctx__tok-enter" role="treeitem" aria-level={level} style={rowStyle(index)}>
      <button
        type="button"
        className="cz-ctx__usage-run"
        disabled={!opens && !jumps}
        onClick={() => {
          if (opens) onOpenSubagent!(turnId!, toolUseId!);
          else if (jumps) onJumpTurn!(turnIdx!);
        }}
        title={opens ? `打开子代理：${title}` : turnIdx !== undefined ? `跳到第 ${turnIdx + 1} 轮：${title}` : title}
      >
        <span className="cz-ctx__usage-run-main">
          <span className="cz-ctx__usage-run-title">{title}</span>
          {meta && <span className="cz-ctx__usage-run-sub" title={est && added > 0 ? EST_HINT : undefined}>{meta}</span>}
        </span>
        <span className="cz-ctx__usage-run-val" title={est && !amountOf(node) && processed > 0 ? EST_HINT : undefined}>
          {amountOf(node) ?? (processed > 0 ? fmtTok(processed, est) : '')}
        </span>
      </button>
      {opens && jumps && (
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
    </li>
  );
}

function ModelRow({ row, index }: { row: UsageModelRow; index: number }) {
  const est = isEstimated(row.totals);
  const credits = row.totals.credits ?? 0;
  const name = modelDisplayName(row.model);
  return (
    <li className="cz-ctx__tok-model cz-ctx__tok-enter" data-testid="tok-model-row" style={rowStyle(index)}>
      <div className="cz-ctx__tok-model-head">
        <span className={`cz-ctx__tok-side is-${row.side}`}>{row.side === 'main' ? '主' : '子'}</span>
        <span className="cz-ctx__tok-model-name" title={row.model}>{name}</span>
        <span className="cz-ctx__tok-model-right">
          {row.processed > 0 && (
            <span title={est ? EST_HINT : undefined}>
              <CountUp className="cz-ctx__tok-model-val" value={row.processed} format={(n) => fmtTok(n, est)} play={false} />
            </span>
          )}
          {credits > 0 && <span className="cz-ctx__tok-credits">{formatCredits(credits)}</span>}
          {row.cost !== null && <span className="cz-ctx__usage-model-cost">{formatUsd(row.cost)}</span>}
        </span>
      </div>
      <div className="cz-ctx__tok-model-sub">
        <span>{row.totals.requests} 次请求</span>
        {row.hitRate !== null && <span>命中 {formatPercent(row.hitRate)}</span>}
        {row.added > 0 && <span title={est ? EST_HINT : undefined}>新增 {fmtTok(row.added, est)}</span>}
      </div>
      {row.processed > 0 && <TokenBar totals={row.totals} compact />}
      {row.processed > 0 && (
        <div className="cz-ctx__tok-parts is-dense">
          {PARTS.map((p) => (
            <span key={p.key} className="cz-ctx__tok-part">
              <i className="cz-ctx__tok-dot" style={{ background: p.color }} />
              <span className="cz-ctx__tok-part-k">{p.label}</span>
              <span className="cz-ctx__tok-part-v" title={est && row.totals[p.key] > 0 ? EST_HINT : undefined}>
                {fmtTok(row.totals[p.key], est)}
              </span>
            </span>
          ))}
        </div>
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
}: UsageSectionProps) {
  const [prefs, setPrefs] = useState(readPrefs);
  const [openNodes, setOpenNodes] = useState<ReadonlySet<string>>(() => new Set());
  const { view } = prefs;
  const update = (next: { open: boolean; view: View }) => {
    setPrefs(next);
    writePrefs(next);
  };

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

  const c = tree.cost;
  const title =
    !c.mixedBilling && billing === 'subscription'
      ? '用量与花费（等价 API 价格）'
      : !c.mixedBilling && billing === 'thirdParty'
        ? '用量与花费（按官方价估算）'
        : '用量与花费';

  const treeShown = !tree.empty && view === 'tree' && prefs.open;
  const treeId = useId();
  const mainRef = useRef<HTMLDivElement>(null);
  useScrollOnOpen(mainRef, treeShown);

  const totals = tree.total.tokens;
  const est = isEstimated(totals);
  const hitRate = hitRateOf(totals);
  const lastTurn = c.turns[c.turns.length - 1];
  const thisTurn = lastTurn ? costTotal(lastTurn.main) + costTotal(lastTurn.sub) : 0;
  const stats = [
    lastTurn && `本轮 ${formatUsd(thisTurn)}`,
    c.requests > 0 && `每次请求均 ${formatUsd(c.total / c.requests)}`,
    c.saved > 0 && `缓存已省 ${formatUsd(c.saved)}`,
    totals.requests > 0 && `${totals.requests} 次请求`,
    hitRate !== null && `命中 ${formatPercent(hitRate)}`,
  ].filter(Boolean);

  const hasUncachedSubs = (turns ?? []).some((t) => t.subagents.some((r) => !r.cache?.length));
  const other = costTotal(c.other);
  const infoTips: string[] = [];
  if (c.credits > 0) {
    infoTips.push(`Kiro CLI 委派 ${c.creditRequests} 轮共用 ${formatCredits(c.credits)}，按 Kiro 月额度计，不折算成美元、不计入合计`);
  }
  if (hasUncachedSubs && subs == null) infoTips.push('子代理的花费还在读取，暂未计入');
  if (other > 0) infoTips.push(`其中 ${formatUsd(other)} 来自不属于某一轮的子代理（如压缩摘要），只计入合计`);
  if (c.mixedBilling) infoTips.push('订阅账号部分按等价 API 价格计');

  const notes: { key: string; text: string; warn?: boolean }[] = [];
  if (mismatches.length > 0) {
    const m = mismatches[0]!;
    notes.push({
      key: 'stale',
      warn: true,
      text: `价格表可能过期：${m.model} 按价格表算 ${formatUsd(m.ours)}，CLI 报告 ${formatUsd(m.cli)}${mismatches.length > 1 ? `（另有 ${mismatches.length - 1} 个模型对不上）` : ''}`,
    });
  }
  if (c.unpriced > 0) {
    notes.push({ key: 'unpriced', warn: true, text: `${c.unpriced} 次请求的模型不在价格表里（${c.unpricedModels.join('、')}），没有计入` });
  }
  notes.push({
    key: 'src',
    text:
      table.source === 'official' && table.fetchedAt !== null
        ? `价格来自 Anthropic 官方价格页，${formatWhen(table.fetchedAt)} 更新`
        : '价格来自内置价格表（暂时取不到官方最新价）',
  });

  const treeCtx: TreeCtx = {
    open: openNodes,
    toggle: (key) =>
      setOpenNodes((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      }),
    onJumpTurn,
    onOpenSubagent,
  };

  const processed = processedTokens(totals);
  const added = addedTokens(totals);

  return (
    <section className="cz-ctx__section cz-ctx__usage cz-ctx__cost" aria-label={title}>
      <div className="cz-ctx__cost-top">
        <div className="cz-ctx__cost-title">
          <h3 className="cz-ctx__sub">{title}</h3>
          {infoTips.length > 0 && (
            <span
              className="cz-ctx__info-tip"
              title={infoTips.join('\n')}
              aria-label={infoTips.join('；')}
              tabIndex={0}
            >
              <Icon name="info" size={12} />
            </span>
          )}
        </div>
        {!tree.empty && (
          <div className="cz-ctx__cost-seg" role="tablist" aria-label="用量与花费视图">
            <LiquidCapsule activeKey={view} selector=".cz-ctx__cost-opt.is-active" axis="x" />
            {VIEWS.map((v) => (
              <button
                key={v.key}
                type="button"
                role="tab"
                aria-selected={view === v.key}
                className={`cz-ctx__cost-opt${view === v.key ? ' is-active' : ''}`}
                onClick={() => update({ ...prefs, view: v.key })}
              >
                {v.label}
              </button>
            ))}
          </div>
        )}
      </div>

      {tree.empty ? (
        <div className="cz-ctx__cache-empty">发送消息后，这里显示这个会话花了多少钱</div>
      ) : (
        <>
          <div ref={mainRef} className="cz-ctx__usage-main">
            {/* 在模型视图里点整体卡片：回到层级视图并展开 */}
            <button
              type="button"
              className="cz-ctx__usage-sum"
              aria-expanded={treeShown}
              aria-controls={treeShown ? treeId : undefined}
              onClick={() => update({ view: 'tree', open: !treeShown })}
            >
              <span className="cz-ctx__usage-sum-head">
                <span className="cz-ctx__usage-sum-money">
                  <CountUp className="cz-ctx__cache-now" testId="cost-total" value={c.total} format={formatUsd} play={intro} duration={1000} delay={240} />
                  <span className="cz-ctx__cache-sub">整个会话</span>
                </span>
                <span className="cz-ctx__usage-sum-right">
                  <span className="cz-ctx__usage-sum-nums">
                    <span title={est && processed > 0 ? `处理量 = 读缓存 + 写缓存 + 未命中 + 输出\n${EST_HINT}` : '处理量 = 读缓存 + 写缓存 + 未命中 + 输出'}>
                      <CountUp
                        className="cz-ctx__usage-sum-proc"
                        testId="usage-processed"
                        value={processed}
                        format={(n) => fmtTok(n, est)}
                        play={intro}
                        duration={1000}
                        delay={240}
                      />
                    </span>
                    <span
                      className="cz-ctx__usage-sum-added"
                      title={est && added > 0 ? `新增量 = 未命中 + 写缓存 + 输出\n${EST_HINT}` : '新增量 = 未命中 + 写缓存 + 输出'}
                    >
                      新增 {fmtTok(added, est)}
                    </span>
                  </span>
                  <Chevron open={treeShown} size={12} />
                </span>
              </span>
              <TokenBar totals={totals} />
              <Parts node={tree.total} />
              {stats.length > 0 && (
                <span className="cz-ctx__cost-stats">
                  {stats.map((t, i) => (
                    <Fragment key={i}>
                      {i > 0 && ' · '}
                      <span className="cz-ctx__cost-stat">{t}</span>
                    </Fragment>
                  ))}
                </span>
              )}
            </button>
            {view === 'tree' && (
              <Reveal key="tree" open={treeShown} id={treeId}>
                <ul className="cz-ctx__usage-tree" role="tree" aria-label="用量层级">
                  <SideRow node={tree.main} index={0} ctx={treeCtx} />
                  {tree.subs.children.length > 0 && <SideRow node={tree.subs} index={1} ctx={treeCtx} children={tree.subs.children} />}
                </ul>
              </Reveal>
            )}
          </div>

          {view === 'models' && (
            <ul key="models" className="cz-ctx__tok-list" data-testid="tok-models">
              {tree.models.map((row, i) => (
                <ModelRow key={`${row.side}:${row.model}`} row={row} index={i} />
              ))}
            </ul>
          )}

          <CostChart turns={c.turns} flow={turns} compactions={compactions} intro={intro} onJump={onJumpTurn} />
        </>
      )}
      {notes.map((n) => (
        <p key={n.key} className={`cz-ctx__note${n.warn ? ' is-warn' : ''}`}>
          {n.text}
        </p>
      ))}
    </section>
  );
}
