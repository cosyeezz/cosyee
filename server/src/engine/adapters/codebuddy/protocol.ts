import { readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isLockedTool, type DelegateTuningPolicy, type EngineUsage, type QuotaWindow, type ToolPolicy } from '@cosyee/shared';
import { fault } from '../../contract.js';
import { bridgeTool } from '../acp/policy.js';
import type { Json } from '../acp/rpc.js';
import { number } from '../acp/session.js';

/** 后台命令的标准输出文件：<临时目录>/codebuddy-<用户>/<项目>/<会话>/bg-tasks/<任务>.stdout.log。找不到返回 undefined。 */
export async function backgroundOutput(sid: string, taskId: string): Promise<string | undefined> {
  if (![sid, taskId].every(id => /^[\w-]+$/.test(id))) return;
  const list = (dir: string) => readdir(dir).catch(() => [] as string[]);
  const root = tmpdir();
  for (const user of await list(root)) {
    if (!user.startsWith('codebuddy-')) continue;
    for (const project of await list(path.join(root, user))) {
      const file = path.join(root, user, project, sid, 'bg-tasks', taskId + '.stdout.log');
      if (await stat(file).then(s => s.isFile(), () => false)) return file;
    }
  }
}

export const CODEBUDDY_DENIED_TOOLS = [
  'Agent', 'Task', 'TeamCreate', 'TeamDelete', 'SendMessage',
  'TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList', 'TaskStop', 'TaskOutput',
  'CronCreate', 'CronDelete', 'CronList',
  'Workflow', 'WorkflowDone',
  'EnterPlanMode', 'ExitPlanMode', 'EnterWorktree', 'LeaveWorktree',
  'PushNotification', 'AskUserQuestion', 'ReportFindings',
  'ImageGen', 'VideoGen', 'Artifact', 'ArtifactControl', 'LibraryUpload',
  'Skill',
] as const;

const EXTRA_ALWAYS_DENIED = [
  'ListAgents', 'InterruptAgent',
  'CreateColleague', 'ManageColleague', 'DeleteColleague', 'ListColleagues', 'MessageColleague',
  'CreateChannel', 'ManageChannel', 'SpeakInChannel', 'ChannelTasks',
  'A2AGetAgentCard', 'A2ASendMessage', 'A2AGetTask', 'A2ACancelTask',
  'SkillManage', 'REPL',
] as const;

/** tuningView 默认禁用里可放开的非底线项；原生子代理/团队/工作流、无人值守 ask/plan、锁定工具均不可放开 */
const TUNABLE_DENIED = new Set([
  'TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList', 'TaskStop', 'TaskOutput',
  'CronCreate', 'CronDelete', 'CronList',
  'EnterWorktree', 'LeaveWorktree',
  'PushNotification', 'ReportFindings',
  'ImageGen', 'VideoGen', 'Artifact', 'ArtifactControl', 'LibraryUpload',
]);

export const CODEBUDDY_LOCKED_DENIED_TOOLS: readonly string[] = CODEBUDDY_DENIED_TOOLS.filter(
  id => !TUNABLE_DENIED.has(id) || isLockedTool(id, 'codebuddy'),
);

export function codeBuddyEffectiveDeniedTools(tuning?: DelegateTuningPolicy): string[] {
  const allow = new Set((tuning?.allow ?? []).filter(id => TUNABLE_DENIED.has(id) && !isLockedTool(id, 'codebuddy')));
  const base = CODEBUDDY_DENIED_TOOLS.filter(id => !allow.has(id));
  const extra = (tuning?.deny ?? []).filter(id => !bridgeTool(id) && !isLockedTool(id, 'codebuddy'));
  return [...new Set([...base, ...extra])];
}

/** 保守低于 Windows 命令行约 32767 字符上限，超长时退回用户消息前缀。 */
export const SYSTEM_PROMPT_ARG_LIMIT = 24000;

