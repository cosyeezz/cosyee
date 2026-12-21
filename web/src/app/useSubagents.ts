// 子代理全局状态管理：读取、乐观更新、竞态保护、异常结构防御与失败回滚。
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import {
  SUBAGENT_MODES, applySubagentAccountPatch, isDelegateAccountGroup, normalizeDisabledAgents,
  type SubagentAccountPatch, type SubagentConfig, type SubagentMode, type SubagentRoute, type SubagentState,
} from '@cosyee/shared';
import { api } from '../core/api';
import { scheduleIdle } from '../core/idle';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object';
const isMode = (x: unknown): x is SubagentMode => typeof x === 'string' && (SUBAGENT_MODES as readonly string[]).includes(x);
const isRoute = (x: unknown): x is SubagentRoute =>
  isObj(x)
  && typeof x.backend === 'string'
  && isDelegateAccountGroup(x.group)
  && (x.model === null || typeof x.model === 'string')
  && (x.effort === null || typeof x.effort === 'string');

/** 校验服务端返回的 SubagentState 结构，防止非预期响应导致渲染崩溃 */
export function isSubagentState(x: unknown): x is SubagentState {
  if (!isObj(x)) return false;
  if (!isMode(x.effective)) return false;
  if (!isObj(x.config) || !Array.isArray(x.accounts) || !isObj(x.routeFallbacks)) return false;
  const c = x.config;
  if (!isMode(c.mode)) return false;
  if (!isObj(c.native) || !isObj(c.delegate)) return false;
  if (typeof c.native.model !== 'string' || typeof c.native.effort !== 'string') return false;
  if (c.delegate.default !== null && !isRoute(c.delegate.default)) return false;
  return true;
}

const hasAccount = (state: SubagentState, route: SubagentRoute | null | undefined): boolean =>
  !!route && state.accounts.some((a) => a.group === route.group);

/** 两条路线指向同一个账号类型 / 后端 / 模型（可用性与思考强度无关）；两边都没选也算相同 */
const sameTarget = (a: SubagentRoute | null | undefined, b: SubagentRoute | null | undefined): boolean =>
  a && b
    ? a.group === b.group && a.backend === b.backend && (a.model ?? null) === (b.model ?? null) && sameChain(a.fallbacks, b.fallbacks)
    : !a && !b;

/** 备选链相同（类型与模型顺序一致；强度与可用性无关）；没配和空数组算相同 */
function sameChain(a: SubagentRoute['fallbacks'], b: SubagentRoute['fallbacks']): boolean {
  const x = a ?? [];
  const y = b ?? [];
  return x.length === y.length && x.every((s, i) => s.group === y[i]!.group && (s.model ?? null) === (y[i]!.model ?? null));
}

/** routeStatus 的 key（'default' / `agent:<类型名>`）在配置里对应的路线 */
const routeOf = (c: SubagentConfig, key: string): SubagentRoute | null | undefined =>
  key === 'default' ? c.delegate.default : c.delegate.agents?.[key.slice('agent:'.length)];

/**
 * 纯函数：把本地修改后的子代理配置（以及可选的 delegate 停用状态 / 已关闭智能体名单）叠加到服务端快照上，
 * 供乐观更新与 useToolDraft 共用。
 */
