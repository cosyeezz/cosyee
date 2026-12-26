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
  /** 正在执行提交/重试/装虚拟机等操作（互斥防重复提交；不阻塞取消） */
  busy: boolean;
  /** 正在取消当前流程（独立于 busy，只防同一流程重复点取消） */
  cancelling: boolean;
  /** 主动操作失败提示 */
  error: string | null;
  /** 轮询瞬时错误提示（恢复后自动清除） */
  pollError: string | null;
  clearError(): void;
  /** 启动新登录；若同一账号已有进行中流程，自动打开原流程；请求未返回前若用户关窗则不再弹出 */
  start(input: StartLoginInput): Promise<LoginFlowView | null>;
  /** 打开并接回指定流程（切换流程时立即清空旧流程内容） */
  open(flowId: string): Promise<LoginFlowView | null>;
  /** 关窗但不结束流程，保留在后台可随时接回 */
  hide(): void;
  /** 主动取消/放弃流程（独立于 busy，任何时候都能发出，自己防重复） */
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
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const busyRef = useRef(false);
  const openFlowIdRef = useRef<string | null>(null);
  openFlowIdRef.current = openFlowId;

  /** 窗口打开/关闭代数：每次 hide() 递增，确保关窗前发出的 start/open 晚到后不再把窗口弹出 */
  const windowGenRef = useRef(0);

  /** 每个流程的请求序号（单调递增），只接受不早于最近一次已采用结果的回复 */
  const nextReqSeqRef = useRef(0);
  const appliedFlowSeqRef = useRef<Map<string, number>>(new Map());

  /** listLogins 独立序号，防止旧列表回复覆盖新列表 */
  const nextListSeqRef = useRef(0);
  const appliedListSeqRef = useRef(0);

  /** 取消防重与已取消集合：取消独立于 busy，发出后先前晚到的请求不得再改界面或弹窗 */
  const cancellingFlowsRef = useRef<Set<string>>(new Set());
  const cancelledFlowsRef = useRef<Set<string>>(new Set());

  const adoptFlowView = useCallback((flowId: string, seq: number, view: LoginFlowView | null, reopenIfGen?: number): boolean => {
    if (!mountedRef.current) return false;
    if (cancelledFlowsRef.current.has(flowId)) return false;
    const lastApplied = appliedFlowSeqRef.current.get(flowId) ?? 0;
    if (seq < lastApplied) return false;
    appliedFlowSeqRef.current.set(flowId, seq);

    if (reopenIfGen !== undefined) {
      if (windowGenRef.current !== reopenIfGen) return false;
      openFlowIdRef.current = flowId;
      setOpenFlowId(flowId);
    }

    if (openFlowIdRef.current === flowId) {
      setActiveFlow(view);
      if (!view) {
        openFlowIdRef.current = null;
        setOpenFlowId(null);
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
      if (cancelledFlowsRef.current.has(flowId)) return null;
      if (expectedGen !== undefined && windowGenRef.current !== expectedGen) return null;
      if (isPoll) setPollError(null);
      adoptFlowView(flowId, seq, view);
      return view;
    } catch (e) {
      if (!mountedRef.current) return null;
      if (cancelledFlowsRef.current.has(flowId)) return null;
      if (expectedGen !== undefined && windowGenRef.current !== expectedGen) return null;
      if (openFlowIdRef.current === flowId) {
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
      if (openFlowIdRef.current === event.flowId && !cancelledFlowsRef.current.has(event.flowId)) {
        void fetchFlow(event.flowId, true);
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
    const timer = window.setInterval(() => {
      void fetchFlow(id, true);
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
      if (mountedRef.current && !cancelledFlowsRef.current.has(flowId) && openFlowIdRef.current === flowId) {
        setError(errorMessage(e));
      }
      return null;
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }, []);

  const open = useCallback(async (flowId: string): Promise<LoginFlowView | null> => {
    setError(null);
    setPollError(null);
    const gen = windowGenRef.current;
    // 切换流程时立即清空上一个流程的视图，避免短暂露出旧网址/设备码
    setActiveFlow((prev) => (prev?.flowId === flowId ? prev : null));
    openFlowIdRef.current = flowId;
    setOpenFlowId(flowId);
    const view = await fetchFlow(flowId, false, gen);
    void refreshList();
    return view;
  }, [fetchFlow, refreshList]);

  const start = useCallback(async (input: StartLoginInput): Promise<LoginFlowView | null> => {
    if (busyRef.current) return null;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setPollError(null);
    const gen = windowGenRef.current;
    const seq = ++nextReqSeqRef.current;
    try {
      const view = await client.startLogin(input);
      if (!mountedRef.current) return null;
      // 如果用户在请求未返回前已经关闭窗口，只刷新后台列表，不再把窗口弹出
      adoptFlowView(view.flowId, seq, view, gen);
      void refreshList();
      return view;
    } catch (e) {
      const inProgress = extractLoginInProgress(e);
      if (inProgress) {
        // 同一账号已有登录流程：仅在窗口未被用户关闭时自动接回打开
        if (windowGenRef.current !== gen) {
          void refreshList();
          return null;
        }
        setActiveFlow((prev) => (prev?.flowId === inProgress.flowId ? prev : null));
        openFlowIdRef.current = inProgress.flowId;
        if (mountedRef.current) {
          setOpenFlowId(inProgress.flowId);
          setError(null);
        }
        const existing = await fetchFlow(inProgress.flowId, false, gen);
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
    setError(null);
    setPollError(null);
    void refreshList();
  }, [refreshList]);

  const cancel = useCallback(async (flowId: string) => {
    // 取消独立于 runExclusive，不检查 busyRef，只防同一流程重复取消
    if (cancellingFlowsRef.current.has(flowId)) return;
    cancellingFlowsRef.current.add(flowId);
    cancelledFlowsRef.current.add(flowId);
    // 推进序号，确保该流程先前尚未返回的任何请求晚到后都被丢弃
    appliedFlowSeqRef.current.set(flowId, ++nextReqSeqRef.current);
    if (mountedRef.current) setCancelling(true);
    if (openFlowIdRef.current === flowId) {
      windowGenRef.current += 1;
      openFlowIdRef.current = null;
      if (mountedRef.current) {
        setOpenFlowId(null);
        setActiveFlow(null);
        setError(null);
        setPollError(null);
      }
    }
    try {
      await client.cancelLogin(flowId);
      await refreshList();
    } catch (e) {
      if (mountedRef.current && openFlowIdRef.current === flowId) {
        setError(errorMessage(e));
      }
    } finally {
      cancellingFlowsRef.current.delete(flowId);
      if (mountedRef.current) setCancelling(cancellingFlowsRef.current.size > 0);
    }
  }, [client, refreshList]);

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
    if (!mountedRef.current || cancelledFlowsRef.current.has(flowId)) return view;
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
    busy,
    cancelling,
    error,
    pollError,
    clearError: useCallback(() => setError(null), []),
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
