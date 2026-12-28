// 会话绑定账号的前端接线：会话行「切换账号」与标题栏账号按钮打开的确认框、对话末尾的等待提示条、
// 「交给新会话」框与停止提示条上的交接操作、会话详情的账号轨迹。组件本身不访问后端，都在这里调 api。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { DEFAULT_MAIN_ENGINE, handoffPrefKey, hasImplicitHostDefault, isUnfinishedDelegate, MAIN_ENGINE_IDS, menuModelLabel, recacheCost, type AccountList, type HandoffPrefs, type PriceTable, type SessionAccountUsageSegment, type SessionConfig, type SessionSummary, type StopInfo } from '@cosyee/shared';
import { engineModels, type EngineAccountList, type EngineAccountLists } from './useEngineData';
import { accountStore } from '../core/accounts';
import { api, type EngineId } from '../core/api';
import { initialEffort, usesAccountCatalog } from '../core/effort';
import { entryTitle, claudeUsable } from '../ui/sidebar/accountParts';
import type { RowAccountMenu } from '../ui/sidebar/SessionRowMenu';
import type { HeaderAccountMark } from '../ui/header/SessionHeader';
import type { PlanAccountMenu } from '../ui/prompt/PromptPanel';
import type { DraftAccountMenu } from '../ui/composer/DraftAccountPicker';
import { recommendAccount } from '../ui/header/accountAvail';
import { SwitchAccountDialog, defaultModelConfig, type AccountModelSource } from '../ui/header/SwitchAccountDialog';
import { HandoffDialog, type HandoffAccountOption, type HandoffTargetSource } from '../ui/header/HandoffDialog';
import type { EngineCatalog } from '../ui/composer/DraftEnginePicker';
import { handoffSummaryText, resetHandoffChoices } from '../ui/header/handoffDefaults';
import { modelOptionList, NO_MODEL_SOURCE } from '../ui/header/modelPick';
import { AccountSwitchNotice } from '../ui/flow/AccountSwitchNotice';
import { HandoffNotice, handoffWaitText } from '../ui/flow/HandoffNotice';
import type { StopHandoff } from '../ui/flow/ConversationView';
import type { StopNoticeProps } from '../ui/flow/StopNotice';
import { openNetworkPanel } from '../ui/network/open';
import { AccountTrail } from '../ui/context/AccountTrail';
import type { SessionView } from './useSessionStream';

// 正常打开直接复用，缺帧补取失败时允许重试。
function ensureAccounts() {
  void accountStore.ensure().catch(() => {});
}

function unavailableNote(data: EngineAccountList | null | undefined, a: AccountList['list'][number], now: number) {
  if (data?.unknownLogin?.has(a.id)) return '登录状态未知';
  if (!a.loggedIn) return '未登录';
  return a.loginExpiresAt != null && !claudeUsable(a, now) ? '登录已过期' : undefined;
}

function quotaOf(data: EngineAccountList | null | undefined, id: string) {
  return data ? data.quotas?.[id] ?? null : undefined;
}

const FALLBACK_DEFAULTS: SessionConfig = { model: 'sonnet', effort: 'medium' };
/** 非 Claude 引擎未选模型时的默认配置 */
const engineEmptyDefaults = (e: EngineId): SessionConfig => ({ model: '', effort: initialEffort(e) });

export interface UseSessionAccountArgs {
  engine?: EngineId;
  engineAccounts?: EngineAccountLists;
  /** 引擎目录，传给交接框标出不可用的引擎 */
  engines?: EngineCatalog;
  claudeAccounts?: AccountList | null;
  engineConfigs?: Record<string, SessionConfig>;
  accounts: EngineAccountList | null;
  /** 当前选中的（非草稿）会话 */
  current: SessionSummary | null;
  /** 当前会话的流状态（id 不同时忽略） */
  view: Pick<SessionView, 'id' | 'accountSwitch' | 'stop' | 'handoff' | 'compression'>
    & Partial<Pick<SessionView, 'delegates' | 'delegatesKnown' | 'waiting' | 'queue'>> | null;
  selectSession?: (id: string, dirHint?: string) => void;
  flash?: (message: string) => void;
  running: boolean;
  pricing: PriceTable;
  model?: string | null;
  contextTokens?: number | null;
  findSession: (id: string) => SessionSummary | undefined;
  /** 按账号 id 的可选模型来源（切换框里的模型下拉用） */
  models?: Record<string, AccountModelSource | undefined>;
  /** 按弹窗选中账号读取；限时有效的调用方可在写入共享缓存前确认仍需要结果。 */
  loadModels?: (accountId: string, accept?: () => boolean) => void | Promise<void | boolean>;
  /** 授权周期 / homeDir 标识；变化时清掉旧身份弹窗、缓存与迟到请求 */
  identity?: string;
  /** 各账号最后一次用的模型配置 / 全局默认配置（切换框里模型的默认值） */
  accountConfigs?: Record<string, SessionConfig>;
  defaults?: SessionConfig | null;
  /** 当前会话的模型 / 思考程度（交接框「整理用」的默认值） */
  config?: SessionConfig | null;
}

