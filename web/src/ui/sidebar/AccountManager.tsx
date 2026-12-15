// 管理账号：居中对话框，左侧服务商导航（Claude 订阅 / API / Antigravity / Codex / CodeBuddy / Kiro …）+ 右侧当前服务商的账号列表，每个账号两行。
// 行尾「眼睛」= 是否在额度面板显示，「⋯」菜单收纳该账号的全部操作；异常（没登录 / 登录失效）时行内只留一个主按钮；行默认展开详情，点行收起。
// 组标题上有「N 个 · M 个在额度面板」、说明（ⓘ）和添加按钮；Kiro 组标题下是 kiro.rs / Kiro CLI 引擎状态。窄于 720px 时左导航变成顶部横向标签。
// 状态和接口调用都在 AccountMenu 里，这里只负责展示和回调；kiro.rs 引擎状态自己读。
import './AccountManager.css';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { DEFAULT_DELEGATE_MAX_RUNS, KIROCLI_NOT_INSTALLED } from '@cosyee/shared';
import type { AccountDedupeResult, AccountEntry, AccountLastTest, AccountTestResult, AccountUsage, ApiModelMap, AccountFamily, AccountList, AgyAccountEntry, AgyAccountList, AgyTestResult, CodeBuddyAccountEntry, CodeBuddyAccountList, CodexAccountEntry, CodexAccountList, ComponentStatus, DelegateAccountGroup, DshAccountEntry, DshAccountList, PiAccountEntry, PiAccountList, ResetProbeStatus } from '@cosyee/shared';
import { api } from '../../core/api';
import { BrandIcon } from '../icons/BrandIcon';
import { Icon } from '../icons/Icon';
import { Badge } from '../kit/Badge';
import { Button } from '../kit/Button';
import type { LedgerTarget } from '../ledger/LedgerPanel';
import { UsageOverview } from '../ledger/UsageOverview';
import { useMorph } from '../motion/morph';
import { fmtCountdown, loginExpiry, subscriptionEstimate } from '../usage/format';
import {
  AccountQuota, agyWindows, AgyQuotaView, claudeWindows, codebuddyWindows, CodeBuddyQuotaView, CodexQuotaView, codexWindows, creditBriefWindow, dshBalanceLow, DshQuotaView,
  formatMoney, kiroWindow, KiroQuotaView, remainingOf, tightestWindow, type KiroBalanceState, type QuotaState, type QuotaWindow,
} from './AccountQuota';
import { AccountRow, type RemoveUsageState, type RowAct, type RowBadge, type RowMenuItem, type RowModel, type RowSummary } from './AccountManagerRow';
import { hasQuotaData } from './quotaBoardData';
import {
  agyTitle, apiHost, apiMapNote, claudeKind, claudeUsable,
  codebuddyTitle, codexPlan, codexTitle, dshTitle, DuplicateNote, entryTitle, piPlan, piTitle, kiroIssue, msg, planChip, type ClaudeKind,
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

export interface AccountManagerProps {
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
  onAdd: (kind: AddDialogKind) => void;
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

const SECTIONS: { kind: ClaudeKind | 'agy' | 'codex' | 'codebuddy' | 'dsh' | 'pi'; title: string; tip: string; add: string; dialog: AddDialogKind; empty: string }[] = [
  { kind: 'claude', title: 'Claude 订阅', tip: 'claude.ai 订阅账号', add: '用 claude.ai 登录', dialog: 'login', empty: '还没有 Claude 订阅账号' },
  { kind: 'api', title: 'API', tip: 'API 接入账号：API Key、CodeBuddy 主账号；类型标签用于账号分组和共享模型映射', add: '添加 API 账号', dialog: 'api', empty: '还没有 API 账号' },
  { kind: 'agy', title: 'Antigravity', tip: '委派任务用的账号：新的委派使用选中的账号，已有的委派继续用原来的账号', add: '登录 Antigravity', dialog: 'agy', empty: '还没有 Antigravity 账号' },
  { kind: 'codex', title: 'Codex', tip: '委派任务用的 OpenAI Codex 账号：新的委派使用选中的账号，已有的委派继续用原来的账号', add: '登录 Codex', dialog: 'codex', empty: '还没有 Codex 账号' },
  { kind: 'codebuddy', title: 'CodeBuddy', tip: '委派任务用的腾讯 CodeBuddy Code 账号：新的委派使用选中的账号，已有的委派继续用原来的账号', add: '添加 CodeBuddy', dialog: 'codebuddy', empty: '还没有 CodeBuddy 账号' },
  { kind: 'kiro', title: 'Kiro', tip: 'Kiro 账号：经本机 kiro.rs 代理用作主代理账号，也可用作 Kiro CLI 子代理；类型标签用于账号分组和共享模型映射', add: '登录 Kiro', dialog: 'kiro', empty: '还没有 Kiro 账号' },
  { kind: 'dsh', title: 'DeepSeek', tip: '委派任务用的 DeepSeek Harness 账号：新的委派使用选中的账号，已有的委派继续用原来的账号', add: '添加 DeepSeek', dialog: 'dsh', empty: '还没有 DeepSeek 账号' },
  { kind: 'pi', title: 'Pi', tip: '委派任务用的 Pi Agent 账号：每个账号是一个模型提供方的订阅或 API Key；新的委派使用选中的账号', add: '添加 Pi 账号', dialog: 'pi', empty: '还没有 Pi 账号' },
];

const REMOVE_NOTE: Record<ClaudeKind | 'agy' | 'codex' | 'codebuddy' | 'dsh' | 'pi', string> = {
  claude: '只删除该账号的登录信息；skill、设置和会话历史是共享的，不受影响',
  api: '会删除该账号保存的 API Key；skill、设置和会话历史是共享的，不受影响',
  kiro: '会删除该账号保存的 Kiro 凭据；skill、设置和会话历史是共享的，不受影响',
  agy: '会删除该账号的登录信息和它的委派会话记录',
  codex: '会删除该账号的登录信息和它的委派会话记录',
  codebuddy: '会删除该账号在 Cosyee 里的登录副本和它的数据目录；本机 CodeBuddy 自己的登录不受影响',
  dsh: '会让该账号的登录令牌失效，并删除它保存的凭据和委派会话记录；本机 dsh 自己的登录不受影响',
  pi: '会删除该账号保存的凭据（订阅令牌或 API Key）和它的委派会话记录',
};

const LOCAL_REMOVE_NOTE = '只从 Cosyee 中移除，不会删除或修改本机登录凭据';

const DELEGATE_GROUP_LABEL: Record<string, string> = {
  claude: 'Claude 订阅',
  api: 'API',
  kiro: 'Kiro',
  kirocli: 'Kiro CLI',
  agy: 'Antigravity',
  codex: 'Codex',
  codebuddy: 'CodeBuddy',
  dsh: 'DeepSeek',
  pi: 'Pi',
};

/** 把账号占用查询结果转成移除确认里的提示条 */
export function formatAccountUsageLines(
  usage: AccountUsage,
  family: AccountFamily,
  labelOf: (id: string) => string,
): string[] {
  const lines: string[] = [];
  if (usage.running > 0) {
    lines.push(family === 'claude'
      ? `${usage.running} 个会话或委派正在执行，移除会中断它们`
      : `${usage.running} 个委派正在执行，移除会中断它们`);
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

/** 卡片里改备注名：Enter 保存，Esc 取消（通过 useDismiss 分层，不关外层面板） */
function RenameField({ initial, onSave, onCancel, ariaLabel = '修改备注名', saveLabel = '保存备注名', placeholder = '输入备注名', maxLength = 40, listId }: {
  initial: string;
  onSave: (v: string) => Promise<boolean>;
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
  useDismiss(true, boxRef, onCancel);
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);
  const save = async () => {
    if (busy) return;
    setBusy(true);
    const ok = await onSave(draft.trim());
    if (!ok) setBusy(false);
  };
  return (
    <div ref={boxRef} className="cz-acct-card__edit">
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
            e.preventDefault();
            void save();
          }
        }}
      />
      <button type="button" className="cz-acct-mgr__btn" aria-label={saveLabel} disabled={busy} onClick={() => void save()}>保存</button>
      <button type="button" className="cz-acct-mgr__btn" aria-label="取消修改" disabled={busy} onClick={onCancel}>取消</button>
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
function KiroEngineNote({ version, id = 'kiro', label = 'kiro.rs', idle }: { version: number; id?: 'kiro' | 'kirocli'; label?: string; idle?: string }) {
  const [comp, setComp] = useState<ComponentStatus | null>(null);
  const [installing, setInstalling] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  const load = () => api.components().then((l) => l.list.find((c) => c.id === id) ?? null);

  useEffect(() => {
    let alive = true;
    load().then((c) => alive && setComp(c), () => {});
    return () => { alive = false; };
  }, [version]);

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
    } catch (e) {
      setErr(msg(e));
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
            <span className={`cz-kiro-eng__step${short ? ' is-warn' : ''}${quiet ? ' is-quiet' : ''}`} role="status" title={svc?.error ?? undefined}>
              {parts.join(' · ')}
            </span>
          )
        )}
      </div>
      {svc?.state === 'failed' && svc.error && <div className="cz-kiro-eng__err" role="alert">{svc.error}</div>}
      {comp.job?.state === 'failed' && comp.job.error && <div className="cz-kiro-eng__err" role="alert">{comp.job.error}</div>}
      {err && <div className="cz-kiro-eng__err" role="alert">{err}</div>}
    </div>
  );
}


