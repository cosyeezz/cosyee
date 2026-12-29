// 账号页：账号类型导航、进行中登录接回条、账号行、线路展开、能力驱动操作菜单。
import { useEffect, useRef, useState } from 'react';
import {
  familyOfKind,
  quotaSeverity,
  type AccountActionName,
  type AccountCapabilities,
  type AccountKind,
  type DelegateAccountGroup,
  type AccountRemovalCheck,
  type LoginFlowSummary,
  type ManagedAccountView,
  type Route,
} from '@cosyee/shared';
import { BrandIcon } from '../icons/BrandIcon';
import { Icon } from '../icons/Icon';
import { Button } from '../kit';
import { CliInstall } from './CliInstall';
import { DELEGATE_UI, KIND_UI } from './kindUi';
import { KiroEngines } from './KiroEngines';
import { AccountRow, type RemovalCheck, type RowMenuItem, type RowSummary } from '../sidebar/AccountManagerRow';
import { UsageOverview, type UsageOverviewTarget } from '../ledger/UsageOverview';
import { AccountTools } from './AccountTools';
import { AccountEdit } from './AccountEdit';
import { AccountHistory, accountFacts, probeText } from './accountFacts';
import { QuotaLines, tightestWindow, knownWindow, windowTone, remainingOf, type QuotaWindow } from '../sidebar/AccountQuota';
import {
  effectiveRoute,
  FLOW_STATUS_TEXT,
  isFlowActive,
  KINDS,
  kindTitle,
  nextChoiceIndex,
  moveLocalDefaultBlockReason,
  nodeOf,
  routeLabel,
  sameRoute,
  type MapAccountItem,
} from './logic';
import { RouteMap } from './RouteMap';
import { RouteMenu } from './RouteMenu';
import type { AccountDisplayMeta, ManageEnvironment, PageNotice, SnapshotState } from './types';

/** 单行线路图里最多带几个走同一出口的账号 */
const PEERS = 3;

/** 本段无需参数界面即可直接执行的无参动作（按 AccountActionPayloadMap 契约判断，不按账号类型判断） */
export type VoidAccountActionName = 'reset-probe' | 'service-status' | 'service-start' | 'service-stop';

export function isVoidAccountAction(name: AccountActionName): name is VoidAccountActionName {
  return name === 'reset-probe'
    || name === 'service-status'
    || name === 'service-start'
    || name === 'service-stop';
}

function toRemovalCheck(check: AccountRemovalCheck | null, label: (id: string) => string): RemovalCheck | null {
  const usage = check?.usage;
  if (!check || !usage || typeof check.canRemove !== 'boolean' || !Array.isArray(check.reasons)
    || !Number.isSafeInteger(usage.running) || usage.running < 0 || !Number.isSafeInteger(usage.boundSessions) || usage.boundSessions < 0
    || typeof usage.isDefault !== 'boolean' || !Array.isArray(usage.delegateDefault)
    || !usage.delegateDefault.every(g => typeof g === 'string' && Object.hasOwn(DELEGATE_UI, g))
    || !check.reasons.every(r => typeof r === 'string' && r.trim())
    || (usage.isDefault && usage.nextDefault !== null && (typeof usage.nextDefault !== 'string' || !usage.nextDefault.trim()))) return null;
  const lines: string[] = [];
  if (check.usage.running > 0) lines.push(`${check.usage.running} 个会话正在使用这个账号`);
  if (check.usage.boundSessions > 0) lines.push(`${check.usage.boundSessions} 个历史会话绑定了这个账号`);
  if (usage.isDefault) lines.push(`它是当前默认账号，移除后${usage.nextDefault ? `改用「${label(usage.nextDefault)}」` : '没有可用账号'}`);
  if (usage.delegateDefault.length) lines.push(`它是 ${usage.delegateDefault.map(g => DELEGATE_UI[g].title).join('、')} 的委派默认`);
  for (const r of check.reasons) {
    if (!lines.includes(r)) lines.push(r);
  }
  return {
    loading: false,
    lines,
    hasRunning: check.usage.running > 0,
    blocked: check.canRemove ? undefined : (check.reasons[0] ?? '账号正在使用中，暂时不能移除'),
  };
}

