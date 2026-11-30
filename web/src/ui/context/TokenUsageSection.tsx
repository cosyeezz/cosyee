// 上下文面板的「Token 用量」一节（位于花费上方）：
// - 总览：主会话、子代理、合计三行，每行展示大字处理量（四项之和）、旁边小字新增量（未命中+写缓存+输出）、四色占比条与四项明细；
// - 按模型：每个模型一行（区分主/子标签），列出请求数、四项与命中率；
// - 按子代理：按 agentType/source 分组，可展开看每次调用（Reveal 220ms），点击跳转到对应轮次或打开子代理浮层；
// - estimated > 0 的数字前加「≈」；credits 单独显示「N credits」，不计入 token 合计。
import { useMemo, useState, type CSSProperties } from 'react';
import type { CachePoint, SessionUsage, SubagentConfig, SubagentCost, TokenTotals, Turn } from '@cosyee/shared';
import { prettyModel } from '../flow/format';
import { CountUp } from '../motion/CountUp';
import { LiquidCapsule } from '../motion/LiquidCapsule';
import { formatCredits } from './cost';
import { Chevron, Reveal } from './Fold';
import { formatPercent, formatTokens } from './formatTokens';
import {
  addedTokens,
  computeTokenUsage,
  hitRateOf,
  processedTokens,
  type ModelUsageRow,
  type SubagentUsageGroup,
  type SubagentUsageRun,
} from './tokenUsage';

export interface TokenUsageSectionProps {
  snapshot?: SessionUsage | null;
  points?: readonly CachePoint[];
  turns?: readonly Turn[];
  subs?: readonly SubagentCost[] | null;
  subagents?: SubagentConfig | null;
  fallbackModel?: string;
  intro?: boolean;
  onJumpTurn?: (turn: number) => void;
  onOpenSubagent?: (turnId: string, toolUseId: string) => void;
}

type TokenTab = 'overview' | 'models' | 'subs';

const PARTS: readonly { key: 'input' | 'create' | 'read' | 'output'; label: string; color: string }[] = [
  { key: 'read', label: '读缓存', color: 'var(--cz-ctx-cc-read)' },
  { key: 'create', label: '写缓存', color: 'var(--cz-ctx-cc-create)' },
  { key: 'input', label: '未命中', color: 'var(--cz-ctx-cc-input)' },
  { key: 'output', label: '输出', color: 'var(--cz-ctx-cc-output)' },
];

const fmtTok = (n: number, est: boolean) => `${est && n > 0 ? '≈' : ''}${formatTokens(n)}`;

function modelDisplayName(id: string): string {
  if (!id || id === 'unknown') return '未知模型';
  return prettyModel(id) || id;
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
    <div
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
    </div>
  );
}

function OverviewRow({
  label,
  totals,
  intro,
  delay,
  primary = false,
  testId,
}: {
  label: string;
  totals: TokenTotals;
  intro: boolean;
  delay: number;
  primary?: boolean;
  testId: string;
}) {
  const est = (totals.estimated ?? 0) > 0;
  const processed = processedTokens(totals);
  const added = addedTokens(totals);
  const credits = totals.credits ?? 0;
  const rate = hitRateOf(totals);
  const isZero = processed === 0 && credits === 0;

  return (
    <div className={`cz-ctx__tok-row${primary ? ' is-total' : ''}${isZero ? ' is-zero' : ''}`} data-testid={testId}>
      <div className="cz-ctx__tok-row-head">
        <span className="cz-ctx__tok-label">{label}</span>
        <span className="cz-ctx__tok-nums">
          <CountUp
            className="cz-ctx__tok-proc"
            value={processed}
            format={(n) => fmtTok(n, est)}
            play={intro}
            duration={1000}
            delay={delay}
          />
          <span className="cz-ctx__tok-added" title="新增量 = 未命中 + 写缓存 + 输出">
            新增 <CountUp value={added} format={(n) => fmtTok(n, est)} play={intro} duration={1000} delay={delay + 40} />
          </span>
        </span>
      </div>
      <TokenBar totals={totals} />
      <div className="cz-ctx__tok-parts">
        {PARTS.map((p) => (
          <span key={p.key} className="cz-ctx__tok-part">
            <i className="cz-ctx__tok-dot" style={{ background: p.color }} />
            <span className="cz-ctx__tok-part-k">{p.label}</span>
            <CountUp
              className="cz-ctx__tok-part-v"
              value={totals[p.key]}
              format={(n) => fmtTok(n, est)}
              play={intro}
              duration={900}
              delay={delay + 60}
            />
          </span>
        ))}
      </div>
      {(credits > 0 || rate !== null) && (
        <div className="cz-ctx__tok-meta">
          {totals.requests > 0 && <span>{totals.requests} 次请求</span>}
          {rate !== null && <span>命中 {formatPercent(rate)}</span>}
          {credits > 0 && <span className="cz-ctx__tok-credits">{formatCredits(credits)}</span>}
        </div>
      )}
    </div>
  );
}