export async function codeBuddyArgs(dir: string, policy: ToolPolicy, systemPrompt: string, hooks?: Json, tuning?: DelegateTuningPolicy) {
  // ACP 的 --disallowedTools 无效。CODEBUDDY_CONFIG_DIR 保持账号目录以便恢复 projects。
  const file = path.join(dir, 'settings.json');
  if (policy.only?.some(id => !bridgeTool(id)) ||
    policy.disableCategories?.some(c => !['ask', 'plan', 'agent', 'task'].includes(c)) && !policy.only)
    throw fault('UNSUPPORTED', '无法验证 CodeBuddy 原生工具的白名单或类别过滤');
  const effectiveDenied = codeBuddyEffectiveDeniedTools(tuning);
  const policyDisable = (policy.disable ?? []).filter(id => !bridgeTool(id) && !isLockedTool(id, 'codebuddy'));
  const deny = [...new Set([...effectiveDenied, ...EXTRA_ALWAYS_DENIED, ...policyDisable])];
  await writeFile(file, JSON.stringify({ permissions: { deny }, ...(hooks && { hooks }) }), { mode: 0o600 });
  return ['--acp', '--settings', file, '--strict-mcp-config', ...(policy.only ? ['--tools', ''] : []),
    ...(systemPrompt && systemPrompt.length <= SYSTEM_PROMPT_ARG_LIMIT ? ['--append-system-prompt', systemPrompt] : [])];
}

/** 接口与会话记录里的用量字段相同。 */
export function tokens(u: Json): Partial<EngineUsage> {
  const read = Math.min(u.prompt_tokens, Math.max(number(u.prompt_tokens_details?.cached_tokens) ?? 0,
    number(u.prompt_cache_hit_tokens) ?? 0, number(u.cache_read_input_tokens) ?? 0));
  const write = number(u.prompt_cache_write_tokens) ?? number(u.cache_creation_input_tokens);
  return {
    input: Math.max(0, u.prompt_tokens - read - (write ?? 0)), output: number(u.completion_tokens),
    cacheRead: u.prompt_tokens_details?.cached_tokens != null || u.prompt_cache_hit_tokens != null ||
      u.cache_read_input_tokens != null ? read : null, cacheWrite: write,
    reasoning: number(u.completion_tokens_details?.reasoning_tokens) ?? number(u.completion_thinking_tokens),
  };
}

export class CodeBuddyUsage {
  private points = new Map<string, Partial<EngineUsage>>();
  private costs = new Map<string, Map<string, number>>();
  private last?: string;
  private serial = 0;
  private pending: number | null = null;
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
    let amount = top || number(u?.credit) || number(u?.credits) || (top ?? number(u?.credit) ?? number(u?.credits));
    // 同一请求先来一条服务商编号的用量（驼峰字段），再来一条会话编号的，前者只留积分备用。
    if (number(u?.inputTokens) !== null && u.prompt_tokens === undefined) {
      this.pending = amount;
      return;
    }
    if (mid && amount === null) amount = this.pending;
    this.pending = null;
    const key = mid || meta.messageId || meta['codebuddy.ai/requestId'] || meta.requestId || ++this.serial;
    const prefix = 'codebuddy:' + this.sid + ':';
    const exact = mid && (number(u?.prompt_tokens) ?? 0) > 0;
    const id = exact || mid && this.points.has(prefix + mid) ? prefix + mid : this.last ?? prefix + 'credit:' + key;
    if (exact) {
      this.points.set(id, tokens(u));
      this.last = id;
    } else if (amount === null) return;
    const costs = this.costs.get(id) ?? new Map<string, number>();
    if (amount != null) costs.set(key, amount);
    this.costs.set(id, costs);
    return { id, usage: { ...this.points.get(id), ...this.amounts(id), final: false } };
  }

  /** 已报过精确用量的请求 */
  get ids() { return this.points.keys(); }

  amounts(id: string): Partial<EngineUsage> {
    const costs = this.costs.get(id);
    return costs?.size ? { amounts: [{ unit: 'credit', value: [...costs.values()].reduce((a, b) => a + b, 0) }] } : {};
  }
}
