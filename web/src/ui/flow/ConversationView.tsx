// 会话流：滚动容器 + 每轮（用户气泡 + TurnView），新内容到底时自动贴底。
// 未交付就被插话接上的几轮合成一组，只显示一个状态行，见 mergeSteer.ts。
// 本地命令（/compact、/model 等 CLI 自己处理、不产生模型回复的输入）整轮不渲染，见 isHiddenTurn。
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, type CSSProperties, type ReactNode } from 'react';
import type { CompactTarget, ReplyMap, ReplySource, SessionMeta, StopInfo, Turn } from '@cosyee/shared';
import type { QuoteReply } from '../../core/quote';
import { canAnimate } from '../motion/reduced';
import { buildDividers, placeDividers, type InlineDivider } from './dividers';
import { groupBrowserCards, useBrowserCards } from '../../core/browserCards';
import { useVaultCards } from '../../core/vaultCards';
import { TurnCardsContext, TurnVaultCardsContext } from './browserCardContext';
import { useFlowMeta } from './flowContext';
import { FlowDivider } from './FlowDivider';
import { CompressionStatus } from './CompressionStatus';
import { compactTurnLabel, isActiveCompactTurn, isHiddenTurn, shouldShowStop } from './format';
import { historyNotices } from '../../core/reducer/history';
import { groupSteered, type TurnGroup } from './mergeSteer';
import { setFlowZoom, useFlowZoomControls } from './flowZoom';
import { ReplyMarks, type ReplyMarksHandle } from './ReplyMarks';
import { ScrollNav } from './ScrollNav';
import { SelectionToolbar, type SelectionSource } from './SelectionToolbar';
import { AnswerTranslations } from './translate/AnswerTranslations';
import type { TranslationActions, TranslationItem } from './translate/useTranslations';
import { StopNotice, type StopNoticeProps, type ResetAction } from './StopNotice';
import { TurnView } from './TurnView';
import { UserMessage } from './UserMessage';
import { useStickToBottom } from './useStickToBottom';
import './flow.css';

/** 停止提示条上与账号相关的操作（由 useSessionAccount 提供） */
export interface StopHandoff extends Pick<StopNoticeProps, 'compactAccounts' | 'compactChoices' | 'compactModelState' | 'onNeedCompactModels'> {
  /** 打开交接设置（停止提示条「设置」） */
  onOpen: () => void;
  /** 按交接设置立即整理到新会话执行；失败时 reject */
  onRunNow?: () => Promise<void>;
  /** 打开切换账号框（传了才出现「切换账号执行」选项） */
  onSwitchNow?: () => void;
  /** 额度等待中改「到点后」的动作 */
  onResetAction: (action: ResetAction, compact?: CompactTarget) => Promise<void> | void;
  /** 选「整理到新会话执行」时的说明小字 */
  summary?: string | null;
  /** 选「切换账号执行」时的说明小字 */
  switchSummary?: string | null;
}

