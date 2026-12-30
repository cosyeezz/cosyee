import type { ScheduleTaskPayload } from '@cosyee/shared';
import type { EngineRegistry } from '../contract.js';
import type { TurnOptions } from './turn.js';
import type { ExecutionResult } from '../../scheduler/judge.js';
import { scheduledPrompt, type AgentRun } from '../../scheduler/executors/scheduledPrompt.js';
import { hostSessions } from '../../session/coordinator/hostRun.js';

export type AutomationPayload = Omit<Extract<ScheduleTaskPayload, { kind: 'agent' }>, 'effort'> & { effort?: string; machine?: string };
export type AutomationRun = AgentRun & TurnOptions;

export async function executeAgent(
  payload: AutomationPayload, run: AutomationRun, deps: { registry: EngineRegistry; toolkitCommand: string },
): Promise<ExecutionResult> {
  const { signal, id } = run;
  signal.throwIfAborted();
  let accountId: string | undefined;
  const { sessionId, result } = await hostSessions(deps.registry, run).run({
    kind: 'automation', title: run.taskName, number: run.number, cwd: payload.cwd,
    sessionId: payload.session === 'reuse' ? payload.sessionId : undefined,
    account: { type: payload.backend, machine: payload.machine, accountId: payload.account },
    boundAccount: run.backendAccount, policy: { readOnly: payload.readOnly }, model: payload.model, effort: payload.effort,
  }, scheduledPrompt(payload.prompt, run, deps.toolkitCommand), {
    messageId: id, signal, trigger: { by: 'schedule', jobId: id, machine: run.machine },
    onSession: (sid, actual) => { accountId = actual; return run.onSession(sid, actual); },
  });
  signal.throwIfAborted();
  const summary = result.status === 'success' ? result.lastText : result.status === 'cancelled' ? '任务被中断' : result.error;
  return {
    status: result.status === 'success' ? 'ok' : result.status === 'unknown' ? 'attention' : 'fail',
    sessionId, accountId, output: result.lastText, summary: summary?.slice(0, 500),
  };
}
