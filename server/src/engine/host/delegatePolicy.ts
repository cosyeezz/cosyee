// 委派会话的权限策略纯计算，由 GenericDelegateBackend 与权限对照测试共用。
import {
  engineTools, isTunableDelegateBackend,
  type DelegateTuning,
  type EngineType,
  type ResourcePolicy,
} from '@cosyee/shared';
import { NATIVE_SUBAGENT_TOOLS } from '../../delegate/mcp.js';
import { CLAUDE_DELEGATE_DISALLOWED_TOOLS } from './claudeDelegateProtocol.js';
import { claudeDelegateTools, normalizeTuning } from '../resources/tools.js';
import { restrictedResources } from '../consumers/session.js';

export interface DelegateResourcePolicyInput {
  type: EngineType;
  tools?: readonly string[];
  disallowedTools?: readonly string[];
  readOnly?: boolean;
  /** Claude 委派不读这一项 */
  mcpPolicy?: ResourcePolicy;
  tuning?: DelegateTuning;
  reuse?: boolean;
}

const EMPTY_TUNING: DelegateTuning = { extraDenied: {}, allowed: {} };

/**
 * 计算委派会话传给引擎的资源策略（ResourcePolicy）。
 * - Claude 委派：合并原生子代理工具、CLAUDE_DELEGATE_DISALLOWED_TOOLS（经 tuning 覆盖）与 disallowedTools；
 *   续接时显式给出 readOnly: false 以便清除旧会话的只读标记。
 * - 非 Claude 委派：先走 restrictedResources；可调引擎带上 tuning，续接时若已清空则显式带空对象 `{}` 通知清除旧值。
 */
export function delegateResourcePolicy(input: DelegateResourcePolicyInput): ResourcePolicy | undefined {
  const { type, readOnly = false, reuse = false } = input;
  const tuning = input.tuning ?? EMPTY_TUNING;
  if (engineTools(type).route === 'sdk') {
    return {
      tools: claudeDelegateTools(NATIVE_SUBAGENT_TOOLS, CLAUDE_DELEGATE_DISALLOWED_TOOLS,
        tuning, input.tools, input.disallowedTools),
      ...(readOnly ? { readOnly: true } : reuse ? { readOnly: false } : {}),
    };
  }
  const base = restrictedResources(
    input.mcpPolicy,
    readOnly,
    input.tools ? [...input.tools] : undefined,
    input.disallowedTools ? [...input.disallowedTools] : undefined,
    reuse,
  );
  if (!isTunableDelegateBackend(type)) return base;
  const nextTuning = normalizeTuning({ deny: tuning.extraDenied[type], allow: tuning.allowed[type] });
  if (!nextTuning) {
    // 续接时设置为空也显式带空 tuning，让 mergePolicy 与 configure 清除旧值。
    return reuse ? { ...base, tuning: {} } : base;
  }
  return { ...base, tuning: nextTuning };
}
