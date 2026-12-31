import type { BackendRunOptions } from './backend.js';
import type { RunAttempt } from './attempt.js';
import type { DelegateCtx, DelegateRouteChoice, Job } from './jobTypes.js';
import type { DelegateIdRecord } from './record.js';

interface RunData {
  job: Job;
  ctx: DelegateCtx;
  attempt: RunAttempt;
  rec: DelegateIdRecord | null;
  routed: DelegateRouteChoice | null;
  cwd: string;
  prompt: string;
  parentSessionId?: string;
  origin?: BackendRunOptions['origin'];
  agentReadOnly: boolean;
  disallowedTools: string[];
  systemPrompt: string;
  defaults?: BackendRunOptions['defaults'];
  effort?: BackendRunOptions['effort'];
  resume?: BackendRunOptions['resume'];
  mcpServers: NonNullable<BackendRunOptions['mcpServers']>;
  attach: boolean;
}

export function runOptions(data: RunData): BackendRunOptions {
  const { job, ctx, attempt, rec, routed, cwd, prompt, parentSessionId, origin, agentReadOnly,
    disallowedTools, systemPrompt, defaults, effort, resume, mcpServers, attach } = data;
  return {
    cwd,
    ...(job.cwdExplicit ? { cwdExplicit: true } : {}),
    prompt,
    ...(rec?.sessionId
      ? { sessionId: rec.sessionId, accountId: rec.accountId ?? attempt.accountId }
      : routed
        ? { routeAccountId: routed.accountId }
        : rec?.accountId ? { routeAccountId: rec.accountId } : {}),
    ...(ctx.account ? { account: ctx.account } : {}),
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(ctx.readOnly ? { readOnly: true } : {}),
    ...(agentReadOnly ? { agentReadOnly: true } : {}),
    ...(job.agent.tools !== undefined ? { tools: job.agent.tools } : {}),
    ...(disallowedTools.length ? { disallowedTools } : {}),
    systemPrompt,
    ...(defaults ? { defaults } : {}),
    ...(effort ? { effort } : {}),
    ...(resume ? { resume } : {}),
    ...(mcpServers.length ? { mcpServers } : {}),
    ...(origin ? { origin } : {}),
    // 跨机邮箱按会话串联多轮；本地进程与浏览器调用方按本次工作隔离。
    taskId: attempt.runner.id === 'remote' ? job.conversationId : job.taskId,
    ...(attach ? { attach: true } : {}),
    signal: attempt.ctl.signal,
  };
}
