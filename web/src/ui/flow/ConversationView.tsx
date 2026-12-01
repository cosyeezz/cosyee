// 会话流：滚动容器 + 每轮（用户气泡 + TurnView），新内容到底时自动贴底。
// 未交付就被插话接上的几轮合成一组，只显示一个状态行，见 mergeSteer.ts。
// 本地命令（/compact、/model 等 CLI 自己处理、不产生模型回复的输入）整轮不渲染，见 isHiddenTurn。
import { Fragment, memo, useCallback, useLayoutEffect, useMemo, useRef, type CSSProperties, type ReactNode } from 'react';
import type { ReplyMap, ReplySource, SessionMeta, StopInfo, Turn } from '@cosyee/shared';
import type { QuoteReply } from '../../core/quote';
import { canAnimate } from '../motion/reduced';
import { buildDividers, placeDividers, type InlineDivider } from './dividers';
import { FlowDivider } from './FlowDivider';
import { compactTurnLabel, isActiveCompactTurn, isHiddenTurn, shouldShowStop } from './format';
import { groupSteered, type TurnGroup } from './mergeSteer';
import { setFlowZoom, useFlowZoomControls } from './flowZoom';
import { ReplyMarks, type ReplyMarksHandle } from './ReplyMarks';
import { ScrollNav } from './ScrollNav';
import { SelectionToolbar, type SelectionSource } from './SelectionToolbar';
import { StopNotice } from './StopNotice';
import { TurnView } from './TurnView';
import { UserMessage } from './UserMessage';
import { useStickToBottom } from './useStickToBottom';
import './flow.css';

export interface ConversationViewProps {
  turns: Turn[];
  /** 会话元信息（含模型记录与上下文压缩标记）；不传则不显示居中分隔提示 */
  meta?: SessionMeta;
  /** 在答复里选中文字后点「回复」：quote 是选中的文字，reply 是弹层里输入的内容，source 是原文定位。不传则不出现选中浮条 */
  onReply?: (quote: string, reply: string, source?: SelectionSource) => void;
  /** 已发出的回复关系（回复消息 id → 原文定位列表） */
  replies?: ReplyMap;
  /** 当前草稿里的引用卡片（用于在原答复中显示草稿态高亮与页边图标） */
  draftQuotes?: readonly QuoteReply[];
  /** 点击草稿态页边图标：聚焦 Composer 里对应的引用卡片 */
  onFocusDraftQuote?: (index: number) => void;
  /** 点击已发出页边图标：跳到回复消息所在轮 */
  onJumpReply?: (replyMsgId: string) => void;
  /** 会话标识，变化时关闭选中浮条 */
  sessionKey?: string | null;
  /** 挂载时为 true：从加载骨架过渡过来，视口里的内容自上而下逐块浮现（只在挂载那一刻读取） */
  reveal?: boolean;
  /** 用户气泡的「分支」：targetId 是这条用户消息的 id，stay=true 表示分支完留在当前会话。不传则不显示分支按钮 */
  onFork?: (targetId: string, stay: boolean) => void;
  /** 助手回复下方的「分支」：targetId 是下一组用户消息的 id，省略表示复制整份记录，stay=true 表示分支完留在当前会话 */
  onForkAfter?: (targetId: string | undefined, stay: boolean) => void;
  /** 渲染在内容列末尾的附加区域（不传则不渲染） */
  footer?: ReactNode;
  /** 会话因错误 / 服务重启停止与自动重试状态 */
  stop?: StopInfo | null;
  /** 立即重试一次 */
  onRetryNow?: () => void;
  /** 取消自动重试 */
  onRetryCancel?: () => void;
}

/** 逐块浮现：每块间隔 60ms，淡入并上移 8px */
const REVEAL_STEP = 60;
const REVEAL_MAX = 12;
const REVEAL_BLOCKS = ':scope > .cz-flow__item > .cz-flow__user, :scope > .cz-flow__item > .cz-flow__turn > *';

