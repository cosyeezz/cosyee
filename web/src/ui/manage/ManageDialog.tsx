// 统一配置页外框：账号 / 代理节点 / 虚拟机。所有数据经 ManageClient 访问，登录流程经 useLoginFlow 统一管理。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  AccountCapabilities,
  AccountKind,
  AccountPlace,
  ManagedAccountView,
  Route,
  StartLoginInput,
} from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { Button, Dialog, SegmentedControl } from '../kit';
import { useMorph } from '../motion/morph';
import { DialogError } from '../sidebar/accountDialogParts';
import { useDismiss } from '../sidebar/useDismiss';
import { useFocusTrap } from '../sidebar/useFocusTrap';
import { AccountsPage } from './AccountsPage';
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
import type { ManageEnvironment, ManageTab, RenderLoginView } from './types';
import { useLoginFlow } from './useLoginFlow';
import { VmPage } from './VmPage';
import '../sidebar/Sidebar.css';
import '../sidebar/AccountManager.css';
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

/** 去代理节点页之前在做什么 */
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
  initialTab?: ManageTab;
  initialKind?: AccountKind;
  /** 打开时直接展开这个账号的线路 */
  initialAccount?: string;
  /** 打开时直接接回某个进行中的登录流程 */
  initialFlowId?: string | null;
}