export interface ConversationViewProps {
  turns: Turn[];
  /** 会话元信息（含模型记录与上下文压缩标记）；不传则不显示居中分隔提示 */
  meta?: SessionMeta;
  compression?: import('@cosyee/shared').CompressionProgress;
  waitingMessages?: number;
  /** 在答复里选中文字后点「回复」：quote 是选中的文字，reply 是弹层里输入的内容，source 是原文定位。不传则不出现选中浮条 */
  onReplyOpenChange?: (open: boolean) => void;
  onReply?: (quote: string, reply: string, source?: SelectionSource) => void;
  /** 已发出的回复关系（回复消息 id → 原文定位列表） */
  replies?: ReplyMap;
  /** 选中文字后点「翻译」（不传则浮条里没有「翻译」） */
  onTranslate?: (source: SelectionSource) => void;
  /** 要内嵌显示的译文（已保存的 + 进行中的）与其操作 */
  translations?: readonly TranslationItem[];
  translationActions?: TranslationActions;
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
  /** 渲染在内容列最前的附加区域（会话开头，如系统提示词入口）；还有更早历史未加载时不显示 */
  header?: ReactNode;
  /** 渲染在内容列末尾的附加区域（不传则不渲染） */
  footer?: ReactNode;
  /** 会话因错误 / 服务重启停止与自动重试状态 */
  stop?: StopInfo | null;
  /** 处置查不清是否送达的消息 */
  onResolveDelivery?: StopNoticeProps['onResolveDelivery'];
  /** 立即重试一次 */
  onRetryNow?: () => void;
  /** 取消自动重试 */
  onRetryCancel?: () => void;
  /** 立即借其它账号压缩，再切回原账号重试 */
  onCompactNow?: (target: CompactTarget) => void;
  /** 停止提示条上的「交给新会话…」与额度等待的「到点后」动作 */
  stopHandoff?: StopHandoff | null;
  /** 因账号没选网络而停止时，去选网络 */
  onChooseNetwork?: () => void;
  /** 分页：是否还有更早的历史页未加载 */
  hasMore?: boolean;
  /** 分页：正在向上加载更早一页 */
  loadingMore?: boolean;
  /** 分页：触发向上加载更早一轮 */
  onLoadMore?: () => void | Promise<boolean>;
  /** 分页：一次性加载全部更早历史（ScrollNav 双击回到顶部用） */
  onLoadAllMore?: () => void | Promise<boolean>;
  /** 分页：已加载第一轮在全量里的 0-based 轮次下标 */
  turnOffset?: number;
  /** 反向跳到引用原文时，若原文尚未加载则按需向上加载到包含该原文为止 */
  onEnsureSource?: (source: ReplySource) => Promise<boolean>;
}

/** 逐块浮现：每块间隔 60ms，淡入并上移 8px */
const REVEAL_STEP = 60;
const REVEAL_MAX = 12;
const REVEAL_BLOCKS = ':scope > .cz-flow__item > .cz-flow__user, :scope > .cz-flow__item > .cz-flow__turn > *';
/** 首屏内容不足以产生滚动时的余量（px）：scrollHeight <= clientHeight + FILL_SLACK 时继续往上补一轮 */
const FILL_SLACK = 48;
/** 向上滚到距离顶部多近时自动加载上一轮（px） */
const TOP_LOAD_MARGIN = 200;

function revealVisible(scroll: HTMLElement, column: HTMLElement) {
  // 读写分离：先集中读一次几何尺寸并推算贴底后的视口范围，倒序扫出最多 REVEAL_MAX 个可见块（避免读屏外节点），最后统一写 scrollTop 与动画
  const scrollHeight = scroll.scrollHeight;
  const clientHeight = scroll.clientHeight;
  const shift = Math.max(0, scrollHeight - clientHeight) - scroll.scrollTop;
  const view = scroll.getBoundingClientRect();
  const all = column.querySelectorAll<HTMLElement>(REVEAL_BLOCKS);
  const visible: HTMLElement[] = [];
  for (let i = all.length - 1; i >= 0; i--) {
    const el = all[i]!;
    const r = el.getBoundingClientRect();
    if (r.height <= 0) continue;
    const bottom = r.bottom - shift;
    const top = r.top - shift;
    if (bottom <= view.top) break;
    if (top < view.bottom) {
      visible.push(el);
      if (visible.length >= REVEAL_MAX) break;
    }
  }
  visible.reverse();

  // 统一写入阶段：先贴底（useStickToBottom 也会做，但它在 useEffect 里，晚于这里），再启动浮现动画
  scroll.scrollTop = scrollHeight;
  visible.forEach((el, i) => {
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
  onCompactNow,
  stopHandoff,
  onChooseNetwork,
  dividers,
  replies,
  onJumpSource,
  isLast,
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
  onCompactNow?: (target: CompactTarget) => void;
  stopHandoff?: StopHandoff | null;
  onChooseNetwork?: () => void;
  replies?: ReplyMap;
  onJumpSource?: (source: ReplySource) => void;
  isLast: boolean;
}) {
  const flowMeta = useFlowMeta();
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
        p.note === 'compact-check' ? (
          // 压缩前清单整理轮：宿主代发，不显示成用户气泡
          <div key={p.id} className="cz-flow__divider cz-flow__divider--note" role="note" data-kind="compact-check">
            <span>压缩前整理纪要</span>
          </div>
        ) : p.note === 'idle-check' ? (
          // 闲置预压缩的看门狗消息：宿主代发，不显示成用户气泡；模型的回答照常显示在下面
          <div key={p.id} className="cz-flow__divider cz-flow__divider--note" role="note" data-kind="idle-check">
            <span>缓存即将过期，已请模型判断是否预先压缩</span>
          </div>
        ) : p.note === 'continue' ? (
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
            isFirstTurn={p.id === firstId}
            replySources={replies?.[p.userId ?? p.id]}
            onJumpSource={onJumpSource}
            peer={p.fromPeer ? (flowMeta.peer ? { machine: flowMeta.peer.machine, title: flowMeta.peer.title } : { machine: '其它机器' }) : undefined}
          />
        ),
      )}
      <TurnView turn={displayTurn} dividers={dividers} onForkAfter={onForkAfter} isLast={isLast} />
      {showStop && stop && (
        <StopNotice
          stop={stop}
          onRetryNow={onRetryNow}
          onRetryCancel={onRetryCancel}
          onCompactNow={onCompactNow}
          compactAccounts={stopHandoff?.compactAccounts}
          compactChoices={stopHandoff?.compactChoices}
          compactModelState={stopHandoff?.compactModelState}
          onNeedCompactModels={stopHandoff?.onNeedCompactModels}
          onHandoff={stopHandoff?.onOpen}
          onHandoffNow={stopHandoff?.onRunNow}
          onSwitchNow={stopHandoff?.onSwitchNow}
          onResetAction={stopHandoff?.onResetAction}
          handoffSummary={stopHandoff?.summary}
          switchSummary={stopHandoff?.switchSummary}
          onChooseNetwork={onChooseNetwork}
        />
      )}
    </section>
  );
});

