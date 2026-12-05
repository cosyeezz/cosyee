// 左下角账户栏 + 账号弹层（向上弹出）。
// 弹层顶部是模式切换（切换模式 / 并行模式）+ 已登录的 Claude 订阅 / API / Kiro 分组（点击切换主账号），
// 每个账号一行名字 + 一条最先重置的额度「5h ━━━ 94% 2小时14分后」，悬停显示详情卡（AccountCard）；
// 下面用分隔线隔开 Antigravity / Codex / CodeBuddy / DeepSeek 分组（仅展示额度与悬停详情，不可点击切换；未安装或无已登录账号时不显示）；
// 底部是「管理账号」（AccountManager：全部账号的卡片、添加、编辑、改名、移除、清理重复、kiro.rs 引擎）、外观。
// 状态和接口调用都在这里，弹层和管理面板共用。
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  type Account, type AccountApiInfo, type AccountEntry, type AccountList, type ApiModelMap, type AccountLogin,
  type AgyAccountEntry, type AgyAccountList, type CodexAccountEntry, type CodexAccountList,
  type AccountFamily, type CodeBuddyAccountEntry, type CodeBuddyAccountList, type DelegateAccountGroup, type DshAccountEntry, type DshAccountList,
  type PiAccountEntry, type PiAccountList, type PiLoginMethod,
} from '@cosyee/shared';
import { leavingProps, usePresence } from '../motion/usePresence';
import { api, ApiError, socket } from '../../core/api';
import { BrandIcon } from '../icons/BrandIcon';
import { Icon } from '../icons/Icon';
import { AccountCardLayer, AgyCardBody, ClaudeCardBody, CodeBuddyCardBody, CodexCardBody, DshCardBody, PiCardBody, useAccountCard } from './AccountCard';
import { AccountDialog } from './AccountDialog';
import { AgyAccountDialog } from './AgyAccountDialog';
import { ApiAccountDialog } from './ApiAccountDialog';
import { CodeBuddyAccountDialog } from './CodeBuddyAccountDialog';
import { CodexAccountDialog } from './CodexAccountDialog';
import { DshAccountDialog } from './DshAccountDialog';
import { PiAccountDialog } from './PiAccountDialog';
import { KiroAccountDialog } from './KiroAccountDialog';
import { ModelMapDialog, type ModelMapDialogProps } from './ModelMapDialog';
import { AccountManager, type AddDialogKind } from './AccountManager';
import { AccountModeSwitch } from './AccountModeSwitch';
import { AutoSwitchToggle } from './AutoSwitchToggle';
import {
  agyWindows, claudeWindows, codebuddyWindows, creditBriefWindow, codexWindows, DshBalanceBrief, kiroWindow, nearestWindow, QuotaBrief, type KiroBalanceState, type QuotaState,
} from './AccountQuota';
import {
  ActiveMark, agyTitle, Avatar, claudeKind, claudeUsable, isApiAccess, codebuddyTitle, codexPlan, codexTitle, dshTitle, entryTitle, piPlan, piTitle, IssueChip, kiroIssue, loginPending, msg, PlanChip, planChip, type ClaudeKind,
} from './accountParts';
import { ThemeSwitch } from './ThemeSwitch';
import { useDismiss } from './useDismiss';

export {
  agyRemoveBlock, agySubtitle, agyTitle, apiHost, apiMapNote, claudeRemoveBlock, codexPlan, codexRemoveBlock, codexSubtitle, codexTitle, entrySubtitle, entryTitle, piPlan, piRemoveBlock, piSubtitle, piTitle, planChip,
} from './accountParts';

