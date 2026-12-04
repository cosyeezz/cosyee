// 当前打开的会话：订阅 WS、加载历史、把实时事件交给 reducer。
// 时序：先挂监听再 subscribe（后端先发 status，若本轮未结束再发 replay），同时拉历史；
// 历史回来之前收到的 event / replay / status 先排队，历史载入后按顺序应用，避免与历史重复或丢失。
import { startTransition, useCallback, useEffect, useRef, useState } from 'react';
import type { AppliedSettings, ContextUsage, DelegateJobInfo, PendingPrompt, QueueItem, ReplyMap, RunStatus, TranslationMap, ServerMsg, StopInfo, WaitingDetail } from '@cosyee/shared';
import { api, socket } from '../core/api';
import { dropHistory, getHistory, HISTORY_PAGE_TURNS, putHistory } from '../core/historyCache';
import { applyDelegates, applyEvent, applyReplay, applyStatus, batch, fromHistory, initState, prependHistory, type ConvState, type DelegateNoteAt } from '../core/reducer';

export interface SessionView {
  id: string;
  conv: ConvState;
  status: RunStatus | null;
  error?: string;
  applied: AppliedSettings | null;
  context: ContextUsage | null;
  /** 已向后端查过上下文缓存（无论有无）；之后仍为空才需要主动采集 */
  contextChecked: boolean;
  /** 已发给 CLI、还没开始执行的消息（后端推送的全量快照，按发送顺序） */
  queue: QueueItem[];
  /** 待用户处理的请求（提问 / 计划审批），后端推送的全量快照 */
  prompts: PendingPrompt[];
  /** 委派任务，后端推送的全量快照 */
  delegates: DelegateJobInfo[];
  /** 订阅后收到过 delegates 快照：之后快照里没有的后台委派才算「丢失」（历史刚加载、快照未到时不能这么判） */
  delegatesKnown: boolean;
  /** 运行中但在等后台时的明细（模型这一轮已答完）；不在等时为 null */
  waiting: WaitingDetail | null;
  /** 会话因错误停止与自动重试的状态（后端推送；没有记录为 null） */
  stop: StopInfo | null;
  /** 单会话账号切换状态（后端 account-switch 事件推送；done / cancelled 后清空） */
  accountSwitch?: {
    state: 'waiting' | 'done' | 'failed' | 'cancelled';
    from?: string | null;
    to?: string;
    mode?: 'once' | 'pin';
    phase?: string;
    error?: string;
    forced?: boolean;
    /** 额度用尽后服务端自动换号触发 */
    auto?: boolean;
  } | null;
  /** 最近一次自动换号完成（额度用尽 → 同类型账号）：提示条显示「已自动切换到 X」，用户关闭或下次切换时清掉 */
  autoSwitched?: { to: string; from?: string | null; key: number } | null;
  /** 本会话已发出的回复关系（回复消息 id → 原文列表） */
  replies: ReplyMap;
  /** 本会话保存的选中译文（原文所在轮 msgId → 译文列表） */
  translations: TranslationMap;
  /** 历史加载中 */
  loading: boolean;
  loadError?: string;
  /** 还有更早的历史页未加载 */
  hasMore: boolean;
  /** 正在向上加载更早一页 */
  loadingMore: boolean;
  /** 已加载最早条目的 1-based 行号游标（用于 before 参数） */
  startLine: number;
  /** 已加载历史页里的委派完成 / 停止通知：向上翻页时用来落定更早一页里调用、后来才完成的委派 */
  delegateNotes: DelegateNoteAt[];
}

type SessionMsg = Extract<ServerMsg, { sessionId: string }>;

/**
 * @param fresh 本页新建、还没有磁盘记录的会话：不拉历史，直接从空状态开始
 */
/**
 * 重连补拉到的最新一页从全量第 pageStart 轮开始；之前已向上翻到更早的轮次时，把 pageStart 之前的那些轮接回前面，
 * 不让重连把已加载的历史（以及其中的子代理行）整体换成只有一页。对不上（历史被 rewind / 改写过）时返回 null，按整体替换处理。
 */
export function keepOlderTurns(prev: ConvState, next: ConvState, pageStart: number): ConvState | null {
  const prevOffset = prev.turnOffset ?? 0;
  const keepCount = pageStart - prevOffset;
  if (keepCount <= 0 || keepCount > prev.turns.length) return null;
  const keep = prev.turns.slice(0, keepCount);
  if (keep[keep.length - 1]?.id !== `t${pageStart - 1}`) return null;
  if (next.turns.length > 0 && next.turns[0]!.id !== `t${pageStart}`) return null;
  const turns = [...keep, ...next.turns];
  return prevOffset > 0
    ? { turns, meta: next.meta, book: next.book, turnOffset: prevOffset }
    : { turns, meta: next.meta, book: next.book };
}

