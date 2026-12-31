// 统一配置页外框：账号 / 代理节点 / 虚拟机。所有数据经 ManageClient 访问，登录流程经 useLoginFlow 统一管理。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AuthProfileProvider, clearAccountAuthProfile, finishProfileBinding, getAccountAuthProfile, markProfileOpened } from '../sidebar/authProfile';
import { isFlowActive } from './logic';
import { KIND_UI } from './kindUi';
import { ACCOUNT_KIND_ENGINE, familyOfKind } from '@cosyee/shared';
import type {
  AccountCapabilities,
  AccountKind,
  ManagedAccountView,
  Route,
  StartLoginInput,
} from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { NetworkReview } from './NetworkReview';
import { Button, Dialog } from '../kit';
import { DialogFocusScope } from '../kit/Dialog';
import { useMorph } from '../motion/morph';
import { useDismiss } from '../sidebar/useDismiss';
import { useFocusTrap } from '../sidebar/useFocusTrap';
import { AccountsPage, type VoidAccountActionName } from './AccountsPage';
import { type ManageClient } from './client';
import { LoginDialog, type LoginDraft } from './LoginDialog';
import {
  effectiveRoute,
  methodsForPlace,
} from './logic';
import { NodesPage } from './NodesPage';
import { RouteMenu, AccountRoutes, useAccountRoutes } from './RouteMenu';
import type {
  ManageEnvironment,
  ManageTab,
  PageNotice,
  RenderLoginView,
  RunManageTask,
  SnapshotState,
 VmTarget } from './types';