function ModelRow({ row, index }: { row: ModelUsageRow; index: number }) {
  const est = (row.totals.estimated ?? 0) > 0;
  const credits = row.totals.credits ?? 0;
  const name = modelDisplayName(row.model);
  return (
    <li
      className="cz-ctx__tok-model cz-ctx__tok-enter"
      data-testid="tok-model-row"
      style={{ '--row-i': Math.min(index, 7) } as CSSProperties}
    >
      <div className="cz-ctx__tok-model-head">
        <span className={`cz-ctx__tok-side is-${row.side}`}>{row.side === 'main' ? '主' : '子'}</span>
        <span className="cz-ctx__tok-model-name" title={row.model}>{name}</span>
        <span className="cz-ctx__tok-model-right">
          {row.processed > 0 && (
            <CountUp className="cz-ctx__tok-model-val" value={row.processed} format={(n) => fmtTok(n, est)} play={false} />
          )}
          {credits > 0 && <span className="cz-ctx__tok-credits">{formatCredits(credits)}</span>}
        </span>
      </div>
      <div className="cz-ctx__tok-model-sub">
        <span>{row.totals.requests} 次请求</span>
        {row.hitRate !== null && <span>命中 {formatPercent(row.hitRate)}</span>}
        {row.added > 0 && <span>新增 {fmtTok(row.added, est)}</span>}
      </div>
      {row.processed > 0 && <TokenBar totals={row.totals} compact />}
      {row.processed > 0 && (
        <div className="cz-ctx__tok-parts is-dense">
          {PARTS.map((p) => (
            <span key={p.key} className="cz-ctx__tok-part">
              <i className="cz-ctx__tok-dot" style={{ background: p.color }} />
              <span className="cz-ctx__tok-part-k">{p.label}</span>
              <span className="cz-ctx__tok-part-v">{fmtTok(row.totals[p.key], est)}</span>
            </span>
          ))}
        </div>
      )}
    </li>
  );
}

