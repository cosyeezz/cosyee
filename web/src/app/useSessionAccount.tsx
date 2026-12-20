// 会话绑定账号的前端接线：会话行「切换账号」与标题栏账号按钮打开的确认框、对话末尾的等待提示条、
// 「交给新会话」框与停止提示条上的交接操作、会话详情的账号轨迹。组件本身不访问后端，都在这里调 api。
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { fitEffortForModel, handoffPrefKey, menuModelLabel, recacheCost, type AccountList, type HandoffPrefs, type PriceTable, type SessionAccountUsageSegment, type SessionConfig, type SessionSummary, type StopInfo, type UsageInfo } from '@cosyee/shared';
import { engineModels, useEngineAccounts, type EngineAccountList, type EngineAccountLists } from './useEngineData';
import { api, type EngineId } from '../core/api';
import { entryTitle, claudeUsable } from '../ui/sidebar/accountParts';
import type { RowAccountMenu } from '../ui/sidebar/SessionRowMenu';
import type { HeaderAccountMark } from '../ui/header/SessionHeader';
import type { PlanAccountMenu } from '../ui/prompt/PromptPanel';
import type { DraftAccountMenu } from '../ui/composer/DraftAccountPicker';
import { SwitchAccountDialog, defaultModelConfig, type AccountModelSource } from '../ui/header/SwitchAccountDialog';
import { HandoffDialog, type HandoffAccountOption, type HandoffTargetSource } from '../ui/header/HandoffDialog';
import { ENGINE_ITEMS } from '../ui/composer/DraftEnginePicker';
import { handoffSummaryText, resetHandoffChoices } from '../ui/header/handoffDefaults';
import { modelOptionList, NO_MODEL_SOURCE } from '../ui/header/modelPick';
import { AccountSwitchNotice } from '../ui/flow/AccountSwitchNotice';
import { HandoffNotice } from '../ui/flow/HandoffNotice';
import type { StopHandoff } from '../ui/flow/ConversationView';
import { AccountTrail } from '../ui/context/AccountTrail';
import type { SessionView } from './useSessionStream';

/** 额度读一次后这么久内不重读 */
const QUOTA_TTL_MS = 30_000;
const FALLBACK_DEFAULTS: SessionConfig = { model: 'sonnet', effort: 'medium' };
/** 非 Claude 引擎未选模型时的默认配置：Codex 跟随模型默认，其它引擎沿用 medium */
const engineEmptyDefaults = (e: EngineId): SessionConfig => ({ model: '', effort: e === 'codex' ? 'default' : 'medium' });

export interface UseSessionAccountArgs {
  engine?: EngineId;
  engineAccounts?: EngineAccountLists;
  refreshByEngine?: Partial<Record<EngineId, () => void>>;
  claudeAccounts?: AccountList | null;
  refreshAccounts?: () => void;
  engineConfigs?: Record<string, SessionConfig>;
  accounts: AccountList | null;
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
  /** 读某个账号的模型列表（选中账号时调用，已有缓存则不重复读） */
  loadModels?: (accountId: string) => void | Promise<void>;
  /** 各账号最后一次用的模型配置 / 全局默认配置（切换框里模型的默认值） */
  accountConfigs?: Record<string, SessionConfig>;
  defaults?: SessionConfig | null;
  /** 当前会话的模型 / 思考程度（交接框「整理用」的默认值） */
  config?: SessionConfig | null;
}

interface DialogState {
  session: SessionSummary;
  initial: string | null;
}

function sessionEngine(s: SessionSummary): EngineId {
  return s.engine ?? s.config?.engine ?? 'claude';
}

function fromLabel(s: SessionSummary, id: string, accounts?: AccountList | null) {
  const entry = accounts?.list.find(a => a.id === id);
  if (entry) return entryTitle(entry);
  if (accounts || s.accountMissing) return '已移除的账号';
  return id === 'default' ? '默认账号' : id;
}

