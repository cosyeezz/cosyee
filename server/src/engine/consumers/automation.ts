import { raceAbort, trackCleanup } from '../runtime/cancellation.js';
import { withOpenSignal } from '../runtime/openSignal.js';
import type { ScheduleTaskPayload } from '@cosyee/shared';
import type { ExecutionResult } from '../../scheduler/judge.js';
import { EngineFault, fault, type EngineRegistry, type EngineSession } from '../contract.js';
import {
  appendReadOnlyNote, checkBinding, configure, openSession, READ_ONLY_PROMPT, restoreReadOnlyOnFailure,
  restrictedResources, resumeSession, WRITABLE_RELEASE_PROMPT, type ReadOnlySendState,
} from './session.js';
import { runTurn, type StopEvidence, type TurnOptions } from './turn.js';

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
  const basePrompt = payload.prompt + '\n\n这是定时任务「' + run.taskName + '」第 ' + run.number +
    ' 次运行（runId=' + id + '）。完成后执行 ' + deps.toolkitCommand +
    ' schedule report --run ' + id + ' --status ok|fail|attention --summary "<一句话结果>" 汇报。';
  const reuse = payload.session === 'reuse' ? payload.sessionId : undefined;
  const target = { type: payload.backend, machine: payload.machine, accountId: payload.account };
  const nextReadOnly = !!payload.readOnly;
  const resources = restrictedResources(undefined, nextReadOnly, undefined, undefined, !!reuse);
  const settings = { model: payload.model || undefined, effort: payload.effort, resources };
  let sessionId = reuse;
  let accountId: string | undefined;
  let session: EngineSession | undefined;
  let prevReadOnly: boolean | undefined;
  let readOnlyChanged = false;
  let turnStarted = false;
  let sendState: ReadOnlySendState = 'not-sent';
  let stopEvidence: StopEvidence | undefined;
  try {
    signal.throwIfAborted();
    const opening = withOpenSignal(signal, () => reuse
      ? resumeSession(deps.registry, reuse, target, 'automation')
      : openSession(deps.registry, {
          ...target, ...settings, cwd: payload.cwd, title: run.taskName,
        }, 'automation'));
    const cleanup = (bound: EngineSession) => reuse ? bound.close() : removeCancelledSession(bound);
    const binding = await raceAbort(opening, signal, () => signal.reason, () => {
      trackCleanup(deps.registry, opening.then(({ session }) => cleanup(session)));
    });
    session = binding.session;
    const { info } = binding;
    if (signal.aborted) {
      // 调度器取消后会忽略 onSession，只删除本次新建且尚未投递的空会话。
      trackCleanup(deps.registry, cleanup(session));
      signal.throwIfAborted();
    }
    const wasReadOnly = reuse ? info.resources?.readOnly === true : false;
    prevReadOnly = reuse ? info.resources?.readOnly : undefined;
    if (reuse) {
      checkBinding(info, { accountId: run.backendAccount });
      if (info.cwd !== payload.cwd) throw fault('CONFLICT', '复用会话与任务的工作目录不一致');
      const patch = {
        ...(settings.model && settings.model !== info.model ? { model: settings.model } : {}),
        ...(settings.effort && settings.effort !== info.effort ? { effort: settings.effort } : {}),
        ...(resources ? { resources } : {}),
      };
      // 标记写入后仍可能因取消或其他字段报错而退出，先记下再配置，失败时才能还原。
      readOnlyChanged = (prevReadOnly === true) !== nextReadOnly;
      if (Object.keys(patch).length) {
        await configure(session, patch);
        signal.throwIfAborted();
        binding.info = await session.info();
      }
    } else {
      readOnlyChanged = nextReadOnly;
    }
    sessionId = session.sessionId;
    accountId = info.account.accountId;
    run.onSession(sessionId, accountId);
    const prompt = nextReadOnly
      ? appendReadOnlyNote(basePrompt, READ_ONLY_PROMPT)
      : wasReadOnly
        ? appendReadOnlyNote(basePrompt, WRITABLE_RELEASE_PROMPT)
        : basePrompt;
    const end = await runTurn(binding, {
      messageId: id, mode: 'queue', source: 'system', content: [{ type: 'text', text: prompt }],
      meta: { runId: id, taskName: run.taskName, number: run.number },
    }, {
      ...run,
      onSendState: (state) => { sendState = state; },
      onStopEvidence: (evidence) => {
        stopEvidence = evidence;
        run.onStopEvidence?.(evidence);
      },
      onEvent: (event) => {
        if (event.kind === 'turn.start') turnStarted = true;
        run.onEvent?.(event);
      },
    });
    const ok = end.outcome === 'ok';
    return {
      status: ok ? 'ok' : 'fail', sessionId, accountId, output: end.text,
      summary: (ok ? end.text : end.error?.message ?? end.text ?? '任务被中断')?.slice(0, 500),
    };
  } catch (error) {
    await restoreReadOnlyOnFailure({
      session, prevReadOnly, nextReadOnly, readOnlyChanged, turnStarted,
      messageId: id, sendState, stopEvidence, aborted: signal.aborted, error,
    });
    signal.throwIfAborted();
    return {
      status: 'fail', sessionId, accountId,
      summary: error instanceof EngineFault ? error.message.slice(0, 500) : '自动化执行失败',
    };
  }
}

async function removeCancelledSession(session: EngineSession) {
  function warn(action: string, error: unknown) {
    try {
      console.warn(`[automation] 取消后${action}新会话失败 (${session.sessionId.slice(0, 8)})`,
        error instanceof Error ? error.message : error);
    } catch { /* 告警失败不能阻止兜底关闭或掩盖取消原因 */ }
  }
  try {
    await session.remove();
    return;
  } catch (error) {
    warn('删除', error);
  }
  try {
    await session.close();
  } catch (error) {
    warn('关闭', error);
  }
}
