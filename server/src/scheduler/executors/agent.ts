import { randomUUID } from 'node:crypto';
import { delegatePolicy, scheduledViaSession, isDelegateBackendId, isDelegateEffort, type DelegateBackendId, type ScheduleTaskPayload } from '@cosyee/shared';
import type { Manager } from '../../claude/manager.js';
import type { DelegateBackend } from '../../delegate/backend.js';
import { BackendError } from '../../delegate/backend.js';
import type { ExecutionResult } from '../judge.js';

type Agent = Extract<ScheduleTaskPayload, { kind: 'agent' }>;
export type AgentManager = Pick<Manager, 'deliverSessionMessage' | 'onTurnEnd' | 'cancelScheduledMessage' | 'defaultConfigForAccount'>
  & Partial<Pick<Manager, 'acquireAgentAccount'>>;

const unavailable = (): ExecutionResult => ({ status: 'fail', summary: '会话账号不可用或与任务指定账号冲突，请显式切换账号' });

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
  if (scheduledViaSession(payload.backend)) {
    const toId = sessionId ?? randomUUID();
    const { manager } = deps;
    const use = manager.acquireAgentAccount?.('claude', payload.account, toId);
    if (use === null) return unavailable();
    let unsubscribe = () => {};
    const cancel = () => { void manager.cancelScheduledMessage(toId, id).catch(() => {}); };
    let rejectAbort: (reason: unknown) => void = () => {};
    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
    const onAbort = () => { cancel(); rejectAbort(signal.reason); };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const account = use?.accountId || payload.account || deps.defaultClaudeAccount();
      const model = payload.model || manager.defaultConfigForAccount(toId, account).model;
      if (!use) onSession(toId);
      const completed = new Promise<ExecutionResult>((resolve) => {
        unsubscribe = manager.onTurnEnd(toId, ({ ok, error, lastText, msgId }) => {
          if (msgId !== id) return;
          resolve({ status: ok ? 'ok' : 'fail', summary: ok ? lastText?.slice(0, 500) : error,
            output: lastText, sessionId: toId });
        });
      });
      const delivery = manager.deliverSessionMessage({
        toId, text: prompt, msgId: id, mode: 'later', source: 'system', createCwd: payload.cwd,
        ...(use && { strictAccount: { accountId: account, bound: use.bound, generation: use.generation } }),
        handoff: { account, model, effort: payload.effort ?? 'low' }, permissionMode: 'auto', signal,
      }).then((result): ExecutionResult | Promise<ExecutionResult> => {
        if (result !== 'ok') return {
          status: 'fail', summary: result === 'bad_cwd' ? '会话工作目录不可用' : '目标会话不存在',
          ...(!use && { sessionId: toId }),
        };
        if (use && !signal.aborted) onSession(toId);
        return completed;
      });
      return await Promise.race([delivery, aborted]);
    } catch (error) {
      signal.throwIfAborted();
      if (use && error instanceof Error && 'status' in error && error.status === 409) return unavailable();
      throw error;
    } finally {
      use?.release();
      unsubscribe();
      signal.removeEventListener('abort', onAbort);
    }
  }

  if (!isDelegateBackendId(payload.backend)) return { status: 'fail', summary: '未知委派后端' };
  const accountId = sessionId ? (run.backendAccount || payload.account) : payload.account;
  const use = accountId ? deps.manager.acquireAgentAccount?.(payload.backend, accountId) : undefined;
  if (use === null) return unavailable();
  const mode = delegatePolicy(payload.backend).effort;
  const effort = mode === 'absent' ? null : isDelegateEffort(payload.effort) ? payload.effort : mode === 'extended' ? null : 'none';
  const defaults = { model: payload.model || null, effort } as const;
  try {
    const backend = deps.backendFor(payload.backend);
    const result = await backend.run({
      cwd: payload.cwd, cwdExplicit: true, prompt, signal, readOnly: payload.readOnly,
      sessionId, accountId: sessionId ? accountId : undefined,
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
  } finally {
    use?.release();
  }
}