export function overlaySubagentState(
  prev: SubagentState,
  c: SubagentConfig,
  opts?: { delegateDisabled?: boolean; disabledAgents?: Record<SubagentMode, string[]> },
): SubagentState {
  // 若未显式告知 delegate 是否停用，沿用既有启发式：之前默认路线本身可用但仍退回原生时保持退回态
  const toolDisabled =
    opts?.delegateDisabled !== undefined
      ? opts.delegateDisabled
      : prev.config.mode === 'delegate'
        && prev.effective === 'native'
        && hasAccount(prev, prev.config.delegate.default);
  const defaultOk = hasAccount(prev, c.delegate.default);
  const effective: SubagentMode = c.mode === 'native' || toolDisabled || !defaultOk ? 'native' : 'delegate';
  const nextFallbacks: Record<string, string> = {};
  for (const [name, reason] of Object.entries(prev.routeFallbacks)) {
    const nextRoute = c.delegate.agents?.[name];
    if (!nextRoute) continue;
    // 路线没变（比如只改了别的类型）：原因照旧（额度用完这类账号在也会退回的）；换了路线就等服务端重新判断
    const prevRoute = prev.config.delegate.agents?.[name];
    if (sameTarget(prevRoute, nextRoute) || !hasAccount(prev, nextRoute)) nextFallbacks[name] = reason;
  }
  // 路线可用性只沿用没改过的路线；换了账号 / 模型的等服务端重新判断。老服务端不给就一直不带
  let nextStatus: SubagentState['routeStatus'];
  if (prev.routeStatus) {
    nextStatus = {};
    for (const [key, status] of Object.entries(prev.routeStatus)) {
      if (sameTarget(routeOf(prev.config, key), routeOf(c, key))) nextStatus[key] = status;
    }
  }
  const fallbackReason =
    effective === c.mode
      ? undefined
      : toolDisabled
        ? (prev.fallbackReason ?? '委派工具已在工具面板停用')
        : prev.fallbackReason;
  return {
    ...prev,
    config: c,
    effective,
    routeFallbacks: nextFallbacks,
    ...(nextStatus ? { routeStatus: nextStatus } : {}),
    fallbackReason,
    ...(opts?.disabledAgents !== undefined ? { disabledAgents: opts.disabledAgents } : {}),
  };
}

const MAX_ACCOUNT_PATCHES = 128;

/** 配置和账号选项不是同一条版本线。迟到的配置回执仍可确认配置，不能覆盖更新的选项和路线。 */
function keepNewerOptions(next: SubagentState, current: SubagentState | null): SubagentState {
  if (current?.accountOptionsRevision === undefined ||
      (next.accountOptionsRevision !== undefined && next.accountOptionsRevision >= current.accountOptionsRevision)) return next;
  const { defaultAccounts, fallbackReason, routeStatus, ...rest } = next;
  return {
    ...rest, accountOptionsRevision: current.accountOptionsRevision, accounts: current.accounts,
    effective: current.effective, routeFallbacks: current.routeFallbacks,
    ...(current.defaultAccounts !== undefined ? { defaultAccounts: current.defaultAccounts } : {}),
    ...(current.fallbackReason !== undefined ? { fallbackReason: current.fallbackReason } : {}),
    ...(current.routeStatus !== undefined ? { routeStatus: current.routeStatus } : {}),
  };
}