function accountTitle(account: ManagedAccountView, meta?: AccountDisplayMeta): string {
  return meta?.title || account.label || account.id;
}

function toMapItem(account: ManagedAccountView, meta?: AccountDisplayMeta): MapAccountItem {
  return {
    id: account.id,
    kind: account.kind,
    title: accountTitle(account, meta),
    route: effectiveRoute(account),
  };
}

function AccountRoute({
  account,
  accounts,
  env,
  getMeta,
  onPick,
  onAddNode,
}: {
  account: ManagedAccountView;
  accounts: readonly ManagedAccountView[];
  env: ManageEnvironment;
  getMeta?: (a: ManagedAccountView) => AccountDisplayMeta | undefined;
  onPick: (route: Route) => void;
  onAddNode: () => void;
}) {
  const curRoute = effectiveRoute(account);
  const peers = accounts.filter((x) => x.id !== account.id && sameRoute(effectiveRoute(x), curRoute));
  const more = peers.length - PEERS;
  const mapItems = [account, ...peers.slice(0, PEERS)].map((a) => toMapItem(a, getMeta?.(a)));
  const moveVmBlockReason = moveLocalDefaultBlockReason(account, 'vm');

  return (
    <div className="cz-mg-route" id={`cz-mg-route-${account.id}`}>
      <RouteMap accounts={mapItems} nodes={env.nodes} focusId={account.id} />
      <div className="cz-mg-route__foot">
        <span>{more > 0 ? `另有 ${more} 个账号走这条线路` : ''}</span>
        <RouteMenu
          capabilities={account.capabilities}
          nodes={env.nodes}
          label="改连接方式"
          current={curRoute}
          moveVmBlockReason={moveVmBlockReason}
          onPick={onPick}
          onAddNode={onAddNode}
        >
          <Button size="sm">
            改连接方式
            <Icon name="chevron-down" size={12} />
          </Button>
        </RouteMenu>
      </div>
    </div>
  );
}

export interface AccountsPageProps {
  install?: boolean;
  accounts: readonly ManagedAccountView[];
  capabilitiesMap: Readonly<Partial<Record<AccountKind, AccountCapabilities>>>;
  flows: readonly LoginFlowSummary[];
  openFlowId: string | null;
  env: ManageEnvironment;
  kind: AccountKind;
  onKind: (kind: AccountKind) => void;
  /** 展开着线路图的账号 */
  mapId: string | null;
  onMap: (id: string | null) => void;
  getMeta?: (a: ManagedAccountView) => AccountDisplayMeta | undefined;
  client: import('./client').ManageClient;
  reload: () => void;
  /** 操作提示条（含失败错误与流程提示） */
  statusNotice?: PageNotice | null;
  /** 正在取消中的登录流程 ID（取消期间禁用继续登录/放弃按钮） */
  cancellingFlowIds?: ReadonlySet<string>;
  /** 登录列表读取失败原因与重试 */
  flowListError?: string | null;
  flowListReady: boolean;
  onRetryFlowList?: () => void;
  /** 首次读取状态 */
  snapshotState?: SnapshotState;
  snapshotError?: string | null;
  onRetrySnapshot?: () => void;
  onStartAdd: (kind: AccountKind, route: Route) => void;
  onRelogin: (account: ManagedAccountView) => void;
  onRetryRoute: (account: ManagedAccountView) => void;
  onResumeFlow: (flowId: string) => void;
  onCancelFlow: (flowId: string) => void;
  onChangeRoute: (account: ManagedAccountView, route: Route) => void;
  onPreviewRemove: (accountId: string) => Promise<AccountRemovalCheck>;
  onRemoveAccount: (accountId: string) => Promise<void>;
  onShown: (account: ManagedAccountView, shown: boolean) => void;
  onToggleDisabled: (account: ManagedAccountView) => void;
  onSetDefault: (account: ManagedAccountView) => void;
  onDelegate: (group: DelegateAccountGroup, id: string) => void;
  onTestAccount: (account: ManagedAccountView) => void;
  onRunAction: (account: ManagedAccountView, actionName: VoidAccountActionName) => void;
  /** 去代理节点页添加；带账号时是给它换线路 */
  onAddNode: (account?: ManagedAccountView) => void;
}