function SubagentGroupRow({
  group,
  index,
  open,
  onToggle,
  onJumpTurn,
  onOpenSubagent,
}: {
  group: SubagentUsageGroup;
  index: number;
  open: boolean;
  onToggle: () => void;
  onJumpTurn?: (turn: number) => void;
  onOpenSubagent?: (turnId: string, toolUseId: string) => void;
}) {
  const est = (group.totals.estimated ?? 0) > 0;
  const credits = group.totals.credits ?? 0;

  const triggerRun = (r: SubagentUsageRun) => {
    if (r.turnId && r.toolUseId && onOpenSubagent) onOpenSubagent(r.turnId, r.toolUseId);
    else if (r.turnIdx !== undefined && onJumpTurn) onJumpTurn(r.turnIdx);
  };

  return (
    <li
      className="cz-ctx__tok-sub cz-ctx__tok-enter"
      data-testid="tok-sub-group"
      style={{ '--row-i': Math.min(index, 7) } as CSSProperties}
    >
      <button
        type="button"
        className="cz-ctx__tok-sub-head"
        aria-expanded={open}
        onClick={onToggle}
      >
        <Chevron open={open} size={11} />
        <span className="cz-ctx__swatch" style={{ background: group.sourceColor }} />
        <span className="cz-ctx__tok-sub-name" title={`${group.agentType} · ${group.sourceLabel}`}>
          <span className="cz-ctx__tok-sub-type">{group.agentType}</span>
          <span className="cz-ctx__tok-sub-src">{group.sourceLabel}</span>
          {group.count > 1 && <span className="cz-ctx__tok-sub-cnt">×{group.count}</span>}
        </span>
        <span className="cz-ctx__tok-model-right">
          {group.processed > 0 && (
            <CountUp className="cz-ctx__tok-model-val" value={group.processed} format={(n) => fmtTok(n, est)} play={false} />
          )}
          {credits > 0 && <span className="cz-ctx__tok-credits">{formatCredits(credits)}</span>}
        </span>
      </button>
      <Reveal open={open}>
        <div className="cz-ctx__tok-sub-body">
          {group.processed > 0 && <TokenBar totals={group.totals} compact />}
          <div className="cz-ctx__tok-runs">
            {group.runs.map((r, i) => {
              const rEst = (r.totals.estimated ?? 0) > 0;
              const rCredits = r.totals.credits ?? 0;
              const canOpen = Boolean((r.turnId && r.toolUseId && onOpenSubagent) || (r.turnIdx !== undefined && onJumpTurn));
              const canJumpSeparate = Boolean(r.turnId && r.toolUseId && onOpenSubagent && r.turnIdx !== undefined && onJumpTurn);
              return (
                <div key={r.toolUseId ?? `${group.key}-${i}`} className="cz-ctx__tok-run-row">
                  <button
                    type="button"
                    className="cz-ctx__tok-run"
                    disabled={!canOpen}
                    onClick={() => triggerRun(r)}
                    title={
                      r.turnId && r.toolUseId && onOpenSubagent
                        ? `打开子代理：${r.title}`
                        : r.turnIdx !== undefined
                          ? `跳到第 ${r.turnIdx + 1} 轮：${r.title}`
                          : r.title
                    }
                  >
                    <span className="cz-ctx__tok-run-main">
                      <span className="cz-ctx__tok-run-title">{r.title}</span>
                      <span className="cz-ctx__tok-run-sub">
                        {r.model ? modelDisplayName(r.model) : ''}
                        {r.model && r.totals.requests > 0 ? ' · ' : ''}
                        {r.totals.requests > 0 ? `${r.totals.requests} 次` : ''}
                        {r.added > 0 ? ` · 新增 ${fmtTok(r.added, rEst)}` : ''}
                      </span>
                    </span>
                    <span className="cz-ctx__tok-run-val">
                      {r.processed > 0 ? fmtTok(r.processed, rEst) : rCredits > 0 ? formatCredits(rCredits) : '0'}
                    </span>
                  </button>
                  {canJumpSeparate && (
                    <button
                      type="button"
                      className="cz-ctx__tok-jump"
                      onClick={() => onJumpTurn!(r.turnIdx!)}
                      title={`跳到第 ${r.turnIdx! + 1} 轮`}
                      aria-label={`跳到第 ${r.turnIdx! + 1} 轮`}
                    >
                      #{r.turnIdx! + 1}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </Reveal>
    </li>
  );
}

export function TokenUsageSection({
  snapshot,
  points,
  turns,
  subs,
  subagents,
  fallbackModel,
  intro = false,
  onJumpTurn,
  onOpenSubagent,
}: TokenUsageSectionProps) {
  const [tab, setTab] = useState<TokenTab>('overview');
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(() => new Set());

  const data = useMemo(
    () => computeTokenUsage({ snapshot, points, turns, subs, subagents, fallbackModel }),
    [snapshot, points, turns, subs, subagents, fallbackModel],
  );

  const hasSubs = data.bySubagent.length > 0;
  const activeTab: TokenTab = tab === 'subs' && !hasSubs ? 'overview' : tab;

  const toggleGroup = (key: string) => {
    setOpenGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <section className="cz-ctx__section cz-ctx__tok" aria-label="Token 用量">
      <div className="cz-ctx__cost-top">
        <h3 className="cz-ctx__sub">Token 用量</h3>
        {!data.empty && (
          <div className={`cz-ctx__cost-seg cz-ctx__tok-seg-tabs${hasSubs ? ' is-three' : ''}`} role="tablist" aria-label="Token 用量维度">
            <LiquidCapsule activeKey={activeTab} selector=".cz-ctx__cost-opt.is-active" axis="x" />
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'overview'}
              className={`cz-ctx__cost-opt${activeTab === 'overview' ? ' is-active' : ''}`}
              onClick={() => setTab('overview')}
            >
              总览
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'models'}
              className={`cz-ctx__cost-opt${activeTab === 'models' ? ' is-active' : ''}`}
              onClick={() => setTab('models')}
            >
              模型
            </button>
            {hasSubs && (
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'subs'}
                className={`cz-ctx__cost-opt${activeTab === 'subs' ? ' is-active' : ''}`}
                onClick={() => setTab('subs')}
              >
                子代理
              </button>
            )}
          </div>
        )}
      </div>

      {data.empty ? (
        <div className="cz-ctx__cache-empty">发送消息后，这里显示本会话的 token 消耗明细</div>
      ) : activeTab === 'overview' ? (
        <div className="cz-ctx__tok-overview" data-testid="tok-overview">
          <OverviewRow label="主会话" totals={data.main} intro={intro} delay={160} testId="tok-row-main" />
          <OverviewRow label="子代理" totals={data.subs} intro={intro} delay={220} testId="tok-row-sub" />
          <OverviewRow label="合计" totals={data.total} intro={intro} delay={280} primary testId="tok-row-total" />
          {(data.total.estimated ?? 0) > 0 && (
            <p className="cz-ctx__note">带「≈」的数值包含按本轮合计估算的请求。</p>
          )}
        </div>
      ) : activeTab === 'models' ? (
        <ul className="cz-ctx__tok-list" data-testid="tok-models">
          {data.models.map((row, idx) => (
            <ModelRow key={`${row.side}:${row.model}`} row={row} index={idx} />
          ))}
        </ul>
      ) : (
        <ul className="cz-ctx__tok-list" data-testid="tok-subs">
          {data.bySubagent.map((g, idx) => (
            <SubagentGroupRow
              key={g.key}
              group={g}
              index={idx}
              open={openGroups.has(g.key)}
              onToggle={() => toggleGroup(g.key)}
              onJumpTurn={onJumpTurn}
              onOpenSubagent={onOpenSubagent}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
