import type { AssignmentInput } from '../engine/host/appTools.js';
import type { DelegateNotification } from '@cosyee/shared';
import { managedAgentFields } from '../delegate/agentSchemas.js';
import type { DelegateJobs } from '../delegate/jobs.js';
import type { DelegateCtx } from '../delegate/jobTypes.js';
import type { CosyeeToolCall, CosyeeToolResult } from '../engine/contract.js';
import { createAssignmentPort, type AssignmentHost, type AssignmentParent } from './assignmentPort.js';
import { HubAssignments, type Assignment } from './assignments.js';
import { HubError, type TaskStore } from './contract.js';
import { HubExecutionGate, type ExecutionHost } from './executionGate.js';
import type { HubResource } from './policy.js';
import { canImplement } from './rules.js';
import type { HubWorkspaces } from './workspace.js';

export function assignmentTool(name: string) {
  return name === 'AgentList' || name === 'AgentStart' || name === 'AgentAppend' || name === 'AgentCancel' || name === 'AgentResult';
}

export interface AssignmentRun {
  instanceId: string;
  live(): boolean;
  onCommit?(resume: () => void): void;
}

type Step = 'bind' | 'resume' | 'append' | 'result' | 'stop' | 'dispatch' | 'restore' | 'notify' | 'compact' | 'launch';
export interface AssignmentAttempt {
  step: Step;
  conversationId: string;
  cwd: string;
  session?: string;
  backend?: string;
  accountId?: string;
  agent?: string;
  readOnly?: boolean;
}
export interface AssignmentAuthority extends Pick<AssignmentHost, 'inspect' | 'submit' | 'permits'> {
  execution: ExecutionHost;
  /** 只取在册的原表；不得创建、恢复或重绑。 */
  current(ownerId: string): DelegateJobs | undefined;
  /** 宿主按真实执行器、路由和隔离边界登记。资源编号永不改绑，不能按模型参数签发。 */
  invocation(parent: AssignmentParent, attempt: Readonly<AssignmentAttempt>, readOnly: boolean): {
    enforced: true; key: symbol; resources: ReadonlyMap<string, HubResource>;
  } | undefined;
}

export interface JobAuthority {
  readonly instanceId: string;
  check(attempt: AssignmentAttempt, requestId?: string): boolean;
  restore(id: string, ctx: DelegateCtx, cwd: string, backend: string, accountId: string | undefined, agent: string, session: string): DelegateCtx | undefined;
  started(id: string, session: string): void;
  result(id: string, result: string): void;
  notify(n: DelegateNotification): Promise<boolean>;
}

function denied(): never { throw new HubError(403, '委派未获授权'); }

