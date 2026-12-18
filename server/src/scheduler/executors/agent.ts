import { randomUUID } from 'node:crypto';
import { isDelegateBackendId, isDelegateEffort, type DelegateBackendId, type ScheduleTaskPayload } from '@cosyee/shared';
import type { Manager } from '../../claude/manager.js';
import type { DelegateBackend } from '../../delegate/backend.js';
import { BackendError } from '../../delegate/backend.js';
import type { ExecutionResult } from '../judge.js';

type Agent = Extract<ScheduleTaskPayload, { kind: 'agent' }>;
export type AgentManager = Pick<Manager, 'deliverSessionMessage' | 'onTurnEnd' | 'cancelScheduledMessage' | 'defaultConfigForAccount'>;

export interface AgentDeps {
  manager: AgentManager;
  backendFor: (id: DelegateBackendId) => DelegateBackend;
  defaultClaudeAccount: () => string;
  toolkitCommand: string;
}

export interface AgentRun {
  id: string;
  taskName: string;
  number: number;
  backendAccount?: string;
  signal: AbortSignal;
  onSession: (id: string, accountId?: string) => void;
}

export async function executeAgent(payload: Agent, run: AgentRun, deps: AgentDeps): Promise<ExecutionResult> {
  const { id, signal, onSession } = run;
  signal.throwIfAborted();
  const prompt = payload.prompt + '\n\n这是定时任务「' + run.taskName + '」第 ' + run.number +
    ' 次运行（runId=' + id + '）。完成后执行 ' + deps.toolkitCommand +
    ' schedule report --run ' + id + ' --status ok|fail|attention --summary "<一句话结果>" 汇报。';
  const sessionId = payload.session === 'reuse' ? payload.sessionId : undefined;
  if (payload.backend === 'claude') {
    const toId = sessionId ?? randomUUID();
    const { manager } = deps;
    const account = payload.account || deps.defaultClaudeAccount();
    const model = payload.model || manager.defaultConfigForAccount(toId, account).model;
    onSession(toId);
    let unsubscribe = () => {};
    const completed = new Promise<ExecutionResult>((resolve) => {
      unsubscribe = manager.onTurnEnd(toId, ({ ok, error, lastText, msgId }) => {
        if (msgId !== id) return;
        resolve({ status: ok ? 'ok' : 'fail', summary: ok ? lastText?.slice(0, 500) : error,
          output: lastText, sessionId: toId });
      });
    });
    const cancel = () => { void manager.cancelScheduledMessage(toId, id).catch(() => {}); };
    let rejectAbort: (reason: unknown) => void = () => {};
    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
    const onAbort = () => { cancel(); rejectAbort(signal.reason); };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const delivery = manager.deliverSessionMessage({
        toId, text: prompt, msgId: id, mode: 'later', source: 'system', createCwd: payload.cwd,
        handoff: { account, model, effort: payload.effort ?? 'low' }, permissionMode: 'auto', signal,
      }).then((result): ExecutionResult | Promise<ExecutionResult> => result === 'ok' ? completed : ({
        status: 'fail', summary: result === 'bad_cwd' ? '会话工作目录不可用' : '目标会话不存在', sessionId: toId,
      }));
      return await Promise.race([delivery, aborted]);
    } finally {
      unsubscribe();
      signal.removeEventListener('abort', onAbort);
    }
  }

  if (!isDelegateBackendId(payload.backend)) return { status: 'fail', summary: '未知委派后端' };
  const backend = deps.backendFor(payload.backend);
  const fallbackEffort = payload.backend === 'codex' ? null : 'none';
  const defaults = { model: payload.model || null, effort: isDelegateEffort(payload.effort) ? payload.effort : fallbackEffort } as const;
  try {
    const result = await backend.run({
      cwd: payload.cwd, cwdExplicit: true, prompt, signal, readOnly: payload.readOnly,
      sessionId, accountId: sessionId ? (run.backendAccount || payload.account) : undefined,
      routeAccountId: payload.account || undefined,
      defaults, resume: sessionId ? defaults : undefined,
      taskId: id, onSession,
    });
    return {
      status: result.stopReason === 'end_turn' || result.stopReason === 'max_tokens' || result.stopReason === 'max_turn_requests'
        ? 'ok' : 'fail',
      summary: result.response.slice(0, 500) || '回合结束：' + result.stopReason,
      output: result.response, sessionId: result.sessionId, accountId: result.accountId,
    };
  } catch (error) {
    signal.throwIfAborted();
    return { status: 'fail', summary: error instanceof Error ? error.message.slice(0, 500) : '委派后端执行失败',
      sessionId: error instanceof BackendError ? error.sessionId : undefined,
      accountId: error instanceof BackendError ? error.accountId : undefined };
  }
}
