// 统一配置页外框：账号 / 代理节点 / 虚拟机。所有数据经 ManageClient 访问，登录流程经 useLoginFlow 统一管理。
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AuthProfileProvider, clearAccountAuthProfile, finishProfileBinding, getAccountAuthProfile, markProfileOpened } from '../sidebar/authProfile';
import { isFlowActive } from './logic';
import { KIND_UI } from './kindUi';
import { ACCOUNT_KIND_ENGINE, familyOfKind } from '@cosyee/shared';
import type {
  AccountCapabilities,
  AccountKind,
  AccountPlace,
  ManagedAccountView,
  Route,
  StartLoginInput,
} from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { NetworkReview } from './NetworkReview';
import { Button, Dialog, SegmentedControl } from '../kit';
import { useMorph } from '../motion/morph';
import { DialogError } from '../sidebar/accountDialogParts';
import { useDismiss } from '../sidebar/useDismiss';
import { useFocusTrap } from '../sidebar/useFocusTrap';
import { AccountsPage, type VoidAccountActionName } from './AccountsPage';
import { extractLoginInProgress, type ManageClient } from './client';
import { LoginDialog, type LoginDraft } from './LoginDialog';
import {
  effectiveRoute,
  kindTitle,
  methodsForPlace,
  needsRelogin,
  placeLabel,
  relocateContinuityText,
  routeLabel,
  sameRoute,
} from './logic';
import { NodesPage, type NodeReturn } from './NodesPage';
import type {
  ManageEnvironment,
  ManageTab,
  PageNotice,
  RenderLoginView,
  RunManageTask,
  SnapshotState,
} from './types';
import { useLoginFlow } from './useLoginFlow';
import { VmPage } from './VmPage';
import '../sidebar/Sidebar.css';
import '../sidebar/AccountRows.css';
import '../sidebar/accountDialogParts.css';
import '../evolve/topology/config-page.css';
import './manage.css';

const TABS: { value: ManageTab; label: string }[] = [
  { value: 'accounts', label: '账号' },
  { value: 'nodes', label: '代理节点' },
  { value: 'vm', label: '虚拟机' },
];

const EMPTY_ENV: ManageEnvironment = {
  nodes: [],
  subscriptions: [],
  vm: { kind: 'wsl2', state: 'missing' },
};

