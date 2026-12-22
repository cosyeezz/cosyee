// 工具 / 子代理设置的补丁式草稿：面板上的修改先暂存为补丁（只含与当前基准不同的项），
// 用户点击「新会话生效」或「实时生效」后统一提交到 POST /api/tool-profile；「取消」清空草稿。
import { useCallback, useMemo, useRef, useState } from 'react';
import {
  correctAgentTokens,
  normalizeDisabledAgents,
  type ContextUsage,
  type SubagentConfig,
  type SubagentRoute,
  type SubagentState,
  type ToolProfileApply,
  type ToolProfilePatch,
} from '@cosyee/shared';
import { api } from '../core/api';
import { DELEGATE_AUX_ORDER, DELEGATE_TOOL } from '../ui/context/tools';
import { overlaySubagentState } from './useSubagents';

const DELEGATE_AUX_SET = new Set<string>([...DELEGATE_AUX_ORDER, 'mcp__cosyee__delegate_status']);

export interface ToolDraftBase {
  subagents: SubagentState | null;
  disabledTools: string[];
  disabledAgents: string[];
}

export interface ToolDraftApplied {
  state: SubagentState;
  disabledTools: string[];
  disabledAgents: string[];
}

export interface ToolDraftOptions {
  sessionId?: string | null;
  cwd?: string | null;
  onApplied?: (res: ToolDraftApplied, apply: ToolProfileApply) => void;
  onError?: (err: unknown) => void;
}

function sameFallbacks(a: SubagentRoute['fallbacks'], b: SubagentRoute['fallbacks']): boolean {
  const x = a ?? [];
  const y = b ?? [];
  return x.length === y.length
    && x.every((s, i) => s.group === y[i]!.group && (s.model ?? null) === (y[i]!.model ?? null) && (s.effort ?? null) === (y[i]!.effort ?? null));
}

function sameRoute(a: SubagentRoute | null | undefined, b: SubagentRoute | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.group === b.group
    && a.backend === b.backend
    && (a.model ?? null) === (b.model ?? null)
    && (a.effort ?? null) === (b.effort ?? null)
    && sameFallbacks(a.fallbacks, b.fallbacks)
  );
}

function sameRecord<T>(
  a: Record<string, T> | undefined,
  b: Record<string, T> | undefined,
  eq: (x: T | undefined, y: T | undefined) => boolean,
): boolean {
  const keys = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
  for (const k of keys) {
    if (!eq(a?.[k], b?.[k])) return false;
  }
  return true;
}

function sameStringSet(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const sa = new Set(a ?? []);
  const sb = new Set(b ?? []);
  if (sa.size !== sb.size) return false;
  for (const x of sa) if (!sb.has(x)) return false;
  return true;
}

export function sameSubagentConfig(a: SubagentConfig | null | undefined, b: SubagentConfig | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (!sameRoute(a.delegate.default, b.delegate.default)) return false;
  if (!sameRecord(a.delegate.agents, b.delegate.agents, sameRoute)) return false;
  if (!sameStringSet(a.hiddenAgents, b.hiddenAgents)) return false;
  return true;
}

/** 把工具开关补丁应用到已停用工具名单上（镜像服务端规则：启用 delegate 时顺手清掉历史残留的辅助工具停用项） */
export function applyToolsPatch(
  disabledTools: readonly string[],
  tools: Record<string, boolean> | undefined,
): string[] {
  if (!tools || Object.keys(tools).length === 0) return [...disabledTools];
  const off = new Set(disabledTools);
  for (const [name, enabled] of Object.entries(tools)) {
    if (DELEGATE_AUX_SET.has(name) && !enabled) continue;
    if (enabled) {
      off.delete(name);
      if (name === DELEGATE_TOOL) {
        for (const aux of DELEGATE_AUX_SET) off.delete(aux);
      }
    } else {
      off.add(name);
    }
  }
  return [...off];
}

