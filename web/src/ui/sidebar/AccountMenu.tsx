// 左下角账户栏：额度看板、管理面板和悬浮卡片共享一个只读快照。写操作由 API / WS 回送增量。
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type {
  Account, AccountApiInfo, AccountEntry, AccountFamily, AccountKey, AccountLogin, AccountTestResult,
  ApiModelMap, DelegateAccountGroup, PiLoginMethod,
} from '@cosyee/shared';
import { leavingProps, usePresence } from '../motion/usePresence';
import { api } from '../../core/api';
import { accountStore, refreshAccount, useAccountSnapshot } from '../../core/accounts';
import { accountLists } from '../../core/accountView';
import { Icon } from '../icons/Icon';
import { AccountCardLayer, AgyCardBody, ClaudeCardBody, CodeBuddyCardBody, CodexCardBody, DshCardBody, useAccountCard } from './AccountCard';
import { AccountDialog } from './AccountDialog';
import { AddTargetSeg, type AddTarget } from './AddTargetSeg';
import { AgyAccountDialog } from './AgyAccountDialog';
import { ApiAccountDialog, type AddKind } from './ApiAccountDialog';
import { CodeBuddyAccountDialog } from './CodeBuddyAccountDialog';
import { CodexAccountDialog } from './CodexAccountDialog';
import { DshAccountDialog } from './DshAccountDialog';
import { PiModelsDialog } from './PiModelsDialog';
import { PiAccountDialog } from './PiAccountDialog';
import { KiroAccountDialog } from './KiroAccountDialog';
import { ModelMapDialog, type ModelMapDialogProps } from './ModelMapDialog';
import { AccountManager, type AddDialogKind } from './AccountManager';
import { agyTitle, codebuddyTitle, codexTitle, dshTitle, entryTitle, piTitle, loginPending } from './accountParts';
import type { AccountsFocus } from '../setup/open';
import { AccountFace } from './AccountFace';
import { CardQuota } from './AccountQuota';
import { QuotaBoard, QuotaBoardFoot, VaultBoardFoot } from './QuotaBoard';
import { openVaultDialog, useVaultStatus } from '../../core/vault/store';
import { vaultTone } from '../vault/vaultTone';
import { boardUpdatedAt, buildBoard, loginIssue, quotaIssue, snapshotDisplay } from './quotaBoardData';
import { formatAbsoluteTime } from './formatTime';
import { useDismiss } from './useDismiss';
import {
  ACCOUNT_AUTH_EVENT, AuthProfileProvider, authProfileFamily, clearAccountAuthProfile,
  getAccountAuthProfile, normalizeAccountAuthKind, saveAccountAuthProfile,
  type AccountAuthDetail, type AccountAuthKind, type AuthProfileState,
} from './authProfile';

export {
  agySubtitle, agyTitle, apiHost, apiMapNote, codexPlan, codexSubtitle, codexTitle, entrySubtitle, entryTitle, piPlan, piSubtitle, piTitle, planChip,
} from './accountParts';

export interface AccountMenuProps {
  account: Account | null;
  /** 兼容旧侧栏，账号变化只订阅快照。 */
  version?: number;
  remote?: boolean;
  initialOpen?: boolean;
  authRequest?: { profile: string; kind?: AccountAuthKind; seq: number } | null;
  /** 打开账号管理并定位到某个账号或安装入口；seq 变化才算新的一次 */
  focusRequest?: { focus: AccountsFocus; seq: number } | null;
}

interface DialogState {
  place?: 'host' | 'vm';
  kind: AddDialogKind;
  relogin?: { id: string; title: string; active: boolean; provider?: string; authType?: PiLoginMethod };
  resume: AccountLogin | null;
  editApi?: { id: string; label: string; title: string; api: AccountApiInfo; tag?: string };
  dshMethod?: 'account' | 'apiKey';
  enter?: boolean;
}

export const accountPage = { reload: () => window.location.reload() };

/** 消费 URL 中的 ?add=kiro 参数：只删除 add，保留其它参数、hash 和 history.state */
function consumeAddKiroParam(): boolean {
  const params = new URLSearchParams(window.location.search);
  if (params.get('add') !== 'kiro') return false;
  params.delete('add');
  const search = params.toString();
  const next = `${window.location.pathname}${search ? `?${search}` : ''}${window.location.hash}`;
  window.history.replaceState(window.history.state, '', next);
  return true;
}