function errorText(error: unknown, fallback = '操作失败，请重试'): string {
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

const LOGIN_BUSY_TEXT = '上一个登录操作还没完成，请稍后再试';

/** 去代理节点页之前在做什么 */
const AdvancedNetwork = lazy(async () => ({ default: (await import('../evolve/topology/NetworkTopology')).NetworkTopology }));

type Origin = { kind: AccountKind; accountId?: string; flowId?: string };

/** 换位置遇重复时的等待确认态 */
interface RelocateDuplicateState {
  account: ManagedAccountView;
  route: Route;
  existingAccountId: string;
  existingPlace: AccountPlace;
}

export interface ManageDialogProps {
  client: ManageClient;
  /** 可选外部登录画面（如内置浏览器画面流） */
  loginView?: RenderLoginView;
  onClose: () => void;
  onEnterDebug?: () => void;
  initialTab?: ManageTab;
  initialKind?: AccountKind;
  initialLogin?: { profile?: string };
  install?: boolean;
  /** 打开时直接展开这个账号的线路 */
  initialAccount?: string;
  /** 打开时直接接回某个进行中的登录流程 */
  initialFlowId?: string | null;
}

export function ManageDialog({
  client,
  loginView,
  onClose,
  onEnterDebug,
  initialTab = 'accounts',
  initialKind,
  initialLogin,
  install,
  initialAccount,
  initialFlowId,
}: ManageDialogProps) {
  const [advanced, setAdvanced] = useState(false);
  const [tab, setTab] = useState<ManageTab>(initialTab);
  const [kind, setKind] = useState<AccountKind>(initialKind ?? 'claude');
  const [mapId, setMapId] = useState<string | null>(initialAccount ?? null);
  const [origin, setOrigin] = useState<Origin | null>(null);

  const [accounts, setAccounts] = useState<ManagedAccountView[]>([]);
  const [capabilities, setCapabilities] = useState<AccountCapabilities[]>([]);
  const [env, setEnv] = useState<ManageEnvironment>(EMPTY_ENV);
  const [snapshotState, setSnapshotState] = useState<SnapshotState>('loading');
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [pageNotice, setPageNotice] = useState<PageNotice | null>(null);
  const [loginBusyNotice, setLoginBusyNotice] = useState(false);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());

  const [draft, setDraft] = useState<LoginDraft | null>(null);
  const [moving, setMoving] = useState<{ account: ManagedAccountView; route: Route } | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [moveBusy, setMoveBusy] = useState(false);
  const [relocateDup, setRelocateDup] = useState<RelocateDuplicateState | null>(null);

  const mountedRef = useRef(true);
  const hasLoadedRef = useRef(false);
  const snapshotSeqRef = useRef(0);
  const appliedSnapshotSeqRef = useRef(0);
  const pushedEnvRef = useRef(0);
  const busyKeysRef = useRef<Set<string>>(new Set());

  const loginFlow = useLoginFlow(client);
  const { cleanText } = loginFlow;

  // 忙碌提示只由登录忙碌状态本身清除：不论上一个操作是新增草稿还是直接重登，结束即自动消失，不误清其他提示
  useEffect(() => {
    if (!loginFlow.busy) setLoginBusyNotice(false);
  }, [loginFlow.busy]);

  const capabilitiesMap = useMemo(() => {
    const map: Partial<Record<AccountKind, AccountCapabilities>> = {};
    for (const c of capabilities) map[c.kind] = c;
    return map;
  }, [capabilities]);

  const loadSnapshot = useCallback(async (opts?: { retryInitial?: boolean }) => {
    const seq = ++snapshotSeqRef.current;
    const pushedEnv = pushedEnvRef.current;
    if (!hasLoadedRef.current && opts?.retryInitial && mountedRef.current) {
      setSnapshotState('loading');
      setSnapshotError(null);
    }
    try {
      const [nextAccounts, nextCaps, nextEnv] = await Promise.all([
        client.listAccounts(),
        client.getCapabilities(),
        // 网络配置损坏时本机账号照常管理，只锁住节点和虚拟机
        client.getEnvironment().catch((e: unknown) => ({ ...EMPTY_ENV, blocked: errorText(e, '网络配置不可用') })),
      ]);
      if (!mountedRef.current) return false;
      if (seq < appliedSnapshotSeqRef.current) return false;
      appliedSnapshotSeqRef.current = seq;
      const first = !hasLoadedRef.current;
      hasLoadedRef.current = true;
      setAccounts(nextAccounts.map(a => a.reloginProblem ? { ...a, reloginProblem: cleanText(a.reloginProblem) } : a));
      setCapabilities(nextCaps.map(c => ({
        ...c,
        loginMethods: c.loginMethods.map(m => ({
          ...m,
          description: m.description && cleanText(m.description),
          disabledReason: m.disabledReason && Object.fromEntries(
            Object.entries(m.disabledReason).map(([mode, reason]) => [mode, cleanText(reason)]),
          ),
          fields: m.fields.map(f => ({
            ...f,
            hint: f.hint && cleanText(f.hint),
            defaultValue: f.defaultValue && cleanText(f.defaultValue),
            options: f.options?.map(o => ({ ...o, label: cleanText(o.label) })),
          })),
        })),
      })));
      // 读取期间已收到更新的网络配置时以推送为准
      if (pushedEnv === pushedEnvRef.current) setEnv(nextEnv);
      setSnapshotState('ready');
      setSnapshotError(null);
      // 只在首次读到列表时定位，之后的刷新不得把用户切走的类型拉回来
      if (first && initialAccount) {
        const hit = nextAccounts.find(a => a.id === initialAccount && (!initialKind || a.kind === initialKind || a.family === initialKind));
        if (hit) setKind(hit.kind);
      }
      return true;
    } catch (e) {
      if (!mountedRef.current) return false;
      if (seq < appliedSnapshotSeqRef.current) return false;
      appliedSnapshotSeqRef.current = seq;
      const msg = errorText(e, '读取列表失败，请重试');
      if (!hasLoadedRef.current) {
        setSnapshotState('error');
        setSnapshotError(msg);
      } else {
        setPageNotice({ text: `刷新列表失败：${msg}`, tone: 'danger' });
      }
      return false;
    }
  }, [client, initialAccount, initialKind, cleanText]);

  useEffect(() => {
    mountedRef.current = true;
    const unsub = client.subscribeState((view, displayOnly) => {
      if (view) { pushedEnvRef.current++; setEnv(view); }
      else if (displayOnly) setAccounts(current => current.map(a => {
        const row = client.getAccountDisplayMeta?.(a.kind, a.id)?.row;
        return row && row.label !== a.label ? { ...a, label: row.label } : a;
      }));
      else void loadSnapshot();
    });
    void loadSnapshot();
    return () => {
      mountedRef.current = false;
      unsub();
    };
  }, [client, loadSnapshot]);

  const runTask: RunManageTask = useCallback(async (key, task, options) => {
    if (busyKeysRef.current.has(key)) return null;
    busyKeysRef.current.add(key);
    if (mountedRef.current) {
      setBusyKeys(new Set(busyKeysRef.current));
      loginFlow.clearError();
      loginFlow.clearNotice();
      if (options?.pending) setPageNotice({ text: options.pending, tone: 'info' });
    }
    try {
      const result = await task();
      if (!mountedRef.current) return result;
      const msg = typeof options?.success === 'function' ? options.success(result) : options?.success;
      if (msg) setPageNotice({ text: msg, tone: 'info' });
      if (options?.refresh !== false) {
        await loadSnapshot();
      }
      return result;
    } catch (e) {
      if (mountedRef.current) {
        setPageNotice({ text: errorText(e), tone: 'danger' });
      }
      return null;
    } finally {
      busyKeysRef.current.delete(key);
      if (mountedRef.current) setBusyKeys(new Set(busyKeysRef.current));
    }
  }, [loadSnapshot, loginFlow]);

  const initialFlowOpened = useRef(false);
  useEffect(() => {
    if (!initialFlowId || initialFlowOpened.current) return;
    initialFlowOpened.current = true;
    void loginFlow.open(initialFlowId);
  }, [initialFlowId, loginFlow]);

  const scrimRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const lastPanelFocusRef = useRef<HTMLElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const { requestClose } = useMorph(panelRef, { scrimRef, restoreFocus: true });
  const close = useCallback(() => requestClose(onClose), [requestClose, onClose]);
  useFocusTrap(panelRef);
  useDismiss(true, panelRef, close);
  useEffect(() => {
    if (!panelRef.current?.contains(document.activeElement)) {
      panelRef.current?.focus({ preventScroll: true });
    }
  }, []);

  // 记录管理面板内最近一次获得焦点或被按下的触发按钮（Radix 下拉菜单挂在 body 上，不会污染此记录）
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const remember = (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement) || !panel.contains(target)) return;
      const interactive = target.closest<HTMLElement>(
        'button:not(:disabled), a[href], [role="tab"], [tabindex]:not([tabindex="-1"])',
      );
      if (interactive && panel.contains(interactive)) {
        lastPanelFocusRef.current = interactive;
      }
    };
    const onFocusIn = (e: FocusEvent) => remember(e.target);
    const onPointerDown = (e: PointerEvent) => remember(e.target);
    panel.addEventListener('focusin', onFocusIn, true);
    panel.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      panel.removeEventListener('focusin', onFocusIn, true);
      panel.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, []);

  const restoreFocusToPanel = useCallback((preferred?: HTMLElement | null) => {
    const panel = panelRef.current;
    if (!panel) return;
    const canFocus = (el: HTMLElement | null | undefined): el is HTMLElement => (
      !!el
      && el.isConnected
      && panel.contains(el)
      && !(el as HTMLButtonElement).disabled
      && el.getClientRects().length > 0
    );
    if (canFocus(preferred)) {
      preferred.focus({ preventScroll: true });
      return;
    }
    const fallback = panel.querySelector<HTMLElement>(
      '.cz-am-head-acts button:not(:disabled), .cz-am-row__head, .cz-mg-page button:not(:disabled), .cz-am-nav__item',
    );
    if (canFocus(fallback)) {
      fallback.focus({ preventScroll: true });
      return;
    }
    panel.focus({ preventScroll: true });
  }, []);

  const getMeta = useCallback(
    (a: ManagedAccountView) => client.getAccountDisplayMeta?.(a.kind, a.id),
    [client],
  );
  const titleOf = useCallback(
    (a: ManagedAccountView) => getMeta(a)?.title || a.label || a.id,
    [getMeta],
  );

  const startAdd = useCallback((targetKind: AccountKind, route: Route) => {
    setLoginBusyNotice(false);
    // 打开新增草稿必须推进窗口编号，使更早发起的直接重登等请求归属失效，不再抢走草稿窗口
    const windowGen = loginFlow.claimWindow();
    setDraft({ draftId: windowGen, kind: targetKind, route });
  }, [loginFlow]);

  const [selection, setSelection] = useState<{ flowId: string; profile: string }>();
  const initialLoginOpened = useRef(false);
  const entryProfile = useRef(initialLogin?.profile);
  useEffect(() => {
    if (!initialLogin || !initialKind || initialLoginOpened.current || !capabilitiesMap[initialKind] || !loginFlow.listReady) return;
    initialLoginOpened.current = true;
    const pending = loginFlow.flows.find(f => f.mine && f.kind === initialKind && isFlowActive(f.status));
    if (pending?.stopping) return;
    if (pending) void loginFlow.open(pending.flowId);
    else startAdd(initialKind, { place: 'host' });
  }, [initialLogin, initialKind, capabilitiesMap, loginFlow, startAdd]);

  const startRelogin = useCallback((account: ManagedAccountView) => {
    const route = effectiveRoute(account);
    const methods = methodsForPlace(account.capabilities, route.place);
    loginFlow.clearError();
    loginFlow.clearNotice();
    setPageNotice(null);
    // 只有 1 种方式且无必填可见字段时，重登可直接启动（若已有流程会自动接回）
    const single = methods.length === 1 ? methods[0]! : null;
    const singleVisible = single
      ? single.fields.filter((f) => f.name !== 'label')
      : [];
    if (!KIND_UI[account.kind].reloginProviders && single && !single.disabledReason?.relogin && singleVisible.every((f) => !f.required && f.defaultValue === undefined)) {
      if (loginFlow.busy) {
        setLoginBusyNotice(true);
        return;
      }
      setLoginBusyNotice(false);
      void loginFlow.start({
        kind: account.kind,
        route,
        accountId: account.id,
        method: single.id,
      });
      return;
    }
    setLoginBusyNotice(false);
    const windowGen = loginFlow.claimWindow();
    const row = getMeta(account)?.row;
    setDraft({
      draftId: windowGen,
      authType: row && 'api' in row ? row.api?.authType : undefined,
      pi: row && 'provider' in row && row.provider?.trim() && row.authType ? { method: row.authType, provider: row.provider } : undefined,
      kind: account.kind,
      route,
      accountId: account.id,
      accountTitle: titleOf(account),
    });
  }, [getMeta, loginFlow, titleOf]);

  const executeRouteChange = useCallback(async (
    account: ManagedAccountView,
    route: Route,
    opts?: { onDuplicate?: 'use-existing'; fromModal?: boolean },
  ) => {
    if (moveBusy) return;
    setMoveBusy(true);
    setMoveError(null);
    loginFlow.clearError();
    loginFlow.clearNotice();
    let res;
    try {
      res = await client.setRoute(
        account.kind, account.id,
        route,
        opts?.onDuplicate ? { onDuplicate: opts.onDuplicate } : undefined,
      );
    } catch (e) {
      if (!mountedRef.current) return;
      const inProgress = extractLoginInProgress(e);
      if (inProgress) {
        setMoving(null);
        setRelocateDup(null);
        setMoveBusy(false);
        await loginFlow.open(inProgress.flowId);
        return;
      }
      const msg = errorText(e, '换位置失败，请重试');
      if (opts?.fromModal) {
        setMoveError(msg);
      } else {
        setPageNotice({ text: msg, tone: 'danger' });
      }
      setMoveBusy(false);
      return;
    }

    if (!mountedRef.current) return;
    if (res.status === 'updated') {
      setMoving(null);
      setRelocateDup(null);
      setPageNotice({
        text: `已把「${titleOf(account)}」切换到「${routeLabel(res.route, env.nodes)}」`,
        tone: 'info',
      });
    } else if (res.status === 'restored') {
      setMoving(null);
      setRelocateDup(null);
      setPageNotice({
        text: `已改用「${placeLabel(res.route.place)}」处已有的同一账号，原配置已同步`,
        tone: 'info',
      });
    } else if (res.status === 'login-started') {
      setMoving(null);
      setRelocateDup(null);
      await loginFlow.open(res.flow.flowId);
    } else if (res.status === 'duplicate') {
      setMoving(null);
      setRelocateDup({
        account,
        route,
        existingAccountId: res.existingAccountId,
        existingPlace: res.existingPlace,
      });
    }
    setMoveBusy(false);
    // 换线路已经成功；随后刷新列表独立处理，刷新失败绝不误报成“换位置失败”
    await loadSnapshot();
  }, [client, env.nodes, loadSnapshot, loginFlow, moveBusy, titleOf]);

  const handleChangeRoute = useCallback((account: ManagedAccountView, route: Route) => {
    const cur = effectiveRoute(account);
    if (sameRoute(cur, route)) return;
    setMoveError(null);
    if (needsRelogin(cur, route)) {
      setMoving({ account, route });
    } else {
      void executeRouteChange(account, route, { fromModal: false });
    }
  }, [executeRouteChange]);

  const goNodes = (from: Origin) => {
    setOrigin(from);
    setTab('nodes');
  };

  const showAccount = (a: ManagedAccountView) => {
    setOrigin(null);
    setKind(a.kind);
    setMapId(a.id);
    setTab('accounts');
  };

  const originFlow = loginFlow.flows.find((f) => f.flowId === origin?.flowId);
  const originAccount = accounts.find((a) => a.id === origin?.accountId);
  const back: NodeReturn | null = origin && !originFlow?.stopping ? {
    text: originFlow
      ? `正在登录 ${originAccount ? titleOf(originAccount) : kindTitle(origin.kind)}`
      : originAccount
        ? `正在给 ${titleOf(originAccount)} 换线路`
        : `正在添加 ${kindTitle(origin.kind)} 账号`,
    button: originAccount && !originFlow ? '换到这个节点' : '用这个节点继续登录',
    onUse: (node) => {
      const route: Route = { place: 'vm', via: 'node', nodeId: node.id };
      setKind(origin.kind);
      setTab('accounts');
      setOrigin(null);
      if (originFlow) {
        void loginFlow.open(originFlow.flowId).then(() => loginFlow.updateRoute(originFlow.flowId, route));
      } else if (originAccount) {
        handleChangeRoute(originAccount, route);
      } else {
        startAdd(origin.kind, route);
      }
    },
    onCancel: () => {
      setKind(origin.kind);
      setTab('accounts');
      setOrigin(null);
      if (originFlow) void loginFlow.open(originFlow.flowId);
    },
  } : null;

  const activeFlow = loginFlow.activeFlow;
  useEffect(() => {
    if (activeFlow) finishProfileBinding(activeFlow);
  }, [activeFlow]);
  const browserProfile = useMemo(() => {
    const flowId = activeFlow?.flowId ?? '';
    const remembered = activeFlow?.targetAccountId && getAccountAuthProfile(activeFlow.family, activeFlow.targetAccountId);
    const select = (profile: string) => setSelection({ flowId, profile });
    return {
      profile: selection?.flowId === flowId ? selection.profile : entryProfile.current || remembered || 'default',
      select,
      opened(profile: string) {
        select(profile);
        markProfileOpened(flowId, profile);
      },
    };
  }, [activeFlow, selection]);
  const loginDialogOpen = Boolean(activeFlow || loginFlow.openFlowId || draft);
  const subDialogOpen = Boolean(loginDialogOpen || moving || relocateDup);
  const prevSubDialogOpenRef = useRef(false);

  // 协调二级弹窗的进入与退出焦点：从下拉菜单打开时保证焦点落在弹窗内；关闭后无论中间是否按过 Tab 都回到触发按钮或合理位置
  useEffect(() => {
    const wasOpen = prevSubDialogOpenRef.current;
    prevSubDialogOpenRef.current = subDialogOpen;
    if (subDialogOpen && !wasOpen) {
      returnFocusRef.current = lastPanelFocusRef.current;
      const focusTopDialog = () => {
        const dialogs = document.querySelectorAll<HTMLElement>('.ui-dialog');
        const top = dialogs.item(dialogs.length - 1);
        if (!top || top.contains(document.activeElement)) return;
        const auto = top.querySelector<HTMLElement>('[data-autofocus]:not(:disabled)');
        (auto ?? top).focus({ preventScroll: true });
      };
      const raf1 = window.requestAnimationFrame(() => {
        focusTopDialog();
      });
      return () => window.cancelAnimationFrame(raf1);
    }
    if (!subDialogOpen && wasOpen) {
      const target = returnFocusRef.current;
      returnFocusRef.current = null;
      // 同步立即归还一次避免出现 body 空窗期，并在下一帧兜底防动画/菜单收尾抢焦
      restoreFocusToPanel(target);
      const raf = window.requestAnimationFrame(() => {
        if (!panelRef.current?.contains(document.activeElement)) {
          restoreFocusToPanel(target);
        }
      });
      return () => window.cancelAnimationFrame(raf);
    }
    return undefined;
  }, [subDialogOpen, restoreFocusToPanel]);

  const activeAccount = activeFlow?.targetAccountId
    ? accounts.find((a) => a.id === activeFlow.targetAccountId)
    : activeFlow?.accountId
      ? accounts.find((a) => a.id === activeFlow.accountId)
      : undefined;

  const handleDraftStart = async (
    draftId: number,
    input: StartLoginInput,
    secrets: readonly string[],
  ) => {
    const started = await loginFlow.start(input, { windowGen: draftId, secrets });
    // 只清除发起该次请求的那一份草稿，避免旧请求晚到清掉用户新打开的添加窗口
    if (started && mountedRef.current) {
      setDraft((cur) => (cur?.draftId === draftId ? null : cur));
    }
  };

  // 登录弹窗未打开时，把登录流程错误（直接重登失败、取消失败）、忙碌提示和流程提示展示在账号页
  const flowError = loginFlow.error ?? loginFlow.cancelError;
  const accountNotice: PageNotice | null = !loginDialogOpen && flowError
    ? { text: flowError, tone: 'danger' }
    : !loginDialogOpen && loginBusyNotice
      ? { text: LOGIN_BUSY_TEXT, tone: 'info' }
      : !loginDialogOpen && loginFlow.notice
        ? { text: loginFlow.notice, tone: 'info' }
        : pageNotice;

  return (
    <>
      {createPortal(
        <div ref={scrimRef} className="ui-dialog__scrim cz-modal-scrim">
          <div
            ref={panelRef}
            className="cz-acct-mgr cz-am cz-mg cz-modal"
            role="dialog"
            aria-modal="true"
            aria-label="管理账号、代理节点和虚拟机"
            tabIndex={-1}
          >
            <div className="cz-acct-mgr__head">
              <h2 className="cz-acct-mgr__title">管理</h2>
              <SegmentedControl
                size="sm"
                className="cz-mg-tabs"
                aria-label="配置分类"
                items={TABS}
                value={tab}
                onChange={(next) => {
                  setAdvanced(false);
                  setTab(next);
                  if (next !== 'nodes') setOrigin(null);
                }}
              />
              {onEnterDebug && (
                <Button size="sm" onClick={() => requestClose(() => { onClose(); onEnterDebug(); })}>
                  打开调试模式
                </Button>
              )}
              <button
                type="button"
                className="cz-acct-mgr__x"
                aria-label="关闭"
                title="关闭"
                onClick={close}
              >
                <Icon name="close" size={14} />
              </button>
            </div>
            {tab === 'accounts' && (
              <AccountsPage
                client={client}
                install={install && !!initialKind && ACCOUNT_KIND_ENGINE[kind] === ACCOUNT_KIND_ENGINE[initialKind]}
                reload={() => void loadSnapshot()}
                accounts={accounts}
                capabilitiesMap={capabilitiesMap}
                flows={loginFlow.flows}
                openFlowId={loginFlow.openFlowId}
                env={env}
                kind={kind}
                onKind={setKind}
                mapId={mapId}
                onMap={setMapId}
                getMeta={getMeta}
                statusNotice={accountNotice}
                cancellingFlowIds={loginFlow.cancellingIds}
                flowListError={loginFlow.listError}
                flowListReady={loginFlow.listReady}
                onRetryFlowList={() => void loginFlow.retryList()}
                snapshotState={snapshotState}
                snapshotError={snapshotError}
                onRetrySnapshot={() => void loadSnapshot({ retryInitial: true })}
                onStartAdd={startAdd}
                onRelogin={startRelogin}
                onRetryRoute={(a) => {
                  if (!a.capabilities.supportsTest) return;
                  const r = effectiveRoute(a);
                  void runTask(
                    `retry-route-${a.id}`,
                    async () => {
                      if (r.place === 'vm' && r.via === 'node') {
                        await client.testNodes([r.nodeId]);
                      }
                      return client.testAccount(a.kind, a.id);
                    },
                    {
                      pending: `正在重试「${titleOf(a)}」的节点连接…`,
                      success: (res) => (res.ok
                        ? `「${titleOf(a)}」节点连接已恢复（${res.ms}ms）`
                        : `「${titleOf(a)}」节点仍连不上：${res.error ?? '请换一个节点'}`),
                      refresh: true,
                    },
                  );
                }}
                onResumeFlow={(id) => void loginFlow.open(id)}
                onCancelFlow={(id) => void loginFlow.cancel(id)}
                onChangeRoute={handleChangeRoute}
                onPreviewRemove={(id) => client.previewRemove(kind, id)}
                onRemoveAccount={async (id) => {
                  await runTask(`remove-account-${id}`, async () => {
                    await client.removeAccount(kind, id);
                    clearAccountAuthProfile(familyOfKind(kind), id);
                  }, {
                    success: '已移除账号',
                    refresh: true,
                  });
                  // 移除账号后原行的「⋯」触发按钮已销毁，若焦点掉到 body 则回到账号页内合理位置
                  window.requestAnimationFrame(() => {
                    if (!panelRef.current?.contains(document.activeElement)) {
                      restoreFocusToPanel(null);
                    }
                  });
                }}
                onDelegate={(group, id) => void runTask(`delegate-${group}`, () => client.setDelegateDefault(group, id), { success: '已设为委派默认' })}
                onShown={(a, shown) => void runTask(`shown-${a.kind}-${a.id}`, () => client.setShown(a.kind, a.id, shown), { refresh: true })}
                onToggleDisabled={(a) => {
                  void runTask(`disable-${a.id}`, () => client.setDisabled(a.kind, a.id, !a.disabled), {
                    success: a.disabled ? `已启用「${titleOf(a)}」` : `已停用「${titleOf(a)}」`,
                    refresh: true,
                  });
                }}
                onSetDefault={(a) => {
                  void runTask(`default-${a.id}`, () => client.setActive(a.kind, a.id), {
                    success: `已将「${titleOf(a)}」设为默认账号`,
                    refresh: true,
                  });
                }}
                onTestAccount={(a) => {
                  void runTask(`test-${a.id}`, () => client.testAccount(a.kind, a.id), {
                    pending: `正在测试「${titleOf(a)}」…`,
                    success: (res) => (res.ok
                      ? `「${titleOf(a)}」测试通过（${res.ms}ms）`
                      : `「${titleOf(a)}」测试失败：${res.error ?? '无法连接'}`),
                    refresh: false,
                  });
                }}
                onRunAction={(a, actionName: VoidAccountActionName) => {
                  const spec = a.capabilities.actions.find((x) => x.name === actionName);
                  void runTask(`action-${a.id}-${actionName}`, () => client.runAction(a.kind, a.id, actionName, undefined), {
                    success: `已执行「${spec?.label ?? actionName}」`,
                    refresh: true,
                  });
                }}
                onAddNode={(a) => goNodes({ kind: a?.kind ?? kind, accountId: a?.id })}
              />
            )}
            {tab === 'nodes' && advanced && client.topology && (
              <section className="cz-mg-advanced" role="tabpanel" aria-label="高级网络设置">
                <Button size="sm" onClick={() => setAdvanced(false)}>返回代理节点</Button>
                <Suspense fallback={<span>正在加载网络设置…</span>}>
                  <AdvancedNetwork active connectedModel={client.topology} />
                </Suspense>
              </section>
            )}
            {tab === 'nodes' && !advanced && (
              <NodesPage
                onAdvanced={() => setAdvanced(true)}
                accounts={accounts}
                env={env}
                client={client}
                getMeta={getMeta}
                back={back}
                notice={pageNotice}
                busyKeys={busyKeys}
                runTask={runTask}
                snapshotState={snapshotState}
                snapshotError={snapshotError}
                onRetrySnapshot={() => void loadSnapshot({ retryInitial: true })}
                onShowAccount={showAccount}
              />
            )}
            {tab === 'vm' && (
              <VmPage
                accounts={accounts}
                env={env}
                client={client}
                getMeta={getMeta}
                notice={pageNotice}
                busyKeys={busyKeys}
                runTask={runTask}
                snapshotState={snapshotState}
                snapshotError={snapshotError}
                onRetrySnapshot={() => void loadSnapshot({ retryInitial: true })}
              />
            )}
          </div>
        </div>,
        document.body,
      )}

      {!advanced && client.topology && <NetworkReview model={client.topology} />}
      {loginDialogOpen && (
        <AuthProfileProvider value={browserProfile}>
        <LoginDialog
          client={client}
          key={activeFlow ? activeFlow.flowId : loginFlow.openFlowId ? `loading-${loginFlow.openFlowId}` : `draft-${draft?.draftId}`}
          flow={activeFlow}
          openFlowId={loginFlow.openFlowId}
          loading={loginFlow.loadingFlow}
          switchKind={entryProfile.current && draft && !draft.accountId ? next => {
            setKind(next);
            startAdd(next, draft.route);
          } : undefined}
          draft={loginFlow.openFlowId ? null : draft}
          capabilities={capabilitiesMap[activeFlow?.kind ?? draft?.kind ?? kind]}
          env={env}
          accountTitle={activeAccount ? titleOf(activeAccount) : draft?.accountTitle}
          busy={loginFlow.busy}
          cancelling={Boolean(activeFlow && loginFlow.cancellingIds.has(activeFlow.flowId))}
          error={loginFlow.error}
          pollError={loginFlow.pollError}
          loginView={loginView}
          onStart={handleDraftStart}
          onReloadFlow={async (id) => { await loginFlow.open(id); }}
          onOpenVm={() => setTab('vm')}
          onConfirmInstallVm={async (id) => { await loginFlow.confirmInstallVm(id); }}
          onSubmitCode={async (id, code) => { await loginFlow.submitCode(id, code); }}
          onSubmitAnswer={async (id, pid, val, sensitive) => { await loginFlow.submitAnswer(id, pid, val, sensitive); }}
          onRetry={async (id) => { await loginFlow.retry(id); }}
          onUpdateRoute={async (id, route) => { await loginFlow.updateRoute(id, route); }}
          onResolveDuplicate={async (id, decision) => {
            await loginFlow.resolveDuplicate(id, decision);
            await loadSnapshot();
          }}
          onSetDefault={activeFlow?.status === 'done' && activeFlow.accountId && !activeAccount?.isDefault && !activeAccount?.disabled ? () => {
            setDraft(null);
            loginFlow.hide();
            void runTask(`default-${activeFlow.accountId}`, () => client.setActive(activeFlow.kind, activeFlow.accountId), { success: '已设为默认账号' });
          } : undefined}
          onHide={() => {
            entryProfile.current = undefined;
            setDraft(null);
            loginFlow.hide();
          }}
          onCancel={async (id) => {
            entryProfile.current = undefined;
            await loginFlow.cancel(id);
            await loadSnapshot();
          }}
          onAddNode={() => {
            if (!activeFlow) return;
            loginFlow.hide();
            goNodes({
              kind: activeFlow.kind,
              accountId: activeFlow.targetAccountId ?? undefined,
              flowId: activeFlow.flowId,
            });
          }}
        />
        </AuthProfileProvider>
      )}

      {moving && (
        <Dialog
          title={`把「${titleOf(moving.account)}」换到「${routeLabel(moving.route, env.nodes)}」？`}
          dismiss="form"
          busy={moveBusy}
          onClose={() => {
            setMoving(null);
            setMoveError(null);
          }}
          footer={({ close: cancel }) => (
            <>
              <Button disabled={moveBusy} onClick={cancel}>取消</Button>
              <Button
                variant="primary"
                data-autofocus
                loading={moveBusy}
                onClick={() => void executeRouteChange(moving.account, moving.route, { fromModal: true })}
              >
                继续换位置
              </Button>
            </>
          )}
        >
          <p className="cz-adlg__text">{relocateContinuityText(moving.account.kind)}</p>
          {moveError && <DialogError>{moveError}</DialogError>}
        </Dialog>
      )}

      {relocateDup && (
        <Dialog
          title="目标处已有同一个账号"
          dismiss="form"
          busy={moveBusy}
          onClose={() => {
            setRelocateDup(null);
            setMoveError(null);
          }}
          footer={({ close: cancel }) => (
            <>
              <Button disabled={moveBusy} onClick={cancel}>取消</Button>
              <Button
                variant="primary"
                data-autofocus
                loading={moveBusy}
                onClick={() => void executeRouteChange(relocateDup.account, relocateDup.route, {
                  onDuplicate: 'use-existing',
                  fromModal: true,
                })}
              >
                改用那一个
              </Button>
            </>
          )}
        >
          <p className="cz-adlg__text">
            「{placeLabel(relocateDup.existingPlace)}」里已经存在同一个账号。是否直接改用那一个，并把当前账号的默认设置、分组和标签转过去？
          </p>
          <p className="cz-adlg__note">不会修改任何现有登录文件；如果取消，什么都不会改变。</p>
          {moveError && <DialogError>{moveError}</DialogError>}
        </Dialog>
      )}
    </>
  );
}