export function createAssignmentRuntime(path: string, store: Pick<TaskStore, 'get'>,
  workspaces: Pick<HubWorkspaces, 'registeredTree'>, host: AssignmentAuthority,
  recover?: (task: import('./contract.js').HubTask, tree: { identity: symbol; path: string }) => boolean) {
  const parents = new WeakMap<DelegateJobs, AssignmentParent & AssignmentRun>();
  const receipts = new WeakMap<AssignmentParent, ReturnType<DelegateJobs['bindAssignment']>>();
  let closed = false;
  const gate = new HubExecutionGate(store, workspaces, host.execution);
  function current(id: string) {
    const jobs = !closed && host.current(id);
    const p = jobs && parents.get(jobs);
    return p && p.sessionId === id && p.live() && host.current(id) === p.jobs && parents.get(p.jobs) === p ? p : undefined;
  }
  function canAck(parent: AssignmentParent, result: import('./assignmentPort.js').AssignmentResult) {
    const a = result.assignment;
    const p = current(parent.sessionId);
    const task = store.get(a.taskId);
    const cwd = task && workspaces.registeredTree(task)?.path;
    return !!cwd && p === parent && a.instanceId === p.instanceId && !!p.jobs.assignment?.check({
      step: 'notify', conversationId: a.conversationId, cwd,
    }) && current(parent.sessionId) === p;
  }
  const ledger = new HubAssignments(path, store, createAssignmentPort({ current,
    permits: (...args) => host.permits(...args), inspect: (...args) => host.inspect(...args),
    ack(parent, result, notice) {
      if (canAck(parent, result)) receipts.get(parent)?.(notice);
    },
    submit(parent, result) {
      if (!canAck(parent, result)) denied();
      return host.submit(parent, result);
    },
  }));
  function attach(ownerId: string, taskId: number, revision: number, run: AssignmentRun) {
    const jobs = host.current(ownerId);
    if (!jobs || !run.live() || !run.instanceId) return;
    const p = Object.freeze({ ...run, sessionId: ownerId, taskId, jobs });
    parents.set(jobs, p);
    const live = () => current(ownerId) === p;
    function existing(id: string) {
      const a = ledger.recorded(id);
      if (!a || !a.instanceId || a.ownerId !== ownerId || a.taskId !== taskId
        || a.revision !== revision || typeof a.readOnly !== 'boolean' || !a.requestId) denied();
      return a;
    }
    const authority: JobAuthority = {
      instanceId: run.instanceId,
      check(input, requestId) {
        try {
          if (!live() || input.backend === 'remote' || !input.cwd) return false;
          const { step, conversationId, cwd } = input;
          const task = store.get(taskId);
          if (!task || task.revision !== revision || task.owners.architect !== ownerId) return false;
          const old = step === 'bind' ? undefined : existing(conversationId);
          const readOnly = old?.readOnly ?? input.readOnly;
          if (typeof readOnly !== 'boolean' || (old && input.readOnly !== undefined && old.readOnly !== input.readOnly)) return false;
          const proof = host.invocation(p, Object.freeze({ ...input, readOnly }), readOnly);
          if (!proof?.enforced || proof.resources.size === 0) return false;
          const resources = new Set(proof.resources.values());
          if (resources.size !== proof.resources.size) return false;
          const a: Assignment = { taskId, revision, ownerId, conversationId, readOnly, instanceId: p.instanceId,
            requestId: old?.requestId ?? requestId, requirement: task.requirement, contract: task.contract,
            scope: [...proof.resources.keys()] };
          gate.assignment(proof.key, { ...a, readOnly, cwd, resources, kind: old ? 'resume' : 'delegate' });
          if (!live()) return false;
          if (!old) return !!requestId && ledger.bind(a) === 'created';
          if (step === 'resume' || step === 'restore' || step === 'dispatch' || step === 'launch') {
            if ((!input.session && (step === 'resume' || step === 'restore'))
              || (input.session || undefined) !== ledger.started(conversationId)) return false;
          }
          if (old.instanceId !== p.instanceId) {
            const tree = workspaces.registeredTree(task);
            if (!tree || cwd !== tree.path || !recover) return false;
            ledger.checkResume(a, () => recover(task, tree) && live());
          } else ledger.checkResume(a);
          return live() && (step !== 'launch' || !!input.session || ledger.claimLaunch(conversationId));
        } catch { return false; }
      },
      restore(id, ctx, cwd, backend, accountId, agent, session) {
        if (!authority.check({ step: 'restore', session, conversationId: id, cwd, backend, accountId, agent })) return;
        const a = existing(id);
        if (ctx.readOnly && !a.readOnly) return;
        return { ...ctx, readOnly: a.readOnly, assignment: { authority, requestId: a.requestId!, valid: live } };
      },
      started(id, session) {
        if (live() && ledger.recorded(id)?.instanceId === run.instanceId) ledger.recordStart(id, session);
      },
      result(id, result) {
        if (live() && ledger.recorded(id)?.instanceId === run.instanceId) ledger.recordResult(id, result);
      },
      async notify(n) {
        try {
          if (!live() || !n.resultId || ledger.conversationFor(n.resultId) !== n.conversationId) return false;
          const task = store.get(taskId);
          const cwd = task && workspaces.registeredTree(task)?.path;
          if (!cwd || !authority.check({ step: 'notify', conversationId: n.conversationId, cwd })) return false;
          return await ledger.notify(ownerId, n);
        } catch { return false; }
      },
    };
    receipts.set(p, jobs.bindAssignment(authority));
    run.onCommit?.(() => { if (live()) jobs.resumeAssignments(authority); });
    return async (requestId: string, name: string, input: AssignmentInput, args: CosyeeToolCall['args'],
      toolUseId: string, signal: AbortSignal, valid: () => boolean): Promise<CosyeeToolResult> => {
      const allowed = managedAgentFields.get(name);
      if (!assignmentTool(name) || !live() || jobs !== input.jobs || !valid() || signal.aborted
        || !allowed || Object.keys(args).some(k => !allowed.includes(k))
        || args.cwd !== undefined || args.account_id !== undefined) denied();
      const ctx = { ...input.ctx };
      const check = () => !signal.aborted && live() && valid();
      let recheck = check;
      if (name === 'AgentList' || name === 'AgentStart') {
        if (name === 'AgentList' && Object.keys(args).length) denied();
        if ((args.mode !== undefined && args.mode !== 'delegate') || args.session_id !== undefined || args.task_id !== undefined) denied();
        recheck = () => {
          const task = store.get(taskId);
          return !!task && task.revision === revision && canImplement(task, { role: 'architect', sessionId: ownerId }) && check();
        };
        if (!recheck()) denied();
      } else {
        // session_id 只用于查本任务登记；子任务编号交原实例按当前工作核验。
        let id = args.session_id;
        if (name === 'AgentResult') {
          if (typeof args.result_id !== 'string' || id !== undefined) denied();
          id = ledger.conversationFor(args.result_id);
        } else {
          if (name === 'AgentAppend' && args.mode !== undefined && args.mode !== 'steer' && args.mode !== 'queue') denied();
          if ((name === 'AgentCancel' || args.task_id !== undefined) && (typeof args.task_id !== 'string' || !args.task_id.trim())) denied();
        }
        if (typeof id !== 'string') denied();
        const a = existing(id);
        if (ctx.readOnly && !a.readOnly) denied();
        ctx.readOnly = a.readOnly;
        const step = name === 'AgentResult' ? 'result' : name === 'AgentCancel' ? 'stop' : 'append';
        const permitted = () => authority.check({ step, conversationId: id, cwd: ctx.cwd }) && check();
        if (!permitted()) denied();
        if (step === 'result') recheck = permitted;
      }
      ctx.assignment = { authority, requestId, valid: recheck };
      try {
        const result = await jobs.callTool(name, args, ctx, toolUseId, signal);
        if (!ctx.assignment.valid()) denied();
        return result as CosyeeToolResult;
      } finally {
        // 后台任务可保留实例授权，但不能保留原主回合、参数和取消信号。
        ctx.assignment.valid = live;
      }
    };
  }
  return { attach, reconcile: ledger.reconcile.bind(ledger), close() { closed = true; ledger.close(); } };
}
export type AssignmentDispatch = NonNullable<ReturnType<ReturnType<typeof createAssignmentRuntime>['attach']>>;
