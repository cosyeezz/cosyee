import { isDeepStrictEqual } from 'node:util';
import type { Delivery, HubTask, Proposal } from './contract.js';

export interface MergeRequest {
  id: string;
  taskId: number;
  revision: number;
  workspaceId: string;
  approved: Delivery;
  reviewed?: Proposal;
}
export type MergeRecord = { request: MergeRequest } & (
  | { state: 'unknown' | 'accepted' | 'stale' }
  | { state: 'merged'; commit: string }
);
export interface MergeSnapshot {
  task: HubTask;
  /** 按批准版本取不可变日志，只认可 rules 的用户 deliver/merge 结果。 */
  approval?: HubTask;
  record?: MergeRecord;
}
export interface MergeLedger {
  load(taskId: number, revision: number): Promise<MergeSnapshot | undefined>;
  /** 同事务比较任务快照和旧记录、按任务与批准版本唯一落盘。占用期间冻结任务；
   * stale 撤销许可，merged 写入实际提交，两者都用宿主事实而非用户命令。 */
  cas(expected: MergeSnapshot, next: MergeRecord): Promise<boolean>;
}
export interface MergeGit {
  /** 从登记工作空间独立查验任务头、目标头、祖先关系、契约工件与证据内容。 */
  inspect(request: MergeRequest): Promise<{
    head: string; base: string; ancestor: boolean; evidence: Delivery['evidence']; reviewed?: Proposal;
  } | 'unknown'>;
  /** 按原号幂等受理，在引用 CAS 边界重验 inspect 全部条件；stale 必须证明未执行且无在途。 */
  apply(request: MergeRequest): Promise<'accepted' | 'unknown' | 'stale'>;
  /** merged 必须来自目标第一父链上的实际合并事实，不能仅凭受理回执或分支相等。 */
  reconcile(request: MergeRequest): Promise<'unknown' | 'accepted' | 'stale' | {
    id: string; commit: string; parents: string[];
  }>;
}
export type MergeResult = MergeRecord | { state: 'denied' | 'conflict' | 'unknown' };

function authorized(task: HubTask): task is HubTask & { approved: Delivery } {
  const d = task.approved;
  return task.phase === 'merging' && !!d && !task.mergeCommit && !!task.workspaceId.trim()
    && isDeepStrictEqual(d, task.delivery)
    && d.requirement === task.requirement && d.contract === task.contract && d.version === task.submission
    && !!d.base.trim() && !!d.commit.trim() && d.base !== d.commit
    && d.evidence.length > 0 && d.evidence.every(e => e.result === 'pass')
    && isDeepStrictEqual(task.proposal, task.reviewed)
    && (task.contract === 0 ? !task.reviewed : task.reviewed?.version === task.contract
      && task.reviewed.requirement === task.requirement);
}

/** 仅由明确的批准版本或其恢复请求调用。占号后即使在调用 apply 前崩溃，也只对账。 */
export async function executeMerge(taskId: number, revision: number, ledger: MergeLedger, git: MergeGit,
  workspaceGrant: (id: string) => symbol | false): Promise<MergeResult> {
  if (![taskId, revision].every(n => Number.isSafeInteger(n) && n > 0)) return { state: 'denied' };
  const id = `hub:merge:${taskId}:${revision}`;
  try {
    let snapshot = await ledger.load(taskId, revision);
    if (!snapshot || snapshot.task.id !== taskId) return { state: 'denied' };
    const { task, record } = snapshot;
    if (record && (record.request.id !== id || record.request.taskId !== taskId || record.request.revision !== revision)) {
      return { state: 'conflict' };
    }
    if (record?.state === 'merged' || record?.state === 'stale') return record;
    const original = snapshot.approval;
    if (!original || original.id !== taskId || original.revision !== revision || !authorized(original)) return { state: 'denied' };
    const request: MergeRequest = { id, taskId, revision, workspaceId: original.workspaceId, approved: original.approved };
    if (original.reviewed) request.reviewed = original.reviewed;
    if (record && !isDeepStrictEqual(record.request, request)) return { state: 'conflict' };
    const grant = workspaceGrant(request.workspaceId);
    const current = () => workspaceGrant(request.workspaceId) === grant;
    const paused = { state: 'unknown' } as const;
    if (typeof grant !== 'symbol') return paused;
    if (!record) {
      if (task.revision !== revision || task.phase !== 'merging') return { state: 'denied' };
      if (!current()) return paused;
      if (!isDeepStrictEqual(task, original)) {
        const stale: MergeRecord = { request, state: 'stale' };
        return await ledger.cas(snapshot, stale) ? stale : { state: 'conflict' };
      }
      // 现场漂移一经观察，即使终证落库前断电，也不能在旧头恢复后再次执行。
      const claim: MergeRecord = { request, state: 'unknown' };
      if (!await ledger.cas(snapshot, claim)) return { state: 'conflict' };
      snapshot = { ...snapshot, record: claim };
      if (!current()) return claim;
      const live = await git.inspect(structuredClone(request));
      if (!current() || live === 'unknown') return claim;
      const valid = live.head === request.approved.commit && live.base === request.approved.base && live.ancestor === true
        && isDeepStrictEqual(live.evidence, request.approved.evidence) && isDeepStrictEqual(live.reviewed, request.reviewed);
      if (!valid) {
        if (!current()) return claim;
        const stale: MergeRecord = { request, state: 'stale' };
        return await ledger.cas(snapshot, stale) ? stale : { state: 'conflict' };
      }
      // 检查期间可能已有并发对账结算；只有完整占号快照仍一致才可进入写端口。
      if (!isDeepStrictEqual(await ledger.load(taskId, revision), snapshot)) return { state: 'conflict' };
      if (!current()) return claim;
      const result = await git.apply(request);
      if (!current() || result === 'unknown') return claim;
      const receipt: MergeRecord = { request, state: result };
      if (!await ledger.cas(snapshot, receipt)) return { state: 'conflict' };
      if (result === 'stale') return receipt;
      snapshot = { ...snapshot, record: receipt };
    }
    // 已执行时目标头通常已移动，恢复不能先拿新头和旧基线比较。
    if (!current()) return paused;
    const fact = await git.reconcile(request);
    let next: MergeRecord;
    if (typeof fact === 'string') {
      if (fact === 'unknown' || fact === snapshot.record!.state) return snapshot.record!;
      next = { request, state: fact };
    } else {
      if (fact.id !== id || !fact.commit.trim() || fact.parents.includes(fact.commit)
        || !isDeepStrictEqual(fact.parents, [request.approved.base, request.approved.commit])) return { state: 'unknown' };
      next = { request, state: 'merged', commit: fact.commit };
    }
    if (!current()) return paused;
    return await ledger.cas(snapshot, next) ? next : { state: 'conflict' };
  } catch {
    // 写入或受理可能已完成。调用方只能用同一任务、同一批准版本恢复。
    return { state: 'unknown' };
  }
}