export interface AccountMenuProps {
  account: Account | null;
  /** 账号信息有变化但没有整页刷新时递增：弹层 / 管理面板开着就重读列表 */
  version?: number;
  /** 是否远程访问（bootstrap.remote）：Codex 登录对话框默认选设备码 */
  remote?: boolean;
  /** 由侧栏占位触发器点击后懒加载挂载时直接展开弹层 */
  initialOpen?: boolean;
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

const MAIN_GROUPS: { kind: ClaudeKind; title: string; tip: string }[] = [
  { kind: 'claude', title: 'Claude 订阅', tip: 'claude.ai 订阅账号' },
  { kind: 'api', title: 'API', tip: 'API 接入账号：API Key、Kiro、CodeBuddy 主账号' },
];

/** 弹层里的一个账号：名字、套餐，右端是选中勾 / 切换中和问题标签，下面一条最近额度。
 *  同组的行共用一套列（CSS subgrid）：套餐标签排成一列，问题标签靠右、和下面的百分比右对齐 */
function PickRow({
  title, plan, tag, issue, active, busy, disabled, quota, card, onPick,
}: {
  title: string;
  plan?: string | null;
  /** API 接入账号的类型标签 */
  tag?: string | null;
  /** 红色问题标签（Kiro 额度用完 / 已停用） */
  issue?: string | null;
  active: boolean;
  busy: boolean;
  disabled: boolean;
  quota: ReactNode;
  /** 悬浮详情卡的事件绑定 */
  card: ReturnType<ReturnType<typeof useAccountCard>['bind']>;
  onPick: () => void;
}) {
  const state = busy ? <span className="cz-sidebar__acct-tag">切换中…</span> : active ? <ActiveMark /> : null;
  return (
    <button
      type="button"
      className={`cz-acct-pick${active ? ' is-active' : ''}`}
      aria-current={active ? 'true' : undefined}
      disabled={disabled}
      {...card}
      onClick={onPick}
    >
      <span className="cz-acct-pick__name"><b>{title}</b></span>
      <PlanChip plan={plan} tip={false} />
      {tag && <span className="cz-sidebar__acct-tag" title="类型">{tag}</span>}
      {(state || issue) && (
        <span className="cz-acct-pick__end">
          {state}
          <IssueChip text={issue} />
        </span>
      )}
      {quota}
    </button>
  );
}

/** 弹层里的只读账号行（Antigravity）：展示名字、套餐、最近额度与悬浮详情卡，点击不触发任何操作 */
function DisplayRow({
  title, plan, quota, card,
}: {
  title: string;
  plan?: string | null;
  quota: ReactNode;
  card: ReturnType<ReturnType<typeof useAccountCard>['bind']>;
}) {
  return (
    <div className="cz-acct-pick cz-acct-pick--readonly" {...card}>
      <span className="cz-acct-pick__name"><b>{title}</b></span>
      <PlanChip plan={plan} tip={false} />
      {quota}
    </div>
  );
}

export function AccountMenu({ account, version = 0, remote = false, initialOpen = false }: AccountMenuProps) {
  const [open, setOpen] = useState(initialOpen);
  /** 管理账号面板 */
  const [manage, setManage] = useState(false);
  const [data, setData] = useState<AccountList | null>(null);
  const [agyData, setAgyData] = useState<AgyAccountList | null>(null);
  const [codexData, setCodexData] = useState<CodexAccountList | null>(null);
  const [codebuddyData, setCodeBuddyData] = useState<CodeBuddyAccountList | null>(null);
  const [dshData, setDshData] = useState<DshAccountList | null>(null);
  const [piData, setPiData] = useState<PiAccountList | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** 切换被执行中的会话拦下：等用户决定是否强制切换 */
  const [confirm, setConfirm] = useState<{ id: string; running: number } | null>(null);
  const [switching, setSwitching] = useState<string | null>(null);
  /** 全局切换在等执行中的会话到安全点：还剩几个、切到哪个账号 */
  const [globalWait, setGlobalWait] = useState<{ n: number; to: string | null; forcing: boolean } | null>(null);
  useEffect(() => socket.on((m) => {
    if (m.t !== 'account-switch' || m.sessionId !== '*') return;
    if (m.state === 'waiting' && (m.waiting ?? 0) > 0) {
      setGlobalWait((g) => ({ n: m.waiting ?? 0, to: m.to ?? null, forcing: g?.forcing ?? false }));
    } else setGlobalWait(null);
  }), []);
  const [agySwitching, setAgySwitching] = useState<string | null>(null);
  const [codexSwitching, setCodexSwitching] = useState<string | null>(null);
  const [codebuddySwitching, setCodeBuddySwitching] = useState<string | null>(null);
  const [dshSwitching, setDshSwitching] = useState<string | null>(null);
  const [piSwitching, setPiSwitching] = useState<string | null>(null);
  const [delegateDefaultBusy, setDelegateDefaultBusy] = useState<string | null>(null);
  const [disabledBusy, setDisabledBusy] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  /** 正在编辑模型映射的账号 */
  const [modelMap, setModelMap] = useState<ModelMapDialogProps['account'] | null>(null);
  /** 弹层或管理面板开着时每分钟推进一次，驱动额度重置倒计时与到期提示刷新 */
  const [now, setNow] = useState(() => Date.now());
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
    setConfirm(null);
    setError(null);
  }, []);
  useDismiss(open && !dialog && !manage, wrapRef, close);

  const loadClaude = useCallback(() => {
    const seq = ++claudeSeq.current;
    api.accounts().then(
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
    api.agyAccounts(refresh).then(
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
    api.codexAccounts(refresh).then(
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
    api.codebuddyAccounts(refresh).then(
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
    api.dshAccounts(refresh).then(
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
    api.piAccounts().then(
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
  const load = useCallback((refresh = false) => {
    loadClaude();
    loadAgy(refresh);
    loadCodex(refresh);
    loadCodeBuddy(refresh);
    loadDsh(refresh);
    loadPi();
  }, [loadClaude, loadAgy, loadCodex, loadCodeBuddy, loadDsh, loadPi]);

  // 打开（弹层或管理面板，从弹层切到管理面板不算重新打开）：强制查一次额度；开着时 version 变化：只重读
  const wasShown = useRef(false);
  /** 每次打开递增；额度请求按「本次打开」去重 */
  const openSeq = useRef(0);
  useEffect(() => {
    if (shown && !wasShown.current) {
      openSeq.current++;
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

  const parallel = data?.mode === 'parallel';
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
  }, [shown, quotaIds]);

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
  }, [shown, kiroBalanceIds]);

  const doSwitch = async (id: string, force = false) => {
    setError(null);
    setConfirm(null);
    setSwitching(id);
    try {
      await api.switchAccount(id, force);
      if (!aliveRef.current) return;
      if (parallel) {
        setSwitching(null);
        loadClaude();
        if (!manage) close();
      } else accountPage.reload();
    } catch (e) {
      if (!aliveRef.current) return;
      setSwitching(null);
      if (e instanceof ApiError && e.status === 409 && typeof e.data.running === 'number') {
        setConfirm({ id, running: e.data.running });
      } else setError(msg(e));
    }
  };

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

  const pick = (a: AccountEntry) => {
    if (switching) return;
    if (a.active) {
      close();
      return;
    }
    void doSwitch(a.id);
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
  const onDialogDone = useCallback(() => {
    loginDone.current = true;
    load();
  }, [load]);

  const openDialog = useCallback((d: DialogState) => {
    loginDone.current = false;
    setDialog(d);
  }, []);

  useEffect(() => {
    if (consumeAddKiroParam()) openDialog({ kind: 'kiro', resume: null });
  }, [openDialog]);

  const closeDialog = () => {
    const reload = (dialog?.kind === 'login' || dialog?.kind === 'kiro') && !!dialog.relogin?.active && loginDone.current;
    setDialog(null);
    if (reload) accountPage.reload();
    else load();
  };

  const dialogSwitchClaude = (id: string) => {
    setDialog(null);
    if (!manage) setOpen(true);
    void doSwitch(id);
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
  const add = (kind: AddDialogKind) => {
    if (kind === 'login') {
      const l = data?.login ?? null;
      const resume = loginPending(l) ? l : null;
      openDialog({ kind, relogin: claudeReloginOf(resume), resume });
    } else if (kind === 'agy') {
      const l = agyData?.login ?? null;
      const resume = loginPending(l) ? l : null;
      openDialog({ kind, relogin: agyReloginOf(resume), resume });
    } else if (kind === 'codex') {
      const l = codexData?.login ?? null;
      const resume = loginPending(l) ? l : null;
      openDialog({ kind, relogin: codexReloginOf(resume), resume });
    } else if (kind === 'codebuddy') {
      const l = codebuddyData?.login ?? null;
      const resume = loginPending(l) ? l : null;
      openDialog({ kind, relogin: codebuddyReloginOf(resume), resume });
    } else if (kind === 'dsh') {
      const l = dshData?.login ?? null;
      const resume = loginPending(l) ? l : null;
      openDialog({ kind, relogin: dshReloginOf(resume), resume });
    } else if (kind === 'pi') {
      const l = piData?.login ?? null;
      const resume = loginPending(l) ? l : null;
      openDialog({ kind, relogin: piReloginOf(resume), resume });
    } else openDialog({ kind, resume: null });
  };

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

  const remove = (a: AccountEntry) => {
    setError(null);
    api.removeAccount(a.id).then(() => loadClaude(), (e) => setError(msg(e)));
  };

  const removeAgy = (a: AgyAccountEntry) => {
    setError(null);
    api.removeAgyAccount(a.id).then(() => loadAgy(), (e) => setError(msg(e)));
  };

  const removeCodex = (a: CodexAccountEntry) => {
    setError(null);
    api.removeCodexAccount(a.id).then(() => loadCodex(), (e) => setError(msg(e)));
  };

  const removeCodeBuddy = (a: CodeBuddyAccountEntry) => {
    setError(null);
    api.removeCodeBuddyAccount(a.id).then(() => loadCodeBuddy(), (e) => setError(msg(e)));
  };

  const removeDsh = (a: DshAccountEntry) => {
    setError(null);
    api.removeDshAccount(a.id).then(() => loadDsh(), (e) => setError(msg(e)));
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

  const removePi = (a: PiAccountEntry) => {
    setError(null);
    api.removePiAccount(a.id).then(() => loadPi(), (e) => setError(msg(e)));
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

  const confirmEntry = confirm ? list.find((a) => a.id === confirm.id) : undefined;
  const confirmName = confirmEntry ? entryTitle(confirmEntry) : '该账号';
  const confirmBar = confirm && (
    <div className="cz-sidebar__acct-confirm" role="alert">
      <div className="cz-sidebar__confirm-text">
        有 {confirm.running} 个会话正在执行，切换到「{confirmName}」会停止它们。
      </div>
      <div className="cz-sidebar__confirm-btns">
        <button type="button" className="cz-sidebar__confirm-btn" onClick={() => setConfirm(null)}>取消</button>
        <button
          type="button"
          className="cz-sidebar__confirm-btn cz-sidebar__confirm-btn--danger"
          onClick={() => void doSwitch(confirm.id, true)}
        >
          强制切换
        </button>
      </div>
    </div>
  );
  const waitEntry = globalWait?.to ? list.find((a) => a.id === globalWait.to) : undefined;
  const waitBar = globalWait && (
    <div className="cz-sidebar__acct-confirm" role="status">
      <div className="cz-sidebar__confirm-text">
        {globalWait.forcing
          ? `正在停止 ${globalWait.n} 个会话…`
          : `${globalWait.n} 个会话正在执行，等它们到安全点（工具调用或回复结束）后切到「${waitEntry ? entryTitle(waitEntry) : '新账号'}」。`}
      </div>
      {!globalWait.forcing && (
        <div className="cz-sidebar__confirm-btns">
          <button
            type="button"
            className="cz-sidebar__confirm-btn cz-sidebar__confirm-btn--danger"
            title="立即中断这些会话当前这一步并切换，可能要重做被中断的工具调用"
            onClick={() => {
              setGlobalWait((g) => (g ? { ...g, forcing: true } : g));
              void api.forceGlobalAccountSwitch().catch((e) => setError(msg(e)));
            }}
          >
            强制停止并切换
          </button>
        </div>
      )}
    </div>
  );
  const errorBar = error && <div className="cz-sidebar__acct-note cz-sidebar__acct-note--error">{error}</div>;
  const notice = (
    <>
      {waitBar}
      {confirmBar}
      {errorBar}
    </>
  );

  /** 弹层里的 Claude 类账号：最近额度一行 */
  const claudeBrief = (a: AccountEntry, kind: ClaudeKind) => {
    if (kind === 'claude') {
      const q = quotas[a.id];
      if (!q || q.status === 'loading') return <QuotaBrief win={null} loading />;
      return q.status === 'ok' ? <QuotaBrief win={nearestWindow(claudeWindows(q.info))} now={now} /> : null;
    }
    if (kind === 'kiro') {
      const b = kiroBalances[a.id];
      if (!b || b.status === 'loading') return <QuotaBrief win={null} loading />;
      return b.status === 'ok' ? <QuotaBrief win={kiroWindow(b.info)} now={now} /> : null;
    }
    return null;
  };

  const apiTagOptions = [...new Set(['wb', 'kiro', ...list.map((x) => x.apiTag).filter((t): t is string => !!t)])];

  const mainGroupRows = MAIN_GROUPS.map((g) => ({
    g,
    rows: list
      .filter((a) => (g.kind === 'api' ? isApiAccess(a) : claudeKind(a) === g.kind) && claudeUsable(a, now) && !a.disabled)
      .map((a) => (
        <PickRow
          key={a.id}
          title={entryTitle(a)}
          plan={claudeKind(a) === 'kiro' && planChip(a.plan)?.toLowerCase() === 'kiro' ? null : a.plan}
          tag={a.apiTag}
          issue={kiroIssue(a)}
          active={a.active}
          busy={switching === a.id}
          disabled={switching !== null && switching !== a.id}
          quota={claudeBrief(a, claudeKind(a))}
          card={card.bind(`c:${a.id}`)}
          onPick={() => pick(a)}
        />
      )),
  })).filter((x) => x.rows.length > 0);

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
    <ClaudeCardBody a={cardClaude} quota={quotas[cardClaude.id]} balance={kiroBalances[cardClaude.id]} parallel={parallel} now={now} />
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
        {account ? (
          <>
            <Avatar title={account.name} loggedIn />
            <span className="cz-sidebar__account-text">
              <span className="cz-sidebar__account-name">{account.name}</span>
              {account.plan && <span className="cz-sidebar__account-plan">{account.plan}</span>}
            </span>
          </>
        ) : (
          <>
            <Avatar title="" loggedIn={false} />
            <span className="cz-sidebar__account-text cz-sidebar__account-text--muted">未登录</span>
          </>
        )}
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
          <AccountModeSwitch mode={data?.mode ?? null} onChanged={loadClaude} />
          {data && <AutoSwitchToggle enabled={data.autoSwitch} onChanged={loadClaude} />}
          <div className="cz-sidebar__menu-list">
            {data === null && !error && <div className="cz-acct-pick-empty">正在读取…</div>}
            {data !== null && mainGroupRows.length === 0 && (
              <div className="cz-acct-pick-empty cz-acct-pick-empty--action">
                <span>没有可用的账号，可在「管理账号」中登录</span>
                <button
                  type="button"
                  className="cz-acct-empty-btn"
                  onClick={() => {
                    close();
                    setManage(true);
                  }}
                >
                  添加账号
                </button>
              </div>
            )}
            {mainGroupRows.map(({ g, rows }) => (
              <div key={g.kind} className="cz-acct-pick-sec" role="group" aria-label={g.title}>
                <div className="cz-acct-pick-grp" title={g.tip}><BrandIcon kind={g.kind} size={13} />{g.title}</div>
                {rows}
              </div>
            ))}
            {usableAgy.length > 0 && (
              <>
                <div className="cz-sidebar__menu-sep" />
                <div className="cz-acct-pick-sec cz-acct-pick-sec--readonly" role="group" aria-label="Antigravity">
                  <div className="cz-acct-pick-grp" title="子代理委派账号可在右侧子代理面板中配置">
                    <BrandIcon kind="agy" size={13} />
                    <span>Antigravity</span>
                    <span className="cz-acct-pick-grp__tag">仅展示</span>
                  </div>
                  {usableAgy.map((a) => {
                    const win = a.quota && (a.quota.groups ?? []).length > 0 ? nearestWindow(agyWindows(a.quota)) : null;
                    return (
                      <DisplayRow
                        key={a.id}
                        title={agyTitle(a)}
                        plan={a.plan}
                        quota={win ? <QuotaBrief win={win} now={now} /> : null}
                        card={card.bind(`g:${a.id}`)}
                      />
                    );
                  })}
                </div>
              </>
            )}
            {usableCodex.length > 0 && (
              <>
                <div className="cz-sidebar__menu-sep" />
                <div className="cz-acct-pick-sec cz-acct-pick-sec--readonly" role="group" aria-label="Codex">
                  <div className="cz-acct-pick-grp" title="子代理委派账号可在右侧子代理面板中配置">
                    <BrandIcon kind="codex" size={13} />
                    <span>Codex</span>
                    <span className="cz-acct-pick-grp__tag">仅展示</span>
                  </div>
                  {usableCodex.map((a) => {
                    const win = a.authMode !== 'apiKey' && a.quota ? nearestWindow(codexWindows(a.quota)) : null;
                    return (
                      <DisplayRow
                        key={a.id}
                        title={codexTitle(a)}
                        plan={codexPlan(a)}
                        quota={win ? <QuotaBrief win={win} now={now} /> : null}
                        card={card.bind(`x:${a.id}`)}
                      />
                    );
                  })}
                </div>
              </>
            )}
            {usableCodeBuddy.length > 0 && (
              <>
                <div className="cz-sidebar__menu-sep" />
                <div className="cz-acct-pick-sec cz-acct-pick-sec--readonly" role="group" aria-label="CodeBuddy">
                  <div className="cz-acct-pick-grp" title="子代理委派账号可在右侧子代理面板中配置">
                    <BrandIcon kind="codebuddy" size={13} />
                    <span>CodeBuddy</span>
                    <span className="cz-acct-pick-grp__tag">仅展示</span>
                  </div>
                  {usableCodeBuddy.map((a) => {
                    const win = creditBriefWindow(a.credits) ?? nearestWindow(codebuddyWindows(a.quota ?? [], now));
                    return (
                      <DisplayRow
                        key={a.id}
                        title={codebuddyTitle(a)}
                        plan={a.plan}
                        quota={win ? <QuotaBrief win={win} now={now} /> : null}
                        card={card.bind(`b:${a.id}`)}
                      />
                    );
                  })}
                </div>
              </>
            )}
            {usableDsh.length > 0 && (
              <>
                <div className="cz-sidebar__menu-sep" />
                <div className="cz-acct-pick-sec cz-acct-pick-sec--readonly" role="group" aria-label="DeepSeek">
                  <div className="cz-acct-pick-grp" title="子代理委派账号可在右侧子代理面板中配置">
                    <BrandIcon kind="dsh" size={13} />
                    <span>DeepSeek</span>
                    <span className="cz-acct-pick-grp__tag">仅展示</span>
                  </div>
                  {usableDsh.map((a) => (
                    <DisplayRow
                      key={a.id}
                      title={dshTitle(a)}
                      plan={a.authMode === 'apiKey' ? 'API' : null}
                      quota={<DshBalanceBrief a={a} />}
                      card={card.bind(`d:${a.id}`)}
                    />
                  ))}
                </div>
              </>
            )}
            {usablePi.length > 0 && (
              <>
                <div className="cz-sidebar__menu-sep" />
                <div className="cz-acct-pick-sec cz-acct-pick-sec--readonly" role="group" aria-label="Pi">
                  <div className="cz-acct-pick-grp" title="子代理委派账号可在右侧子代理面板中配置">
                    <BrandIcon kind="pi" size={13} />
                    <span>Pi</span>
                    <span className="cz-acct-pick-grp__tag">仅展示</span>
                  </div>
                  {usablePi.map((a) => (
                    <DisplayRow
                      key={a.id}
                      title={piTitle(a)}
                      plan={piPlan(a)}
                      quota={null}
                      card={card.bind(`p:${a.id}`)}
                    />
                  ))}
                </div>
              </>
            )}
          </div>

          {!manage && notice}

          <div className="cz-sidebar__menu-sep" />
          <button
            type="button"
            className="cz-comp-entry cz-acct-manage"
            onClick={() => {
              close();
              setManage(true);
            }}
          >
            <span className="cz-sidebar__menu-icon"><Icon name="users" size={15} /></span>
            <span className="cz-sidebar__menu-name">管理账号</span>
            <Icon name="chevron-right" size={13} />
          </button>
          <ThemeSwitch />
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
          switching={switching}
          agySwitching={agySwitching}
          codexSwitching={codexSwitching}
          codebuddySwitching={codebuddySwitching}
          dshSwitching={dshSwitching}
          covered={!!dialog || !!modelMap}
          notice={notice}
          onClose={() => {
            setManage(false);
            setConfirm(null);
            setError(null);
          }}
          onAdd={add}
          onSwitch={(a) => {
            if (!switching && !a.active) void doSwitch(a.id);
          }}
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
          onSetDisabled={(family, id, disabled) => void setDisabled(family, id, disabled)}
          onSetDelegateDefault={(group, accountId) => void setDelegateDefault(group, accountId)}
        />
      )}

      {dialog?.kind === 'login' && (
        <AccountDialog relogin={dialog.relogin} resume={dialog.resume} onClose={closeDialog} onDone={onDialogDone} onSwitch={dialogSwitchClaude} />
      )}
      {dialog?.kind === 'api' && (
        <ApiAccountDialog tagOptions={apiTagOptions} edit={dialog.editApi} onClose={closeDialog} onDone={loadClaude} onSwitch={dialogSwitchClaude} />
      )}
      {modelMap && (
        <ModelMapDialog account={modelMap} onClose={() => setModelMap(null)} onDone={loadClaude} />
      )}
      {dialog?.kind === 'kiro' && (
        <KiroAccountDialog relogin={dialog.relogin} resume={dialog.resume} onClose={closeDialog} onDone={onDialogDone} onSwitch={dialogSwitchClaude} />
      )}
      {dialog?.kind === 'agy' && (
        <AgyAccountDialog relogin={dialog.relogin} resume={dialog.resume} onClose={closeDialog} onDone={onDialogDone} onSwitch={dialogSwitchAgy} />
      )}
      {dialog?.kind === 'codex' && (
        <CodexAccountDialog relogin={dialog.relogin} resume={dialog.resume} remote={remote} onClose={closeDialog} onDone={onDialogDone} onSwitch={dialogSwitchCodex} />
      )}
      {dialog?.kind === 'codebuddy' && (
        <CodeBuddyAccountDialog
          relogin={dialog.relogin}
          resume={dialog.resume}
          localImport={codebuddyData?.localImport ?? null}
          onClose={closeDialog}
          onDone={onDialogDone}
          onSwitch={dialogSwitchCodeBuddy}
        />
      )}
      {dialog?.kind === 'dsh' && (
        <DshAccountDialog
          relogin={dialog.relogin}
          resume={dialog.resume}
          method={dialog.dshMethod}
          remote={remote}
          onClose={closeDialog}
          onDone={onDialogDone}
          onSwitch={dialogSwitchDsh}
        />
      )}
      {dialog?.kind === 'pi' && (
        <PiAccountDialog relogin={dialog.relogin} resume={dialog.resume} onClose={closeDialog} onDone={onDialogDone} onSwitch={dialogSwitchPi} />
      )}
    </div>
  );
}
