import type { DelegateNotification } from '@cosyee/shared';
import type { DelegateJobs } from '../delegate/jobs.js';
import type { Assignment, AssignmentPort } from './assignments.js';
import type { HubTask } from './contract.js';

/** 管理器证明原父归属后返回已有实例。不得通过 peekJobs/jobsFor 加载或恢复。 */
export interface AssignmentParent {
  readonly instanceId?: string;
  readonly sessionId: string;
  readonly taskId: number;
  readonly jobs: DelegateJobs;
}

export interface AssignmentResult {
  readonly assignment: Assignment;
  readonly resultId: string;
  readonly status: DelegateNotification['status'];
}

export interface AssignmentHost {
  /** 异步受理不延长授权；签收前重读执行闸门。 */
  ack?(parent: AssignmentParent, result: AssignmentResult, notice: DelegateNotification): void;
  current(ownerId: string): AssignmentParent | undefined;
  permits(parent: AssignmentParent, task: HubTask, assignment: Assignment): boolean;
  /** 必须核对完整结果引用；absent 还要求独占投递、无在途且确定未受理。 */
  inspect(parent: AssignmentParent, result: AssignmentResult): 'accepted' | 'absent' | 'unknown';
  /** 只向仍登记的原父按 resultId 幂等提交引用；不启动会话、不签收委派。 */
  submit(parent: AssignmentParent, result: AssignmentResult): Promise<void>;
}

type View = NonNullable<ReturnType<AssignmentPort['lookup']>>;

// 原生签收还按 resultId 匹配；同号有歧义时不能消掉其他通知。
function uniqueNotice(jobs: DelegateJobs, resultId: string) {
  let found: DelegateNotification | undefined;
  for (const { n } of jobs.pendingNotifications()) {
    if (n.resultId !== resultId) continue;
    if (found) return;
    found = n;
  }
  return found;
}

/** HubAssignments 负责持久归属和最终签收；这里不持有执行器，也不轮询待投队列。 */
export function createAssignmentPort(host?: AssignmentHost): AssignmentPort {
  // HubAssignments 在异步受理后按 jobs 引用复核，不能每次查询都新建视图。
  const views = new WeakMap<DelegateJobs, { taskId: number; view: View }>();
  const sending = new WeakSet<DelegateNotification>();
  const accepted = new WeakMap<DelegateNotification, { jobs: DelegateJobs; result: AssignmentResult }>();

  function current(ownerId: string) {
    try {
      if (!ownerId?.trim()) return;
      const parent = host?.current(ownerId);
      if (!parent?.jobs || parent.sessionId !== ownerId || !Number.isSafeInteger(parent.taskId) || parent.taskId <= 0) return;
      const prior = views.get(parent.jobs);
      if (prior && (prior.taskId !== parent.taskId || prior.view.sessionId !== ownerId)) return;
      return parent;
    } catch { return undefined; }
  }

  function lookup(ownerId: string): View | undefined {
    const parent = current(ownerId);
    if (!parent) return;
    const { jobs, taskId } = parent;
    const prior = views.get(jobs);
    if (prior) return prior.view;
    const live = () => current(ownerId)?.jobs === jobs;
    const view: View = { sessionId: ownerId, jobs: {
      list() {
        if (!live()) return [];
        return jobs.list().map(({ conversationId, state }) => ({ conversationId, state }));
      },
      hasConversation: id => live() && jobs.hasConversation(id),
      hasPendingNotification: n => live() && jobs.hasPendingNotification(n),
      ackNotification(n) {
        const proof = accepted.get(n);
        if (!proof || proof.jobs !== jobs) return false;
        accepted.delete(n);
        // 受理后可能撤权或出现同号通知；冲突后须重新对账，不能复用本次凭据。
        if (!live() || current(ownerId)?.instanceId !== proof.result.assignment.instanceId || !jobs.hasPendingNotification(n) || n.resultId !== proof.result.resultId
          || n.conversationId !== proof.result.assignment.conversationId || n.status !== proof.result.status
          || uniqueNotice(jobs, n.resultId) !== n) return false;
        const currentParent = current(ownerId);
        if (proof.result.assignment.instanceId) {
          if (!currentParent || currentParent.jobs !== jobs || !host?.ack) return false;
          host.ack(currentParent, proof.result, n);
        } else jobs.ackNotification(n);
        return !jobs.hasPendingNotification(n);
      },
    } };
    views.set(jobs, { taskId, view });
    return view;
  }

  return {
    lookup,
    permits(task, assignment, expected) {
      const parent = current(assignment.ownerId);
      if (!parent || parent.instanceId !== assignment.instanceId || parent.taskId !== assignment.taskId || task.id !== assignment.taskId
        || task.owners.architect !== parent.sessionId || !expected || views.get(parent.jobs)?.view.jobs !== expected) return false;
      const { jobs } = parent;
      try { return host?.permits(parent, task, assignment) === true && current(assignment.ownerId)?.jobs === jobs
        && current(assignment.ownerId)?.instanceId === assignment.instanceId; }
      catch { return false; }
    },
    async notifyParent(assignment, resultId, status) {
      const parent = current(assignment.ownerId);
      if (!host || !parent || parent.instanceId !== assignment.instanceId || parent.taskId !== assignment.taskId || !resultId?.trim()
        || !['done', 'error', 'stopped'].includes(status)) return 'unknown';
      const { jobs } = parent;
      const result = Object.freeze({ assignment, resultId, status });
      try {
        const n = uniqueNotice(jobs, resultId);
        if (!n) return 'unknown';
        const pending = () => current(assignment.ownerId)?.jobs === jobs
          && current(assignment.ownerId)?.instanceId === assignment.instanceId && jobs.hasPendingNotification(n)
          && n.resultId === resultId && n.conversationId === assignment.conversationId && n.status === status;
        if (!pending() || sending.has(n)) return 'unknown';
        sending.add(n);
        try {
          let receipt = host.inspect(parent, result);
          if (receipt === 'absent' && pending()) {
            try { await host.submit(parent, result); } catch { /* 可能已经受理，仍须查原号。 */ }
            if (!pending()) return 'unknown';
            receipt = host.inspect(parent, result);
          }
          if (receipt !== 'accepted' || !pending() || uniqueNotice(jobs, resultId) !== n) return 'unknown';
          accepted.set(n, { jobs, result });
          return 'accepted';
        } finally { sending.delete(n); }
      } catch { return 'unknown'; }
    },
  };
}