export function AccountsPage({
  client, reload, accounts, install,
  capabilitiesMap,
  flows,
  openFlowId,
  env,
  kind,
  onKind,
  mapId,
  onMap,
  getMeta,
  statusNotice,
  cancellingFlowIds,
  flowListError,
  flowListReady,
  onRetryFlowList,
  snapshotState = 'ready',
  snapshotError,
  onRetrySnapshot,
  onStartAdd,
  onRelogin,
  onRetryRoute,
  onResumeFlow,
  onCancelFlow,
  onChangeRoute,
  onPreviewRemove,
  onRemoveAccount,
  onShown, onToggleDisabled,
  onSetDefault, onDelegate,
  onTestAccount,
  onRunAction,
  onAddNode,
}: AccountsPageProps) {
  const [editing, setEditing] = useState<{ kind: AccountKind; id: string; tag: boolean; initial: string }>();
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const [usage, setUsage] = useState<UsageOverviewTarget | 'all' | null>(null);
  const [tools, setTools] = useState<ManagedAccountView | 'groups' | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [removalCheck, setRemovalCheck] = useState<RemovalCheck | null>(null);
  const removalSeqRef = useRef(0);
  // 全量重拉会替换所有行，额度采样也会产生新对象。只比较决定移除资格和回落提示的状态。
  const removalSource = useRef('');
  const removalKey = (account: ManagedAccountView, row: AccountDisplayMeta['row']) => JSON.stringify([
    account.kind, account.id, account.isDefault, account.delegateDefaults, account.place,
    row?.family, row?.id, row?.isDefault, row?.active, row?.delegateDefault, row?.running,
    row?.login?.status, row?.disabled, row?.place,
  ]);
  const prevRemovingIdRef = useRef<string | null>(null);

  // 移除确认卡关闭（取消/Esc/确认移除）后，把焦点归还到该行「⋯」按钮或账号页内合理位置
  useEffect(() => {
    const prev = prevRemovingIdRef.current;
    prevRemovingIdRef.current = removingId;
    if (!prev || removingId) return;
    const raf = window.requestAnimationFrame(() => {
      const rowMore = document.querySelector<HTMLElement>(`[data-row="${prev}"] button.cz-am-more`);
      if (rowMore && rowMore.isConnected && rowMore.getClientRects().length > 0) {
        rowMore.focus({ preventScroll: true });
        return;
      }
      const fallback = document.querySelector<HTMLElement>(
        '#cz-mg-accounts .cz-am-head-acts button:not(:disabled), #cz-mg-accounts .cz-am-row__head',
      );
      fallback?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [removingId]);

  const list = accounts.filter((a) => a.kind === kind && !a.movedTo);
  const kindCap = capabilitiesMap[kind];
  const ui = KIND_UI[kind];
  const navRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const nav = navRef.current;
    if (!nav || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      nav.setAttribute('aria-orientation', getComputedStyle(nav).flexDirection === 'row' ? 'horizontal' : 'vertical');
    });
    observer.observe(nav);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (editing && (editing.kind !== kind || !list.some(a => a.id === editing.id))) setEditing(undefined);
    if (removingId && !list.some(a => a.id === removingId)) {
      ++removalSeqRef.current;
      setRemovingId(null);
      setRemovalCheck(null);
    }
  }, [accounts, kind, editing, removingId]);
  useEffect(() => {
    if (!mapId || snapshotState !== 'ready') return;
    const route = document.getElementById(`cz-mg-route-${mapId}`);
    route?.closest('[data-row]')?.querySelector<HTMLElement>('.cz-mg-net')?.focus({ preventScroll: true });
    route?.scrollIntoView?.({ block: 'nearest' });
  }, [mapId, kind, snapshotState]);
  const pendingFlows = flows.filter((f) => f.kind === kind && f.flowId !== openFlowId && isFlowActive(f.status));

  const openRemove = (account: ManagedAccountView, source: AccountDisplayMeta['row']) => {
    const accountId = account.id;
    removalSource.current = removalKey(account, source);
    setRemovingId(accountId);
    setRemovalCheck({ loading: true, lines: [], hasRunning: false });
    // 关掉后又点开另一个账号时，前一个账号的检查结果晚到不得显示
    const seq = ++removalSeqRef.current;
    const show = (check: RemovalCheck | null) => {
      if (removalSeqRef.current === seq) setRemovalCheck(check);
    };
    void onPreviewRemove(accountId).then(
      (check) => show(toRemovalCheck(check, id => {
        const next = accounts.find(a => a.family === familyOfKind(kind) && a.id === id);
        return next ? accountTitle(next, getMeta?.(next)) : id;
      })),
      (err: unknown) => show({
        loading: false,
        lines: [],
        hasRunning: false,
        blocked: err instanceof Error ? err.message : '无法检查账号占用情况',
      }),
    );
  };

  const renderRow = (account: ManagedAccountView) => {
    const meta = getMeta?.(account);
    const title = accountTitle(account, meta);
    const curRoute = effectiveRoute(account);
    const showMap = mapId === account.id;
    const node = nodeOf(curRoute, env.nodes);
    const routeLost = curRoute.place === 'vm'
      && (curRoute.via === 'unset' || (curRoute.via === 'node' && (!node || node.state === 'failed')));
    const stopping = flows.some(f => f.stopping && f.family === account.family
      && (f.targetAccountId === account.id || f.accountId === account.id));
    const reloginReason = stopping ? '正在停止登录' : account.reloginProblem;

    const hasRouteProblem = Boolean(account.routeProblem || routeLost);
    const hasLoginProblem = !account.loggedIn;

    // 节点不通优先于重新登录：先重试/换节点（不支持测试的类型不显示「重试」），纯登录失效才给重新登录
    const problem = hasRouteProblem
      ? {
        text: account.routeProblem ?? '代理节点暂时连不上',
        action: account.capabilities.supportsTest
          ? { label: '重试', onClick: () => onRetryRoute(account) }
          : undefined,
      }
      : hasLoginProblem
        ? {
          text: reloginReason ? `需要重新登录（${reloginReason}）` : '需要重新登录',
          action: reloginReason ? undefined : { label: '重新登录', onClick: () => onRelogin(account) },
        }
        : meta?.problemText
          ? { text: meta.problemText }
          : undefined;

    const row = meta?.row;
    const { quota: showQuota, actions, canRename, canTest } = accountFacts(account, row);
    const hasProbe = actions.some(a => a.name === 'reset-probe');
    const probe = hasProbe && row && 'resetProbe' in row ? row.resetProbe : undefined;
    const tag = row && 'apiTag' in row ? row.apiTag ?? '' : '';
    const canTag = actions.some(a => a.name === 'api-tag');
    const locked = flows.some(f => f.family === account.family && isFlowActive(f.status)
      && (!(f.targetAccountId || f.accountId)?.trim() || f.targetAccountId === account.id || f.accountId === account.id));
    const removeReason = row?.isDefault || account.id === 'default' ? '本机默认账号不能移除'
      : !row || !account.id.trim() || row.family !== account.family || row.id !== account.id || typeof row.isDefault !== 'boolean' || !['loggedIn', 'loggedOut', 'invalid'].includes(row.login?.status)
        || (row.running !== undefined && (!Number.isSafeInteger(row.running) || row.running < 0)) ? '无法确认账号状态'
      : locked ? '正在登录或换位置' : flowListError || !flowListReady ? '无法确认登录状态' : undefined;
    const edit = editing?.kind === kind && editing.id === account.id ? editing : undefined;
    const quotaWindows: QuotaWindow[] = showQuota
      ? (meta?.quotaWindows ?? []).map((w) => ({
        key: w.key,
        label: w.label,
        percent: w.usedPercent,
        severity: quotaSeverity(w.usedPercent, w.reported), rejected: w.rejected,
        resetsAt: w.resetsAt ?? null,
      }))
      : [];
    const tight = tightestWindow(quotaWindows, Date.now());
    const summary: RowSummary = !showQuota
      ? { kind: 'none' }
      : tight && knownWindow(tight)
        ? { kind: 'pct', left: remainingOf(tight), tone: windowTone(tight), reset: meta?.summary?.kind === 'pct' ? meta.summary.reset : undefined }
        : quotaWindows.length && meta?.summary?.kind === 'pct' ? { kind: 'none' } : meta?.summary ?? { kind: 'none' };
    const summaryTone = summary.kind === 'pct' ? summary.tone : 'ok';
    const credential = ui.showHostCredential && curRoute.place !== 'vm' && row && 'kiro' in row ? row.kiro?.credential : undefined;
    const issue = credential === 'quota' ? '额度用完' : credential === 'disabled' ? '凭据已停用' : credential === 'missing' ? '凭据缺失' : null;
    const flag = meta?.flag
      ?? (issue ? { text: issue, tone: 'danger' as const } : undefined)
      ?? (tight?.rejected
        ? { text: '上游已拒绝请求', tone: 'danger' as const }
        : undefined);
    const detailNode = showQuota
      ? (meta?.detail ?? (quotaWindows.length > 0 ? <QuotaLines windows={quotaWindows} /> : null))
      : null;

    // 动作按声明的位置过滤；需要参数且本段没有参数界面的动作不显示，不再传 undefined as never
    const visibleActions = actions.filter(act => isVoidAccountAction(act.name)
      && !(act.name === 'reset-probe' && account.capabilities.supportsTest));

    const delegates: DelegateAccountGroup[] = [];
    if (account.loggedIn && !account.disabled) {
      if (!ui.hostOnlyDelegate || curRoute.place !== 'vm') delegates.push(kind);
      if (ui.cliDelegate && row && 'kiro' in row && row.kiro?.kirocli) delegates.push(ui.cliDelegate);
    }
    const menu: RowMenuItem[] = [
      {
        key: 'route',
        label: showMap ? '收起线路' : '查看线路',
        icon: 'swap-h',
        onSelect: () => onMap(showMap ? null : account.id),
      },
      {
        key: 'relogin',
        label: '重新登录',
        icon: 'login',
        disabled: !!reloginReason,
        hint: reloginReason ?? undefined,
        title: reloginReason ?? undefined,
        onSelect: () => onRelogin(account),
      },
      'sep',
      ...(!account.isDefault
        ? [{
          key: 'default',
          label: '设为默认',
          icon: 'check' as const,
          disabled: account.disabled,
          hint: account.disabled ? '已停用，启用后可设为默认' : undefined,
          onSelect: () => onSetDefault(account),
        }]
        : []),
      ...delegates.filter(group => !account.delegateDefaults.includes(group)).map(group => ({
        key: `delegate:${group}`,
        label: DELEGATE_UI[group].badge ? `设为 ${DELEGATE_UI[group].badge}` : '设为委派默认',
        onSelect: () => onDelegate(group, account.id),
      })),
      {
        key: 'usage', label: '查看用量', title: `查看「${title}」用量`,
        onSelect: () => setUsage({ backend: account.family, account: account.id, accountName: title, plan: meta?.plan }),
      },
      ...(ui.showRenew && account.capabilities.supportsRelogin && !reloginReason ? [{ key: 'renew', label: '续期', onSelect: () => onRelogin(account) }] : []),
      ...(canRename ? [{ key: 'rename', label: '改名', opensInlineEditor: true,
        onSelect: () => setEditing({ kind, id: account.id, tag: false, initial: row?.label ?? account.label }) }] : []),
      ...(canTag ? [{ key: 'tag', label: '类型', opensInlineEditor: true,
        onSelect: () => setEditing({ kind, id: account.id, tag: true, initial: tag }) }] : []),
      ...(account.capabilities.supportsTest && canTest
        ? [{
          key: 'test',
          label: probe?.state === 'sending' || probe?.state === 'checking' ? '测试中…' : '测试连接',
          disabled: probe?.state === 'sending' || probe?.state === 'checking',
          icon: 'refresh' as const,
          onSelect: () => hasProbe ? onRunAction(account, 'reset-probe') : onTestAccount(account),
        }]
        : []),
      ...visibleActions.map((act) => ({
        key: `act-${act.name}`,
        label: act.label,
        onSelect: () => {
          if (isVoidAccountAction(act.name)) onRunAction(account, act.name);
        },
      })),
      {
        key: 'settings', label: '账号设置', onSelect: () => setTools(account),
      },
      {
        key: 'disabled',
        label: account.disabled ? '启用账号' : '停用账号',
        disabled: !account.disabled && account.isDefault,
        hint: !account.disabled && account.isDefault ? '默认账号不能直接停用' : undefined,
        onSelect: () => onToggleDisabled(account),
      },
      'sep',
      {
        key: 'remove',
        label: !removeReason && row?.running ? '重新检查占用' : '移除',
        icon: 'trash',
        danger: true,
        disabled: !!removeReason,
        hint: removeReason,
        onSelect: () => openRemove(account, row),
      },
    ];

    const routeBar = (
      <div className="cz-mg-row-bar">
        <button
          type="button"
          className={`cz-mg-net${routeLost ? ' is-bad' : ''}`}
          aria-expanded={showMap}
          aria-controls={`cz-mg-route-${account.id}`}
          title={routeLost ? '线路异常，点开查看或修改' : '查看线路'}
          onClick={() => onMap(showMap ? null : account.id)}
        >
          <span>{routeLabel(curRoute, env.nodes)}</span>
          <Icon name="chevron-down" size={11} />
        </button>
        {hasRouteProblem && (
          <RouteMenu
            capabilities={account.capabilities}
            nodes={env.nodes}
            label="换节点"
            current={curRoute}
            nodesOnly
            onPick={(r) => onChangeRoute(account, r)}
            onAddNode={() => onAddNode(account)}
          >
            <Button size="sm">
              换节点
              <Icon name="chevron-down" size={12} />
            </Button>
          </RouteMenu>
        )}
        {reloginReason && (
          <span className="cz-mg-reason" title={reloginReason ?? undefined}>
            {reloginReason}
          </span>
        )}
      </div>
    );

    return (
      <div key={account.id} className="cz-mg-row-wrap" data-quota-tone={summaryTone}>
        <AccountRow
          model={{
            key: account.id,
            title,
            plan: meta?.plan,
            note: meta?.note ?? (!account.capabilities.supportsQuota ? '此类型不支持额度查询' : undefined),
            flag,
            active: account.isDefault,
            disabled: account.disabled,
            badges: [
              ...(probe?.enabled && probe.state === 'warn' ? [{ text: probeText(probe)?.startsWith('探测失败') ? '探测失败' : '探测告警', title: probeText(probe), tone: 'danger' as const }] : []),
              ...(account.displayGroup ? [{ text: account.displayGroup }] : []),
              ...account.delegateDefaults.map(group => ({ text: DELEGATE_UI[group]?.badge ?? '委派默认', tone: 'delegate' as const })),
            ],
            summary,
            hasQuota: showQuota,
            shown: meta?.row?.showInQuota ?? account.shown,
            onToggleQuota: shown => onShown(account, shown),
            sub: [meta?.note, row && 'api' in row && row.api?.origin, row && 'providerName' in row && row.providerName,
              !showQuota && row && (('api' in row && row.api) || ('authMode' in row && row.authMode === 'apiKey') || ('authType' in row && row.authType !== 'oauth')) && '按量计费',
              account.maxRuns != null && `并发 ${account.maxRuns}`].filter(Boolean).join(' · ') || undefined,
            tag: tag || undefined,
            editing: edit && <AccountEdit key={`${kind}:${account.id}:${edit.tag}`} initial={edit.initial} close={() => setEditing(undefined)}
              tags={edit.tag ? [...new Set(accounts.flatMap(a => {
                const source = getMeta?.(a)?.row;
                return source && 'apiTag' in source && source.apiTag ? [source.apiTag] : [];
              }))] : undefined}
              save={async value => {
                if (edit.tag) await client.runAction(kind, account.id, 'api-tag', { tag: value || null });
                else await client.setLabel(kind, account.id, value);
                reload();
              }} />,
            detail: row?.login && row.quota ? <><AccountHistory row={row} quota={showQuota} probe={probe} />{detailNode}</> : detailNode,
            route: routeBar,
            below: showMap && <AccountRoute
              account={account}
              accounts={accounts}
              env={env}
              getMeta={getMeta}
              onPick={(r) => onChangeRoute(account, r)}
              onAddNode={() => onAddNode(account)}
            />,
            menu,
            problem,
            remove: {
              confirmText: `移除「${title}」？`,
              note: row && 'codebuddy' in row && row.codebuddy
                ? '只删除主代理账号，不影响关联的 CodeBuddy 账号、设置和会话历史。'
                : '仅从账号列表移除，保留目录、凭据和历史记录。彻底清理需在「分组与清理」中单独确认。',
              onConfirm: () => {
                setRemovingId(null);
                setRemovalCheck(null);
                void onRemoveAccount(account.id);
              },
            },
          }}
          open={!closed.has(account.id)}
          onToggle={() => setClosed((prev) => {
            const next = new Set(prev);
            if (!next.delete(account.id)) next.add(account.id);
            return next;
          })}
          removing={removingId === account.id}
          removeUsage={removingId !== account.id ? null : removeReason || removalSource.current !== removalKey(account, row)
            ? { loading: false, lines: [], hasRunning: false, blocked: removeReason ?? '账号状态已变化，请取消后重新检查占用。' }
            : removalCheck}
          onCancelRemove={() => {
            ++removalSeqRef.current;
            setRemovingId(null);
            setRemovalCheck(null);
          }}
        />
      </div>
    );
  };

  function selectKind(button: HTMLButtonElement, next: AccountKind) {
    if (removingId || button.closest('.cz-am-body')?.querySelector('.cz-am-more[aria-expanded="true"]')) return;
    if (next !== kind) onMap(null);
    onKind(next);
    button.focus({ preventScroll: true });
    button.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  return (
    <div className="cz-am-body">
      <nav ref={navRef} className="cz-am-nav" role="tablist" aria-label="账号类型" aria-orientation="vertical">
        {KINDS.map((k, index) => {
          const own = accounts.filter((a) => a.kind === k.kind && !a.movedTo);
          const bad = own.filter((a) => !a.loggedIn || a.routeProblem || getMeta?.(a)?.problemText).length;
          return (
            <button
              key={k.kind}
              type="button"
              role="tab"
              className={`cz-am-nav__item${k.kind === kind ? ' is-on' : ''}`}
              aria-selected={k.kind === kind}
              aria-controls="cz-mg-accounts"
              disabled={!!removingId}
              tabIndex={k.kind === kind ? 0 : -1}
              onClick={e => selectKind(e.currentTarget, k.kind)}
              onKeyDown={e => {
                const next = nextChoiceIndex(e.key, index, KINDS.length);
                if (next === undefined) return;
                e.preventDefault();
                const button = e.currentTarget.parentElement?.querySelectorAll('button')[next];
                if (button) selectKind(button, KINDS[next]!.kind);
              }}
            >
              <BrandIcon kind={k.kind} size={14} />
              <span className="cz-am-nav__name">{k.title}</span>
              {flows.some(f => f.kind === k.kind && f.mine && isFlowActive(f.status)) && <small>登录中</small>}
              {bad > 0 && <i className="cz-am-nav__dot" title={`${bad} 个异常`} />}
              <span className="cz-am-nav__count">{own.length}</span>
            </button>
          );
        })}
      </nav>
      <section id="cz-mg-accounts" className="cz-am-main" role="tabpanel" aria-label={kindTitle(kind)}>
        <div className="cz-am-main__head">
          <h3 className="cz-am-main__title">
            <BrandIcon kind={kind} size={16} />
            {kindTitle(kind)}
          </h3>
          {usage && <UsageOverview initial={usage === 'all' ? null : usage} onClose={() => setUsage(null)} />}
          {tools && <AccountTools client={client} kind={kind} family={familyOfKind(kind)} account={tools === 'groups' ? undefined : tools}
            reload={reload} close={() => setTools(null)} />}
          <div className="cz-am-head-acts">
            <Button size="sm" onClick={() => setUsage('all')}>总用量</Button>
            <Button size="sm" onClick={() => setTools('groups')}>分组与清理</Button>
            <RouteMenu
              capabilities={kindCap}
              nodes={env.nodes}
              label="新增账号"
              onPick={(r) => onStartAdd(kind, r)}
              onAddNode={() => onAddNode()}
            >
              <Button size="sm">
                <Icon name="plus" size={13} />
                新增账号
              </Button>
            </RouteMenu>
          </div>
        </div>
        {statusNotice && (
          <div
            className={`cz-mg-notice${statusNotice.tone === 'danger' ? ' is-bad' : ''}`}
            role={statusNotice.tone === 'danger' ? 'alert' : 'status'}
          >
            {statusNotice.text}
          </div>
        )}
        {flowListError && (
          <div className="cz-mg-notice is-bad cz-mg-notice--row" role="alert">
            <span>读取进行中的登录失败：{flowListError}</span>
            {onRetryFlowList && (
              <Button size="sm" onClick={onRetryFlowList}>重试</Button>
            )}
          </div>
        )}
        {ui.install === 'enginePanel' ? <KiroEngines inspectNow={install} /> : install && <CliInstall key={kind} {...ui.install} />}
        {kindCap && !kindCap.places.includes('vm') && kindCap.vmUnavailableReason && (
          <p className="cz-mg-note">{kindCap.vmUnavailableReason}</p>
        )}
        {pendingFlows.map((f) => {
          const target = accounts.find((a) => a.id === f.targetAccountId);
          const who = target ? accountTitle(target, getMeta?.(target)) : null;
          const isCancelling = Boolean(cancellingFlowIds?.has(f.flowId));
          return (
            <div key={f.flowId} className="cz-mg-pending" role="status">
              <span className="cz-mg-pending__text">
                <b>
                  {who
                    ? `${who} ${f.mode === 'relocate' ? '换位置' : '重新登录'}`
                    : '未完成的登录'}
                </b>
                <span>
                  {routeLabel(f.route, env.nodes)} · {f.stopping ? '正在停止登录' : isCancelling ? '正在取消…' : FLOW_STATUS_TEXT[f.status]}
                </span>
              </span>
              {!f.stopping && <Button
                size="sm"
                variant="ghost"
                disabled={isCancelling}
                loading={isCancelling}
                onClick={() => onCancelFlow(f.flowId)}
              >
                放弃
              </Button>}
              {f.stopping ? null : f.mine === false ? <span>在其他界面登录</span> : <Button
                size="sm"
                disabled={isCancelling}
                onClick={() => onResumeFlow(f.flowId)}
              >
                {f.status === 'installing' ? '查看进度' : '继续登录'}
              </Button>}
            </div>
          );
        })}
        {snapshotState === 'loading' ? (
          <div className="cz-mg-state" role="status">正在读取账号列表…</div>
        ) : snapshotState === 'error' ? (
          <div className="cz-mg-state is-bad" role="alert">
            <span>{snapshotError ?? '读取账号列表失败'}</span>
            {onRetrySnapshot && (
              <Button size="sm" variant="primary" onClick={onRetrySnapshot}>
                重试
              </Button>
            )}
          </div>
        ) : list.length === 0 ? (
          <div className="cz-am-empty">还没有 {kindTitle(kind)} 账号</div>
        ) : (
          <div className="cz-am-list" role="list">{list.map(renderRow)}</div>
        )}
      </section>
    </div>
  );
}
