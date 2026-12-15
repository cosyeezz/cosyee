// 左下角账户栏 + 账号弹层（向上弹出）。
// 弹层是已登录的 Claude 订阅 / API / Kiro 分组（只展示，账号绑定在各会话上；打勾的是新会话默认账号），
// 每个账号一行名字 + 一条最先重置的额度「5h ━━━ 94% 2小时14分后」，悬停显示详情卡（AccountCard）；
// 下面用分隔线隔开 Antigravity / Codex / CodeBuddy / DeepSeek 分组（仅展示额度与悬停详情，不可点击切换；未安装或无已登录账号时不显示）；
// 底部是「管理账号」（AccountManager：全部账号的卡片、添加、编辑、改名、移除、清理重复、kiro.rs 引擎）、外观。
// 状态和接口调用都在这里，弹层和管理面板共用。
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  type Account, type AccountApiInfo, type AccountEntry, type AccountList, type AccountTestResult, type ApiModelMap, type AccountLogin,
  type AgyAccountEntry, type AgyAccountList, type AgyTestResult, type CodexAccountEntry, type CodexAccountList,
  type AccountFamily, type CodeBuddyAccountEntry, type CodeBuddyAccountList, type DelegateAccountGroup, type DshAccountEntry, type DshAccountList,
  type PiAccountEntry, type PiAccountList, type PiLoginMethod,
} from '@cosyee/shared';
import { leavingProps, usePresence } from '../motion/usePresence';
import { api } from '../../core/api';
import { BrandIcon } from '../icons/BrandIcon';
import { Icon } from '../icons/Icon';
import { AccountCardLayer, AgyCardBody, ClaudeCardBody, CodeBuddyCardBody, CodexCardBody, DshCardBody, PiCardBody, useAccountCard } from './AccountCard';
import { AccountDialog } from './AccountDialog';
import { AddTargetSeg, type AddTarget } from './AddTargetSeg';
import { AgyAccountDialog } from './AgyAccountDialog';
import { ApiAccountDialog, type AddKind } from './ApiAccountDialog';
import { CodeBuddyAccountDialog } from './CodeBuddyAccountDialog';
import { CodexAccountDialog } from './CodexAccountDialog';
import { DshAccountDialog } from './DshAccountDialog';
import { PiAccountDialog } from './PiAccountDialog';
import { KiroAccountDialog } from './KiroAccountDialog';
import { ModelMapDialog, type ModelMapDialogProps } from './ModelMapDialog';
import { AccountManager, type AddDialogKind } from './AccountManager';
import type { KiroBalanceState, QuotaState } from './AccountQuota';
import {
  agyTitle, claudeKind, claudeUsable, codebuddyTitle, codexPlan, codexTitle, dshTitle, entryTitle, piPlan, piTitle, loginPending, msg, type ClaudeKind,
} from './accountParts';
import { AccountFace } from './AccountFace';
import { QuotaBoard, QuotaBoardFoot, VaultBoardFoot } from './QuotaBoard';
import { openVaultDialog, useVaultStatus } from '../../core/vault/store';
import { vaultTone } from '../vault/vaultTone';
import { boardUpdatedAt, buildBoard } from './quotaBoardData';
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
  /** 账号信息有变化但没有整页刷新时递增：弹层 / 管理面板开着就重读列表 */
  version?: number;
  /** 是否远程访问（bootstrap.remote）：Codex 登录对话框默认选设备码 */
  remote?: boolean;
  /** 由侧栏占位触发器点击后懒加载挂载时直接展开弹层 */
  initialOpen?: boolean;
  /** 从保险箱条目发起的账号授权请求（带指定浏览器身份与服务商，默认 codex） */
  authRequest?: { profile: string; kind?: AccountAuthKind; seq: number } | null;
}

interface DialogState {
  /** login = claude.ai 登录；api = API 账号；kiro = Kiro 账号；agy = Antigravity 登录 */
  kind: AddDialogKind;
  relogin?: { id: string; title: string; active: boolean; provider?: string; authType?: PiLoginMethod };
  resume: AccountLogin | null;
  /** 修改的 API 账号 */
  editApi?: { id: string; label: string; title: string; api: AccountApiInfo; tag?: string };
  /** DeepSeek 重新登录时默认选中的登录方式（API Key 账号直接换 Key） */
  dshMethod?: 'account' | 'apiKey';
  /** false = 切换服务商或方式时不重播弹窗入场动画 */
  enter?: boolean;
}

/** 整页刷新（单独放一个对象里，测试可以替换） */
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

