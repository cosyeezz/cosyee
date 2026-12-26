// 管理账号：居中对话框，左侧服务商导航（Claude 订阅 / API / Antigravity / Codex / CodeBuddy / Kiro …）+ 右侧当前服务商的账号列表，每个账号两行。
// 行尾「眼睛」= 是否在额度面板显示，「⋯」菜单收纳该账号的全部操作；异常（没登录 / 登录失效）时行内只留一个主按钮；行默认展开详情，点行收起。
// 组标题上有「N 个 · M 个在额度面板」、说明（ⓘ）和添加按钮；Kiro 组标题下是 kiro.rs / Kiro CLI 引擎状态。窄于 720px 时左导航变成顶部横向标签。
// 状态和接口调用都在 AccountMenu 里，这里只负责展示和回调；kiro.rs 引擎状态自己读。
import './AccountManager.css';
import { useEffect, useLayoutEffect, useRef, useState, useTransition, type ReactNode, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import { DELEGATE_LABELS, DEFAULT_DELEGATE_MAX_RUNS, KIROCLI_NOT_INSTALLED } from '@cosyee/shared';
import type { AccountDedupeResult, AccountEntry, AccountLastTest, AccountTestResult, AccountUsage, ApiModelMap, AccountFamily, AccountList, AgyAccountEntry, AgyAccountList, AgyTestResult, CodeBuddyAccountEntry, CodeBuddyAccountList, CodexAccountEntry, CodexAccountList, ComponentId, ComponentStatus, DelegateAccountGroup, DshAccountEntry, DshAccountList, PiAccountEntry, PiAccountList, ResetProbeStatus } from '@cosyee/shared';
import { api, ApiError } from '../../core/api';
import { BrandIcon } from '../icons/BrandIcon';
import { Icon } from '../icons/Icon';
import { Badge } from '../kit/Badge';
import { Button } from '../kit/Button';
import type { LedgerTarget } from '../ledger/LedgerPanel';
import { UsageOverview } from '../ledger/UsageOverview';
import { useMorph } from '../motion/morph';
import type { AccountsFocus } from '../setup/open';
import { loginExpiry, subscriptionEstimate } from '../usage/format';
import {
  AccountQuota, agyWindows, AgyQuotaView, claudeWindows, codebuddyWindows, CodeBuddyQuotaView, CodexQuotaView, codexWindows, creditBriefWindow, dshBalanceLow, DshQuotaView,
  formatMoney, kiroWindows, KiroQuotaView, remainingOf, tightestWindow, windowTone, type KiroBalanceState, type QuotaState, type QuotaWindow,
} from './AccountQuota';
import { AccountRow, type RemoveUsageState, type RowAct, type RowBadge, type RowMenuItem, type RowModel, type RowSummary } from './AccountManagerRow';
import { hasQuotaData } from './quotaBoardData';
import {
  agyTitle, apiHost, apiMapNote, claudeKind, claudeUsable,
  codebuddyTitle, codexPlan, codexTitle, dshTitle, DuplicateNote, entryTitle, piPlan, piTitle, kiroIssue, planChip, type ClaudeKind,
} from './accountParts';
import { useDismiss } from './useDismiss';
import { useFocusTrap } from './useFocusTrap';

/** 某一类账号的重复条目数；旧服务端没有分类时全部算在订阅账号上 */
function dupCount(data: AccountList, kind: ClaudeKind): number {
  if (data.duplicateKinds) return data.duplicateKinds[kind] ?? 0;
  return kind === 'claude' ? data.duplicates ?? 0 : 0;
}

/** API / Kiro 分区按类型标签分组：有标签的按首次出现的顺序，无标签的放最后 */
function apiTagGroups<T extends { tag?: string | null }>(rows: T[]): { tag: string | null; items: T[] }[] {
  const map = new Map<string | null, T[]>();
  for (const a of rows) {
    const k = a.tag ?? null;
    const arr = map.get(k);
    if (arr) arr.push(a);
    else map.set(k, [a]);
  }
  const out = [...map].map(([tag, items]) => ({ tag, items }));
  return [...out.filter((g) => g.tag), ...out.filter((g) => !g.tag)];
}

export type AddDialogKind = 'login' | 'api' | 'kiro' | 'agy' | 'codex' | 'codebuddy' | 'dsh' | 'pi';

import { memo, useMemo } from 'react';
import type { AccountDisplayGroup, AccountDisplayGroupRequest, AccountKey, AccountRow as SourceRow, AccountSnapshot, RemovedAccount } from '@cosyee/shared';
import { changeDisplayGroup, purgeAccount } from '../../core/accounts';
import { Dialog } from '../kit/Dialog';
import { TextField } from '../kit/TextField';
import { QuotaLines } from './AccountQuota';
import { formatAbsoluteTime } from './formatTime';
import { loginIssue, quotaIssue, windowReset } from './quotaBoardData';
import type { RemovalCheck } from './AccountManagerRow';

export interface AccountManagerProps extends Omit<ManagerActions, 'version'> {
  /** 账本的独立嵌入只传展示列表；不从版本号读数据，也不开放无快照的管理操作。 */
  version?: number;
  snapshot?: AccountSnapshot | null;
  sources?: ReadonlyMap<string, SourceRow>;
  pending?: ReadonlySet<string>;
  refreshFailures?: ReadonlySet<string>;
  onRefresh?: (key: AccountKey) => Promise<void>;
  onLeaveSection?: () => void;
  /** 打开后定位到哪个分组、哪一行 */
  focus?: AccountsFocus;
}

interface ManagerActions {
  data: AccountList | null;
  agyData: AgyAccountList | null;
  codexData?: CodexAccountList | null;
  codebuddyData?: CodeBuddyAccountList | null;
  dshData?: DshAccountList | null;
  piData?: PiAccountList | null;
  error: string | null;
  quotas: Record<string, QuotaState>;
  kiroBalances: Record<string, KiroBalanceState>;
  now: number;
  /** 账号信息有变化时递增：重读 kiro.rs 引擎状态 */
  version: number;
  agySwitching: string | null;
  codexSwitching?: string | null;
  codebuddySwitching?: string | null;
  dshSwitching?: string | null;
  piSwitching?: string | null;
  /** 上面叠着添加 / 重新登录对话框：Esc、点外面、Tab 循环都让给它 */
  covered: boolean;
  /** 切换确认、错误提示等（放在标题下面） */
  notice?: ReactNode;
  onClose: () => void;
  onAdd: (kind: AddDialogKind, place?: 'host' | 'vm') => void;
  onRelogin: (a: AccountEntry) => void;
  onEditApi: (a: AccountEntry) => void;
  /** 编辑账号的模型映射（账号带 modelMap 才显示按钮） */
  onEditModelMap?: (a: AccountEntry) => void;
  /** 编辑某个类型分组的共享模型映射 */
  onEditGroupModelMap?: (tag: string, models: ApiModelMap | undefined) => void;
  /** 保存备注名，成功返回 true */
  onRename: (a: AccountEntry, label: string) => Promise<boolean>;
  /** 只改 API 接入账号的类型标签（Kiro / CodeBuddy 主账号的入口） */
  onSetApiTag?: (a: AccountEntry, tag: string) => Promise<boolean>;
  onRemove: (a: AccountEntry, force?: boolean) => void;
  onDedupe: () => Promise<AccountDedupeResult>;
  onSwitchAgy: (a: AgyAccountEntry) => void;
  onReloginAgy: (a: AgyAccountEntry) => void;
  onRenameAgy: (a: AgyAccountEntry, label: string) => Promise<boolean>;
  onRemoveAgy: (a: AgyAccountEntry, force?: boolean) => void;
  onDedupeAgy: () => Promise<AccountDedupeResult>;
  agyTesting?: Record<string, boolean>;
  agyTestResults?: Record<string, AgyTestResult>;
  onTestAgy?: (a: AgyAccountEntry) => void;
  onToggleAgyResetProbe?: (a: AgyAccountEntry, enabled: boolean) => void;
  onRunAgyResetProbe?: (a: AgyAccountEntry) => void;
  /** 通用连通性测试进行中标记（key 为 `${family}:${id}`） */
  accountTesting?: Record<string, boolean>;
  /** 通用连通性测试本地结果缓存（key 为 `${family}:${id}`） */
  accountTestResults?: Record<string, AccountTestResult>;
  /** 通用连通性测试回调 */
  onTestAccount?: (family: AccountFamily, id: string) => void;
  /** 通用自动探测开关回调（Claude 订阅 / Antigravity / Codex 订阅） */
  onToggleResetProbe?: (family: 'claude' | 'agy' | 'codex', id: string, enabled: boolean) => void;
  /** 通用手动探测回调（Claude 订阅 / Antigravity / Codex 订阅） */
  onRunResetProbe?: (family: 'claude' | 'agy' | 'codex', id: string) => void;
  onSwitchCodex?: (a: CodexAccountEntry) => void;
  onReloginCodex?: (a: CodexAccountEntry) => void;
  onRenameCodex?: (a: CodexAccountEntry, label: string) => Promise<boolean>;
  onRemoveCodex?: (a: CodexAccountEntry, force?: boolean) => void;
  onDedupeCodex?: () => Promise<AccountDedupeResult>;
  onSwitchCodeBuddy?: (a: CodeBuddyAccountEntry) => void;
  onReloginCodeBuddy?: (a: CodeBuddyAccountEntry) => void;
  onRenameCodeBuddy?: (a: CodeBuddyAccountEntry, label: string) => Promise<boolean>;
  /** 用这个 CodeBuddy 账号生成主代理账号 */
  onUseCodeBuddyMain?: (a: CodeBuddyAccountEntry) => Promise<void>;
  onRemoveCodeBuddy?: (a: CodeBuddyAccountEntry, force?: boolean) => void;
  onDedupeCodeBuddy?: () => Promise<AccountDedupeResult>;
  onSwitchDsh?: (a: DshAccountEntry) => void;
  onReloginDsh?: (a: DshAccountEntry) => void;
  onRenameDsh?: (a: DshAccountEntry, label: string) => Promise<boolean>;
  onRemoveDsh?: (a: DshAccountEntry, force?: boolean) => void;
  onDedupeDsh?: () => Promise<AccountDedupeResult>;
  onSwitchPi?: (a: PiAccountEntry) => void;
  onReloginPi?: (a: PiAccountEntry) => void;
  onManagePiModels?: (a: PiAccountEntry) => void;
  onRenamePi?: (a: PiAccountEntry, label: string) => Promise<boolean>;
  onRemovePi?: (a: PiAccountEntry, force?: boolean) => void;
  onDedupePi?: () => Promise<AccountDedupeResult>;
  /** 查询账号占用（默认走 api.accountUsage，测试可覆盖） */
  loadAccountUsage?: (family: AccountFamily, id: string) => Promise<AccountUsage>;
  /** 正在设置默认委派账号的 key（`${group}:${accountId}`） */
  delegateDefaultBusy?: string | null;
  /** 眼睛按钮：是否在额度面板显示（family：Claude / API / Kiro 账号都是 'claude'） */
  onToggleQuota?: (family: AccountFamily, id: string, shown: boolean) => void;
  /** 停用 / 启用账号 */
  onSetDisabled?: (family: AccountFamily, id: string, disabled: boolean) => void;
  /** 正在停用 / 启用的账号 key（`${family}:${id}`） */
  disabledBusy?: string | null;
  /** 设置账号的委派同时运行上限（null 或默认 12 = 恢复默认） */
  onSetMaxRuns?: (family: AccountFamily, id: string, maxRuns: number | null) => void;
  /** 正在设置并发上限的账号 key（`${family}:${id}`） */
  maxRunsBusy?: string | null;
  onSetDelegateDefault?: (group: DelegateAccountGroup, accountId: string | null) => void;
}

const SECTIONS: { kind: ClaudeKind | 'agy' | 'codex' | 'codebuddy' | 'dsh' | 'pi'; title: string; tip: string; add: string; dialog: AddDialogKind; supportsVm?: boolean; empty: string }[] = [
  { kind: 'claude', title: 'Claude 订阅', tip: 'claude.ai 订阅账号', add: '用 claude.ai 登录', dialog: 'login', empty: '还没有 Claude 订阅账号' },
  { kind: 'api', title: 'API', tip: 'API 接入账号：API Key、CodeBuddy 主账号；类型标签用于账号分组和共享模型映射', add: '添加 API 账号', dialog: 'api', empty: '还没有 API 账号' },
  { kind: 'agy', title: 'Antigravity', tip: '委派任务用的账号：新的委派使用选中的账号，已有的委派继续用原来的账号', add: '登录 Antigravity', dialog: 'agy', supportsVm: true, empty: '还没有 Antigravity 账号' },
  { kind: 'codex', title: 'Codex', tip: '委派任务用的 OpenAI Codex 账号：新的委派使用选中的账号，已有的委派继续用原来的账号', add: '登录 Codex', dialog: 'codex', empty: '还没有 Codex 账号' },
  { kind: 'codebuddy', title: 'CodeBuddy', tip: '委派任务用的腾讯 CodeBuddy Code 账号：新的委派使用选中的账号，已有的委派继续用原来的账号', add: '添加 CodeBuddy', dialog: 'codebuddy', empty: '还没有 CodeBuddy 账号' },
  { kind: 'kiro', title: 'Kiro', tip: 'Kiro 账号：经本机 kiro.rs 代理用作主代理账号，也可用作 Kiro CLI 子代理；类型标签用于账号分组和共享模型映射', add: '登录 Kiro', dialog: 'kiro', empty: '还没有 Kiro 账号' },
  { kind: 'dsh', title: 'DeepSeek', tip: '委派任务用的 DeepSeek Harness 账号：新的委派使用选中的账号，已有的委派继续用原来的账号', add: '添加 DeepSeek', dialog: 'dsh', empty: '还没有 DeepSeek 账号' },
  { kind: 'pi', title: 'Pi', tip: '委派任务用的 Pi Agent 账号：每个账号是一个模型提供方的订阅或 API Key；新的委派使用选中的账号', add: '添加 Pi 账号', dialog: 'pi', empty: '还没有 Pi 账号' },
];

/** 虚拟机 Kiro 账号不经过本机 kiro.rs */
const VM_KIRO_TIP = 'Kiro 账号：在虚拟机里登录，用作 Kiro CLI 主代理和子代理';

const SOFT_REMOVE = '仅从账号列表移除，保留目录、凭据和历史记录。彻底清理需在「已移除」中单独确认。';
const REMOVE_NOTE = {
  claude: SOFT_REMOVE, api: SOFT_REMOVE, kiro: SOFT_REMOVE, agy: SOFT_REMOVE,
  codex: SOFT_REMOVE, codebuddy: SOFT_REMOVE, dsh: SOFT_REMOVE, pi: SOFT_REMOVE,
};

const LOCAL_REMOVE_NOTE = '只从 Cosyee 中移除，不会删除或修改本机登录凭据';

const DELEGATE_GROUP_LABEL: Record<string, string> = {
  ...DELEGATE_LABELS, claude: 'Claude 订阅', api: 'API', kiro: 'Kiro',
};

function loginBlocksRemoval(snapshot: AccountSnapshot, { family, id }: AccountKey) {
  const login = snapshot.families[family]?.login;
  if (login === null || login?.status === 'done' || login?.status === 'failed') return false;
  return !login || !['waiting', 'starting'].includes(login.status) || !login.accountId?.trim() || login.accountId === id;
}

const RUNNING_BLOCK = '请先手动停止任务，等待全部停止后再移除';

function removalBlock(snapshot: AccountSnapshot | null, row?: SourceRow) {
  if (!row || !snapshot || !row.id?.trim() || typeof row.isDefault !== 'boolean'
    || !['loggedIn', 'loggedOut', 'invalid'].includes(row.login.status)) return '无法确认账号状态';
  if (row.isDefault || row.id === 'default') return '本机默认账号受保护';
  if (loginBlocksRemoval(snapshot, row)) return '请先结束登录';
  if (row.running !== undefined && (!Number.isSafeInteger(row.running) || row.running < 0)) return '无法确认账号状态';
  if (row.running) return RUNNING_BLOCK;
}

function SampleTime({ label, sample, historical }: {
  label: string; sample: Parameters<typeof quotaIssue>[0]; historical: boolean;
}) {
  const issue = quotaIssue(sample);
  return <span className={issue && sample.status !== 'unavailable' ? 'is-danger' : undefined}>
    {label}{issue && ` · ${issue}`}
    {sample.fetchedAt != null && ` · ${issue || historical ? '上次有效值' : '采样'} ${formatAbsoluteTime(sample.fetchedAt)}`}
    {sample.checkedAt != null && sample.checkedAt !== sample.fetchedAt && ` · 检查 ${formatAbsoluteTime(sample.checkedAt)}`}
  </span>;
}

interface ManagedRowProps {
  source: SourceRow;
  related?: SourceRow;
  build: () => RowModel;
  now: number;
  open: boolean;
  onToggle: () => void;
  usage?: RemovalCheck;
  cancel: () => void;
  groups: ReadonlyMap<string, AccountDisplayGroup>;
  assign: (key: AccountKey, groupId: string | null) => Promise<void>;
  groupBusy: boolean;
  pending: boolean;
  refreshFailed?: boolean;
  refresh: AccountManagerProps['onRefresh'];
  inputs: unknown[];
}

// build 只捕获这一行用到的模型字段、操作和状态。快照其他行变化不重建已展开的详情和菜单。
const ManagedRow = memo(function ManagedRow({ source, related, build, now, open, onToggle, usage, cancel, groups, assign, groupBusy, pending, refreshFailed, refresh }: ManagedRowProps) {
  // 独立嵌入没有看板的共享失败集合，仍须处理拒绝并显示行级错误。
  const [localFailure, setLocalFailure] = useState(false);
  const failed = refreshFailed ?? localFailure;
  const model = build();
  const { family, id, login, displayGroupId } = source;
  const issue = loginIssue(source, now);
  const quotaRow = related?.family === 'codebuddy' ? related : source;
  const unknownAuth = (family === 'codex' || family === 'dsh') && source.authMode == null;
  const noQuota = (family === 'codex' || family === 'dsh') && !model.hasQuota;
  const loginOnly = !model.hasQuota || (source.quota.status === 'unavailable' && family !== 'codebuddy');
  const sample = quotaRow.quota;
  const credits = quotaRow.family === 'codebuddy' ? quotaRow.credits : null;
  const value = quotaRow.family === 'claude' ? quotaRow.quota.value : null;
  const windows = value ? (value.kind === 'kiro' ? kiroWindows(value.info) : claudeWindows(value.info))
    : quotaRow.family === 'codex' && !noQuota && quotaRow.quota.value ? codexWindows(quotaRow.quota.value)
    : quotaRow.family === 'agy' && quotaRow.quota.value ? agyWindows(quotaRow.quota.value)
    : [];
  const past = quotaRow.family === 'codebuddy'
    ? !!quotaRow.quota.value?.some(w => w.resetAt != null && w.resetAt <= now)
    : windows.some(w => w.resetsAt != null && w.resetsAt <= now);
  const creditsPast = !!credits?.value?.groups?.some(g => g.resetsAt != null && g.resetsAt <= now);
  const stale = (sample.value && quotaIssue(sample)) || (credits?.value && quotaIssue(credits)) || (past || creditsPast ? '重置待确认' : null);
  const group = displayGroupId == null ? undefined : groups.get(displayGroupId);
  if (source.family === 'claude' && source.kiro && (sample.status === 'unknown' || sample.status === 'unavailable')) model.summary = { kind: 'none' };
  if (issue) {
    model.problem = { text: issue, action: model.problem?.action };
    model.badges = model.badges.filter(b => b.tone !== 'delegate');
    model.menu = model.menu.filter(it => it === 'sep' || !['switch', 'main', 'test', 'reset-probe'].includes(it.key) && !it.key.startsWith('delegate:'));
  }
  if (unknownAuth) {
    model.menu = model.menu.filter(it => it === 'sep' || !['test', 'reset-probe'].includes(it.key));
    model.summary = { kind: 'none' };
    model.detail = null;
  }
  if (login.status === 'unknown' && !sample.value && family === 'dsh') model.detail = null;
  if (group) model.sub = [group.name, model.sub].filter(Boolean).join(' · ');
  if (!noQuota && stale) model.flag = { text: `${stale} · 上次有效值`, tone: 'danger' };
  if (source.family === 'claude' && source.codebuddy) model.remove.note = SOFT_REMOVE;
  // 显示组与类型标签分开；不将组名或整份源行传给写接口。
  if (groups.size) model.menu.unshift({
    key: 'display-group', label: '展示分组', hint: group?.name, disabled: groupBusy,
    // 只为打开的菜单构造选项，避免账号数 × 组数的常驻开销。
    get sub() {
      return [{ groupId: null, name: '未分组' }, ...groups.values()].map(g => ({
        key: `group:${g.groupId ?? ''}`, label: g.name, checked: g.groupId === displayGroupId,
        onSelect: () => { if (g.groupId !== displayGroupId) void assign({ family, id }, g.groupId); },
      }));
    },
  });
  const progress = loginOnly ? '正在刷新登录状态…' : '刷新中…';
  const failure = loginOnly ? '登录状态刷新失败，请重试。' : '刷新失败，请重试。';
  if (refresh) model.menu.unshift({ key: 'refresh', label: pending ? progress : loginOnly ? '刷新登录状态' : '刷新账号', icon: 'refresh', disabled: pending,
    onSelect: async () => {
      try { await refresh({ family, id }); setLocalFailure(false); }
      catch { setLocalFailure(true); }
    } });
  if (!open) {
    if (pending) model.badges.push({ text: progress });
    if (failed) model.badges.push({ text: failure, tone: 'danger' });
  }
  model.detail = <>
    <div className="cz-am-detail__meta cz-am-sample">
      <span>上次登录 {login.lastLoginAt == null ? '未知' : formatAbsoluteTime(login.lastLoginAt)}</span>
      {login.checkedAt != null && <span>登录检查 {formatAbsoluteTime(login.checkedAt)}</span>}
      {login.expiresAt != null && <span>登录到期 {formatAbsoluteTime(login.expiresAt)}</span>}
      {unknownAuth && <span>认证方式未知</span>}
      {noQuota ? <span>额度 · 不可查询</span>
        : <SampleTime label={credits ? '观测' : '额度'} sample={sample} historical={!!issue || past} />}
      {credits && <SampleTime label="积分" sample={credits} historical={!!issue || creditsPast} />}
      {pending && <span role="status">{progress}</span>}
      {failed && <span role="alert" className="is-danger">{failure}</span>}
    </div>
    {model.detail}
    {quotaRow.family === 'codebuddy' && (related || login.status === 'invalid' || login.status === 'loggedOut') && (sample.value || credits?.value) &&
      <CodeBuddyQuotaView quota={quotaRow.quota.value ?? undefined} credits={quotaRow.credits.value ?? undefined} now={now} />}
    {family === 'dsh' && !noQuota && source.quota.value && (login.status === 'invalid' || login.status === 'loggedOut') &&
      <DshQuotaView a={{ ...source, loggedIn: false, running: source.running ?? 0, baseUrl: source.origin, quota: source.quota.value }} now={now} />}
    {(family === 'agy' || (family === 'codex' && source.authMode === 'chatgpt')) && windows.length > 0 && (login.status === 'invalid' || login.status === 'loggedOut') && <QuotaLines windows={windows} now={now} />}
  </>;
  return <AccountRow model={model} open={open} onToggle={onToggle} removing={!!usage} removeUsage={usage} onCancelRemove={cancel} />;
}, (a, b) => a.source === b.source && a.related === b.related && a.now === b.now && a.open === b.open
  && a.usage === b.usage && a.groups === b.groups && a.groupBusy === b.groupBusy && a.pending === b.pending
  && a.refreshFailed === b.refreshFailed && a.inputs.length === b.inputs.length && a.inputs.every((value, i) => value === b.inputs[i]));

function DisplayGroups({ family, groups, close }: { family: AccountFamily; groups: AccountDisplayGroup[]; close: () => void }) {
  const [editing, setEditing] = useState<AccountDisplayGroup | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const save = async (body: AccountDisplayGroupRequest) => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await changeDisplayGroup(body);
      setEditing(null);
      setName('');
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  const value = name.trim();
  const valid = !!value && !busy && (!editing || groups.includes(editing)) && !groups.some(g => g.name === value);
  return <Dialog title="展示分组" dismiss="form" size="sm" busy={busy} onClose={close}>
    <p className="ui-dialog__note">仅用于同族账号展示。在账号的更多操作中分组，不影响模型映射、默认账号或委派。删除组不会删除账号。</p>
    <form className="cz-am-tool" onSubmit={e => {
      e.preventDefault();
      if (valid) void save(editing ? { op: 'rename', family, groupId: editing.groupId, name: value } : { op: 'create', family, name: value });
    }}>
      <TextField data-autofocus aria-label="展示组名称" placeholder="展示组名称" value={name} disabled={busy} onChange={e => setName(e.target.value)} />
      <Button type="submit" size="sm" disabled={!valid}>{editing ? '保存' : '新建'}</Button>
      {editing && <Button size="sm" disabled={busy} onClick={() => { setEditing(null); setName(''); }}>取消</Button>}
    </form>
    {failed && <p role="alert">展示组更新失败，请重试。</p>}
    {groups.map(g => <div className="cz-am-tool" key={g.groupId}>
      <span>{g.name}</span>
      <Button size="sm" disabled={busy} onClick={() => { setEditing(g); setName(g.name); }}>改名</Button>
      <Button size="sm" variant="danger" disabled={busy} onClick={() => save({ op: 'delete', family, groupId: g.groupId })}>删除组</Button>
    </div>)}
  </Dialog>;
}

function RemovedList({ snapshot, close }: { snapshot: AccountSnapshot; close: () => void }) {
  const [target, setTarget] = useState<RemovedAccount | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  // 只认仍在当前快照中的同一条墓碑，不能通过同名、同 id 或不同族的记录续接确认。
  const live = useMemo(() => new Set(snapshot.rows.map(a => `${a.family}:${a.id}`)), [snapshot.rows]);
  const allowed = (row: RemovedAccount) => row.id !== 'default' && !live.has(`${row.family}:${row.id}`)
    && (row !== target || snapshot.removed.includes(row)) && !loginBlocksRemoval(snapshot, row);
  const purge = async () => {
    if (busy || !target || !allowed(target)) return;
    setBusy(true);
    setFailed(false);
    try {
      await purgeAccount({ family: target.family, id: target.id });
      setTarget(null);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  if (target) return <Dialog key="confirm" alert title={`彻底清理「${target.label || '未命名账号'}」？`} dismiss="form" size="sm"
    busy={busy} onClose={() => setTarget(null)} footer={({ close }) => <>
      <Button data-autofocus disabled={busy} onClick={close}>取消</Button>
      <Button variant="danger" className="is-solid" disabled={busy || !allowed(target)} onClick={purge}>{busy ? '清理中…' : '确认彻底清理'}</Button>
    </>}>
    <p className="ui-dialog__text">{DELEGATE_GROUP_LABEL[target.family]} · {formatAbsoluteTime(target.removedAt)} 移除。将清理该账号专属的本地数据和凭据，此操作不可撤销。</p>
    {!allowed(target) ? <p role="alert">记录已变化，请返回重新选择。</p> : failed && <p role="alert">无法安全清理，请确认账号已停止使用后重试。</p>}
  </Dialog>;
  return <Dialog key="list" title="已移除" dismiss="outside" size="sm" onClose={close}>
    {!snapshot.removed.length && <p className="ui-dialog__note">没有已移除的账号</p>}
    {snapshot.removed.map(r => <div className="cz-am-tool" key={`${r.family}:${r.id}`}>
      <span>{r.label || '未命名账号'} · {DELEGATE_GROUP_LABEL[r.family]} · {formatAbsoluteTime(r.removedAt)}</span>
      <Button size="sm" variant="danger" disabled={!allowed(r)} onClick={() => { setFailed(false); setTarget(r); }}>彻底清理</Button>
    </div>)}
  </Dialog>;
}

/** 把账号占用查询结果转成移除确认里的提示条 */
export function formatAccountUsageLines(
  usage: AccountUsage,
  family: AccountFamily,
  labelOf: (id: string) => string,
): string[] {
  const lines: string[] = [];
  if (usage.running > 0) {
    lines.push(family === 'claude'
      ? `${usage.running} 个会话或委派正在执行`
      : `${usage.running} 个委派正在执行`);
  }
  if (usage.boundSessions > 0) {
    lines.push(`${usage.boundSessions} 个会话绑定了它，打开这些会话时会让你重新选账号`);
  }
  if (usage.isDefault) {
    const next = usage.nextDefault ? `改用「${labelOf(usage.nextDefault)}」` : '没有可用账号';
    lines.push(family === 'claude'
      ? `它是新会话默认账号，移除后${next}`
      : `它是当前账号，移除后${next}`);
  }
  if (usage.delegateDefault.length > 0) {
    const groups = usage.delegateDefault.map((g) => DELEGATE_GROUP_LABEL[g] ?? g).join('、');
    lines.push(`它是 ${groups} 的委派默认`);
  }
  return lines;
}

/** 行内备注 / 类型：框内 Esc 和显式结束才归焦，外点仍由 useDismiss 分层处理。 */
function RenameField({ initial, onSave, onSaved, onCancel, ariaLabel = '修改备注名', saveLabel = '保存备注名', placeholder = '输入备注名', maxLength = 40, listId }: {
  initial: string;
  onSave: (v: string) => Promise<boolean>;
  onSaved?: (value: string, restoreFocus: boolean) => void;
  onCancel: () => void;
  ariaLabel?: string;
  saveLabel?: string;
  placeholder?: string;
  maxLength?: number;
  /** 候选列表（datalist）的 id */
  listId?: string;
}) {
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const restoreAfterBusy = useRef(false);
  useDismiss(true, boxRef, onCancel);
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);
  useLayoutEffect(() => {
    if (busy || !restoreAfterBusy.current) return;
    restoreAfterBusy.current = false;
    if (document.activeElement === document.body && !boxRef.current?.closest('[inert]')) {
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [busy]);
  const savingTag = busy && !!onSaved;
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!savingTag || !restoreAfterBusy.current || !box) return;
    const panel = box.closest('.cz-acct-mgr');
    if (!panel) return;
    // disabled 可能使焦点落到 BODY；若用户已转到别处，即使随后失焦也不再归焦。
    const moved = (event: Event) => {
      if (event.target instanceof Node && !box.contains(event.target)) restoreAfterBusy.current = false;
    };
    panel.addEventListener('focusin', moved);
    return () => panel.removeEventListener('focusin', moved);
  }, [savingTag]);
  const finish = (saved?: string) => {
    const box = boxRef.current;
    if (!box?.isConnected) return;
    const active = document.activeElement;
    const restore = box.contains(active) || (restoreAfterBusy.current && active === document.body);
    // 类型保存后，触发器可能随分组一起替换。交给面板在结束编辑的提交中归焦。
    if (saved !== undefined && onSaved) return onSaved(saved, restore && restoreAfterBusy.current && !box.closest('[inert]'));
    if (restore) {
      const more = box.closest('[data-row]')?.querySelector<HTMLButtonElement>('.cz-am-more');
      if (more?.isConnected && more.tabIndex >= 0 && !more.matches(':disabled') && !more.closest('[inert]')) {
        more.focus({ preventScroll: true });
      }
    }
    onCancel();
  };
  const save = async () => {
    const box = boxRef.current;
    if (busy || !box?.isConnected) return;
    restoreAfterBusy.current = box.contains(document.activeElement);
    setBusy(true);
    const value = draft.trim();
    const ok = await onSave(value);
    // 外点、切族或重开后，旧请求只能更新数据，不能结束新的编辑器。
    if (boxRef.current !== box || !box.isConnected) return;
    if (ok) finish(value);
    else setBusy(false);
  };
  return (
    <div ref={boxRef} className="cz-acct-card__edit" onKeyDown={e => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
      e.preventDefault();
      finish();
    }}>
      <input
        ref={inputRef}
        className="cz-acct-card__input"
        aria-label={ariaLabel}
        value={draft}
        maxLength={maxLength}
        disabled={busy}
        placeholder={placeholder}
        list={listId}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            e.preventDefault();
            void save();
          }
        }}
      />
      <button type="button" className="cz-acct-mgr__btn" aria-label={saveLabel} disabled={busy} onClick={() => void save()}>保存</button>
      <button type="button" className="cz-acct-mgr__btn" aria-label="取消修改" disabled={busy} onClick={() => finish()}>取消</button>
    </div>
  );
}