export function useSubagents(
  flash: (msg: string) => void,
  cwd?: string | null,
  sessionId?: string | null,
  opts?: { enabled?: boolean; defer?: boolean; identity?: string; authLostRef?: { readonly current: boolean } },
) {
  const enabled = opts?.enabled ?? true;
  const defer = opts?.defer ?? false;
  const [subagents, setSubagents] = useState<SubagentState | null>(null);
  // 同一授权期、工作区内才复用会话缓存；每次切换为回调和在途请求分配独立作用域。
  const cache = useMemo(() => new Map<string, { state: SubagentState; sig?: string }>(), [opts?.identity, cwd, enabled]);
  const cacheKey = sessionId ?? '';
  const authLostRef = opts?.authLostRef;
  const scope = useMemo(() => ({
    // 授权拒绝到 React 提交停用之间，异步失败也不能再发起回滚或修复读取。
    get active() { return this.mounted && !authLostRef?.current; },
    mounted: false, seq: 0, connection: 0, pendingSaves: 0, waiting: true,
    confirmed: cache.get(cacheKey)?.state ?? null, patches: new Array<SubagentAccountPatch>(), overflow: false,
    cancelIdle: undefined as (() => void) | undefined,
  }), [cache, cacheKey, authLostRef]);
  const connection = scope.connection;

  const storeCache = useCallback((key: string, norm: SubagentState, clearOthers = false): SubagentState => {
    if (clearOthers) cache.clear();
    const sig = JSON.stringify(norm);
    const prev = cache.get(key);
    if (prev && (prev.sig ?? JSON.stringify(prev.state)) === sig) {
      prev.sig = sig;
      cache.delete(key);
      cache.set(key, prev);
      return prev.state;
    }
    cache.delete(key);
    cache.set(key, { state: norm, sig });
    while (cache.size > 12) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    return norm;
  }, [cache]);

  useLayoutEffect(() => {
    scope.mounted = enabled;
    setSubagents(scope.confirmed);
    return () => {
      scope.mounted = false;
      scope.seq++;
      scope.cancelIdle?.();
      scope.patches.length = 0;
    };
  }, [scope, enabled]);

  const querySubagents = useCallback(
    () => (sessionId ? api.subagents(cwd, sessionId) : api.subagents(cwd)),
    [cwd, sessionId],
  );

  const normalizeState = (s: SubagentState): SubagentState =>
    s.disabledAgents !== undefined ? { ...s, disabledAgents: normalizeDisabledAgents(s.disabledAgents) } : s;

  // 同步推进确认基线，连续两帧无需等待 React 提交；增量路径不序列化整个配置。
  const publish = useCallback((state: SubagentState) => {
    if (state !== scope.confirmed) {
      cache.clear();
      cache.set(cacheKey, { state });
      scope.confirmed = state;
    }
    setSubagents(state);
  }, [cache, cacheKey, scope]);

  /** 先接纳本次读取或保存的权威配置，再按收到的顺序补齐更新的账号帧。 */
  const settle = useCallback((response: SubagentState | null, saved = false, repair = false) => {
    scope.waiting = false;
    if (response) {
      const state = keepNewerOptions(normalizeState(response), scope.confirmed);
      scope.confirmed = storeCache(cacheKey, state, saved);
    }
    let next = scope.confirmed;
    let retry = scope.overflow;
    if (!scope.overflow) {
      for (const frame of scope.patches) {
        const applied = next && applySubagentAccountPatch(next, frame);
        if (applied) next = applied;
        else if (!repair) {
          // 保留断点：补读结果可能刚好是该帧的 baseRevision，不能丢掉这帧及后续帧。
          retry = true;
          break;
        }
      }
    }
    if (!retry || repair || scope.overflow) scope.patches.length = 0;
    scope.overflow = false;
    if (next) publish(next);
    else setSubagents(null);
    return retry && !repair;
  }, [cacheKey, scope, storeCache, publish]);

  const fetchSubagents = useCallback(async (repair = false) => {
    if (!scope.active) return;
    scope.cancelIdle?.();
    const seq = ++scope.seq;
    scope.waiting = true;
    // 一批坏帧至多补读一次。补读期间新到的连续帧仍按新基线追上。
    for (;;) {
      const result = await querySubagents().catch(() => null);
      if (!scope.active || seq !== scope.seq) return;
      if (!settle(isSubagentState(result) ? result : null, false, repair)) return;
      repair = true;
      scope.waiting = true;
    }
  }, [scope, querySubagents, settle]);

  const refreshSubagents = useCallback(() => {
    if (scope.pendingSaves > 0) return;
    void fetchSubagents();
  }, [scope, fetchSubagents]);

  const receiveAccountPatch = useCallback((patch: SubagentAccountPatch) => {
    if (!scope.active) return;
    if (scope.waiting) {
      if (scope.patches.length < MAX_ACCOUNT_PATCHES) scope.patches.push(patch);
      else scope.overflow = true;
      return;
    }
    const next = scope.confirmed && applySubagentAccountPatch(scope.confirmed, patch);
    if (!next) {
      scope.patches.push(patch);
      void fetchSubagents(true);
    } else if (next !== scope.confirmed) publish(next);
  }, [scope, fetchSubagents, publish]);

  const reconnectSubagents = useCallback(() => {
    if (!scope.active) return;
    scope.cancelIdle?.();
    scope.seq++;
    scope.connection++;
    scope.pendingSaves = 0;
    scope.waiting = true;
    scope.overflow = false;
    scope.patches.length = 0;
    scope.confirmed = null;
    cache.clear();
    setSubagents(null);
    void fetchSubagents();
  }, [scope, cache, fetchSubagents]);

  /** 由外部提交（如 useToolDraft.commit）拿到最新服务端状态时直接写入，避免额外往返 */
  const applySubagentState = useCallback((s: SubagentState) => {
    if (!scope.active || connection !== scope.connection || !isSubagentState(s)) return;
    scope.cancelIdle?.();
    ++scope.seq;
    if (settle(s, true)) void fetchSubagents(true);
  }, [connection, scope, settle, fetchSubagents]);

  useEffect(() => {
    if (!enabled) return;
    if (!defer) {
      void fetchSubagents();
      return;
    }
    const hit = !!scope.confirmed;
    scope.cancelIdle = scheduleIdle(fetchSubagents, { delayMs: hit ? 60 : 250, timeoutMs: hit ? 800 : 1800 });
    return scope.cancelIdle;
  }, [fetchSubagents, scope, enabled, defer]);

  const changeSubagents = useCallback((c: SubagentConfig) => {
    if (!scope.active || scope.connection !== connection) return;
    scope.cancelIdle?.();
    const seq = ++scope.seq;
    scope.pendingSaves++;
    scope.waiting = true;
    setSubagents((prev) => (prev ? overlaySubagentState(prev, c) : prev));
    api.saveSubagents(c, cwd)
      .then((r) => {
        if (!scope.active || scope.connection !== connection) return;
        scope.pendingSaves--;
        if (seq !== scope.seq) return;
        if (!isSubagentState(r?.state)) void fetchSubagents();
        else if (settle(r.state, true)) void fetchSubagents(true);
      })
      .catch((e) => {
        if (!scope.active || scope.connection !== connection) return;
        scope.pendingSaves--;
        if (seq !== scope.seq) return;
        flash(`保存子代理设置失败：${errText(e)}`);
        void fetchSubagents();
      });
  }, [scope, connection, cwd, flash, fetchSubagents, settle]);

  const toggleAgent = useCallback((mode: SubagentMode, name: string, enabled: boolean): Promise<boolean> => {
    if (!scope.active || scope.connection !== connection) return Promise.resolve(false);
    scope.cancelIdle?.();
    const seq = ++scope.seq;
    scope.pendingSaves++;
    scope.waiting = true;
    setSubagents((prev) => {
      if (!prev || !prev.disabledAgents) return prev;
      const cur = normalizeDisabledAgents(prev.disabledAgents);
      const rest = cur[mode].filter((n) => n !== name);
      return { ...prev, disabledAgents: { ...cur, [mode]: enabled ? rest : [...rest, name] } };
    });
    return api.setAgent(mode, name, enabled)
      .then((r) => {
        if (!scope.active || scope.connection !== connection) return true;
        scope.pendingSaves--;
        if (seq !== scope.seq) return true;
        if (Array.isArray(r?.disabledAgents) || isObj(r?.disabledAgents)) {
          const norm = normalizeDisabledAgents(r.disabledAgents);
          if (scope.confirmed) scope.confirmed = { ...scope.confirmed, disabledAgents: norm };
          setSubagents((prev) => prev ? { ...prev, disabledAgents: norm } : prev);
        }
        void fetchSubagents();
        return true;
      })
      .catch((e) => {
        if (!scope.active || scope.connection !== connection) return false;
        scope.pendingSaves--;
        if (seq !== scope.seq) return false;
        flash(`${enabled ? '开启' : '关闭'}智能体失败：${errText(e)}`);
        void fetchSubagents();
        return false;
      });
  }, [scope, connection, flash, fetchSubagents]);

  return {
    subagents: !enabled || authLostRef?.current ? null : scope.mounted ? subagents : scope.confirmed,
    changeSubagents, refreshSubagents, toggleAgent, applySubagentState, receiveAccountPatch, reconnectSubagents,
  };
}