import { useLoginFlow } from './useLoginFlow';
import { VmPage } from './VmPage';
import { ManageNav } from './shell';
import { UserPage } from './UserPage';
import { ModelsPage } from './ModelsPage';
import { UsagePage } from './UsagePage';
import '../sidebar/Sidebar.css';
import '../sidebar/AccountRows.css';
import '../sidebar/accountDialogParts.css';
import '../evolve/topology/config-page.css';
import type { UsageOverviewTarget } from '../ledger/UsageOverview';
import './manage.css';
import './shell.css';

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
  const [vmTarget, setVmTarget] = useState<VmTarget | null>(null);
  const [usageTarget, setUsageTarget] = useState<UsageOverviewTarget | null>(null);
  const [tab, setTab] = useState<ManageTab>(initialTab);
  const [kind, setKind] = useState<AccountKind>(initialKind ?? 'claude');
  const [locateId, setLocateId] = useState(initialAccount);
  const [chooseRoute, setChooseRoute] = useState(false);

  const [accounts, setAccounts] = useState<ManagedAccountView[]>([]);
  const [capabilities, setCapabilities] = useState<AccountCapabilities[]>([]);
  const [env, setEnv] = useState<ManageEnvironment>(EMPTY_ENV);
  const routes = useAccountRoutes(client, env.nodes);
  const [repair, setRepair] = useState<ManagedAccountView>();
  const [snapshotState, setSnapshotState] = useState<SnapshotState>('loading');
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [pageNotice, setPageNotice] = useState<PageNotice | null>(null);
  const [loginBusyNotice, setLoginBusyNotice] = useState(false);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());

  const [draft, setDraft] = useState<LoginDraft | null>(null);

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
      const [listedAccounts, nextCaps, nextEnv] = await Promise.all([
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
      // 旧服务端也可能返回尚未登录的本机预留槽位；失效的手动账号仍需能管理。
      const nextAccounts = listedAccounts.filter(a => a.id !== 'default' || a.loggedIn);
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
  const close = useCallback(() => {
    // 直接复用页内返回路径。容器查询隐藏的并排详情返回键不参与退出。
    const back = panelRef.current?.querySelector<HTMLButtonElement>('[data-manage-back]');
    if (back && (!back.closest('.cz-mc-split') || back.getClientRects().length)) back.click();
    else requestClose(onClose);
  }, [requestClose, onClose]);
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
      if (!(target instanceof Element) || !panel.contains(target)) return;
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
    const fallback = Array.from(panel.querySelectorAll<HTMLElement>(
      '#cz-mc-panel :is(.cz-am-more, .cz-mc-item[aria-current], .cz-mc-head__acts button, .cz-mg-page button)',
    )).find(canFocus);
    if (canFocus(fallback)) {
      fallback.focus({ preventScroll: true });
      return;
    }
    panel.focus({ preventScroll: true });
  }, []);

  const captureDialogFocus = useCallback((dialog: HTMLElement, active: Element | null) => {
    // 嵌套确认优先回父弹窗；Radix 菜单项在打开弹窗时已卸载，回到面板里的菜单开关。
    const parent = active instanceof HTMLElement ? active.closest<HTMLElement>('.ui-dialog') : null;
    const trigger = lastPanelFocusRef.current;
    const panel = panelRef.current;
    // 菜单在卸载后异步把焦点还给开关，此时新对话框已经打开。
    const redirect = () => {
      (dialog.querySelector<HTMLElement>('[data-autofocus]:not(:disabled)') ?? dialog).focus({ preventScroll: true });
    };
    panel?.addEventListener('focusin', redirect);
    return () => {
      panel?.removeEventListener('focusin', redirect);
      requestAnimationFrame(() => {
        const current = document.activeElement;
        if (!panelRef.current || (current !== document.body && current !== panelRef.current && current !== parent)) return;
        if (parent?.isConnected && active instanceof HTMLElement) {
          active.focus({ preventScroll: true });
          if (!parent.contains(document.activeElement)) parent.focus({ preventScroll: true });
        } else restoreFocusToPanel(trigger);
      });
    };
  }, [restoreFocusToPanel]);

  const getMeta = useCallback(
    (a: ManagedAccountView) => client.getAccountDisplayMeta?.(a.kind, a.id),
    [client],
  );
  const titleOf = useCallback(
    (a: ManagedAccountView) => getMeta(a)?.title || a.label || a.id,
    [getMeta],
  );

  const startAdd = useCallback(() => {
    loginFlow.claimWindow();
    setChooseRoute(true);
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
    else startAdd();
  }, [initialLogin, initialKind, capabilitiesMap, loginFlow, startAdd]);

  const startRelogin = useCallback((account: ManagedAccountView, replacement?: Route) => {
    const route = replacement ?? effectiveRoute(account);
    if (!replacement && route.place === 'vm' && route.vmId && /线路已(?:删除|过期)/.test(account.routeProblem ?? '')) {
      setRepair(account);
      return;
    }
    const error = routes.info(route).error || (!replacement && account.routeProblem);
    if (error) { setPageNotice({ text: error, tone: 'danger' }); return; }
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
  }, [getMeta, loginFlow, titleOf, routes]);
  const showAccount = (a: ManagedAccountView) => {
    setKind(a.kind);
    setLocateId(a.id);
    setTab('accounts');
  };

  const needsLocations = accounts.some(a => a.place === 'vm') || loginFlow.flows.some(f => f.route.place === 'vm');
  useEffect(() => {
    if (tab === 'accounts' && needsLocations) void routes.load();
  }, [tab, needsLocations]);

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
  const conflict = loginFlow.issue ?? (activeFlow?.code ? activeFlow : undefined);
  const existing = conflict?.details;
  const existingVm = existing?.route?.place === 'vm' ? existing.route.vmId : undefined;
  const subDialogOpen = Boolean(loginDialogOpen || chooseRoute || repair || conflict);
  useEffect(() => {
    if (existing?.route?.place === 'vm' && !routes.machines) void routes.load();
  }, [existing]);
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
    <DialogFocusScope.Provider value={captureDialogFocus}>
    <AccountRoutes.Provider value={routes}>
      {createPortal(
        <div ref={scrimRef} className="ui-dialog__scrim cz-modal-scrim">
          <div
            ref={panelRef}
            className="cz-acct-mgr cz-am cz-mg cz-mc cz-modal"
            role="dialog"
            aria-modal="true"
            aria-label="管理"
            tabIndex={-1}
          >
            <ManageNav
              value={tab}
              onChange={(next) => { setVmTarget(null); setUsageTarget(null); setTab(next); }}
              footer={onEnterDebug && (
                <button type="button" className="cz-mc-item" onClick={() => requestClose(() => { onClose(); onEnterDebug(); })}>
                  <Icon name="bug" size={16} />
                  <span>调试模式</span>
                </button>
              )}
            />
            <button type="button" className="cz-acct-mgr__x" aria-label="关闭" title="关闭" onClick={close}>
              <Icon name="close" size={14} />
            </button>
            <div id="cz-mc-panel" className="cz-mc-panel" role="tabpanel" aria-labelledby={`cz-mc-tab-${tab}`}>
            {tab === 'user' && <UserPage client={client} />}
            {tab === 'models' && (
              <ModelsPage
                accounts={accounts}
                client={client}
                busyKeys={busyKeys}
                runTask={runTask}
                notice={pageNotice}
                onAdd={(next) => { setKind(next); setTab('accounts'); startAdd(); }}
                onEdit={startRelogin}
              />
            )}
            {tab === 'usage' && <UsagePage target={usageTarget} />}
            {tab === 'accounts' && (
              <AccountsPage
                client={client}
                install={install && !!initialKind && ACCOUNT_KIND_ENGINE[kind] === ACCOUNT_KIND_ENGINE[initialKind]}
                reload={() => void loadSnapshot()}
                accounts={accounts}
                capabilitiesMap={capabilitiesMap}
                flows={loginFlow.flows}
                openFlowId={loginFlow.openFlowId}
                kind={kind}
                onKind={setKind}
                locateId={locateId}
                onLocated={() => setLocateId(undefined)}
                runTask={runTask}
                onUsage={target => { setUsageTarget(target); setTab('usage'); }}
                onTopology={(vmId, a) => {
                  setVmTarget({ vmId, member: { engine: ACCOUNT_KIND_ENGINE[a.kind], id: a.id }, view: 'topology' });
                  setTab('vm');
                }}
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
                  void runTask(
                    `retry-route-${a.id}`,
                    () => client.testAccount(a.kind, a.id),
                    {
                      pending: `正在重试「${titleOf(a)}」的节点连接…`,
                      success: (res) => (res.ok
                        ? `「${titleOf(a)}」节点连接已恢复（${res.ms}ms）`
                        : `「${titleOf(a)}」节点仍连不上：${res.error ?? '请稍后重试'}`),
                      refresh: true,
                    },
                  );
                }}
                onResumeFlow={(id) => void loginFlow.open(id)}
                onCancelFlow={(id) => void loginFlow.cancel(id)}
                onPreviewRemove={(id) => client.previewRemove(kind, id)}
                onRemoveAccount={async (id, force) => {
                  await runTask(`remove-account-${kind}-${id}`, async () => {
                    setPageNotice(null);
                    if (force) await client.removeAccount(kind, id, true);
                    else await client.removeAccount(kind, id);
                    clearAccountAuthProfile(familyOfKind(kind), id);
                    // 回执已确认移除，直接撤行，不能让提交前发出的旧快照再把它加回来。
                    appliedSnapshotSeqRef.current = ++snapshotSeqRef.current;
                    setAccounts(rows => rows.filter(a => a.kind !== kind || a.id !== id));
                  });
                  // 移除账号后原行的「⋯」触发按钮已销毁，若焦点掉到 body 则回到账号页内合理位置
                  window.requestAnimationFrame(() => {
                    if (!panelRef.current?.contains(document.activeElement)) {
                      restoreFocusToPanel(null);
                    }
                  });
                }}
                onShown={(a, shown) => void runTask(`shown-${a.kind}-${a.id}`, () => client.setShown(a.kind, a.id, shown), { refresh: true })}
                onToggleDisabled={(a) => {
                  void runTask(`disable-${a.id}`, () => client.setDisabled(a.kind, a.id, !a.disabled), {
                    success: a.disabled ? `已启用「${titleOf(a)}」` : `已停用「${titleOf(a)}」`,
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
              />
            )}
            {tab === 'nodes' && (
              <NodesPage
                accounts={accounts}
                env={env}
                client={client}
                getMeta={getMeta}
                back={null}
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
                target={vmTarget}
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
          </div>
        </div>,
        document.body,
      )}

      {client.topology && <NetworkReview model={client.topology} />}
      {(chooseRoute || repair) && <RouteMenu key={kind} kind={kind} switchKind={setKind} capabilities={capabilitiesMap[kind]}
        vmId={repair?.route?.place === 'vm' ? repair.route.vmId : undefined}
        close={() => { setChooseRoute(false); setRepair(undefined); entryProfile.current = undefined; }}
        onPick={route => {
          setChooseRoute(false);
          if (repair) { setRepair(undefined); startRelogin(repair, route); }
          else setDraft({ draftId: loginFlow.claimWindow(), kind, route });
        }} />}
      {conflict ? <Dialog title="无法登录" dismiss="outside" onClose={() => { setDraft(null); loginFlow.hide(); }}
        footer={d => <><Button onClick={d.close}>关闭</Button>
          {existing && <Button variant="primary" onClick={async () => {
            const target = accounts.find(a => a.family === existing.family && a.id === existing.accountId);
            d.close();
            if (target) showAccount(target);
            else {
              await loadSnapshot();
              setKind(activeFlow?.kind ?? kind); setLocateId(existing.accountId); setTab('accounts');
            }
          }}>查看该账号</Button>}
        </>}>
        {conflict.code === 'ACCOUNT_ROUTE_FIXED' ? '账号的登录位置和线路已固定，无法更改。' :
          `该账号已在 ${existing?.route?.place === 'host' ? '本机' : existing?.route?.place === 'vm' ? routes.machines?.find(m => m.id === existingVm)?.name ?? '虚拟机' : '其他位置'} 登录`}
      </Dialog> : loginDialogOpen && (
        <AuthProfileProvider value={browserProfile}>
        <LoginDialog
          client={client}
          key={activeFlow ? activeFlow.flowId : loginFlow.openFlowId ? `loading-${loginFlow.openFlowId}` : `draft-${draft?.draftId}`}
          flow={activeFlow}
          openFlowId={loginFlow.openFlowId}
          loading={loginFlow.loadingFlow}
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
        />
        </AuthProfileProvider>
      )}
    </AccountRoutes.Provider>
    </DialogFocusScope.Provider>
  );
}