const shortCommit = (c: string) => (/^[0-9a-f]{40}$/i.test(c) ? c.slice(0, 7) : c);

const SERVICE_TEXT: Record<NonNullable<ComponentStatus['service']>['state'], string> = {
  stopped: '已停止',
  starting: '启动中',
  ready: '运行中',
  failed: '启动失败',
};

/**
 * Kiro 分组底下组件的一行状态：kiro.rs 是版本 · 服务状态 · 可用账号数；Kiro CLI 是版本 · 能否用作子代理。
 * 没装时给「安装」按钮，安装中每秒读一次状态。更新、启停在桌面客户端的组件页
 */
function KiroEngines({ inspectNow = false }: { inspectNow?: boolean }) {
  const [items, setItems] = useState<ComponentStatus[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const inspect = async () => {
    setLoading(true);
    try {
      setItems((await api.kiroComponents()).list);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    if (inspectNow) void inspect();
    // 只在带着安装请求打开时读一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return items ? <>
    <KiroEngineNote initial={items.find(c => c.id === 'kiro')} />
    <KiroEngineNote initial={items.find(c => c.id === 'kirocli')} id="kirocli" label="Kiro CLI" idle="已登录的 Kiro 账号可直接用作子代理" />
  </> : <Button size="sm" variant="ghost" disabled={loading} onClick={inspect}>
    {loading ? '正在读取…' : failed ? '读取失败，重试' : '查看 kiro.rs / Kiro CLI 状态'}
  </Button>;
}

function KiroEngineNote({ initial, id = 'kiro', label = 'kiro.rs', idle }: { initial?: ComponentStatus; id?: 'kiro' | 'kirocli'; label?: string; idle?: string }) {
  const [comp, setComp] = useState<ComponentStatus | null>(initial ?? null);
  const [installing, setInstalling] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  const load = () => api.kiroComponents().then((l) => l.list.find((c) => c.id === id) ?? null);

  const running = comp?.job?.state === 'running';
  useEffect(() => {
    if (!running) return;
    let alive = true;
    const t = window.setTimeout(() => {
      load().then(
        (c) => {
          if (!alive) return;
          setComp(c);
          if (c?.job?.state === 'running') setTick((n) => n + 1);
        },
        () => alive && setTick((n) => n + 1),
      );
    }, 1000);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [running, tick]);

  const install = async () => {
    setInstalling(true);
    setErr(null);
    try {
      setComp(await api.updateComponent(id));
    } catch {
      setErr('安装失败，请稍后重试。');
    } finally {
      setInstalling(false);
    }
  };

  if (!comp) return null;
  const svc = comp.service;
  const parts: string[] = [];
  if (svc) {
    parts.push(svc.state === 'stopped' && !svc.enabled ? '已手动停止' : SERVICE_TEXT[svc.state]);
    if (svc.state === 'ready' && (svc.accounts?.total ?? 0) > 0) parts.push(`${svc.accounts?.usable ?? 0}/${svc.accounts?.total ?? 0} 账号可用`);
    if (svc.outdated) parts.push('重启后用新版');
  } else if (comp.installed) {
    if (comp.updateAvailable && comp.latest) parts.push(`可更新到 ${comp.latest}`);
    else if (idle) parts.push(idle);
  }
  const quiet = !svc && !comp.updateAvailable;
  const short = svc && svc.state === 'ready' && (svc.accounts?.usable ?? 0) < (svc.accounts?.total ?? 0);
  return (
    <div className="cz-acct-mgr__note cz-kiro-eng">
      <div className="cz-kiro-eng__line">
        <span className="cz-kiro-eng__ver">{label}{comp.version ? ` ${shortCommit(comp.version)}` : ''}</span>
        {!comp.installed ? (
          running ? (
            <span className="cz-kiro-eng__step" role="status">正在安装…</span>
          ) : (
            <span className="cz-kiro-eng__acts">
              <span className="cz-kiro-eng__badge">未安装</span>
              <button type="button" className="cz-acct-mgr__btn is-primary" disabled={installing} onClick={() => void install()}>
                {installing ? '安装中…' : '安装'}
              </button>
            </span>
          )
        ) : (
          parts.length > 0 && (
            <span className={`cz-kiro-eng__step${short ? ' is-warn' : ''}${quiet ? ' is-quiet' : ''}`} role="status">
              {parts.join(' · ')}
            </span>
          )
        )}
      </div>
      {svc?.state === 'failed' && svc.error && <div className="cz-kiro-eng__err" role="alert">服务启动失败，请检查组件状态。</div>}
      {comp.job?.state === 'failed' && comp.job.error && <div className="cz-kiro-eng__err" role="alert">组件安装失败，请稍后重试。</div>}
      {err && <div className="cz-kiro-eng__err" role="alert">{err}</div>}
    </div>
  );
}

/** 分组里直接安装对应的 CLI；安装请求返回后每秒读一次状态，读不到就继续等 */
function CliInstall({ id, label }: { id: ComponentId; label: string }) {
  const [state, setState] = useState<'idle' | 'starting' | 'running' | 'done' | 'failed'>('idle');
  const busy = state === 'starting' || state === 'running';
  const [err, setErr] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const settle = (c: ComponentStatus | undefined) => {
    if (c?.job?.state === 'running') {
      setState('running');
      return false;
    }
    setState(c?.installed ? 'done' : 'failed');
    if (!c?.installed) setErr(c?.job?.error ? `${label} 安装失败：${c.job.error}` : `${label} 安装失败，请稍后重试。`);
    return true;
  };
  useEffect(() => {
    if (state !== 'running') return;
    let alive = true;
    const t = window.setTimeout(() => {
      api.components().then(
        (l) => { if (alive && !settle(l.list.find((c) => c.id === id))) setTick((n) => n + 1); },
        () => alive && setTick((n) => n + 1),
      );
    }, 1000);
    return () => { alive = false; window.clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, tick]);
  const install = async () => {
    setState('starting');
    setErr(null);
    try {
      settle(await api.updateComponent(id));
    } catch (e) {
      setState('failed');
      setErr(e instanceof ApiError && e.status === 403 ? '远程连接时不能安装，请在运行 Cosyee 的电脑上操作。' : `${label} 安装失败，请稍后重试。`);
    }
  };
  return (
    <div className="cz-am-install">
      <span role="status">{state === 'done' ? `${label} 已安装` : busy ? `正在安装 ${label}…` : `没有安装 ${label}`}</span>
      {state !== 'done' && (
        <Button size="sm" disabled={busy} onClick={() => void install()}>{busy ? '安装中…' : state === 'failed' ? '重试' : '安装'}</Button>
      )}
      {err && <span className="cz-am-install__err" role="alert">{err}</span>}
    </div>
  );
}

type SectionKind = ClaudeKind | 'agy' | 'codex' | 'codebuddy' | 'dsh' | 'pi';
type TagEdit = { id: string; section: ClaudeKind; initial: string | null; grouped: boolean; token: number };

/** 分组对应的 CLI；Kiro 有自己的组件状态，不在这里 */
const CLI_OF: Record<Exclude<SectionKind, 'kiro'>, { id: ComponentId; label: string }> = {
  claude: { id: 'claude', label: 'Claude CLI' },
  api: { id: 'claude', label: 'Claude CLI' },
  agy: { id: 'agy', label: 'Antigravity CLI' },
  codex: { id: 'codex', label: 'Codex CLI' },
  codebuddy: { id: 'codebuddy', label: 'CodeBuddy Code' },
  dsh: { id: 'dsh', label: 'DeepSeek Harness' },
  pi: { id: 'pi', label: 'Pi' },
};

/** 引擎类型对应的分组；Claude 账号按接入方式再分，账号还没读到时先落在订阅分组 */
function sectionOf({ type, accountId }: AccountsFocus, claude: readonly AccountEntry[]): SectionKind {
  if (type === 'kirocli') return 'kiro';
  if (type === 'agy' || type === 'codex' || type === 'codebuddy' || type === 'dsh' || type === 'pi') return type;
  const hit = accountId && claude.find(a => a.id === accountId);
  return hit ? claudeKind(hit) : 'claude';
}

export function AccountManager(p: AccountManagerProps) {
  const [newPlace, setNewPlace] = useState<'host' | 'vm'>('host');
  const [placeError, setPlaceError] = useState('');
  const { data, agyData, codexData = null, quotas, kiroBalances, now, agySwitching, codexSwitching = null, codebuddyData = null, codebuddySwitching = null, dshData = null, dshSwitching = null, piData = null, piSwitching = null, covered } = p;
  const scrimRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const { requestClose } = useMorph(panelRef, { scrimRef, restoreFocus: true });
  // 总用量面板：'all' = 从标题栏打开；账号 = 从账号行「⋯ → 用量」打开并预选该账号
  const [ledgerTarget, setLedgerTarget] = useState<LedgerTarget | 'all' | null>(null);
  const [tools, setTools] = useState<AccountFamily | 'removed' | null>(null);
  const [groupBusy, setGroupBusy] = useState<string | null>(null);
  const [groupError, setGroupError] = useState(false);
  const modalCovered = covered || ledgerTarget !== null || tools !== null;
  useFocusTrap(panelRef, !modalCovered);
  const close = () => {
    tagToken.current++;
    tagFocus.current = null;
    if (switching) cancelSwitch();
    p.onLeaveSection?.();
    requestClose(p.onClose);
  };
  useDismiss(!modalCovered, panelRef, close);
  /** 备注沿用行 key；类型编辑只固定 Claude 存储族当前行的展示分组，不冻结行数据。 */
  const [editing, setEditing] = useState<string | TagEdit | null>(null);
  const tagEdit = typeof editing === 'object' ? editing : null;
  const tagToken = useRef(0);
  const tagFocus = useRef<{ edit: TagEdit; expected: string } | null>(null);
  const [mainBusy, setMainBusy] = useState<string | null>(null);
  /** 左侧选中的服务商 */
  const [sel, setSel] = useState<SectionKind>(() => p.focus ? sectionOf(p.focus, data?.list ?? []) : 'claude');
  const [target, setTarget] = useState<SectionKind>(sel);
  const [isPending, startTransition] = useTransition();
  const switching = isPending && target !== sel;
  const cancelSwitch = () => {
    // 覆盖队列中尚未提交的切换（包括同一批点击），也保留仍挂载的编辑框。
    setTarget(sel);
    setSel(sel);
    if (editing) setEditing(editing);
  };
  /** 行默认展开，这里记手动收起的行；正在确认移除的行同一时间只有一行 */
  const [closedRows, setClosedRows] = useState<ReadonlySet<string>>(() => new Set());
  const [removing, setRemoving] = useState<{ key: string; source: SourceRow; loading: boolean; usage: AccountUsage | null } | null>(null);
  const removeSeqRef = useRef(0);

  const list = data?.list ?? [];
  const linked = useMemo(() => new Set(data?.list.flatMap(a => a.codebuddy ? [a.codebuddy.accountId] : [])), [data?.list]);
  const { snapshot = null, sources } = p;
  const family = sel === 'api' || sel === 'kiro' ? 'claude' : sel;
  const groups = useMemo(() => snapshot?.displayGroups.filter(g => g.family === family) ?? [], [snapshot?.displayGroups, family]);
  const groupIndex = useMemo(() => new Map(groups.map(g => [g.groupId, g])), [groups]);
  const assign = async ({ family, id }: AccountKey, groupId: string | null) => {
    setGroupBusy(`${family}:${id}`);
    setGroupError(false);
    try {
      await changeDisplayGroup({ op: 'set', family, id, groupId });
    } catch {
      setGroupError(true);
    } finally {
      setGroupBusy(null);
    }
  };

  const labelOfAccount = (family: AccountFamily, id: string): string => {
    switch (family) {
      case 'claude': {
        const hit = list.find((x) => x.id === id);
        return hit ? entryTitle(hit) : id;
      }
      case 'agy': {
        const hit = agyData?.list.find((x) => x.id === id);
        return hit ? agyTitle(hit) : id;
      }
      case 'codex': {
        const hit = codexData?.list.find((x) => x.id === id);
        return hit ? codexTitle(hit) : id;
      }
      case 'codebuddy': {
        const hit = codebuddyData?.list.find((x) => x.id === id);
        return hit ? codebuddyTitle(hit) : id;
      }
      case 'dsh': {
        const hit = dshData?.list.find((x) => x.id === id);
        return hit ? dshTitle(hit) : id;
      }
      case 'pi': {
        const hit = piData?.list.find((x) => x.id === id);
        return hit ? piTitle(hit) : id;
      }
    }
  };

  const startRemove = (key: string, source: SourceRow) => {
    p.onLeaveSection?.();
    const { family, id } = source;
    const seq = ++removeSeqRef.current;
    setRemoving({ key, source, loading: true, usage: null });
    const fetcher = p.loadAccountUsage ?? api.accountUsage;
    void fetcher(family, id).then(
      (usage) => {
        if (removeSeqRef.current !== seq) return;
        setRemoving((cur) => (cur && cur.key === key ? { ...cur, loading: false, usage } : cur));
      },
      () => {
        if (removeSeqRef.current !== seq) return;
        setRemoving((cur) => (cur && cur.key === key ? { ...cur, loading: false, usage: null } : cur));
      },
    );
  };

  const cancelRemove = () => {
    removeSeqRef.current += 1;
    setRemoving(null);
  };

  const removeUsageOf = (key: string, blocked?: string): RemovalCheck | undefined => {
    if (!removing || removing.key !== key) return undefined;
    const { usage: result, loading, source } = removing;
    const { family, id } = source;
    // 复核只覆盖点击时那一行的旧运行计数；新行和登录保护不能被迟到的空闲结果覆盖。
    if (sources?.get(`${family}:${id}`) !== source) blocked ??= '账号状态已变化，请取消后重新检查占用。';
    else if (blocked === RUNNING_BLOCK && source.running) blocked = undefined;
    const usage = result && Number.isSafeInteger(result.running) && result.running >= 0
      && Number.isSafeInteger(result.boundSessions) && result.boundSessions >= 0
      && typeof result.isDefault === 'boolean'
      && (!result.isDefault || result.nextDefault === null || (typeof result.nextDefault === 'string' && !!result.nextDefault.trim()))
      && Array.isArray(result.delegateDefault) && result.delegateDefault.every(g => typeof g === 'string' && Object.hasOwn(DELEGATE_GROUP_LABEL, g))
      ? result : null;
    const check: RemoveUsageState = {
      loading, hasRunning: !!usage && usage.running > 0,
      lines: usage ? formatAccountUsageLines(usage, family, id => labelOfAccount(family, id)) : [],
    };
    return { ...check, blocked: blocked ?? (!loading && !usage ? '无法确认占用，请取消后重试。' : undefined) };
  };

  const delegateAct = (group: DelegateAccountGroup, accountId: string, label: string): RowAct | null => {
    if (!p.onSetDelegateDefault) return null;
    const busyKey = `${group}:${accountId}`;
    return {
      key: `delegate:${group}`,
      icon: 'star',
      label: p.delegateDefaultBusy === busyKey ? '设置中…' : label,
      disabled: p.delegateDefaultBusy != null,
      onSelect: () => p.onSetDelegateDefault?.(group, accountId),
    };
  };

  const MAX_RUNS_OPTIONS = [1, 2, 3, 4, 6, 8, 12, 16, 24] as const;

  const maxRunsAct = (family: AccountFamily, a: { id: string; maxRuns?: number }): RowAct | null => {
    if (!p.onSetMaxRuns) return null;
    const cur = a.maxRuns ?? DEFAULT_DELEGATE_MAX_RUNS;
    const busy = p.maxRunsBusy === `${family}:${a.id}`;
    return {
      key: 'max-runs',
      icon: 'workflow',
      label: busy ? '设置中…' : '同时运行上限',
      hint: a.maxRuns !== undefined ? `${a.maxRuns}` : undefined,
      disabled: p.maxRunsBusy != null,
      title: '设置该账号同时运行委派任务的最大数量',
      sub: MAX_RUNS_OPTIONS.map((n) => ({
        key: `max-runs:${n}`,
        label: n === DEFAULT_DELEGATE_MAX_RUNS ? `${n}（默认）` : `${n}`,
        checked: cur === n,
        onSelect: () => {
          if (cur !== n) p.onSetMaxRuns?.(family, a.id, n === DEFAULT_DELEGATE_MAX_RUNS ? null : n);
        },
      })),
    };
  };

  const disableAct = (family: AccountFamily, a: { id: string; active: boolean; disabled?: boolean }): RowAct | null => {
    if (!p.onSetDisabled) return null;
    const busy = p.disabledBusy === `${family}:${a.id}`;
    const off = !!a.disabled;
    const blocked = !off && a.active;
    return {
      key: 'disable',
      icon: off ? 'play' : 'pause',
      label: busy ? (off ? '启用中…' : '停用中…') : off ? '启用' : '停用',
      disabled: p.disabledBusy != null || blocked,
      title: blocked ? '当前账号不能停用，先切换到其他账号' : off ? '启用后可在 Cosyee 里选用' : '停用后保持登录与刷新，但不出现在可选列表',
      hint: blocked ? '当前账号不能停用' : undefined,
      onSelect: () => p.onSetDisabled?.(family, a.id, !off),
    };
  };

  const usageAct = (target: LedgerTarget, title: string): RowAct => ({
    key: 'usage',
    label: '用量',
    icon: 'chart',
    title: `查看「${title}」用量`,
    onSelect: () => { p.onLeaveSection?.(); setLedgerTarget(target); },
  });

  const removeActs = (key: string, family: AccountFamily, id: string): RowAct[] => {
    const source = sources?.get(`${family}:${id}`);
    const blocked = removalBlock(snapshot, source);
    const acts: RowAct[] = [];
    if (source && blocked === RUNNING_BLOCK) acts.push({
      key: 'recheck-usage', label: '重新检查占用', icon: 'refresh', hint: '移除前检查',
      onSelect: () => startRemove(key, source),
    });
    acts.push({
      key: 'remove', label: '移除', icon: 'trash', danger: true,
      disabled: !!blocked, hint: blocked, title: blocked,
      onSelect: blocked || !source ? undefined : () => startRemove(key, source),
    });
    return acts;
  };

  const renameField = (initial: string, onSave: (v: string) => Promise<boolean>) => (
    <RenameField
      initial={initial}
      onCancel={() => setEditing(null)}
      onSave={onSave}
    />
  );

  const fromWin = (w: QuotaWindow | null): RowSummary =>
    w ? { kind: 'pct', left: remainingOf(w), tone: windowTone(w), reset: windowReset(w, now) } : { kind: 'fail' };

  const eyeOf = (family: AccountFamily, id: string, a: { showInQuota?: boolean }, kind: Parameters<typeof hasQuotaData>[0], entry?: Parameters<typeof hasQuotaData>[1]) => ({
    hasQuota: hasQuotaData(kind, entry),
    shown: a.showInQuota !== false,
    onToggleQuota: (next: boolean) => p.onToggleQuota?.(family, id, next),
  });

  const formatProbeTime = (at: number, nowMs: number): string => {
    const d = new Date(at);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const cur = new Date(nowMs);
    if (d.getFullYear() === cur.getFullYear() && d.getMonth() === cur.getMonth() && d.getDate() === cur.getDate()) {
      return `${hh}:${mm}`;
    }
    return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
  };

  // 只用同轮探测的白名单观测。发送失败同步写入两个时间，未固定则在成功发送后完成三次检查。
  const probeAlert = (rp: ResetProbeStatus): RowBadge => {
    const { lastTest: test, lastRun: run } = rp;
    if (run?.ok === false && test && Number.isFinite(test.at) && Number.isFinite(run.at)) {
      // 手动重试失败只更新 lastTest，上一轮的 checks 和窗口可能仍然保留。
      if (test.ok === false && (test.at > run.at || (test.at === run.at && (rp.checks === undefined || rp.checks === 0)))) {
        return { text: '探测失败', tone: 'danger', title: '探测失败：测试请求未成功' };
      }
      if (test.ok === true && test.at < run.at && rp.checks === 3 && run.window === rp.window) {
        const label = run.window === 'weekly' ? '周窗口' : '5h 窗口';
        return { text: '探测告警', tone: 'danger', title: `${label}未固定：连续 3 次检测重置时间未固定` };
      }
    }
    return { text: '探测告警', tone: 'danger', title: '探测告警' };
  };

  const renderProbeBar = (opts: {
    show: boolean;
    rp?: ResetProbeStatus;
    lastTest?: AccountLastTest;
    isTesting: boolean;
    localRes?: AccountTestResult;
  }): ReactNode => {
    if (!opts.show) return null;
    const rp = opts.rp;
    const rpWinLabel = rp?.window === 'weekly' ? '周窗口' : '5h 窗口';
    const isProbing = rp?.state === 'sending' || rp?.state === 'checking';
    const lastTest = rp?.lastTest ?? opts.lastTest ?? opts.localRes;
    const lastRun = rp?.lastRun;
    const lrWinLabel = lastRun?.window === 'weekly' ? '周窗口' : '5h 窗口';
    if (!opts.isTesting && !isProbing && !lastTest && !lastRun && !rp?.enabled) return null;
    return (
      <div className="cz-am-probe">
        <div className="cz-am-detail__meta">
          {rp?.state === 'sending' ? (
            <span className="cz-am-probe-loading" role="status">
              <span className="cz-am-skel" aria-hidden="true" />测试中…
            </span>
          ) : rp?.state === 'checking' ? (
            <>
              {rp.lastTest?.ok && (!lastRun || rp.lastTest.at > lastRun.at) && (
                <span className="cz-am-probe-ok">
                  连通 · {(rp.lastTest.ms / 1000).toFixed(1)}s{rp.lastTest.model ? ` · ${rp.lastTest.model}` : ''} · {formatAbsoluteTime(rp.lastTest.at)}
                </span>
              )}
              <span className="cz-am-probe-loading" role="status">
                <span className="cz-am-skel" aria-hidden="true" />检测 {rpWinLabel} {rp.checks ?? 0}/3…
              </span>
            </>
          ) : (
            <>
              {opts.isTesting ? (
                <span className="cz-am-probe-loading" role="status">
                  <span className="cz-am-skel" aria-hidden="true" />测试中…
                </span>
              ) : null}
              {rp?.enabled && rp.state === 'warn' ? (
                <span className="is-danger" role="alert">{probeAlert(rp).title}</span>
              ) : lastRun ? (
                lastRun.ok ? (
                  <span className="cz-am-probe-ok">
                    {lrWinLabel}已固定{lastRun.resetsAt ? ` · 重置 ${formatProbeTime(lastRun.resetsAt, now)}` : ''} · 探测于 {formatAbsoluteTime(lastRun.at)}
                  </span>
                ) : (
                  <span className="is-danger" role="status">探测失败</span>
                )
              ) : null}
              {rp?.enabled && rp.state === 'waiting' && rp.nextAt && (
                <span>下次探测 {formatProbeTime(rp.nextAt, now)}（{rpWinLabel}）</span>
              )}
              {!opts.isTesting && lastTest && rp?.state !== 'warn' && (!lastRun || lastRun.ok) ? (
                lastTest.ok ? (
                  <span className="cz-am-probe-ok">
                    连通 · {(lastTest.ms / 1000).toFixed(1)}s{lastTest.model ? ` · ${lastTest.model}` : ''}
                    {'at' in lastTest && typeof lastTest.at === 'number' && ` · ${formatAbsoluteTime(lastTest.at)}`}
                  </span>
                ) : (
                  <span className="is-danger" role="status">测试失败</span>
                )
              ) : null}
            </>
          )}
        </div>
      </div>
    );
  };

  const claudeRow = (a: AccountEntry): RowModel => {
    const kind = claudeKind(a);
    const title = entryTitle(a);
    const usable = claudeUsable(a, now);
    const supportsProbe = kind === 'claude' && usable;
    const rp = supportsProbe ? a.resetProbe : undefined;
    const isProbing = rp?.state === 'sending' || rp?.state === 'checking';
    const isTesting = !!p.accountTesting?.[`claude:${a.id}`];
    const localRes = p.accountTestResults?.[`claude:${a.id}`];
    const sub = [
      a.label && a.label !== title ? a.label : null,
      a.api && !a.codebuddy && apiHost(a.api.baseUrl) !== title ? apiHost(a.api.baseUrl) : null,
      a.codebuddy ? '经本机 CodeBuddy 网关' : null,
      a.codebuddy && !a.codebuddy.loggedIn ? 'CodeBuddy 账号未登录' : null,
      a.kiro?.email && a.kiro.email !== title ? a.kiro.email : null,
      a.maxRuns !== undefined ? `并发 ${a.maxRuns}` : null,
    ].filter(Boolean).join(' · ');
    const subEst = kind === 'claude' && a.loggedIn && a.plan ? subscriptionEstimate(a.subscribedAt, now) : null;
    const exp = kind === 'claude' && a.loggedIn ? loginExpiry(a.loginExpiresAt, now) : null;
    const badges: RowBadge[] = [];
    if (usable && a.delegateDefault && !a.kiro?.vm) badges.push({ text: '委派默认', tone: 'delegate' });
    if (kind === 'kiro' && usable && a.kiro?.kirocliDelegateDefault) badges.push({ text: 'Kiro CLI 默认', tone: 'delegate' });
    if (supportsProbe && rp?.enabled && rp.state === 'warn') badges.push(probeAlert(rp));
    const issue = kiroIssue(a);
    if (issue) badges.push({ text: issue, tone: 'danger' });
    // 只有已登录、本机装了 kiro-cli、但这个账号用不了时才提示（凭据本身的问题已经由 kiroIssue 显示）
    const vmKiro = !!a.kiro?.vm;
    const cliIssue = a.kiro && usable && a.kiro.kirocli === false && a.kiro.kirocliReason && a.kiro.kirocliReason !== KIROCLI_NOT_INSTALLED
      && a.kiro.credential !== 'missing' && a.kiro.credential !== 'disabled'
      ? a.kiro.kirocliReason : null;
    const apiNote = a.api ? (a.codebuddy ? apiMapNote(a.api).replace('按量计费', '用 CodeBuddy 额度') : apiMapNote(a.api)) : null;
    // 没有副标题时第二行已经显示 note，明细里不再重复
    const metaApiNote = sub ? apiNote : null;
    const proxyFailed = !vmKiro && a.kiro?.proxy === 'failed';
    const meta = (
      <>
        {subEst && <span title={subEst.title}>{subEst.text}</span>}
        {exp && exp.tone !== 'danger' && <span className={exp.tone === 'warn' ? 'is-warn' : undefined}>{exp.text}</span>}
        {metaApiNote && <span>{metaApiNote}</span>}
        {proxyFailed && <span className="is-danger" role="status">代理异常：{a.kiro?.error ?? '启动失败'}</span>}
        {cliIssue && <span className="is-warn" title="这个 Kiro 账号暂时不能用作 Kiro CLI 子代理">Kiro CLI 不可用：{cliIssue}</span>}
      </>
    );
    const hasMeta = !!(subEst || (exp && exp.tone !== 'danger') || metaApiNote || proxyFailed || cliIssue);
    const q = quotas[a.id] ?? { status: 'loading' as const };
    const kb = kiroBalances[a.id] ?? { status: 'loading' as const };
    const monthly = kind === 'kiro' && kb.status === 'ok' ? kiroWindows(kb.info)[0] : null;
    const summary: RowSummary = !usable || vmKiro ? { kind: 'none' }
      : kind === 'claude'
        ? (q.status === 'loading' ? { kind: 'loading' } : q.status === 'ok' ? fromWin(tightestWindow(claudeWindows(q.info))) : q.status === 'fail' ? { kind: 'fail' } : { kind: 'none' })
        : kind === 'kiro'
          ? (kb.status === 'loading' ? { kind: 'loading' } : kb.status === 'fail' ? { kind: 'fail' } : monthly ? fromWin(monthly) : { kind: 'none' })
          : { kind: 'none' };
    const quota = kind === 'claude' && (q.status === 'ok' || q.status === 'fail') ? <AccountQuota state={q} now={now} />
      : kind === 'kiro' && !vmKiro && (kb.status === 'ok' || sources?.get(`claude:${a.id}`)?.quota.status === 'failed') ? <KiroQuotaView state={kb} now={now} /> : null;
    const probeMeta = renderProbeBar({
      show: usable,
      rp,
      lastTest: a.lastTest,
      isTesting,
      localRes,
    });
    // 订阅账号的测试连通性走探测：发一次请求后再每分钟检测 5h 窗口是否固定
    const runProbe = supportsProbe && p.onRunResetProbe ? () => p.onRunResetProbe?.('claude', a.id) : undefined;
    const onTest = runProbe ?? (p.onTestAccount ? () => p.onTestAccount?.('claude', a.id) : undefined);
    const key = `c:${a.id}`;
    const edit = tagEdit?.section === kind && tagEdit.id === a.id ? tagEdit : null;
    const tag = a.apiTag ?? null;
    // Kiro / CodeBuddy 主账号的地址与 Key 由 Cosyee 托管，只能改备注与类型；普通 API 在编辑对话框里一起改
    const managed = !!a.kiro || !!a.codebuddy;
    const plan = kind === 'kiro' && planChip(a.plan)?.toLowerCase() === 'kiro' ? null : a.plan;
    const acts: (RowAct | null | 'sep')[] = [
      // 虚拟机里的 Kiro 账号只给 Kiro CLI 用，不能当 Claude 会话的委派默认，也没有模型映射
      usable && !vmKiro && !a.disabled && !a.delegateDefault ? delegateAct(kind, a.id, '设为委派默认') : null,
      kind === 'kiro' && usable && a.kiro?.kirocli === true && !a.disabled && !a.kiro?.kirocliDelegateDefault ? delegateAct('kirocli', a.id, '设为 Kiro CLI 默认') : null,
      usable && onTest ? {
        key: 'test',
        icon: 'pulse',
        label: isTesting || isProbing ? '测试中…' : '测试连通性',
        disabled: isTesting || isProbing,
        title: runProbe ? '发送一次轻量请求测试连通性，并每分钟检测 5h 额度窗口是否固定' : '发送一次轻量请求测试连通性',
        onSelect: onTest,
      } : null,
      supportsProbe && p.onToggleResetProbe ? {
        key: 'reset-probe',
        icon: 'schedule',
        label: '自动探测',
        checked: !!rp?.enabled,
        title: '在 5h 额度窗口重置后自动发一次轻量请求固定新窗口',
        onSelect: () => p.onToggleResetProbe?.('claude', a.id, !rp?.enabled),
      } : null,
      a.api && !a.codebuddy ? { key: 'edit', label: '编辑', icon: 'pencil', onSelect: () => p.onEditApi(a) } : null,
      kind === 'kiro' && usable ? { key: 'relogin', label: '重新登录', icon: 'refresh', onSelect: () => p.onRelogin(a) } : null,
      a.modelMap && usable && !vmKiro && p.onEditModelMap ? { key: 'modelmap', label: '模型映射', icon: 'transfer', onSelect: () => p.onEditModelMap?.(a) } : null,
      !a.isDefault && (!a.api || a.codebuddy) ? { key: 'rename', label: '改名', icon: 'pencil', opensInlineEditor: true, onSelect: () => setEditing(key) } : null,
      managed && p.onSetApiTag ? { key: 'tag', label: '类型', icon: 'tag', opensInlineEditor: true,
        onSelect: () => setEditing({ id: a.id, section: kind, initial: tag, token: ++tagToken.current,
          grouped: !!panelRef.current?.querySelector('.cz-am-list > .cz-am-grp') }) } : null,
      'sep',
      maxRunsAct('claude', a),
      usageAct({ backend: 'claude', account: a.id, accountName: title, brand: kind, plan }, title),
      kind === 'claude' ? { key: 'renew', label: '续期', icon: 'refresh', title: '重新授权以延长登录有效期', onSelect: () => p.onRelogin(a) } : null,
      disableAct('claude', a),
      'sep',
      ...removeActs(key, 'claude', a.id),
    ];
    return {
      key,
      title,
      plan,
      sub,
      note: apiNote ?? undefined,
      flag: proxyFailed ? { text: `代理异常：${a.kiro?.error ?? '启动失败'}`, tone: 'danger' } : undefined,
      active: a.active,
      disabled: !!a.disabled,
      problem: !usable
        ? {
          text: !a.loggedIn ? '需要登录' : '登录已失效',
          action: kind !== 'api' ? { label: '重新登录', onClick: () => p.onRelogin(a) } : undefined,
        }
        : undefined,
      badges,
      summary,
      ...eyeOf('claude', a.id, a, kind, { kiro: a.kiro ?? undefined }),
      detail: probeMeta || hasMeta || quota ? <>{probeMeta}{hasMeta && <div className="cz-am-detail__meta">{meta}</div>}{quota}</> : null,
      menu: acts.filter((x): x is RowMenuItem => x !== null),
      remove: {
        confirmText: `移除账号「${title}」？`,
        note: a.isDefault ? LOCAL_REMOVE_NOTE : a.codebuddy ? '会删除这个主代理账号；CodeBuddy 账号本身不受影响，skill、设置和会话历史是共享的' : REMOVE_NOTE[kind],
        onConfirm: () => p.onRemove(a),
      },
      tag,
      editing: edit ? (
        <RenameField
          key={edit.token}
          initial={edit.initial ?? ''}
          ariaLabel="修改类型"
          saveLabel="保存类型"
          placeholder="类型，如 wb、kiro；留空 = 无类型"
          maxLength={16}
          listId="cz-api-tags"
          onCancel={() => {
            tagFocus.current = null;
            setEditing(current => current === edit ? null : current);
          }}
          onSave={(v) => p.onSetApiTag?.(a, v) ?? Promise.resolve(false)}
          onSaved={(value, restore) => {
            if (edit.token !== tagToken.current) return;
            tagFocus.current = restore ? { edit, expected: value.toLowerCase() } : null;
            setEditing(current => current === edit ? null : current);
          }}
        />
      ) : editing === key ? renameField(a.label, (v) => p.onRename(a, v)) : undefined,
    };
  };

  const agyRow = (a: AgyAccountEntry): RowModel => {
    const title = agyTitle(a);
    const off = a.loggedIn === false;
    const sub = [
      a.running > 0 ? `${a.running} 个委派执行中` : null,
      a.email && a.email !== title ? a.email : null,
      a.maxRuns !== undefined ? `并发 ${a.maxRuns}` : null,
    ].filter(Boolean).join(' · ');
    const key = `g:${a.id}`;
    const hasQ = !off && a.quota && (a.quota.groups ?? []).length > 0;
    const ws = !off && a.quota ? agyWindows(a.quota) : [];
    const rp = a.resetProbe;
    const isProbing = rp?.state === 'sending' || rp?.state === 'checking';
    const isTesting = !!(p.agyTesting?.[a.id] || p.accountTesting?.[`agy:${a.id}`]);
    const localRes = p.agyTestResults?.[a.id] ?? p.accountTestResults?.[`agy:${a.id}`];
    // 虚拟机里的账号不支持重置探测，测试连通性只发一次请求
    const guest = sources?.get(`agy:${a.id}`)?.place === 'vm';
    const onRunProbe = guest ? undefined : p.onRunAgyResetProbe ? () => p.onRunAgyResetProbe?.(a) : p.onRunResetProbe ? () => p.onRunResetProbe?.('agy', a.id) : undefined;
    const onToggleProbe = guest ? undefined : p.onToggleAgyResetProbe ? (next: boolean) => p.onToggleAgyResetProbe?.(a, next) : p.onToggleResetProbe ? (next: boolean) => p.onToggleResetProbe?.('agy', a.id, next) : undefined;
    // 测试连通性走探测：发一次请求后再每分钟检测额度窗口是否固定；没有探测回调时退回单纯测试
    const onTest = onRunProbe ?? (p.onTestAgy ? () => p.onTestAgy?.(a) : p.onTestAccount ? () => p.onTestAccount?.('agy', a.id) : undefined);
    const badges: RowBadge[] = [];
    if (!off && a.delegateDefault) badges.push({ text: '委派默认', tone: 'delegate' });
    if (!off && rp?.enabled && rp.state === 'warn') {
      badges.push(probeAlert(rp));
    }
    const probeMeta = renderProbeBar({
      show: !off,
      rp,
      isTesting,
      localRes,
    });
    const acts: (RowAct | null | 'sep')[] = [
      !off && !a.active && !a.disabled ? {
        key: 'switch', icon: 'swap-h', label: agySwitching === a.id ? '切换中…' : '切换', disabled: agySwitching !== null, onSelect: () => p.onSwitchAgy(a),
      } : null,
      !off && a.loggedIn === true && !a.disabled && !a.delegateDefault ? delegateAct('agy', a.id, '设为委派默认') : null,
      !off && onTest ? {
        key: 'test',
        icon: 'pulse',
        label: isTesting || isProbing ? '测试中…' : '测试连通性',
        disabled: isTesting || isProbing,
        title: onRunProbe ? '发送一次轻量 Gemini 请求测试连通性，刷新额度并每分钟检测额度窗口是否固定' : '发送一次轻量 Gemini 请求测试连通性并刷新额度',
        onSelect: onTest,
      } : null,
      !off && onToggleProbe ? {
        key: 'reset-probe',
        icon: 'schedule',
        label: '自动探测',
        checked: !!rp?.enabled,
        title: '在 Gemini 额度窗口重置后自动发一次轻量请求固定新窗口',
        onSelect: () => onToggleProbe(!rp?.enabled),
      } : null,
      { key: 'rename', label: '改名', icon: 'pencil', opensInlineEditor: true, onSelect: () => setEditing(key) },
      'sep',
      maxRunsAct('agy', a),
      usageAct({ backend: 'agy', account: a.id, accountName: title, brand: 'agy', plan: a.plan }, title),
      disableAct('agy', a),
      'sep',
      ...removeActs(key, 'agy', a.id),
    ];
    return {
      key,
      title,
      plan: a.plan,
      sub,
      active: a.active,
      disabled: !!a.disabled,
      problem: off ? { text: '需要登录', action: { label: '重新登录', onClick: () => p.onReloginAgy(a) } } : undefined,
      badges,
      summary: off ? { kind: 'none' } : !a.quota ? { kind: 'none' } : ws.length ? fromWin(tightestWindow(ws)) : { kind: 'fail' },
      ...eyeOf('agy', a.id, a, 'agy'),
      detail: probeMeta || (hasQ && a.quota) ? <>{probeMeta}{hasQ && a.quota ? <AgyQuotaView quota={a.quota} now={now} showUpdated /> : null}</> : null,
      menu: acts.filter((x): x is RowMenuItem => x !== null),
      remove: { confirmText: `移除账号「${title}」？`, note: REMOVE_NOTE.agy, onConfirm: () => p.onRemoveAgy(a) },
      editing: editing === key ? renameField(a.label, (v) => p.onRenameAgy(a, v)) : undefined,
    };
  };

  const codexRow = (a: CodexAccountEntry): RowModel => {
    const title = codexTitle(a);
    const plan = codexPlan(a);
    const off = a.loggedIn === false;
    const sub = [
      a.running > 0 ? `${a.running} 个委派执行中` : null,
      a.email && a.email !== title ? a.email : null,
      a.loggedIn === null ? '正在检测…' : null,
      a.maxRuns !== undefined ? `并发 ${a.maxRuns}` : null,
    ].filter(Boolean).join(' · ');
    const apiKeyMode = !off && a.authMode === 'apiKey';
    const usable = !off && a.loggedIn === true;
    const supportsProbe = usable && a.authMode === 'chatgpt';
    const rp = supportsProbe ? a.resetProbe : undefined;
    const isProbing = rp?.state === 'sending' || rp?.state === 'checking';
    const isTesting = !!p.accountTesting?.[`codex:${a.id}`];
    const localRes = p.accountTestResults?.[`codex:${a.id}`];
    const ws = !off && a.authMode === 'chatgpt' && a.quota ? codexWindows(a.quota) : [];
    const key = `x:${a.id}`;
    const badges: RowBadge[] = [];
    if (!off && a.delegateDefault) badges.push({ text: '委派默认', tone: 'delegate' });
    if (supportsProbe && rp?.enabled && rp.state === 'warn') badges.push(probeAlert(rp));
    const probeMeta = renderProbeBar({
      show: usable,
      rp,
      lastTest: a.lastTest,
      isTesting,
      localRes,
    });
    // 订阅账号的测试连通性走探测；API Key 账号只测连通
    const runProbe = supportsProbe && p.onRunResetProbe ? () => p.onRunResetProbe?.('codex', a.id) : undefined;
    const onTest = runProbe ?? (p.onTestAccount ? () => p.onTestAccount?.('codex', a.id) : undefined);
    const acts: (RowAct | null | 'sep')[] = [
      !off && !a.active && !a.disabled && a.loggedIn === true ? {
        key: 'switch', icon: 'swap-h', label: codexSwitching === a.id ? '切换中…' : '切换', disabled: codexSwitching !== null, onSelect: () => p.onSwitchCodex?.(a),
      } : null,
      !off && a.loggedIn === true && !a.disabled && !a.delegateDefault ? delegateAct('codex', a.id, '设为委派默认') : null,
      usable && onTest ? {
        key: 'test',
        icon: 'pulse',
        label: isTesting || isProbing ? '测试中…' : '测试连通性',
        disabled: isTesting || isProbing,
        title: runProbe ? '发送一次轻量请求测试连通性，并每分钟检测额度窗口是否固定' : '发送一次轻量请求测试连通性',
        onSelect: onTest,
      } : null,
      supportsProbe && p.onToggleResetProbe ? {
        key: 'reset-probe',
        icon: 'schedule',
        label: '自动探测',
        checked: !!rp?.enabled,
        title: '在额度窗口重置后自动发一次轻量请求固定新窗口',
        onSelect: () => p.onToggleResetProbe?.('codex', a.id, !rp?.enabled),
      } : null,
      !a.isDefault ? { key: 'rename', label: '改名', icon: 'pencil', opensInlineEditor: true, onSelect: () => setEditing(key) } : null,
      'sep',
      maxRunsAct('codex', a),
      usageAct({ backend: 'codex', account: a.id, accountName: title, brand: 'codex', plan }, title),
      disableAct('codex', a),
      'sep',
      ...removeActs(key, 'codex', a.id),
    ];
    return {
      key,
      title,
      plan,
      sub,
      note: apiKeyMode ? '按量计费（API Key）' : undefined,
      active: a.active,
      disabled: !!a.disabled,
      problem: off ? { text: '需要登录', action: { label: '重新登录', onClick: () => p.onReloginCodex?.(a) } } : undefined,
      badges,
      summary: off || apiKeyMode || !a.quota ? { kind: 'none' } : ws.length ? fromWin(tightestWindow(ws)) : { kind: 'fail' },
      ...eyeOf('codex', a.id, a, 'codex', a),
      detail: probeMeta || (apiKeyMode && sub) || (ws.length > 0 && a.quota) ? <>{probeMeta}{apiKeyMode && sub && <div className="cz-am-detail__meta"><span>按量计费（API Key）</span></div>}{ws.length > 0 && a.quota ? <CodexQuotaView quota={a.quota} now={now} /> : null}</> : null,
      menu: acts.filter((x): x is RowMenuItem => x !== null),
      remove: { confirmText: `移除账号「${title}」？`, note: a.isDefault ? LOCAL_REMOVE_NOTE : REMOVE_NOTE.codex, onConfirm: () => p.onRemoveCodex?.(a) },
      editing: editing === key ? renameField(a.label, (v) => p.onRenameCodex?.(a, v) ?? Promise.resolve(false)) : undefined,
    };
  };

  const codebuddyRow = (a: CodeBuddyAccountEntry): RowModel => {
    const title = codebuddyTitle(a);
    const off = a.loggedIn === false;
    const usable = !off && a.loggedIn === true;
    const isTesting = !!p.accountTesting?.[`codebuddy:${a.id}`];
    const localRes = p.accountTestResults?.[`codebuddy:${a.id}`];
    const sub = [
      a.running > 0 ? `${a.running} 个委派执行中` : null,
      a.nickname && a.nickname !== title ? a.nickname : null,
      a.source === 'importLocal' ? '复制本机登录' : null,
      a.loggedIn === null ? '正在检测…' : null,
      a.maxRuns !== undefined ? `并发 ${a.maxRuns}` : null,
    ].filter(Boolean).join(' · ');
    const key = `b:${a.id}`;
    const asMain = linked.has(a.id);
    const w = creditBriefWindow(a.credits) ?? tightestWindow(codebuddyWindows(a.quota ?? [], -Infinity));
    const badges: RowBadge[] = [];
    if (!off && a.delegateDefault) badges.push({ text: '委派默认', tone: 'delegate' });
    if (asMain) badges.push({ text: '主代理', tone: 'delegate' });
    const probeMeta = renderProbeBar({
      show: usable,
      lastTest: a.lastTest,
      isTesting,
      localRes,
    });
    const acts: (RowAct | null | 'sep')[] = [
      !off && !a.active && !a.disabled && a.loggedIn === true ? {
        key: 'switch', icon: 'swap-h', label: codebuddySwitching === a.id ? '切换中…' : '切换', disabled: codebuddySwitching !== null, onSelect: () => p.onSwitchCodeBuddy?.(a),
      } : null,
      !off && a.loggedIn === true && !a.disabled && !a.delegateDefault ? delegateAct('codebuddy', a.id, '设为委派默认') : null,
      usable && p.onTestAccount ? {
        key: 'test',
        icon: 'pulse',
        label: isTesting ? '测试中…' : '测试连通性',
        disabled: isTesting,
        title: '发送一次轻量请求测试连通性',
        onSelect: () => p.onTestAccount?.('codebuddy', a.id),
      } : null,
      !off && a.loggedIn === true && !asMain && p.onUseCodeBuddyMain ? {
        key: 'main',
        icon: 'plus',
        label: mainBusy === a.id ? '添加中…' : '用作主代理',
        title: '在 Claude 账号里加一个走这个 CodeBuddy 账号的主代理账号，切换过去后主会话就用 CodeBuddy 模型',
        disabled: mainBusy !== null,
        onSelect: () => {
          setMainBusy(a.id);
          void p.onUseCodeBuddyMain!(a).finally(() => setMainBusy(null));
        },
      } : null,
      { key: 'rename', label: '改名', icon: 'pencil', opensInlineEditor: true, onSelect: () => setEditing(key) },
      'sep',
      maxRunsAct('codebuddy', a),
      usageAct({ backend: 'codebuddy', account: a.id, accountName: title, brand: 'codebuddy', plan: a.plan }, title),
      disableAct('codebuddy', a),
      'sep',
      ...removeActs(key, 'codebuddy', a.id),
    ];
    return {
      key,
      title,
      plan: a.plan,
      sub,
      active: a.active,
      disabled: !!a.disabled,
      problem: off ? { text: '需要登录', action: { label: '重新登录', onClick: () => p.onReloginCodeBuddy?.(a) } } : undefined,
      badges,
      summary: off ? { kind: 'none' } : w ? fromWin(w) : a.credits || a.quota ? { kind: 'fail' } : { kind: 'none' },
      ...eyeOf('codebuddy', a.id, a, 'codebuddy'),
      detail: off ? null : <>{probeMeta}<CodeBuddyQuotaView quota={a.quota} credits={a.credits} now={now} /></>,
      menu: acts.filter((x): x is RowMenuItem => x !== null),
      remove: { confirmText: `移除账号「${title}」？`, note: REMOVE_NOTE.codebuddy, onConfirm: () => p.onRemoveCodeBuddy?.(a) },
      editing: editing === key ? renameField(a.label, (v) => p.onRenameCodeBuddy?.(a, v) ?? Promise.resolve(false)) : undefined,
    };
  };

  const dshRow = (a: DshAccountEntry): RowModel => {
    const title = dshTitle(a);
    const off = a.loggedIn === false;
    const usable = !off && a.loggedIn === true;
    const isTesting = !!p.accountTesting?.[`dsh:${a.id}`];
    const localRes = p.accountTestResults?.[`dsh:${a.id}`];
    const sub = [
      a.running > 0 ? `${a.running} 个委派执行中` : null,
      a.email && a.email !== title ? a.email : null,
      a.authMode === 'apiKey' ? 'API Key' : a.authMode === 'account' ? 'DeepSeek 账号' : null,
      a.baseUrl ? a.baseUrl.replace(/^https?:\/\//, '') : null,
      a.loggedIn === null ? '正在检测…' : null,
      a.maxRuns !== undefined ? `并发 ${a.maxRuns}` : null,
    ].filter(Boolean).join(' · ');
    const key = `d:${a.id}`;
    const wallet = a.quota?.wallets[0];
    const summary: RowSummary = off || a.baseUrl ? { kind: 'none' }
      : wallet && a.quota ? { kind: 'money', text: formatMoney(wallet.total, wallet.currency), low: dshBalanceLow(a.quota) }
        : { kind: 'none' };
    const probeMeta = renderProbeBar({
      show: usable,
      lastTest: a.lastTest,
      isTesting,
      localRes,
    });
    const acts: (RowAct | null | 'sep')[] = [
      !off && !a.active && !a.disabled && a.loggedIn === true ? {
        key: 'switch', icon: 'swap-h', label: dshSwitching === a.id ? '切换中…' : '切换', disabled: dshSwitching !== null, onSelect: () => p.onSwitchDsh?.(a),
      } : null,
      !off && a.loggedIn === true && !a.disabled && !a.delegateDefault ? delegateAct('dsh', a.id, '设为委派默认') : null,
      usable && p.onTestAccount ? {
        key: 'test',
        icon: 'pulse',
        label: isTesting ? '测试中…' : '测试连通性',
        disabled: isTesting,
        title: '发送一次轻量请求测试连通性',
        onSelect: () => p.onTestAccount?.('dsh', a.id),
      } : null,
      { key: 'rename', label: '改名', icon: 'pencil', opensInlineEditor: true, onSelect: () => setEditing(key) },
      'sep',
      maxRunsAct('dsh', a),
      usageAct({ backend: 'dsh', account: a.id, accountName: title, brand: 'dsh', plan: a.plan }, title),
      disableAct('dsh', a),
      'sep',
      ...removeActs(key, 'dsh', a.id),
    ];
    return {
      key,
      title,
      plan: a.plan,
      sub,
      note: a.baseUrl ? '自定义地址 · 不查询余额' : '按量计费',
      active: a.active,
      disabled: !!a.disabled,
      problem: off ? {
        text: a.authMode === 'apiKey' ? 'Key 已失效' : '需要登录',
        action: { label: a.authMode === 'apiKey' ? '更换 Key' : '重新登录', onClick: () => p.onReloginDsh?.(a) },
      } : undefined,
      badges: !off && a.delegateDefault ? [{ text: '委派默认', tone: 'delegate' }] : [],
      summary,
      ...eyeOf('dsh', a.id, a, 'dsh', a),
      detail: off ? null : <>{probeMeta}<DshQuotaView a={a} now={now} /></>,
      menu: acts.filter((x): x is RowMenuItem => x !== null),
      remove: { confirmText: `移除账号「${title}」？`, note: REMOVE_NOTE.dsh, onConfirm: () => p.onRemoveDsh?.(a) },
      editing: editing === key ? renameField(a.label, (v) => p.onRenameDsh?.(a, v) ?? Promise.resolve(false)) : undefined,
    };
  };

  const piRow = (a: PiAccountEntry): RowModel => {
    const title = piTitle(a);
    const plan = piPlan(a);
    const off = !a.loggedIn;
    const isTesting = !!p.accountTesting?.[`pi:${a.id}`];
    const localRes = p.accountTestResults?.[`pi:${a.id}`];
    const sub = [
      a.running > 0 ? `${a.running} 个委派执行中` : null,
      a.providerName && a.providerName !== title ? a.providerName : null,
      a.email && a.email !== title ? a.email : null,
      off && a.authError ? a.authError : null,
      a.maxRuns !== undefined ? `并发 ${a.maxRuns}` : null,
    ].filter(Boolean).join(' · ');
    const key = `p:${a.id}`;
    const note = a.authType === 'oauth' ? '无额度接口' : '按量计费（无额度接口）';
    const probeMeta = renderProbeBar({
      show: !off,
      lastTest: a.lastTest,
      isTesting,
      localRes,
    });
    const acts: (RowAct | null | 'sep')[] = [
      !off && !a.active && !a.disabled ? {
        key: 'switch', icon: 'swap-h', label: piSwitching === a.id ? '切换中…' : '切换', disabled: piSwitching !== null, onSelect: () => p.onSwitchPi?.(a),
      } : null,
      !off && !a.disabled && !a.delegateDefault ? delegateAct('pi', a.id, '设为委派默认') : null,
      !off && p.onTestAccount ? {
        key: 'test',
        icon: 'pulse',
        label: isTesting ? '测试中…' : '测试连通性',
        disabled: isTesting,
        title: '发送一次轻量请求测试连通性',
        onSelect: () => p.onTestAccount?.('pi', a.id),
      } : null,
      !off && a.authType === 'custom' && p.onManagePiModels ? {
        key: 'models', label: '管理模型', icon: 'transfer', disabled: !!a.disabled,
        title: a.disabled ? '请先启用账号' : undefined, onSelect: () => p.onManagePiModels?.(a),
      } : null,
      !off ? { key: 'relogin', label: a.authType === 'oauth' ? '重新登录' : '更换 Key', icon: a.authType === 'oauth' ? 'refresh' : 'key', onSelect: () => p.onReloginPi?.(a) } : null,
      { key: 'rename', label: '改名', icon: 'pencil', opensInlineEditor: true, onSelect: () => setEditing(key) },
      'sep',
      maxRunsAct('pi', a),
      usageAct({ backend: 'pi', account: a.id, accountName: title, brand: 'pi', plan }, title),
      disableAct('pi', a),
      'sep',
      ...removeActs(key, 'pi', a.id),
    ];
    return {
      key,
      title,
      plan,
      sub,
      note,
      active: a.active,
      disabled: !!a.disabled,
      problem: off ? { text: '需要登录', action: { label: '重新登录', onClick: () => p.onReloginPi?.(a) } } : undefined,
      badges: !off && a.delegateDefault ? [{ text: '委派默认', tone: 'delegate' }] : [],
      summary: { kind: 'none' },
      ...eyeOf('pi', a.id, a, 'pi'),
      detail: off ? null : probeMeta || sub ? <>{probeMeta}{sub && <div className="cz-am-detail__meta"><span>{note}</span></div>}</> : null,
      menu: acts.filter((x): x is RowMenuItem => x !== null),
      remove: { confirmText: `移除账号「${title}」？`, note: REMOVE_NOTE.pi, onConfirm: () => p.onRemovePi?.(a) },
      editing: editing === key ? renameField(a.label, (v) => p.onRenamePi?.(a, v) ?? Promise.resolve(false)) : undefined,
    };
  };

  // 导航只统计快照行；只为当前分类、确有变更的行构建菜单和详情。
  const viewOf = ({ kind }: (typeof SECTIONS)[number]) => {
    const describe = <T extends { id: string; apiTag?: string | null }>(
      family: AccountFamily, prefix: string, entries: T[], build: (a: T) => RowModel,
      clean?: () => Promise<AccountDedupeResult>,
    ) => {
      const state = snapshot?.families[family];
      const installed = family === 'claude' || !!entries.length || !!state?.installed || !!SECTIONS.find(s => s.kind === kind)?.supportsVm;
      const rows = entries.map(entry => {
        const source = sources?.get(`${family}:${entry.id}`);
        const problem = source && loginIssue(source, now);
        const hasQuota = hasQuotaData(kind, source?.family === 'dsh' ? { authMode: source.authMode, baseUrl: source.origin } : source?.family === 'codex' ? source
          : source?.family === 'claude' ? { kiro: source.kiro ?? undefined } : undefined);
        // WS 可早于本人 HTTP 回执。包括首个标签新增、最后一个清空，都不能提前换掉编辑器父节点。
        const tag = tagEdit?.section === kind && tagEdit.id === entry.id ? tagEdit.initial : entry.apiTag;
        return { key: `${prefix}:${entry.id}`, source, tag, problem, hasQuota,
          shown: source?.showInQuota, disabled: source?.disabled, build: () => build(entry) };
      });
      const count = family === 'claude' && data ? dupCount(data, kind as ClaudeKind) : state?.duplicates ?? 0;
      const dup = installed && clean && count > 0 ? <DuplicateNote count={count} onClean={async () => {
        try { return await clean(); } catch { throw new Error('暂时无法清理重复账号'); }
      }} /> : null;
      return { ready: !!state || !!entries.length, installed, rows, dup };
    };
    switch (kind) {
      case 'agy': return describe(kind, 'g', agyData?.list ?? [], agyRow, p.onDedupeAgy);
      case 'codex': return describe(kind, 'x', codexData?.list ?? [], codexRow, p.onDedupeCodex);
      case 'codebuddy': return describe(kind, 'b', codebuddyData?.list ?? [], codebuddyRow, p.onDedupeCodeBuddy);
      case 'dsh': return describe(kind, 'd', dshData?.list ?? [], dshRow, p.onDedupeDsh);
      case 'pi': return describe(kind, 'p', piData?.list ?? [], piRow, p.onDedupePi);
      default: return describe('claude', 'c', list.filter(a => claudeKind(a) === kind), claudeRow, p.onDedupe);
    }
  };

  const rowCallbacks = Object.entries(p).filter(([k]) => k.startsWith('on') && k !== 'onClose').map(([, v]) => v);
  const views = SECTIONS.map((s) => ({ s, v: viewOf(s) }));
  const avail = views.filter((x) => x.v.ready);
  const cur = avail.find((x) => x.s.kind === sel) ?? avail[0];

  useLayoutEffect(() => {
    const request = tagFocus.current;
    const edit = tagEdit ?? request?.edit;
    if (!edit) return;
    const source = sources?.get(`claude:${edit.id}`);
    const visible = snapshot && cur?.s.kind === edit.section && source?.family === 'claude' && source.id === edit.id
      && (edit.section === 'kiro' ? !!source.kiro && !source.api : edit.section === 'api' && !!source.api && !!source.codebuddy);
    if (tagEdit && visible && (!request || request.edit === tagEdit)) return;
    // 仅消费本次关闭编辑器的提交。目标移除或身份清空也废弃编辑，不能等后续增量补焦。
    tagFocus.current = null;
    if (tagEdit && !visible) setEditing(current => current === tagEdit ? null : current);
    if (!request || editing || !visible || edit.token !== tagToken.current || switching || modalCovered || removing
      || source.disabled || (source.apiTag ?? '') !== request.expected || document.activeElement !== document.body
      || !/^[a-zA-Z0-9_-]+$/.test(edit.id)) return;
    const more = panelRef.current?.querySelector<HTMLButtonElement>(`[data-row="c:${edit.id}"] .cz-am-more`);
    if (more?.isConnected && more.tabIndex >= 0 && !more.matches(':disabled, [aria-disabled="true"]')
      && !more.closest('[inert], [hidden], [aria-hidden="true"]')) more.focus({ preventScroll: true });
  });

  /** 还没完成的定位：账号数据到了才找得到行；用户自己切了分组就作罢 */
  const locate = useRef(p.focus);
  useEffect(() => {
    const focus = locate.current;
    if (!focus) return;
    const kind = sectionOf(focus, list);
    if (kind !== sel) {
      setTarget(kind);
      setSel(kind);
      return;
    }
    if (!focus.accountId || !cur || cur.s.kind !== kind) return;
    const key = cur.v.rows.find(r => r.key.slice(r.key.indexOf(':') + 1) === focus.accountId)?.key;
    const row = key && [...panelRef.current?.querySelectorAll<HTMLElement>('[data-row]') ?? []].find(el => el.dataset.row === key);
    if (!row) return;
    locate.current = undefined;
    row.scrollIntoView?.({ block: 'nearest' });
    row.dataset.located = '';
    row.querySelector<HTMLButtonElement>('.cz-am-more')?.focus({ preventScroll: true });
  });

  const selectSection = (kind: SectionKind, tab: HTMLButtonElement) => {
    // 行菜单挂在 body，不受面板 inert 约束。先按原有规则关闭顶层，再允许切换。
    if (modalCovered || panelRef.current?.querySelector('.cz-am-more[aria-expanded="true"]')) return;
    if (removing) {
      if (cur?.v.rows.some(row => row.key === removing.key)) return;
      // 外部增量移走了确认卡所在行，不让已卸载的弹窗继续锁住导航。
      cancelRemove();
    }
    locate.current = undefined;
    tab.focus({ preventScroll: true });
    if (kind === sel) return cancelSwitch();
    tagFocus.current = null;
    setTarget(kind);
    p.onLeaveSection?.();
    startTransition(() => {
      setSel(kind);
      if (editing) setEditing(null);
    });
  };
  const blockOldAction = (event: SyntheticEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };

  const renderRows = (rows: ReturnType<typeof viewOf>['rows']) => rows.map(({ source, key, build }) => {
    const toggle = () => setClosedRows(s => {
      const next = new Set(s);
      if (!next.delete(key)) next.add(key);
      return next;
    });
    if (!source || !snapshot) {
      const model = build();
      model.menu = model.menu.filter(it => it !== 'sep' && it.key === 'usage');
      model.onToggleQuota = undefined;
      return <AccountRow key={key} model={model} open={!closedRows.has(key)} onToggle={toggle} removing={false} onCancelRemove={cancelRemove} />;
    }
    const id = source.id;
    if (source.place === null) return <div className="cz-am-tool" key={key}>
      {source.label || id} · 请先选择运行位置
      <Button size="sm" onClick={() => {
        setPlaceError('');
        void api.setAccountPlace(source.family, id, 'host').catch(e => setPlaceError(e.message));
      }}>本机</Button>
    </div>;
    const token = `${source.family}:${id}`;
    const checking = removing?.key === key;
    const blocked = removalBlock(snapshot, source);
    const related = source.family === 'claude' && source.codebuddy ? sources?.get(`codebuddy:${source.codebuddy.accountId}`) : undefined;
    return <ManagedRow key={key} source={source} related={related} now={now} build={build}
      open={!closedRows.has(key)} onToggle={toggle}
      groups={groupIndex} assign={assign} groupBusy={!!groupBusy} pending={!!p.pending?.has(token)}
      refreshFailed={p.refreshFailures?.has(token)} refresh={p.onRefresh}
      usage={checking ? removeUsageOf(key, blocked) : undefined} cancel={cancelRemove}
      inputs={[blocked, editing === key, source.family === 'claude' && tagEdit?.id === id ? tagEdit : null,
        source.family === 'codebuddy' && linked.has(id), mainBusy, p.accountTesting?.[token], p.accountTestResults?.[token],
        p.agyTesting?.[id], p.agyTestResults?.[id], p.disabledBusy, p.delegateDefaultBusy, p.maxRunsBusy,
        agySwitching, codexSwitching, codebuddySwitching, dshSwitching, piSwitching, p.loadAccountUsage,
        ...rowCallbacks]} />;
  });

  const renderMain = ({ s, v }: { s: (typeof SECTIONS)[number]; v: ReturnType<typeof viewOf> }) => {
    const guestKiro = s.kind === 'kiro' && v.rows.length > 0 && v.rows.every(r => r.source && 'kiro' in r.source && r.source.kiro?.vm);
    const tip = guestKiro ? VM_KIRO_TIP : s.tip;
    const selectable = ['login', 'api', 'kiro', 'agy'].includes(s.dialog);
    // 停用的账号看板不显示，不计入「在额度面板」
    const onBoard = v.rows.filter((r) => r.hasQuota && r.shown && !r.disabled).length;
    // API 与 Kiro 账号都有类型标签：按标签分小组，组头可编辑组模型映射
    const tagged = s.kind === 'api' || s.kind === 'kiro';
    // 其他行增删最后一个标签也会切换父节点。仅编辑期间保持原分支，其他行仍使用各自的真实标签。
    const grouped = tagged && data && (tagEdit?.section === s.kind ? tagEdit.grouped : v.rows.some(r => r.tag));
    return (
      <section key={s.kind} id={`cz-am-panel-${s.kind}`} className="cz-am-main" role="tabpanel" aria-label={s.title}
        aria-busy={switching || undefined}
        {...(switching ? { inert: '' } : {})}
        onPointerDownCapture={switching ? blockOldAction : undefined}
        onClickCapture={switching ? blockOldAction : undefined}
        onKeyDownCapture={switching ? e => { if (e.key !== 'Escape' && e.key !== 'Tab') blockOldAction(e); } : undefined}>
        <div className="cz-am-main__head">
          <h3 className="cz-am-main__title"><BrandIcon kind={s.kind} size={16} />{s.title}</h3>
          {v.installed && (
            <span className="cz-am-main__count">{v.rows.length} 个 · {onBoard} 个在额度面板</span>
          )}
          {v.installed && (
            <span className="cz-am-tip" title={tip} aria-label={tip} tabIndex={0}><Icon name="info" size={13} /></span>
          )}
          {v.installed && (
            <div className="cz-am-head-acts">
              {snapshot && <Button size="sm" variant="ghost" onClick={() => { p.onLeaveSection?.(); setTools(family); }}>展示分组</Button>}
              {selectable && <select aria-label="新增账号运行位置" value={newPlace} onChange={e => setNewPlace(e.target.value === 'vm' ? 'vm' : 'host')}>
                <option value="host">本机</option><option value="vm">虚拟机</option>
              </select>}
              {(!s.supportsVm || agyData?.installed || newPlace === 'vm') && <Button size="sm" onClick={() => p.onAdd(s.dialog, selectable ? newPlace : undefined)}>
                <Icon name="plus" size={13} />{s.add}
              </Button>}
            </div>
          )}
        </div>
        {placeError && <div role="alert">{placeError}</div>}
        {s.kind !== 'kiro' && (!v.installed || (s.supportsVm && !agyData?.installed && newPlace === 'host') || (p.focus?.install && sectionOf(p.focus, list) === s.kind)) && (
          <CliInstall {...CLI_OF[s.kind]} />
        )}
        {s.kind === 'kiro' && !guestKiro && (
          <div className="cz-am-engines">
            <KiroEngines inspectNow={!!p.focus?.install} />
          </div>
        )}
        {v.installed && v.rows.length === 0 && <div className="cz-am-empty">{s.empty}</div>}
        {v.installed && v.rows.length > 0 && (
          grouped
            ? (
              <div className="cz-am-list" role="list">
                {apiTagGroups(v.rows).map((g) => (
                  <div key={g.tag ?? ''} className="cz-am-grp" role="group" aria-label={g.tag ? `类型 ${g.tag}` : '未分组'}>
                    <div className="cz-am-grp__head">
                      {g.tag ? <Badge title="类型：同类型账号组成一组，可共享模型映射">{g.tag}</Badge> : <span className="cz-am-grp__name">未分组</span>}
                      <span className="cz-am-grp__count">{g.items.length}</span>
                      {g.tag && data.apiGroups?.[g.tag] && <span className="cz-am-grp__count">已配分组映射</span>}
                      <span className="cz-am-grp__fill" />
                      {g.tag && p.onEditGroupModelMap && (
                        <Button size="sm" variant="ghost" aria-label={`编辑「${g.tag}」组的模型映射`} onClick={() => p.onEditGroupModelMap?.(g.tag!, data.apiGroups?.[g.tag!]?.models)}>模型映射</Button>
                      )}
                    </div>
                    {renderRows(g.items)}
                  </div>
                ))}
              </div>
            )
            : <div className="cz-am-list" role="list">{renderRows(v.rows)}</div>
        )}
        {v.dup}
        {tagged && (
          <datalist id="cz-api-tags">
            {[...new Set(['wb', 'kiro', ...list.map((x) => x.apiTag).filter((t): t is string => !!t)])].map((t) => <option key={t} value={t} />)}
          </datalist>
        )}
      </section>
    );
  };

  return (
    <>
      {createPortal(
        <div ref={scrimRef} className="ui-dialog__scrim cz-modal-scrim">
          <div ref={panelRef} className="cz-acct-mgr cz-am cz-modal" role="dialog" aria-modal="true" aria-label="管理账号"
            onKeyDown={switching && !modalCovered ? e => {
              // 公共 trap 按可见矩形找末项，仍会选到 inert 的旧行。切换中只在标题和导航之间循环。
              if (e.key !== 'Tab') return;
              const first = e.currentTarget.querySelector<HTMLButtonElement>('.cz-acct-mgr__head button:not(:disabled)');
              const last = e.currentTarget.querySelector<HTMLButtonElement>('.cz-am-nav__item:last-child');
              if (first && last && e.target === (e.shiftKey ? first : last)) {
                e.preventDefault();
                e.stopPropagation();
                (e.shiftKey ? last : first).focus();
              }
            } : undefined}>
            <div className="cz-acct-mgr__head">
              <h2 className="cz-acct-mgr__title">管理账号</h2>
              {!!snapshot?.removed.length && <Button size="sm" variant="ghost" onClick={() => { p.onLeaveSection?.(); setTools('removed'); }}>已移除</Button>}
              <button
                type="button"
                className="cz-acct-mgr__btn cz-acct-mgr__btn--ico cz-acct-mgr__usage"
                aria-label="查看全部账号的总用量"
                title="全部后端、账号的请求次数、token 与花费"
                onClick={() => { p.onLeaveSection?.(); setLedgerTarget('all'); }}
              >
                <Icon name="chart" size={11} />
                总用量
              </button>
              <button type="button" className="cz-acct-mgr__x" aria-label="关闭" title="关闭" onClick={close}>
                <Icon name="close" size={14} />
              </button>
            </div>
            {p.notice}
            {groupError && <div role="alert" className="cz-sidebar__acct-note cz-sidebar__acct-note--error">展示组设置失败，请重试。</div>}
            {data === null && !p.error && <div className="cz-am-empty">正在读取…</div>}
            {tools === 'removed' && snapshot && <RemovedList snapshot={snapshot} close={() => setTools(null)} />}
            {tools && tools !== 'removed' && <DisplayGroups family={tools} groups={groups} close={() => setTools(null)} />}
            <div className="cz-am-body">
              <nav className="cz-am-nav" role="tablist" aria-label="服务商" aria-orientation="vertical">
                {avail.map(({ s, v }) => {
                  const bad = v.rows.filter((r) => r.problem).length;
                  return (
                    <button
                      key={s.kind}
                      type="button"
                      role="tab"
                      className={`cz-am-nav__item${cur?.s.kind === s.kind ? ' is-on' : ''}${switching && target === s.kind ? ' is-pending' : ''}`}
                      aria-selected={cur?.s.kind === s.kind}
                      aria-controls={`cz-am-panel-${s.kind}`}
                      // 不让改名框的外点监听在按下时先销毁草稿；切换提交后才按原规则退出编辑。
                      onMouseDown={editing ? e => e.stopPropagation() : undefined}
                      onClick={e => selectSection(s.kind, e.currentTarget)}
                    >
                      <BrandIcon kind={s.kind} size={14} />
                      <span className="cz-am-nav__name">{s.title}</span>
                      {bad > 0 && <i className="cz-am-nav__dot" title={`${bad} 个异常`} />}
                      {v.installed && <span className="cz-am-nav__count">{v.rows.length}</span>}
                    </button>
                  );
                })}
              </nav>
              {cur && renderMain(cur)}
            </div>
          </div>
        </div>,
        document.body,
      )}
      {ledgerTarget && (
        <UsageOverview
          initial={ledgerTarget === 'all' ? null : ledgerTarget}
          onClose={() => setLedgerTarget(null)}
        />
      )}
    </>
  );
}