function BrowserCardsProvider({ groups, children }: { groups: TurnGroup[]; children: ReactNode }) {
  const sessionId = useFlowMeta().sessionId;
  const cards = useBrowserCards(sessionId);
  const vaultCards = useVaultCards(sessionId);
  // 流式输出时 groups 每个 token 都是新引用：只按归组用到的结构（轮 id、各段 userId / startedAt）重算，
  // 卡片和结构都没变时 context 值保持同一引用，各轮卡片不跟着重渲染
  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  const sig = groups.map((g) => g.turn.id + ':' + g.parts.map((p) => `${p.userId ?? ''}@${p.startedAt}`).join(',')).join('|');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const turnCards = useMemo(() => groupBrowserCards(cards, groupsRef.current), [cards, sig]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const turnVaultCards = useMemo(() => groupBrowserCards(vaultCards, groupsRef.current), [vaultCards, sig]);
  return (
    <TurnCardsContext.Provider value={turnCards}>
      <TurnVaultCardsContext.Provider value={turnVaultCards}>{children}</TurnVaultCardsContext.Provider>
    </TurnCardsContext.Provider>
  );
}

export function ConversationView({
  turns: allTurns,
  meta,
  onReplyOpenChange,
  onReply,
  replies,
  onTranslate,
  translations,
  translationActions,
  draftQuotes,
  onFocusDraftQuote,
  onJumpReply,
  sessionKey,
  reveal = false,
  onFork,
  onForkAfter,
  header,
  compression,
  waitingMessages,
  footer,
  stop = null,
  onResolveDelivery,
  onRetryNow,
  onRetryCancel,
  onCompactNow,
  stopHandoff = null,
  onChooseNetwork,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  onLoadAllMore,
  turnOffset = 0,
  onEnsureSource,
}: ConversationViewProps) {
  // 本地命令轮不渲染；轮的下标仍按原数组计（压缩标记 / 花费图的跳转用的是 turn.id）
  const latestBoundary = meta?.compactions?.at(-1);
  const alreadyDisplayed = compression?.phase === 'done' && latestBoundary && latestBoundary.at >= compression.startedAt;
  const showProgress = !!compression && compression.phase !== 'waiting';
  const turns = useMemo(() => allTurns.filter((t, index) => {
    if (showProgress && index === allTurns.length - 1 && (isActiveCompactTurn(t) || (t.note === 'compact-check' && !t.compacted))) return false;
    if (showProgress && t.note === 'compact-check' && !t.compacted && index === allTurns.length - 2 && allTurns[index + 1]?.local) return false;
    return !isHiddenTurn(t);
  }), [allTurns, showProgress]);
  const notices = historyNotices(meta);
  const { groups, gaps } = useMemo(() => {
    if (!notices?.length) return { groups: groupSteered(turns) };
    // 先按缺段边界切开，避免续接或插话与另一段的消息合并。隐藏轮仍参与全局定位。
    const groups: TurnGroup[] = [];
    const gaps = new Map<number, typeof notices>();
    let index = 0, start = 0;
    for (const notice of notices) {
      let end = start;
      while (index < allTurns.length && turnOffset + index < notice.beforeTurn) {
        if (turns[end] === allTurns[index]) end++;
        index++;
      }
      for (const group of groupSteered(turns.slice(start, end))) groups.push(group);
      start = end;
      const list = gaps.get(groups.length);
      if (list) list.push(notice);
      else gaps.set(groups.length, [notice]);
    }
    for (const group of groupSteered(turns.slice(start))) groups.push(group);
    return { groups, gaps };
  }, [allTurns, turns, turnOffset, notices]);
  const renderGaps = (index: number) => gaps?.get(index)?.map(n => (
    <div key={n.seq} className="cz-flow__divider cz-flow__divider--note" role="note" data-kind="segment-unavailable">
      <span>{n.text}</span>
    </div>
  ));
  // buildDividers 只依赖 meta.cache / meta.compactions，流式文本增量时不重算
  const builtDividers = useMemo(
    () => buildDividers(allTurns, meta),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [meta?.cache, meta?.compactions],
  );
  const placedDividers = useMemo(
    () => placeDividers(allTurns, groups, builtDividers, turnOffset),
    [allTurns, groups, builtDividers, turnOffset],
  );
  // 轮内提示按内容结构比较复用同一数组（避免 JSON.stringify 分配），流式时未变组不重渲染
  const inlineCache = useRef(new Map<string, readonly InlineDivider[]>());
  const inlineFor = (id: string, list: readonly InlineDivider[] | undefined): readonly InlineDivider[] | undefined => {
    if (!list || list.length === 0) {
      inlineCache.current.delete(id);
      return undefined;
    }
    const hit = inlineCache.current.get(id);
    if (
      hit &&
      hit.length === list.length &&
      hit.every((a, idx) => {
        const b = list[idx]!;
        return a.at === b.at && a.item.key === b.item.key && a.item.text === b.item.text && a.item.title === b.item.title;
      })
    ) {
      return hit;
    }
    inlineCache.current.set(id, list);
    return list;
  };
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const { pinToBottom, followIfStuck, pauseStick } = useStickToBottom(scrollRef, contentRef);

  // 向上 prepend 更早历史时保持视口位置不跳：记录加载前首轮 id 与 scrollHeight/scrollTop，新轮挂载后绘制前同步补偿高度差
  const prependSnapRef = useRef<{ firstId: string; scrollHeight: number; scrollTop: number; keepStick?: boolean } | null>(null);
  const onLoadMoreRef = useRef(onLoadMore);
  onLoadMoreRef.current = onLoadMore;
  const onLoadAllMoreRef = useRef(onLoadAllMore);
  onLoadAllMoreRef.current = onLoadAllMore;
  const loadingMoreRef = useRef(loadingMore);
  loadingMoreRef.current = loadingMore;
  const loadGuardRef = useRef(false);
  const autoFillFailedFirstIdRef = useRef<string | null>(null);
  const firstLoadedId = allTurns[0]?.id ?? '';
  const firstLoadedIdRef = useRef(firstLoadedId);
  firstLoadedIdRef.current = firstLoadedId;

  useEffect(() => {
    autoFillFailedFirstIdRef.current = null;
    loadGuardRef.current = false;
  }, [sessionKey]);

  const triggerLoadMore = useCallback((opts?: { keepStick?: boolean }): Promise<boolean> => {
    const fn = onLoadMoreRef.current;
    if (!fn || loadGuardRef.current || loadingMoreRef.current) return Promise.resolve(false);
    loadGuardRef.current = true;
    const sc = scrollRef.current;
    pauseStick();
    if (sc && !prependSnapRef.current) {
      prependSnapRef.current = {
        firstId: firstLoadedIdRef.current,
        scrollHeight: sc.scrollHeight,
        scrollTop: sc.scrollTop,
        keepStick: opts?.keepStick,
      };
    }
    return Promise.resolve(fn()).then(
      (ok) => {
        loadGuardRef.current = false;
        return ok !== false;
      },
      () => {
        loadGuardRef.current = false;
        return false;
      },
    );
  }, [pauseStick]);

  const triggerLoadAllMore = useCallback((): Promise<boolean> => {
    const fn = onLoadAllMoreRef.current;
    if (!fn) return Promise.resolve(false);
    pauseStick();
    prependSnapRef.current = null;
    return Promise.resolve(fn()).then(
      (ok) => ok !== false,
      () => false,
    );
  }, [pauseStick]);

  // 首屏补满一屏：内容高度不足以产生滚动时继续往上每次加载一轮，直到满一屏或没有更多
  useEffect(() => {
    if (!hasMore || loadingMore || !onLoadMore) return;
    if (autoFillFailedFirstIdRef.current === firstLoadedId) return;
    const sc = scrollRef.current;
    if (!sc || sc.clientHeight <= 0) return;
    if (sc.scrollHeight <= sc.clientHeight + FILL_SLACK) {
      void triggerLoadMore({ keepStick: true }).then((ok) => {
        if (!ok) autoFillFailedFirstIdRef.current = firstLoadedIdRef.current;
      });
    }
  }, [hasMore, loadingMore, onLoadMore, firstLoadedId, allTurns.length, triggerLoadMore]);

  // 顶部哨兵 + 向上滚到顶部附近自动加载上一轮：
  // 不做延后一帧的 armed 拦截，避免首屏内容不足或哨兵初始可见时错过触发；
  // 满屏且停在底部时不通过哨兵多加载（用户向上滚时由 scroll 监听接管）。
  useEffect(() => {
    if (!hasMore || loadingMore || !onLoadMore) return;
    const sc = scrollRef.current;
    const el = sentinelRef.current;
    if (!sc || !el) return;

    const isAtBottomOfFullScreen = () =>
      sc.clientHeight > 0 &&
      sc.scrollHeight > sc.clientHeight + FILL_SLACK &&
      sc.scrollHeight - sc.scrollTop - sc.clientHeight < 40;

    let lastTop = sc.scrollTop;
    const onScroll = () => {
      const top = sc.scrollTop;
      const movingUp = top < lastTop;
      lastTop = top;
      if (movingUp && top <= TOP_LOAD_MARGIN) {
        void triggerLoadMore();
      }
    };
    sc.addEventListener('scroll', onScroll, { passive: true });

    let io: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== 'undefined') {
      io = new IntersectionObserver(
        (entries) => {
          if (!entries.some((e) => e.isIntersecting)) return;
          if (isAtBottomOfFullScreen()) return;
          void triggerLoadMore();
        },
        { root: sc, rootMargin: `${TOP_LOAD_MARGIN}px 0px 0px 0px` },
      );
      io.observe(el);
    }
    return () => {
      sc.removeEventListener('scroll', onScroll);
      io?.disconnect();
    };
  }, [hasMore, loadingMore, onLoadMore, firstLoadedId, triggerLoadMore]);

  useLayoutEffect(() => {
    const snap = prependSnapRef.current;
    if (snap && firstLoadedId && firstLoadedId !== snap.firstId) {
      prependSnapRef.current = null;
      loadGuardRef.current = false;
      const sc = scrollRef.current;
      if (sc) {
        const delta = sc.scrollHeight - snap.scrollHeight;
        if (delta > 0) sc.scrollTop = snap.scrollTop + delta;
        if (snap.keepStick) pinToBottom('auto');
      }
      return;
    }
    if (!loadingMore && snap && firstLoadedId === snap.firstId) {
      prependSnapRef.current = null;
      loadGuardRef.current = false;
      // 首屏补满时为防跳动暂停了贴底；没加载到更早的轮也要恢复，否则之后发消息、流式输出都不再跟到底
      if (snap.keepStick) pinToBottom('auto');
    }
  }, [firstLoadedId, loadingMore, pinToBottom]);

  const revealedOnMountRef = useRef(false);
  useLayoutEffect(() => {
    const sc = scrollRef.current;
    const col = contentRef.current;
    if (reveal && sc && col && canAnimate(col)) {
      revealVisible(sc, col);
      revealedOnMountRef.current = true;
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // 合并首屏贴底 / 新轮跳底 / 流式跟随到同一次 layout effect，避免同帧内读写交替触发多次强制布局
  const lastId = turns[turns.length - 1]?.id;
  const prevLastId = useRef(lastId);
  useLayoutEffect(() => {
    if (revealedOnMountRef.current) {
      revealedOnMountRef.current = false;
      prevLastId.current = lastId;
      return;
    }
    if (lastId !== prevLastId.current) {
      prevLastId.current = lastId;
      if (lastId !== undefined) {
        pinToBottom('auto');
        return;
      }
    }
    if (!prependSnapRef.current) followIfStuck();
  }, [turns, stop, footer, compression, lastId, pinToBottom, followIfStuck]);

  // 回调稳定化，避免父组件每次传新函数导致所有轮重渲染
  const replyRef = useRef(onReply);
  replyRef.current = onReply;
  const stableReply = useCallback((quote: string, reply: string, source?: SelectionSource) => replyRef.current?.(quote, reply, source), []);
  const translateRef = useRef(onTranslate);
  translateRef.current = onTranslate;
  const stableTranslate = useCallback((source: SelectionSource) => translateRef.current?.(source), []);
  const replyMarksRef = useRef<ReplyMarksHandle>(null);
  const ensureSourceRef = useRef(onEnsureSource);
  ensureSourceRef.current = onEnsureSource;
  const turnsRef = useRef(allTurns);
  turnsRef.current = allTurns;
  const onJumpSource = useCallback((source: ReplySource) => {
    const has = turnsRef.current.some((t) => t.userId === source.msgId || t.id === source.msgId);
    if (has || !ensureSourceRef.current) {
      replyMarksRef.current?.jumpAndFlash(source);
      return;
    }
    void ensureSourceRef.current(source).then((ok) => {
      if (!ok) return;
      requestAnimationFrame(() => replyMarksRef.current?.jumpAndFlash(source));
    });
  }, []);

  // 每条用户消息一个固定引用的分支回调（UserMessage / TurnItem 按引用比较，每次新建会让所有轮重渲染）。
  // 第一轮由上层开空白新会话，插话不是独立的开轮消息。
  const forkRef = useRef(onFork);
  forkRef.current = onFork;
  const firstId = turnOffset === 0 ? allTurns[0]?.id : undefined;
  const canFork = !!onFork;
  const forkCache = useRef(new Map<string, (stay: boolean) => void>());
  const forkOf = useCallback((t: Turn) => {
    const target = t.userId;
    if (!target || t.steer) return undefined;
    let cb = forkCache.current.get(target);
    if (!cb) {
      cb = (stay: boolean) => forkRef.current?.(target, stay);
      forkCache.current.set(target, cb);
    }
    return cb;
  }, []);

  // 每组助手回复下方的固定引用分支回调：
  // 倒序单遍 O(n) 计算每组之后的第一个 userId，并按目标 id 缓存闭包，流式时已有组的回调引用保持稳定（memo(TurnItem) 生效）。
  const forkAfterRef = useRef(onForkAfter);
  forkAfterRef.current = onForkAfter;
  const canForkAfter = !!onForkAfter;
  const forkAfterCache = useRef(new Map<string, (stay: boolean) => void>());
  const forkAfterCbs = useMemo(() => {
    const m = new Map<string, (stay: boolean) => void>();
    if (!canForkAfter || groups.length === 0) return m;
    const getCb = (target: string | undefined): ((stay: boolean) => void) => {
      const key = target ?? '__END__';
      let cb = forkAfterCache.current.get(key);
      if (!cb) {
        cb = (stay: boolean) => forkAfterRef.current?.(target, stay);
        forkAfterCache.current.set(key, cb);
      }
      return cb;
    };
    let nextTarget: string | undefined;
    for (let i = groups.length - 1; i >= 0; i--) {
      const g = groups[i]!;
      if (i === groups.length - 1) {
        m.set(g.turn.id, getCb(undefined));
      } else if (nextTarget) {
        // 空续轮能把已回复的轮和后来的插话并到同一组，组首回复不能跨过插话。
        const crossed = g.parts.length > 1 && g.parts[0]!.answer.trim() && g.parts.some(p => p.steer);
        if (!crossed) m.set(g.turn.id, getCb(nextTarget));
      }
      // 按轮截断不能停在插话之前，也不能跳过它借用下一轮的起点。
      const part = g.parts.find(p => p.steer || p.userId);
      if (part) nextTarget = part.steer ? undefined : part.userId;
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
        {(onReply || onTranslate) && (
          <SelectionToolbar
            scrollRef={scrollRef}
            resetKey={sessionKey}
            onReplyOpenChange={onReplyOpenChange}
            onReply={onReply ? stableReply : undefined}
            onTranslate={onTranslate ? stableTranslate : undefined}
          />
        )}
        <div className="cz-flow__column" ref={contentRef}>
          {!hasMore && header}
          {hasMore && (
            <div
              className={`cz-flow__more${loadingMore ? ' is-loading' : ''}`}
              ref={sentinelRef}
              aria-hidden={!loadingMore || undefined}
              role={loadingMore ? 'progressbar' : undefined}
              aria-label={loadingMore ? '正在加载更早历史' : undefined}
            >
              {loadingMore && <span className="cz-flow__more-bar" />}
            </div>
          )}
          <BrowserCardsProvider groups={groups}>
          {groups.map((g, i) => {
            const isLast = i === groups.length - 1;
            const before = placedDividers.beforeGroup[i];
            const after = placedDividers.afterGroup[i];
            return (
              <Fragment key={g.turn.id}>
                {renderGaps(i)}
                {before && before.length > 0 && before.map((d) => <FlowDivider key={d.key} item={d} />)}
                <TurnItem
                  group={g}
                  forkOf={canFork ? forkOf : undefined}
                  firstId={firstId}
                  onForkAfter={forkAfterCbs.get(g.turn.id)}
                  stop={isLast && !stop?.undelivered ? stop : null}
                  onRetryNow={isLast ? onRetryNow : undefined}
                  onRetryCancel={isLast ? onRetryCancel : undefined}
                  onCompactNow={isLast ? onCompactNow : undefined}
                  stopHandoff={isLast ? stopHandoff : null}
                  onChooseNetwork={isLast ? onChooseNetwork : undefined}
                  dividers={inlineFor(g.turn.id, placedDividers.inGroup[i])}
                  replies={replies}
                  onJumpSource={onJumpSource}
                  isLast={isLast}
                />
                {after && after.length > 0 && after.map((d) => <FlowDivider key={d.key} item={d} />)}
              </Fragment>
            );
          })}
          {renderGaps(groups.length)}
          </BrowserCardsProvider>
          {placedDividers.trailing.map((d) => <FlowDivider key={d.key} item={d} />)}
          {/* 查不清是否送达的消息不属于任何一轮，没有回合时也要能处置 */}
          {stop?.undelivered && <StopNotice stop={stop} onResolveDelivery={onResolveDelivery} />}
          {/* 第一条消息就因缺配置没发出去：没有回合可挂，消息已退回输入框，这里只说原因和去处 */}
          {stop?.setup && !stop.undelivered && allTurns.length === 0 && <StopNotice stop={stop} />}
          {compression && !alreadyDisplayed && <CompressionStatus progress={compression} waiting={waitingMessages} />}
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
          {translationActions && translations && (
            <AnswerTranslations contentRef={contentRef} turns={allTurns} items={translations} actions={translationActions} />
          )}
        </div>
      </div>
      <ScrollNav
        scrollRef={scrollRef}
        onJumpBottom={pinToBottom}
        hasMore={hasMore}
        onLoadOlder={onLoadMore ? triggerLoadMore : undefined}
        onLoadAllOlder={onLoadAllMore ? triggerLoadAllMore : undefined}
      />
    </div>
  );
}