export function useSessionStream(sessionId: string | null, cwd: string | null, fresh: boolean) {
  const [view, setView] = useState<SessionView | null>(null);
  const curRef = useRef<SessionView | null>(null);
  const loadOlderRef = useRef<() => Promise<boolean>>(async () => false);
  const loadAllOlderRef = useRef<() => Promise<boolean>>(async () => false);

  useEffect(() => {
    if (!sessionId || !cwd) {
      curRef.current = null;
      loadOlderRef.current = async () => false;
      loadAllOlderRef.current = async () => false;
      setView(null);
      return;
    }
    let alive = true;
    let loaded = fresh;
    let pending: SessionMsg[] = [];
    let historyVersion: string | undefined;
    let olderInflight: Promise<boolean> | null = null;
    const cur: SessionView = {
      id: sessionId, conv: initState(), status: null, applied: null, context: null, contextChecked: fresh, queue: [], prompts: [], delegates: [], delegatesKnown: false, waiting: null, stop: null, accountSwitch: null, replies: {}, translations: {}, loading: !fresh, hasMore: false, loadingMore: false, startLine: 0, delegateNotes: [],
    };
    curRef.current = cur;
    const commit = () => { if (alive) setView({ ...cur }); };

    // 流式事件按帧（rAF / 后台标签 16ms 定时器）合并一次 batch + commit，避免每条 delta 都触发 React 渲染
    let streamQueue: SessionMsg[] = [];
    let flushKind: 'raf' | 'timer' | null = null;
    let flushId = 0;

    const cancelScheduledFlush = () => {
      if (flushKind === 'raf' && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(flushId);
      else if (flushKind === 'timer') clearTimeout(flushId);
      flushKind = null;
      flushId = 0;
    };

    /** 把委派快照落到会话流上（历史 / replay 重建会话流后要重放一遍） */
    const applyJobs = () => {
      if (cur.delegatesKnown) cur.conv = applyDelegates(cur.conv, cur.delegates, Date.now());
    };

    const apply = (m: SessionMsg) => {
      const now = Date.now();
      switch (m.t) {
        case 'event': cur.conv = applyEvent(cur.conv, m.e, now); break;
        case 'replay': cur.conv = applyReplay(cur.conv, m.events); cur.status = m.status; applyJobs(); break;
        case 'status':
          cur.status = m.status;
          cur.error = m.error;
          if (m.status === 'idle' || m.status === 'exited') cur.waiting = null;
          cur.conv = applyStatus(cur.conv, m.status, m.error, now);
          break;
        case 'waiting':
          cur.waiting = m.waiting;
          break;
        case 'settings': cur.applied = m.applied; break;
        case 'context': cur.context = m.usage; break;
        case 'queue': cur.queue = m.items; break;
        case 'prompts': cur.prompts = m.items; break;
        case 'delegates':
          cur.delegates = m.jobs;
          cur.delegatesKnown = true;
          // 历史还没载入时 conv 会被整体替换，载入后统一重放（见 finally）
          if (loaded) applyJobs();
          break;
        case 'stop':
          cur.stop = m.info;
          break;
        case 'account-switch':
          if (m.state === 'done' || m.state === 'cancelled') {
            cur.accountSwitch = null;
            cur.autoSwitched = m.state === 'done' && m.auto && m.to ? { to: m.to, from: m.from ?? null, key: Date.now() } : null;
          } else {
            if (m.state === 'waiting') cur.autoSwitched = null;
            cur.accountSwitch = {
              state: m.state,
              ...(m.from !== undefined ? { from: m.from } : {}),
              ...(m.to !== undefined ? { to: m.to } : {}),
              ...(m.mode !== undefined ? { mode: m.mode } : {}),
              ...(m.phase !== undefined ? { phase: m.phase } : {}),
              ...(m.error !== undefined ? { error: m.error } : {}),
              ...(m.forced !== undefined ? { forced: m.forced } : {}),
              ...(m.auto ? { auto: true } : {}),
            };
          }
          break;
      }
    };

    const flushStream = (shouldCommit: boolean) => {
      cancelScheduledFlush();
      if (streamQueue.length === 0) return;
      const q = streamQueue;
      streamQueue = [];
      batch(() => { for (const ev of q) apply(ev); });
      if (shouldCommit) commit();
    };

    const scheduleStreamFlush = () => {
      if (flushKind !== null) return;
      const hidden = typeof document !== 'undefined' && document.hidden;
      if (!hidden && typeof requestAnimationFrame === 'function') {
        flushKind = 'raf';
        flushId = requestAnimationFrame(() => flushStream(true));
      } else {
        flushKind = 'timer';
        flushId = window.setTimeout(() => flushStream(true), 16);
      }
    };

    const off = socket.on((m) => {
      if (!('sessionId' in m) || m.sessionId !== sessionId) return;
      if (!loaded && (m.t === 'event' || m.t === 'replay' || m.t === 'status')) {
        pending.push(m);
        // 历史需要知道会话是否仍在跑
        if (m.t === 'status') cur.status = m.status;
        if (m.t === 'replay') cur.status = m.status;
        return;
      }
      if (m.t === 'event') {
        streamQueue.push(m);
        scheduleStreamFlush();
        return;
      }
      // 非流式事件先同步排空已排队的 delta，保证严格的消息先后顺序
      flushStream(false);
      apply(m);
      commit();
    });
    socket.send({ t: 'subscribe', sessionId });
    commit();

    const isRunning = () => cur.status === 'running' || cur.status === 'starting';

    const fetchOlder = (turns: number | 'all'): Promise<boolean> => {
      if (!alive || !cur.hasMore || cur.startLine <= 1) return Promise.resolve(false);
      if (olderInflight) return olderInflight;
      const before = cur.startLine;
      cur.loadingMore = true;
      commit();
      const job = api.history(sessionId, cwd, { turns, before })
        .then((r) => {
          if (!alive) return false;
          if (!r.entries) return false;
          const startTurn = r.range?.startTurn ?? 0;
          const olderNotes: DelegateNoteAt[] = [];
          cur.conv = prependHistory(cur.conv, r.entries, startTurn, cur.delegateNotes, olderNotes, r.peerMsgIds);
          cur.delegateNotes = [...olderNotes, ...cur.delegateNotes];
          // 更早一页里的后台委派：通知可能早已被丢弃（只留最近的任务），再用服务端任务快照落定一遍
          applyJobs();
          const nextStartLine = r.range?.startLine ?? 0;
          cur.hasMore = turns !== 'all' && r.hasMore === true && nextStartLine > 1 && nextStartLine < before;
          cur.startLine = nextStartLine;
          if (historyVersion && !isRunning()) {
            putHistory(cwd, sessionId, historyVersion, cur.conv, { hasMore: cur.hasMore, startLine: cur.startLine, delegateNotes: cur.delegateNotes });
          }
          return true;
        })
        .catch(() => false)
        .finally(() => {
          olderInflight = null;
          if (!alive) return;
          cur.loadingMore = false;
          commit();
        });
      olderInflight = job;
      return job;
    };

    const loadOlder = (): Promise<boolean> => fetchOlder(HISTORY_PAGE_TURNS);

    const loadAllOlder = async (): Promise<boolean> => {
      if (!alive) return false;
      if (olderInflight) await olderInflight;
      if (!alive) return false;
      if (!cur.hasMore || cur.startLine <= 1) return true;
      return fetchOlder('all');
    };
    loadOlderRef.current = loadOlder;
    loadAllOlderRef.current = loadAllOlder;

    /** 拉历史并重建会话流，期间到达的 event / replay / status 排队，载入后按顺序应用 */
    let loadSeq = 0;
    const loadHistory = (quiet: boolean) => {
      const seq = ++loadSeq;
      const stale = () => !alive || seq !== loadSeq;
      const hit = getHistory(cwd, sessionId);
      let ok = false;
      api.history(sessionId, cwd, { since: hit?.version, turns: HISTORY_PAGE_TURNS })
        .then(async (r) => {
          if (stale()) return;
          if (r.replies) cur.replies = r.replies;
          if (r.translations) cur.translations = r.translations;
          // 没变且进程不在跑：直接复用上次构建好的状态（含已加载页范围）
          if (r.unchanged && hit && !isRunning()) {
            cur.conv = hit.conv;
            cur.hasMore = hit.hasMore;
            cur.startLine = hit.startLine;
            cur.delegateNotes = hit.delegateNotes;
            historyVersion = r.version ?? hit.version;
            ok = true;
            return;
          }
          // 没变但进程在跑（缓存是按「已结束」构建的，最后一轮要保持未结束）：重新拉首页
          if (!r.entries) r = await api.history(sessionId, cwd, { turns: HISTORY_PAGE_TURNS });
          if (stale()) return;
          if (r.replies) cur.replies = r.replies;
          if (r.translations) cur.translations = r.translations;
          if (!r.entries) throw new Error('历史记录为空');
          const running = isRunning();
          const notes: DelegateNoteAt[] = [];
          const pageStart = r.range?.startTurn ?? 0;
          const next = fromHistory(r.entries, {
            running,
            turnOffset: pageStart,
            meta: r.meta,
            notesOut: notes,
            peerMsgIds: r.peerMsgIds,
          });
          const nextStartLine = r.range?.startLine ?? 0;
          const kept = quiet ? keepOlderTurns(cur.conv, next, pageStart) : null;
          if (kept) {
            // 重连补拉：只替换最新一页，之前向上翻过的更早轮次保留（翻页位置也保留）
            cur.conv = kept;
            const seenNote = new Set(notes.map((x) => `${x.n.toolUseId}:${x.at}`));
            cur.delegateNotes = [...cur.delegateNotes.filter((x) => !seenNote.has(`${x.n.toolUseId}:${x.at}`)), ...notes];
          } else {
            cur.conv = next;
            cur.delegateNotes = notes;
            cur.hasMore = r.hasMore === true && nextStartLine > 1;
            cur.startLine = nextStartLine;
          }
          historyVersion = r.version;
          ok = true;
          if (r.version && !running) {
            putHistory(cwd, sessionId, r.version, cur.conv, { hasMore: cur.hasMore, startLine: cur.startLine, delegateNotes: cur.delegateNotes });
          } else {
            dropHistory(cwd, sessionId);
          }
        })
        .catch((err: unknown) => {
          // 重连后的补拉失败：保留当前会话流，只把排队的事件照旧应用上去
          if (!stale() && !quiet) cur.loadError = err instanceof Error ? err.message : String(err);
        })
        .finally(() => {
          if (stale()) return;
          loaded = true;
          cur.loading = false;
          // 加载期间排队的事件一次性应用（共享草稿，避免逐个克隆）
          const queued = pending;
          pending = [];
          batch(() => { for (const m of queued) apply(m); });
          if (ok) applyJobs(); // 历史载入前就到了的委派快照（会话流被整体替换过，要重放一遍）
          // 整段历史挂载很重（Markdown 解析）：用 transition 分片渲染，期间旧对话的淡出、胶囊流动不掉帧。
          // 每次 commit 都是完整快照，之后到达的实时事件即使抢先提交也不会丢数据
          startTransition(commit);
        });
    };

    // 断线重连（手机切后台 / 锁屏、网络切换、后端重启）：断线期间的实时事件都丢了，服务端只重放当前这一轮，
    // 续轮或断线期间已结束的轮补不回来——在后台重拉一次历史再接上重放，画面保持不动（不清空、不出骨架）
    const offReconnect = socket.onReconnect(() => {
      if (!alive) return;
      flushStream(false);
      // 首次加载还没完成时重连：照常按首次加载处理（失败要报错，否则会停在空白）
      const quiet = !cur.loading;
      loaded = false;
      pending = []; // 断线前排队的 status / replay 已过时，服务端会随重新订阅再发一遍
      loadHistory(quiet);
    });

    if (!fresh) {
      loadHistory(false);
      api.context(sessionId)
        .then((u) => { if (alive && u && !cur.context) cur.context = u; })
        .catch(() => { /* 没有缓存就算了 */ })
        .finally(() => { if (alive) { cur.contextChecked = true; commit(); } });
    }

    return () => {
      alive = false;
      cancelScheduledFlush();
      off();
      offReconnect();
      socket.send({ t: 'unsubscribe', sessionId });
    };
  }, [sessionId, cwd, fresh]);

  /** 向上加载更早一轮历史 */
  const loadOlder = useCallback(() => loadOlderRef.current(), []);

  /** 一次性向上加载全部剩余更早历史（用于回到顶部、rewind 列表） */
  const loadAllOlder = useCallback(() => loadAllOlderRef.current(), []);

  /** 按需循环向上加载，直到满足条件或没有更早历史（用于按轮跳转、回复定位、rewind 列表） */
  const ensureLoaded = useCallback(async (predicate: (conv: ConvState) => boolean): Promise<boolean> => {
    const startId = curRef.current?.id;
    if (!startId) return false;
    while (curRef.current?.id === startId) {
      if (predicate(curRef.current.conv)) return true;
      if (!curRef.current.hasMore) return false;
      const ok = await loadOlderRef.current();
      if (!ok) return false;
    }
    return false;
  }, []);

  /** 外部补丁（例如手动刷新上下文后写回） */
  const patch = useCallback((fn: (v: SessionView) => void) => {
    const cur = curRef.current;
    if (!cur) return;
    fn(cur);
    setView({ ...cur });
  }, []);

  return { view, patch, loadOlder, loadAllOlder, ensureLoaded };
}