type SectionKind = ClaudeKind | 'agy' | 'codex' | 'codebuddy' | 'dsh' | 'pi';

/** 暂时没装对应 CLI 时分组里的说明 */
const NOT_INSTALLED: Partial<Record<SectionKind, string>> = {
  agy: '没有安装 Antigravity CLI',
  codex: '没有安装 Codex CLI',
  codebuddy: '没有安装 CodeBuddy Code',
  dsh: '没有安装 DeepSeek Harness',
  pi: '没有安装 Pi（可在「组件」里安装）',
};

export function AccountManager(p: AccountManagerProps) {
  const { data, agyData, codexData = null, quotas, kiroBalances, now, agySwitching, codexSwitching = null, codebuddyData = null, codebuddySwitching = null, dshData = null, dshSwitching = null, piData = null, piSwitching = null, covered } = p;
  const scrimRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const { requestClose } = useMorph(panelRef, { scrimRef, restoreFocus: true });
  // 总用量面板：'all' = 从标题栏打开；账号 = 从账号行「⋯ → 用量」打开并预选该账号
  const [ledgerTarget, setLedgerTarget] = useState<LedgerTarget | 'all' | null>(null);
  const modalCovered = covered || ledgerTarget !== null;
  useFocusTrap(panelRef, !modalCovered);
  const close = () => requestClose(p.onClose);
  useDismiss(!modalCovered, panelRef, close);
  /** 正在改备注名 / 类型的行：c:<id> / t:<id> / g:<id> … */
  const [editing, setEditing] = useState<string | null>(null);
  const [mainBusy, setMainBusy] = useState<string | null>(null);
  /** 左侧选中的服务商 */
  const [sel, setSel] = useState<SectionKind>('claude');
  /** 行默认展开，这里记手动收起的行；正在确认移除的行同一时间只有一行 */
  const [closedRows, setClosedRows] = useState<ReadonlySet<string>>(() => new Set());
  const [removing, setRemoving] = useState<{ key: string; family: AccountFamily; id: string; loading: boolean; usage: AccountUsage | null } | null>(null);
  const removeSeqRef = useRef(0);

  const list = data?.list ?? [];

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

  const startRemove = (key: string, family: AccountFamily, id: string) => {
    const seq = ++removeSeqRef.current;
    setRemoving({ key, family, id, loading: true, usage: null });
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

  const removeUsageOf = (key: string): RemoveUsageState | undefined => {
    if (!removing || removing.key !== key) return undefined;
    if (removing.loading) return { loading: true, lines: [], hasRunning: false };
    if (!removing.usage) return { loading: false, lines: [], hasRunning: false };
    return {
      loading: false,
      lines: formatAccountUsageLines(removing.usage, removing.family, (id) => labelOfAccount(removing.family, id)),
      hasRunning: removing.usage.running > 0,
    };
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
    onSelect: () => setLedgerTarget(target),
  });

  const removeAct = (key: string, family: AccountFamily, id: string): RowAct => ({
    key: 'remove',
    label: '移除',
    icon: 'trash',
    danger: true,
    onSelect: () => startRemove(key, family, id),
  });

  const renameField = (initial: string, onSave: (v: string) => Promise<boolean>) => (
    <RenameField
      initial={initial}
      onCancel={() => setEditing(null)}
      onSave={async (v) => {
        const ok = await onSave(v);
        if (ok) setEditing(null);
        return ok;
      }}
    />
  );

  const fromWin = (w: QuotaWindow | null): RowSummary =>
    w ? { kind: 'pct', left: remainingOf(w), reset: fmtCountdown(w.resetsAt, now) || undefined } : { kind: 'fail' };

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
    const lastTest = rp?.lastTest ?? opts.lastTest ?? (opts.localRes ? { ok: opts.localRes.ok, ms: opts.localRes.ms, model: opts.localRes.model, error: opts.localRes.error } : undefined);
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
              {rp.lastTest?.ok && (
                <span className="cz-am-probe-ok">
                  连通 · {(rp.lastTest.ms / 1000).toFixed(1)}s{rp.lastTest.model ? ` · ${rp.lastTest.model}` : ''}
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
                <span className="is-danger" role="alert">{rp.warning || `${rpWinLabel}未固定：连续 3 次检测重置时间未固定`}</span>
              ) : lastRun ? (
                lastRun.ok ? (
                  <span className="cz-am-probe-ok">
                    {lrWinLabel}已固定{lastRun.resetsAt ? ` · 重置 ${formatProbeTime(lastRun.resetsAt, now)}` : ''}
                  </span>
                ) : (
                  <span className="is-danger" role="status">
                    {lastRun.error
                      ? (lastRun.error.includes('未固定') ? lastRun.error : `探测失败：${lastRun.error}`)
                      : '探测失败'}
                  </span>
                )
              ) : null}
              {rp?.enabled && rp.state === 'waiting' && rp.nextAt && (
                <span>下次探测 {formatProbeTime(rp.nextAt, now)}（{rpWinLabel}）</span>
              )}
              {!opts.isTesting && lastTest ? (
                lastTest.ok ? (
                  <span className="cz-am-probe-ok">
                    连通 · {(lastTest.ms / 1000).toFixed(1)}s{lastTest.model ? ` · ${lastTest.model}` : ''}
                  </span>
                ) : (!lastRun || lastRun.ok) && !(rp?.enabled && rp.state === 'warn') ? (
                  <span className="is-danger" role="status">失败：{lastTest.error || '测试失败'}</span>
                ) : null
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
    if (usable && a.delegateDefault) badges.push({ text: '委派默认', tone: 'delegate' });
    if (kind === 'kiro' && usable && a.kiro?.kirocliDelegateDefault) badges.push({ text: 'Kiro CLI 默认', tone: 'delegate' });
    if (supportsProbe && rp?.enabled && rp.state === 'warn') badges.push({ text: '探测告警', tone: 'danger', title: rp.warning });
    const issue = kiroIssue(a);
    if (issue) badges.push({ text: issue, tone: 'danger' });
    // 只有已登录、本机装了 kiro-cli、但这个账号用不了时才提示（凭据本身的问题已经由 kiroIssue 显示）
    const cliIssue = a.kiro && usable && a.kiro.kirocli === false && a.kiro.kirocliReason && a.kiro.kirocliReason !== KIROCLI_NOT_INSTALLED
      && a.kiro.credential !== 'missing' && a.kiro.credential !== 'disabled'
      ? a.kiro.kirocliReason : null;
    const apiNote = a.api ? (a.codebuddy ? apiMapNote(a.api).replace('按量计费', '用 CodeBuddy 额度') : apiMapNote(a.api)) : null;
    // 没有副标题时第二行已经显示 note，明细里不再重复
    const metaApiNote = sub ? apiNote : null;
    const proxyFailed = a.kiro?.proxy === 'failed';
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
    const summary: RowSummary = !usable ? { kind: 'none' }
      : kind === 'claude'
        ? (q.status === 'loading' ? { kind: 'loading' } : q.status === 'ok' ? fromWin(tightestWindow(claudeWindows(q.info))) : q.status === 'fail' ? { kind: 'fail' } : { kind: 'none' })
        : kind === 'kiro'
          ? (kb.status === 'loading' ? { kind: 'loading' } : kb.status === 'ok' ? fromWin(kiroWindow(kb.info)) : { kind: 'fail' })
          : { kind: 'none' };
    const quota = !usable ? null
      : kind === 'claude' ? <AccountQuota state={q} now={now} />
        : kind === 'kiro' ? <KiroQuotaView state={kb} now={now} />
          : null;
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
    const tagKey = `t:${a.id}`;
    const tag = a.apiTag ?? null;
    // Kiro / CodeBuddy 主账号的地址与 Key 由 Cosyee 托管，只能改备注与类型；普通 API 在编辑对话框里一起改
    const managed = !!a.kiro || !!a.codebuddy;
    const plan = kind === 'kiro' && planChip(a.plan)?.toLowerCase() === 'kiro' ? null : a.plan;
    const acts: (RowAct | null | 'sep')[] = [
      usable && !a.disabled && !a.delegateDefault ? delegateAct(kind, a.id, '设为委派默认') : null,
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
      a.modelMap && usable && p.onEditModelMap ? { key: 'modelmap', label: '模型映射', icon: 'transfer', onSelect: () => p.onEditModelMap?.(a) } : null,
      !a.isDefault && (!a.api || a.codebuddy) ? { key: 'rename', label: '改名', icon: 'pencil', onSelect: () => setEditing(key) } : null,
      managed && p.onSetApiTag ? { key: 'tag', label: '类型', icon: 'tag', onSelect: () => setEditing(tagKey) } : null,
      'sep',
      maxRunsAct('claude', a),
      usageAct({ backend: 'claude', account: a.id, accountName: title, brand: kind, plan }, title),
      kind === 'claude' ? { key: 'renew', label: '续期', icon: 'refresh', title: '重新授权以延长登录有效期', onSelect: () => p.onRelogin(a) } : null,
      disableAct('claude', a),
      'sep',
      removeAct(key, 'claude', a.id),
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
      ...eyeOf('claude', a.id, a, kind),
      detail: probeMeta || hasMeta || quota ? <>{probeMeta}{hasMeta && <div className="cz-am-detail__meta">{meta}</div>}{quota}</> : null,
      menu: acts.filter((x): x is RowMenuItem => x !== null),
      remove: {
        confirmText: `移除账号「${title}」？`,
        note: a.isDefault ? LOCAL_REMOVE_NOTE : a.codebuddy ? '会删除这个主代理账号；CodeBuddy 账号本身不受影响，skill、设置和会话历史是共享的' : REMOVE_NOTE[kind],
        onConfirm: (force) => p.onRemove(a, force),
      },
      tag,
      editing: editing === tagKey ? (
        <RenameField
          initial={tag ?? ''}
          ariaLabel="修改类型"
          saveLabel="保存类型"
          placeholder="类型，如 wb、kiro；留空 = 无类型"
          maxLength={16}
          listId="cz-api-tags"
          onCancel={() => setEditing(null)}
          onSave={async (v) => {
            const ok = (await p.onSetApiTag?.(a, v)) ?? false;
            if (ok) setEditing(null);
            return ok;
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
    const onRunProbe = p.onRunAgyResetProbe ? () => p.onRunAgyResetProbe?.(a) : p.onRunResetProbe ? () => p.onRunResetProbe?.('agy', a.id) : undefined;
    const onToggleProbe = p.onToggleAgyResetProbe ? (next: boolean) => p.onToggleAgyResetProbe?.(a, next) : p.onToggleResetProbe ? (next: boolean) => p.onToggleResetProbe?.('agy', a.id, next) : undefined;
    // 测试连通性走探测：发一次请求后再每分钟检测额度窗口是否固定；没有探测回调时退回单纯测试
    const onTest = onRunProbe ?? (p.onTestAgy ? () => p.onTestAgy?.(a) : p.onTestAccount ? () => p.onTestAccount?.('agy', a.id) : undefined);
    const badges: RowBadge[] = [];
    if (!off && a.delegateDefault) badges.push({ text: '委派默认', tone: 'delegate' });
    if (!off && rp?.enabled && rp.state === 'warn') {
      badges.push({ text: '探测告警', tone: 'danger', title: rp.warning });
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
      { key: 'rename', label: '改名', icon: 'pencil', onSelect: () => setEditing(key) },
      'sep',
      maxRunsAct('agy', a),
      usageAct({ backend: 'agy', account: a.id, accountName: title, brand: 'agy', plan: a.plan }, title),
      disableAct('agy', a),
      'sep',
      removeAct(key, 'agy', a.id),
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
      remove: { confirmText: `移除账号「${title}」？`, note: REMOVE_NOTE.agy, onConfirm: (force) => p.onRemoveAgy(a, force) },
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
    const supportsProbe = usable && !apiKeyMode;
    const rp = supportsProbe ? a.resetProbe : undefined;
    const isProbing = rp?.state === 'sending' || rp?.state === 'checking';
    const isTesting = !!p.accountTesting?.[`codex:${a.id}`];
    const localRes = p.accountTestResults?.[`codex:${a.id}`];
    const ws = !off && a.authMode !== 'apiKey' && a.quota ? codexWindows(a.quota) : [];
    const key = `x:${a.id}`;
    const badges: RowBadge[] = [];
    if (!off && a.delegateDefault) badges.push({ text: '委派默认', tone: 'delegate' });
    if (supportsProbe && rp?.enabled && rp.state === 'warn') badges.push({ text: '探测告警', tone: 'danger', title: rp.warning });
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
      !a.isDefault ? { key: 'rename', label: '改名', icon: 'pencil', onSelect: () => setEditing(key) } : null,
      'sep',
      maxRunsAct('codex', a),
      usageAct({ backend: 'codex', account: a.id, accountName: title, brand: 'codex', plan }, title),
      disableAct('codex', a),
      'sep',
      removeAct(key, 'codex', a.id),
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
      remove: { confirmText: `移除账号「${title}」？`, note: a.isDefault ? LOCAL_REMOVE_NOTE : REMOVE_NOTE.codex, onConfirm: (force) => p.onRemoveCodex?.(a, force) },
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
    const asMain = !!p.data?.list.some((c) => c.codebuddy?.accountId === a.id);
    const w = creditBriefWindow(a.credits) ?? tightestWindow(codebuddyWindows(a.quota ?? [], now));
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
      { key: 'rename', label: '改名', icon: 'pencil', onSelect: () => setEditing(key) },
      'sep',
      maxRunsAct('codebuddy', a),
      usageAct({ backend: 'codebuddy', account: a.id, accountName: title, brand: 'codebuddy', plan: a.plan }, title),
      disableAct('codebuddy', a),
      'sep',
      removeAct(key, 'codebuddy', a.id),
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
      remove: { confirmText: `移除账号「${title}」？`, note: REMOVE_NOTE.codebuddy, onConfirm: (force) => p.onRemoveCodeBuddy?.(a, force) },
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
      { key: 'rename', label: '改名', icon: 'pencil', onSelect: () => setEditing(key) },
      'sep',
      maxRunsAct('dsh', a),
      usageAct({ backend: 'dsh', account: a.id, accountName: title, brand: 'dsh', plan: a.plan }, title),
      disableAct('dsh', a),
      'sep',
      removeAct(key, 'dsh', a.id),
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
      remove: { confirmText: `移除账号「${title}」？`, note: REMOVE_NOTE.dsh, onConfirm: (force) => p.onRemoveDsh?.(a, force) },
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
      !off ? { key: 'relogin', label: a.authType === 'oauth' ? '重新登录' : '更换 Key', icon: a.authType === 'oauth' ? 'refresh' : 'key', onSelect: () => p.onReloginPi?.(a) } : null,
      { key: 'rename', label: '改名', icon: 'pencil', onSelect: () => setEditing(key) },
      'sep',
      maxRunsAct('pi', a),
      usageAct({ backend: 'pi', account: a.id, accountName: title, brand: 'pi', plan }, title),
      disableAct('pi', a),
      'sep',
      removeAct(key, 'pi', a.id),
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
      remove: { confirmText: `移除账号「${title}」？`, note: REMOVE_NOTE.pi, onConfirm: (force) => p.onRemovePi?.(a, force) },
      editing: editing === key ? renameField(a.label, (v) => p.onRenamePi?.(a, v) ?? Promise.resolve(false)) : undefined,
    };
  };

  /** 每个服务商：账号行、是否已装 / 已读到数据、重复账号提示 */
  const viewOf = (s: (typeof SECTIONS)[number]): { ready: boolean; installed: boolean; rows: RowModel[]; dup: ReactNode } => {
    switch (s.kind) {
      case 'agy':
        return { ready: agyData !== null, installed: !!agyData?.installed, rows: (agyData?.list ?? []).map(agyRow), dup: agyData?.installed ? <DuplicateNote count={agyData.duplicates ?? 0} onClean={p.onDedupeAgy} /> : null };
      case 'codex':
        return { ready: codexData !== null, installed: !!codexData?.installed, rows: (codexData?.list ?? []).map(codexRow), dup: codexData?.installed && p.onDedupeCodex ? <DuplicateNote count={codexData.duplicates ?? 0} onClean={p.onDedupeCodex} /> : null };
      case 'codebuddy':
        return { ready: codebuddyData !== null, installed: !!codebuddyData?.installed, rows: (codebuddyData?.list ?? []).map(codebuddyRow), dup: codebuddyData?.installed && p.onDedupeCodeBuddy ? <DuplicateNote count={codebuddyData.duplicates ?? 0} onClean={p.onDedupeCodeBuddy} /> : null };
      case 'dsh':
        return { ready: dshData !== null, installed: !!dshData?.installed, rows: (dshData?.list ?? []).map(dshRow), dup: dshData?.installed && p.onDedupeDsh ? <DuplicateNote count={dshData.duplicates ?? 0} onClean={p.onDedupeDsh} /> : null };
      case 'pi':
        return { ready: piData !== null, installed: !!piData?.installed, rows: (piData?.list ?? []).map(piRow), dup: piData?.installed && p.onDedupePi ? <DuplicateNote count={piData.duplicates ?? 0} onClean={p.onDedupePi} /> : null };
      default: {
        if (data === null) return { ready: false, installed: true, rows: [], dup: null };
        const rows = list.filter((a) => claudeKind(a) === s.kind).map(claudeRow);
        return { ready: true, installed: true, rows, dup: <DuplicateNote count={dupCount(data, s.kind)} onClean={p.onDedupe} /> };
      }
    }
  };

  const views = SECTIONS.map((s) => ({ s, v: viewOf(s) }));
  const avail = views.filter((x) => x.v.ready);
  const cur = avail.find((x) => x.s.kind === sel) ?? avail[0];

  const renderRows = (rows: RowModel[]) => rows.map((m) => (
    <AccountRow
      key={m.key}
      model={m}
      open={!closedRows.has(m.key)}
      onToggle={() => setClosedRows((s) => {
        const next = new Set(s);
        if (!next.delete(m.key)) next.add(m.key);
        return next;
      })}
      removing={removing?.key === m.key}
      removeUsage={removeUsageOf(m.key)}
      onCancelRemove={cancelRemove}
    />
  ));

  const renderMain = ({ s, v }: { s: (typeof SECTIONS)[number]; v: ReturnType<typeof viewOf> }) => {
    // 停用的账号看板不显示，不计入「在额度面板」
    const onBoard = v.rows.filter((r) => r.hasQuota && r.shown && !r.disabled).length;
    // API 与 Kiro 账号都有类型标签：按标签分小组，组头可编辑组模型映射
    const tagged = s.kind === 'api' || s.kind === 'kiro';
    return (
      <section key={s.kind} id={`cz-am-panel-${s.kind}`} className="cz-am-main" role="tabpanel" aria-label={s.title}>
        <div className="cz-am-main__head">
          <h3 className="cz-am-main__title"><BrandIcon kind={s.kind} size={16} />{s.title}</h3>
          {v.installed && (
            <span className="cz-am-main__count">{v.rows.length} 个 · {onBoard} 个在额度面板</span>
          )}
          {v.installed && (
            <span className="cz-am-tip" title={s.tip} aria-label={s.tip} tabIndex={0}><Icon name="info" size={13} /></span>
          )}
          {v.installed && (
            <div className="cz-am-head-acts">
              <Button size="sm" onClick={() => p.onAdd(s.dialog)}>
                <Icon name="plus" size={13} />{s.add}
              </Button>
            </div>
          )}
        </div>
        {!v.installed && <div className="cz-am-empty">{NOT_INSTALLED[s.kind]}</div>}
        {s.kind === 'kiro' && (
          <div className="cz-am-engines">
            <KiroEngineNote version={p.version} />
            <KiroEngineNote version={p.version} id="kirocli" label="Kiro CLI" idle="已登录的 Kiro 账号可直接用作子代理" />
          </div>
        )}
        {v.installed && v.rows.length === 0 && <div className="cz-am-empty">{s.empty}</div>}
        {v.installed && v.rows.length > 0 && (
          tagged && data && v.rows.some((r) => r.tag)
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
          <div ref={panelRef} className="cz-acct-mgr cz-am cz-modal" role="dialog" aria-modal="true" aria-label="管理账号">
            <div className="cz-acct-mgr__head">
              <h2 className="cz-acct-mgr__title">管理账号</h2>
              <button
                type="button"
                className="cz-acct-mgr__btn cz-acct-mgr__btn--ico cz-acct-mgr__usage"
                aria-label="查看全部账号的总用量"
                title="全部后端、账号的请求次数、token 与花费"
                onClick={() => setLedgerTarget('all')}
              >
                <Icon name="chart" size={11} />
                总用量
              </button>
              <button type="button" className="cz-acct-mgr__x" aria-label="关闭" title="关闭" onClick={close}>
                <Icon name="close" size={14} />
              </button>
            </div>
            {p.notice}
            {data === null && !p.error && <div className="cz-am-empty">正在读取…</div>}
            <div className="cz-am-body">
              <nav className="cz-am-nav" role="tablist" aria-label="服务商" aria-orientation="vertical">
                {avail.map(({ s, v }) => {
                  const bad = v.rows.filter((r) => r.problem).length;
                  return (
                    <button
                      key={s.kind}
                      type="button"
                      role="tab"
                      className={`cz-am-nav__item${cur?.s.kind === s.kind ? ' is-on' : ''}`}
                      aria-selected={cur?.s.kind === s.kind}
                      aria-controls={`cz-am-panel-${s.kind}`}
                      onClick={() => setSel(s.kind)}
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