interface DialogState {
  sessionId: string;
  initial: string | null;
}

function sessionEngine(s: SessionSummary): EngineId {
  return s.engine ?? s.config?.engine ?? DEFAULT_MAIN_ENGINE;
}

function fromLabel(s: SessionSummary, id: string, accounts?: AccountList | null) {
  const entry = accounts?.list.find(a => a.id === id);
  if (entry) return entryTitle(entry);
  if (accounts || s.accountMissing) return '已移除的账号';
  return id === 'default' ? '默认账号' : id;
}

// 非 Claude 引擎的模型来源 / 记忆按「引擎:账号」存，这里摊成按账号 id
const byAccount = <T,>(e: EngineId, data: EngineAccountList | null, values?: Record<string, T>) => Object.fromEntries((data?.list ?? []).flatMap(a => {
  const value = values?.[handoffPrefKey(e, a.id)];
  return value ? [[a.id, value]] : [];
}));

export function useSessionAccount({ engine = DEFAULT_MAIN_ENGINE, accounts, engineAccounts, engines, claudeAccounts, identity, engineConfigs, current, view, selectSession, flash, running, pricing, model, contextTokens, findSession, models, loadModels, accountConfigs, defaults, config }: UseSessionAccountArgs) {
  const list = accounts?.list;
  const activeId = list?.find((a) => a.active)?.id ?? null;
  const lists = useMemo<EngineAccountLists>(() => ({
    claude: claudeAccounts, [engine]: accounts, ...engineAccounts,
  }), [claudeAccounts, engine, accounts, engineAccounts]);
  const labelOf = useCallback((id: string) => {
    const entry = list?.find(a => a.id === id);
    return entry ? entryTitle(entry) : list ? '已移除的账号' : id === 'default' ? '默认账号' : id;
  }, [list]);

  // 可选账号：停用的账号不出现在任何选择列表里（labelOf 仍用全量列表，已停用账号的名字照常显示）
  const selectable = useMemo(() => (list ?? []).filter((a) => !a.disabled), [list]);

  const options = useMemo(() => {
    const now = Date.now();
    return selectable.map((a) => {
      const note = unavailableNote(accounts, a, now);
      return { id: a.id, label: entryTitle(a), disabled: !!note, note };
    });
  }, [selectable, accounts]);

  const [dialog, setDialog] = useState<DialogState | null>(null);
  const openDialog = useCallback((s: SessionSummary, initial: string | null) => {
    setDialog({ sessionId: s.id, initial });
  }, []);

  // 打开绑定了已移除账号的会话时自动弹一次切换框（每次打开该会话最多一次）
  const promptedSessionRef = useRef<string | null>(null);
  const currentId = current?.id ?? null;
  const currentAccountMissing = !!current?.accountMissing || !!(current?.account && list && !selectable.some(a => a.id === current.account));
  useEffect(() => {
    if (!currentId || !currentAccountMissing) {
      if (promptedSessionRef.current !== null && (promptedSessionRef.current !== currentId || !currentAccountMissing)) {
        promptedSessionRef.current = null;
      }
      return;
    }
    if (!list || !current) return;
    if (promptedSessionRef.current === currentId) return;
    promptedSessionRef.current = currentId;
    openDialog(current, null);
  }, [currentId, currentAccountMissing, current, list, openDialog]);

  // 交给新会话：交接设置记忆按原账号取，打开交接框或额度等待时读
  const [prefs, setPrefs] = useState<HandoffPrefs | null>(null);
  const identityRef = useRef(identity);
  const identityEpoch = useRef(0);
  const loadPrefs = useCallback(() => {
    const epoch = identityEpoch.current;
    return api.handoffPrefs().then((p) => {
      if (epoch === identityEpoch.current) setPrefs(p);
      return p;
    }).catch(() => ({} as HandoffPrefs));
  }, []);
  // 交接框：prefs 读到后才渲染（框内默认值只在打开时算一次）
  const [handoff, setHandoff] = useState<{ sessionId: string; pref: HandoffPrefs | null; mode: 'run' | 'settings' } | null>(null);
  const openHandoff = useCallback((s: SessionSummary, mode: 'run' | 'settings' = 'run') => {
    const epoch = identityEpoch.current;
    const sessionId = s.id;
    setHandoff({ sessionId, pref: null, mode });
    void loadPrefs().then((p) => {
      if (epoch === identityEpoch.current) setHandoff((h) => (h && h.sessionId === sessionId ? { ...h, pref: p } : h));
    });
  }, [loadPrefs]);
  const multi = !!list && selectable.length >= 2;
  const rowMenus = useMemo(() => {
    const menus = new Map<EngineId, { normal: RowAccountMenu; missing: RowAccountMenu; enabled: Set<string> }>();
    for (const eng of Object.keys(lists) as EngineId[]) {
      const data = lists[eng];
      if (!data) continue;
      const labels = new Map(data.list.map(a => [a.id, entryTitle(a)]));
      const enabled = new Set(data.list.filter(a => !a.disabled).map(a => a.id));
      const count = enabled.size;
      const onSwitch = (s: SessionSummary) => openDialog(s, null);
      const normal: RowAccountMenu = {
        active: data.list.find(a => a.active)?.id ?? null,
        labelOf: id => labels.get(id) ?? '已移除的账号',
        onSwitch: count >= 2 ? onSwitch : undefined,
        onHandoff: s => openHandoff(s),
      };
      menus.set(eng, { enabled, normal, missing: count === 1 ? { ...normal, onSwitch } : normal });
    }
    return menus;
  }, [lists, openDialog, openHandoff]);
  const rowAccountOf = useCallback((s: SessionSummary) => {
    const menu = rowMenus.get(sessionEngine(s));
    return s.accountMissing || (s.account && !menu?.enabled.has(s.account)) ? menu?.missing : menu?.normal;
  }, [rowMenus]);
  const rowAccount = rowMenus.get(engine)?.normal;

  // 计划卡「选择账号」：可选账号不含当前会话的账号，一个都不剩就不显示按钮；额度与会话切换框共用同一份数据
  const planAccounts = useMemo<PlanAccountMenu | undefined>(() => {
    if (!multi || !current || !list) return undefined;
    const cur = current.account ?? activeId;
    const targets = options.filter(a => a.id !== cur).map(a => ({ ...a, quota: quotaOf(accounts, a.id) }));
    if (!targets.length) return undefined;
    return { from: cur ? { id: cur, label: labelOf(cur) } : null, targets, onOpen: ensureAccounts };
  }, [multi, current, activeId, list, options, accounts, labelOf]);

  // 新会话底栏「选择账号」：列出全部账号；只有一个账号时不显示
  const draftAccounts = useMemo<DraftAccountMenu | undefined>(() => {
    if (!list || (hasImplicitHostDefault(engine) ? !multi : !selectable.length)) return undefined;
    const targets = options.map(a => ({ ...a, quota: quotaOf(accounts, a.id) }));
    const defaultLabel = activeId ? labelOf(activeId) : '默认账号';
    return { defaultLabel, targets, onOpen: ensureAccounts };
  }, [engine, multi, list, selectable, options, accounts, activeId, labelOf]);

  // 当前会话的切换状态：流里的事件优先，刷新页面后由会话摘要里的 accountSwitching 补上
  const live = view && current && view.id === current.id ? view : null;
  const stop: StopInfo | null = live?.stop ?? null;
  const compacting = stop?.state === 'compacting';
  const sw = live?.accountSwitch ?? null;
  // 本次订阅里收到过该会话的切换事件后，以流为准：done / cancelled 清空后不再回落到可能过期的摘要
  const [liveSeen, setLiveSeen] = useState<string | null>(null);
  if (sw && current && liveSeen !== current.id) setLiveSeen(current.id);
  const summarySwitching = current && liveSeen !== current.id ? current.accountSwitching ?? null : null;
  const pendingTo = sw?.state === 'waiting' ? sw.to ?? null : sw ? null : summarySwitching?.to ?? null;

  const headerMark = useMemo<HeaderAccountMark | null>(() => {
    if (!current || (!multi && !currentAccountMissing)) return null;
    const acct = current.account ?? activeId;
    return {
      label: acct ? labelOf(acct) : '',
      switching: pendingTo ? labelOf(pendingTo) : null,
      onOpen: () => openDialog(current, null),
    };
  }, [current, currentAccountMissing, multi, activeId, labelOf, pendingTo, openDialog]);

  // 失败提示可关闭：按错误内容记住已关闭的那一条
  const [dismissed, setDismissed] = useState<string | null>(null);
  const failKey = sw?.state === 'failed' ? `${current?.id}:${sw.to}:${sw.error ?? ''}` : null;
  let notice: ReactNode = null;
  // 额度压缩的临时切出和切回也会广播换号事件，此时不能强制换号。
  if (current && pendingTo && !compacting) {
    const id = current.id;
    notice = (
      <AccountSwitchNotice
        key={`${id}:${pendingTo}`}
        state="waiting"
        to={labelOf(pendingTo)}
        phase={sw?.phase ?? null}
        onCancel={() => { void api.cancelSessionAccountSwitch(id).catch(() => {}); }}
        onForce={() => { void api.forceSessionAccountSwitch(id).catch(() => {}); }}
      />
    );
  } else if (current && !compacting && sw?.state === 'failed' && failKey !== dismissed) {
    notice = (
      <AccountSwitchNotice
        state="failed"
        to={sw.to ? labelOf(sw.to) : '目标账号'}
        error={sw.error ?? null}
        onDismiss={() => setDismissed(failKey)}
      />
    );
  }

  const progress = live?.handoff;
  const transferring = progress?.state === 'wrapping' || progress?.state === 'preparing';
  const liveId = live?.id;
  const handoffNotice = useMemo(() => liveId && progress ? (
    <HandoffNotice
      key={`${liveId}:${progress.state}:${progress.newSessionId ?? progress.error ?? ''}`}
      info={progress}
      onCancel={() => api.cancelHandoff(liveId)}
      onOpen={selectSession && (id => selectSession(id, current?.cwd))}
    />
  ) : null, [liveId, progress, selectSession, current?.cwd]);
  // 交接过程中可能临时切到整理账号，不提供强制停止和换号操作。
  if (handoffNotice) {
    notice = transferring || !notice ? handoffNotice : <>{handoffNotice}{notice}</>;
  }

  const curAccount = current ? current.account ?? activeId ?? null : null;
  const onHandoff = useMemo(() => (current && list ? () => openHandoff(current) : undefined), [current, list, openHandoff]);

  // 停止提示只读交接设置，说明文字和压缩选项复用已有映射和列表，不启动模型探测。
  const actionable = !!stop && stop.state !== 'retrying' && !compacting;
  const resetFrom = actionable ? stop.account ?? curAccount : null;
  const suggested = stop?.suggest && options.find(a => a.id === stop.suggest?.account);
  const quota = suggested && quotaOf(accounts, suggested.id);
  const suggestAccount = suggested && quota ? recommendAccount([{ ...suggested, quota }], curAccount) : null;
  const [, refreshAdvice] = useState(0);
  const deadline = suggestAccount && quota ? Math.min(...quota.map(w => w.adviceUntil ?? Infinity)) : Infinity;
  useEffect(() => {
    if (!Number.isFinite(deadline) || deadline <= Date.now()) return;
    const timer = window.setTimeout(() => refreshAdvice(n => n + 1), deadline - Date.now());
    return () => window.clearTimeout(timer);
  }, [deadline]);
  useEffect(() => {
    if (resetFrom) void loadPrefs();
  }, [engine, resetFrom, loadPrefs, identity]);
  // 换号、交接与额度压缩共用列表；主线弹窗只请求当前选中项，停止提示本身不预取。
  const [sources, setSources] = useState<Record<string, AccountModelSource>>({});
  const requests = useRef(new Map<string, Promise<AccountModelSource | undefined>>());
  const latestLists = useRef(lists);
  const hasAccounts = !!accounts;
  const dialogEpoch = useRef(0);
  const handoffEpoch = useRef(0);
  useLayoutEffect(() => () => { dialogEpoch.current++; }, [dialog, currentId, engine, hasAccounts]);
  useLayoutEffect(() => () => { handoffEpoch.current++; }, [handoff, currentId, engine, hasAccounts]);
  useLayoutEffect(() => {
    const previous = latestLists.current;
    latestLists.current = lists;
    if (!accounts) {
      requests.current.clear();
      setSources(prev => Object.keys(prev).length ? {} : prev);
      return;
    }
    // 额度更新不影响目录，移除、停用、重登或更换 Pi 提供方时只清理对应账号。
    const stale: string[] = [];
    for (const e of MAIN_ENGINE_IDS) {
      if (usesAccountCatalog(e)) continue;
      if (previous[e] === lists[e]) continue;
      previous[e]?.modelKeys?.forEach((version, id) => {
        if (version === lists[e]?.modelKeys?.get(id)) return;
        const key = handoffPrefKey(e, id);
        requests.current.delete(key);
        stale.push(key);
      });
    }
    if (stale.length) setSources(prev => {
      const next = { ...prev };
      for (const key of stale) delete next[key];
      return next;
    });
  }, [accounts, lists]);
  const needModels = useCallback(async (e: EngineId, account: string, accept: () => boolean) => {
    const version = latestLists.current[e]?.modelKeys?.get(account);
    const available = () => {
      const pool = latestLists.current[e];
      const entry = pool?.list.find(a => a.id === account);
      return version === pool?.modelKeys?.get(account) && entry && !entry.disabled && !unavailableNote(pool, entry, Date.now());
    };
    if (!available() || !accept()) return false;
    const key = handoffPrefKey(e, account);
    if (usesAccountCatalog(e)) {
      if (!loadModels) return false;
      try {
        const ok = await loadModels(account, () => accept() && !!available());
        return ok !== false && accept() && !!available();
      } catch { return false; }
    }
    if (sources[key]) return true;
    let request = requests.current.get(key);
    if (!request) {
      request = api.engines(account, false, e).then(items => {
        const info = items.find(item => item.id === e);
        const list = engineModels(info, e);
        return list ? { list, map: null } : undefined;
      }).catch(() => undefined);
      requests.current.set(key, request);
      const pending = request;
      void pending.finally(() => {
        if (requests.current.get(key) === pending) requests.current.delete(key);
      });
    }
    const source = await request;
    if (!source || !available() || !accept()) return false;
    setSources(prev => prev[key] === source ? prev : { ...prev, [key]: source });
    return true;
  }, [loadModels, sources]);

  // 停止后仍能换账号，排除会话当前解析出的账号，不能只看触发额度上限时的 stop.account。
  const compactFrom = accounts && stop?.kind === 'rate_limit' && stop.state === 'waiting' && !currentAccountMissing
    ? curAccount ?? stop.account : null;
  const compactAccounts = useMemo(() => compactFrom
    ? options.filter(a => a.id !== compactFrom && !a.disabled).map(a => ({ account: a.id, label: a.label }))
    : [], [compactFrom, options]);
  const compactScope = useMemo(() => ({ stop, currentId, engine, compactFrom, identity }), [stop, currentId, engine, compactFrom, identity]);
  const compactScopeLive = useRef(compactScope);
  compactScopeLive.current = compactScope;
  const selection = useRef(0);
  const [compactLoad, setCompactLoad] = useState<{
    scope: typeof compactScope; account: string; status: 'loading' | 'failed' | 'ready';
  }>();
  useLayoutEffect(() => () => { selection.current++; }, [compactScope]);
  const loadCompactModels = useCallback(async (account: string) => {
    if (!compactAccounts.some(a => a.account === account)) return;
    if (compactScopeLive.current !== compactScope) return;
    const seq = ++selection.current;
    const accept = () => seq === selection.current;
    const cached = usesAccountCatalog(engine) ? models?.[account] : sources[handoffPrefKey(engine, account)];
    if (cached?.list || cached?.map) {
      const pool = latestLists.current[engine];
      const entry = pool?.list.find(a => a.id === account);
      if (!entry || entry.disabled || unavailableNote(pool, entry, Date.now()) || !accept()) return;
      setCompactLoad({ scope: compactScope, account, status: 'ready' });
      return;
    }
    setCompactLoad({ scope: compactScope, account, status: 'loading' });
    const ok = await needModels(engine, account, accept);
    if (accept()) setCompactLoad({ scope: compactScope, account, status: ok ? 'ready' : 'failed' });
  }, [compactAccounts, compactScope, engine, models, sources, needModels]);
  const compactChoices = useMemo(() => compactAccounts.flatMap(({ account, label: name }) => {
    const key = handoffPrefKey(engine, account);
    const src = usesAccountCatalog(engine) ? models?.[account] : sources[key];
    if (!src || (!src.list?.length && !src.map)) return [];
    const items = usesAccountCatalog(engine) ? modelOptionList(src, null)
      : (src.list ?? []).map(m => ({ id: m.value, label: m.displayName }));
    // 映射别名可能同时出现在常用和自定义列表，扁平下拉只保留第一项。
    const seen = new Set<string>();
    const choices = items.flatMap(({ id, label }) => {
      if (!id || seen.has(id)) return [];
      seen.add(id);
      return [{ target: { account, model: id }, label: `${name} · ${label}` }];
    });
    const prefs = usesAccountCatalog(engine) ? [accountConfigs?.[account]?.model, defaults?.model]
      : [engineConfigs?.[key]?.model, engineConfigs?.[engine + ':']?.model];
    const preferred = prefs.find(id => id && seen.has(id));
    const index = preferred ? choices.findIndex(c => c.target.model === preferred) : -1;
    if (index > 0) choices.unshift(...choices.splice(index, 1));
    return choices;
  }), [compactAccounts, engine, models, sources, accountConfigs, defaults, engineConfigs]);
  const modelLabel = useCallback((acct: string, m: string) => {
    const src = (usesAccountCatalog(engine) ? models?.[acct] : sources[handoffPrefKey(engine, acct)]) ?? NO_MODEL_SOURCE;
    return menuModelLabel(m, src.list, src.map);
  }, [engine, models, sources]);
  const resetChoices = useMemo(() => {
    if (!resetFrom) return null;
    const pref = prefs?.[handoffPrefKey(engine, resetFrom)] ?? null;
    if (usesAccountCatalog(engine)) {
      return resetHandoffChoices({ engine, from: resetFrom, pref, session: config, memory: accountConfigs, defaults: defaults ?? FALLBACK_DEFAULTS, models });
    }
    const session = resetFrom === curAccount ? config : null;
    return resetHandoffChoices({
      engine, from: resetFrom, pref, session, memory: byAccount(engine, accounts, engineConfigs),
      defaults: engineConfigs?.[engine + ':'] ?? session ?? engineEmptyDefaults(engine),
      models: byAccount(engine, accounts, sources),
    });
  }, [engine, resetFrom, curAccount, prefs, config, accountConfigs, defaults, models, accounts, engineConfigs, sources]);
  // 新会话换了引擎类型时，目标账号名 / 模型名按目标引擎取
  const targetLabel = useCallback((id: string, e?: EngineId) => {
    if (!e || e === engine) return labelOf(id);
    const entry = lists[e]?.list.find(a => a.id === id);
    return entry ? entryTitle(entry) : id;
  }, [engine, labelOf, lists]);
  const targetModelLabel = useCallback((acct: string, m: string, e?: EngineId) => {
    if (!e || e === engine) return modelLabel(acct, m);
    if (usesAccountCatalog(e)) {
      const src = models?.[acct] ?? NO_MODEL_SOURCE;
      return menuModelLabel(m, src.list, src.map);
    }
    const src = sources[handoffPrefKey(e, acct)] ?? NO_MODEL_SOURCE;
    return menuModelLabel(m, src.list, src.map);
  }, [engine, modelLabel, models, sources]);
  const summary = useMemo(
    () => (resetChoices ? handoffSummaryText(resetChoices, targetLabel, targetModelLabel, engine) : null),
    [resetChoices, targetLabel, targetModelLabel, engine],
  );
  const switchSummary = useMemo(() => {
    if (!resetFrom) return null;
    if (!suggestAccount) return '换到剩余额度最多的账号';
    const key = handoffPrefKey(engine, suggestAccount);
    const conf = usesAccountCatalog(engine)
      ? defaultModelConfig(suggestAccount, accountConfigs, defaults ?? FALLBACK_DEFAULTS, models?.[suggestAccount] ?? NO_MODEL_SOURCE, engine)
      : defaultModelConfig(key, engineConfigs, engineConfigs?.[engine + ':'] ?? engineEmptyDefaults(engine), sources[key] ?? NO_MODEL_SOURCE, engine);
    if (!conf.model) return `切换 ${labelOf(suggestAccount)}`;
    return `切换 ${labelOf(suggestAccount)}·${modelLabel(suggestAccount, conf.model)}`;
  }, [resetFrom, suggestAccount, accountConfigs, defaults, models, labelOf, modelLabel, engine, engineConfigs, sources]);
  const stopHandoff = useMemo<StopHandoff & Pick<StopNoticeProps, 'compactAccounts' | 'compactModelState' | 'onNeedCompactModels'> | null>(() => {
    if (!current || !list || !actionable) return null;
    const id = current.id;
    return {
      onOpen: () => openHandoff(current, 'settings'),
      onRunNow: async () => {
        if (!resetChoices) throw new Error('交接设置还没读到，稍后再试');
        for (const choice of [resetChoices.organize, resetChoices.target]) {
          const e = choice.engine ?? engine;
          if (!choice.model.trim()) throw new Error('请先选择可用模型');
          if (!usesAccountCatalog(e) && sources[handoffPrefKey(e, choice.account)]?.list?.length === 0) {
            throw new Error('该账号暂无可用模型');
          }
        }
        await api.handoffSession(id, resetChoices);
        void loadPrefs();
      },
      onSwitchNow: multi ? () => openDialog(current, suggestAccount) : undefined,
      onResetAction: (action, compact) => api.setRetryAction(id, action, compact).then(() => {}),
      compactAccounts,
      compactChoices,
      compactModelState: compactLoad?.scope === compactScope ? compactLoad : undefined,
      onNeedCompactModels: loadCompactModels,
      summary,
      switchSummary,
    };
  }, [current, list, stop, actionable, suggestAccount, multi, openDialog, openHandoff, engine, sources, resetChoices, loadPrefs, compactAccounts, compactChoices, compactLoad, compactScope, loadCompactModels, summary, switchSummary]);

  // 会话账号没选网络时，停止提示里可以直接去选
  const networkAccount = current ? current.account ?? activeId : null;
  const chooseNetwork = useCallback(
    () => openNetworkPanel(networkAccount ? { type: engine, accountId: networkAccount } : undefined),
    [engine, networkAccount],
  );

  // 账号轨迹：按会话 LRU 缓存（最多 12 条），切回已缓存会话立即显示旧值，再在空闲 / 切换完成 / 一轮结束后后台刷新；内容不变不换引用
  const trailCacheRef = useRef<Map<string, { segments: SessionAccountUsageSegment[]; sig: string }>>(new Map());
  const [, setTrailTick] = useState(0);
  const curId = current?.id ?? null;
  const switchDone = sw === null && !summarySwitching;
  useEffect(() => {
    if (!curId || running || !switchDone) return;
    let alive = true;
    api.sessionUsageByAccount(curId)
      .then((r) => {
        if (!alive) return;
        const cache = trailCacheRef.current;
        const sig = JSON.stringify(r.segments);
        const prev = cache.get(curId);
        if (prev && prev.sig === sig) {
          cache.delete(curId);
          cache.set(curId, prev);
          return;
        }
        cache.delete(curId);
        cache.set(curId, { segments: r.segments, sig });
        while (cache.size > 12) {
          const oldest = cache.keys().next().value;
          if (oldest === undefined) break;
          cache.delete(oldest);
        }
        setTrailTick((n) => n + 1);
      })
      .catch(() => {
        if (!alive) return;
        const cache = trailCacheRef.current;
        if (cache.has(curId)) return;
        cache.set(curId, { segments: [], sig: '[]' });
        setTrailTick((n) => n + 1);
      });
    return () => { alive = false; };
  }, [curId, running, switchDone]);
  const curTrailSegments = curId ? trailCacheRef.current.get(curId)?.segments ?? null : null;
  const trailNode = useMemo(
    () => (curTrailSegments && curTrailSegments.length > 0
      ? <AccountTrail segments={curTrailSegments} labelOf={labelOf} />
      : null),
    [curTrailSegments, labelOf],
  );

  // 侧栏也能打开其他引擎会话的换号框，以目标会话为准。
  const lookup = (id: string) => current?.id === id ? current : findSession(id);
  const dialogSession = dialog && lookup(dialog.sessionId);
  const handoffSession = handoff && lookup(handoff.sessionId);
  useEffect(() => {
    if (dialog && !dialogSession) setDialog(null);
    if (handoff && !handoffSession) setHandoff(null);
  }, [dialog, dialogSession, handoff, handoffSession]);
  const dialogEngine = dialogSession ? sessionEngine(dialogSession) : DEFAULT_MAIN_ENGINE;
  const foreign = !usesAccountCatalog(dialogEngine);
  const dialogAccounts = lists[dialogEngine];
  useLayoutEffect(() => {
    if (identityRef.current === identity) return;
    identityRef.current = identity;
    identityEpoch.current++;
    dialogEpoch.current++;
    handoffEpoch.current++;
    selection.current++;
    requests.current.clear();
    setDialog(null);
    setHandoff(null);
    setPrefs(null);
    setLiveSeen(null);
    setDismissed(null);
    setSources(prev => Object.keys(prev).length ? {} : prev);
    setCompactLoad(undefined);
    promptedSessionRef.current = null;
  }, [identity]);
  const requestPickModels = (id: string) => {
    const epoch = ++dialogEpoch.current;
    void needModels(dialogEngine, id, () => dialogEpoch.current === epoch);
  };
  const requestHandoffModels = (e: EngineId, id: string) => {
    const epoch = handoffEpoch.current;
    void needModels(e, id, () => handoffEpoch.current === epoch);
  };

  let dialogNode: ReactNode = null;
  if (dialog && dialogSession) {
    const s = dialogSession;
    const isCurrent = s.id === curId;
    const candidates = dialogAccounts?.list ?? [];
    const from = s.account ?? candidates.find((a) => a.active)?.id ?? null;
    const ctx = isCurrent ? contextTokens ?? null : null;
    const sRunning = isCurrent ? running : s.dot === 'running' || s.dot === 'waiting';
    // 会话有停止记录（额度 / 出错停下）且当前没在执行：允许「立即执行」
    const stopped = !sRunning && (isCurrent ? actionable : s.dot === 'error' || s.dot === 'retry');
    dialogNode = (
      <SwitchAccountDialog
        from={from ? { id: from, label: fromLabel(s, from, dialogAccounts) } : null}
        targets={candidates.filter((a) => !a.disabled)
          .sort((a, b) => Number(b.id === from) - Number(a.id === from))
          .map((a) => {
            const note = unavailableNote(dialogAccounts, a, Date.now());
            return {
              id: a.id, label: entryTitle(a), current: a.id === from, disabled: !!note, note,
              quota: quotaOf(dialogAccounts, a.id),
            };
          })}
        initial={dialog.initial}
        running={sRunning}
        stopped={stopped}
        engine={dialogEngine}
        models={foreign ? byAccount(dialogEngine, dialogAccounts ?? null, sources) : models}
        memory={foreign ? byAccount(dialogEngine, dialogAccounts ?? null, engineConfigs) : accountConfigs}
        defaults={foreign ? engineConfigs?.[dialogEngine + ':'] ?? engineEmptyDefaults(dialogEngine) : defaults}
        onNeedModels={requestPickModels}
        contextTokens={ctx}
        recacheUsd={ctx ? recacheCost(pricing, isCurrent ? model : s.lastModel, ctx) : null}
        onConfirm={async ({ account, model: m, effort, run }) => {
          const target = candidates.find(a => a.id === account);
          if (!target || target.disabled || unavailableNote(dialogAccounts, target, Date.now())) {
            throw new Error('请选择可用的执行账号');
          }
          await api.switchSessionAccount(s.id, { account, model: m, effort, run });
        }}
        onClose={() => setDialog(null)}
      />
    );
  }

  const handoffEngine = handoffSession ? sessionEngine(handoffSession) : DEFAULT_MAIN_ENGINE;
  const handoffAccounts = lists[handoffEngine];
  // 各引擎共用快照，停用的不列出；能不能用仍按账号自身的登录状态。
  const handoffOptions = (e: EngineId, data: EngineAccountList | null, from?: string): HandoffAccountOption[] | null => {
    if (!data) return null;
    const now = Date.now();
    return data.list.filter(a => !a.disabled)
      .sort((a, b) => Number(b.id === from) - Number(a.id === from))
      .map((a) => {
        const note = unavailableNote(data, a, now);
        return {
          id: a.id,
          label: entryTitle(a),
          quota: quotaOf(data, a.id),
          disabled: !!note, note,
        };
      });
  };
  const targetSource = (e: EngineId): HandoffTargetSource => {
    const data = lists[e] ?? null;
    const base = { accounts: handoffOptions(e, data), onNeedModels: (a: string) => requestHandoffModels(e, a) };
    if (usesAccountCatalog(e)) return { ...base, models, memory: accountConfigs, defaults: defaults ?? FALLBACK_DEFAULTS };
    // 不继承 Claude / 原会话的配置（Claude 的 max 思考程度在其它引擎不合法）
    return { ...base, models: byAccount(e, data, sources), memory: byAccount(e, data, engineConfigs), defaults: engineConfigs?.[e + ':'] ?? engineEmptyDefaults(e) };
  };

  let handoffNode: ReactNode = null;
  if (handoff?.pref && handoffSession) {
    const s = handoffSession;
    const isCurrent = s.id === curId;
    const choices = handoffAccounts?.list.filter(a => !a.disabled) ?? [];
    const from = s.account ?? choices.find(a => a.active)?.id ?? choices[0]?.id ?? null;
    if (from) {
      // 侧栏其它会话没有订阅明细，不借用当前会话的委派人数。
      const source = isCurrent ? live : null;
      const waiting = source?.waiting;
      const busy = isCurrent ? (!view || !!live) && running : s.running || s.dot === 'running' || s.dot === 'waiting';
      // Codex 主轮执行时 waiting 可能为空。新快照到达前只信本次订阅的正数，忙碌时未知不等于零。
      const delegatesRunning = source?.handoff?.state === 'wrapping' ? source.handoff.remaining ?? null
        : source?.handoff?.state === 'preparing' ? 0
        : source?.delegatesKnown ? source.delegates?.reduce((n, job) => n + Number(isUnfinishedDelegate(job.state)), 0) ?? 0
        : waiting && waiting.delegates > 0 ? waiting.delegates
        : busy ? null : 0;
      const close = () => setHandoff(null);
      const native = !usesAccountCatalog(handoffEngine);
      const settings = handoff.mode === 'settings';
      // 只有同一引擎、同一账号能复用当前会话的模型；侧栏其它会话不能借用当前配置。
      const sameAccount = handoffEngine === engine && from === curAccount;
      const memory = native ? byAccount(handoffEngine, handoffAccounts ?? null, engineConfigs) : accountConfigs;
      if (native && sameAccount && config?.model && memory && !memory[from]) memory[from] = config;
      const targets = Object.fromEntries(MAIN_ENGINE_IDS.filter(e => e !== handoffEngine).map(e => [e, targetSource(e)]));
      handoffNode = (
        <HandoffDialog
          key={`${s.id}:${handoff.mode}`}
          mode={handoff.mode}
          from={{ id: from, label: fromLabel(s, from, handoffAccounts) }}
          sourceEngine={handoffEngine}
          targets={targets}
          engines={engines}
          accounts={handoffOptions(handoffEngine, handoffAccounts ?? null, from) ?? []}
          pref={handoff.pref[handoffPrefKey(handoffEngine, from)] ?? null}
          session={isCurrent ? config ?? null : null}
          models={native ? byAccount(handoffEngine, handoffAccounts ?? null, sources) : models}
          memory={memory}
          defaults={native ? engineConfigs?.[handoffEngine + ':'] ?? engineEmptyDefaults(handoffEngine) : defaults ?? FALLBACK_DEFAULTS}
          onNeedModels={(a) => requestHandoffModels(handoffEngine, a)}
          running={isCurrent && source?.handoff?.state !== 'preparing' && (busy || source?.handoff?.state === 'wrapping')}
          delegatesRunning={delegatesRunning}
          onConfirm={async (r) => {
            const e = r.target.engine ?? handoffEngine;
            const pool = lists[e];
            const target = pool?.list.find(a => a.id === r.target.account);
            if (!target || target.disabled || unavailableNote(pool, target, Date.now())) {
              throw new Error('请选择可用的执行账号');
            }
            const available = !usesAccountCatalog(e) ? sources[handoffPrefKey(e, target.id)]?.list : null;
            if (available && !available.length) throw new Error('该账号暂无可用模型');
            if (settings) await api.saveHandoffPref(from, r, handoffEngine);
            else {
              const { wrapping } = await api.handoffSession(s.id, r);
              if (!isCurrent) flash?.(wrapping == null ? '正在整理交接说明…' : `${handoffWaitText(wrapping)}，可在原会话查看进度或取消交接`);
            }
            void loadPrefs();
          }}
          onClose={close}
        />
      );
    }
  }

  // 账号列表还没拉到（例如新会话刚切换引擎）：手机端合并选择器据此给账号段占位，不让面板忽高忽低
  const draftAccountsLoading = !list;

  return { rowAccount, rowAccountOf, planAccounts, draftAccounts, draftAccountsLoading, headerMark, notice, transferring, stopHandoff, chooseNetwork, onHandoff, openDialog, trail: trailNode, dialog: dialogNode, handoffDialog: handoffNode };
}
