// 统一登录流程 Hook：一处管理列表摘要、事件订阅、低频兜底轮询、关窗不中断、接回已有流程、取消与防重提交。
// 敏感信息（登录地址、授权码、设备码、邮箱提示）仅存在组件内存 activeFlow 中，绝不写入日志、本地存储或地址栏。
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  LoginFlowSummary,
  LoginFlowView,
  Route,
  StartLoginInput,
} from '@cosyee/shared';
import { extractLoginInProgress, type ManageClient } from './client';
import { isFlowActive } from './logic';

const POLL_INTERVAL_MS = 1000;

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return '操作失败，请重试';
}

export interface UseLoginFlowResult {
  /** 全部进行中流程的脱敏摘要 */
  flows: LoginFlowSummary[];
  /** 当前弹窗展示的 flowId；null 表示窗口关闭 */
  openFlowId: string | null;
  /** 当前弹窗展示的完整流程视图（仅存组件内存） */
  activeFlow: LoginFlowView | null;
  /** 正在读取目标流程（用于展示加载态，区分读取失败） */
  loadingFlow: boolean;
  /** 正在执行提交/重试/装虚拟机等操作（互斥防重复提交；不阻塞取消） */
  busy: boolean;
  /** 是否有流程正在取消（独立于 busy，只防同一流程重复点取消） */
  cancelling: boolean;
  /** 正在取消中的流程 ID 集合（取消期间禁止在列表里点“继续登录”） */
  cancellingIds: ReadonlySet<string>;
  /** 主动操作失败提示（窗口打开时显示在弹窗内，窗口关闭时显示在账号页） */
  error: string | null;
  /** 轮询瞬时错误提示（恢复后自动清除） */
  pollError: string | null;
  /** 非错误类流程提示（如流程已结束） */
  notice: string | null;
  clearError(): void;
  clearNotice(): void;
  /** 启动新登录；若同一账号已有进行中流程，自动打开原流程；请求未返回前若用户关窗或切到别的流程则不再弹出 */
  start(input: StartLoginInput): Promise<LoginFlowView | null>;
  /** 打开并接回指定流程（推进窗口代数并立即清空旧流程内容） */
  open(flowId: string): Promise<LoginFlowView | null>;
  /** 关窗但不结束流程，保留在后台可随时接回 */
  hide(): void;
  /** 主动取消/放弃流程（独立于 busy，任何时候都能发出；失败时撤销取消中状态并提示原因） */
  cancel(flowId: string): Promise<void>;
  /** 同步提交授权码 */
  submitCode(flowId: string, code: string): Promise<LoginFlowView | null>;
  /** 回答登录流程提问 */
  submitAnswer(flowId: string, promptId: string, value: string): Promise<LoginFlowView | null>;
  /** 同意安装虚拟机 */
  confirmInstallVm(flowId: string): Promise<LoginFlowView | null>;
  /** 重试当前流程 */
  retry(flowId: string): Promise<LoginFlowView | null>;
  /** 节点不通时换出口 */
  updateRoute(flowId: string, route: Route): Promise<LoginFlowView | null>;
  /** 发现重复账号时做出选择 */
  resolveDuplicate(flowId: string, decision: 'use-new' | 'discard'): Promise<LoginFlowView | null>;
}