export function useSessionAccount({ engine = 'claude', accounts, engineAccounts, refreshByEngine, claudeAccounts, refreshAccounts = refreshByEngine?.[engine], engineConfigs, current, view, selectSession, flash, running, pricing, model, contextTokens, findSession, models, loadModels, accountConfigs, defaults, config }: UseSessionAccountArgs) {
  const list = accounts?.list;
  const activeId = list?.find((a) => a.active)?.id ?? null;
  const lists = useMemo<EngineAccountLists>(() => ({
    claude: claudeAccounts, [engine]: accounts, ...engineAccounts,
  }), [claudeAccounts, engine, accounts, engineAccounts]);
  const labelOf = useCallback((id: string) => {
    const entry = list?.find(a => a.id === id);
    return entry ? entryTitle(entry) : list ? '已移除的账号' : id === 'default' ? '默认账号' : id;
  }, [list]);

  // 各账号额度：菜单 / 确认框打开时读，30 秒内复用
  const [claudeQuota, setQuota] = useState<Record<string, UsageInfo | null> | null>(null);
  const quotaOf = useCallback((e: EngineId, data: EngineAccountList | null | undefined, id: string) => {
    if (e === 'claude') return claudeQuota ? claudeQuota[id] ?? null : undefined;
    return data ? data.quotas?.[id] ?? null : undefined;
  }, [claudeQuota]);
  const quotaAt = useRef(0);
  const loadClaudeQuota = useCallback((refresh = false) => {
    if (!refresh && Date.now() - quotaAt.current < QUOTA_TTL_MS) return;
    quotaAt.current = Date.now();
    api.accountsQuota(refresh ? { refresh: true } : {}).then(setQuota).catch(() => { quotaAt.current = 0; });
  }, []);

  const loadQuota = useCallback((refresh = false) => {
    if (engine === 'claude') loadClaudeQuota(refresh);
    else refreshAccounts?.();
  }, [engine, loadClaudeQuota, refreshAccounts]);
  const refreshQuota = useCallback(() => loadQuota(true), [loadQuota]);

  // 可选账号：停用的账号不出现在任何选择列表里（labelOf 仍用全量列表，已停用账号的名字照常显示）
  const selectable = useMemo(() => (list ?? []).filter((a) => !a.disabled), [list]);

  const options = useMemo(() => {
    const now = Date.now();
    return selectable.map((a) => {
      const usable = claudeUsable(a, now);
      return {
        id: a.id,
        label: entryTitle(a),
        disabled: !usable,
        note: usable ? undefined : a.loggedIn ? '登录已过期' : '未登录',
      };
    });
  }, [selectable]);

  const [dialog, setDialog] = useState<DialogState | null>(null);
  // 打开切换框时强制刷新一次额度，保证看到的剩余额度是新的
  const openDialog = useCallback((s: SessionSummary, initial: string | null) => {
    if ((s.engine ?? s.config?.engine ?? 'claude') === 'claude') loadClaudeQuota(true);
    setDialog({ session: s, initial });
  }, [loadClaudeQuota]);

  // 打开绑定了已移除账号的会话时自动弹一次切换框（每次打开该会话最多一次）
  const promptedSessionRef = useRef<string | null>(null);
  const currentId = current?.id ?? null;
  const currentAccountMissing = !!current?.accountMissing;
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
  const loadPrefs = useCallback(() => api.handoffPrefs().then((p) => { setPrefs(p); return p; }).catch(() => ({} as HandoffPrefs)), []);
  // 交接框：prefs 读到后才渲染（框内默认值只在打开时算一次）
  const [handoff, setHandoff] = useState<{ session: SessionSummary; pref: HandoffPrefs | null; mode: 'run' | 'settings' } | null>(null);
  const openHandoff = useCallback((s: SessionSummary, mode: 'run' | 'settings' = 'run') => {
    if (sessionEngine(s) === 'claude') loadClaudeQuota(true);
    setHandoff({ session: s, pref: null, mode });
    void loadPrefs().then((p) => setHandoff((h) => (h && h.session.id === s.id ? { ...h, pref: p } : h)));
  }, [loadClaudeQuota, loadPrefs]);
  const multi = !!list && selectable.length >= 2;
  const rowMenus = useMemo(() => {
    const menus = new Map<EngineId, { normal: RowAccountMenu; missing: RowAccountMenu }>();
    for (const eng of Object.keys(lists) as EngineId[]) {
      const data = lists[eng];
      if (!data) continue;
      const labels = new Map(data.list.map(a => [a.id, entryTitle(a)]));
      const count = data.list.filter(a => !a.disabled).length;
      const onSwitch = (s: SessionSummary) => openDialog(s, null);
      const normal: RowAccountMenu = {
        active: data.list.find(a => a.active)?.id ?? null,
        labelOf: id => labels.get(id) ?? '已移除的账号',
        onSwitch: count >= 2 ? onSwitch : undefined,
        onHandoff: s => openHandoff(s),
      };
      menus.set(eng, { normal, missing: count === 1 ? { ...normal, onSwitch } : normal });
    }
    return menus;
  }, [lists, openDialog, openHandoff]);
  const rowAccountOf = useCallback((s: SessionSummary) => {
    const menu = rowMenus.get(sessionEngine(s));
    return s.accountMissing ? menu?.missing : menu?.normal;
  }, [rowMenus]);
  const rowAccount = rowMenus.get(engine)?.normal;

  // 计划卡「选择账号」：可选账号不含当前会话的账号，一个都不剩就不显示按钮；额度与会话切换框共用同一份数据
  const planAccounts = useMemo<PlanAccountMenu | undefined>(() => {
    if (!multi || !current || !list) return undefined;
    const cur = current.account ?? activeId;
    const targets = selectable
      .filter((a) => a.id !== cur)
      .map((a) => {
        const o = options.find((x) => x.id === a.id)!;
        return { id: a.id, label: o.label, quota: quotaOf(engine, lists[engine], a.id), disabled: o.disabled, note: o.note };
      });
    if (!targets.length) return undefined;
    return { from: cur ? { id: cur, label: labelOf(cur) } : null, targets, onOpen: () => loadQuota(), onRefresh: () => loadQuota(true) };
  }, [engine, multi, current, activeId, list, selectable, options, lists, quotaOf, labelOf, loadQuota]);

  // 新会话底栏「选择账号」：列出全部账号；只有一个账号时不显示
  const draftAccounts = useMemo<DraftAccountMenu | undefined>(() => {
    if (!list || (engine === 'claude' ? !multi : !selectable.length)) return undefined;
    const targets = selectable.map((a) => {
      const o = options.find((x) => x.id === a.id)!;
      return { id: a.id, label: o.label, quota: quotaOf(engine, lists[engine], a.id), disabled: o.disabled, note: o.note };
    });
    const defaultLabel = activeId ? labelOf(activeId) : '默认账号';
    return { defaultLabel, targets, onOpen: () => loadQuota(), onRefresh: () => loadQuota(true) };
  }, [engine, multi, list, selectable, options, lists, quotaOf, activeId, labelOf, loadQuota]);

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
    if (!current || (!multi && !current.accountMissing)) return null;
    const acct = current.account ?? activeId;
    return {
      label: acct ? labelOf(acct) : '',
      switching: pendingTo ? labelOf(pendingTo) : null,
      onOpen: () => openDialog(current, null),
    };
  }, [current, multi, activeId, labelOf, pendingTo, openDialog]);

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
      key={`${liveId}:${progress.state}:${progress.deadlineAt ?? progress.newSessionId ?? progress.error ?? ''}`}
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

  // 有停止记录时：读交接设置与原账号 / 推荐账号的模型列表，算出「整理到新会话执行」与「切换账号执行」的说明小字
  const actionable = !!stop && stop.state !== 'retrying' && !compacting;
  const resetFrom = actionable ? stop.account ?? curAccount : null;
  const suggestAccount = stop?.suggest?.account ?? null;
  useEffect(() => {
    if (!resetFrom) return;
    void loadPrefs();
    if (engine !== 'claude') return;
    loadModels?.(resetFrom);
    if (suggestAccount) loadModels?.(suggestAccount);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, resetFrom, suggestAccount, loadPrefs]);
  const modelLabel = useCallback((acct: string, m: string) => {
    const src = models?.[acct] ?? NO_MODEL_SOURCE;
    return menuModelLabel(m, src.list, src.map);
  }, [models]);
  const resetChoices = useMemo(() => {
    if (!resetFrom) return null;
    return resetHandoffChoices({ engine, from: resetFrom, pref: prefs?.[handoffPrefKey(engine, resetFrom)] ?? null, session: config, memory: accountConfigs, defaults: defaults ?? FALLBACK_DEFAULTS, models });
  }, [engine, resetFrom, prefs, config, accountConfigs, defaults, models]);
  // 交接框与额度压缩共用非 Claude 引擎的模型列表（按「引擎:账号」存）
  const [sources, setSources] = useState<Record<string, AccountModelSource>>({});
  const requests = useRef(new Map<string, Promise<void>>());
  const needModels = useCallback((e: EngineId, account: string) => {
    if (e === 'claude') return loadModels?.(account);
    const key = handoffPrefKey(e, account);
    const pending = requests.current.get(key);
    if (pending) return pending;
    const request = api.engines(account).then(items => {
      const list = engineModels(items.find(x => x.id === e), e) ?? [];
      setSources(prev => ({ ...prev, [key]: { list, map: null } }));
    }).catch(() => {}).finally(() => requests.current.delete(key));
    requests.current.set(key, request);
    return request;
  }, [loadModels]);

  // 停止后仍能换账号，排除会话当前解析出的账号，不能只看触发额度上限时的 stop.account。
  const compactFrom = stop?.kind === 'rate_limit' && stop.state === 'waiting' && !currentAccountMissing
    ? curAccount ?? stop.account : null;
  const compactAccounts = useMemo(() => compactFrom
    ? options.filter(a => a.id !== compactFrom && !a.disabled)
    : [], [compactFrom, options]);
  useEffect(() => {
    if (!compactAccounts.length) return;
    // 只在额度卡出现或候选账号变化时补读，避免同时启动太多模型探测。
    let cancelled = false;
    let next = 0;
    const load = async () => {
      while (!cancelled && next < compactAccounts.length) {
        const { id } = compactAccounts[next++]!;
        if (engine !== 'claude' && sources[handoffPrefKey(engine, id)]?.list?.length) continue;
        await needModels(engine, id);
      }
    };
    for (let i = 0; i < Math.min(3, compactAccounts.length); i++) void load();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [compactAccounts, engine, needModels]);
  const compactChoices = useMemo(() => compactAccounts.flatMap(a => {
    const src = engine === 'claude' ? models?.[a.id] : sources[handoffPrefKey(engine, a.id)];
    if (!src || (!src.list?.length && !src.map)) return [];
    const items = engine === 'claude' ? modelOptionList(src, null)
      : (src.list ?? []).map(m => ({ id: m.value, label: m.displayName }));
    // 映射别名可能同时出现在常用和自定义列表，扁平下拉只保留第一项。
    const seen = new Set<string>();
    return items.flatMap(({ id, label }) => {
      if (!id || seen.has(id)) return [];
      seen.add(id);
      return [{ target: { account: a.id, model: id }, label: `${a.label} · ${label}` }];
    });
  }), [compactAccounts, engine, models, sources]);
  // 新会话换了引擎类型时，目标账号名 / 模型名按目标引擎取
  const targetLabel = useCallback((id: string, e?: EngineId) => {
    if (!e || e === engine) return labelOf(id);
    const entry = lists[e]?.list.find(a => a.id === id);
    return entry ? entryTitle(entry) : id;
  }, [engine, labelOf, lists]);
  const targetModelLabel = useCallback((acct: string, m: string, e?: EngineId) => {
    if (!e || e === 'claude') return modelLabel(acct, m);
    const src = sources[handoffPrefKey(e, acct)] ?? NO_MODEL_SOURCE;
    return menuModelLabel(m, src.list, src.map);
  }, [modelLabel, sources]);
  const summary = useMemo(
    () => (resetChoices ? handoffSummaryText(resetChoices, targetLabel, targetModelLabel, engine) : null),
    [resetChoices, targetLabel, targetModelLabel, engine],
  );
  const switchSummary = useMemo(() => {
    if (!resetFrom) return null;
    if (!suggestAccount) return '换到剩余额度最多的账号';
    const conf = defaultModelConfig(suggestAccount, accountConfigs, defaults ?? FALLBACK_DEFAULTS, models?.[suggestAccount] ?? NO_MODEL_SOURCE, engine);
    return `切换 ${labelOf(suggestAccount)}·${modelLabel(suggestAccount, conf.model)}`;
  }, [resetFrom, suggestAccount, accountConfigs, defaults, models, labelOf, modelLabel, engine]);
  const stopHandoff = useMemo<StopHandoff | null>(() => {
    if (!current || !list || !actionable) return null;
    const id = current.id;
    return {
      onOpen: () => openHandoff(current, 'settings'),
      onRunNow: async () => {
        if (!resetChoices) throw new Error('交接设置还没读到，稍后再试');
        await api.handoffSession(id, resetChoices);
        void loadPrefs();
      },
      onSwitchNow: multi ? () => openDialog(current, stop.suggest?.account ?? null) : undefined,
      onResetAction: (action, compact) => api.setRetryAction(id, action, compact).then(() => {}),
      compactChoices,
      summary,
      switchSummary,
    };
  }, [current, list, stop, actionable, multi, openDialog, openHandoff, resetChoices, loadPrefs, compactChoices, summary, switchSummary]);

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
  const dialogEngine = dialog?.session.engine ?? dialog?.session.config?.engine ?? 'claude';
  const foreign = dialogEngine !== 'claude';
  const otherAccounts = useEngineAccounts(dialogEngine === engine || lists[dialogEngine] ? null : dialogEngine);
  const dialogAccounts = lists[dialogEngine] ?? otherAccounts.accounts;
  const [pick, setPick] = useState<string | null>(null);
  const [source, setSource] = useState<{ engine: EngineId; account: string; models: AccountModelSource }>();
  useEffect(() => {
    if (!foreign || !pick) return;
    let alive = true;
    api.engines(pick).then((items) => {
      if (alive) setSource({ engine: dialogEngine, account: pick, models: { list: engineModels(items.find((e) => e.id === dialogEngine), dialogEngine) ?? [], map: null } });
    }).catch(() => {
      if (alive) setSource({ engine: dialogEngine, account: pick, models: { list: [], map: null } });
    });
    return () => { alive = false; };
  }, [foreign, dialogEngine, pick]);

  let dialogNode: ReactNode = null;
  if (dialog) {
    const s = findSession(dialog.session.id) ?? dialog.session;
    const isCurrent = s.id === curId;
    const candidates = dialogAccounts?.list ?? [];
    const from = s.account ?? candidates.find((a) => a.active)?.id ?? null;
    const pickedSource = source?.engine === dialogEngine && source.account === pick ? source.models : undefined;
    const pref = engineConfigs?.[dialogEngine + ':' + pick] ?? engineConfigs?.[dialogEngine + ':'];
    const ctx = isCurrent ? contextTokens ?? null : null;
    const sRunning = isCurrent ? running : s.dot === 'running' || s.dot === 'waiting';
    // 会话有停止记录（额度 / 出错停下）且当前没在执行：允许「立即执行」
    const stopped = !sRunning && (isCurrent ? actionable : s.dot === 'error' || s.dot === 'retry');
    const firstModel = pickedSource?.list?.[0];
    const fallbackConfig: SessionConfig = dialogEngine === 'codex'
      ? { ...engineEmptyDefaults(dialogEngine), model: firstModel?.value ?? '' }
      : {
          model: firstModel?.value ?? '',
          effort: ((firstModel ? fitEffortForModel(undefined, firstModel, undefined, dialogEngine === 'pi' ? 'none' : undefined) : undefined) ?? 'medium') as SessionConfig['effort'],
        };
    dialogNode = (
      <SwitchAccountDialog
        from={from ? { id: from, label: fromLabel(s, from, dialogAccounts) } : null}
        targets={candidates.filter((a) => !a.disabled)
          .sort((a, b) => Number(b.id === from) - Number(a.id === from))
          .map((a) => {
            const disabled = !claudeUsable(a, Date.now());
            return {
              id: a.id, label: entryTitle(a), current: a.id === from, disabled,
              note: disabled ? a.loggedIn ? '登录已过期' : '未登录' : undefined,
              quota: quotaOf(dialogEngine, dialogAccounts, a.id),
            };
          })}
        initial={dialog.initial}
        running={sRunning}
        stopped={stopped}
        engine={dialogEngine}
        models={foreign ? pick ? { [pick]: pickedSource } : undefined : models}
        memory={foreign ? undefined : accountConfigs}
        defaults={foreign ? pref ?? fallbackConfig : defaults}
        onNeedModels={foreign ? setPick : loadModels}
        contextTokens={ctx}
        recacheUsd={ctx ? recacheCost(pricing, isCurrent ? model : s.lastModel, ctx) : null}
        onRefreshQuota={dialogEngine === engine ? refreshQuota : foreign ? refreshByEngine?.[dialogEngine] ?? otherAccounts.refresh : () => loadClaudeQuota(true)}
        onConfirm={async ({ account, model: m, effort, run }) => {
          await api.switchSessionAccount(s.id, { account, model: m, effort, run });
        }}
        onClose={() => { setDialog(null); setPick(null); setSource(undefined); }}
      />
    );
  }

  const handoffEngine = handoff?.session.engine ?? handoff?.session.config?.engine ?? 'claude';
  const handoffOther = useEngineAccounts(handoffEngine === engine || lists[handoffEngine] ? null : handoffEngine);
  const handoffAccounts = lists[handoffEngine] ?? handoffOther.accounts;
  // 「新会话用」可换引擎类型：交接框打开时补读页面上还没有的引擎账号列表
  const handoffOpen = !!handoff;
  const extra = {
    agy: useEngineAccounts(handoffOpen && !lists.agy ? 'agy' : null),
    codex: useEngineAccounts(handoffOpen && !lists.codex ? 'codex' : null),
    pi: useEngineAccounts(handoffOpen && !lists.pi ? 'pi' : null),
  };
  const engineList = (e: EngineId): EngineAccountList | null =>
    lists[e] ?? (e === handoffEngine ? handoffOther.accounts : null) ?? (e === 'claude' ? null : extra[e].accounts);
  const refreshEngine = (e: EngineId) => {
    if (e === 'claude') loadClaudeQuota(true);
    else if (lists[e] && refreshByEngine?.[e]) refreshByEngine[e]!();
    else extra[e].refresh();
  };
  // 某引擎的可选账号：停用的不列出；能不能用按账号自身的登录状态；额度 Claude 用 claudeQuota，其它用账号列表带的额度窗口
  const handoffOptions = (e: EngineId, data: EngineAccountList | null, from?: string): HandoffAccountOption[] | null => {
    if (!data) return null;
    const now = Date.now();
    return data.list.filter(a => !a.disabled)
      .sort((a, b) => Number(b.id === from) - Number(a.id === from))
      .map((a) => {
        const usable = e === 'claude' ? claudeUsable(a, now) : a.loggedIn;
        return {
          id: a.id,
          label: entryTitle(a),
          quota: quotaOf(e, data, a.id),
          disabled: !usable,
          note: usable ? undefined : e === 'claude' && a.loggedIn ? '登录已过期' : '未登录',
        };
      });
  };
  // 非 Claude 引擎的模型来源 / 记忆按「引擎:账号」存，这里摊成按账号 id
  const byAccount = <T,>(e: EngineId, data: EngineAccountList | null, values?: Record<string, T>) => Object.fromEntries((data?.list ?? []).flatMap(a => {
    const value = values?.[handoffPrefKey(e, a.id)];
    return value ? [[a.id, value]] : [];
  }));
  const targetSource = (e: EngineId): HandoffTargetSource => {
    const data = engineList(e);
    const base = { accounts: handoffOptions(e, data), onNeedModels: (a: string) => needModels(e, a), onRefreshQuota: () => refreshEngine(e) };
    if (e === 'claude') return { ...base, models, memory: accountConfigs, defaults: defaults ?? FALLBACK_DEFAULTS };
    // 不继承 Claude / 原会话的配置（Claude 的 max 思考程度在其它引擎不合法）
    return { ...base, models: byAccount(e, data, sources), memory: byAccount(e, data, engineConfigs), defaults: engineConfigs?.[e + ':'] ?? engineEmptyDefaults(e) };
  };

  let handoffNode: ReactNode = null;
  if (handoff && handoff.pref) {
    const s = findSession(handoff.session.id) ?? handoff.session;
    const isCurrent = s.id === curId;
    const choices = handoffAccounts?.list.filter(a => !a.disabled) ?? [];
    const from = s.account ?? choices.find(a => a.active)?.id ?? choices[0]?.id ?? null;
    if (from) {
      // 侧栏其它会话没有订阅明细，状态点不能区分主轮和委派，由服务端校验。
      const source = isCurrent ? live : null;
      const waiting = source?.waiting;
      const busy = isCurrent ? (!view || !!live) && running : s.running || s.dot === 'running' || s.dot === 'waiting';
      // Codex 主轮执行时 waiting 可能为空。新快照到达前只信本次订阅的正数，忙碌时未知不等于零。
      const delegatesRunning = source?.delegatesKnown
        ? source.delegates?.reduce((n, job) => n + Number(job.state === 'running' || job.state === 'resuming'), 0) ?? 0
        : waiting && waiting.delegates > 0 ? waiting.delegates
        : busy ? null : 0;
      // Agy 的 awaited 里也包含同一批委派。
      const otherTasks = waiting && waiting.awaited > (handoffEngine === 'agy' ? waiting.delegates : 0);
      const phase = source?.compression?.phase;
      const blocker = !isCurrent ? undefined
        : transferring ? 'handoff'
        : compacting || (phase && phase !== 'done' && phase !== 'failed') ? 'compressing'
        : pendingTo || sw?.state === 'waiting' ? 'switching'
        : otherTasks ? 'background'
        : waiting?.queued || source?.queue?.length ? 'queued'
        : undefined;
      const close = () => setHandoff(null);
      const native = handoffEngine !== 'claude';
      const settings = handoff.mode === 'settings';
      const targets = Object.fromEntries(ENGINE_ITEMS.filter(x => x.value !== handoffEngine).map(x => [x.value, targetSource(x.value)]));
      handoffNode = (
        <HandoffDialog
          key={`${s.id}:${handoff.mode}`}
          mode={handoff.mode}
          from={{ id: from, label: fromLabel(s, from, handoffAccounts) }}
          sourceEngine={handoffEngine}
          targets={targets}
          accounts={handoffOptions(handoffEngine, handoffAccounts ?? null, from) ?? []}
          pref={handoff.pref[handoffPrefKey(handoffEngine, from)] ?? null}
          session={isCurrent ? config ?? null : null}
          models={native ? byAccount(handoffEngine, handoffAccounts ?? null, sources) : models}
          memory={native ? byAccount(handoffEngine, handoffAccounts ?? null, engineConfigs) : accountConfigs}
          defaults={native ? engineConfigs?.[handoffEngine + ':'] ?? config ?? engineEmptyDefaults(handoffEngine) : defaults ?? FALLBACK_DEFAULTS}
          onNeedModels={(a) => needModels(handoffEngine, a)}
          running={isCurrent && busy}
          delegatesRunning={delegatesRunning}
          blocker={blocker}
          onRefreshQuota={handoffEngine === engine ? refreshQuota : () => refreshEngine(handoffEngine)}
          onConfirm={async (r) => {
            if (settings) await api.saveHandoffPref(from, r, handoffEngine);
            else {
              const { wrapping } = await api.handoffSession(s.id, r);
              if (!isCurrent && wrapping) flash?.(`已请 ${wrapping} 个子代理收尾，可在原会话查看进度或取消交接`);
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

  return { rowAccount, rowAccountOf, planAccounts, draftAccounts, draftAccountsLoading, headerMark, notice, transferring, stopHandoff, onHandoff, openDialog, trail: trailNode, dialog: dialogNode, handoffDialog: handoffNode };
}
