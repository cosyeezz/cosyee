import { useEffect, useRef, useState } from 'react';
import {
  DEFAULT_DELEGATE_MAX_RUNS,
  familyOfKind,
  quotaSeverity,
  type AccountActionName,
  type AccountCapabilities,
  type AccountKind,
  type AccountRemovalCheck,
  type LoginFlowSummary,
  type ManagedAccountView,
} from '@cosyee/shared';
import { BrandIcon } from '../icons/BrandIcon';
import { Icon } from '../icons/Icon';
import { Button, Dialog, IconButton, DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from '../kit';
import { ListDetail, ListItem, PageHead } from './shell';
import './accounts.css';
import { CliInstall } from './CliInstall';
import { DELEGATE_UI, KIND_UI } from './kindUi';
import { KiroEngines } from './KiroEngines';
import { AccountRow, type RemovalCheck, type RowMenuItem, type RowSummary } from '../sidebar/AccountManagerRow';
import { type UsageOverviewTarget } from '../ledger/UsageOverview';
import { AccountTools } from './AccountTools';
import { AccountEdit } from './AccountEdit';
import { accountFacts, probeText } from './accountFacts';
import { quotaIssue } from '../sidebar/quotaBoardData';
import { loginExpiry, subscriptionEstimate } from '../usage/format';
import { QuotaLines, tightestWindow, knownWindow, windowTone, remainingOf, type QuotaWindow } from '../sidebar/AccountQuota';
import {
  effectiveRoute,
  FLOW_STATUS_TEXT,
  isFlowActive,
  KINDS,
  kindTitle,
} from './logic';
import { useRoutes } from './RouteMenu';
import type { AccountDisplayMeta, PageNotice, SnapshotState } from './types';

/** 本段无需参数界面即可直接执行的无参动作（按 AccountActionPayloadMap 契约判断，不按账号类型判断） */
export type VoidAccountActionName = 'reset-probe' | 'service-status' | 'service-start' | 'service-stop';

export function isVoidAccountAction(name: AccountActionName): name is VoidAccountActionName {
  return name === 'reset-probe'
    || name === 'service-status'
    || name === 'service-start'
    || name === 'service-stop';
}

function toRemovalCheck(check: AccountRemovalCheck | null): RemovalCheck | null {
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
  if (usage.isDefault) lines.push('该账号仍被选用，移除后需要重新选择账号。');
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

export interface AccountsPageProps {
  install?: boolean;
  accounts: readonly ManagedAccountView[];
  capabilitiesMap: Readonly<Partial<Record<AccountKind, AccountCapabilities>>>;
  flows: readonly LoginFlowSummary[];
  openFlowId: string | null;
  kind: AccountKind;
  onKind: (kind: AccountKind) => void;
  locateId?: string;
  onLocated?: () => void;
  onUsage(target: UsageOverviewTarget): void;
  onTopology(vmId: string, account: ManagedAccountView): void;
  runTask: import('./types').RunManageTask;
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
  onStartAdd(kind: AccountKind): void;
  onRelogin: (account: ManagedAccountView) => void;
  onRetryRoute: (account: ManagedAccountView) => void;
  onResumeFlow: (flowId: string) => void;
  onCancelFlow: (flowId: string) => void;
  onPreviewRemove: (accountId: string) => Promise<AccountRemovalCheck>;
  onRemoveAccount: (accountId: string, force?: boolean) => Promise<void>;
  onShown: (account: ManagedAccountView, shown: boolean) => void;
  onToggleDisabled: (account: ManagedAccountView) => void;
  onTestAccount: (account: ManagedAccountView) => void;
  onRunAction: (account: ManagedAccountView, actionName: VoidAccountActionName) => void;
}

export function AccountsPage({
  client, reload, accounts, install,
  capabilitiesMap,
  flows,
  openFlowId,
  kind,
  onKind,
  locateId,
  onLocated,
  onUsage, onTopology, runTask,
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
  onPreviewRemove,
  onRemoveAccount,
  onShown, onToggleDisabled,
  onTestAccount,
  onRunAction,
}: AccountsPageProps) {
  const [editing, setEditing] = useState<string>();
  const [detail, setDetail] = useState(true);
  const [tools, setTools] = useState<ManagedAccountView | 'cleanup' | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function refreshAll() {
    if (refreshing) return;
    setRefreshing(true);
    const queue = accounts.filter(a => !a.movedTo).values();
    try {
      await runTask('refresh-all', async () => {
        let failed = 0;
        await Promise.all(Array.from({ length: 3 }, async () => {
          for (const a of queue) {
            if (!mounted.current) return;
            try { await client.refresh(a.kind, a.id); } catch { failed++; }
          }
        }));
        reload();
        if (failed) throw new Error(`${failed} 个账号刷新失败`);
      }, { refresh: false, success: '账号已刷新' });
    } finally { setRefreshing(false); }
  }
  const back = () => {
    const id = tools && tools !== 'cleanup' ? tools.id : null;
    setTools(null);
    requestAnimationFrame(() => Array.from(listRef.current?.querySelectorAll<HTMLElement>('[data-row]') ?? [])
      .find(el => el.dataset.row === id)?.querySelector<HTMLElement>('.cz-am-more')?.focus());
  };
  const models = tools && tools !== 'cleanup' ? tools : null;
  const routes = useRoutes();
  const [force, setForce] = useState(false);
  const [creatingMain, setCreatingMain] = useState<string>();
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [removalCheck, setRemovalCheck] = useState<RemovalCheck | null>(null);
  const removalSeqRef = useRef(0);
  // 全量重拉会替换所有行，额度采样也会产生新对象。只比较决定移除资格和回落提示的状态。
  const removalSource = useRef('');
  const removalKey = (account: ManagedAccountView, row: AccountDisplayMeta['row']) => JSON.stringify([
    account.kind, account.id, account.isDefault, account.delegateDefaults, account.place, account.route,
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
  const metadata = new Map(list.map(a => [a, getMeta?.(a)]));
  const now = Date.now();
  function accountWarning(a: ManagedAccountView): AccountDisplayMeta['flag'] {
    const meta = metadata.get(a);
    const row = meta?.row;
    if (meta?.flag) return meta.flag;
    const credential = KIND_UI[a.kind].showHostCredential && a.place !== 'vm' && row && 'kiro' in row ? row.kiro?.credential : undefined;
    const issue = credential === 'quota' ? '额度用完' : credential === 'disabled' ? '凭据已停用' : credential === 'missing' ? '凭据缺失' : null;
    if (issue) return { text: issue, tone: 'danger' };
    const expiry = loginExpiry(row?.login?.expiresAt, now);
    if (expiry && expiry.tone !== 'normal') return { text: expiry.text, tone: expiry.tone };
    if (meta?.summary?.kind === 'fail') return { text: '额度读取失败', tone: 'danger' };
    if (row?.quota && ['failed', 'expired', 'resetPending'].includes(row.quota.status) && accountFacts(a, row).quota) {
      return { text: quotaIssue(row.quota)!, tone: 'danger' };
    }
  }
  const kindCap = capabilitiesMap[kind];
  const ui = KIND_UI[kind];
  useEffect(() => {
    const nav = listRef.current?.closest('.cz-mc-split')?.querySelector<HTMLElement>('nav[aria-label="账号类型"]');
    if (!nav) return;
    const buttons = Array.from(nav.querySelectorAll('button'));
    const current = buttons.findIndex(b => b.getAttribute('aria-current') === 'true');
    buttons.forEach((b, i) => { b.tabIndex = i === current ? 0 : -1; });
    const move = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey || document.querySelector('.cz-am-menu[data-state="open"]')) return;
      const n = buttons.length;
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? n - 1
        : ['ArrowLeft', 'ArrowUp'].includes(e.key) ? (current + n - 1) % n
        : ['ArrowRight', 'ArrowDown'].includes(e.key) ? (current + 1) % n : -1;
      if (next < 0 || buttons[next]?.disabled) return;
      e.preventDefault();
      buttons[next]?.focus();
      buttons[next]?.click();
    };
    nav.addEventListener('keydown', move);
    return () => nav.removeEventListener('keydown', move);
  }, [kind]);
  useEffect(() => {
    if (editing && (!list.some(a => a.id === editing))) setEditing(undefined);
    if (removingId && !list.some(a => a.id === removingId)) {
      ++removalSeqRef.current;
      setRemovingId(null);
      setRemovalCheck(null);
    }
  }, [accounts, kind, editing, removingId]);
  useEffect(() => {
    if (!locateId || snapshotState !== 'ready') return;
    if (!detail) { setDetail(true); return; }
    const row = Array.from(listRef.current?.querySelectorAll<HTMLElement>('[data-row]') ?? [])
      .find(el => el.dataset.row === locateId);
    if (row) {
      row.querySelector<HTMLElement>('.cz-am-row__head')?.focus({ preventScroll: true });
      row.scrollIntoView?.({ block: 'center' });
    }
    onLocated?.();
  }, [locateId, kind, snapshotState, detail, onLocated]);
  const pendingFlows = flows.filter((f) => f.kind === kind && f.flowId !== openFlowId && isFlowActive(f.status));

  const openRemove = (account: ManagedAccountView, source: AccountDisplayMeta['row'], forced = false) => {
    setForce(forced);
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
      (check) => show(toRemovalCheck(check)),
      (err: unknown) => show({
        loading: false,
        lines: [],
        hasRunning: false,
        blocked: err instanceof Error ? err.message : '无法检查账号占用情况',
      }),
    );
  };

  const renderRow = (account: ManagedAccountView) => {
    const meta = metadata.get(account);
    const rowKey = `${kind}:${account.id}`;
    const title = accountTitle(account, meta);
    const curRoute = effectiveRoute(account);
    const missingLocation = curRoute.place === 'vm' && !curRoute.vmId;
    const routeLost = routes.info(curRoute).error;
    const deleted = curRoute.place === 'vm' && !!curRoute.vmId && /线路已(?:删除|过期)/.test(account.routeProblem ?? '');
    const stopping = flows.some(f => f.stopping && f.family === account.family
      && (f.targetAccountId === account.id || f.accountId === account.id));
    const reloginReason = stopping ? '正在停止登录' : deleted ? undefined : routeLost || account.routeProblem || account.reloginProblem;

    const hasRouteProblem = Boolean(missingLocation || account.routeProblem || routeLost);
    const hasLoginProblem = !account.loggedIn;

    const problem = hasRouteProblem
      ? {
        text: account.routeProblem || routeLost || '运行位置不可用',
        action: deleted ? { label: '重新登录', onClick: () => onRelogin(account) } : account.capabilities.supportsTest && !routeLost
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
    const locked = flows.some(f => f.family === account.family && isFlowActive(f.status)
      && (!(f.targetAccountId || f.accountId)?.trim() || f.targetAccountId === account.id || f.accountId === account.id));
    const removeReason = !row || !account.id.trim() || row.family !== account.family || row.id !== account.id || typeof row.isDefault !== 'boolean' || !['loggedIn', 'loggedOut', 'invalid'].includes(row.login?.status)
        || (row.running !== undefined && (!Number.isSafeInteger(row.running) || row.running < 0)) ? '无法确认账号状态'
      : locked ? '正在登录' : flowListError || !flowListReady ? '无法确认登录状态' : undefined;
    const quotaWindows: QuotaWindow[] = showQuota
      ? (meta?.quotaWindows ?? []).map((w) => ({
        key: w.key,
        label: w.label,
        percent: w.usedPercent,
        severity: quotaSeverity(w.usedPercent, w.reported), rejected: w.rejected,
        resetsAt: w.resetsAt ?? null,
      }))
      : [];
    const tight = tightestWindow(quotaWindows, now);
    const summary: RowSummary = !showQuota
      ? { kind: 'none' }
      : tight && knownWindow(tight)
        ? { kind: 'pct', left: remainingOf(tight), tone: windowTone(tight), reset: meta?.summary?.kind === 'pct' ? meta.summary.reset : undefined }
        : quotaWindows.length && meta?.summary?.kind === 'pct' ? { kind: 'none' } : meta?.summary ?? { kind: 'none' };
    const summaryTone = summary.kind === 'pct' ? summary.tone : 'ok';
    const flag = tight?.rejected
      ? { text: '上游已拒绝请求', tone: 'danger' as const }
      : accountWarning(account);
    const currentWindows = quotaWindows.filter(w => w.resetsAt == null || w.resetsAt > now);
    const detailNode = showQuota
      ? (meta?.detail ?? (currentWindows.length > 0 ? <QuotaLines windows={currentWindows} /> : null))
      : null;

    // 动作按声明的位置过滤；需要参数且本段没有参数界面的动作不显示，不再传 undefined as never
    const visibleActions = actions.filter(act => isVoidAccountAction(act.name)
      && !(act.name === 'reset-probe' && account.capabilities.supportsTest));

    const editor = (field: '备注' | '并发上限', initial: string): RowMenuItem => ({
      key: field, label: field, icon: field === '并发上限' ? 'settings' : 'note',
      editor: close => <AccountEdit field={field} initial={initial} close={close} save={async value => {
        if (field === '并发上限') await client.setMaxRuns(kind, account.id, value ? +value : null);
        else await client.setLabel(kind, account.id, value);
        reload();
      }} />,
    });
    const label = row?.label ?? account.label ?? '';
    const estimate = kind === 'claude' && row && 'subscribedAt' in row && row.plan && row.login?.status === 'loggedIn'
      ? subscriptionEstimate(row.subscribedAt) : undefined;
    const menu: RowMenuItem[] = [
      {
        key: 'relogin',
        label: '重新登录',
        icon: 'login',
        disabled: !!reloginReason,
        hint: reloginReason ?? undefined,
        title: reloginReason ?? undefined,
        onSelect: () => onRelogin(account),
      },
      ...(account.capabilities.supportsTest && canTest
        ? [{
          key: 'test',
          label: probe?.state === 'sending' || probe?.state === 'checking' ? '测试中…' : '测试连接',
          disabled: probe?.state === 'sending' || probe?.state === 'checking',
          icon: 'activity-list' as const,
          onSelect: () => hasProbe ? onRunAction(account, 'reset-probe') : onTestAccount(account),
        }]
        : []),
      {
        key: 'usage', icon: 'chart', label: '查看用量', title: `查看「${title}」用量`,
        onSelect: () => onUsage({ backend: account.family, account: account.id, accountName: title, plan: meta?.plan }),
      },
      ...(curRoute.place === 'vm' && curRoute.vmId ? [{ key: 'route', label: '查看线路', icon: 'branch' as const,
        onSelect: () => onTopology(curRoute.vmId!, account) }] : []),
      ...(canRename ? [editor('备注', label)] : []),
      editor('并发上限', String(account.maxRuns ?? '')),
      { key: 'models', label: '模型与别名', icon: 'puzzle', onSelect: () => setTools(account) },
      {
        key: 'disabled', icon: account.disabled ? 'check' : 'stop',
        label: account.disabled ? '启用账号' : '停用账号',
        onSelect: () => onToggleDisabled(account),
      },
      ...(actions.some(a => a.name === 'reset-probe-enabled') ? [{ key: 'auto', icon: 'refresh' as const,
        label: probe?.enabled ? '关闭自动重置探测' : '开启自动重置探测',
        onSelect: () => void runTask('probe', () => client.runAction(kind, account.id, 'reset-probe-enabled', { enabled: !probe?.enabled })) }] : []),
      ...(actions.some(a => a.name === 'create-main') ? [{ key: 'main', label: '创建主账号', icon: 'person' as const,
        onSelect: () => setCreatingMain(rowKey) }] : []),
      ...visibleActions.map((act) => ({
        key: `act-${act.name}`,
        label: act.label, icon: 'terminal' as const,
        onSelect: () => {
          if (isVoidAccountAction(act.name)) onRunAction(account, act.name);
        },
      })),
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
      {
        key: 'force-remove', label: '强制删除', icon: 'trash', danger: true,
        onSelect: () => openRemove(account, row, true),
      },
    ];

    return (
      <div key={rowKey} className="cz-mg-row-wrap" data-quota-tone={summaryTone}>
        <AccountRow
          model={{
            key: account.id,
            title,
            plan: meta?.plan,
            flag,
            active: false,
            disabled: account.disabled,
            badges: [
              ...(probe?.enabled && probe.state === 'warn' ? [{ text: probeText(probe)?.startsWith('探测失败') ? '探测失败' : '探测告警', title: probeText(probe), tone: 'danger' as const }] : []),
            ],
            summary,
            hasQuota: showQuota,
            shown: meta?.row?.showInQuota ?? account.shown,
            onToggleQuota: shown => onShown(account, shown),
            sub: [meta?.note, estimate?.text, probe?.enabled && probe.state === 'checking' && probeText(probe), row && 'api' in row && row.api?.origin, row && 'providerName' in row && row.providerName,
              !showQuota && row && (('api' in row && row.api) || ('authMode' in row && row.authMode === 'apiKey') || ('authType' in row && row.authType !== 'oauth')) && '按量计费',
              account.maxRuns != null && account.maxRuns !== DEFAULT_DELEGATE_MAX_RUNS && `并发 ${account.maxRuns}`].filter(Boolean).join(' · ') || undefined,
            onRefresh: async () => { await runTask(`refresh-${kind}-${account.id}`, () => client.refresh(kind, account.id), { success: '账号已刷新' }); },
            onRename: canRename ? () => setEditing(account.id) : undefined,
            editing: editing !== account.id ? undefined : <AccountEdit initial={label || title} close={() => setEditing(undefined)}
              save={async value => { await client.setLabel(kind, account.id, value); reload(); }} />,
            detail: detailNode,
            menu,
            problem,
            remove: {
              confirmText: `移除「${title}」？`,
              note: row && 'codebuddy' in row && row.codebuddy
                ? '只删除主代理账号，不影响关联的 CodeBuddy 账号、设置和会话历史。'
                : '仅从账号列表移除，保留目录、凭据和历史记录。彻底清理需在页头菜单中单独确认。',
              onConfirm: () => {
                setRemovingId(null);
                setRemovalCheck(null);
                void onRemoveAccount(account.id);
              },
            },
          }}
          removing={!force && removingId === account.id}
          removeUsage={removingId !== account.id ? null : removeReason || removalSource.current !== removalKey(account, row)
            ? { loading: false, lines: [], hasRunning: false, blocked: removeReason ?? '账号状态已变化，请取消后重新检查占用。' }
            : removalCheck}
          onCancelRemove={() => {
            ++removalSeqRef.current;
            setRemovingId(null);
            setRemovalCheck(null);
          }}
        />
        {creatingMain === rowKey && <Dialog title={`为「${title}」创建主账号？`} alert dismiss="outside" onClose={() => setCreatingMain(undefined)}
          footer={({ close }) => <>
            <Button data-autofocus onClick={close}>取消</Button>
            <Button variant="primary" onClick={() => {
              setCreatingMain(undefined);
              void runTask('main', () => client.runAction(kind, account.id, 'create-main', label ? { label } : {}), { success: '已创建主账号' });
            }}>确认</Button>
          </>}>
          {label ? `将使用备注「${label}」。` : '将使用当前 CodeBuddy 账号。'}
        </Dialog>}
        {force && removingId === account.id && <Dialog title={`强制删除「${title}」？`} alert dismiss="outside"
          onClose={() => { ++removalSeqRef.current; setRemovingId(null); }}
          footer={({ close }) => <>
            <Button data-autofocus onClick={close}>取消</Button>
            <Button variant="danger" disabled={!removalCheck || removalCheck.loading || removalSource.current !== removalKey(account, row)}
              onClick={() => { close(); void onRemoveAccount(account.id, true); }}>确认强制删除</Button>
          </>}>
          {removalCheck?.loading && <p role="status">正在检查占用…</p>}
          {removalCheck?.lines.map(line => <p key={line}>{line}</p>)}
          {!removalCheck && <p role="alert">无法确认账号占用，请取消后重试。</p>}
          {removalCheck?.blocked && !removalCheck.lines.includes(removalCheck.blocked) && <p role="alert">{removalCheck.blocked}</p>}
          {removalSource.current !== removalKey(account, row) && <p role="alert">账号状态已变化，请取消后重新检查。</p>}
          <p className="ui-dialog__text">将中断该账号的任务并清除相关引用。删除后不会自动补建账号，请另行添加或选择账号。</p>
        </Dialog>}
      </div>
    );
  };

  const groups = new Map<string, ManagedAccountView[]>([['', []]]);
  for (const a of list) {
    const route = effectiveRoute(a);
    const id = route.place === 'host' ? '' : route.vmId || 'unknown';
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(a);
  }
  if (models) return <AccountTools account={models} client={client} family={models.family} kind={models.kind} close={back} reload={reload} />;
  return <>
    <PageHead title="账号">
      <IconButton aria-label="刷新全部" title="刷新全部" disabled={refreshing} onClick={refreshAll}><Icon name="refresh" size={15} /></IconButton>
      <Button size="sm" onClick={() => onStartAdd(kind)}><Icon name="plus" size={13} />新增账号</Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild><IconButton aria-label="账号维护"><Icon name="more" size={15} /></IconButton></DropdownMenuTrigger>
        <DropdownMenuContent align="end"><DropdownMenuItem onSelect={() => setTools('cleanup')}><Icon name="trash" size={14} />清理账号</DropdownMenuItem></DropdownMenuContent>
      </DropdownMenu>
    </PageHead>
    {tools === 'cleanup' && <AccountTools client={client} kind={kind} family={familyOfKind(kind)} close={() => setTools(null)} reload={reload} />}
    <ListDetail label="账号类型" showDetail={detail} list={KINDS.map(k =>
      <ListItem key={k.kind} selected={k.kind === kind} disabled={!!removingId} label={k.title} icon={<BrandIcon kind={k.kind} size={16} />}
        meta={accounts.filter(a => a.kind === k.kind && !a.movedTo).length}
        onClick={() => {
          if (document.querySelector('.cz-am-menu[data-state="open"]')) return;
          onKind(k.kind); setDetail(true); setEditing(undefined);
        }} />)} detail={
      <section className="cz-mc-body mc-accounts" id="cz-mg-accounts" aria-label={kindTitle(kind)} ref={listRef}>
        <Button size="sm" variant="ghost" data-manage-back className="mc-engines" onClick={() => setDetail(false)}><Icon name="chevron-left" size={14} />{kindTitle(kind)}</Button>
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
                    ? `${who} 重新登录`
                    : '未完成的登录'}
                </b>
                <span>
                  {routes.info(f.route).label} · {f.stopping ? '正在停止登录' : isCancelling ? '正在取消…' : FLOW_STATUS_TEXT[f.status]}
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
          <div role="alert">{snapshotError ?? '读取账号列表失败'} <Button size="sm" onClick={onRetrySnapshot}>重试</Button></div>
        ) : !list.length ? (
          <div className="cz-mg-state" role="status">还没有账号</div>
        ) : Array.from(groups, ([id, rows]) => rows.length ? <section key={id} className="mc-location">
          <h4>{id ? routes.machines?.find(m => m.id === id)?.name || (id === 'unknown' ? '未知虚拟机' : id) : '本机'} <small>{rows.length}</small></h4>
          <div role="list">{rows.map(renderRow)}</div>
        </section> : null)}
      </section>
    } />
  </>;
}
