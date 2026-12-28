// 一轮回复：状态行 + 展开区 + 模型文字（子代理 / 技能 / MCP 面板移至会话流末尾的 SessionDock 展示）。
// 状态行只由模型最近一次「输出」决定，委派子代理与文字同等对待、谁新显示谁（见 format.ts 的 getStatusLine）：
//   没有输出 → 星轨 + 「正在理解问题」；
//   有输出 → 神经脉冲 + 最近一段文本或「委派子代理：…」（单行省略号）；
//   结束 → 完成 / 中断 / 出错图标 + 「已完成 · 14:32 · 共 N 步 · 用时 18 秒」。
// 整行可点击展开；展开后状态行吸顶，点击吸顶的行收起并滚回原位。工具行只在展开区出现。
// 状态行下方只放交付：执行中不显示任何正文（过程全部在状态行与展开区里），回合结束才出现最终答复（见 getLiveText）。
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { Turn } from '@cosyee/shared';
import { AnswerActions } from './AnswerActions';
import type { InlineDivider } from './dividers';
import { FlowDivider } from './FlowDivider';
import { Markdown } from './Markdown';
import { NeuralIcon } from './NeuralIcon';
import { PlanHandoffNote, turnPlanHandoffs } from './PlanHandoffNote';
import { DoneIcon, ErrorIcon, OrbitIcon, StoppedIcon, WaitingIcon } from './StatusIcons';
import { REVEAL_PROMPT } from './replyAnchor';
import { StepView } from './Steps';
import { useContext } from 'react';
import { BrowserCardView } from './BrowserCard';
import { BrowserCardContext, TurnCardsContext, TurnVaultCardsContext, VaultCardContext } from './browserCardContext';
import { VaultCardView } from './VaultCard';
import { useFlowMeta } from './flowContext';
import { useActivitySummary } from '../../core/activitySummary';
import { collectActivity, mergeActivitySummary } from './sessionActivity';
import { getLiveText, getStatusLine, isTurnActive, type StatusLine } from './format';
import { isPromptToolStep, PromptBlock, resolvePromptStep } from '../prompt/PromptBlock';
import './flow.css';
import './status.css';

export { SUBAGENT_TITLE_CLASS } from './SubagentList';

const STATUS_SIZE = 20;

function statusIcon(status: StatusLine): ReactNode {
  const className = 'cz-flow__status-icon';
  switch (status.kind) {
    case 'active':
      if (status.phase === 'waiting') return <WaitingIcon size={STATUS_SIZE} className={className} />;
      return status.phase === 'text' ? (
        <NeuralIcon size={STATUS_SIZE} className={className} />
      ) : (
        <OrbitIcon size={STATUS_SIZE} className={className} />
      );
    case 'done':
      return <DoneIcon size={STATUS_SIZE} className={className} />;
    case 'interrupted':
      return <StoppedIcon size={STATUS_SIZE} className={className} />;
    case 'error':
      return <ErrorIcon size={STATUS_SIZE} className={className} />;
  }
}

// 主短语文字特效（status.css）：理解中三色流光；有文本时青色流光；等待后台琥珀紫流光；完成 / 出错上色；中断变淡
function statusTextClass(status: StatusLine): string {
  switch (status.kind) {
    case 'active':
      if (status.phase === 'waiting') return 'cz-st cz-st-waiting';
      return status.phase === 'text' ? 'cz-st cz-st-tool' : 'cz-st cz-st-thinking';
    case 'done':
      return 'cz-st cz-st-done';
    case 'interrupted':
      return 'cz-st cz-st-stopped';
    case 'error':
      return 'cz-st cz-st-error';
  }
}

/** 进行中每秒刷新一次的当前时间；结束后停表 */
function useTicker(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active]);
  return now;
}