function resumeTarget(family: AccountFamily, login: AccountLogin): DialogState['relogin'] {
  const id = login.accountId;
  if (!id) return;
  const snapshot = accountStore.getSnapshot();
  const lists = snapshot && accountLists(snapshot, { forDisplay: true });
  const find = <T extends { id: string; active: boolean }>(rows: readonly T[] | undefined, title: (a: T) => string) => {
    const hit = rows?.find(a => a.id === id);
    return { id, title: hit ? title(hit) : '已有账号', active: !!hit?.active };
  };
  switch (family) {
    case 'claude': return find(lists?.claude.list, entryTitle);
    case 'agy': return find(lists?.agy.list, agyTitle);
    case 'codex': return find(lists?.codex.list, codexTitle);
    case 'codebuddy': return find(lists?.codebuddy.list, codebuddyTitle);
    case 'dsh': return find(lists?.dsh.list, dshTitle);
    case 'pi': {
      const hit = lists?.pi.list.find(a => a.id === id);
      return { ...find(lists?.pi.list, piTitle), provider: hit?.provider ?? login.provider, authType: hit?.authType };
    }
  }
}

const switchers = {
  agy: api.switchAgyAccount, codex: api.switchCodexAccount, codebuddy: api.switchCodeBuddyAccount,
  dsh: api.switchDshAccount, pi: api.switchPiAccount,
};
const testers = {
  claude: api.testAccount, agy: api.testAgyAccount, codex: api.testCodexAccount,
  codebuddy: api.testCodeBuddyAccount, dsh: api.testDshAccount, pi: api.testPiAccount,
};
const probes = {
  claude: api.runAccountResetProbe, agy: api.runAgyResetProbe, codex: api.runCodexResetProbe,
};
const probeSwitches = {
  claude: api.setAccountResetProbe, agy: api.setAgyResetProbe, codex: api.setCodexResetProbe,
};

