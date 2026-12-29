// 当前打开的会话：订阅 WS、加载历史、把实时事件交给 reducer。
// 时序：先挂监听再 subscribe（后端先发 status，若本轮未结束再发 replay），同时拉历史；
// 历史回来之前收到的 event / replay / status 先排队，历史载入后按顺序应用，避免与历史重复或丢失。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppliedSettings, ContextUsage, DelegateJobInfo, HandoffProgress, PendingPrompt, QueueItem, ReplyMap, RunStatus, TranslationMap, ServerMsg, StopInfo, WaitingDetail } from '@cosyee/shared';
import { setBrowserCards } from '../core/browserCards';
import { setVaultCards } from '../core/vaultCards';
import { prependNotices } from '../core/reducer/history';
import { api, socket, type HistoryRange, type HistoryResp } from '../core/api';
import { dropHistory, getHistory, HISTORY_PAGE_TURNS, putHistory } from '../core/historyCache';
import { applyDelegates, applyEvent, applyReplay, applyStatus, batch, fromHistory, initState, prependHistory, type ConvState, type DelegateNoteAt } from '../core/reducer';

// numericSegmentHistory 的高位是拼接目录序号，不能用 32 位位运算截断游标。
const segmentOf = (line: number) => Math.floor(line / 2 ** 32);
const crossesSegments = (range?: HistoryRange) =>
  !!range && range.startLine > 0 && segmentOf(range.endLine) > segmentOf(range.startLine);

// 只有 Transcripts 的单文件版本允许跨版本按消息锚点拼接。数字游标本身不证明目录身份。
const singleFileVersion = (version?: string) => !!version && /^\d+\.\d+\.-?\d+(?:\.\d+)?$/.test(version);

// 页摘要含查询，只有同一首页才能比较完整版本。旧版裸摘要不能证明数字游标的目录。
const directoryOf = (version?: string) => /^s4\.([\w-]{43})\.[\w-]{43}$/.exec(version ?? '')?.[1];
const validLine = (line: number) => Number.isSafeInteger(line) && line > 0 && line % 2 ** 32 !== 0;

// 只有明确的页边界才能证明已到底。空目录和未命中定位使用全零行号。
const validSegmentPage = ({ entries, range, hasMore }: HistoryResp) => {
  if (!Array.isArray(entries) || typeof hasMore !== 'boolean' || !range) return false;
  const { startLine, endLine, startTurn } = range;
  if (!Number.isSafeInteger(startTurn) || startTurn < 0) return false;
  if (!entries.length) return startLine === 0 && endLine === 0;
  return validLine(startLine) && validLine(endLine) && startLine <= endLine && (!hasMore || startLine > 1);
};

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
  compression?: import('@cosyee/shared').CompressionProgress;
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
  /** 原会话交接进度，订阅 / 重连时由服务端补发完整快照 */
  handoff?: HandoffProgress | null;
  /** 单会话账号切换状态（后端 account-switch 事件推送；done / cancelled 后清空） */
  accountSwitch?: {
    state: 'waiting' | 'done' | 'failed' | 'cancelled';
    from?: string | null;
    to?: string;
    phase?: string;
    error?: string;
    forced?: boolean;
  } | null;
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
export function keepOlderTurns(prev: ConvState, next: ConvState, pageStart: number, firstSeq = 0): ConvState | null {
  const prevOffset = prev.turnOffset ?? 0;
  const keepCount = pageStart - prevOffset;
  if (keepCount < 0 || keepCount > prev.turns.length) return null;
  const overlap = prev.turns[keepCount];
  if (!overlap?.userId || overlap.userId !== next.turns[0]?.userId) return null;
  if (next.turns[0]?.id !== `t${pageStart}`) return null;
  const meta = prependNotices(next.meta, prev.meta, firstSeq);
  // 最早一页可能只有断点，和新页同轮次，但游标更早。
  if (keepCount === 0) return meta === next.meta ? null : { ...next, meta };
  const keep = prev.turns.slice(0, keepCount);
  if (keep[keep.length - 1]?.id !== `t${pageStart - 1}`) return null;
  const boundary = keep[keepCount - 1]!;
  if (boundary.status === 'running' || boundary.status === 'understanding') return null;
  const turns = [...keep, ...next.turns];
  return prevOffset > 0
    ? { turns, meta, book: next.book, turnOffset: prevOffset }
    : { turns, meta, book: next.book };
}