/** 状态行。单独成组件：每秒的计时只重渲染这一行，不碰下方的 Markdown */
const StatusRow = memo(function StatusRow({
  turn,
  expandable,
  open,
  onToggle,
  rowRef,
  compacts,
}: {
  turn: Turn;
  expandable: boolean;
  open: boolean;
  onToggle: () => void;
  rowRef: RefObject<HTMLElement>;
  /** 这一轮中途的上下文压缩次数（分隔线只在展开时显示，这里给个计数） */
  compacts: number;
}) {
  const active = isTurnActive(turn);
  const now = useTicker(active);
  const { sessionId, delegates } = useFlowMeta();
  const summary = useActivitySummary(active ? sessionId : null);
  const runs = useMemo(() => {
    if (!active || !turn.subagents.some(r => r.delegate)) return turn.subagents;
    const ids = new Set(turn.subagents.map(r => r.toolUseId));
    const local = collectActivity([turn], []);
    return mergeActivitySummary(local, [turn], summary && { ...summary, subagents: summary.subagents.filter(s => ids.has(s.toolUseId)) },
      { delegates, mcpServers: [], turnOffset: 0 }).runs.map(r => r.run);
  }, [active, turn, summary, delegates]);
  const line = getStatusLine(turn, now, runs);
  const status = compacts > 0 ? { ...line, meta: [line.meta, `压缩 ${compacts} 次`].filter(Boolean).join(' · ') } : line;
  const content = (
    <>
      {statusIcon(status)}
      <span className="cz-flow__status-text" title={status.title}>
        <span className={`${statusTextClass(status)} cz-flow__status-main`}>{status.text}</span>
        {status.meta && <span className="cz-st-meta">{` · ${status.meta}`}</span>}
      </span>
    </>
  );
  if (!expandable) {
    return (
      <div ref={rowRef as RefObject<HTMLDivElement>} className="cz-flow__status" data-static="">
        {content}
      </div>
    );
  }
  return (
    <button
      ref={rowRef as RefObject<HTMLButtonElement>}
      type="button"
      className={`cz-flow__status${open ? ' is-open' : ''}`}
      aria-expanded={open}
      onClick={onToggle}
    >
      {content}
    </button>
  );
});

function TurnBrowserCards({ turnId }: { turnId: string }) {
  const actions = useContext(BrowserCardContext);
  const cards = useContext(TurnCardsContext).get(turnId);
  return actions && cards?.map((card) => <BrowserCardView key={card.id} card={card} {...actions} />);
}

function TurnVaultCards({ turnId }: { turnId: string }) {
  const actions = useContext(VaultCardContext);
  const cards = useContext(TurnVaultCardsContext).get(turnId);
  return actions && cards?.map((card) => <VaultCardView key={card.id} card={card} {...actions} />);
}

export interface TurnViewProps {
  turn: Turn;
  /** 轮中途发生的模型切换 / 上下文压缩：展开时插在对应步骤之间；收起时模型切换排在状态行与答复之间，压缩只在状态行计数 */
  dividers?: readonly InlineDivider[];
  /** 从这条回复之后分支：stay=true 表示分支完留在当前会话 */
  onForkAfter?: (stay: boolean) => void;
  /** 是否会话里的最后一轮（已处理的意图/计划块：最后一轮默认展开，非最后一轮默认折叠） */
  isLast?: boolean;
}

const NO_DIVIDERS: readonly InlineDivider[] = [];