function revealVisible(scroll: HTMLElement, column: HTMLElement) {
  // 先贴到底（useStickToBottom 也会做，但它在 useEffect 里，晚于这里），再挑出视口里的块
  scroll.scrollTop = scroll.scrollHeight;
  const view = scroll.getBoundingClientRect();
  const blocks = Array.from(column.querySelectorAll<HTMLElement>(REVEAL_BLOCKS)).filter((el) => {
    const r = el.getBoundingClientRect();
    return r.height > 0 && r.bottom > view.top && r.top < view.bottom;
  });
  blocks.slice(-REVEAL_MAX).forEach((el, i) => {
    el.animate([{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], {
      duration: 380,
      delay: i * REVEAL_STEP,
      easing: 'cubic-bezier(.16, 1, .3, 1)',
      fill: 'backwards',
    });
  });
}

/** 一组（通常就是一轮）：按 group 对象引用比较，流式时只重渲染正在变化的那一组 */
const TurnItem = memo(function TurnItem({
  group,
  forkOf,
  firstId,
  onForkAfter,
  stop,
  onRetryNow,
  onRetryCancel,
  dividers,
  replies,
  onJumpSource,
}: {
  group: TurnGroup;
  /** 组里每条用户消息（含插话）各自的分支回调；不传或返回 undefined 则不显示分支按钮 */
  forkOf?: (turn: Turn) => ((stay: boolean) => void) | undefined;
  /** 会话第一轮的 id：它之前没有内容，分支出的是空白新会话 */
  firstId?: string;
  /** 轮中途发生的分隔提示（见 dividers.ts 的 placeDividers） */
  dividers?: readonly InlineDivider[];
  /** 从这条回复之后分支（传给 TurnView -> AnswerActions） */
  onForkAfter?: (stay: boolean) => void;
  stop?: StopInfo | null;
  onRetryNow?: () => void;
  onRetryCancel?: () => void;
  replies?: ReplyMap;
  onJumpSource?: (source: ReplySource) => void;
}) {
  const { parts, turn } = group;
  const compacting = isActiveCompactTurn(turn);
  const isRestartInterrupted = stop?.kind === 'interrupted';
  const displayTurn = useMemo<Turn>(
    () => (isRestartInterrupted && turn.status === 'done' ? { ...turn, status: 'interrupted', reason: '服务重启中断' } : turn),
    [turn, isRestartInterrupted],
  );
  const showStop = shouldShowStop(turn, stop);
  if (compacting) {
    return (
      <section className="cz-flow__item" data-turn-id={parts.map((p) => p.id).join(' ')}>
        <div className="cz-flow__divider cz-flow__divider--compacting" role="status" data-kind="compacting">
          <span className="cz-flow__compact-dot" aria-hidden="true" />
          <span>{compactTurnLabel(turn)}</span>
        </div>
      </section>
    );
  }
  return (
    // 合并的组带上全部轮 id：花费图按原来的轮跳转，用 ~= 匹配
    <section className="cz-flow__item" data-turn-id={parts.map((p) => p.id).join(' ')}>
      {parts.map((p, i) =>
        p.note === 'continue' ? (
          // 并进前一组的续接轮：压缩分隔线已在组内实际发生的位置，这里不再单独占一行
          i > 0 ? null : (
          <div key={p.id} className="cz-flow__divider cz-flow__divider--note" role="note" data-kind="continue">
            <span>已按模型请求压缩上下文，继续任务</span>
          </div>
          )
        ) : p.local ? null : (
          // 本地命令轮（含宿主自动发的 /compact <focus>）后续带出了内容（如后台任务完成后 CLI 自动续轮）时整轮会显示，
          // 但命令本身不是用户说的话，不渲染成用户气泡
          <UserMessage
            key={p.id}
            text={p.userText}
            attachments={p.attachments}
            onFork={forkOf?.(p)}
            forkEmpty={p.id === firstId}
            replySources={replies?.[p.userId ?? p.id]}
            onJumpSource={onJumpSource}
          />
        ),
      )}
      <TurnView turn={displayTurn} dividers={dividers} onForkAfter={onForkAfter} />
      {showStop && stop && <StopNotice stop={stop} onRetryNow={onRetryNow} onRetryCancel={onRetryCancel} />}
    </section>
  );
});

export function ConversationView({
  turns: allTurns,
  meta,
  onReply,
  replies,
  draftQuotes,
  onFocusDraftQuote,
  onJumpReply,
  sessionKey,
  reveal = false,
  onFork,
  onForkAfter,
  footer,
  stop = null,
  onRetryNow,
  onRetryCancel,
}: ConversationViewProps) {
  // 本地命令轮不渲染；轮的下标仍按原数组计（压缩标记 / 花费图的跳转用的是 turn.id）
  const turns = useMemo(() => allTurns.filter((t) => !isHiddenTurn(t)), [allTurns]);
  const groups = useMemo(() => groupSteered(turns), [turns]);
  const placedDividers = useMemo(
    () => placeDividers(allTurns, groups, buildDividers(allTurns, meta)),
    [allTurns, groups, meta],
  );
  // 轮内提示按内容复用同一数组：流式时 allTurns 每次都变，不能让每一组的 TurnItem 都跟着重渲染
  const inlineCache = useRef(new Map<string, { sig: string; list: readonly InlineDivider[] }>());
  const inlineFor = (id: string, list: readonly InlineDivider[] | undefined): readonly InlineDivider[] | undefined => {
    if (!list || list.length === 0) {
      inlineCache.current.delete(id);
      return undefined;
    }
    const sig = list.map((d) => JSON.stringify([d.at, d.item.key, d.item.text, d.item.title ?? ''])).join(',');
    const hit = inlineCache.current.get(id);
    if (hit && hit.sig === sig) return hit.list;
    inlineCache.current.set(id, { sig, list });
    return list;
  };
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const { pinToBottom, followIfStuck } = useStickToBottom(scrollRef, contentRef);

  useLayoutEffect(() => {
    const sc = scrollRef.current;
    const col = contentRef.current;
    if (reveal && sc && col && canAnimate(col)) revealVisible(sc, col);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // 每次提交（流式文本增长等）后、绘制前同步贴底；ResizeObserver 负责图片 / 展开等异步高度变化
  useLayoutEffect(() => { followIfStuck(); });

  // 出现新的一轮（用户刚发出消息）：滚到底并恢复跟随
  const lastId = turns[turns.length - 1]?.id;
  const prevLastId = useRef(lastId);
  useLayoutEffect(() => {
    if (lastId !== prevLastId.current) {
      prevLastId.current = lastId;
      if (lastId !== undefined) pinToBottom('auto');
    }
  }, [lastId, pinToBottom]);

  // 回调稳定化，避免父组件每次传新函数导致所有轮重渲染
  const replyRef = useRef(onReply);
  replyRef.current = onReply;
  const stableReply = useCallback((quote: string, reply: string, source?: SelectionSource) => replyRef.current?.(quote, reply, source), []);
  const replyMarksRef = useRef<ReplyMarksHandle>(null);
  const onJumpSource = useCallback((source: ReplySource) => replyMarksRef.current?.jumpAndFlash(source), []);

  // 每条用户消息一个固定引用的分支回调（UserMessage / TurnItem 按引用比较，每次新建会让所有轮重渲染）。
  // 有 userId（消息 uuid）的都能分支：插话按它的 queued_command 附件截断，第一轮由上层开空白新会话
  const forkRef = useRef(onFork);
  forkRef.current = onFork;
  const firstId = allTurns[0]?.id;
  const canFork = !!onFork;
  const forkCache = useRef(new Map<string, (stay: boolean) => void>());
  const forkOf = useCallback((t: Turn) => {
    const target = t.userId;
    if (!target) return undefined;
    let cb = forkCache.current.get(target);
    if (!cb) {
      cb = (stay: boolean) => forkRef.current?.(target, stay);
      forkCache.current.set(target, cb);
    }
    return cb;
  }, []);

  // 每组助手回复下方的固定引用分支回调：
  // 截断点取「下一组里第一个有 userId 的 part 之前」；最后一组省略 targetId（复制整份）；
  // 后面有组但都没有 userId 时不提供回调，避免把后续内容带进新会话。
  const forkAfterRef = useRef(onForkAfter);
  forkAfterRef.current = onForkAfter;
  const canForkAfter = !!onForkAfter;
  const forkAfterCbs = useMemo(() => {
    const m = new Map<string, (stay: boolean) => void>();
    if (!canForkAfter) return m;
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i]!;
      if (i === groups.length - 1) {
        m.set(g.turn.id, (stay: boolean) => forkAfterRef.current?.(undefined, stay));
        continue;
      }
      let nextTarget: string | undefined;
      for (let j = i + 1; j < groups.length; j++) {
        const part = groups[j]!.parts.find((p) => p.userId);
        if (part?.userId) {
          nextTarget = part.userId;
          break;
        }
      }
      if (nextTarget) {
        const target = nextTarget;
        m.set(g.turn.id, (stay: boolean) => forkAfterRef.current?.(target, stay));
      }
    }
    return m;
  }, [groups, canForkAfter]);

  const wrapRef = useRef<HTMLDivElement>(null);
  const { zoom, hint } = useFlowZoomControls(wrapRef, scrollRef, contentRef);

  return (
    <div className="cz-flow__wrap" ref={wrapRef} style={{ '--cz-flow-zoom': zoom } as CSSProperties}>
      <button
        type="button"
        className={`cz-flow__zoom${hint ? ' is-shown' : ''}`}
        onClick={() => setFlowZoom(1)}
        tabIndex={-1}
        aria-hidden={!hint}
        title="恢复默认字号（Ctrl + 0）"
      >
        {Math.round(zoom * 100)}%
      </button>
      <div className="cz-flow cz-flow__scroll" ref={scrollRef} tabIndex={-1}>
        {onReply && <SelectionToolbar scrollRef={scrollRef} resetKey={sessionKey} onReply={stableReply} />}
        <div className="cz-flow__column" ref={contentRef}>
          {groups.map((g, i) => {
            const isLast = i === groups.length - 1;
            const before = placedDividers.beforeGroup[i];
            const after = placedDividers.afterGroup[i];
            return (
              <Fragment key={g.turn.id}>
                {before && before.length > 0 && before.map((d) => <FlowDivider key={d.key} item={d} />)}
                <TurnItem
                  group={g}
                  forkOf={canFork ? forkOf : undefined}
                  firstId={firstId}
                  onForkAfter={forkAfterCbs.get(g.turn.id)}
                  stop={isLast ? stop : null}
                  onRetryNow={isLast ? onRetryNow : undefined}
                  onRetryCancel={isLast ? onRetryCancel : undefined}
                  dividers={inlineFor(g.turn.id, placedDividers.inGroup[i])}
                  replies={replies}
                  onJumpSource={onJumpSource}
                />
                {after && after.length > 0 && after.map((d) => <FlowDivider key={d.key} item={d} />)}
              </Fragment>
            );
          })}
          {placedDividers.trailing.map((d) => <FlowDivider key={d.key} item={d} />)}
          {footer}
          <ReplyMarks
            ref={replyMarksRef}
            scrollRef={scrollRef}
            contentRef={contentRef}
            turns={allTurns}
            replies={replies}
            draftQuotes={draftQuotes}
            onFocusDraftQuote={onFocusDraftQuote}
            onJumpReply={onJumpReply}
          />
        </div>
      </div>
      <ScrollNav scrollRef={scrollRef} onJumpBottom={pinToBottom} />
    </div>
  );
}
