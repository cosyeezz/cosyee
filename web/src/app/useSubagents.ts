// 子代理全局状态管理：读取、乐观更新、竞态保护、异常结构防御与失败回滚。
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  SUBAGENT_MODES, isDelegateAccountGroup, normalizeDisabledAgents,
  type SubagentConfig, type SubagentMode, type SubagentRoute, type SubagentState,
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

export function useSubagents(
  flash: (msg: string) => void,
  cwd?: string | null,
  sessionId?: string | null,
  opts?: { enabled?: boolean; defer?: boolean },
) {
  const enabled = opts?.enabled ?? true;
  const defer = opts?.defer ?? false;
  const [subagents, setSubagents] = useState<SubagentState | null>(null);
  const cacheRef = useRef<Map<string, { state: SubagentState; sig: string }>>(new Map());
  const cacheKey = `${cwd ?? ''}\0${sessionId ?? ''}`;
  const cacheKeyRef = useRef(cacheKey);
  cacheKeyRef.current = cacheKey;
  const seqRef = useRef(0);
  /** 本窗口正在进行的保存 / 开关请求数：进行中时忽略外部广播触发的刷新，避免旧值盖掉乐观更新或废掉在途保存 */
  const pendingSavesRef = useRef(0);
  const confirmedRef = useRef<SubagentState | null>(null);
  const aliveRef = useRef(true);

  const storeCache = useCallback((key: string, norm: SubagentState, clearOthers = false): SubagentState => {
    const cache = cacheRef.current;
    if (clearOthers) cache.clear();
    const sig = JSON.stringify(norm);
    const prev = cache.get(key);
    if (prev && prev.sig === sig) {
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
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const querySubagents = useCallback(
    () => (sessionId ? api.subagents(cwd, sessionId) : api.subagents(cwd)),
    [cwd, sessionId],
  );

  const normalizeState = (s: SubagentState): SubagentState =>
    s.disabledAgents !== undefined ? { ...s, disabledAgents: normalizeDisabledAgents(s.disabledAgents) } : s;

  const fetchSubagents = useCallback(() => {
    const seq = ++seqRef.current;
    const key = cacheKeyRef.current;
    querySubagents()
      .then((s) => {
        if (!aliveRef.current || seq !== seqRef.current) return;
        if (isSubagentState(s)) {
          const stable = storeCache(key, normalizeState(s));
          confirmedRef.current = stable;
          setSubagents((prev) => (prev === stable ? prev : stable));
        }
      })
      .catch(() => {});
  }, [querySubagents, storeCache]);

  const refreshSubagents = useCallback(() => {
    if (pendingSavesRef.current > 0) return;
    fetchSubagents();
  }, [fetchSubagents]);

  /** 由外部提交（如 useToolDraft.commit）拿到最新服务端状态时直接写入，避免额外往返 */
  const applySubagentState = useCallback((s: SubagentState) => {
    if (!isSubagentState(s)) return;
    const stable = storeCache(cacheKeyRef.current, normalizeState(s), true);
    ++seqRef.current;
    confirmedRef.current = stable;
    setSubagents((prev) => (prev === stable ? prev : stable));
  }, [storeCache]);

  useEffect(() => {
    if (!enabled) return;
    const hit = cacheRef.current.get(cacheKey);
    if (hit) {
      cacheRef.current.delete(cacheKey);
      cacheRef.current.set(cacheKey, hit);
      confirmedRef.current = hit.state;
      setSubagents((prev) => (prev === hit.state ? prev : hit.state));
    }
    if (!defer) {
      fetchSubagents();
      return;
    }
    return scheduleIdle(fetchSubagents, { delayMs: hit ? 60 : 250, timeoutMs: hit ? 800 : 1800 });
  }, [fetchSubagents, enabled, defer, cacheKey]);

  const rollback = useCallback((seq: number) => {
    querySubagents()
      .then((s) => {
        if (!aliveRef.current || seq !== seqRef.current) return;
        if (isSubagentState(s)) {
          const norm = normalizeState(s);
          confirmedRef.current = norm;
          setSubagents(norm);
        } else if (confirmedRef.current) {
          setSubagents(confirmedRef.current);
        }
      })
      .catch(() => {
        if (!aliveRef.current || seq !== seqRef.current) return;
        if (confirmedRef.current) setSubagents(confirmedRef.current);
      });
  }, [querySubagents]);

  const changeSubagents = useCallback((c: SubagentConfig) => {
    const seq = ++seqRef.current;
    pendingSavesRef.current += 1;
    setSubagents((prev) => (prev ? overlaySubagentState(prev, c) : prev));
    api.saveSubagents(c, cwd)
      .then((r) => {
        pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1);
        if (!aliveRef.current || seq !== seqRef.current) return;
        if (isSubagentState(r?.state)) {
          const stable = storeCache(cacheKeyRef.current, normalizeState(r.state), true);
          confirmedRef.current = stable;
          setSubagents((prev) => (prev === stable ? prev : stable));
        } else {
          fetchSubagents();
        }
      })
      .catch((e) => {
        pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1);
        if (!aliveRef.current || seq !== seqRef.current) return;
        flash(`保存子代理设置失败：${errText(e)}`);
        rollback(seq);
      });
  }, [cwd, flash, fetchSubagents, rollback]);

  const toggleAgent = useCallback((mode: SubagentMode, name: string, enabled: boolean): Promise<boolean> => {
    const seq = ++seqRef.current;
    pendingSavesRef.current += 1;
    setSubagents((prev) => {
      if (!prev || !prev.disabledAgents) return prev;
      const cur = normalizeDisabledAgents(prev.disabledAgents);
      const rest = cur[mode].filter((n) => n !== name);
      return { ...prev, disabledAgents: { ...cur, [mode]: enabled ? rest : [...rest, name] } };
    });
    return api.setAgent(mode, name, enabled)
      .then((r) => {
        pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1);
        if (!aliveRef.current || seq !== seqRef.current) return true;
        if (Array.isArray(r?.disabledAgents) || isObj(r?.disabledAgents)) {
          const norm = normalizeDisabledAgents(r.disabledAgents);
          setSubagents((prev) => {
            if (!prev) return prev;
            const next = { ...prev, disabledAgents: norm };
            if (confirmedRef.current) confirmedRef.current = { ...confirmedRef.current, disabledAgents: norm };
            return next;
          });
        }
        fetchSubagents();
        return true;
      })
      .catch((e) => {
        pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1);
        if (!aliveRef.current || seq !== seqRef.current) return false;
        flash(`${enabled ? '开启' : '关闭'}智能体失败：${errText(e)}`);
        rollback(seq);
        return false;
      });
  }, [flash, fetchSubagents, rollback]);

  return { subagents, changeSubagents, refreshSubagents, toggleAgent, applySubagentState };
}