export function useLoginFlow(client: ManageClient): UseLoginFlowResult {
  const [flows, setFlows] = useState<LoginFlowSummary[]>([]);
  const [openFlowId, setOpenFlowId] = useState<string | null>(null);
  const [activeFlow, setActiveFlow] = useState<LoginFlowView | null>(null);
  const [loadingFlow, setLoadingFlow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [cancellingIds, setCancellingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const busyRef = useRef(false);
  const openFlowIdRef = useRef<string | null>(null);
  openFlowIdRef.current = openFlowId;

  /** 窗口代数：每次 hide()、open()、当前窗 cancel() 递增，确保旧请求晚到后不会抢走或重新弹出窗口 */
  const windowGenRef = useRef(0);

  /** 每个流程的请求序号（单调递增），只接受不早于最近一次已采用结果的回复 */
  const nextReqSeqRef = useRef(0);
  const appliedFlowSeqRef = useRef<Map<string, number>>(new Map());

  /** listLogins 独立序号，防止旧列表回复覆盖新列表 */
  const nextListSeqRef = useRef(0);
  const appliedListSeqRef = useRef(0);

  /** 正在取消中的流程集合（只防同一流程重复取消，失败或完成后立即移除，不再永久封锁） */
  const cancellingFlowsRef = useRef<Set<string>>(new Set());

  const syncCancellingIds = useCallback(() => {
    if (!mountedRef.current) return;
    setCancellingIds(new Set(cancellingFlowsRef.current));
  }, []);

  const adoptFlowView = useCallback((
    flowId: string,
    seq: number,
    view: LoginFlowView | null,
    reopenIfGen?: number,
  ): boolean => {
    if (!mountedRef.current) return false;
    const lastApplied = appliedFlowSeqRef.current.get(flowId) ?? 0;
    if (seq < lastApplied) return false;
    appliedFlowSeqRef.current.set(flowId, seq);

    if (reopenIfGen !== undefined) {
      if (windowGenRef.current !== reopenIfGen) return false;
      openFlowIdRef.current = flowId;
      setOpenFlowId(flowId);
    }

    if (openFlowIdRef.current === flowId) {
      setLoadingFlow(false);
      setActiveFlow(view);
      if (!view) {
        openFlowIdRef.current = null;
        setOpenFlowId(null);
        setNotice('这次登录已经结束');
      }
    }
    return true;
  }, []);

  const refreshList = useCallback(async () => {
    const seq = ++nextListSeqRef.current;
    try {
      const list = await client.listLogins();
      if (!mountedRef.current) return;
      if (seq < appliedListSeqRef.current) return;
      appliedListSeqRef.current = seq;
      setFlows(list);
    } catch {
      // 列表刷新失败不覆盖当前弹窗主动报错
    }
  }, [client]);

  const fetchFlow = useCallback(async (
    flowId: string,
    isPoll = false,
    expectedGen?: number,
  ): Promise<LoginFlowView | null> => {
    const seq = ++nextReqSeqRef.current;
    try {
      const view = await client.getLogin(flowId);
      if (!mountedRef.current) return null;
      if (expectedGen !== undefined && windowGenRef.current !== expectedGen) return null;
      const adopted = adoptFlowView(flowId, seq, view);
      if (adopted && isPoll) setPollError(null);
      return view;
    } catch (e) {
      if (!mountedRef.current) return null;
      if (expectedGen !== undefined && windowGenRef.current !== expectedGen) return null;
      const lastApplied = appliedFlowSeqRef.current.get(flowId) ?? 0;
      if (seq < lastApplied) return null;
      if (openFlowIdRef.current === flowId) {
        if (!isPoll) setLoadingFlow(false);
        if (isPoll) setPollError(errorMessage(e));
        else setError(errorMessage(e));
      }
      return null;
    }
  }, [client, adoptFlowView]);

  useEffect(() => {
    mountedRef.current = true;
    void refreshList();
    const unsub = client.subscribeLoginEvents((event) => {
      void refreshList();
      if (openFlowIdRef.current === event.flowId && !cancellingFlowsRef.current.has(event.flowId)) {
        void fetchFlow(event.flowId, true, windowGenRef.current);
      }
    });
    return () => {
      mountedRef.current = false;
      unsub();
    };
  }, [client, refreshList, fetchFlow]);

  // 兜底轮询：仅在弹窗打开且流程处于等待/准备/安装状态时启用，防止事件丢失
  const shouldPoll = !!openFlowId
    && !!activeFlow
    && activeFlow.flowId === openFlowId
    && (activeFlow.status === 'installing' || activeFlow.status === 'preparing' || activeFlow.status === 'waiting');

  useEffect(() => {
    if (!shouldPoll || !openFlowId) return;
    const id = openFlowId;
    const gen = windowGenRef.current;
    const timer = window.setInterval(() => {
      void fetchFlow(id, true, gen);
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [shouldPoll, openFlowId, fetchFlow]);

  const runExclusive = useCallback(async <T,>(
    flowId: string,
    task: (seq: number) => Promise<T>,
  ): Promise<T | null> => {
    if (busyRef.current) return null;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const seq = ++nextReqSeqRef.current;
    try {
      return await task(seq);
    } catch (e) {
      const lastApplied = appliedFlowSeqRef.current.get(flowId) ?? 0;
      if (mountedRef.current && seq >= lastApplied && openFlowIdRef.current === flowId) {
        setError(errorMessage(e));
      }
      return null;
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }, []);

  const open = useCallback(async (flowId: string): Promise<LoginFlowView | null> => {
    // 取消进行中禁止重新打开该流程
    if (cancellingFlowsRef.current.has(flowId)) return null;
    setError(null);
    setPollError(null);
    setNotice(null);
    // 推进窗口代数，防止先前在途的 start() 晚到后抢走当前窗口
    const gen = ++windowGenRef.current;
    // 切换流程时立即清空上一个流程的视图，避免短暂露出旧网址/设备码
    setActiveFlow((prev) => (prev?.flowId === flowId ? prev : null));
    setLoadingFlow(true);
    openFlowIdRef.current = flowId;
    setOpenFlowId(flowId);
    const view = await fetchFlow(flowId, false, gen);
    if (mountedRef.current && windowGenRef.current === gen) {
      setLoadingFlow(false);
    }
    void refreshList();
    return view;
  }, [fetchFlow, refreshList]);

  const start = useCallback(async (input: StartLoginInput): Promise<LoginFlowView | null> => {
    if (busyRef.current) return null;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setPollError(null);
    setNotice(null);
    const gen = windowGenRef.current;
    const seq = ++nextReqSeqRef.current;
    try {
      const view = await client.startLogin(input);
      if (!mountedRef.current) return null;
      // 如果用户在请求未返回前已经关窗或打开了另一条流程，只刷新后台列表，不再把窗口弹出
      adoptFlowView(view.flowId, seq, view, gen);
      void refreshList();
      return view;
    } catch (e) {
      const inProgress = extractLoginInProgress(e);
      if (inProgress) {
        // 同一账号已有登录流程：仅在窗口代数未变时自动接回打开
        if (windowGenRef.current !== gen) {
          void refreshList();
          return null;
        }
        setActiveFlow((prev) => (prev?.flowId === inProgress.flowId ? prev : null));
        setLoadingFlow(true);
        openFlowIdRef.current = inProgress.flowId;
        if (mountedRef.current) {
          setOpenFlowId(inProgress.flowId);
          setError(null);
        }
        const existing = await fetchFlow(inProgress.flowId, false, gen);
        if (mountedRef.current && windowGenRef.current === gen) {
          setLoadingFlow(false);
        }
        void refreshList();
        return existing;
      }
      if (mountedRef.current && windowGenRef.current === gen) {
        setError(errorMessage(e));
      }
      return null;
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }, [client, adoptFlowView, fetchFlow, refreshList]);

  const hide = useCallback(() => {
    windowGenRef.current += 1;
    openFlowIdRef.current = null;
    setOpenFlowId(null);
    setActiveFlow(null);
    setLoadingFlow(false);
    setError(null);
    setPollError(null);
    void refreshList();
  }, [refreshList]);

  const cancel = useCallback(async (flowId: string) => {
    // 取消独立于 runExclusive，不检查 busyRef，只防同一流程重复取消
    if (cancellingFlowsRef.current.has(flowId)) return;
    cancellingFlowsRef.current.add(flowId);
    syncCancellingIds();
    // 推进序号，确保取消前已发出的在途请求晚到后全部被丢弃（不依赖永久标记）
    appliedFlowSeqRef.current.set(flowId, ++nextReqSeqRef.current);
    if (openFlowIdRef.current === flowId) {
      windowGenRef.current += 1;
      openFlowIdRef.current = null;
      if (mountedRef.current) {
        setOpenFlowId(null);
        setActiveFlow(null);
        setLoadingFlow(false);
        setError(null);
        setPollError(null);
      }
    }
    try {
      await client.cancelLogin(flowId);
    } catch (e) {
      // 取消失败时将原因显示出来（窗口已关则由账号页提示条展示），且在 finally 中撤销取消中标记
      if (mountedRef.current) {
        setError(errorMessage(e));
      }
    } finally {
      cancellingFlowsRef.current.delete(flowId);
      syncCancellingIds();
      await refreshList();
    }
  }, [client, refreshList, syncCancellingIds]);

  const submitCode = useCallback((flowId: string, code: string) => runExclusive(flowId, async (seq) => {
    const view = await client.submitLoginCode(flowId, code);
    adoptFlowView(flowId, seq, view);
    void refreshList();
    return view;
  }), [client, adoptFlowView, refreshList, runExclusive]);

  const submitAnswer = useCallback((flowId: string, promptId: string, value: string) => runExclusive(flowId, async (seq) => {
    const view = await client.submitLoginAnswer(flowId, promptId, value);
    adoptFlowView(flowId, seq, view);
    void refreshList();
    return view;
  }), [client, adoptFlowView, refreshList, runExclusive]);

  const confirmInstallVm = useCallback((flowId: string) => runExclusive(flowId, async (seq) => {
    const view = await client.confirmInstallVm(flowId);
    adoptFlowView(flowId, seq, view);
    void refreshList();
    return view;
  }), [client, adoptFlowView, refreshList, runExclusive]);

  const retry = useCallback((flowId: string) => runExclusive(flowId, async (seq) => {
    const view = await client.retryLogin(flowId);
    adoptFlowView(flowId, seq, view);
    void refreshList();
    return view;
  }), [client, adoptFlowView, refreshList, runExclusive]);

  const updateRoute = useCallback((flowId: string, route: Route) => runExclusive(flowId, async (seq) => {
    const view = await client.updateLoginRoute(flowId, route);
    adoptFlowView(flowId, seq, view);
    void refreshList();
    return view;
  }), [client, adoptFlowView, refreshList, runExclusive]);

  const resolveDuplicate = useCallback((flowId: string, decision: 'use-new' | 'discard') => runExclusive(flowId, async (seq) => {
    const view = await client.resolveDuplicate(flowId, decision);
    if (!mountedRef.current) return view;
    const lastApplied = appliedFlowSeqRef.current.get(flowId) ?? 0;
    if (seq < lastApplied) return view;
    if (decision === 'discard' || !isFlowActive(view.status)) {
      if (decision === 'discard' && openFlowIdRef.current === flowId) {
        appliedFlowSeqRef.current.set(flowId, seq);
        openFlowIdRef.current = null;
        setOpenFlowId(null);
        setActiveFlow(null);
      } else {
        adoptFlowView(flowId, seq, view);
      }
    } else {
      adoptFlowView(flowId, seq, view);
    }
    void refreshList();
    return view;
  }), [client, adoptFlowView, refreshList, runExclusive]);

  return {
    flows,
    openFlowId,
    activeFlow,
    loadingFlow,
    busy,
    cancelling: cancellingIds.size > 0,
    cancellingIds,
    error,
    pollError,
    notice,
    clearError: useCallback(() => setError(null), []),
    clearNotice: useCallback(() => setNotice(null), []),
    start,
    open,
    hide,
    cancel,
    submitCode,
    submitAnswer,
    confirmInstallVm,
    retry,
    updateRoute,
    resolveDuplicate,
  };
}