/** 把智能体开关补丁应用到已关闭智能体名单上 */
export function applyAgentsPatch(
  disabledAgents: readonly string[] | { readonly native?: readonly string[]; readonly delegate?: readonly string[] },
  agents: Record<string, boolean> | undefined,
): string[] {
  const base = normalizeDisabledAgents(disabledAgents);
  if (!agents) return base;
  if (Object.keys(agents).length === 0) return base;
  const off = new Set(base);
  for (const [name, enabled] of Object.entries(agents)) {
    if (enabled) off.delete(name);
    else off.add(name);
  }
  return [...off];
}

interface RawDraft {
  subagents?: SubagentConfig;
  tools: Record<string, boolean>;
  agents: Record<string, boolean>;
}

const EMPTY_RAW: RawDraft = { tools: {}, agents: {} };

export function useToolDraft(base: ToolDraftBase, opts: ToolDraftOptions = {}) {
  const [raw, setRaw] = useState<RawDraft>(EMPTY_RAW);
  const [busy, setBusy] = useState(false);

  const optsRef = useRef(opts);
  optsRef.current = opts;
  const baseRef = useRef(base);
  baseRef.current = base;

  // 归一化补丁：与当前 base 相同的项自动剔除（切回原值即不再脏）
  const patch = useMemo<ToolProfilePatch>(() => {
    const out: ToolProfilePatch = {};
    if (raw.subagents && !sameSubagentConfig(raw.subagents, base.subagents?.config)) {
      out.subagents = raw.subagents;
    }
    const baseToolsOff = new Set(base.disabledTools);
    const tools: Record<string, boolean> = {};
    for (const [name, enabled] of Object.entries(raw.tools)) {
      if (DELEGATE_AUX_SET.has(name) && !enabled) continue;
      const baseEnabled = !baseToolsOff.has(name);
      const hasStaleAux = name === DELEGATE_TOOL && enabled && base.disabledTools.some((n) => DELEGATE_AUX_SET.has(n));
      if (enabled !== baseEnabled || hasStaleAux) tools[name] = enabled;
    }
    if (Object.keys(tools).length > 0) out.tools = tools;

    const baseAgents = normalizeDisabledAgents(base.disabledAgents);
    const baseAgentsOff = new Set(baseAgents);
    const agents: Record<string, boolean> = {};
    for (const [name, enabled] of Object.entries(raw.agents)) {
      const baseEnabled = !baseAgentsOff.has(name);
      if (enabled !== baseEnabled) agents[name] = enabled;
    }
    if (Object.keys(agents).length > 0) out.agents = agents;

    return out;
  }, [raw, base.subagents?.config, base.disabledTools, base.disabledAgents]);

  const dirty = !!(patch.subagents || patch.tools || patch.agents);

  /** 本次草稿里是否包含「需等压缩重建才生效」的改动（重新启用工具） */
  const hasEnable = useMemo(() => {
    if (patch.tools && Object.values(patch.tools).some(Boolean)) return true;
    return false;
  }, [patch]);

  /** 草稿里改动过的工具名（提示条计数、给芯片加「待生效」标记用） */
  const changedTools = useMemo(() => Object.keys(patch.tools ?? {}), [patch.tools]);
  /** 待生效的改动项数：每个工具、每个智能体开关各算 1 项，子代理配置整体算 1 项 */
  const changeCount = useMemo(
    () =>
      changedTools.length
      + Object.keys(patch.agents ?? {}).length
      + (patch.subagents ? 1 : 0),
    [changedTools, patch.agents, patch.subagents],
  );

  const setSubagents = useCallback((config: SubagentConfig) => {
    setRaw((prev) => {
      if (sameSubagentConfig(config, baseRef.current.subagents?.config)) {
        if (!prev.subagents) return prev;
        const { subagents: _, ...rest } = prev;
        return rest;
      }
      return { ...prev, subagents: config };
    });
  }, []);

  const setTool = useCallback((name: string, enabled: boolean) => {
    // 委派辅助工具跟随 delegate 一起启停，不能单独停用
    if (DELEGATE_AUX_SET.has(name) && !enabled) return;
    setRaw((prev) => {
      const baseOff = baseRef.current.disabledTools;
      const baseEnabled = !baseOff.includes(name);
      const hasStaleAux = name === DELEGATE_TOOL && enabled && baseOff.some((n) => DELEGATE_AUX_SET.has(n));
      const nextTools = { ...prev.tools };
      if (enabled === baseEnabled && !hasStaleAux) delete nextTools[name];
      else nextTools[name] = enabled;
      return { ...prev, tools: nextTools };
    });
  }, []);

  const setAgent = useCallback((name: string, enabled: boolean) => {
    setRaw((prev) => {
      const baseOff = normalizeDisabledAgents(baseRef.current.disabledAgents);
      const baseEnabled = !baseOff.includes(name);
      const nextAgents = { ...prev.agents };
      if (enabled === baseEnabled) delete nextAgents[name];
      else nextAgents[name] = enabled;
      return { ...prev, agents: nextAgents };
    });
  }, []);

  const cancel = useCallback(() => {
    setRaw(EMPTY_RAW);
  }, []);

  const effectiveDisabledTools = useMemo(
    () => (patch.tools ? applyToolsPatch(base.disabledTools, patch.tools) : base.disabledTools),
    [base.disabledTools, patch.tools],
  );

  const effectiveDisabledAgents = useMemo(
    () => (patch.agents ? applyAgentsPatch(base.disabledAgents, patch.agents) : normalizeDisabledAgents(base.disabledAgents)),
    [base.disabledAgents, patch.agents],
  );

  const overlayState = useMemo<SubagentState | null>(() => {
    if (!base.subagents) return null;
    if (!dirty) return base.subagents;
    return overlaySubagentState(base.subagents, patch.subagents ?? base.subagents.config, {
      ...(patch.agents ? { disabledAgents: effectiveDisabledAgents } : {}),
    });
  }, [base.subagents, dirty, patch, effectiveDisabledAgents]);

  const overlayContext = useCallback(
    (usage: ContextUsage | null): ContextUsage | null => {
      if (!usage) return null;
      if (!dirty) return usage;
      const nextDisabledAgents = patch.agents
        ? applyAgentsPatch(usage.disabledAgents ?? base.disabledAgents, patch.agents)
        : undefined;
      const overlaid: ContextUsage =
        patch.tools || patch.agents
          ? {
              ...usage,
              ...(patch.tools ? { disabledTools: applyToolsPatch(usage.disabledTools ?? base.disabledTools, patch.tools) } : {}),
              ...(nextDisabledAgents ? { disabledAgents: nextDisabledAgents } : {}),
            }
          : usage;
      // 原生 Agent 工具已全局关闭：Agent 工具提供的 Custom agents 不再随上下文发送
      return correctAgentTokens(overlaid);
    },
    [dirty, patch.tools, patch.agents, base.disabledTools, base.disabledAgents],
  );

  const patchRef = useRef(patch);
  patchRef.current = patch;

  const commit = useCallback(async (apply: ToolProfileApply, overridePatch?: ToolProfilePatch): Promise<void> => {
    const bodyPatch = overridePatch ?? patchRef.current;
    const { sessionId, cwd, onApplied, onError } = optsRef.current;
    setBusy(true);
    try {
      const res = await api.applyToolProfile(bodyPatch, apply, sessionId, cwd);
      if (overridePatch === undefined) setRaw(EMPTY_RAW);
      onApplied?.(
        {
          state: res.state,
          disabledTools: res.disabledTools,
          disabledAgents: normalizeDisabledAgents(res.disabledAgents),
        },
        apply,
      );
    } catch (e) {
      onError?.(e);
      throw e;
    } finally {
      setBusy(false);
    }
  }, []);

  return {
    patch,
    dirty,
    hasEnable,
    changedTools,
    changeCount,
    busy,
    setSubagents,
    setTool,
    setAgent,
    overlayState,
    overlayContext,
    commit,
    cancel,
  };
}