export const TurnView = memo(function TurnView({ turn, dividers = NO_DIVIDERS, onForkAfter, isLast = true }: TurnViewProps) {
  const { focusTool, planHandoffs, planBrief, pendingPrompts } = useFlowMeta();
  const promptSteps = useMemo(() => turn.steps.filter(isPromptToolStep), [turn.steps]);
  const hasPendingPrompt = useMemo(
    () => !!pendingPrompts?.size && promptSteps.some((s) => pendingPrompts.has(s.id)),
    [pendingPrompts, promptSteps],
  );
  const [expanded, setExpanded] = useState(() => hasPendingPrompt);
  // 每次跳转产生新对象，允许手动折叠后再次跳到同一张卡。
  const [reveal, setReveal] = useState<{ id: string } | null>(null);
  // 回合收起时，意图/计划块在原地展开（不展开整轮：整轮展开会插入全部步骤，贴底把视口带到最新执行点）
  const [openPrompts, setOpenPrompts] = useState<ReadonlySet<string>>(() => new Set());
  const togglePrompt = (id: string) => {
    const next = new Set(openPrompts);
    if (next.has(id)) {
      next.delete(id);
      if (reveal?.id === id) setReveal(null);
    } else {
      next.add(id);
      // 之后再展开整轮时，这块在展开区里也保持展开
      setReveal({ id });
    }
    setOpenPrompts(next);
  };
  const handoffs = useMemo(() => turnPlanHandoffs(turn, planHandoffs), [turn, planHandoffs]);
  const rootRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || !promptSteps.length) return;
    const revealPrompt = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      if (!promptSteps.some((step) => step.id === id)) return;
      setExpanded(true);
      setReveal({ id });
    };
    root.addEventListener(REVEAL_PROMPT, revealPrompt);
    return () => root.removeEventListener(REVEAL_PROMPT, revealPrompt);
  }, [promptSteps]);
  const rowRef = useRef<HTMLElement>(null);
  const active = isTurnActive(turn);
  const expandable = turn.steps.length > 0;
  useEffect(() => {
    if (!focusTool) return;
    if (turn.steps.some((s) => s.kind === 'tool' && s.id === focusTool.id)) {
      setExpanded(true);
    }
  }, [focusTool, turn.steps]);
  useEffect(() => {
    if (hasPendingPrompt) setExpanded(true);
  }, [hasPendingPrompt]);
  const open = expandable && expanded;
  const openRef = useRef(open);
  openRef.current = open;
  // 收起时首行若已被顶出视口（吸顶状态），收起后要把它滚回视口
  const scrollBack = useRef(false);
  const toggle = useCallback(() => {
    if (openRef.current) {
      const turnEl = rootRef.current;
      const sc = turnEl?.closest('.cz-flow__scroll');
      if (turnEl && sc && turnEl.getBoundingClientRect().top < sc.getBoundingClientRect().top - 1) {
        scrollBack.current = true;
      }
    }
    setExpanded((v) => !v);
  }, []);
  useLayoutEffect(() => {
    if (open || !scrollBack.current) return;
    scrollBack.current = false;
    // 瞬时滚动：内容刚收缩，平滑滚动会与自动贴底互相抢滚动条
    rowRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'auto' });
  }, [open]);

  // 交付文字：执行中为空，回合结束才出现（见 getLiveText）
  const delivered = getLiveText(turn, open);
  const streamingText = turn.answer.trim() ? turn.answer : '';
  const compacts = dividers.reduce((n, d) => (d.item.kind === 'compact' ? n + 1 : n), 0);

  return (
    <div ref={rootRef} className={`cz-flow__turn is-${turn.status}`}>
      <StatusRow turn={turn} expandable={expandable} open={open} onToggle={toggle} rowRef={rowRef} compacts={compacts} />

      {open ? (
        <div className="cz-flow__steps">
          {turn.steps.map((s, i) => (
            <Fragment key={s.kind === 'tool' ? s.id : i}>
              {dividers.map((d) => (d.at === i ? <FlowDivider key={d.item.key} item={d.item} /> : null))}
              <StepView step={s} turnActive={active} isLastTurn={isLast} reveal={s.kind === 'tool' && reveal?.id === s.id ? reveal : null} />
            </Fragment>
          ))}
          {dividers.map((d) => (d.at >= turn.steps.length ? <FlowDivider key={d.item.key} item={d.item} /> : null))}
          {/* 执行中正在写的那段文字还在 answer 里（后面跟了工具才会并入 steps），状态行已在显示它，展开区也要列出 */}
          {active && streamingText && <StepView step={{ kind: 'text', text: streamingText }} turnActive />}
        </div>
      ) : (
        dividers.map((d) => (d.item.kind === 'compact' ? null : <FlowDivider key={d.item.key} item={d.item} />))
      )}

      {!open && promptSteps.map((s) => {
        const resolved = resolvePromptStep(s, { pendingPrompts, planHandoffs, planBrief, turnActive: active });
        return (
          <PromptBlock
            key={s.id}
            kind={resolved.kind}
            status={resolved.status}
            text={resolved.text}
            note={resolved.note}
            planFilePath={resolved.planFilePath}
            folded={!openPrompts.has(s.id)}
            onToggle={() => togglePrompt(s.id)}
            toolUseId={s.id}
            promptId={resolved.pendingPrompt?.id}
          />
        );
      })}

      {handoffs.map((h) => (
        <PlanHandoffNote key={h.toolUseId} to={h.to} />
      ))}

      <TurnBrowserCards turnId={turn.id} />
      <TurnVaultCards turnId={turn.id} />
      {delivered && <Markdown text={delivered} className="cz-flow__answer" />}
      {delivered && !active && <AnswerActions turnId={turn.id} text={delivered} onFork={onForkAfter} />}
    </div>
  );
});