export function ManageDialog({
  client,
  loginView,
  onClose,
  initialTab = 'accounts',
  initialKind,
  initialAccount,
  initialFlowId,
}: ManageDialogProps) {
  const [tab, setTab] = useState<ManageTab>(initialTab);
  const [kind, setKind] = useState<AccountKind>(initialKind ?? 'claude');
  const [mapId, setMapId] = useState<string | null>(initialAccount ?? null);
  const [origin, setOrigin] = useState<Origin | null>(null);

  const [accounts, setAccounts] = useState<ManagedAccountView[]>([]);
  const [capabilities, setCapabilities] = useState<AccountCapabilities[]>([]);
  const [env, setEnv] = useState<ManageEnvironment>(EMPTY_ENV);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const [draft, setDraft] = useState<LoginDraft | null>(null);
  const [moving, setMoving] = useState<{ account: ManagedAccountView; route: Route } | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [moveBusy, setMoveBusy] = useState(false);
  const [relocateDup, setRelocateDup] = useState<RelocateDuplicateState | null>(null);

  const loginFlow = useLoginFlow(client);

  const capabilitiesMap = useMemo(() => {
    const map: Partial<Record<AccountKind, AccountCapabilities>> = {};
    for (const c of capabilities) map[c.kind] = c;
    return map;
  }, [capabilities]);

  const loadSnapshot = useCallback(async () => {
    const [nextAccounts, nextCaps, nextEnv] = await Promise.all([
      client.listAccounts(),
      client.getCapabilities(),
      client.getEnvironment(),
    ]);
    setAccounts(nextAccounts);
    setCapabilities(nextCaps);
    setEnv(nextEnv);
    if (initialAccount && !initialKind) {
      const hit = nextAccounts.find((a) => a.id === initialAccount);
      if (hit) setKind(hit.kind);
    }
  }, [client, initialAccount, initialKind]);

  useEffect(() => {
    void loadSnapshot();
    return client.subscribeState(() => {
      void loadSnapshot();
    });
  }, [client, loadSnapshot]);

  const initialFlowOpened = useRef(false);
  useEffect(() => {
    if (!initialFlowId || initialFlowOpened.current) return;
    initialFlowOpened.current = true;
    void loginFlow.open(initialFlowId);
  }, [initialFlowId, loginFlow]);

  const scrimRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const { requestClose } = useMorph(panelRef, { scrimRef, restoreFocus: true });
  const close = useCallback(() => requestClose(onClose), [requestClose, onClose]);
  useFocusTrap(panelRef);
  useDismiss(true, panelRef, close);
  useEffect(() => {
    if (!panelRef.current?.contains(document.activeElement)) {
      panelRef.current?.focus({ preventScroll: true });
    }
  }, []);

  const getMeta = useCallback(
    (id: string) => client.getAccountDisplayMeta?.(id),
    [client],
  );
  const titleOf = useCallback(
    (a: ManagedAccountView) => getMeta(a.id)?.title || a.label || a.id,
    [getMeta],
  );

  const startAdd = useCallback((targetKind: AccountKind, route: Route) => {
    loginFlow.clearError();
    setDraft({ kind: targetKind, route });
  }, [loginFlow]);

  const startRelogin = useCallback((account: ManagedAccountView) => {
    const route = effectiveRoute(account);
    const methods = methodsForPlace(account.capabilities, route.place);
    loginFlow.clearError();
    // 只有 1 种方式且无必填字段时，重登可直接启动（若已有流程会自动接回）
    if (methods.length === 1 && methods[0]!.fields.every((f) => !f.required)) {
      void loginFlow.start({
        kind: account.kind,
        route,
        accountId: account.id,
        method: methods[0]!.id,
      });
      return;
    }
    setDraft({
      kind: account.kind,
      route,
      accountId: account.id,
      accountTitle: titleOf(account),
    });
  }, [loginFlow, titleOf]);

  const executeRouteChange = useCallback(async (
    account: ManagedAccountView,
    route: Route,
    onDuplicate?: 'use-existing',
  ) => {
    setMoveBusy(true);
    setMoveError(null);
    try {
      const res = await client.setRoute(
        account.id,
        route,
        onDuplicate ? { onDuplicate } : undefined,
      );
      if (res.status === 'updated') {
        setMoving(null);
        setRelocateDup(null);
        setStatusNotice(`已把「${titleOf(account)}」切换到「${routeLabel(res.route, env.nodes)}」`);
      } else if (res.status === 'restored') {
        setMoving(null);
        setRelocateDup(null);
        setStatusNotice(`已改用「${placeLabel(res.route.place)}」处已有的同一账号，原配置已同步`);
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
      await loadSnapshot();
    } catch (e) {
      const inProgress = extractLoginInProgress(e);
      if (inProgress) {
        setMoving(null);
        setRelocateDup(null);
        await loginFlow.open(inProgress.flowId);
        return;
      }
      setMoveError(e instanceof Error ? e.message : '换位置失败，请重试');
    } finally {
      setMoveBusy(false);
    }
  }, [client, env.nodes, loadSnapshot, loginFlow, titleOf]);

  const handleChangeRoute = useCallback((account: ManagedAccountView, route: Route) => {
    const cur = effectiveRoute(account);
    if (sameRoute(cur, route)) return;
    setMoveError(null);
    if (needsRelogin(cur, route)) {
      setMoving({ account, route });
    } else {
      void executeRouteChange(account, route);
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
  const back: NodeReturn | null = origin && {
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
  };

  const activeFlow = loginFlow.activeFlow;
  const activeAccount = activeFlow?.targetAccountId
    ? accounts.find((a) => a.id === activeFlow.targetAccountId)
    : activeFlow?.accountId
      ? accounts.find((a) => a.id === activeFlow.accountId)
      : undefined;

  const handleDraftStart = async (input: StartLoginInput) => {
    const started = await loginFlow.start(input);
    if (started) setDraft(null);
  };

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
                  setTab(next);
                  if (next !== 'nodes') setOrigin(null);
                }}
              />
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
                statusNotice={statusNotice}
                onStartAdd={startAdd}
                onRelogin={startRelogin}
                onRetryRoute={(a) => {
                  const r = effectiveRoute(a);
                  setStatusNotice(`正在重试「${titleOf(a)}」的节点连接…`);
                  void (async () => {
                    try {
                      if (r.place === 'vm' && r.via === 'node') {
                        await client.testNodes([r.nodeId]);
                      }
                      const res = await client.testAccount(a.id);
                      await loadSnapshot();
                      setStatusNotice(
                        res.ok
                          ? `「${titleOf(a)}」节点连接已恢复（${res.ms}ms）`
                          : `「${titleOf(a)}」节点仍连不上：${res.error ?? '请换一个节点'}`,
                      );
                    } catch (e) {
                      setStatusNotice(e instanceof Error ? e.message : '重试失败');
                    }
                  })();
                }}
                onResumeFlow={(id) => void loginFlow.open(id)}
                onCancelFlow={(id) => void loginFlow.cancel(id)}
                onChangeRoute={handleChangeRoute}
                onPreviewRemove={(id) => client.previewRemove(id)}
                onRemoveAccount={async (id) => {
                  await client.removeAccount(id);
                  setStatusNotice('已移除账号');
                  await loadSnapshot();
                }}
                onToggleDisabled={(a) => {
                  void client.setDisabled(a.id, !a.disabled).then(
                    () => {
                      setStatusNotice(a.disabled ? `已启用「${titleOf(a)}」` : `已停用「${titleOf(a)}」`);
                      return loadSnapshot();
                    },
                    (e: unknown) => setStatusNotice(e instanceof Error ? e.message : '操作失败'),
                  );
                }}
                onSetDefault={(a) => {
                  void client.setActive(a.kind, a.id).then(
                    () => {
                      setStatusNotice(`已将「${titleOf(a)}」设为默认账号`);
                      return loadSnapshot();
                    },
                    (e: unknown) => setStatusNotice(e instanceof Error ? e.message : '设置失败'),
                  );
                }}
                onTestAccount={(a) => {
                  setStatusNotice(`正在测试「${titleOf(a)}」…`);
                  void client.testAccount(a.id).then(
                    (res) => setStatusNotice(
                      res.ok
                        ? `「${titleOf(a)}」测试通过（${res.ms}ms）`
                        : `「${titleOf(a)}」测试失败：${res.error ?? '无法连接'}`,
                    ),
                    (e: unknown) => setStatusNotice(e instanceof Error ? e.message : '测试失败'),
                  );
                }}
                onRunAction={(a, actionName) => {
                  const spec = a.capabilities.actions.find((x) => x.name === actionName);
                  void client.runAction(a.id, actionName, undefined as never).then(
                    () => setStatusNotice(`已执行「${spec?.label ?? actionName}」`),
                    (e: unknown) => setStatusNotice(e instanceof Error ? e.message : '执行失败'),
                  );
                }}
                onAddNode={(a) => goNodes({ kind: a?.kind ?? kind, accountId: a?.id })}
              />
            )}
            {tab === 'nodes' && (
              <NodesPage
                accounts={accounts}
                env={env}
                client={client}
                getMeta={getMeta}
                back={back}
                onShowAccount={showAccount}
              />
            )}
            {tab === 'vm' && (
              <VmPage
                accounts={accounts}
                env={env}
                client={client}
                getMeta={getMeta}
              />
            )}
          </div>
        </div>,
        document.body,
      )}

      {(activeFlow || loginFlow.openFlowId || draft) && (
        <LoginDialog
          key={activeFlow ? activeFlow.flowId : loginFlow.openFlowId ? `loading-${loginFlow.openFlowId}` : `draft-${draft?.kind}-${draft?.accountId ?? 'new'}`}
          flow={activeFlow}
          loading={!!loginFlow.openFlowId && !activeFlow}
          draft={loginFlow.openFlowId ? null : draft}
          capabilities={capabilitiesMap[activeFlow?.kind ?? draft?.kind ?? kind]}
          env={env}
          accountTitle={activeAccount ? titleOf(activeAccount) : draft?.accountTitle}
          busy={loginFlow.busy}
          cancelling={loginFlow.cancelling}
          error={loginFlow.error}
          pollError={loginFlow.pollError}
          loginView={loginView}
          onStart={handleDraftStart}
          onConfirmInstallVm={async (id) => { await loginFlow.confirmInstallVm(id); }}
          onSubmitCode={async (id, code) => { await loginFlow.submitCode(id, code); }}
          onSubmitAnswer={async (id, pid, val) => { await loginFlow.submitAnswer(id, pid, val); }}
          onRetry={async (id) => { await loginFlow.retry(id); }}
          onUpdateRoute={async (id, route) => { await loginFlow.updateRoute(id, route); }}
          onResolveDuplicate={async (id, decision) => {
            await loginFlow.resolveDuplicate(id, decision);
            await loadSnapshot();
          }}
          onHide={() => {
            setDraft(null);
            loginFlow.hide();
          }}
          onCancel={async (id) => {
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
                onClick={() => void executeRouteChange(moving.account, moving.route)}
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
                onClick={() => void executeRouteChange(relocateDup.account, relocateDup.route, 'use-existing')}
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
