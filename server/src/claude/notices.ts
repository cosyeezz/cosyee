// 主会话模型可见的英文系统文案（纯函数）：
// 工具/子代理实时变更通知、PreToolUse 拦截理由、压缩后状态说明、计划批准提示。
// 注意：面向模型的文本一律用英文且不出现品牌名，机器标识（mcp__cosyee__*）除外。
import type { SubagentMode } from '@cosyee/shared';
import { DELEGATE_TOOL_NAME, DELEGATE_TOOL_NAMES, NATIVE_SUBAGENT_TOOLS } from '../delegate/mcp.js';

export interface Announced {
  mode: SubagentMode;
  /** 用户停用的工具名（可能包含 mcp__cosyee__delegate） */
  deny: string[];
  disabledAgents: string[];
  delegatePromptSent: boolean;
}

export const PLAN_APPROVED_NOTE = 'The plan was approved. Permission mode is now auto: you can edit files and run commands.';

const DELEGATE_SEND_TOOL_NAME = 'mcp__cosyee__delegate_send';
const SUBAGENT_MANAGED_TOOLS = new Set<string>([...NATIVE_SUBAGENT_TOOLS, ...DELEGATE_TOOL_NAMES]);

function unique(list: readonly string[]): string[] {
  const out: string[] = [];
  for (const item of list) {
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

/**
 * 对比前后已通告状态，生成增量变更通知（多行用 \n 拼接；无可见变化时返回 null）。
 * - 子代理模式切换由专门的一行覆盖，通用工具 diff 排除 NATIVE_SUBAGENT_TOOLS 与 DELEGATE_TOOL_NAMES；
 * - 重新放开的工具若当前不在 wire 上（wireTools 非空且不含该工具），则不通知。
 */
export function changeNotice(
  prev: Announced,
  next: Announced,
  o: { wireTools: Set<string> | null; delegatePrompt: string },
): string | null {
  const lines: string[] = [];

  if (prev.mode === 'native' && next.mode === 'delegate') {
    let line =
      'Subagent setup changed: Agent and SendMessage are unavailable. ' +
      'For subagent work use mcp__cosyee__delegate (list agent types with mcp__cosyee__delegate_agents).';
    if (!prev.delegatePromptSent && o.delegatePrompt) {
      line += ' ' + o.delegatePrompt;
    }
    lines.push(line);
  } else if (prev.mode === 'delegate' && next.mode === 'native') {
    lines.push('Subagent setup changed: mcp__cosyee__delegate tools are unavailable. Use the Agent tool for subagent work.');
  }

  const prevDeny = new Set(prev.deny.filter((t) => !SUBAGENT_MANAGED_TOOLS.has(t)));
  const nextDeny = new Set(next.deny.filter((t) => !SUBAGENT_MANAGED_TOOLS.has(t)));

  const newlyDenied = unique(next.deny.filter((t) => !SUBAGENT_MANAGED_TOOLS.has(t) && !prevDeny.has(t)));
  if (newlyDenied.length > 0) {
    lines.push(`Disabled in this session: ${newlyDenied.join(', ')}. Do not call them.`);
  }

  const newlyAllowed = unique(
    prev.deny.filter(
      (t) =>
        !SUBAGENT_MANAGED_TOOLS.has(t) &&
        !nextDeny.has(t) &&
        (o.wireTools === null || o.wireTools.has(t)),
    ),
  );
  if (newlyAllowed.length > 0) {
    lines.push(`Available again: ${newlyAllowed.join(', ')}.`);
  }

  if (prev.mode === next.mode) {
    const prevAgents = new Set(prev.disabledAgents);
    const nextAgents = new Set(next.disabledAgents);

    const newlyDisabledAgents = unique(next.disabledAgents.filter((a) => !prevAgents.has(a)));
    if (newlyDisabledAgents.length > 0) {
      lines.push(`Subagent types disabled: ${newlyDisabledAgents.join(', ')}.`);
    }

    const reenabledAgents = unique(prev.disabledAgents.filter((a) => !nextAgents.has(a)));
    if (reenabledAgents.length > 0) {
      lines.push(`Subagent types available again: ${reenabledAgents.join(', ')}.`);
    }
  }

  return lines.length > 0 ? lines.join('\n') : null;
}

/**
 * 判断一次工具调用是否应被 PreToolUse 拦截，需要拦截时返回英文理由，否则返回 null。
 * Task 是 Agent 的别名，文案统一显示为 Agent。
 */
export function gateReason(tool: string, input: Record<string, any>, s: Announced): string | null {
  const display = tool === 'Task' ? 'Agent' : tool;

  if (s.mode === 'delegate') {
    if (tool === 'Agent' || tool === 'Task') {
      return `Agent is disabled in this session. Use ${DELEGATE_TOOL_NAME} instead.`;
    }
    if (tool === 'SendMessage') {
      return `SendMessage is disabled in this session. Use ${DELEGATE_SEND_TOOL_NAME} instead.`;
    }
    if (NATIVE_SUBAGENT_TOOLS.includes(tool)) {
      return `${display} is disabled in this session.`;
    }
  } else {
    // native 模式：拦截委派系列工具
    if (DELEGATE_TOOL_NAMES.includes(tool)) {
      if (tool === DELEGATE_TOOL_NAME) {
        return `${DELEGATE_TOOL_NAME} is disabled in this session. Use Agent instead.`;
      }
      if (tool === DELEGATE_SEND_TOOL_NAME) {
        return `${DELEGATE_SEND_TOOL_NAME} is disabled in this session. Use SendMessage instead.`;
      }
      return `${tool} is disabled in this session.`;
    }
  }

  if (s.deny.includes(tool) || (display !== tool && s.deny.includes(display))) {
    return `${display} is disabled in this session.`;
  }

  if (s.mode === 'native' && (tool === 'Agent' || tool === 'Task')) {
    const raw = typeof input?.subagent_type === 'string' ? input.subagent_type.trim() : '';
    const subType = raw || 'general-purpose';
    if (s.disabledAgents.includes(subType)) {
      return `Agent(${subType}) is disabled in this session.`;
    }
  }

  return null;
}

/**
 * 生成当前限制的紧凑说明（用于压缩后补回模型上下文）；没有任何限制时返回 null。
 */
export function stateNote(s: Announced, wireTools: Set<string> | null): string | null {
  const lines: string[] = [];

  if (s.mode === 'delegate' && (wireTools === null || wireTools.has('Agent') || wireTools.has('Task'))) {
    lines.push('Subagents run through mcp__cosyee__delegate; Agent and SendMessage are unavailable.');
  } else if (s.mode === 'native' && (wireTools === null || wireTools.has(DELEGATE_TOOL_NAME))) {
    lines.push('mcp__cosyee__delegate tools are unavailable; use the Agent tool for subagents.');
  }

  const denied = unique(
    s.deny.filter((t) => !SUBAGENT_MANAGED_TOOLS.has(t) && (wireTools === null || wireTools.has(t))),
  );
  if (denied.length > 0) {
    lines.push(`Disabled in this session: ${denied.join(', ')}.`);
  }

  const disabledAgents = unique(s.disabledAgents);
  if (disabledAgents.length > 0) {
    lines.push(`Subagent types disabled: ${disabledAgents.join(', ')}.`);
  }

  return lines.length > 0 ? lines.join('\n') : null;
}
