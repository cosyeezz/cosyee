// 当前打开的会话：订阅 WS、加载历史、把实时事件交给 reducer。
// 时序：先挂监听再 subscribe（后端先发 status，若本轮未结束再发 replay），同时拉历史；
// 历史回来之前收到的 event / replay / status 先排队，历史载入后按顺序应用，避免与历史重复或丢失。
import { startTransition, useCallback, useEffect, useRef, useState } from 'react';
import type { AppliedSettings, ContextUsage, DelegateJobInfo, PendingPrompt, QueueItem, ReplyMap, RunStatus, ServerMsg, StopInfo } from '@cosyee/shared';
import { api, socket } from '../core/api';
import { dropHistory, getHistory, putHistory } from '../core/historyCache';
import { applyDelegates, applyEvent, applyReplay, applyStatus, batch, fromHistory, initState, type ConvState } from '../core/reducer';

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
  /** 会话因错误停止与自动重试的状态（后端推送；没有记录为 null） */
  stop: StopInfo | null;
  /** 本会话已发出的回复关系（回复消息 id → 原文列表） */
  replies: ReplyMap;
  /** 历史加载中 */
  loading: boolean;
  loadError?: string;
}

type SessionMsg = Extract<ServerMsg, { sessionId: string }>;

/**
 * @param fresh 本页新建、还没有磁盘记录的会话：不拉历史，直接从空状态开始
 */
export function useSessionStream(sessionId: string | null, cwd: string | null, fresh: boolean) {
  const [view, setView] = useState<SessionView | null>(null);
  const curRef = useRef<SessionView | null>(null);

  useEffect(() => {
    if (!sessionId || !cwd) {
      curRef.current = null;
      setView(null);
      return;
    }
    let alive = true;
    let loaded = fresh;
    let pending: SessionMsg[] = [];
    const cur: SessionView = {
      id: sessionId, conv: initState(), status: null, applied: null, context: null, contextChecked: fresh, queue: [], prompts: [], delegates: [], delegatesKnown: false, stop: null, replies: {}, loading: !fresh,
    };
    curRef.current = cur;
    const commit = () => { if (alive) setView({ ...cur }); };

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
          cur.conv = applyStatus(cur.conv, m.status, m.error, now);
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
      apply(m);
      commit();
    });
    socket.send({ t: 'subscribe', sessionId });
    commit();

    const isRunning = () => cur.status === 'running' || cur.status === 'starting';
    /** 拉历史并重建会话流，期间到达的 event / replay / status 排队，载入后按顺序应用 */
    let loadSeq = 0;
    const loadHistory = (quiet: boolean) => {
      const seq = ++loadSeq;
      const stale = () => !alive || seq !== loadSeq;
      const hit = getHistory(cwd, sessionId);
      let ok = false;
      api.history(sessionId, cwd, hit?.version)
        .then(async (r) => {
          if (stale()) return;
          if (r.replies) cur.replies = r.replies;
          // 没变且进程不在跑：直接复用上次构建好的状态
          if (r.unchanged && hit && !isRunning()) {
            cur.conv = hit.conv;
            ok = true;
            return;
          }
          // 没变但进程在跑（缓存是按「已结束」构建的，最后一轮要保持未结束）：重新拉完整历史
          if (!r.entries) r = await api.history(sessionId, cwd);
          if (stale()) return;
          if (r.replies) cur.replies = r.replies;
          if (!r.entries) throw new Error('历史记录为空');
          const running = isRunning();
          cur.conv = fromHistory(r.entries, { running });
          ok = true;
          if (r.version && !running) putHistory(cwd, sessionId, r.version, cur.conv);
          else dropHistory(cwd, sessionId);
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
      off();
      offReconnect();
      socket.send({ t: 'unsubscribe', sessionId });
    };
  }, [sessionId, cwd, fresh]);

  /** 外部补丁（例如手动刷新上下文后写回） */
  const patch = useCallback((fn: (v: SessionView) => void) => {
    const cur = curRef.current;
    if (!cur) return;
    fn(cur);
    setView({ ...cur });
  }, []);

  return { view, patch };
}
