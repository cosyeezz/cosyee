// 主会话模型可见的英文系统文案（纯函数）：
// 工具/子代理实时变更通知、PreToolUse 拦截理由、压缩后状态说明、计划批准提示。
// 注意：面向模型的文本一律用英文且不出现品牌名，机器标识（mcp__cosyee__*）除外。
import { DELEGATE_TOOL_NAME, DELEGATE_TOOL_NAMES, NATIVE_SUBAGENT_TOOLS } from '../delegate/mcp.js';

export interface Announced {
  /** 用户停用的工具名（可能包含 mcp__cosyee__delegate） */
  deny: string[];
  disabledAgents: string[];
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
 * - 通用工具 diff 排除 NATIVE_SUBAGENT_TOOLS 与 DELEGATE_TOOL_NAMES（它们由固定委派规则与 gate 管理）；
 * - 重新放开的工具若当前不在 wire 上（wireTools 非空且不含该工具），则不通知。
 */
export function changeNotice(
  prev: Announced,
  next: Announced,
  o: { wireTools: Set<string> | null },
): string | null {
  const lines: string[] = [];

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

  return lines.length > 0 ? lines.join('\n') : null;
}

/**
 * 判断一次工具调用是否应被 PreToolUse 拦截，需要拦截时返回英文理由，否则返回 null。
 * Task 是 Agent 的别名，文案统一显示为 Agent。
 */
export function gateReason(tool: string, _input: Record<string, any>, s: Announced): string | null {
  const display = tool === 'Task' ? 'Agent' : tool;

  if (tool === 'Agent' || tool === 'Task') {
    return `Agent is disabled in this session. Use ${DELEGATE_TOOL_NAME} instead.`;
  }
  if (tool === 'SendMessage') {
    return `SendMessage is disabled in this session. Use ${DELEGATE_SEND_TOOL_NAME} instead.`;
  }
  if (NATIVE_SUBAGENT_TOOLS.includes(tool)) {
    return `${display} is disabled in this session.`;
  }

  if (s.deny.includes(tool) || (display !== tool && s.deny.includes(display))) {
    return `${display} is disabled in this session.`;
  }

  return null;
}

/**
 * 生成当前限制的紧凑说明（用于压缩后补回模型上下文）；没有任何限制时返回 null。
 */
export function stateNote(s: Announced, wireTools: Set<string> | null): string | null {
  const lines: string[] = [];

  if (s.deny.includes(DELEGATE_TOOL_NAME)) {
    lines.push('mcp__cosyee__delegate tools are disabled in this session.');
  } else if (wireTools === null || wireTools.has('Agent') || wireTools.has('Task')) {
    lines.push('Subagents run through mcp__cosyee__delegate; Agent and SendMessage are unavailable.');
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