export function AccountMenu({ account, version = 0, remote = false, initialOpen = false, authRequest = null }: AccountMenuProps) {
  const [open, setOpen] = useState(initialOpen);
  /** 管理账号面板 */
  const [manage, setManage] = useState(false);
  const vaultStatus = useVaultStatus();
  const [data, setData] = useState<AccountList | null>(null);
  const [agyData, setAgyData] = useState<AgyAccountList | null>(null);
  const [codexData, setCodexData] = useState<CodexAccountList | null>(null);
  const [codebuddyData, setCodeBuddyData] = useState<CodeBuddyAccountList | null>(null);
  const [dshData, setDshData] = useState<DshAccountList | null>(null);
  const [piData, setPiData] = useState<PiAccountList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [agySwitching, setAgySwitching] = useState<string | null>(null);
  const [agyTesting, setAgyTesting] = useState<Record<string, boolean>>({});
  const [agyTestResults, setAgyTestResults] = useState<Record<string, AgyTestResult>>({});
  const [accountTesting, setAccountTesting] = useState<Record<string, boolean>>({});
  const [accountTestResults, setAccountTestResults] = useState<Record<string, AccountTestResult>>({});
  const [codexSwitching, setCodexSwitching] = useState<string | null>(null);
  const [codebuddySwitching, setCodeBuddySwitching] = useState<string | null>(null);
  const [dshSwitching, setDshSwitching] = useState<string | null>(null);
  const [piSwitching, setPiSwitching] = useState<string | null>(null);
  const [delegateDefaultBusy, setDelegateDefaultBusy] = useState<string | null>(null);
  const [disabledBusy, setDisabledBusy] = useState<string | null>(null);
  const [maxRunsBusy, setMaxRunsBusy] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const dialogRef = useRef<DialogState | null>(null);
  dialogRef.current = dialog;
  /** 账号授权弹窗当前选中的浏览器身份；仅在点击内置浏览器授权（opened）且登录成功（onDone）后持久化 */
  const [authProfile, setAuthProfile] = useState('default');
  const authProfileRef = useRef(authProfile);
  authProfileRef.current = authProfile;
  const openedAuthProfileRef = useRef<string | null>(null);
  /** 正在编辑模型映射的账号 */
  const [modelMap, setModelMap] = useState<ModelMapDialogProps['account'] | null>(null);
  /** 弹层或管理面板开着时每分钟推进一次，驱动额度重置倒计时与到期提示刷新 */
  const [now, setNow] = useState(() => Date.now());
  /** 额度看板「刷新」次数：让 Claude / Kiro 额度按新一轮重新查 */
  const [refreshTick, setRefreshTick] = useState(0);
  /** 最近一次强制查额度的时间（打开 / 刷新），看板标题栏「N 分钟前更新」用 */
  const [fetchedAt, setFetchedAt] = useState<number | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const aliveRef = useRef(true);
  const claudeSeq = useRef(0);
  const agySeq = useRef(0);
  const codexSeq = useRef(0);
  const codebuddySeq = useRef(0);
  const dshSeq = useRef(0);
  const piSeq = useRef(0);
  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);
  // 关闭时留着播完退场（.cz-pop），退场途中再打开会从当前状态接回去
  const { mounted, leaving } = usePresence(open, menuRef);
  const shown = open || manage;
  const card = useAccountCard(open && !manage && !dialog);

  const close = useCallback(() => {
    setOpen(false);
    setError(null);
  }, []);
  useDismiss(open && !dialog && !manage, wrapRef, close);

  const loadClaude = useCallback(() => {
    const seq = ++claudeSeq.current;
    return api.accounts().then(
      (res) => {
        if (!aliveRef.current || seq !== claudeSeq.current) return;
        if (res && Array.isArray(res.list)) {
          setData(res);
          setError(null);
        } else {
          setError('账号数据格式异常');
        }
      },
      (e) => {
        if (!aliveRef.current || seq !== claudeSeq.current) return;
        setError(msg(e));
      },
    );
  }, []);
  // refresh = true（打开弹层时）：服务端对所有账号强制重新查额度；false 只读，额度过期的账号服务端仍会后台补查。
  // 查到的新值通过 *.changed → version 再读一次（不带 refresh，避免循环）
  const loadAgy = useCallback((refresh = false) => {
    const seq = ++agySeq.current;
    return api.agyAccounts(refresh).then(
      (res) => {
        if (!aliveRef.current || seq !== agySeq.current) return;
        if (res && typeof res.installed === 'boolean' && Array.isArray(res.list)) {
          setAgyData(res);
        } else {
          setAgyData(null);
        }
      },
      () => {
        if (!aliveRef.current || seq !== agySeq.current) return;
        setAgyData(null);
      },
    );
  }, []);
  const loadCodex = useCallback((refresh = false) => {
    const seq = ++codexSeq.current;
    return api.codexAccounts(refresh).then(
      (res) => {
        if (!aliveRef.current || seq !== codexSeq.current) return;
        if (res && typeof res.installed === 'boolean' && Array.isArray(res.list)) {
          setCodexData(res);
        } else {
          setCodexData(null);
        }
      },
      () => {
        if (!aliveRef.current || seq !== codexSeq.current) return;
        setCodexData(null);
      },
    );
  }, []);
  const loadCodeBuddy = useCallback((refresh = false) => {
    const seq = ++codebuddySeq.current;
    // refresh：昵称 / 账号类型过期的账号后台重新探测，结果通过 codebuddy.changed → version 再读一次
    return api.codebuddyAccounts(refresh).then(
      (res) => {
        if (!aliveRef.current || seq !== codebuddySeq.current) return;
        if (res && typeof res.installed === 'boolean' && Array.isArray(res.list)) {
          setCodeBuddyData(res);
        } else {
          setCodeBuddyData(null);
        }
      },
      () => {
        if (!aliveRef.current || seq !== codebuddySeq.current) return;
        setCodeBuddyData(null);
      },
    );
  }, []);
  const loadDsh = useCallback((refresh = false) => {
    const seq = ++dshSeq.current;
    return api.dshAccounts(refresh).then(
      (res) => {
        if (!aliveRef.current || seq !== dshSeq.current) return;
        if (res && typeof res.installed === 'boolean' && Array.isArray(res.list)) {
          setDshData(res);
        } else {
          setDshData(null);
        }
      },
      () => {
        if (!aliveRef.current || seq !== dshSeq.current) return;
        setDshData(null);
      },
    );
  }, []);
  const loadPi = useCallback(() => {
    const seq = ++piSeq.current;
    return api.piAccounts().then(
      (res) => {
        if (!aliveRef.current || seq !== piSeq.current) return;
        if (res && typeof res.installed === 'boolean' && Array.isArray(res.list)) {
          setPiData(res);
        } else {
          setPiData(null);
        }
      },
      () => {
        if (!aliveRef.current || seq !== piSeq.current) return;
        setPiData(null);
      },
    );
  }, []);
  /** 各家列表都读回来（成功或失败）后 resolve，刷新按钮靠它停转 */
  const load = useCallback((refresh = false) => Promise.allSettled([
    loadClaude(),
    loadAgy(refresh),
    loadCodex(refresh),
    loadCodeBuddy(refresh),
    loadDsh(refresh),
    loadPi(),
  ]), [loadClaude, loadAgy, loadCodex, loadCodeBuddy, loadDsh, loadPi]);

  // 打开（弹层或管理面板，从弹层切到管理面板不算重新打开）：强制查一次额度；开着时 version 变化：只重读
  const wasShown = useRef(false);
  /** 每次打开递增；额度请求按「本次打开」去重 */
  const openSeq = useRef(0);
  useEffect(() => {
    if (shown && !wasShown.current) {
      openSeq.current++;
      setFetchedAt(Date.now());
      load(true);
    }
    wasShown.current = shown;
  }, [shown, load]);
  const loadedVersion = useRef(version);
  useEffect(() => {
    if (loadedVersion.current === version) return;
    loadedVersion.current = version;
    if (wasShown.current) load(false);
  }, [version, load]);

  useEffect(() => {
    if (!shown) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, [shown]);

  const list = data?.list ?? [];
  const agyList = agyData?.list ?? [];
  const codexList = codexData?.list ?? [];
  const codebuddyList = codebuddyData?.list ?? [];
  const dshList = dshData?.list ?? [];
  const piList = piData?.list ?? [];

  /** 每个可用的 claude.ai 订阅账号的额度：弹层或管理面板开着时并行读取 */
  const [quotas, setQuotas] = useState<Record<string, QuotaState>>({});
  const quotaIds = list.filter((a) => claudeKind(a) === 'claude' && claudeUsable(a, now)).map((a) => a.id).join(',');
  /** 本次打开已请求过额度的账号：每个账号每次打开只查一次；关闭时清空 */
  const quotaAsked = useRef<{ seq: number; ids: Set<string> }>({ seq: 0, ids: new Set() });
  useEffect(() => {
    if (!shown || !quotaIds) return;
    const asked = quotaAsked.current.seq === openSeq.current ? quotaAsked.current.ids : new Set<string>();
    quotaAsked.current = { seq: openSeq.current, ids: asked };
    for (const id of quotaIds.split(',')) {
      if (asked.has(id)) continue;
      asked.add(id);
      // 先显示服务端已保存的值（还没有值时保持骨架），再强制查一次覆盖；查询失败保留已有的值
      api.usage(false, null, id, 'cached').then(
        (info) => {
          if (!aliveRef.current || !info?.limits?.length) return;
          setQuotas((q) => (q[id]?.status === 'ok' ? q : { ...q, [id]: { status: 'ok', info } }));
        },
        () => {},
      );
      api.usage(true, null, id).then(
        (info) => aliveRef.current && setQuotas((q) => ({ ...q, [id]: info && info.limits?.length ? { status: 'ok', info } : { status: 'none' } })),
        () => aliveRef.current && setQuotas((q) => ({ ...q, [id]: q[id]?.status === 'ok' ? q[id]! : { status: 'fail' } })),
      );
    }
  }, [shown, quotaIds, refreshTick]);

  /** 每个已登录 Kiro 账号的额度 */
  const [kiroBalances, setKiroBalances] = useState<Record<string, KiroBalanceState>>({});
  const kiroBalanceIds = list.filter((a) => a.loggedIn && !!a.kiro).map((a) => a.id).join(',');
  const kiroAsked = useRef<{ seq: number; ids: Set<string> }>({ seq: 0, ids: new Set() });
  useEffect(() => {
    if (!shown || !kiroBalanceIds) return;
    const asked = kiroAsked.current.seq === openSeq.current ? kiroAsked.current.ids : new Set<string>();
    kiroAsked.current = { seq: openSeq.current, ids: asked };
    for (const id of kiroBalanceIds.split(',')) {
      if (asked.has(id)) continue;
      asked.add(id);
      const keepOrFail = (b: Record<string, KiroBalanceState>) => ({ ...b, [id]: b[id]?.status === 'ok' ? b[id]! : { status: 'fail' as const } });
      // 先显示已保存的余额，再查一次覆盖；查询失败保留已有的值
      api.kiroBalance(id, true).then(
        (info) => {
          if (!aliveRef.current || !info) return;
          setKiroBalances((b) => (b[id]?.status === 'ok' ? b : { ...b, [id]: { status: 'ok', info } }));
        },
        () => {},
      );
      api.kiroBalance(id).then(
        (info) => aliveRef.current && setKiroBalances((b) => (info ? { ...b, [id]: { status: 'ok', info } } : keepOrFail(b))),
        () => aliveRef.current && setKiroBalances(keepOrFail),
      );
    }
  }, [shown, kiroBalanceIds, refreshTick]);

  const doSwitchAgy = async (id: string) => {
    setError(null);
    setAgySwitching(id);
    try {
      await api.switchAgyAccount(id);
      if (!aliveRef.current) return;
      loadAgy();
    } catch (e) {
      if (!aliveRef.current) return;
      setError(msg(e));
    } finally {
      if (aliveRef.current) setAgySwitching(null);
    }
  };

  const doSwitchCodex = async (id: string) => {
    setError(null);
    setCodexSwitching(id);
    try {
      await api.switchCodexAccount(id);
      if (!aliveRef.current) return;
      loadCodex();
    } catch (e) {
      if (!aliveRef.current) return;
      setError(msg(e));
    } finally {
      if (aliveRef.current) setCodexSwitching(null);
    }
  };

  const doSwitchCodeBuddy = async (id: string) => {
    setError(null);
    setCodeBuddySwitching(id);
    try {
      await api.switchCodeBuddyAccount(id);
      if (!aliveRef.current) return;
      loadCodeBuddy();
    } catch (e) {
      if (!aliveRef.current) return;
      setError(msg(e));
    } finally {
      if (aliveRef.current) setCodeBuddySwitching(null);
    }
  };

  const doSwitchDsh = async (id: string) => {
    setError(null);
    setDshSwitching(id);
    try {
      await api.switchDshAccount(id);
      if (!aliveRef.current) return;
      loadDsh();
    } catch (e) {
      if (!aliveRef.current) return;
      setError(msg(e));
    } finally {
      if (aliveRef.current) setDshSwitching(null);
    }
  };

  const pickAgy = (a: AgyAccountEntry) => {
    if (agySwitching || a.active) return;
    void doSwitchAgy(a.id);
  };

  const pickCodex = (a: CodexAccountEntry) => {
    if (codexSwitching || a.active) return;
    void doSwitchCodex(a.id);
  };

  const pickCodeBuddy = (a: CodeBuddyAccountEntry) => {
    if (codebuddySwitching || a.active) return;
    void doSwitchCodeBuddy(a.id);
  };

  const pickDsh = (a: DshAccountEntry) => {
    if (dshSwitching || a.active) return;
    void doSwitchDsh(a.id);
  };

  const doSwitchPi = async (id: string) => {
    setError(null);
    setPiSwitching(id);
    try {
      await api.switchPiAccount(id);
      if (!aliveRef.current) return;
      loadPi();
    } catch (e) {
      if (!aliveRef.current) return;
      setError(msg(e));
    } finally {
      if (aliveRef.current) setPiSwitching(null);
    }
  };

  const pickPi = (a: PiAccountEntry) => {
    if (piSwitching || a.active) return;
    void doSwitchPi(a.id);
  };

  /** 这次对话框里登录成功了（Claude 当前账号重新登录成功后要刷新整页，名字 / 套餐可能变了） */
  const loginDone = useRef(false);
  const onDialogDone = useCallback((accountId?: string | null) => {
    loginDone.current = true;
    const cur = dialogRef.current;
    const used = openedAuthProfileRef.current;
    const targetId = accountId?.trim() || cur?.relogin?.id || null;
    if (cur && used && targetId) {
      saveAccountAuthProfile(authProfileFamily(cur.kind), targetId, used);
    }
    openedAuthProfileRef.current = null;
    load();
  }, [load]);

  const openDialog = useCallback((d: DialogState, initialProfile?: string | null) => {
    loginDone.current = false;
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
    const reload = (dialog?.kind === 'login' || dialog?.kind === 'kiro') && !!dialog.relogin?.active && loginDone.current;
    openedAuthProfileRef.current = null;
    setDialog(null);
    if (reload) accountPage.reload();
    else load();
  };

  const dialogSwitchAgy = (id: string) => {
    setDialog(null);
    if (!manage) setOpen(true);
    void doSwitchAgy(id);
  };

  const dialogSwitchCodex = (id: string) => {
    setDialog(null);
    if (!manage) setOpen(true);
    void doSwitchCodex(id);
  };

  const dialogSwitchCodeBuddy = (id: string) => {
    setDialog(null);
    if (!manage) setOpen(true);
    void doSwitchCodeBuddy(id);
  };

  const codebuddyReloginOf = (l: AccountLogin | null | undefined) => {
    if (!l?.accountId) return undefined;
    const hit = codebuddyList.find((x) => x.id === l.accountId);
    return { id: l.accountId, title: hit ? codebuddyTitle(hit) : l.accountId, active: !!hit?.active };
  };

  const dialogSwitchDsh = (id: string) => {
    setDialog(null);
    if (!manage) setOpen(true);
    void doSwitchDsh(id);
  };

  const dshReloginOf = (l: AccountLogin | null | undefined) => {
    if (!l?.accountId) return undefined;
    const hit = dshList.find((x) => x.id === l.accountId);
    return { id: l.accountId, title: hit ? dshTitle(hit) : l.accountId, active: !!hit?.active };
  };

  const dialogSwitchPi = (id: string) => {
    setDialog(null);
    if (!manage) setOpen(true);
    void doSwitchPi(id);
  };

  const piReloginOf = (l: AccountLogin | null | undefined) => {
    if (!l?.accountId) return undefined;
    const hit = piList.find((x) => x.id === l.accountId);
    return hit
      ? { id: hit.id, title: piTitle(hit), active: hit.active, provider: hit.provider, authType: hit.authType }
      : { id: l.accountId, title: l.accountId, active: false, ...(l.provider ? { provider: l.provider } : {}) };
  };

  const claudeReloginOf = (l: AccountLogin | null | undefined) => {
    if (!l?.accountId) return undefined;
    const hit = list.find((x) => x.id === l.accountId);
    return { id: l.accountId, title: hit ? entryTitle(hit) : l.accountId, active: !!hit?.active };
  };

  const agyReloginOf = (l: AccountLogin | null | undefined) => {
    if (!l?.accountId) return undefined;
    const hit = agyList.find((x) => x.id === l.accountId);
    return { id: l.accountId, title: hit ? agyTitle(hit) : l.accountId, active: !!hit?.active };
  };

  const codexReloginOf = (l: AccountLogin | null | undefined) => {
    if (!l?.accountId) return undefined;
    const hit = codexList.find((x) => x.id === l.accountId);
    return { id: l.accountId, title: hit ? codexTitle(hit) : l.accountId, active: !!hit?.active };
  };

  /** 管理面板里每组的「添加」：登录进行中时接着那次登录 */
  const add = (kind: AddDialogKind, opts?: { enter?: boolean; authProfile?: string }) => {
    const enter = opts?.enter;
    const prof = opts?.authProfile;
    if (kind === 'login') {
      const l = data?.login ?? null;
      const resume = loginPending(l) ? l : null;
      openDialog({ kind, relogin: claudeReloginOf(resume), resume, enter }, prof);
    } else if (kind === 'agy') {
      const l = agyData?.login ?? null;
      const resume = loginPending(l) ? l : null;
      openDialog({ kind, relogin: agyReloginOf(resume), resume, enter }, prof);
    } else if (kind === 'codex') {
      const l = codexData?.login ?? null;
      const resume = loginPending(l) ? l : null;
      openDialog({ kind, relogin: codexReloginOf(resume), resume, enter }, prof);
    } else if (kind === 'codebuddy') {
      const l = codebuddyData?.login ?? null;
      const resume = loginPending(l) ? l : null;
      openDialog({ kind, relogin: codebuddyReloginOf(resume), resume, enter }, prof);
    } else if (kind === 'dsh') {
      const l = dshData?.login ?? null;
      const resume = loginPending(l) ? l : null;
      openDialog({ kind, relogin: dshReloginOf(resume), resume, enter }, prof);
    } else if (kind === 'pi') {
      const l = piData?.login ?? null;
      const resume = loginPending(l) ? l : null;
      openDialog({ kind, relogin: piReloginOf(resume), resume, enter }, prof);
    } else openDialog({ kind, resume: null, enter }, prof);
  };

  const addRef = useRef(add);
  addRef.current = add;

  const startAuthFromVault = useCallback((profile: string, kind?: AccountAuthKind) => {
    const clean = profile.trim();
    if (!clean) return;
    setOpen(false);
    void load(false);
    addRef.current(normalizeAccountAuthKind(kind), { authProfile: clean });
  }, [load]);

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
    add(target === 'claude' ? 'login' : target, { enter: false, authProfile: authProfileRef.current });
  const switchClaudeKind = (kind: AddKind) =>
    add(kind, { enter: false, authProfile: authProfileRef.current });

  const relogin = (a: AccountEntry) =>
    openDialog({ kind: a.kiro ? 'kiro' : 'login', relogin: { id: a.id, title: entryTitle(a), active: a.active }, resume: null });

  const reloginAgy = (a: AgyAccountEntry) =>
    openDialog({ kind: 'agy', relogin: { id: a.id, title: agyTitle(a), active: a.active }, resume: null });

  const reloginCodex = (a: CodexAccountEntry) =>
    openDialog({ kind: 'codex', relogin: { id: a.id, title: codexTitle(a), active: a.active }, resume: null });

  const reloginCodeBuddy = (a: CodeBuddyAccountEntry) =>
    openDialog({ kind: 'codebuddy', relogin: { id: a.id, title: codebuddyTitle(a), active: a.active }, resume: null });

  const reloginDsh = (a: DshAccountEntry) =>
    openDialog({ kind: 'dsh', relogin: { id: a.id, title: dshTitle(a), active: a.active }, dshMethod: a.authMode ?? undefined, resume: null });

  const editApi = (a: AccountEntry) => {
    if (!a.api) return;
    openDialog({ kind: 'api', resume: null, editApi: { id: a.id, label: a.label, title: entryTitle(a), api: a.api.followsGroup ? { ...a.api, models: undefined } : a.api, tag: a.apiTag ?? '' } });
  };

  const editModelMap = (a: AccountEntry) => {
    if (!a.modelMap) return;
    const groupTag = a.apiTag && data?.apiGroups?.[a.apiTag] ? a.apiTag : undefined;
    setModelMap({
      id: a.id, title: entryTitle(a), models: a.api?.models ?? a.kiro?.models, custom: a.modelMap.custom, autoUpdates: a.modelMap.autoUpdates,
      ...(groupTag ? { groupTag } : {}), ...(a.modelMap.followsGroup ? { followsGroup: true } : {}),
    });
  };

  const editGroupModelMap = (tag: string, models: ApiModelMap | undefined) =>
    setModelMap({ id: `group:${tag}`, title: tag, models, custom: !!models, autoUpdates: false, group: tag });

  const rename = async (a: AccountEntry, label: string) => {
    setError(null);
    try {
      await api.setAccountLabel(a.id, label);
      loadClaude();
      return true;
    } catch (e) {
      setError(msg(e));
      return false;
    }
  };

  const setApiTag = async (a: AccountEntry, tag: string) => {
    setError(null);
    try {
      await api.setApiTag(a.id, tag);
      loadClaude();
      return true;
    } catch (e) {
      setError(msg(e));
      return false;
    }
  };

  const renameAgy = async (a: AgyAccountEntry, label: string) => {
    setError(null);
    try {
      await api.setAgyLabel(a.id, label);
      loadAgy();
      return true;
    } catch (e) {
      setError(msg(e));
      return false;
    }
  };

  const testAgy = async (a: AgyAccountEntry) => {
    setError(null);
    setAgyTesting((prev) => ({ ...prev, [a.id]: true }));
    try {
      const res = await api.testAgyAccount(a.id);
      if (aliveRef.current) {
        setAgyTestResults((prev) => ({ ...prev, [a.id]: res }));
        loadAgy();
      }
    } catch (e) {
      if (aliveRef.current) {
        setAgyTestResults((prev) => ({
          ...prev,
          [a.id]: { ok: false, model: '', ms: 0, error: msg(e) },
        }));
      }
    } finally {
      if (aliveRef.current) {
        setAgyTesting((prev) => {
          const next = { ...prev };
          delete next[a.id];
          return next;
        });
      }
    }
  };

  const toggleAgyResetProbe = async (a: AgyAccountEntry, enabled: boolean) => {
    setError(null);
    try {
      const next = await api.setAgyResetProbe(a.id, enabled);
      if (aliveRef.current) setAgyData(next);
    } catch (e) {
      if (aliveRef.current) setError(msg(e));
    }
  };

  const runAgyResetProbe = async (a: AgyAccountEntry) => {
    setError(null);
    try {
      const status = await api.runAgyResetProbe(a.id);
      if (!aliveRef.current) return;
      setAgyData((prev) =>
        prev
          ? {
              ...prev,
              list: prev.list.map((item) => (item.id === a.id ? { ...item, resetProbe: status } : item)),
            }
          : prev,
      );
    } catch (e) {
      if (aliveRef.current) setError(msg(e));
    }
  };

  const testAnyAccount = async (family: AccountFamily, id: string) => {
    const key = `${family}:${id}`;
    setError(null);
    setAccountTesting((prev) => ({ ...prev, [key]: true }));
    try {
      let res: AccountTestResult;
      if (family === 'claude') {
        res = await api.testAccount(id);
        if (aliveRef.current) loadClaude();
      } else if (family === 'agy') {
        res = await api.testAgyAccount(id);
        if (aliveRef.current) loadAgy();
      } else if (family === 'codex') {
        res = await api.testCodexAccount(id);
        if (aliveRef.current) loadCodex();
      } else if (family === 'codebuddy') {
        res = await api.testCodeBuddyAccount(id);
        if (aliveRef.current) loadCodeBuddy();
      } else if (family === 'dsh') {
        res = await api.testDshAccount(id);
        if (aliveRef.current) loadDsh();
      } else {
        res = await api.testPiAccount(id);
        if (aliveRef.current) loadPi();
      }
      if (aliveRef.current) {
        setAccountTestResults((prev) => ({ ...prev, [key]: res }));
      }
    } catch (e) {
      if (aliveRef.current) {
        setAccountTestResults((prev) => ({
          ...prev,
          [key]: { ok: false, model: '', ms: 0, error: msg(e) },
        }));
      }
    } finally {
      if (aliveRef.current) {
        setAccountTesting((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }
    }
  };

  const toggleResetProbe = async (family: 'claude' | 'agy' | 'codex', id: string, enabled: boolean) => {
    setError(null);
    try {
      if (family === 'claude') {
        const next = await api.setAccountResetProbe(id, enabled);
        if (aliveRef.current) setData(next);
      } else if (family === 'codex') {
        const next = await api.setCodexResetProbe(id, enabled);
        if (aliveRef.current) setCodexData(next);
      } else {
        const next = await api.setAgyResetProbe(id, enabled);
        if (aliveRef.current) setAgyData(next);
      }
    } catch (e) {
      if (aliveRef.current) setError(msg(e));
    }
  };

  const runResetProbe = async (family: 'claude' | 'agy' | 'codex', id: string) => {
    setError(null);
    try {
      if (family === 'claude') {
        const status = await api.runAccountResetProbe(id);
        if (!aliveRef.current) return;
        setData((prev) =>
          prev
            ? { ...prev, list: prev.list.map((item) => (item.id === id ? { ...item, resetProbe: status } : item)) }
            : prev,
        );
      } else if (family === 'codex') {
        const status = await api.runCodexResetProbe(id);
        if (!aliveRef.current) return;
        setCodexData((prev) =>
          prev
            ? { ...prev, list: prev.list.map((item) => (item.id === id ? { ...item, resetProbe: status } : item)) }
            : prev,
        );
      } else {
        const status = await api.runAgyResetProbe(id);
        if (!aliveRef.current) return;
        setAgyData((prev) =>
          prev
            ? { ...prev, list: prev.list.map((item) => (item.id === id ? { ...item, resetProbe: status } : item)) }
            : prev,
        );
      }
    } catch (e) {
      if (aliveRef.current) setError(msg(e));
    }
  };

  const renameCodex = async (a: CodexAccountEntry, label: string) => {
    setError(null);
    try {
      await api.setCodexLabel(a.id, label);
      loadCodex();
      return true;
    } catch (e) {
      setError(msg(e));
      return false;
    }
  };

  const makeCodeBuddyMain = async (a: CodeBuddyAccountEntry) => {
    setError(null);
    try {
      await api.addCodeBuddyMain(a.id);
      loadClaude();
    } catch (e) {
      setError(msg(e));
    }
  };

  const renameCodeBuddy = async (a: CodeBuddyAccountEntry, label: string) => {
    setError(null);
    try {
      await api.setCodeBuddyLabel(a.id, label);
      loadCodeBuddy();
      return true;
    } catch (e) {
      setError(msg(e));
      return false;
    }
  };

  const renameDsh = async (a: DshAccountEntry, label: string) => {
    setError(null);
    try {
      await api.setDshLabel(a.id, label);
      loadDsh();
      return true;
    } catch (e) {
      setError(msg(e));
      return false;
    }
  };

  const remove = (a: AccountEntry, force?: boolean) => {
    setError(null);
    api.removeAccount(a.id, force).then(() => { clearAccountAuthProfile('claude', a.id); loadClaude(); }, (e) => setError(msg(e)));
  };

  const removeAgy = (a: AgyAccountEntry, force?: boolean) => {
    setError(null);
    api.removeAgyAccount(a.id, force).then(() => { clearAccountAuthProfile('agy', a.id); loadAgy(); }, (e) => setError(msg(e)));
  };

  const removeCodex = (a: CodexAccountEntry, force?: boolean) => {
    setError(null);
    api.removeCodexAccount(a.id, force).then(() => { clearAccountAuthProfile('codex', a.id); loadCodex(); }, (e) => setError(msg(e)));
  };

  const removeCodeBuddy = (a: CodeBuddyAccountEntry, force?: boolean) => {
    setError(null);
    api.removeCodeBuddyAccount(a.id, force).then(() => { clearAccountAuthProfile('codebuddy', a.id); loadCodeBuddy(); }, (e) => setError(msg(e)));
  };

  const removeDsh = (a: DshAccountEntry, force?: boolean) => {
    setError(null);
    api.removeDshAccount(a.id, force).then(() => { clearAccountAuthProfile('dsh', a.id); loadDsh(); }, (e) => setError(msg(e)));
  };

  const reloginPi = (a: PiAccountEntry) =>
    openDialog({ kind: 'pi', relogin: { id: a.id, title: piTitle(a), active: a.active, provider: a.provider, authType: a.authType }, resume: null });

  const renamePi = async (a: PiAccountEntry, label: string) => {
    setError(null);
    try {
      await api.setPiLabel(a.id, label);
      loadPi();
      return true;
    } catch (e) {
      setError(msg(e));
      return false;
    }
  };

  const removePi = (a: PiAccountEntry, force?: boolean) => {
    setError(null);
    api.removePiAccount(a.id, force).then(() => { clearAccountAuthProfile('pi', a.id); loadPi(); }, (e) => setError(msg(e)));
  };

  const setDelegateDefault = async (group: DelegateAccountGroup, accountId: string | null) => {
    setError(null);
    setDelegateDefaultBusy(`${group}:${accountId ?? ''}`);
    try {
      await api.setDelegateDefaultAccount(group, accountId);
      if (!aliveRef.current) return;
      if (group === 'claude' || group === 'api' || group === 'kiro' || group === 'kirocli') loadClaude();
      else if (group === 'agy') loadAgy();
      else if (group === 'codex') loadCodex();
      else if (group === 'codebuddy') loadCodeBuddy();
      else if (group === 'dsh') loadDsh();
      else if (group === 'pi') loadPi();
    } catch (e) {
      if (!aliveRef.current) return;
      setError(msg(e));
    } finally {
      if (aliveRef.current) setDelegateDefaultBusy(null);
    }
  };

  const setDisabled = async (family: AccountFamily, id: string, disabled: boolean) => {
    setError(null);
    setDisabledBusy(`${family}:${id}`);
    try {
      await api.setAccountDisabled(family, id, disabled);
      if (!aliveRef.current) return;
      if (family === 'claude') loadClaude();
      else if (family === 'agy') loadAgy();
      else if (family === 'codex') loadCodex();
      else if (family === 'codebuddy') loadCodeBuddy();
      else if (family === 'dsh') loadDsh();
      else if (family === 'pi') loadPi();
    } catch (e) {
      if (!aliveRef.current) return;
      setError(msg(e));
    } finally {
      if (aliveRef.current) setDisabledBusy(null);
    }
  };

  /** 管理账号里的「同时运行上限」子菜单：设置单账号委派并发上限并刷新对应服务商列表 */
  const setMaxRuns = async (family: AccountFamily, id: string, maxRuns: number | null) => {
    setError(null);
    setMaxRunsBusy(`${family}:${id}`);
    try {
      await api.setAccountMaxRuns(family, id, maxRuns);
      if (!aliveRef.current) return;
      if (family === 'claude') loadClaude();
      else if (family === 'agy') loadAgy();
      else if (family === 'codex') loadCodex();
      else if (family === 'codebuddy') loadCodeBuddy();
      else if (family === 'dsh') loadDsh();
      else if (family === 'pi') loadPi();
    } catch (e) {
      if (!aliveRef.current) return;
      setError(msg(e));
    } finally {
      if (aliveRef.current) setMaxRunsBusy(null);
    }
  };

  /** 管理账号里的眼睛按钮：是否在额度面板显示；改完重读该服务商列表，弹层立即跟着变 */
  const toggleQuota = async (family: AccountFamily, id: string, shown: boolean) => {
    setError(null);
    try {
      await api.setShownInQuota(family, id, shown);
      if (!aliveRef.current) return;
      if (family === 'claude') loadClaude();
      else if (family === 'agy') loadAgy();
      else if (family === 'codex') loadCodex();
      else if (family === 'codebuddy') loadCodeBuddy();
      else if (family === 'dsh') loadDsh();
      else if (family === 'pi') loadPi();
    } catch (e) {
      if (aliveRef.current) setError(msg(e));
    }
  };

  const errorBar = error && <div className="cz-sidebar__acct-note cz-sidebar__acct-note--error">{error}</div>;
  const notice = errorBar;

  const apiTagOptions = [...new Set(['wb', 'kiro', ...list.map((x) => x.apiTag).filter((t): t is string => !!t)])];

  /** 额度看板：只收「在额度面板显示」的账号，按服务商分组 */
  const board = buildBoard({
    claude: list, quotas, kiroBalances, now,
    agy: agyData?.installed ? agyList : null,
    codex: codexData?.installed ? codexList : null,
    codebuddy: codebuddyData?.installed ? codebuddyList : null,
    dsh: dshData?.installed ? dshList : null,
  });
  const vaultRow = vaultStatus ? vaultTone(vaultStatus) : null;
  const hasAnyAccount = list.length + agyList.length + codexList.length + codebuddyList.length + dshList.length + piList.length > 0;
  const openManage = () => {
    close();
    setManage(true);
  };
  /** 刷新：各家重新强制查一次（Claude / Kiro 额度按「本次打开」去重，所以开一轮新的） */
  const [refreshing, setRefreshing] = useState(false);
  const refreshBoard = () => {
    if (refreshing) return;
    openSeq.current++;
    setRefreshTick((t) => t + 1);
    setFetchedAt(Date.now());
    setRefreshing(true);
    // 至少转一圈半：缓存命中时请求几十毫秒就回来，只闪一下看不出刷新过
    void Promise.all([load(true), new Promise((r) => window.setTimeout(r, 600))]).finally(() => {
      if (aliveRef.current) setRefreshing(false);
    });
  };

  const usableAgy = agyData?.installed ? agyList.filter((a) => a.loggedIn === true && !a.disabled) : [];
  const usableCodex = codexData?.installed ? codexList.filter((a) => a.loggedIn === true && !a.disabled) : [];
  const usableCodeBuddy = codebuddyData?.installed ? codebuddyList.filter((a) => a.loggedIn === true && !a.disabled) : [];
  const usableDsh = dshData?.installed ? dshList.filter((a) => a.loggedIn === true && !a.disabled) : [];
  const usablePi = piData?.installed ? piList.filter((a) => a.loggedIn && !a.disabled) : [];

  // 悬浮详情卡的内容：从最新列表里取，额度读回来后跟着更新；账号不在了就不显示
  const cardClaude = list.find((a) => `c:${a.id}` === card.hover.key);
  const cardAgy = usableAgy.find((a) => `g:${a.id}` === card.hover.key);
  const cardCodex = usableCodex.find((a) => `x:${a.id}` === card.hover.key);
  const cardCodeBuddy = usableCodeBuddy.find((a) => `b:${a.id}` === card.hover.key);
  const cardDsh = usableDsh.find((a) => `d:${a.id}` === card.hover.key);
  const cardPi = usablePi.find((a) => `p:${a.id}` === card.hover.key);
  const cardBody = cardClaude ? (
    <ClaudeCardBody a={cardClaude} quota={quotas[cardClaude.id]} balance={kiroBalances[cardClaude.id]} now={now} />
  ) : cardAgy ? <AgyCardBody a={cardAgy} now={now} />
    : cardCodex ? <CodexCardBody a={cardCodex} now={now} />
    : cardCodeBuddy ? <CodeBuddyCardBody a={cardCodeBuddy} now={now} />
    : cardDsh ? <DshCardBody a={cardDsh} now={now} />
    : cardPi ? <PiCardBody a={cardPi} /> : null;

  return (
    <div className="cz-sidebar__account-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`cz-sidebar__account-main${open ? ' is-open' : ''}`}
        onClick={() => (open ? close() : setOpen(true))}
        aria-label="账户菜单"
        aria-haspopup="true"
        aria-expanded={open}
      >
        <AccountFace account={account} />
        <span className={`cz-sidebar__account-chev${open ? ' is-open' : ''}`} aria-hidden="true">
          <Icon name="chevron-up" size={14} />
        </span>
      </button>

      {mounted && (
        <div
          ref={menuRef}
          className={`cz-sidebar__menu cz-sidebar__menu--up cz-acct-menu cz-pop${leaving ? ' is-leaving' : ''}`}
          role="group"
          aria-label="账号"
          {...leavingProps(leaving)}
          style={{ '--pop-origin': 'bottom left', '--pop-dy': '4px' } as CSSProperties}
        >
          <QuotaBoard
            groups={board}
            loading={data === null && !error}
            updatedAt={boardUpdatedAt({ agy: agyData?.installed ? agyList : null, codebuddy: codebuddyData?.installed ? codebuddyList : null, dsh: dshData?.installed ? dshList : null, fetchedAt })}
            now={now}
            refreshing={refreshing}
            onRefresh={refreshBoard}
            card={card.bind}
            notice={!manage && notice}
            empty={
              hasAnyAccount ? (
                <div className="cz-qb-empty">
                  <span className="cz-qb-empty__title">还没有选择要显示的账号</span>
                  <span className="cz-qb-empty__desc">在管理账号里打开「在额度面板显示」</span>
                </div>
              ) : (
                <div className="cz-acct-pick-empty cz-acct-pick-empty--action">
                  <span>没有可用的账号，可在「管理账号」中登录</span>
                  <button type="button" className="cz-acct-empty-btn" onClick={openManage}>添加账号</button>
                </div>
              )
            }
            footer={
              <>
                {vaultRow && (
                  <VaultBoardFoot
                    tone={vaultRow.tone}
                    state={vaultRow.short}
                    onClick={() => {
                      close();
                      openVaultDialog();
                    }}
                  />
                )}
                <QuotaBoardFoot onClick={openManage} />
              </>
            }
          />
        </div>
      )}

      <AccountCardLayer ctrl={card}>{cardBody}</AccountCardLayer>

      {manage && (
        <AccountManager
          data={data}
          agyData={agyData}
          codexData={codexData}
          codebuddyData={codebuddyData}
          dshData={dshData}
          error={error}
          quotas={quotas}
          kiroBalances={kiroBalances}
          now={now}
          version={version}
          agySwitching={agySwitching}
          codexSwitching={codexSwitching}
          codebuddySwitching={codebuddySwitching}
          dshSwitching={dshSwitching}
          covered={!!dialog || !!modelMap}
          notice={notice}
          onClose={() => {
            setManage(false);
            setError(null);
          }}
          onToggleQuota={toggleQuota}
          onAdd={add}
          onRelogin={relogin}
          onEditApi={editApi}
          onEditGroupModelMap={editGroupModelMap}
          onEditModelMap={editModelMap}
          onRename={rename}
          onSetApiTag={setApiTag}
          onRemove={remove}
          onDedupe={async () => {
            const r = await api.dedupeAccounts();
            loadClaude();
            return r;
          }}
          onSwitchAgy={pickAgy}
          onReloginAgy={reloginAgy}
          onRenameAgy={renameAgy}
          onRemoveAgy={removeAgy}
          agyTesting={agyTesting}
          agyTestResults={agyTestResults}
          onTestAgy={testAgy}
          onToggleAgyResetProbe={toggleAgyResetProbe}
          onRunAgyResetProbe={runAgyResetProbe}
          accountTesting={accountTesting}
          accountTestResults={accountTestResults}
          onTestAccount={testAnyAccount}
          onToggleResetProbe={toggleResetProbe}
          onRunResetProbe={runResetProbe}
          onDedupeAgy={async () => {
            const r = await api.dedupeAgyAccounts();
            loadAgy();
            return r;
          }}
          onSwitchCodex={pickCodex}
          onReloginCodex={reloginCodex}
          onRenameCodex={renameCodex}
          onRemoveCodex={removeCodex}
          onDedupeCodex={async () => {
            const r = await api.dedupeCodexAccounts();
            loadCodex();
            return r;
          }}
          onSwitchCodeBuddy={pickCodeBuddy}
          onReloginCodeBuddy={reloginCodeBuddy}
          onRenameCodeBuddy={renameCodeBuddy}
          onUseCodeBuddyMain={makeCodeBuddyMain}
          onRemoveCodeBuddy={removeCodeBuddy}
          onDedupeCodeBuddy={async () => {
            const r = await api.dedupeCodeBuddyAccounts();
            loadCodeBuddy();
            return r;
          }}
          onSwitchDsh={pickDsh}
          onReloginDsh={reloginDsh}
          onRenameDsh={renameDsh}
          onRemoveDsh={removeDsh}
          onDedupeDsh={async () => {
            const r = await api.dedupeDshAccounts();
            loadDsh();
            return r;
          }}
          piData={piData}
          piSwitching={piSwitching}
          onSwitchPi={pickPi}
          onReloginPi={reloginPi}
          onRenamePi={renamePi}
          onRemovePi={removePi}
          onDedupePi={async () => {
            const r = await api.dedupePiAccounts();
            loadPi();
            return r;
          }}
          delegateDefaultBusy={delegateDefaultBusy}
          disabledBusy={disabledBusy}
          maxRunsBusy={maxRunsBusy}
          onSetDisabled={(family, id, disabled) => void setDisabled(family, id, disabled)}
          onSetMaxRuns={(family, id, maxRuns) => void setMaxRuns(family, id, maxRuns)}
          onSetDelegateDefault={(group, accountId) => void setDelegateDefault(group, accountId)}
        />
      )}

      {(() => {
        if (!dialog) return null;
        const canSwitch = !dialog.relogin && !dialog.editApi && !dialog.resume;
        const targetSeg = canSwitch ? (
          <AddTargetSeg
            target={targetOf(dialog.kind)}
            onChange={switchTarget}
            agyDisabled={!agyData?.installed}
            codexDisabled={!codexData?.installed}
            codebuddyDisabled={!codebuddyData?.installed}
            dshDisabled={!dshData?.installed}
            piDisabled={!piData?.installed}
          />
        ) : undefined;
        const onChangeKind = canSwitch ? switchClaudeKind : undefined;

        const content = (() => {
          switch (dialog.kind) {
          case 'login':
            return (
              <AccountDialog
                relogin={dialog.relogin}
                resume={dialog.resume}
                targetSeg={targetSeg}
                onChangeKind={onChangeKind}
                enter={dialog.enter}
                onClose={closeDialog}
                onDone={onDialogDone}
              />
            );
          case 'api':
            return (
              <ApiAccountDialog
                tagOptions={apiTagOptions}
                edit={dialog.editApi}
                targetSeg={targetSeg}
                onChangeKind={onChangeKind}
                enter={dialog.enter}
                onClose={closeDialog}
                onDone={loadClaude}
              />
            );
          case 'kiro':
            return (
              <KiroAccountDialog
                relogin={dialog.relogin}
                resume={dialog.resume}
                targetSeg={targetSeg}
                onChangeKind={onChangeKind}
                enter={dialog.enter}
                onClose={closeDialog}
                onDone={onDialogDone}
              />
            );
          case 'agy':
            return (
              <AgyAccountDialog
                relogin={dialog.relogin}
                resume={dialog.resume}
                targetSeg={targetSeg}
                enter={dialog.enter}
                onClose={closeDialog}
                onDone={onDialogDone}
                onSwitch={dialogSwitchAgy}
              />
            );
          case 'codex':
            return (
              <CodexAccountDialog
                relogin={dialog.relogin}
                resume={dialog.resume}
                remote={remote}
                targetSeg={targetSeg}
                enter={dialog.enter}
                onClose={closeDialog}
                onDone={onDialogDone}
                onSwitch={dialogSwitchCodex}
              />
            );
          case 'codebuddy':
            return (
              <CodeBuddyAccountDialog
                relogin={dialog.relogin}
                resume={dialog.resume}
                localImport={codebuddyData?.localImport ?? null}
                targetSeg={targetSeg}
                enter={dialog.enter}
                onClose={closeDialog}
                onDone={onDialogDone}
                onSwitch={dialogSwitchCodeBuddy}
              />
            );
          case 'dsh':
            return (
              <DshAccountDialog
                relogin={dialog.relogin}
                resume={dialog.resume}
                method={dialog.dshMethod}
                remote={remote}
                targetSeg={targetSeg}
                enter={dialog.enter}
                onClose={closeDialog}
                onDone={onDialogDone}
                onSwitch={dialogSwitchDsh}
              />
            );
          case 'pi':
            return (
              <PiAccountDialog
                relogin={dialog.relogin}
                resume={dialog.resume}
                targetSeg={targetSeg}
                enter={dialog.enter}
                onClose={closeDialog}
                onDone={onDialogDone}
                onSwitch={dialogSwitchPi}
              />
            );
          }
        })();
        return <AuthProfileProvider value={authProfileCtx}>{content}</AuthProfileProvider>;
      })()}
      {modelMap && (
        <ModelMapDialog account={modelMap} onClose={() => setModelMap(null)} onDone={loadClaude} />
      )}
    </div>
  );
}