const PENDING_CHUNK_THRESHOLD = 200;
const PENDING_CHUNK_SIZE = 100;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isTurnStart = (e: unknown): boolean =>
  isObj(e) && ((e.type === 'system' && e.subtype === 'init') || e.type === 'stream_event' || e.type === 'assistant');

const countPendingEvents = (msgs: readonly SessionMsg[]): number => {
  let total = 0;
  for (const m of msgs) total += m.t === 'replay' ? m.events.length : 1;
  return total;
};

const yieldMainThread = () => new Promise<void>((r) => { setTimeout(r, 0); });

export function useSessionStream(sessionId: string | null, cwd: string | null, fresh: boolean) {
  const [view, setView] = useState<SessionView | null>(null);
  const curRef = useRef<SessionView | null>(null);
  const loadOlderRef = useRef<(locate?: string) => Promise<boolean>>(async () => false);
  const loadAllOlderRef = useRef<() => Promise<boolean>>(async () => false);

  useEffect(() => {
    if (!sessionId || !cwd) {
      curRef.current = null;
      loadOlderRef.current = async () => false;
      loadAllOlderRef.current = async () => false;
      setView(null);
      return;
    }
    const cached = !fresh ? getHistory(cwd, sessionId) : undefined;
    let alive = true;
    const controller = new AbortController();
    const { signal } = controller;
    let loaded = fresh || !!cached;
    let validating = false;
    let pending: SessionMsg[] = [];
    let validationBuf: SessionMsg[] = [];
    // 失败后可能长期没有重试。超过重放预算不能拿缺事件的首页覆盖当前实时视图。
    let replayOverflow = false;
    let replaySize = 0;
    const resetValidation = (buf: SessionMsg[] = []) => {
      validationBuf = buf;
      replaySize = buf.length;
      replayOverflow = false;
    };
    let historyVersion: string | undefined = cached?.version;
    let loadSeq = 0;
    let headState: 'ready' | 'checking' | 'failed' = 'ready';
    let olderController: AbortController | undefined;
    let requireFreshHead = false;
    let olderInflight: Promise<boolean> | null = null;
    const cur: SessionView = {
      id: sessionId,
      conv: cached ? cached.conv : initState(),
      status: null,
      applied: null,
      context: null,
      contextChecked: fresh,
      queue: [],
      prompts: [],
      delegates: [],
      delegatesKnown: false,
      waiting: null,
      stop: null,
      handoff: null,
      accountSwitch: null,
      replies: {},
      translations: {},
      loading: !fresh && !cached,
      hasMore: cached ? cached.hasMore : false,
      loadingMore: false,
      startLine: cached ? cached.startLine : 0,
      delegateNotes: cached ? cached.delegateNotes : [],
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
        case 'queue':
          cur.queue = m.items;
          cur.compression = m.compression;
          break;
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
        case 'handoff':
          cur.handoff = m.info;
          break;
        case 'account-switch':
          if (m.state === 'done' || m.state === 'cancelled') {
            cur.accountSwitch = null;
          } else {
            cur.accountSwitch = {
              state: m.state,
              ...(m.from !== undefined ? { from: m.from } : {}),
              ...(m.to !== undefined ? { to: m.to } : {}),
              ...(m.phase !== undefined ? { phase: m.phase } : {}),
              ...(m.error !== undefined ? { error: m.error } : {}),
              ...(m.forced !== undefined ? { forced: m.forced } : {}),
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

    let receivedCards = false;
    api.browserCards(sessionId).then(({ cards }) => {
      if (alive && !receivedCards) setBrowserCards(sessionId, cards);
    }).catch(() => {}); // 订阅也会下发完整快照

    const off = socket.on((m) => {
      if (!('sessionId' in m) || m.sessionId !== sessionId) return;
      if (m.t === 'browser_cards') {
        receivedCards = true;
        setBrowserCards(sessionId, m.cards);
        return;
      }
      if (m.t === 'vault_cards') {
        setVaultCards(sessionId, m.cards);
        return;
      }
      if (!loaded && (m.t === 'event' || m.t === 'replay' || m.t === 'status')) {
        pending.push(m);
        // 历史需要知道会话是否仍在跑
        if (m.t === 'status') cur.status = m.status;
        if (m.t === 'replay') cur.status = m.status;
        return;
      }
      // 缓存命中后台校验期间：loaded=true 直接应用，同时留一份副本，若校验替换了 conv 则按原序重放
      if (validating && (m.t === 'event' || m.t === 'replay' || m.t === 'status')) {
        if (!replayOverflow) {
          replaySize += m.t === 'replay' ? 1 + m.events.length : 1;
          if (replaySize <= 16_384) validationBuf.push(m);
          else { replayOverflow = true; validationBuf = []; }
        }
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

    const fetchOlder = (turns: number | 'all', locate?: string): Promise<boolean> => {
      if (!alive || headState !== 'ready' || !cur.hasMore || cur.startLine <= 1) return Promise.resolve(false);
      if (olderInflight) return olderInflight;
      const seq = loadSeq;
      const before = cur.startLine;
      if (!loaded) return Promise.resolve(false); // 分片重放完成前不可启动新一代恢复。
      const directory = directoryOf(historyVersion);
      const ordinary = singleFileVersion(historyVersion);
      // 保留翻页期间收到的实时事件。若目录失效，由首页校验路径接管重放；正常拼页不重放。
      // 单文件请求也可能收到已切换为分段的响应。
      validating = true;
      resetValidation(streamQueue.slice());
      const recover = async (): Promise<boolean> => {
        if (!alive || seq !== loadSeq || cur.startLine !== before) return false;
        requireFreshHead = true;
        dropHistory(cwd, sessionId);
        await loadHistory(true, true);
        // 恢复首页不等于已取回请求的旧页，尤其不能让全量加载或定位循环继续。
        return false;
      };
      const request = new AbortController();
      olderController = request;
      cur.loadingMore = true;
      commit();
      const job = api.history(sessionId, cwd, { turns, before, signal: request.signal, locate })
        .then((r) => {
          if (!alive || seq !== loadSeq) return false;
          if (cur.startLine !== before) return false;
          // 空 locate 也可能是目录错位，必须先验目录，再决定是否消费条目。
          const singlePage = ordinary && singleFileVersion(r.version);
          if (!singlePage && (!directory || directory !== directoryOf(r.version))) return recover();
          if (!singlePage && (!validSegmentPage(r) || !r.range || r.range.endLine >= before
              || (turns === 'all' && r.hasMore) || (!locate && !r.entries?.length))) return recover();
          if (!r.entries || (locate && !r.entries.length)) return false;
          const startTurn = r.range?.startTurn ?? 0;
          const olderNotes: DelegateNoteAt[] = [];
          cur.conv = prependHistory(cur.conv, r.entries, startTurn, cur.delegateNotes, olderNotes, r.peerMsgIds, crossesSegments(r.range));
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
        }, () => ordinary ? false : recover())
        .catch(() => false)
        .finally(() => {
          if (!alive || seq !== loadSeq) return;
          validating = false;
          resetValidation();
          olderController = undefined;
          olderInflight = null;
          cur.loadingMore = false;
          commit();
        });
      olderInflight = job;
      return job;
    };

    // 校验失败不代表已到底。仅在下一次请求时重试一次，重连抢先时不续用旧请求。
    const readyForPaging = (seq: number) => alive && seq === loadSeq && headState === 'ready';

    const loadOlder = async (locate?: string): Promise<boolean> => {
      if (!alive || headState === 'checking') return false;
      const retry = headState === 'failed' ? loadHistory(true, true) : undefined;
      const seq = loadSeq;
      if (retry) await retry;
      if (!readyForPaging(seq)) return false;
      // 重试可能已返回全量或目标所在的首页。
      if (retry && !cur.hasMore) return true;
      if (locate && olderInflight) await olderInflight;
      if (seq !== loadSeq) return false;
      return fetchOlder(HISTORY_PAGE_TURNS, locate);
    };

    const loadAllOlder = async (): Promise<boolean> => {
      if (!alive || headState === 'checking') return false;
      const retry = headState === 'failed' ? loadHistory(true, true) : undefined;
      const seq = loadSeq;
      if (retry) await retry;
      if (olderInflight) await olderInflight;
      if (!readyForPaging(seq)) return false;
      if (!cur.hasMore || cur.startLine <= 1) return true;
      return fetchOlder('all');
    };
    loadOlderRef.current = loadOlder;
    loadAllOlderRef.current = loadAllOlder;

    const applyMsgListSync = (msgs: SessionMsg[]) => {
      batch(() => { for (const m of msgs) apply(m); });
    };

    /** 分片应用大 replay（与一次性 applyReplay 结果完全一致），每片之间让出主线程 */
    const applyReplayChunked = async (
      m: Extract<SessionMsg, { t: 'replay' }>,
      stale: () => boolean,
    ): Promise<boolean> => {
      const events = m.events;
      if (events.length <= PENDING_CHUNK_SIZE) {
        apply(m);
        return true;
      }
      const cuIdx = events.findIndex((e) => isObj(e) && e.type === 'cosyee_user');
      // 无 cosyee_user 且含开轮事件、且已有历史轮：applyReplay 仅 O(1) 重新打开最后一轮，无需分片
      if (cuIdx < 0 && cur.conv.turns.length > 0 && events.some(isTurnStart)) {
        apply(m);
        return true;
      }
      // 含 cosyee_user 时首片包含该事件，使 applyReplay 的裁剪判定与一次性调用完全等价
      const headEnd = cuIdx >= 0 ? Math.max(PENDING_CHUNK_SIZE, cuIdx + 1) : PENDING_CHUNK_SIZE;
      cur.conv = applyReplay(cur.conv, events.slice(0, headEnd));
      for (let i = headEnd; i < events.length; i += PENDING_CHUNK_SIZE) {
        await yieldMainThread();
        if (stale()) return false;
        const slice = events.slice(i, i + PENDING_CHUNK_SIZE);
        batch(() => {
          const now = Date.now();
          for (const e of slice) cur.conv = applyEvent(cur.conv, e, now);
        });
      }
      cur.status = m.status;
      applyJobs();
      return true;
    };

    const finishQueuedChunked = async (initial: SessionMsg[], stale: () => boolean, shouldApplyJobs: boolean) => {
      // 先以普通优先级提交 loading=false，历史正文立即可见
      commit();
      let queue = initial;
      while (queue.length > 0) {
        let idx = 0;
        while (idx < queue.length) {
          const m = queue[idx]!;
          if (m.t === 'replay' && m.events.length > PENDING_CHUNK_SIZE) {
            const cont = await applyReplayChunked(m, stale);
            if (!cont) return;
            idx++;
          } else {
            const start = idx;
            let count = 0;
            while (idx < queue.length && count < PENDING_CHUNK_SIZE) {
              const item = queue[idx]!;
              if (item.t === 'replay' && item.events.length > PENDING_CHUNK_SIZE) break;
              count += item.t === 'replay' ? item.events.length : 1;
              idx++;
            }
            applyMsgListSync(queue.slice(start, idx));
          }
          if (idx < queue.length) {
            await yieldMainThread();
            if (stale()) return;
          }
        }
        // 分片让出期间新到达的消息继续按序排空
        if (pending.length === 0) break;
        queue = pending;
        pending = [];
        await yieldMainThread();
        if (stale()) return;
      }
      if (stale()) return;
      loaded = true;
      if (shouldApplyJobs) applyJobs();
      commit();
    };

    /** 拉历史并重建会话流，期间到达的 event / replay / status 排队，载入后按顺序应用 */
    const loadHistory = (quiet: boolean, validateCache = false) => {
      const seq = ++loadSeq;
      // 同一数字在新目录中可能仍合法。先隔离在途翻页，首页判定前不再使用旧游标。
      headState = 'checking';
      olderController?.abort();
      olderController = undefined;
      olderInflight = null;
      if (cur.loadingMore) {
        cur.loadingMore = false;
        commit();
      }
      const stale = () => !alive || seq !== loadSeq;
      const previousLast = (cur.conv.turnOffset ?? 0) + cur.conv.turns.length - 1;
      const runningAtStart = isRunning();
      const refresh = requireFreshHead;
      const hit = runningAtStart || refresh ? undefined : getHistory(cwd, sessionId);
      if (validateCache) {
        if (!validating) resetValidation(streamQueue.slice());
        validating = true;
      }
      let replaced = false;
      let updatedMeta = false;
      let reportError = !quiet;
      const reqOpts = refresh ? { turns: HISTORY_PAGE_TURNS, bypassPrefetch: true } : runningAtStart
        ? { turns: HISTORY_PAGE_TURNS }
        : { since: hit?.version, turns: HISTORY_PAGE_TURNS };
      return api.history(sessionId, cwd, { ...reqOpts, signal })
        .then(async (r) => {
          if (stale()) return;
          if (r.replies) { cur.replies = r.replies; updatedMeta = true; }
          if (r.translations) { cur.translations = r.translations; updatedMeta = true; }
          // 没变且进程不在跑：直接复用上次构建好的状态（含已加载页范围）
          if (r.unchanged && hit && r.version === hit.version && !isRunning()
              && (singleFileVersion(hit.version) || directoryOf(hit.version) || (!hit.hasMore && hit.startLine <= 1 && hit.version.length < 43))) {
            cur.loadError = undefined;
            if (!validateCache) {
              cur.conv = hit.conv;
              cur.hasMore = hit.hasMore;
              cur.startLine = hit.startLine;
              cur.delegateNotes = hit.delegateNotes;
              replaced = true;
            }
            historyVersion = r.version ?? hit.version;
            return;
          }
          // 没变但进程在跑（缓存是按「已结束」构建的，最后一轮要保持未结束）：重新拉首页
          if (!r.entries) {
            if (refresh) throw new Error('历史记录为空');
            if (validateCache) reportError = true;
            r = await api.history(sessionId, cwd, { turns: HISTORY_PAGE_TURNS, signal });
          }
          if (stale()) return;
          if (!r.entries) throw new Error('历史记录为空');
          if (validateCache && replayOverflow) {
            reportError = true;
            throw new Error('实时事件过多，请重新打开会话');
          }
          if (directoryOf(r.version)) {
            if (!validSegmentPage(r) || (!r.entries.length && r.hasMore)) throw new Error('分段历史首页不完整');
          } else if (refresh && (!singleFileVersion(r.version) || typeof r.hasMore !== 'boolean' || !r.range)) {
            throw new Error('历史首页版本或游标无效');
          }
          // 分段版本包含查询、目录和断点。版本变化或缺失时只采用新首页，不能用旧轮号扩页。
          const sameHead = !!directoryOf(historyVersion) && historyVersion === r.version;
          const ordinary = singleFileVersion(historyVersion) && singleFileVersion(r.version);
          // 跨页时补到断线前的末轮，覆盖未完成的回答，并给旧页拼接提供消息 id 锚点。
          if (!refresh && quiet && (ordinary || (!historyVersion && !r.version && cur.startLine < 2 ** 32 && (r.range?.startLine ?? 0) < 2 ** 32))
              && cur.conv.turns.length && r.range && r.range.startTurn > previousLast) {
            const turns = (r.range.endTurn ?? r.range.startTurn + 1) - previousLast;
            r = await api.history(sessionId, cwd, { signal, turns: turns > 200 ? 'all' : turns });
            if (stale()) return;
            if (!r.entries) throw new Error('历史记录为空');
          }
          if (r.replies) { cur.replies = r.replies; updatedMeta = true; }
          if (r.translations) { cur.translations = r.translations; updatedMeta = true; }
          const running = isRunning();
          const notes: DelegateNoteAt[] = [];
          const pageStart = r.range?.startTurn ?? 0;
          const next = fromHistory(r.entries, {
            running,
            turnOffset: pageStart,
            crossSegment: crossesSegments(r.range),
            meta: r.meta,
            notesOut: notes,
            peerMsgIds: r.peerMsgIds,
          });
          const nextStartLine = r.range?.startLine ?? 0;
          const firstSeq = r.hasMore === true ? segmentOf(nextStartLine) : 0;
          const canKeep = sameHead || (ordinary && singleFileVersion(r.version));
          const kept = !refresh && quiet && canKeep ? keepOlderTurns(cur.conv, next, pageStart, firstSeq) : null;
          if (kept) {
            // 重连补拉 / 缓存校验更新：只替换最新一页，之前向上翻过的更早轮次保留（翻页位置也保留）
            cur.conv = kept;
            // 零轮之前仍可能有纯提示页；已翻到底也不能因首页有前文而重新开放。
            cur.hasMore = cur.hasMore && r.hasMore === true && cur.startLine > 1 && cur.startLine < nextStartLine;
            const seenNote = new Set(notes.map((x) => `${x.n.toolUseId}:${x.at}`));
            cur.delegateNotes = [...cur.delegateNotes.filter((x) => !seenNote.has(`${x.n.toolUseId}:${x.at}`)), ...notes];
          } else {
            cur.conv = next;
            cur.delegateNotes = notes;
            cur.hasMore = r.hasMore === true && nextStartLine > 1;
            cur.startLine = nextStartLine;
          }
          cur.loadError = undefined;
          historyVersion = r.version;
          requireFreshHead = false;
          replaced = true;
          if (r.version && !running) {
            putHistory(cwd, sessionId, r.version, cur.conv, { hasMore: cur.hasMore, startLine: cur.startLine, delegateNotes: cur.delegateNotes });
          } else {
            dropHistory(cwd, sessionId);
          }
        })
        .catch((err: unknown) => {
          // 重连后的补拉 / 后台校验失败：保留当前会话流，只把排队的事件照旧应用上去
          // 保留旧页的真实 hasMore；即使缓存显示已到底，也不能当作本次校验成功。
          if (!stale()) headState = 'failed';
          if (!stale() && reportError) {
            cur.loadError = err instanceof Error ? err.message : String(err);
            updatedMeta = true;
          }
        })
        .finally(() => {
          if (stale()) return;
          if (headState === 'checking') headState = 'ready';
          if (validateCache) {
            // 恢复失败未换正文：事件已作用于旧视图，继续留存供下次真正替换时重放。
            if (!replaced && requireFreshHead) {
              if (updatedMeta) commit();
              return;
            }
            validating = false;
            const buf = validationBuf;
            resetValidation();
            if (!replaced) {
              if (updatedMeta) commit();
              return;
            }
            cancelScheduledFlush();
            streamQueue = [];
            if (countPendingEvents(buf) > PENDING_CHUNK_THRESHOLD) {
              loaded = false;
              pending = [];
              void finishQueuedChunked(buf, stale, true);
              return;
            }
            if (buf.length > 0) applyMsgListSync(buf);
            applyJobs();
            commit();
            return;
          }
          cur.loading = false;
          // 加载期间排队的事件按阈值决定同步或分片应用
          const queued = pending;
          pending = [];
          if (countPendingEvents(queued) > PENDING_CHUNK_THRESHOLD) {
            void finishQueuedChunked(queued, stale, replaced);
            return;
          }
          loaded = true;
          if (queued.length > 0) applyMsgListSync(queued);
          if (replaced) applyJobs(); // 历史载入前就到了的委派快照（会话流被整体替换过，要重放一遍）
          commit();
        });
    };

    // 断线重连（手机切后台 / 锁屏、网络切换、后端重启）：断线期间的实时事件都丢了，服务端只重放当前这一轮，
    // 续轮或断线期间已结束的轮补不回来——在后台重拉一次历史再接上重放，画面保持不动（不清空、不出骨架）
    const offReconnect = socket.onReconnect(() => {
      if (!alive) return;
      flushStream(false);
      // 首次加载还没完成时重连：照常按首次加载处理（失败要报错，否则会停在空白）
      const quiet = !cur.loading;
      // 目录恢复失败后的重连也走同一条校验路径，不能清空尚未重放的实时事件。
      if (!requireFreshHead) {
        validating = false;
        resetValidation();
        loaded = false;
      }
      pending = []; // 断线前排队的 status / replay 已过时，服务端会随重新订阅再发一遍
      // 重新订阅时没有等待就不发 waiting。旧委派仅供展示，等新快照再计数或重放。
      cur.waiting = null;
      cur.delegatesKnown = false;
      commit();
      loadHistory(quiet, requireFreshHead);
    });

    if (!fresh) {
      loadHistory(!!cached, !!cached);
      api.context(sessionId)
        .then((u) => { if (alive && u && !cur.context) cur.context = u; })
        .catch(() => { /* 没有缓存就算了 */ })
        .finally(() => { if (alive) { cur.contextChecked = true; commit(); } });
    }

    return () => {
      alive = false;
      controller.abort();
      olderController?.abort();
      validating = false;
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
  const ensureLoaded = useCallback(async (predicate: (conv: ConvState) => boolean, locate?: string): Promise<boolean> => {
    const startId = curRef.current?.id;
    if (!startId) return false;
    while (curRef.current?.id === startId) {
      if (predicate(curRef.current.conv)) return true;
      // 旧缓存可能已经到底但首页校验失败，是否需要重试由 loadOlder 判断。
      const ok = await loadOlderRef.current(locate);
      if (locate) return curRef.current?.id === startId && predicate(curRef.current.conv);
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
