import type { ScheduleTaskPayload } from '@cosyee/shared';
import type { ExecutionResult } from '../../scheduler/judge.js';
import { EngineFault, fault, type EngineRegistry } from '../contract.js';
import { checkBinding, configure, openSession, restrictedResources, resumeSession } from './session.js';
import { runTurn, type TurnOptions } from './turn.js';

type Agent = Extract<ScheduleTaskPayload, { kind: 'agent' }>;
export type AutomationPayload = Omit<Agent, 'effort'> & { effort?: string; machine?: string };

export interface AutomationRun extends TurnOptions {
  id: string;
  taskName: string;
  number: number;
  backendAccount?: string;
  signal: AbortSignal;
  onSession(id: string, accountId?: string): void;
}

export async function executeAgent(
  payload: AutomationPayload, run: AutomationRun, deps: { registry: EngineRegistry; toolkitCommand: string },
): Promise<ExecutionResult> {
  const { id, signal } = run;
  const prompt = payload.prompt + '\n\n这是定时任务「' + run.taskName + '」第 ' + run.number +
    ' 次运行（runId=' + id + '）。完成后执行 ' + deps.toolkitCommand +
    ' schedule report --run ' + id + ' --status ok|fail|attention --summary "<一句话结果>" 汇报。';
  const reuse = payload.session === 'reuse' ? payload.sessionId : undefined;
  const target = { type: payload.backend, machine: payload.machine, accountId: payload.account };
  const resources = restrictedResources(undefined, payload.readOnly);
  const settings = { model: payload.model || undefined, effort: payload.effort, resources };
  let sessionId = reuse;
  let accountId: string | undefined;
  try {
    signal.throwIfAborted();
    const binding = reuse
      ? await resumeSession(deps.registry, reuse, target, 'automation')
      : await openSession(deps.registry, {
          ...target, ...settings, cwd: payload.cwd, title: run.taskName,
        }, 'automation');
    const { session, info } = binding;
    if (reuse) {
      checkBinding(info, { accountId: run.backendAccount });
      if (info.cwd !== payload.cwd) throw fault('CONFLICT', '复用会话与任务的工作目录不一致');
      const patch = {
        ...(settings.model && settings.model !== info.model ? { model: settings.model } : {}),
        ...(settings.effort && settings.effort !== info.effort ? { effort: settings.effort } : {}),
        ...(resources ? { resources } : {}),
      };
      if (Object.keys(patch).length) await configure(session, patch);
    }
    sessionId = session.sessionId;
    accountId = info.account.accountId;
    run.onSession(sessionId, accountId);
    const end = await runTurn(binding, {
      messageId: id, mode: 'queue', source: 'system', content: [{ type: 'text', text: prompt }],
      meta: { runId: id, taskName: run.taskName, number: run.number },
    }, run);
    const ok = end.outcome === 'ok';
    return {
      status: ok ? 'ok' : 'fail', sessionId, accountId, output: end.text,
      summary: (ok ? end.text : end.error?.message ?? end.text ?? '任务被中断')?.slice(0, 500),
    };
  } catch (error) {
    signal.throwIfAborted();
    return {
      status: 'fail', sessionId, accountId,
      summary: error instanceof EngineFault ? error.message.slice(0, 500) : '自动化执行失败',
    };
  }
}
