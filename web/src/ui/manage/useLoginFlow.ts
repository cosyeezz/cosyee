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
  /** 正在执行提交/重试/取消等操作（互斥防重复提交） */
  busy: boolean;
  /** 主动操作失败提示 */
  error: string | null;
  /** 轮询瞬时错误提示（恢复后自动清除） */
  pollError: string | null;
  clearError(): void;
  /** 启动新登录；若同一账号已有进行中流程，自动打开原流程 */
  start(input: StartLoginInput): Promise<LoginFlowView | null>;
  /** 打开并接回指定流程 */
  open(flowId: string): Promise<LoginFlowView | null>;
  /** 关窗但不结束流程，保留在后台可随时接回 */
  hide(): void;
  /** 主动取消/放弃流程 */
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
  const [error, setError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const busyRef = useRef(false);
  const openFlowIdRef = useRef<string | null>(null);
  openFlowIdRef.current = openFlowId;

  const refreshList = useCallback(async () => {
    try {
      const list = await client.listLogins();
      if (mountedRef.current) setFlows(list);
    } catch {
      // 列表刷新失败不覆盖当前弹窗主动报错
    }
  }, [client]);

  const fetchFlow = useCallback(async (flowId: string, isPoll = false): Promise<LoginFlowView | null> => {
    try {
      const view = await client.getLogin(flowId);
      if (!mountedRef.current) return null;
      if (isPoll) setPollError(null);
      if (openFlowIdRef.current === flowId) {
        setActiveFlow(view);
        if (!view) setOpenFlowId(null);
      }
      return view;
    } catch (e) {
      if (!mountedRef.current) return null;
      if (isPoll) setPollError(errorMessage(e));
      else setError(errorMessage(e));
      return null;
    }
  }, [client]);

  useEffect(() => {
    mountedRef.current = true;
    void refreshList();
    const unsub = client.subscribeLoginEvents((event) => {
      void refreshList();
      if (openFlowIdRef.current === event.flowId) {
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

  const runExclusive = useCallback(async <T,>(task: () => Promise<T>): Promise<T | null> => {
    if (busyRef.current) return null;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      return await task();
    } catch (e) {
      if (mountedRef.current) setError(errorMessage(e));
      return null;
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }, []);

  const open = useCallback(async (flowId: string): Promise<LoginFlowView | null> => {
    setError(null);
    setPollError(null);
    openFlowIdRef.current = flowId;
    setOpenFlowId(flowId);
    const view = await fetchFlow(flowId, false);
    void refreshList();
    return view;
  }, [fetchFlow, refreshList]);

  const start = useCallback(async (input: StartLoginInput): Promise<LoginFlowView | null> => {
    if (busyRef.current) return null;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setPollError(null);
    try {
      const view = await client.startLogin(input);
      if (!mountedRef.current) return null;
      openFlowIdRef.current = view.flowId;
      setOpenFlowId(view.flowId);
      setActiveFlow(view);
      void refreshList();
      return view;
    } catch (e) {
      const inProgress = extractLoginInProgress(e);
      if (inProgress) {
        // 同一账号已有登录流程：直接接回该流程
        openFlowIdRef.current = inProgress.flowId;
        if (mountedRef.current) {
          setOpenFlowId(inProgress.flowId);
          setError(null);
        }
        const existing = await fetchFlow(inProgress.flowId, false);
        void refreshList();
        return existing;
      }
      if (mountedRef.current) setError(errorMessage(e));
      return null;
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }, [client, fetchFlow, refreshList]);

  const hide = useCallback(() => {
    openFlowIdRef.current = null;
    setOpenFlowId(null);
    setActiveFlow(null);
    setError(null);
    setPollError(null);
    void refreshList();
  }, [refreshList]);

  const cancel = useCallback(async (flowId: string) => {
    await runExclusive(async () => {
      await client.cancelLogin(flowId);
      if (!mountedRef.current) return;
      if (openFlowIdRef.current === flowId) {
        openFlowIdRef.current = null;
        setOpenFlowId(null);
        setActiveFlow(null);
      }
      await refreshList();
    });
  }, [client, refreshList, runExclusive]);

  const applyView = useCallback((view: LoginFlowView | null) => {
    if (!mountedRef.current) return;
    if (view && openFlowIdRef.current === view.flowId) {
      setActiveFlow(view);
    }
    void refreshList();
  }, [refreshList]);

  const submitCode = useCallback((flowId: string, code: string) => runExclusive(async () => {
    const view = await client.submitLoginCode(flowId, code);
    applyView(view);
    return view;
  }), [client, applyView, runExclusive]);

  const submitAnswer = useCallback((flowId: string, promptId: string, value: string) => runExclusive(async () => {
    const view = await client.submitLoginAnswer(flowId, promptId, value);
    applyView(view);
    return view;
  }), [client, applyView, runExclusive]);

  const confirmInstallVm = useCallback((flowId: string) => runExclusive(async () => {
    const view = await client.confirmInstallVm(flowId);
    applyView(view);
    return view;
  }), [client, applyView, runExclusive]);

  const retry = useCallback((flowId: string) => runExclusive(async () => {
    const view = await client.retryLogin(flowId);
    applyView(view);
    return view;
  }), [client, applyView, runExclusive]);

  const updateRoute = useCallback((flowId: string, route: Route) => runExclusive(async () => {
    const view = await client.updateLoginRoute(flowId, route);
    applyView(view);
    return view;
  }), [client, applyView, runExclusive]);

  const resolveDuplicate = useCallback((flowId: string, decision: 'use-new' | 'discard') => runExclusive(async () => {
    const view = await client.resolveDuplicate(flowId, decision);
    if (!mountedRef.current) return view;
    if (decision === 'discard' || !isFlowActive(view.status)) {
      if (decision === 'discard' && openFlowIdRef.current === flowId) {
        openFlowIdRef.current = null;
        setOpenFlowId(null);
        setActiveFlow(null);
      } else {
        applyView(view);
      }
    } else {
      applyView(view);
    }
    void refreshList();
    return view;
  }), [client, applyView, refreshList, runExclusive]);

  return {
    flows,
    openFlowId,
    activeFlow,
    busy,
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
