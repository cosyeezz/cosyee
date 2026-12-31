// 统一登录流程 Hook：以“窗口编号 + 流程编号”统一管理所有操作归属。
// 规则：每次打开/切换/关闭窗口（含新增草稿、接回流程、直接重登、关窗）都推进窗口编号；
// 每个在途操作记住自己的 (窗口编号, 流程编号)，返回时两者都匹配才改当前窗口，否则只刷新列表或触发新窗口重读。
// 敏感信息（登录地址、授权码、设备码、密钥、邮箱提示）仅存在组件内存，绝不写入日志、本地存储或错误回显。
// 脱敏规则：本页打开期间提交过的敏感值都登记在 secretsRef（只在内存，卸载即清）；
// 服务端返回的任何文字（流程视图、列表摘要、各类错误）进入状态或返回给调用方之前，一律经 cleanText / cleanView / cleanSummary。
import { discardProfileBinding } from '../sidebar/authProfile';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  LoginFlowSummary,
  LoginFlowView,
  Route,
  StartLoginInput,
} from '@cosyee/shared';
import { extractLoginInProgress, type ManageClient } from './client';

const POLL_INTERVAL_MS = 1000;
const MIN_REDACT_LEN = 4;
const REDACTED_MARK = '［已隐藏］';

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return '操作失败，请重试';
}

/** 同一个敏感值在错误文字里可能出现的写法：原文、网址编码、表单编码、JSON 转义 */
function secretVariants(value: string): string[] {
  const out = [value, JSON.stringify(value).slice(1, -1)];
  try {
    const component = encodeURIComponent(value);
    const form = new URLSearchParams([['v', value]]).toString().slice(2);
    for (const encoded of [component, encodeURI(value), form, form.replace(/\+/g, '%20')]) {
      out.push(encoded, encoded.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase()));
    }
  } catch {
    // 忽略无法编码的孤立代理项
  }
  return out;
}

/**
 * 把提交过的密钥、授权码等敏感值（含首尾空白差异与各种编码写法）替换为「［已隐藏］」。
 * 少于 4 个字符的值不替换，避免把正常中文/英文错误句打碎。
 */
export function sanitizeErrorText(message: string, secrets?: Iterable<string>): string {
  if (!message || !secrets) return message;
  const candidates = new Set<string>();
  for (const raw of secrets) {
    for (const value of [raw, raw.trim()]) {
      if (value.trim().length < MIN_REDACT_LEN) continue;
      for (const variant of secretVariants(value)) candidates.add(variant);
    }
  }
  let out = message;
  for (const token of [...candidates].sort((x, y) => y.length - x.length)) {
    out = out.split(token).join(REDACTED_MARK);
  }
  return out;
}

/** 登录必须原样使用或展示的字段：编号、枚举、登录地址、设备码。其余文字字段一律脱敏，新增字段默认也脱敏 */
const VERBATIM_FIELDS: ReadonlySet<string> = new Set([
  'flowId', 'kind', 'family', 'route', 'mode', 'status', 'targetAccountId', 'accountId',
  'url', 'userCode', 'method', 'id', 'existingAccountId', 'existingPlace',
]);

function cleanFields<T>(value: T, cleanText: (text: string) => string): T {
  if (typeof value === 'string') return cleanText(value) as T;
  if (Array.isArray(value)) return value.map((item) => cleanFields(item, cleanText)) as T;
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => [key, VERBATIM_FIELDS.has(key) ? v : cleanFields(v, cleanText)]),
  ) as T;
}

function markStopping(view: LoginFlowView | null, update: Pick<LoginFlowView, 'flowId' | 'updatedAt'>) {
  return view?.flowId === update.flowId && view.updatedAt <= update.updatedAt
    ? { ...view, stopping: true, updatedAt: update.updatedAt, waiting: undefined, duplicate: undefined } : view;
}

export interface StartLoginOptions {
  /** 来自草稿弹窗时传入其占有的窗口编号；未传时（如直接重登）自动推进新窗口编号 */
  windowGen?: number;
  /** 本次提交的敏感字段值（仅存组件内存，用于回显脱敏） */
  secrets?: readonly string[];
}

