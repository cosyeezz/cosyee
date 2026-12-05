// 管理账号：居中对话框，按 Claude 订阅 / API / Kiro / Antigravity 分组，用卡片列出全部账号（包括没登录、登录已失效的）。
// 卡片上有全部信息（日期、全部额度和重置时间、主机名 / 邮箱、执行中的委派数）和操作（切换、重新登录、编辑、改名、移除）。
// 每组标题右侧的按钮直接添加这一类账号。Kiro 组下面是 kiro.rs 引擎的版本与更新入口。
// 状态和接口调用都在 AccountMenu 里，这里只负责展示和回调；kiro.rs 引擎状态自己读。
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { KIROCLI_NOT_INSTALLED } from '@cosyee/shared';
import type { AccountDedupeResult, AccountEntry, ApiModelMap, AccountFamily, AccountList, AgyAccountEntry, AgyAccountList, CodeBuddyAccountEntry, CodeBuddyAccountList, CodexAccountEntry, CodexAccountList, ComponentStatus, DelegateAccountGroup, DshAccountEntry, DshAccountList, PiAccountEntry, PiAccountList } from '@cosyee/shared';
import { api } from '../../core/api';
import { BrandIcon } from '../icons/BrandIcon';
import { Icon } from '../icons/Icon';
import type { LedgerTarget } from '../ledger/LedgerPanel';
import { UsageOverview } from '../ledger/UsageOverview';
import { useMorph } from '../motion/morph';
import { loginExpiry, subscriptionEstimate } from '../usage/format';
import { ConfirmActionButton } from './ActionButtons';
import { AccountQuota, AgyQuotaView, CodeBuddyQuotaView, CodexQuotaView, codexWindows, DshQuotaView, KiroQuotaView, type KiroBalanceState, type QuotaState } from './AccountQuota';
import {
  agyRemoveBlock, agyTitle, apiHost, apiMapNote, claudeKind, claudeRemoveBlock, claudeUsable, isApiAccess,
  codebuddyRemoveBlock, codebuddyTitle, codexPlan, codexRemoveBlock, codexTitle, dshRemoveBlock, dshTitle, DuplicateNote, entryTitle, piPlan, piRemoveBlock, piTitle, kiroIssue, msg, PlanChip, planChip, type ClaudeKind,
} from './accountParts';
import { useDismiss } from './useDismiss';
import { useFocusTrap } from './useFocusTrap';

/** 某一类账号的重复条目数；旧服务端没有分类时全部算在订阅账号上 */
function dupCount(data: AccountList, kind: ClaudeKind): number {
  if (data.duplicateKinds) return data.duplicateKinds[kind] ?? 0;
  return kind === 'claude' ? data.duplicates ?? 0 : 0;
}

