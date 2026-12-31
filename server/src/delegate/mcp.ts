// Cosyee 内置委派与控制工具的定义及覆盖辅助函数。
// 工具逻辑与任务状态在 DelegateJobs（jobs.ts，由 Manager 持有，比 runner / CLI 进程活得久）。
import { DELEGATE_ROUTE_SUBTYPE } from '@cosyee/shared';
import { ORGANIZE_NOTE_TOOL, RECORD_NOTE_TOOL } from '../notes/prompts.js';
import {
  DELEGATE_HOST_TOOL_CANONICAL_NAMES,
  hostToolCanonicalName,
} from '../engine/tools/registry.js';
import type { Json } from '../engine/shared/jsonLines.js';
import { agentSchemas } from './agentSchemas.js';
import { agentRoles, type DelegateAgent } from './agents.js';
import type { BackendResult, BackendRunOptions } from './backend.js';
import { applySchemaOverride, type ToolDef } from './schemaOverride.js';
import { reportInvalidToolOverride, type ToolOverridesSource } from './texts.js';

export const MCP_SERVER = 'cosyee';
export const DELEGATE_TOOL_NAME = hostToolCanonicalName('AgentStart');
export const REQUEST_COMPACTION_TOOL_NAME = hostToolCanonicalName('request_compaction');
export const ORGANIZE_DECISION_TOOL_NAME = hostToolCanonicalName('organize_decision');
export const RECORD_DECISION_TOOL_NAME = hostToolCanonicalName('record_decision');

/** 直接加载，不经 ToolSearch */
const ALWAYS_LOAD = { 'anthropic/alwaysLoad': true };

export const REQUEST_COMPACTION_TOOL = {
  name: 'request_compaction',
  description: '无参申请压缩当前会话上下文。受理后结束本轮，宿主会在安全点压缩。',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  _meta: ALWAYS_LOAD,
};

export const ORGANIZE_DECISION_TOOL = ORGANIZE_NOTE_TOOL;

export const RECORD_DECISION_TOOL = {
  ...RECORD_NOTE_TOOL,
  _meta: ALWAYS_LOAD,
};

/** The host supplies eligible roles, not a list of machines. Authorization is checked again on dispatch. */
export function agentTools(agents: DelegateAgent[], options: { delegate?: boolean; independent?: boolean } = {}) {
  return agentSchemas(options.delegate === false ? [] : agentRoles(agents).map(a => a.name), options);
}

export const DELEGATE_TOOL_NAMES = [...DELEGATE_HOST_TOOL_CANONICAL_NAMES];

/**
 * 仅与 Claude 原生子代理 / Agent Teams 相关的内置工具：
 * - Agent（别名 Task）：启动原生子代理（整条停用后 CLI 会恢复内置 WebFetch）
 * - SendMessage / ListAgents（别名 ListPeers）：给原生子代理 / teammates 发消息、列出它们
 * - TeamCreate / TeamDelete：旧版 CLI 的 Agent Teams 工具（保留兼容）
 * 注意：TaskStop、Monitor 等后台 Bash 也会用到的工具不能加入。
 */
export const NATIVE_SUBAGENT_TOOLS: readonly string[] = [
  'Agent',
  'Task',
  'SendMessage',
  'ListAgents',
  'ListPeers',
  'TeamCreate',
  'TeamDelete',
];

export const DELEGATE_WARN_SUBTYPE = 'cosyee_delegate_warn';

/** 委派过程里的非致命告警（落盘进过程记录，便于排查 set_model 失败 / 零用量沉默等） */
export function delegateWarnEvent(toolUseId: string, message: string, at: number = Date.now()): Json {
  return {
    type: 'system',
    subtype: DELEGATE_WARN_SUBTYPE,
    parent_tool_use_id: toolUseId,
    message,
    at,
  };
}

/** 告诉前端某次子代理调用实际用的模型 / 强度（调用参数里看不到补上的默认值） */
export function agentParamsEvent(toolUseId: string, model: string | null | undefined, effort: string | null | undefined): Json {
  return { type: 'system', subtype: 'cosyee_agent_params', tool_use_id: toolUseId, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

/** 委派实际用的后端 / 账号 / 模型 / 强度（DelegateRunRoute 的事件形状） */
export function delegateRouteEvent(
  toolUseId: string,
  r: {
    backend: string;
    accountId: string;
    model?: string | null;
    effort?: string | null;
    /** 配置的路线没能开始、换了默认重跑（skipped = 一开始就判为不可用、没去跑）：原因与原来的后端 / 账号 / 模型 */
    fallback?: { reason: string; from: { backend: string; accountId: string; model: string | null }; to: 'default' | 'accountDefault' | 'chain'; skipped?: boolean };
  },
): Json {
  return {
    type: 'system',
    subtype: DELEGATE_ROUTE_SUBTYPE,
    tool_use_id: toolUseId,
    backend: r.backend,
    account_id: r.accountId,
    ...(r.model ? { model: r.model } : {}),
    ...(r.effort ? { effort: r.effort } : {}),
    ...(r.fallback
      ? {
          fallback: {
            reason: r.fallback.reason,
            to: r.fallback.to,
            ...(r.fallback.skipped ? { skipped: true } : {}),
            from: { backend: r.fallback.from.backend, account_id: r.fallback.from.accountId, ...(r.fallback.from.model ? { model: r.fallback.from.model } : {}) },
          },
        }
      : {}),
  };
}

export type RunFn = (o: BackendRunOptions) => Promise<BackendResult>;

export interface HostExtraTool {
  def: Json;
  call(args: Json, meta: { toolUseId: string | undefined }): Promise<Json>;
}

/** 套上 tools.json 里这个工具的覆盖；没有覆盖或覆盖不合法（可选上报）时退回原定义 */
export function applyToolOverride<T>(
  base: T,
  overrides: Record<string, unknown>,
  options: { placeholders?: string[]; report?: boolean; source?: ToolOverridesSource } = {},
): T {
  const def = base as unknown as ToolDef;
  if (!Object.hasOwn(overrides, def.name)) return base;
  const r = applySchemaOverride(def, overrides[def.name], options.placeholders ? { placeholders: options.placeholders } : {});
  if (r.ok) return r.tool as unknown as T;
  if (options.report !== false) reportInvalidToolOverride(def.name, r.errors, options.source);
  return base;
}
