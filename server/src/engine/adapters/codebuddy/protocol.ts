import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isLockedTool, type EngineUsage, type QuotaWindow, type ToolPolicy } from '@cosyee/shared';
import { fault } from '../../contract.js';
import { bridgeTool } from '../acp/policy.js';
import type { Json } from '../acp/rpc.js';
import { number } from '../acp/session.js';

const denied = [
  'Agent', 'Task', 'TeamCreate', 'TeamDelete', 'SendMessage', 'ListAgents', 'InterruptAgent',
  'CreateColleague', 'ManageColleague', 'DeleteColleague', 'ListColleagues', 'MessageColleague',
  'CreateChannel', 'ManageChannel', 'SpeakInChannel', 'ChannelTasks',
  'TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList', 'TaskStop', 'TaskOutput',
  'A2AGetAgentCard', 'A2ASendMessage', 'A2AGetTask', 'A2ACancelTask',
  'CronCreate', 'CronDelete', 'CronList', 'Workflow', 'WorkflowDone', 'EnterPlanMode',
  'ExitPlanMode', 'EnterWorktree', 'LeaveWorktree', 'PushNotification', 'AskUserQuestion',
  'ReportFindings', 'ImageGen', 'VideoGen', 'Artifact', 'ArtifactControl', 'LibraryUpload',
  'Skill', 'SkillManage', 'REPL',
];

/** 保守低于 Windows 命令行约 32767 字符上限，超长时退回用户消息前缀。 */
export const SYSTEM_PROMPT_ARG_LIMIT = 24000;

export async function codeBuddyArgs(dir: string, policy: ToolPolicy, systemPrompt: string) {
  // ACP 的 --disallowedTools 无效。CODEBUDDY_CONFIG_DIR 保持账号目录以便恢复 projects。
  const file = path.join(dir, 'settings.json');
  if (policy.only?.some(id => !bridgeTool(id)) ||
    policy.disableCategories?.some(c => !['ask', 'plan', 'agent', 'task'].includes(c)) && !policy.only)
    throw fault('UNSUPPORTED', '无法验证 CodeBuddy 原生工具的白名单或类别过滤');
  const deny = [...new Set([...denied, ...policy.disable?.filter(id =>
    !bridgeTool(id) && !isLockedTool(id, 'codebuddy')) ?? []])];
  await writeFile(file, JSON.stringify({ permissions: { deny } }), { mode: 0o600 });
  return ['--acp', '--settings', file, '--strict-mcp-config', ...(policy.only ? ['--tools', ''] : []),
    ...(systemPrompt && systemPrompt.length <= SYSTEM_PROMPT_ARG_LIMIT ? ['--append-system-prompt', systemPrompt] : [])];
}

export class CodeBuddyUsage {
  private points = new Map<string, Partial<EngineUsage>>();
  private costs = new Map<string, Map<string, number>>();
  private last?: string;
  private serial = 0;
  constructor(private sid: string, private quota: (window: QuotaWindow) => void) {}

  push(update: Json) {
    const meta = update._meta ?? {};
    const mid = meta['codebuddy.ai/messageId'];
    const u = meta.usage;
    const q = u?.quota;
    if (typeof q?.model === 'string' && q.model && q.percent != null && Number.isFinite(Number(q.percent))) {
      this.quota({ id: q.model, label: q.model, usedPercent: Math.max(0, Math.min(100, Number(q.percent))),
        resetsAt: Number(q.reset_at) > 0 ? Number(q.reset_at) * (Number(q.reset_at) < 1e12 ? 1000 : 1) : undefined });
    }
    const top = number(update.cost?.amount);
    const amount = top || number(u?.credit) || number(u?.credits) || (top ?? number(u?.credit) ?? number(u?.credits));
    const key = mid || meta.messageId || meta['codebuddy.ai/requestId'] || meta.requestId || ++this.serial;
    const prefix = 'codebuddy:' + this.sid + ':';
    const exact = mid && (number(u?.prompt_tokens) ?? 0) > 0;
    const id = exact || mid && this.points.has(prefix + mid) ? prefix + mid : this.last ?? prefix + 'credit:' + key;
    if (exact) {
      const read = Math.min(u.prompt_tokens, Math.max(number(u.prompt_tokens_details?.cached_tokens) ?? 0,
        number(u.prompt_cache_hit_tokens) ?? 0, number(u.cache_read_input_tokens) ?? 0));
      const write = number(u.prompt_cache_write_tokens) ?? number(u.cache_creation_input_tokens);
      this.points.set(id, {
        input: Math.max(0, u.prompt_tokens - read - (write ?? 0)), output: number(u.completion_tokens),
        cacheRead: u.prompt_tokens_details?.cached_tokens != null || u.prompt_cache_hit_tokens != null ||
          u.cache_read_input_tokens != null ? read : null, cacheWrite: write,
        reasoning: number(u.completion_tokens_details?.reasoning_tokens) ?? number(u.completion_thinking_tokens),
      });
      this.last = id;
    } else if (amount === null) return;
    const costs = this.costs.get(id) ?? new Map<string, number>();
    if (amount != null) costs.set(key, amount);
    this.costs.set(id, costs);
    const usage = { ...this.points.get(id) };
    if (costs.size) usage.amounts = [{ unit: 'credit', value: [...costs.values()].reduce((a, b) => a + b, 0) }];
    return { id, usage };
  }
}