export function AccountMenu({ account, remote = false, initialOpen = false, authRequest = null, focusRequest = null }: AccountMenuProps) {
  const [menuState, setMenuState] = useState<'open' | 'closed' | 'replaced'>(initialOpen ? 'open' : 'closed');
  const open = menuState === 'open';
  const [manage, setManage] = useState(false);
  const [manageFocus, setManageFocus] = useState<AccountMenuProps['focusRequest']>(null);
  const vaultStatus = useVaultStatus();
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [switching, setSwitching] = useState<Partial<Record<keyof typeof switchers, string | null>>>({});
  const [accountTesting, setAccountTesting] = useState<Record<string, boolean>>({});
  const [accountTestResults, setAccountTestResults] = useState<Record<string, AccountTestResult>>({});
  const [delegateDefaultBusy, setDelegateDefaultBusy] = useState<string | null>(null);
  const [disabledBusy, setDisabledBusy] = useState<string | null>(null);
  const [maxRunsBusy, setMaxRunsBusy] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const dialogRef = useRef<DialogState | null>(null);
  dialogRef.current = dialog;
  /** 仅在点击内置浏览器授权（opened）且登录成功（onDone）后持久化 */
  const [authProfile, setAuthProfile] = useState('default');
  const authProfileRef = useRef(authProfile);
  authProfileRef.current = authProfile;
  const openedAuthProfileRef = useRef<string | null>(null);
  const [piModels, setPiModels] = useState<{ id: string; title: string } | null>(null);
  const [modelMap, setModelMap] = useState<ModelMapDialogProps['account'] | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const wrapRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { mounted: present, leaving } = usePresence(open, menuRef);
  // 管理页替换了菜单；即使在退场计时结束前按 Esc，也不要重新挂载旧看板。
  const mounted = present && menuState !== 'replaced';
  const shown = open || manage;
  const card = useAccountCard(open && !manage && !dialog);
  const enabled = shown || mounted || !!dialog;
  const snapshot = useAccountSnapshot(enabled);
  const lists = snapshot ? accountLists(snapshot, { forDisplay: true }) : null;
  const display = useMemo(() => snapshotDisplay(snapshot?.rows), [snapshot?.rows]);
  const { quotas, kiroBalances } = display;
  const close = useCallback(() => {
    setMenuState('closed');
    setError(null);
  }, []);
  useDismiss(open && !dialog && !manage, wrapRef, close);

  const retry = useCallback(() => {
    setLoadError(null);
    void accountStore.ensure().catch(() => setLoadError('无法读取账号，请稍后重试。'));
  }, []);
  useEffect(() => {
    if (!enabled) return;
    setLoadError(null);
    // hook 已在同一次启用时启动首读。只跟踪该请求的失败，不因 clear 发布空快照而重读。
    if (accountStore.getSnapshot()) return;
    let observing = true;
    void accountStore.ensure().catch(() => {
      if (observing) setLoadError('无法读取账号，请稍后重试。');
    });
    return () => { observing = false; };
  }, [enabled]);
  useEffect(() => {
    if (!shown) return;
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, [shown]);

  const perform = useCallback(async (run: () => Promise<unknown>) => {
    setError(null);
    try {
      await run();
      return true;
    } catch {
      setError('操作未完成，请确认账号状态后重试。');
      return false;
    }
  }, []);

  const doSwitch = useCallback(async (family: keyof typeof switchers, id: string) => {
    setSwitching((prev) => ({ ...prev, [family]: id }));
    await perform(() => switchers[family](id));
    setSwitching((prev) => ({ ...prev, [family]: null }));
  }, [perform]);

  const onDialogDone = useCallback((accountId?: string | null) => {
    const cur = dialogRef.current;
    const used = openedAuthProfileRef.current;
    const targetId = accountId?.trim() || cur?.relogin?.id || null;
    if (cur && used && targetId) saveAccountAuthProfile(authProfileFamily(cur.kind), targetId, used);
    openedAuthProfileRef.current = null;
  }, []);

  const loginSeq = useRef(0);
  const cancelLoginLookup = useCallback(() => { ++loginSeq.current; }, []);
  const openDialog = useCallback((d: DialogState, initialProfile?: string | null) => {
    ++loginSeq.current;
    openedAuthProfileRef.current = null;
    const remembered = d.relogin ? getAccountAuthProfile(authProfileFamily(d.kind), d.relogin.id) : null;
    const nextProfile = initialProfile?.trim() || remembered || 'default';
    authProfileRef.current = nextProfile;
    setAuthProfile(nextProfile);
    setDialog(d);
  }, []);

  const selectAuthProfile = useCallback((id: string) => {
    const next = id.trim() || 'default';
    authProfileRef.current = next;
    setAuthProfile(next);
  }, []);

  const markAuthProfileOpened = useCallback((id: string) => {
    const next = id.trim();
    if (!next) return;
    authProfileRef.current = next;
    setAuthProfile(next);
    openedAuthProfileRef.current = next;
  }, []);

  const authProfileCtx = useMemo<AuthProfileState>(
    () => ({ profile: authProfile, select: selectAuthProfile, opened: markAuthProfileOpened }),
    [authProfile, selectAuthProfile, markAuthProfileOpened],
  );

  useEffect(() => {
    if (consumeAddKiroParam()) openDialog({ kind: 'kiro', resume: null });
  }, [openDialog]);

  const closeDialog = () => {
    ++loginSeq.current;
    openedAuthProfileRef.current = null;
    setDialog(null);
  };
  const dialogSwitch = (family: keyof typeof switchers) => (id: string) => {
    closeDialog();
    if (!manage) setMenuState('open');
    void doSwitch(family, id);
  };

  // 只有用户选中登录入口才读取授权详情。Kiro 对话框自行续接专有进度，API 表单没有登录流程。
  const beginLogin = useCallback(async (d: Omit<DialogState, 'resume'>, profile?: string) => {
    setError(null);
    if (d.kind === 'kiro' || d.kind === 'api') return openDialog({ ...d, resume: null }, profile);
    const family = authProfileFamily(d.kind);
    const seq = ++loginSeq.current;
    try {
      const current = await api.currentAccountLogin(family);
      if (seq !== loginSeq.current) return;
      // 指定目标时绝不能接管另一个账号的登录；由原登录入口处理启动冲突。
      const resume = loginPending(current) && (!d.relogin || current.accountId === d.relogin.id) ? current : null;
      const relogin = d.relogin ?? (resume ? resumeTarget(family, resume) : undefined);
      openDialog({ ...d, relogin, resume }, profile);
    } catch {
      if (seq !== loginSeq.current) return;
      setError('无法确认登录进度，请重试。');
      if (profile && !dialogRef.current) setMenuState('open');
    }
  }, [openDialog]);
  const add = useCallback((kind: AddDialogKind, opts?: { enter?: boolean; authProfile?: string; place?: 'host' | 'vm' }) => {
    void beginLogin({ kind, enter: opts?.enter, place: opts?.place }, opts?.authProfile);
  }, [beginLogin]);

  const startAuthFromVault = useCallback((profile: string, kind?: AccountAuthKind) => {
    const clean = profile.trim();
    if (!clean) return;
    setMenuState('closed');
    add(normalizeAccountAuthKind(kind), { authProfile: clean });
  }, [add]);

  const consumedAuthSeq = useRef(0);
  useEffect(() => {
    if (!authRequest || authRequest.seq === consumedAuthSeq.current) return;
    consumedAuthSeq.current = authRequest.seq;
    startAuthFromVault(authRequest.profile, authRequest.kind);
  }, [authRequest, startAuthFromVault]);

  useEffect(() => {
    const onAuth = (e: Event) => {
      if (e.defaultPrevented) return;
      const detail = (e as CustomEvent<Partial<AccountAuthDetail> | null>).detail;
      const profile = detail?.profile;
      if (typeof profile !== 'string' || !profile.trim()) return;
      e.preventDefault();
      startAuthFromVault(profile, normalizeAccountAuthKind(detail?.kind));
    };
    window.addEventListener(ACCOUNT_AUTH_EVENT, onAuth);
    return () => window.removeEventListener(ACCOUNT_AUTH_EVENT, onAuth);
  }, [startAuthFromVault]);

  const targetOf = (kind: AddDialogKind): AddTarget =>
    kind === 'login' || kind === 'api' || kind === 'kiro' ? 'claude' : kind;
  const switchTarget = (target: AddTarget) =>
    add(target === 'claude' ? 'login' : target, { place: dialog?.place, enter: false, authProfile: authProfileRef.current });
  const switchClaudeKind = (kind: AddKind) =>
    add(kind, { place: dialog?.place, enter: false, authProfile: authProfileRef.current });

  const editApi = useCallback((a: AccountEntry) => {
    if (!a.api) return;
    // 快照只有 origin，不能当成完整地址写回。
    const api = { ...a.api, baseUrl: '', models: a.api.followsGroup ? undefined : a.api.models };
    openDialog({ kind: 'api', resume: null, editApi: { id: a.id, label: a.label, title: entryTitle(a), api, tag: a.apiTag ?? '' } });
  }, [openDialog]);

  const editModelMap = useCallback((a: AccountEntry) => {
    if (!a.modelMap) return;
    ++loginSeq.current;
    const groupTag = a.apiTag && accountStore.getSnapshot()?.apiGroups[a.apiTag] ? a.apiTag : undefined;
    setModelMap({
      id: a.id, title: entryTitle(a), models: a.api?.models ?? a.kiro?.models, custom: a.modelMap.custom, autoUpdates: a.modelMap.autoUpdates,
      ...(groupTag ? { groupTag } : {}), ...(a.modelMap.followsGroup ? { followsGroup: true } : {}),
    });
  }, []);

  const testAnyAccount = useCallback(async (family: AccountFamily, id: string) => {
    const key = `${family}:${id}`;
    setError(null);
    setAccountTesting((prev) => ({ ...prev, [key]: true }));
    try {
      const res = await testers[family](id);
      setAccountTestResults((prev) => ({ ...prev, [key]: { ...res, error: res.ok ? undefined : '测试失败' } }));
    } catch {
      setAccountTestResults((prev) => ({ ...prev, [key]: { ok: false, model: '', ms: 0, error: '测试失败' } }));
    } finally {
      setAccountTesting((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  }, []);

  // 与快照无关的操作复用回调。传给行的是该行自己的 entry，不能闭包捕获整份旧列表。
  const actions = useMemo(() => {
    const rename = (save: (id: string, label: string) => Promise<unknown>) =>
      (a: { id: string }, label: string) => perform(() => save(a.id, label));
    const remove = (family: AccountFamily, submit: (id: string) => Promise<unknown>) =>
      (a: { id: string }) => void perform(async () => {
        await submit(a.id);
        clearAccountAuthProfile(family, a.id);
      });
    const pick = (family: keyof typeof switchers) => (a: { id: string; active: boolean }) => {
      if (!a.active) void doSwitch(family, a.id);
    };
    const relogin = <T extends { id: string; active: boolean }>(kind: AddDialogKind, title: (a: T) => string) =>
      (a: T) => void beginLogin({ kind, relogin: { id: a.id, title: title(a), active: a.active } });
    return {
      onToggleQuota: (family: AccountFamily, id: string, shown: boolean) => void perform(() => api.setShownInQuota(family, id, shown)),
      onAdd: (kind: AddDialogKind, place?: 'host' | 'vm') => add(kind, { place }),
      onRelogin: (a: AccountEntry) => relogin(a.kiro ? 'kiro' : 'login', entryTitle)(a),
      onEditApi: editApi,
      onEditGroupModelMap: (tag: string, models: ApiModelMap | undefined) => {
        cancelLoginLookup();
        setModelMap({ id: `group:${tag}`, title: tag, models, custom: !!models, autoUpdates: false, group: tag });
      },
      onEditModelMap: editModelMap,
      onRename: rename(api.setAccountLabel),
      onSetApiTag: rename(api.setApiTag),
      onRemove: remove('claude', api.removeAccount),
      onDedupe: api.dedupeAccounts,
      onSwitchAgy: pick('agy'),
      onReloginAgy: relogin('agy', agyTitle),
      onRenameAgy: rename(api.setAgyLabel),
      onRemoveAgy: remove('agy', api.removeAgyAccount),
      onTestAccount: testAnyAccount,
      onToggleResetProbe: (family: keyof typeof probes, id: string, enabled: boolean) => void perform(() => probeSwitches[family](id, enabled)),
      onRunResetProbe: (family: keyof typeof probes, id: string) => void perform(() => probes[family](id)),
      onDedupeAgy: api.dedupeAgyAccounts,
      onSwitchCodex: pick('codex'),
      onReloginCodex: relogin('codex', codexTitle),
      onRenameCodex: rename(api.setCodexLabel),
      onRemoveCodex: remove('codex', api.removeCodexAccount),
      onDedupeCodex: api.dedupeCodexAccounts,
      onSwitchCodeBuddy: pick('codebuddy'),
      onReloginCodeBuddy: relogin('codebuddy', codebuddyTitle),
      onRenameCodeBuddy: rename(api.setCodeBuddyLabel),
      onUseCodeBuddyMain: async (a: { id: string }) => { await perform(() => api.addCodeBuddyMain(a.id)); },
      onRemoveCodeBuddy: remove('codebuddy', api.removeCodeBuddyAccount),
      onDedupeCodeBuddy: api.dedupeCodeBuddyAccounts,
      onSwitchDsh: pick('dsh'),
      onReloginDsh: (a: Parameters<typeof dshTitle>[0]) => void beginLogin({ kind: 'dsh', relogin: { id: a.id, title: dshTitle(a), active: a.active }, dshMethod: a.authMode ?? undefined }),
      onRenameDsh: rename(api.setDshLabel),
      onRemoveDsh: remove('dsh', api.removeDshAccount),
      onDedupeDsh: api.dedupeDshAccounts,
      onSwitchPi: pick('pi'),
      onManagePiModels: (a: Parameters<typeof piTitle>[0]) => {
        cancelLoginLookup();
        setPiModels({ id: a.id, title: piTitle(a) });
      },
      onReloginPi: (a: Parameters<typeof piTitle>[0]) => void beginLogin({ kind: 'pi', relogin: { id: a.id, title: piTitle(a), active: a.active, provider: a.provider, authType: a.authType } }),
      onRenamePi: rename(api.setPiLabel),
      onRemovePi: remove('pi', api.removePiAccount),
      onDedupePi: api.dedupePiAccounts,
      onSetDelegateDefault: async (group: DelegateAccountGroup, id: string | null) => {
        setDelegateDefaultBusy(`${group}:${id ?? ''}`);
        await perform(() => api.setDelegateDefaultAccount(group, id));
        setDelegateDefaultBusy(null);
      },
      onSetDisabled: async (family: AccountFamily, id: string, disabled: boolean) => {
        setDisabledBusy(`${family}:${id}`);
        await perform(() => api.setAccountDisabled(family, id, disabled));
        setDisabledBusy(null);
      },
      onSetMaxRuns: async (family: AccountFamily, id: string, maxRuns: number | null) => {
        setMaxRunsBusy(`${family}:${id}`);
        await perform(() => api.setAccountMaxRuns(family, id, maxRuns));
        setMaxRunsBusy(null);
      },
    };
  }, [add, beginLogin, cancelLoginLookup, doSwitch, editApi, editModelMap, perform, testAnyAccount]);

  const board = useMemo(() => manage || !mounted || !lists ? [] : buildBoard({
    claude: lists.claude.list, ...display, now,
    agy: lists.agy.installed ? lists.agy.list : null,
    codex: lists.codex.installed ? lists.codex.list : null,
    codebuddy: lists.codebuddy.installed ? lists.codebuddy.list : null,
    dsh: lists.dsh.installed ? lists.dsh.list : null,
  }), [manage, mounted, lists, display, now]);
  const vaultRow = vaultStatus ? vaultTone(vaultStatus) : null;
  const openManage = () => {
    setMenuState('replaced');
    setError(null);
    setManageFocus(null);
    setManage(true);
  };
  const consumedFocusSeq = useRef(0);
  useEffect(() => {
    if (!focusRequest || focusRequest.seq === consumedFocusSeq.current) return;
    consumedFocusSeq.current = focusRequest.seq;
    setMenuState('replaced');
    setError(null);
    setManageFocus(focusRequest);
    setManage(true);
  }, [focusRequest]);

  // 标题刷新只处理看板中的目标。限制并发；与行刷新共享在途集合，错误不改写样本时间。
  const [refreshing, setRefreshing] = useState(false);
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const [refreshFailures, setRefreshFailures] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    // 暂停订阅保留失败提示；订阅期间清空身份或移除账号才清理相应记录。
    if (!refreshFailures.size || !enabled) return;
    if (!snapshot) { setRefreshFailures(new Set()); return; }
    for (const key of refreshFailures) {
      if (display.sources.has(key)) continue;
      setRefreshFailures(prev => new Set([...prev].filter(k => display.sources.has(k))));
      break;
    }
  }, [enabled, snapshot, display.sources, refreshFailures]);
  const flights = useRef(new Map<string, Promise<void>>());
  const refreshOne = useCallback(({ family, id }: AccountKey) => {
    const key = `${family}:${id}`;
    const active = flights.current.get(key);
    if (active) return active;
    const request = refreshAccount({ family, id }).then(() => {
      // 仅成功回执清除上一次失败，重复点击也等待同一结果。
      setRefreshFailures(prev => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }, error => {
      setRefreshFailures(prev => prev.has(key) ? prev : new Set(prev).add(key));
      throw error;
    }).finally(() => {
      flights.current.delete(key);
      setPending(new Set(flights.current.keys()));
    });
    flights.current.set(key, request);
    setPending(new Set(flights.current.keys()));
    return request;
  }, []);
  const { visibleBoard, boardFailed } = useMemo(() => {
    if (!pending.size && !refreshFailures.size) return { visibleBoard: board, boardFailed: false };
    let boardFailed = false;
    const visibleBoard = board.map(group => ({
      ...group,
      rows: group.rows.map(row => {
        if (!row.target) return row;
        const key = `${row.target.family}:${row.target.id}`;
        const busy = pending.has(key);
        const failed = refreshFailures.has(key);
        if (!busy && !failed) return row;
        boardFailed ||= failed;
        const issue = [busy && '刷新中…', failed && row.issue !== '刷新失败' && '刷新失败', row.issue].filter(Boolean).join(' · ');
        return { ...row, issue };
      }),
    }));
    return { visibleBoard, boardFailed };
  }, [board, pending, refreshFailures]);
  const refreshBoard = async () => {
    if (!snapshot) return retry();
    if (refreshing) return;
    setRefreshing(true);
    const targets = board.flatMap((g) => g.rows.flatMap((r) => r.target ? [r.target] : []));
    let next = 0;
    const worker = async () => {
      while (next < targets.length && menuRef.current) {
        const target = targets[next++];
        try { await refreshOne(target); }
        catch { /* 已按账号记录失败；继续刷新其他目标。 */ }
      }
    };
    try { await Promise.all([worker(), worker(), worker()]); }
    finally { setRefreshing(false); }
  };

  const hover = card.hover.key;
  const hovered = useMemo(() => {
    if (!hover) return;
    for (const group of board) {
      const row = group.rows.find(r => r.key === hover);
      if (row) return row.source;
    }
  }, [board, hover]);
  const current = hovered && !loginIssue(hovered, now) ? hovered : null;
  const cardClaude = current?.family === 'claude' && lists?.claude.list.find(a => a.id === current.id);
  const cardAgy = current?.family === 'agy' && lists?.agy.list.find(a => a.id === current.id);
  const cardCodex = current?.family === 'codex' && lists?.codex.list.find(a => a.id === current.id);
  const cardCodeBuddy = current?.family === 'codebuddy' && lists?.codebuddy.list.find(a => a.id === current.id);
  const cardDsh = current?.family === 'dsh' && lists?.dsh.list.find(a => a.id === current.id);
  const cardNote = (label: string, sample: Parameters<typeof quotaIssue>[0]) => {
    const issue = quotaIssue(sample);
    return issue && <div className="cz-scard__section cz-acctq__hint">{label} · {issue}
      {sample.fetchedAt != null && ` · 上次有效值 ${formatAbsoluteTime(sample.fetchedAt)}`}
    </div>;
  };
  const cardBody = cardClaude
    ? <ClaudeCardBody a={cardClaude} quota={quotas[cardClaude.id]} balance={kiroBalances[cardClaude.id]} now={now} />
    : cardAgy ? <AgyCardBody a={cardAgy} now={now} />
    : cardCodex ? <CodexCardBody a={cardCodex} now={now} />
    : cardCodeBuddy ? <CodeBuddyCardBody a={cardCodeBuddy} now={now} />
    : cardDsh ? <DshCardBody a={cardDsh} now={now} /> : null;
  const failure = snapshot ? error ?? (!manage && boardFailed ? '有账号刷新失败，请重试。' : null) : loadError;
  const notice = failure && <div role="alert" className="cz-sidebar__acct-note cz-sidebar__acct-note--error">
    {failure}{!snapshot && <button type="button" className="cz-acct-mgr__btn" onClick={retry}>重试</button>}
  </div>;

  return (
    <div className="cz-sidebar__account-wrap" ref={wrapRef}>
      <button
        type="button"
        ref={triggerRef}
        className={`cz-sidebar__account-main${open ? ' is-open' : ''}`}
        onClick={() => {
          if (open) close();
          else { setNow(Date.now()); setMenuState('open'); }
        }}
        aria-label="账户菜单"
        aria-haspopup="true"
        aria-expanded={open}
      >
        <AccountFace account={account} />
        <span className={`cz-sidebar__account-chev${open ? ' is-open' : ''}`} aria-hidden="true">
          <Icon name="chevron-up" size={14} />
        </span>
      </button>

      {mounted && !manage && (
        <div
          ref={menuRef}
          className={`cz-sidebar__menu cz-sidebar__menu--up cz-acct-menu cz-pop${leaving ? ' is-leaving' : ''}`}
          role="group"
          aria-label="账号"
          {...leavingProps(leaving)}
          style={{ '--pop-origin': 'bottom left', '--pop-dy': '4px' } as CSSProperties}
        >
          <QuotaBoard
            groups={visibleBoard}
            loading={!snapshot && !failure}
            updatedAt={boardUpdatedAt(board)}
            now={now}
            refreshing={refreshing}
            onRefresh={refreshBoard}
            card={card.bind}
            notice={notice}
            empty={!snapshot ? null : snapshot.rows.length ? (
              <div className="cz-qb-empty">
                <span className="cz-qb-empty__title">还没有选择要显示的账号</span>
                <span className="cz-qb-empty__desc">在管理账号里打开「在额度面板显示」</span>
              </div>
            ) : (
              <div className="cz-acct-pick-empty cz-acct-pick-empty--action">
                <span>没有可用的账号，可在「管理账号」中登录</span>
                <button type="button" className="cz-acct-empty-btn" onClick={openManage}>添加账号</button>
              </div>
            )}
            footer={
              <>
                {vaultRow && <VaultBoardFoot tone={vaultRow.tone} state={vaultRow.short} onClick={() => { close(); openVaultDialog(); }} />}
                <QuotaBoardFoot onClick={openManage} />
              </>
            }
          />
        </div>
      )}

      <AccountCardLayer ctrl={card}>{current && cardBody && <>
        <CardQuota.Provider value={current.unifiedQuota}>{cardBody}</CardQuota.Provider>
        {cardNote(current.family === 'codebuddy' ? '观测' : '额度', current.quota)}
        {current.family === 'codebuddy' && cardNote('积分', current.credits)}
      </>}</AccountCardLayer>

      {manage && (
        <AccountManager
          key={manageFocus?.seq ?? 0}
          {...actions}
          focus={manageFocus?.focus}
          snapshot={snapshot}
          sources={display.sources}
          pending={pending}
          refreshFailures={refreshFailures}
          onRefresh={refreshOne}
          onLeaveSection={cancelLoginLookup}
          data={lists?.claude ?? null}
          agyData={lists?.agy ?? null}
          codexData={lists?.codex ?? null}
          codebuddyData={lists?.codebuddy ?? null}
          dshData={lists?.dsh ?? null}
          piData={lists?.pi ?? null}
          error={failure}
          quotas={quotas}
          kiroBalances={kiroBalances}
          now={now}
          agySwitching={switching.agy ?? null}
          codexSwitching={switching.codex}
          codebuddySwitching={switching.codebuddy}
          dshSwitching={switching.dsh}
          piSwitching={switching.pi}
          covered={!!dialog || !!modelMap || !!piModels}
          notice={notice}
          onClose={() => {
            ++loginSeq.current;
            setManage(false);
            setError(null);
            triggerRef.current?.focus({ preventScroll: true });
          }}
          accountTesting={accountTesting}
          accountTestResults={accountTestResults}
          delegateDefaultBusy={delegateDefaultBusy}
          disabledBusy={disabledBusy}
          maxRunsBusy={maxRunsBusy}
        />
      )}

      {(() => {
        if (!dialog) return null;
        const canSwitch = !dialog.relogin && !dialog.editApi && !dialog.resume;
        const targetSeg = canSwitch ? (
          <AddTargetSeg
            target={targetOf(dialog.kind)}
            onChange={switchTarget}
            agyDisabled={!lists?.agy.installed}
            codexDisabled={!lists?.codex.installed}
            codebuddyDisabled={!lists?.codebuddy.installed}
            dshDisabled={!lists?.dsh.installed}
            piDisabled={!lists?.pi.installed}
          />
        ) : undefined;
        const onChangeKind = canSwitch ? switchClaudeKind : undefined;
        const existing = dialog.relogin ?? dialog.editApi;
        const place = existing ? display.sources.get(`${authProfileFamily(dialog.kind)}:${existing.id}`)?.place ?? undefined : dialog.place;
        const common = { place, relogin: dialog.relogin, resume: dialog.resume, targetSeg, enter: dialog.enter, onClose: closeDialog, onDone: onDialogDone };
        const content = (() => {
          switch (dialog.kind) {
          case 'login': return <AccountDialog {...common} onChangeKind={onChangeKind} />;
          case 'api': return (
            <ApiAccountDialog
              tagOptions={[...new Set(['wb', 'kiro', ...(lists?.claude.list ?? []).map((x) => x.apiTag).filter((t): t is string => !!t)])]}
              place={place} edit={dialog.editApi}
              targetSeg={targetSeg}
              onChangeKind={onChangeKind}
              enter={dialog.enter}
              onClose={closeDialog}
              onDone={onDialogDone}
            />
          );
          case 'kiro': return <KiroAccountDialog {...common} onChangeKind={onChangeKind} />;
          case 'agy': return <AgyAccountDialog {...common} onSwitch={dialogSwitch('agy')} />;
          case 'codex': return <CodexAccountDialog {...common} remote={remote} onSwitch={dialogSwitch('codex')} />;
          case 'codebuddy': return <CodeBuddyAccountDialog {...common} localImport={lists?.codebuddy.localImport ?? null} onSwitch={dialogSwitch('codebuddy')} />;
          case 'dsh': return <DshAccountDialog {...common} method={dialog.dshMethod} remote={remote} onSwitch={dialogSwitch('dsh')} />;
          case 'pi': return <PiAccountDialog {...common} onSwitch={dialogSwitch('pi')} />;
          }
        })();
        return <AuthProfileProvider value={authProfileCtx}>{content}</AuthProfileProvider>;
      })()}
      {piModels && <PiModelsDialog key={piModels.id} {...piModels} onClose={() => setPiModels(null)} />}
      {modelMap && <ModelMapDialog account={modelMap} onClose={() => setModelMap(null)} onDone={() => setModelMap(null)} />}
    </div>
  );
}