type LoginIssue = Pick<LoginFlowView, 'code' | 'details'>;

function loginIssue(error: unknown): LoginIssue | undefined {
  if (!error || typeof error !== 'object') return;
  const body = ('body' in error && error.body || error) as LoginIssue;
  if (body.code === 'ACCOUNT_ALREADY_AUTHORIZED' || body.code === 'ACCOUNT_ROUTE_FIXED') return body;
}

export interface UseLoginFlowResult {
  issue?: LoginIssue;
  cleanText: (text: string) => string;
  /** 全部进行中流程的脱敏摘要 */
  flows: LoginFlowSummary[];
  /** 登录列表读取失败原因（首次失败或刷新失败时在账号页展示，保留旧列表） */
  listError: string | null;
  listReady: boolean;
  /** 当前弹窗展示的 flowId；null 表示窗口关闭 */
  openFlowId: string | null;
  /** 当前弹窗展示的完整流程视图（仅存组件内存） */
  activeFlow: LoginFlowView | null;
  /** 正在读取目标流程（用于展示加载态，区分读取失败） */
  loadingFlow: boolean;
  /** 正在执行提交/重试/装虚拟机等操作（互斥防重复提交；不阻塞取消） */
  busy: boolean;
  /** 正在取消中的流程 ID 集合（按流程编号判断，互不影响其他流程的按钮） */
  cancellingIds: ReadonlySet<string>;
  /** 主动操作失败提示（窗口打开时显示在弹窗内，窗口关闭时显示在账号页） */
  error: string | null;
  /** 取消失败提示：只在账号页显示，不混进当时打开着的其他登录窗口 */
  cancelError: string | null;
  /** 轮询瞬时错误提示（恢复后自动清除） */
  pollError: string | null;
  /** 非错误类流程提示（如流程已结束） */
  notice: string | null;
  clearError(): void;
  clearNotice(): void;
  /** 重试读取登录列表 */
  retryList(): Promise<void>;
  /** 占有新的窗口编号（打开新增草稿或表单重登草稿时调用），使先前的在途登录请求归属失效 */
  claimWindow(): number;
  /** 启动新登录；若同一账号已有进行中流程，仅在窗口编号未变时自动接回打开 */
  start(input: StartLoginInput, options?: StartLoginOptions): Promise<LoginFlowView | null>;
  /** 打开并接回指定流程（推进窗口编号并立即清空旧流程内容） */
  open(flowId: string): Promise<LoginFlowView | null>;
  /** 关窗但不结束流程，保留在后台可随时接回 */
  hide(): void;
  /** 主动取消/放弃流程（独立于 busy，任何时候都能发出；失败时撤销取消中状态并提示原因） */
  cancel(flowId: string): Promise<void>;
  /** 同步提交授权码 */
  submitCode(flowId: string, code: string): Promise<LoginFlowView | null>;
  /** 回答登录流程提问（sensitive=true 时错误文字脱敏） */
  submitAnswer(flowId: string, promptId: string, value: string, sensitive?: boolean): Promise<LoginFlowView | null>;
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
  const [listReady, setListReady] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [openFlowId, setOpenFlowId] = useState<string | null>(null);
  const [activeFlow, setActiveFlow] = useState<LoginFlowView | null>(null);
  const [loadingFlow, setLoadingFlow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [cancellingIds, setCancellingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  const [issue, setIssue] = useState<LoginIssue>();
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const busyRef = useRef(false);
  const foreign = useRef(new Set<string>());
  const openFlowIdRef = useRef<string | null>(null);
  openFlowIdRef.current = openFlowId;

  /** 窗口编号：每次打开草稿、接回流程、直接重登、关窗、取消当前窗都递增 */
  const windowGenRef = useRef(0);

  /** 每个流程的请求序号（单调递增），只接受不早于最近一次已采用结果的回复 */
  const nextReqSeqRef = useRef(0);
  const appliedFlowSeqRef = useRef<Map<string, number>>(new Map());

  /** listLogins 独立序号，防止旧列表回复覆盖新列表 */
  const nextListSeqRef = useRef(0);
  const appliedListSeqRef = useRef(0);

  /** 正在取消中的流程集合（按 flowId 独立管理，互不干扰） */
  const cancellingFlowsRef = useRef<Set<string>>(new Set());

  /** 每个流程最近一次取消时的请求序号：取消前发出的操作晚到后不再改界面 */
  const cancelSeqRef = useRef<Map<string, number>>(new Map());

  /** 本页打开期间提交过的敏感值，只用于脱敏 */
  const secretsRef = useRef<Set<string>>(new Set());

  const cleanText = useCallback((text: string) => sanitizeErrorText(text, secretsRef.current), []);

  const cleanSummary = useCallback((item: LoginFlowSummary) => cleanFields(item, cleanText), [cleanText]);

  const cleanView = useCallback(
    (view: LoginFlowView | null): LoginFlowView | null => view && cleanFields(view, cleanText),
    [cleanText],
  );

  const syncCancellingIds = useCallback(() => {
    if (!mountedRef.current) return;
    setCancellingIds(new Set(cancellingFlowsRef.current));
  }, []);

  // 重登可接回同一账号正在进行的换位置登录，只核对账号与类型，不要求模式相同。
  const displayedFlow = useRef<Pick<LoginFlowView, 'flowId' | 'targetAccountId' | 'kind'> | null>(null);
  const adoptFlowView = useCallback((
    flowId: string,
    seq: number,
    view: LoginFlowView | null,
    expectedGen: number,
    reopenWindow = false,
  ): boolean => {
    if (!mountedRef.current) return false;
    if (windowGenRef.current !== expectedGen) return false;
    const lastApplied = appliedFlowSeqRef.current.get(flowId) ?? 0;
    if (seq < lastApplied) return false;
    appliedFlowSeqRef.current.set(flowId, seq);

    const previous = displayedFlow.current;
    if (view && (view.flowId !== flowId || (previous?.flowId === flowId
      && (view.mode === 'add' || previous.targetAccountId !== view.targetAccountId || previous.kind !== view.kind)))) {
      setLoadingFlow(false);
      setError('登录进度与当前账号不符，请刷新后重试');
      return false;
    }
    if (reopenWindow) {
      openFlowIdRef.current = flowId;
      setOpenFlowId(flowId);
    }

    if (openFlowIdRef.current === flowId) {
      setLoadingFlow(false);
      displayedFlow.current = view && view.mode !== 'add'
        ? { flowId, kind: view.kind, targetAccountId: view.targetAccountId } : null;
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
      foreign.current = new Set(list.filter(f => f.mine === false).map(f => f.flowId));
      if (openFlowIdRef.current && foreign.current.has(openFlowIdRef.current)) {
        ++windowGenRef.current;
        openFlowIdRef.current = null;
        setOpenFlowId(null); setLoadingFlow(false); setActiveFlow(null);
        setNotice('请在发起登录的界面继续');
      }
      setFlows(list.map(cleanSummary));
      const stopping = list.find(f => f.flowId === openFlowIdRef.current && f.stopping);
      if (stopping) setActiveFlow(view => markStopping(view, stopping));
      setListReady(true);
      setListError(null);
    } catch (e) {
      if (!mountedRef.current) return;
      if (seq < appliedListSeqRef.current) return;
      appliedListSeqRef.current = seq;
      // 首次读取失败展示原因与重试；后续刷新失败保留旧列表并提示，不清空
      setListError(cleanText(errorMessage(e)));
    }
  }, [client, cleanSummary, cleanText]);

  const fetchFlow = useCallback(async (
    flowId: string,
    isPoll = false,
    expectedGen = windowGenRef.current,
    expectedAccount?: StartLoginInput,
  ): Promise<LoginFlowView | null> => {
    const seq = ++nextReqSeqRef.current;
    try {
      const view = cleanView(await client.getLogin(flowId));
      if (!mountedRef.current) return null;
      if (windowGenRef.current !== expectedGen) return null;
      if (seq < (appliedFlowSeqRef.current.get(flowId) ?? 0)) return null;
      if (expectedAccount?.accountId && view && (view.mode === 'add' || view.targetAccountId !== expectedAccount.accountId || view.kind !== expectedAccount.kind || view.flowId !== flowId)) {
        openFlowIdRef.current = null;
        setOpenFlowId(null);
        setActiveFlow(null);
        setError('登录进度与当前账号不符，请刷新后重试');
        return null;
      }
      const adopted = adoptFlowView(flowId, seq, view, expectedGen);
      if (adopted && isPoll) setPollError(null);
      return view;
    } catch (e) {
      if (!mountedRef.current) return null;
      if (windowGenRef.current !== expectedGen) return null;
      const lastApplied = appliedFlowSeqRef.current.get(flowId) ?? 0;
      if (seq < lastApplied) return null;
      if (openFlowIdRef.current === flowId) {
        if (e && typeof e === 'object' && 'code' in e && e.code === 'login-owned-elsewhere') {
          ++windowGenRef.current;
          openFlowIdRef.current = null;
          setOpenFlowId(null); setActiveFlow(null); setLoadingFlow(false);
          setNotice('请在发起登录的界面继续');
          return null;
        }
        if (!isPoll) setLoadingFlow(false);
        const message = cleanText(errorMessage(e));
        if (isPoll) setPollError(message);
        else setError(message);
      }
      return null;
    }
  }, [client, adoptFlowView, cleanText, cleanView]);

  useEffect(() => {
    mountedRef.current = true;
    // 等同一轮的状态订阅重建客户端生命周期，避免 StrictMode 重挂时沿用已取消的信号。
    let disposed = false;
    void Promise.resolve().then(() => { if (!disposed) void refreshList(); });
    const unsub = client.subscribeLoginEvents((event) => {
      // 停止后不能再提交旧提示。先封住交互，不等列表和详情回读。
      if (event.stopping) {
        appliedListSeqRef.current = ++nextListSeqRef.current;
        setFlows(list => list.map(f => f.flowId === event.flowId && f.updatedAt <= event.updatedAt
          ? { ...f, stopping: true, updatedAt: event.updatedAt } : f));
        if (openFlowIdRef.current === event.flowId) {
          appliedFlowSeqRef.current.set(event.flowId, ++nextReqSeqRef.current);
          setActiveFlow(view => markStopping(view, event));
        }
      }
      void refreshList();
      if (openFlowIdRef.current === event.flowId && !cancellingFlowsRef.current.has(event.flowId)) {
        void fetchFlow(event.flowId, true, windowGenRef.current);
      }
    });
    const offReconnect = client.onReconnect(() => {
      void refreshList();
      const id = openFlowIdRef.current;
      if (id && !cancellingFlowsRef.current.has(id)) void fetchFlow(id, true);
    });
    return () => {
      disposed = true;
      mountedRef.current = false;
      offReconnect();
      unsub();
    };
  }, [client, refreshList, fetchFlow]);

  // 兜底轮询：仅在弹窗打开且流程处于等待/准备/安装状态时启用，防止事件丢失
  const shouldPoll = !!openFlowId
    && !!activeFlow
    && activeFlow.flowId === openFlowId
    && (activeFlow.stopping || activeFlow.status === 'installing' || activeFlow.status === 'preparing' || activeFlow.status === 'waiting');

  useEffect(() => {
    if (!shouldPoll || !openFlowId) return;
    const id = openFlowId;
    const gen = windowGenRef.current;
    const timer = window.setInterval(() => {
      void fetchFlow(id, true, gen);
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [shouldPoll, openFlowId, fetchFlow]);

  /**
   * 流程内操作（提交、回答、装虚拟机、重试、换出口、重复账号选择）的唯一执行入口：
   * 记住发起时的 (opGen, flowId)，返回时两者都匹配才改窗口；若已关窗再接回同一流程，
   * 旧操作失败不写新窗口，旧操作成功也不直接覆盖新窗口，仅触发新窗口重新读取。
   */
  const runFlowOp = useCallback(async (
    flowId: string,
    call: () => Promise<LoginFlowView>,
    opts?: { closeOnSuccess?: boolean; secrets?: readonly string[] },
  ): Promise<LoginFlowView | null> => {
    if (busyRef.current) return null;
    // 先登记再发请求：等待期间事件或轮询读回的内容也要脱敏
    for (const secret of opts?.secrets ?? []) secretsRef.current.add(secret);
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const opGen = windowGenRef.current;
    const seq = ++nextReqSeqRef.current;
    const notCancelled = () => seq > (cancelSeqRef.current.get(flowId) ?? 0);
    const belongsToWindow = () => mountedRef.current
      && windowGenRef.current === opGen
      && openFlowIdRef.current === flowId
      && notCancelled();
    try {
      const view = cleanView(await call())!;
      if (opts?.closeOnSuccess) {
        if (belongsToWindow()) {
          appliedFlowSeqRef.current.set(flowId, ++nextReqSeqRef.current);
          windowGenRef.current += 1;
          openFlowIdRef.current = null;
          setOpenFlowId(null);
          setActiveFlow(null);
          setLoadingFlow(false);
          setPollError(null);
        }
      } else if (belongsToWindow()) {
        if (!adoptFlowView(flowId, seq, view, opGen)) {
          void fetchFlow(flowId, true, opGen);
        }
      } else if (mountedRef.current && openFlowIdRef.current === flowId && notCancelled()) {
        // 同一流程关窗后又重新接回：不直接写新窗口，改由新窗口触发一次读取
        void fetchFlow(flowId, true, windowGenRef.current);
      }
      void refreshList();
      return view;
    } catch (e) {
      if (belongsToWindow()) {
        setIssue(loginIssue(e));
        setError(cleanText(errorMessage(e)));
      }
      return null;
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }, [adoptFlowView, cleanText, cleanView, fetchFlow, refreshList]);

  const claimWindow = useCallback((): number => {
    const gen = ++windowGenRef.current;
    openFlowIdRef.current = null;
    setOpenFlowId(null);
    setActiveFlow(null);
    setLoadingFlow(false);
    setError(null);
    setCancelError(null);
    setPollError(null);
    setNotice(null);
    return gen;
  }, []);

  const open = useCallback(async (flowId: string): Promise<LoginFlowView | null> => {
    if (foreign.current.has(flowId)) {
      setNotice('请在发起登录的界面继续');
      return null;
    }
    // 取消进行中禁止重新打开该流程
    if (cancellingFlowsRef.current.has(flowId)) return null;
    setError(null);
    setCancelError(null);
    setPollError(null);
    setNotice(null);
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

  const start = useCallback(async (
    input: StartLoginInput,
    options?: StartLoginOptions,
  ): Promise<LoginFlowView | null> => {
    if (busyRef.current) return null;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setCancelError(null);
    setPollError(null);
    setNotice(null);
    // 草稿启动沿用草稿占有的窗口编号；直接重登等无草稿场景推进一个新窗口编号并清掉上一窗口加载态
    let gen: number;
    if (options?.windowGen !== undefined) {
      gen = options.windowGen;
    } else {
      gen = ++windowGenRef.current;
      openFlowIdRef.current = null;
      setOpenFlowId(null);
      setActiveFlow(null);
      setLoadingFlow(false);
    }
    const seq = ++nextReqSeqRef.current;
    for (const secret of [...(options?.secrets ?? []), input.apiKey]) {
      if (secret) secretsRef.current.add(secret);
    }
    try {
      const view = cleanView(await client.startLogin(input))!;
      if (!mountedRef.current) return null;
      if (input.accountId && (view.mode !== 'relogin' || view.kind !== input.kind || view.targetAccountId !== input.accountId)) {
        if (windowGenRef.current === gen) setError('登录进度与当前账号不符，请刷新后重试');
        return null;
      }
      // 仅当窗口编号仍属于本次启动时才弹出并展示，否则只刷新列表让用户在后台看到
      adoptFlowView(view.flowId, seq, view, gen, true);
      void refreshList();
      return view;
    } catch (e) {
      const inProgress = extractLoginInProgress(e);
      if (inProgress) {
        if (windowGenRef.current !== gen) {
          void refreshList();
          return null;
        }
        // 接回请求返回前广播也可能触发读取，先登记预期目标，避免旁路接管。
        if (input.accountId) displayedFlow.current = { flowId: inProgress.flowId, kind: input.kind, targetAccountId: input.accountId };
        setActiveFlow((prev) => (prev?.flowId === inProgress.flowId ? prev : null));
        setLoadingFlow(true);
        openFlowIdRef.current = inProgress.flowId;
        if (mountedRef.current) {
          setOpenFlowId(inProgress.flowId);
          setError(null);
        }
        const existing = await fetchFlow(inProgress.flowId, false, gen, input);
        if (mountedRef.current && windowGenRef.current === gen) {
          setLoadingFlow(false);
        }
        void refreshList();
        return existing;
      }
      if (mountedRef.current && windowGenRef.current === gen) {
        setIssue(loginIssue(e));
        setError(cleanText(errorMessage(e)));
      }
      return null;
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }, [client, adoptFlowView, cleanText, cleanView, fetchFlow, refreshList]);

  const hide = useCallback(() => {
    setIssue(undefined);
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
    // 取消独立于 busy，只防同一流程重复取消，绝不影响其他流程
    if (cancellingFlowsRef.current.has(flowId)) return;
    cancellingFlowsRef.current.add(flowId);
    syncCancellingIds();
    const cancelSeq = ++nextReqSeqRef.current;
    appliedFlowSeqRef.current.set(flowId, cancelSeq);
    cancelSeqRef.current.set(flowId, cancelSeq);
    setCancelError(null);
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
      discardProfileBinding(flowId);
    } catch (e) {
      if (mountedRef.current) setCancelError(cleanText(errorMessage(e)));
    } finally {
      cancellingFlowsRef.current.delete(flowId);
      syncCancellingIds();
      await refreshList();
    }
  }, [client, cleanText, refreshList, syncCancellingIds]);

  const submitCode = useCallback((flowId: string, code: string) => (
    runFlowOp(flowId, () => client.submitLoginCode(flowId, code), { secrets: [code] })
  ), [client, runFlowOp]);

  const submitAnswer = useCallback((flowId: string, promptId: string, value: string, sensitive = false) => (
    runFlowOp(
      flowId,
      () => client.submitLoginAnswer(flowId, promptId, value),
      sensitive ? { secrets: [value] } : undefined,
    )
  ), [client, runFlowOp]);

  const confirmInstallVm = useCallback((flowId: string) => (
    runFlowOp(flowId, () => client.confirmInstallVm(flowId))
  ), [client, runFlowOp]);

  const retry = useCallback((flowId: string) => (
    runFlowOp(flowId, () => client.retryLogin(flowId))
  ), [client, runFlowOp]);

  const updateRoute = useCallback((flowId: string, route: Route) => (
    runFlowOp(flowId, () => client.updateLoginRoute(flowId, route))
  ), [client, runFlowOp]);

  const resolveDuplicate = useCallback((flowId: string, decision: 'use-new' | 'discard') => (
    runFlowOp(flowId, () => client.resolveDuplicate(flowId, decision), { closeOnSuccess: decision === 'discard' })
  ), [client, runFlowOp]);

  return {
    cleanText,
    flows,
    listError,
    listReady,
    openFlowId,
    activeFlow,
    loadingFlow,
    busy,
    cancellingIds,
    error, issue,
    cancelError,
    pollError,
    notice,
    clearError: useCallback(() => {
      setError(null);
      setCancelError(null);
    }, []),
    clearNotice: useCallback(() => setNotice(null), []),
    retryList: refreshList,
    claimWindow,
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