/** API 分区按类型标签分组：有标签的按首次出现的顺序，无标签的放最后 */
function apiTagGroups(rows: AccountEntry[]): { tag: string | null; items: AccountEntry[] }[] {
  const map = new Map<string | null, AccountEntry[]>();
  for (const a of rows) {
    const k = a.apiTag ?? null;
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
  switching: string | null;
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
  onSwitch: (a: AccountEntry) => void;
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
  onRemove: (a: AccountEntry) => void;
  onDedupe: () => Promise<AccountDedupeResult>;
  onSwitchAgy: (a: AgyAccountEntry) => void;
  onReloginAgy: (a: AgyAccountEntry) => void;
  onRenameAgy: (a: AgyAccountEntry, label: string) => Promise<boolean>;
  onRemoveAgy: (a: AgyAccountEntry) => void;
  onDedupeAgy: () => Promise<AccountDedupeResult>;
  onSwitchCodex?: (a: CodexAccountEntry) => void;
  onReloginCodex?: (a: CodexAccountEntry) => void;
  onRenameCodex?: (a: CodexAccountEntry, label: string) => Promise<boolean>;
  onRemoveCodex?: (a: CodexAccountEntry) => void;
  onDedupeCodex?: () => Promise<AccountDedupeResult>;
  onSwitchCodeBuddy?: (a: CodeBuddyAccountEntry) => void;
  onReloginCodeBuddy?: (a: CodeBuddyAccountEntry) => void;
  onRenameCodeBuddy?: (a: CodeBuddyAccountEntry, label: string) => Promise<boolean>;
  /** 用这个 CodeBuddy 账号生成主代理账号 */
  onUseCodeBuddyMain?: (a: CodeBuddyAccountEntry) => Promise<void>;
  onRemoveCodeBuddy?: (a: CodeBuddyAccountEntry) => void;
  onDedupeCodeBuddy?: () => Promise<AccountDedupeResult>;
  onSwitchDsh?: (a: DshAccountEntry) => void;
  onReloginDsh?: (a: DshAccountEntry) => void;
  onRenameDsh?: (a: DshAccountEntry, label: string) => Promise<boolean>;
  onRemoveDsh?: (a: DshAccountEntry) => void;
  onDedupeDsh?: () => Promise<AccountDedupeResult>;
  onSwitchPi?: (a: PiAccountEntry) => void;
  onReloginPi?: (a: PiAccountEntry) => void;
  onRenamePi?: (a: PiAccountEntry, label: string) => Promise<boolean>;
  onRemovePi?: (a: PiAccountEntry) => void;
  onDedupePi?: () => Promise<AccountDedupeResult>;
  /** 正在设置默认委派账号的 key（`${group}:${accountId}`） */
  delegateDefaultBusy?: string | null;
  /** 停用 / 启用账号 */
  onSetDisabled?: (family: AccountFamily, id: string, disabled: boolean) => void;
  /** 正在停用 / 启用的账号 key（`${family}:${id}`） */
  disabledBusy?: string | null;
  onSetDelegateDefault?: (group: DelegateAccountGroup, accountId: string | null) => void;
}

const SECTIONS: { kind: ClaudeKind | 'agy' | 'codex' | 'codebuddy' | 'dsh' | 'pi'; title: string; tip: string; add: string; dialog: AddDialogKind; empty: string }[] = [
  { kind: 'claude', title: 'Claude 订阅', tip: 'claude.ai 订阅账号', add: '用 claude.ai 登录', dialog: 'login', empty: '还没有 Claude 订阅账号' },
  { kind: 'api', title: 'API', tip: 'API 接入账号：API Key、Kiro、CodeBuddy 主账号；类型标签用于主会话同类型自动换号分组', add: '添加 API 账号', dialog: 'api', empty: '还没有 API 账号' },
  { kind: 'agy', title: 'Antigravity', tip: '委派任务用的账号：新的委派使用选中的账号，已有的委派继续用原来的账号', add: '登录 Antigravity', dialog: 'agy', empty: '' },
  { kind: 'codex', title: 'Codex', tip: '委派任务用的 OpenAI Codex 账号：新的委派使用选中的账号，已有的委派继续用原来的账号', add: '登录 Codex', dialog: 'codex', empty: '' },
  { kind: 'codebuddy', title: 'CodeBuddy', tip: '委派任务用的腾讯 CodeBuddy Code 账号：新的委派使用选中的账号，已有的委派继续用原来的账号', add: '添加 CodeBuddy', dialog: 'codebuddy', empty: '' },
  { kind: 'dsh', title: 'DeepSeek', tip: '委派任务用的 DeepSeek Harness 账号：新的委派使用选中的账号，已有的委派继续用原来的账号', add: '添加 DeepSeek', dialog: 'dsh', empty: '' },
  { kind: 'pi', title: 'Pi', tip: '委派任务用的 Pi Agent 账号：每个账号是一个模型提供方的订阅或 API Key；新的委派使用选中的账号', add: '添加 Pi 账号', dialog: 'pi', empty: '' },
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

interface CardProps {
  title: string;
  plan?: string | null;
  /** 红色问题标签（Kiro 额度用完 / 已停用） */
  issue?: string | null;
  sub?: string;
  active: boolean;
  /** 用户在 Cosyee 里停用了：整体变淡，徽标显示「已停用」，不显示委派默认 */
  disabled?: boolean;
  /** 不能直接使用（没登录 / 登录已失效） */
  off: boolean;
  badge?: { text: string; danger?: boolean } | null;
  /** 委派默认徽标（如「委派默认」「Kiro CLI 默认」） */
  delegateBadges?: string[];
  /** API 接入账号的类型标签（wb / kiro 等） */
  tag?: string | null;
  meta?: ReactNode;
  quota?: ReactNode;
  /** 改备注名时替换名字那一块 */
  editing?: ReactNode;
  children: ReactNode;
}

function Card({ title, plan, issue, sub, active, disabled, off, badge: rawBadge, delegateBadges: rawDelegateBadges, tag, meta, quota, editing, children }: CardProps) {
  const badge = disabled && !rawBadge?.danger ? { text: '已停用' } : rawBadge;
  const delegateBadges = disabled ? undefined : rawDelegateBadges;
  const hasBadges = !!(badge || issue || tag || (delegateBadges && delegateBadges.length > 0));
  return (
    <div className={`cz-acct-card${active ? ' is-active' : ''}${off ? ' is-off' : ''}${disabled ? ' is-disabled' : ''}`} aria-current={active ? 'true' : undefined}>
      <div className="cz-acct-card__top">
        {editing ?? (
          <div className="cz-acct-card__head">
            <div className="cz-acct-card__name">
              <b title={title}>{title}</b>
              <PlanChip plan={plan} />
            </div>
            {sub && <div className="cz-acct-card__sub" title={sub}>{sub}</div>}
          </div>
        )}
        {/* 右上角的状态徽标：问题标签放最后，同一组卡片里都贴着右边 */}
        {!editing && hasBadges && (
          <span className="cz-acct-card__badges">
            {badge && <span className={`cz-acct-card__badge${badge.danger ? ' is-danger' : ''}`}>{badge.text}</span>}
            {tag && <span className="cz-acct-card__badge" title="类型：主会话自动换号时只在同类型账号间切换">{tag}</span>}
            {delegateBadges?.map((text) => (
              <span key={text} className="cz-acct-card__badge is-delegate">{text}</span>
            ))}
            {issue && <span className="cz-acct-card__badge is-danger">{issue}</span>}
          </span>
        )}
      </div>
      {meta && <div className="cz-acct-card__meta">{meta}</div>}
      {quota}
      <div className="cz-acct-card__acts">{children}</div>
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

export function AccountManager(p: AccountManagerProps) {
  const { data, agyData, codexData = null, quotas, kiroBalances, now, switching, agySwitching, codexSwitching = null, codebuddyData = null, codebuddySwitching = null, dshData = null, dshSwitching = null, piData = null, piSwitching = null, covered } = p;
  const scrimRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const { requestClose } = useMorph(panelRef, { scrimRef, restoreFocus: true });
  /** 总用量面板的打开方式（标题栏 = 全部；账号卡「用量」= 预选该账号） */
  // 总用量面板：'all' = 从标题栏打开；账号 = 从账号卡「用量」打开并预选该账号
  const [ledgerTarget, setLedgerTarget] = useState<LedgerTarget | 'all' | null>(null);
  const modalCovered = covered || ledgerTarget !== null;
  useFocusTrap(panelRef, !modalCovered);
  const close = () => requestClose(p.onClose);
  useDismiss(!modalCovered, panelRef, close);
  /** 正在改备注名的卡片：c:<id> 或 g:<id> */
  const [editing, setEditing] = useState<string | null>(null);
  const [mainBusy, setMainBusy] = useState<string | null>(null);

  const list = data?.list ?? [];
  const hasKiro = list.some((a) => !!a.kiro);

  const delegateBtn = (group: DelegateAccountGroup, accountId: string, label: string) => {
    if (!p.onSetDelegateDefault) return null;
    const busyKey = `${group}:${accountId}`;
    return (
      <button
        type="button"
        className="cz-acct-mgr__btn"
        disabled={p.delegateDefaultBusy != null}
        onClick={() => p.onSetDelegateDefault?.(group, accountId)}
      >
        {p.delegateDefaultBusy === busyKey ? '设置中…' : label}
      </button>
    );
  };

  const disableBtn = (family: AccountFamily, a: { id: string; active: boolean; disabled?: boolean }) => {
    if (!p.onSetDisabled) return null;
    const busyKey = `${family}:${a.id}`;
    const busy = p.disabledBusy === busyKey;
    const off = !!a.disabled;
    const blocked = !off && a.active;
    return (
      <button
        type="button"
        className={`cz-acct-mgr__btn${off ? ' is-primary' : ''}`}
        disabled={p.disabledBusy != null || blocked}
        title={blocked ? '当前账号不能停用，先切换到其他账号' : off ? '启用后可在 Cosyee 里选用' : '停用后保持登录与刷新，但不出现在可选列表'}
        onClick={() => p.onSetDisabled?.(family, a.id, !off)}
      >
        {busy ? (off ? '启用中…' : '停用中…') : off ? '启用' : '停用'}
      </button>
    );
  };

  const claudeCard = (a: AccountEntry) => {
    const kind = claudeKind(a);
    const title = entryTitle(a);
    const usable = claudeUsable(a, now);
    const sub = [
      a.label && a.label !== title ? a.label : null,
      a.api && !a.codebuddy && apiHost(a.api.baseUrl) !== title ? apiHost(a.api.baseUrl) : null,
      a.codebuddy ? '经本机 CodeBuddy 网关' : null,
      a.codebuddy && !a.codebuddy.loggedIn ? 'CodeBuddy 账号未登录' : null,
      a.kiro?.email && a.kiro.email !== title ? a.kiro.email : null,
    ].filter(Boolean).join(' · ');
    const subEst = kind === 'claude' && a.loggedIn && a.plan ? subscriptionEstimate(a.subscribedAt, now) : null;
    const exp = kind === 'claude' && a.loggedIn ? loginExpiry(a.loginExpiresAt, now) : null;
    const badge = !a.loggedIn ? { text: '需要登录', danger: true }
      : !usable ? { text: '登录已失效', danger: true }
        : a.active ? { text: '当前' } : null;
    const delegateBadges: string[] = [];
    if (usable && a.delegateDefault) delegateBadges.push('委派默认');
    if (kind === 'kiro' && usable && a.kiro?.kirocliDelegateDefault) delegateBadges.push('Kiro CLI 默认');
    // 只有已登录、本机装了 kiro-cli、但这个账号用不了时才提示（凭据本身的问题已经由 kiroIssue 显示）
    const cliIssue = a.kiro && usable && a.kiro.kirocli === false && a.kiro.kirocliReason && a.kiro.kirocliReason !== KIROCLI_NOT_INSTALLED
      && a.kiro.credential !== 'missing' && a.kiro.credential !== 'disabled'
      ? a.kiro.kirocliReason : null;
    const meta = (
      <>
        {subEst && <span title={subEst.title}>{subEst.text}</span>}
        {exp && exp.tone !== 'danger' && <span className={exp.tone === 'warn' ? 'is-warn' : undefined}>{exp.text}</span>}
        {a.api && <span>{a.codebuddy ? apiMapNote(a.api).replace('按量计费', '用 CodeBuddy 额度') : apiMapNote(a.api)}</span>}
        {a.kiro?.proxy === 'failed' && <span className="is-danger" role="status">代理异常：{a.kiro.error ?? '启动失败'}</span>}
        {cliIssue && <span className="is-warn" title="这个 Kiro 账号暂时不能用作 Kiro CLI 子代理">Kiro CLI 不可用：{cliIssue}</span>}
      </>
    );
    const hasMeta = !!(subEst || (exp && exp.tone !== 'danger') || a.api || a.kiro?.proxy === 'failed' || cliIssue);
    const quota = !usable ? null
      : kind === 'claude' ? <AccountQuota state={quotas[a.id] ?? { status: 'loading' }} now={now} />
        : kind === 'kiro' ? <KiroQuotaView state={kiroBalances[a.id] ?? { status: 'loading' }} now={now} />
          : null;
    const removeBlock = claudeRemoveBlock(a);
    const key = `c:${a.id}`;
    const tagKey = `t:${a.id}`;
    const tag = a.apiTag ?? null;
    // Kiro / CodeBuddy 主账号的地址与 Key 由 Cosyee 托管，只能改备注与类型；普通 API 在编辑对话框里一起改
    const managed = !!a.kiro || !!a.codebuddy;
    return (
      <Card
        key={a.id}
        title={title}
        plan={kind === 'kiro' && planChip(a.plan)?.toLowerCase() === 'kiro' ? null : a.plan}
        issue={kiroIssue(a)}
        sub={sub}
        active={a.active}
        disabled={a.disabled}
        off={!usable}
        badge={badge}
        delegateBadges={delegateBadges}
        tag={tag}
        meta={hasMeta ? meta : null}
        quota={quota}
        editing={editing === tagKey ? (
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
        ) : editing === key ? (
          <RenameField
            initial={a.label}
            onCancel={() => setEditing(null)}
            onSave={async (v) => {
              const ok = await p.onRename(a, v);
              if (ok) setEditing(null);
              return ok;
            }}
          />
        ) : null}
      >
        {!usable ? (
          kind !== 'api' && <button type="button" className="cz-acct-mgr__btn is-primary" onClick={() => p.onRelogin(a)}>重新登录</button>
        ) : !a.active && !a.disabled && (
          <button type="button" className="cz-acct-mgr__btn" disabled={switching !== null} onClick={() => p.onSwitch(a)}>
            {switching === a.id ? '切换中…' : '切换'}
          </button>
        )}
        {usable && !a.disabled && !a.delegateDefault && delegateBtn(kind, a.id, '设为委派默认')}
        {kind === 'kiro' && usable && a.kiro?.kirocli === true && !a.disabled && !a.kiro?.kirocliDelegateDefault && delegateBtn('kirocli', a.id, '设为 Kiro CLI 默认')}
        {a.api && !a.codebuddy && <button type="button" className="cz-acct-mgr__btn" onClick={() => p.onEditApi(a)}>编辑</button>}
        {kind === 'kiro' && usable && <button type="button" className="cz-acct-mgr__btn" onClick={() => p.onRelogin(a)}>重新登录</button>}
        {a.modelMap && usable && p.onEditModelMap && (
          <button type="button" className="cz-acct-mgr__btn" onClick={() => p.onEditModelMap?.(a)}>模型映射</button>
        )}
        {!a.isDefault && (!a.api || a.codebuddy) && <button type="button" className="cz-acct-mgr__btn" onClick={() => setEditing(key)}>改名</button>}
        {managed && p.onSetApiTag && <button type="button" className="cz-acct-mgr__btn" onClick={() => setEditing(tagKey)}>类型</button>}
        {disableBtn('claude', a)}
        <button
          type="button"
          className="cz-acct-mgr__btn cz-acct-mgr__btn--ico"
          aria-label={`查看「${title}」用量`}
          title="查看用量"
          onClick={() => setLedgerTarget({
            backend: 'claude',
            account: a.id,
            accountName: title,
            brand: kind,
            plan: kind === 'kiro' && planChip(a.plan)?.toLowerCase() === 'kiro' ? null : a.plan,
          })}
        >
          <Icon name="chart" size={11} />
          用量
        </button>
        <ConfirmActionButton
          icon="trash"
          text="移除"
          className="cz-acct-mgr__btn is-danger"
          label={`移除账号「${title}」`}
          confirmText={`移除账号「${title}」？`}
          note={a.codebuddy ? '会删除这个主代理账号；CodeBuddy 账号本身不受影响，skill、设置和会话历史是共享的' : REMOVE_NOTE[kind]}
          confirmLabel="移除"
          disabled={removeBlock !== null}
          disabledTitle={removeBlock ?? undefined}
          onConfirm={() => p.onRemove(a)}
        />
      </Card>
    );
  };

  const agyCard = (a: AgyAccountEntry) => {
    const title = agyTitle(a);
    const off = a.loggedIn === false;
    const sub = [
      a.running > 0 ? `${a.running} 个委派执行中` : null,
      a.email && a.email !== title ? a.email : null,
    ].filter(Boolean).join(' · ');
    const badge = off ? { text: '需要登录', danger: true } : a.active ? { text: '当前' } : null;
    const removeBlock = agyRemoveBlock(a);
    const key = `g:${a.id}`;
    return (
      <Card
        key={a.id}
        title={title}
        plan={a.plan}
        sub={sub}
        active={a.active}
        disabled={a.disabled}
        off={off}
        badge={badge}
        delegateBadges={!off && a.delegateDefault ? ['委派默认'] : undefined}
        quota={!off && a.quota && (a.quota.groups ?? []).length > 0 ? <AgyQuotaView quota={a.quota} now={now} showUpdated /> : null}
        editing={editing === key ? (
          <RenameField
            initial={a.label}
            onCancel={() => setEditing(null)}
            onSave={async (v) => {
              const ok = await p.onRenameAgy(a, v);
              if (ok) setEditing(null);
              return ok;
            }}
          />
        ) : null}
      >
        {off ? (
          <button type="button" className="cz-acct-mgr__btn is-primary" onClick={() => p.onReloginAgy(a)}>重新登录</button>
        ) : !a.active && !a.disabled && (
          <button type="button" className="cz-acct-mgr__btn" disabled={agySwitching !== null} onClick={() => p.onSwitchAgy(a)}>
            {agySwitching === a.id ? '切换中…' : '切换'}
          </button>
        )}
        {!off && a.loggedIn === true && !a.disabled && !a.delegateDefault && delegateBtn('agy', a.id, '设为委派默认')}
        <button type="button" className="cz-acct-mgr__btn" onClick={() => setEditing(key)}>改名</button>
        {disableBtn('agy', a)}
        <button
          type="button"
          className="cz-acct-mgr__btn cz-acct-mgr__btn--ico"
          aria-label={`查看「${title}」用量`}
          title="查看用量"
          onClick={() => setLedgerTarget({
            backend: 'agy',
            account: a.id,
            accountName: title,
            brand: 'agy',
            plan: a.plan,
          })}
        >
          <Icon name="chart" size={11} />
          用量
        </button>
        <ConfirmActionButton
          icon="trash"
          text="移除"
          className="cz-acct-mgr__btn is-danger"
          label={`移除账号「${title}」`}
          confirmText={`移除账号「${title}」？`}
          note={REMOVE_NOTE.agy}
          confirmLabel="移除"
          disabled={removeBlock !== null}
          disabledTitle={removeBlock ?? undefined}
          onConfirm={() => p.onRemoveAgy(a)}
        />
      </Card>
    );
  };

  const codexCard = (a: CodexAccountEntry) => {
    const title = codexTitle(a);
    const plan = codexPlan(a);
    const off = a.loggedIn === false;
    const sub = [
      a.running > 0 ? `${a.running} 个委派执行中` : null,
      a.email && a.email !== title ? a.email : null,
      a.loggedIn === null ? '正在检测…' : null,
    ].filter(Boolean).join(' · ');
    const badge = off ? { text: '需要登录', danger: true } : a.active ? { text: '当前' } : null;
    const meta = !off && a.authMode === 'apiKey' ? <span>按量计费（API Key）</span> : null;
    const quota = !off && a.authMode !== 'apiKey' && a.quota && codexWindows(a.quota).length > 0
      ? <CodexQuotaView quota={a.quota} now={now} />
      : null;
    const removeBlock = codexRemoveBlock(a);
    const key = `x:${a.id}`;
    return (
      <Card
        key={a.id}
        title={title}
        plan={plan}
        sub={sub}
        active={a.active}
        disabled={a.disabled}
        off={off}
        badge={badge}
        delegateBadges={!off && a.delegateDefault ? ['委派默认'] : undefined}
        meta={meta}
        quota={quota}
        editing={editing === key ? (
          <RenameField
            initial={a.label}
            onCancel={() => setEditing(null)}
            onSave={async (v) => {
              const ok = await (p.onRenameCodex?.(a, v) ?? Promise.resolve(false));
              if (ok) setEditing(null);
              return ok;
            }}
          />
        ) : null}
      >
        {off ? (
          <button type="button" className="cz-acct-mgr__btn is-primary" onClick={() => p.onReloginCodex?.(a)}>重新登录</button>
        ) : !a.active && !a.disabled && a.loggedIn === true && (
          <button type="button" className="cz-acct-mgr__btn" disabled={codexSwitching !== null} onClick={() => p.onSwitchCodex?.(a)}>
            {codexSwitching === a.id ? '切换中…' : '切换'}
          </button>
        )}
        {!off && a.loggedIn === true && !a.disabled && !a.delegateDefault && delegateBtn('codex', a.id, '设为委派默认')}
        {!a.isDefault && <button type="button" className="cz-acct-mgr__btn" onClick={() => setEditing(key)}>改名</button>}
        {disableBtn('codex', a)}
        <button
          type="button"
          className="cz-acct-mgr__btn cz-acct-mgr__btn--ico"
          aria-label={`查看「${title}」用量`}
          title="查看用量"
          onClick={() => setLedgerTarget({
            backend: 'codex',
            account: a.id,
            accountName: title,
            brand: 'codex',
            plan,
          })}
        >
          <Icon name="chart" size={11} />
          用量
        </button>
        <ConfirmActionButton
          icon="trash"
          text="移除"
          className="cz-acct-mgr__btn is-danger"
          label={`移除账号「${title}」`}
          confirmText={`移除账号「${title}」？`}
          note={REMOVE_NOTE.codex}
          confirmLabel="移除"
          disabled={removeBlock !== null}
          disabledTitle={removeBlock ?? undefined}
          onConfirm={() => p.onRemoveCodex?.(a)}
        />
      </Card>
    );
  };

  const codebuddyCard = (a: CodeBuddyAccountEntry) => {
    const title = codebuddyTitle(a);
    const off = a.loggedIn === false;
    const sub = [
      a.running > 0 ? `${a.running} 个委派执行中` : null,
      a.nickname && a.nickname !== title ? a.nickname : null,
      a.source === 'importLocal' ? '复制本机登录' : null,
      a.loggedIn === null ? '正在检测…' : null,
    ].filter(Boolean).join(' · ');
    const badge = off ? { text: '需要登录', danger: true } : a.active ? { text: '当前' } : null;
    const quota = off ? null : <CodeBuddyQuotaView quota={a.quota} credits={a.credits} now={now} />;
    const removeBlock = codebuddyRemoveBlock(a);
    const key = `b:${a.id}`;
    const asMain = !!p.data?.list.some((c) => c.codebuddy?.accountId === a.id);
    return (
      <Card
        key={a.id}
        title={title}
        plan={a.plan}
        sub={sub}
        active={a.active}
        disabled={a.disabled}
        off={off}
        badge={badge}
        delegateBadges={[...(!off && a.delegateDefault ? ['委派默认'] : []), ...(asMain ? ['主代理'] : [])]}
        meta={null}
        quota={quota}
        editing={editing === key ? (
          <RenameField
            initial={a.label}
            onCancel={() => setEditing(null)}
            onSave={async (v) => {
              const ok = await (p.onRenameCodeBuddy?.(a, v) ?? Promise.resolve(false));
              if (ok) setEditing(null);
              return ok;
            }}
          />
        ) : null}
      >
        {off ? (
          <button type="button" className="cz-acct-mgr__btn is-primary" onClick={() => p.onReloginCodeBuddy?.(a)}>重新登录</button>
        ) : !a.active && !a.disabled && a.loggedIn === true && (
          <button type="button" className="cz-acct-mgr__btn" disabled={codebuddySwitching !== null} onClick={() => p.onSwitchCodeBuddy?.(a)}>
            {codebuddySwitching === a.id ? '切换中…' : '切换'}
          </button>
        )}
        {!off && a.loggedIn === true && !a.disabled && !a.delegateDefault && delegateBtn('codebuddy', a.id, '设为委派默认')}
        {!off && a.loggedIn === true && !asMain && p.onUseCodeBuddyMain && (
          <button
            type="button"
            className="cz-acct-mgr__btn"
            title="在 Claude 账号里加一个走这个 CodeBuddy 账号的主代理账号，切换过去后主会话就用 CodeBuddy 模型"
            disabled={mainBusy !== null}
            onClick={() => {
              setMainBusy(a.id);
              void p.onUseCodeBuddyMain!(a).finally(() => setMainBusy(null));
            }}
          >
            {mainBusy === a.id ? '添加中…' : '用作主代理'}
          </button>
        )}
        <button type="button" className="cz-acct-mgr__btn" onClick={() => setEditing(key)}>改名</button>
        {disableBtn('codebuddy', a)}
        <button
          type="button"
          className="cz-acct-mgr__btn cz-acct-mgr__btn--ico"
          aria-label={`查看「${title}」用量`}
          title="查看用量"
          onClick={() => setLedgerTarget({
            backend: 'codebuddy',
            account: a.id,
            accountName: title,
            brand: 'codebuddy',
            plan: a.plan,
          })}
        >
          <Icon name="chart" size={11} />
          用量
        </button>
        <ConfirmActionButton
          icon="trash"
          text="移除"
          className="cz-acct-mgr__btn is-danger"
          label={`移除账号「${title}」`}
          confirmText={`移除账号「${title}」？`}
          note={REMOVE_NOTE.codebuddy}
          confirmLabel="移除"
          disabled={removeBlock !== null}
          disabledTitle={removeBlock ?? undefined}
          onConfirm={() => p.onRemoveCodeBuddy?.(a)}
        />
      </Card>
    );
  };

  const dshCard = (a: DshAccountEntry) => {
    const title = dshTitle(a);
    const off = a.loggedIn === false;
    const sub = [
      a.running > 0 ? `${a.running} 个委派执行中` : null,
      a.email && a.email !== title ? a.email : null,
      a.authMode === 'apiKey' ? 'API Key' : a.authMode === 'account' ? 'DeepSeek 账号' : null,
      a.baseUrl ? a.baseUrl.replace(/^https?:\/\//, '') : null,
      a.loggedIn === null ? '正在检测…' : null,
    ].filter(Boolean).join(' · ');
    const badge = off ? { text: a.authMode === 'apiKey' ? 'Key 已失效' : '需要登录', danger: true } : a.active ? { text: '当前' } : null;
    const quota = off ? null : <DshQuotaView a={a} now={now} />;
    const removeBlock = dshRemoveBlock(a);
    const key = `d:${a.id}`;
    return (
      <Card
        key={a.id}
        title={title}
        plan={a.plan}
        sub={sub}
        active={a.active}
        disabled={a.disabled}
        off={off}
        badge={badge}
        delegateBadges={!off && a.delegateDefault ? ['委派默认'] : undefined}
        meta={null}
        quota={quota}
        editing={editing === key ? (
          <RenameField
            initial={a.label}
            onCancel={() => setEditing(null)}
            onSave={async (v) => {
              const ok = await (p.onRenameDsh?.(a, v) ?? Promise.resolve(false));
              if (ok) setEditing(null);
              return ok;
            }}
          />
        ) : null}
      >
        {off ? (
          <button type="button" className="cz-acct-mgr__btn is-primary" onClick={() => p.onReloginDsh?.(a)}>
            {a.authMode === 'apiKey' ? '更换 Key' : '重新登录'}
          </button>
        ) : !a.active && !a.disabled && a.loggedIn === true && (
          <button type="button" className="cz-acct-mgr__btn" disabled={dshSwitching !== null} onClick={() => p.onSwitchDsh?.(a)}>
            {dshSwitching === a.id ? '切换中…' : '切换'}
          </button>
        )}
        {!off && a.loggedIn === true && !a.disabled && !a.delegateDefault && delegateBtn('dsh', a.id, '设为委派默认')}
        <button type="button" className="cz-acct-mgr__btn" onClick={() => setEditing(key)}>改名</button>
        {disableBtn('dsh', a)}
        <button
          type="button"
          className="cz-acct-mgr__btn cz-acct-mgr__btn--ico"
          aria-label={`查看「${title}」用量`}
          title="查看用量"
          onClick={() => setLedgerTarget({
            backend: 'dsh',
            account: a.id,
            accountName: title,
            brand: 'dsh',
            plan: a.plan,
          })}
        >
          <Icon name="chart" size={11} />
          用量
        </button>
        <ConfirmActionButton
          icon="trash"
          text="移除"
          className="cz-acct-mgr__btn is-danger"
          label={`移除账号「${title}」`}
          confirmText={`移除账号「${title}」？`}
          note={REMOVE_NOTE.dsh}
          confirmLabel="移除"
          disabled={removeBlock !== null}
          disabledTitle={removeBlock ?? undefined}
          onConfirm={() => p.onRemoveDsh?.(a)}
        />
      </Card>
    );
  };

  const piCard = (a: PiAccountEntry) => {
    const title = piTitle(a);
    const plan = piPlan(a);
    const off = !a.loggedIn;
    const sub = [
      a.running > 0 ? `${a.running} 个委派执行中` : null,
      a.providerName && a.providerName !== title ? a.providerName : null,
      a.email && a.email !== title ? a.email : null,
      off && a.authError ? a.authError : null,
    ].filter(Boolean).join(' · ');
    const badge = off ? { text: '需要登录', danger: true } : a.active ? { text: '当前' } : null;
    const meta = off ? null : <span>{a.authType === 'oauth' ? '无额度接口' : '按量计费（无额度接口）'}</span>;
    const removeBlock = piRemoveBlock(a);
    const key = `p:${a.id}`;
    return (
      <Card
        key={a.id}
        title={title}
        plan={plan}
        sub={sub}
        active={a.active}
        disabled={a.disabled}
        off={off}
        badge={badge}
        delegateBadges={!off && a.delegateDefault ? ['委派默认'] : undefined}
        meta={meta}
        quota={null}
        editing={editing === key ? (
          <RenameField
            initial={a.label}
            onCancel={() => setEditing(null)}
            onSave={async (v) => {
              const ok = await (p.onRenamePi?.(a, v) ?? Promise.resolve(false));
              if (ok) setEditing(null);
              return ok;
            }}
          />
        ) : null}
      >
        {off ? (
          <button type="button" className="cz-acct-mgr__btn is-primary" onClick={() => p.onReloginPi?.(a)}>重新登录</button>
        ) : !a.active && !a.disabled && (
          <button type="button" className="cz-acct-mgr__btn" disabled={piSwitching !== null} onClick={() => p.onSwitchPi?.(a)}>
            {piSwitching === a.id ? '切换中…' : '切换'}
          </button>
        )}
        {!off && !a.disabled && !a.delegateDefault && delegateBtn('pi', a.id, '设为委派默认')}
        {!off && <button type="button" className="cz-acct-mgr__btn" onClick={() => p.onReloginPi?.(a)}>{a.authType === 'oauth' ? '重新登录' : '更换 Key'}</button>}
        <button type="button" className="cz-acct-mgr__btn" onClick={() => setEditing(key)}>改名</button>
        {disableBtn('pi', a)}
        <button
          type="button"
          className="cz-acct-mgr__btn cz-acct-mgr__btn--ico"
          aria-label={`查看「${title}」用量`}
          title="查看用量"
          onClick={() => setLedgerTarget({
            backend: 'pi',
            account: a.id,
            accountName: title,
            brand: 'pi',
            plan,
          })}
        >
          <Icon name="chart" size={11} />
          用量
        </button>
        <ConfirmActionButton
          icon="trash"
          text="移除"
          className="cz-acct-mgr__btn is-danger"
          label={`移除账号「${title}」`}
          confirmText={`移除账号「${title}」？`}
          note={REMOVE_NOTE.pi}
          confirmLabel="移除"
          disabled={removeBlock !== null}
          disabledTitle={removeBlock ?? undefined}
          onConfirm={() => p.onRemovePi?.(a)}
        />
      </Card>
    );
  };

  return (
    <>
      {createPortal(
        <div ref={scrimRef} className="cz-acct-dlg__scrim cz-modal-scrim">
          <div ref={panelRef} className="cz-acct-mgr cz-modal" role="dialog" aria-modal="true" aria-label="管理账号">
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
        {data === null && !p.error && <div className="cz-acct-mgr__empty">正在读取…</div>}
        {SECTIONS.map((s) => {
          if (s.kind === 'agy') {
            if (agyData === null) return null;
            const rows = agyData.list ?? [];
            return (
              <section key={s.kind} className="cz-acct-mgr__sec" aria-label={s.title}>
                <div className="cz-acct-mgr__sec-head">
                  <h3><BrandIcon kind={s.kind} size={15} />{s.title}</h3>
                  {agyData.installed && <span className="cz-acct-mgr__count">{rows.length}</span>}
                  <span className="cz-acct-mgr__tip" title={s.tip}>{agyData.installed ? s.tip : '没有安装 Antigravity CLI'}</span>
                  {agyData.installed && (
                    <button type="button" className="cz-acct-mgr__add" onClick={() => p.onAdd(s.dialog)}>
                      <Icon name="plus" size={12} />{s.add}
                    </button>
                  )}
                </div>
                {/* 没有账号时下面留空，不提示去登录 */}
                {agyData.installed && rows.length > 0 && <div className="cz-acct-mgr__cards">{rows.map(agyCard)}</div>}
                {agyData.installed && <DuplicateNote count={agyData.duplicates ?? 0} onClean={p.onDedupeAgy} />}
              </section>
            );
          }
          if (s.kind === 'codex') {
            if (codexData === null) return null;
            const rows = codexData.list ?? [];
            return (
              <section key={s.kind} className="cz-acct-mgr__sec" aria-label={s.title}>
                <div className="cz-acct-mgr__sec-head">
                  <h3><BrandIcon kind={s.kind} size={15} />{s.title}</h3>
                  {codexData.installed && <span className="cz-acct-mgr__count">{rows.length}</span>}
                  <span className="cz-acct-mgr__tip" title={s.tip}>{codexData.installed ? s.tip : '没有安装 Codex CLI'}</span>
                  {codexData.installed && (
                    <button type="button" className="cz-acct-mgr__add" onClick={() => p.onAdd(s.dialog)}>
                      <Icon name="plus" size={12} />{s.add}
                    </button>
                  )}
                </div>
                {codexData.installed && rows.length > 0 && <div className="cz-acct-mgr__cards">{rows.map(codexCard)}</div>}
                {codexData.installed && p.onDedupeCodex && <DuplicateNote count={codexData.duplicates ?? 0} onClean={p.onDedupeCodex} />}
              </section>
            );
          }
          if (s.kind === 'codebuddy') {
            if (codebuddyData === null) return null;
            const rows = codebuddyData.list ?? [];
            return (
              <section key={s.kind} className="cz-acct-mgr__sec" aria-label={s.title}>
                <div className="cz-acct-mgr__sec-head">
                  <h3><BrandIcon kind={s.kind} size={15} />{s.title}</h3>
                  {codebuddyData.installed && <span className="cz-acct-mgr__count">{rows.length}</span>}
                  <span className="cz-acct-mgr__tip" title={s.tip}>{codebuddyData.installed ? s.tip : '没有安装 CodeBuddy Code'}</span>
                  {codebuddyData.installed && (
                    <button type="button" className="cz-acct-mgr__add" onClick={() => p.onAdd(s.dialog)}>
                      <Icon name="plus" size={12} />{s.add}
                    </button>
                  )}
                </div>
                {codebuddyData.installed && rows.length > 0 && <div className="cz-acct-mgr__cards">{rows.map(codebuddyCard)}</div>}
                {codebuddyData.installed && p.onDedupeCodeBuddy && <DuplicateNote count={codebuddyData.duplicates ?? 0} onClean={p.onDedupeCodeBuddy} />}
              </section>
            );
          }
          if (s.kind === 'dsh') {
            if (dshData === null) return null;
            const rows = dshData.list ?? [];
            return (
              <section key={s.kind} className="cz-acct-mgr__sec" aria-label={s.title}>
                <div className="cz-acct-mgr__sec-head">
                  <h3><BrandIcon kind={s.kind} size={15} />{s.title}</h3>
                  {dshData.installed && <span className="cz-acct-mgr__count">{rows.length}</span>}
                  <span className="cz-acct-mgr__tip" title={s.tip}>{dshData.installed ? s.tip : '没有安装 DeepSeek Harness'}</span>
                  {dshData.installed && (
                    <button type="button" className="cz-acct-mgr__add" onClick={() => p.onAdd(s.dialog)}>
                      <Icon name="plus" size={12} />{s.add}
                    </button>
                  )}
                </div>
                {dshData.installed && rows.length > 0 && <div className="cz-acct-mgr__cards">{rows.map(dshCard)}</div>}
                {dshData.installed && p.onDedupeDsh && <DuplicateNote count={dshData.duplicates ?? 0} onClean={p.onDedupeDsh} />}
              </section>
            );
          }
          if (s.kind === 'pi') {
            if (piData === null) return null;
            const rows = piData.list ?? [];
            return (
              <section key={s.kind} className="cz-acct-mgr__sec" aria-label={s.title}>
                <div className="cz-acct-mgr__sec-head">
                  <h3><BrandIcon kind={s.kind} size={15} />{s.title}</h3>
                  {piData.installed && <span className="cz-acct-mgr__count">{rows.length}</span>}
                  <span className="cz-acct-mgr__tip" title={s.tip}>{piData.installed ? s.tip : '没有安装 Pi（可在「组件」里安装）'}</span>
                  {piData.installed && (
                    <button type="button" className="cz-acct-mgr__add" onClick={() => p.onAdd(s.dialog)}>
                      <Icon name="plus" size={12} />{s.add}
                    </button>
                  )}
                </div>
                {piData.installed && rows.length > 0 && <div className="cz-acct-mgr__cards">{rows.map(piCard)}</div>}
                {piData.installed && p.onDedupePi && <DuplicateNote count={piData.duplicates ?? 0} onClean={p.onDedupePi} />}
              </section>
            );
          }
          if (data === null) return null;
          const rows = list.filter((a) => (s.kind === 'api' ? isApiAccess(a) : claudeKind(a) === s.kind));
          return (
            <section key={s.kind} className="cz-acct-mgr__sec" aria-label={s.title}>
              <div className="cz-acct-mgr__sec-head">
                <h3><BrandIcon kind={s.kind} size={15} />{s.title}</h3>
                <span className="cz-acct-mgr__count">{rows.length}</span>
                <span className="cz-acct-mgr__tip" title={s.tip}>{s.tip}</span>
                <button type="button" className="cz-acct-mgr__add" onClick={() => p.onAdd(s.dialog)}>
                  <Icon name="plus" size={12} />{s.add}
                </button>
              </div>
              {rows.length === 0
                ? <div className="cz-acct-mgr__empty">{s.empty}</div>
                : s.kind === 'api' && rows.some((a) => a.apiTag)
                  ? apiTagGroups(rows).map((g) => (
                    <div key={g.tag ?? ''} className="cz-acct-mgr__grp" role="group" aria-label={g.tag ? `类型 ${g.tag}` : '未分组'}>
                      <div className="cz-acct-mgr__sec-head">
                        {g.tag ? <span className="cz-acct-card__badge" title="类型：同类型账号组成一组，主会话自动换号只在组内切换">{g.tag}</span> : <span className="cz-acct-mgr__count">未分组</span>}
                        <span className="cz-acct-mgr__count">{g.items.length}</span>
                        {g.tag && data.apiGroups?.[g.tag] && <span className="cz-acct-mgr__count">已配分组映射</span>}
                        <span className="cz-acct-mgr__tip" />
                        {g.tag && p.onEditGroupModelMap && (
                          <button type="button" className="cz-acct-mgr__btn" aria-label={`编辑「${g.tag}」组的模型映射`} onClick={() => p.onEditGroupModelMap?.(g.tag!, data.apiGroups?.[g.tag!]?.models)}>模型映射</button>
                        )}
                      </div>
                      <div className="cz-acct-mgr__cards">{g.items.map(claudeCard)}</div>
                    </div>
                  ))
                  : <div className="cz-acct-mgr__cards">{rows.map(claudeCard)}</div>}
              <DuplicateNote count={s.kind === 'api' ? dupCount(data, 'api') + dupCount(data, 'kiro') : dupCount(data, s.kind)} onClean={p.onDedupe} />
              {s.kind === 'api' && hasKiro && <KiroEngineNote version={p.version} />}
              {s.kind === 'api' && hasKiro && (
                <KiroEngineNote version={p.version} id="kirocli" label="Kiro CLI" idle="已登录的 Kiro 账号可直接用作子代理" />
              )}
              {s.kind === 'api' && (
                <datalist id="cz-api-tags">
                  {[...new Set(['wb', 'kiro', ...list.map((x) => x.apiTag).filter((t): t is string => !!t)])].map((t) => <option key={t} value={t} />)}
                </datalist>
              )}
            </section>
          );
        })}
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
