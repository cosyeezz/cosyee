import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { HubError, type Command, type HubTask, type JournalEntry, type MergeFact, type MergeOperation } from './contract.js';
import type { MergeLedger, MergeRecord, MergeRequest, MergeSnapshot } from './merge.js';
import { transition } from './rules.js';

function positive(n: number) { return Number.isSafeInteger(n) && n > 0; }

// HubStore.commit 接受宿主计算的 Change；不能只看最后一条快照的 phase 或 approved。
function approval(before: JournalEntry, accepted: JournalEntry, approved: JournalEntry): HubTask | undefined {
  const accept = accepted.event as Command;
  const merge = approved.event as Command;
  if (accept?.type !== 'accept' || accept.pass !== true || accepted.operation.actor.role !== 'analyst'
    || merge?.type !== 'deliver' || merge.op !== 'merge' || approved.operation.actor.role !== 'user') return;
  try {
    const delivery = transition(before.task, accepted.operation.actor, accept, accepted.operation.at).task;
    if (!isDeepStrictEqual(delivery, accepted.task)) return;
    const result = transition(delivery, approved.operation.actor, merge, approved.operation.at).task;
    if (result.phase === 'merging' && result.approved && result.approved.base !== result.approved.commit
      && !result.mergeCommit && isDeepStrictEqual(result, approved.task)) {
      return result;
    }
  } catch (error) {
    if (!(error instanceof HubError)) throw error;
  }
}

function requestFor(task: HubTask): MergeRequest {
  const { id: taskId, revision, workspaceId, reviewed } = task;
  const request: MergeRequest = { id: `hub:merge:${taskId}:${revision}`, taskId, revision, workspaceId, approved: task.approved! };
  if (reviewed) request.reviewed = reviewed;
  return request;
}

function validCommit(request: MergeRequest, commit: string) {
  return typeof commit === 'string' && !!commit.trim() && commit !== request.approved.base && commit !== request.approved.commit;
}

function allowed(previous: MergeRecord | undefined, next: MergeRecord): boolean {
  if (previous?.state === 'merged' || previous?.state === 'stale') return false;
  switch (next.state) {
    case 'unknown': return !previous;
    case 'accepted': return previous?.state === 'unknown';
    case 'stale': return true;
    case 'merged': return !!previous && validCommit(next.request, next.commit);
    default: return false;
  }
}

// 写入和重开核验共用同一推导；指纹只包含持久批准对应的请求和终证语义，不含时钟。
function terminalEntry(original: HubTask, record: MergeRecord, at: number): JournalEntry {
  const request = requestFor(original);
  const { taskId, revision: approvalRevision } = request;
  const revision = approvalRevision + 1;
  if (!positive(revision) || !Number.isSafeInteger(at)) throw new HubError(503, '合并终证版本或时间无效');
  const task = { ...original, revision, updatedAt: at };
  let event: MergeFact;
  if (record.state === 'merged' && validCommit(request, record.commit)) {
    task.phase = 'merged';
    task.mergeCommit = record.commit;
    event = { type: 'merged', approvalRevision, commit: record.commit };
  } else if (record.state === 'stale') {
    task.phase = 'build';
    delete task.approved;
    delete task.delivery;
    delete task.deliveryKey;
    delete task.mergeCommit;
    event = { type: 'mergeStale', approvalRevision };
  } else throw new HubError(503, '合并终证无效');
  const fingerprint = createHash('sha256').update(JSON.stringify([request, event])).digest('hex');
  const operation: MergeOperation = { id: request.id, actor: { role: 'mergeHost' }, at, fingerprint };
  return { taskId, revision, operation, event, task };
}

/** 独立连接；终态台账和宿主业务事实必须在本连接的同一事务内提交。 */
export class HubMergeLedger implements MergeLedger {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(databasePath: string, private readonly now: () => number = Date.now) {
    if (!existsSync(databasePath) || databasePath === ':memory:') throw new HubError(503, '任务库尚未初始化');
    const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    this.db = new sqlite.DatabaseSync(databasePath);
    try {
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=500;');
      this.db.prepare('SELECT task, revision, entry FROM hub_journal LIMIT 0').get();
      this.db.exec(`CREATE TABLE IF NOT EXISTS hub_merge_ledger (
        task INTEGER NOT NULL, revision INTEGER NOT NULL, operation TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL CHECK(state IN ('unknown','accepted','merged','stale')), merge_commit TEXT,
        PRIMARY KEY(task,revision), FOREIGN KEY(task,revision) REFERENCES hub_journal(task,revision),
        CHECK((state='merged') = (merge_commit IS NOT NULL))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS hub_merge_active ON hub_merge_ledger(task) WHERE state <> 'stale';`);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private transaction<T>(write: boolean, run: () => T): T {
    this.db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* 保留原错误 */ }
      throw error;
    }
  }

  private snapshot(taskId: number, revision: number): MergeSnapshot | undefined {
    const latest = this.db.prepare('SELECT revision,entry FROM hub_journal WHERE task=? ORDER BY revision DESC LIMIT 1').get(taskId);
    if (!latest) return;
    const task = (JSON.parse(String(latest.entry)) as JournalEntry).task;
    if (task.id !== taskId || task.revision !== latest.revision) throw new HubError(503, '任务版本不符');
    const result: MergeSnapshot = { task };
    const rows = this.db.prepare(`SELECT entry FROM hub_journal WHERE task=? AND revision BETWEEN ? AND ? ORDER BY revision`)
      .all(taskId, revision - 2, revision);
    const [before, accepted, approved] = rows.map(row => JSON.parse(String(row.entry)) as JournalEntry);
    if (before && accepted && approved && approved.taskId === taskId && approved.revision === revision) {
      const original = approval(before, accepted, approved);
      if (original && original.id === taskId && original.revision === revision) result.approval = original;
    }
    const row = this.db.prepare('SELECT operation,state,merge_commit FROM hub_merge_ledger WHERE task=? AND revision=?')
      .get(taskId, revision);
    if (row) {
      if (!result.approval) throw new HubError(503, '无法核实合并批准');
      const request = requestFor(result.approval);
      if (row.operation !== request.id) throw new HubError(503, '合并操作号不符');
      const state = row.state;
      if (state === 'merged') result.record = { request, state, commit: String(row.merge_commit) };
      else if (state === 'unknown' || state === 'accepted' || state === 'stale') result.record = { request, state };
      else throw new HubError(503, '无法核实合并回执');
      if (state === 'merged' || state === 'stale') {
        // stale 后任务可继续推进，终证必须按原批准的下一版查，不取最新一版代替。
        const proof = this.db.prepare('SELECT entry FROM hub_journal WHERE task=? AND revision=? AND operation=?')
          .get(taskId, revision + 1, request.id);
        if (!proof) throw new HubError(503, '缺少合并终证');
        const entry = JSON.parse(String(proof.entry)) as JournalEntry;
        if (!isDeepStrictEqual(entry, terminalEntry(result.approval, result.record, entry.operation.at))
          || (state === 'merged' && !isDeepStrictEqual(task, entry.task))) throw new HubError(503, '合并终证不符');
      }
    }
    return result;
  }

  async load(taskId: number, revision: number): Promise<MergeSnapshot | undefined> {
    if (!positive(taskId) || !positive(revision)) return;
    return this.transaction(false, () => this.snapshot(taskId, revision));
  }

  async cas(expected: MergeSnapshot, next: MergeRecord): Promise<boolean> {
    const { taskId, revision, id } = next.request;
    if (!positive(taskId) || !positive(revision)) return false;
    return this.transaction(true, () => {
      const current = this.snapshot(taskId, revision);
      if (!current?.approval || !isDeepStrictEqual(current, expected) || !isDeepStrictEqual(current.task, current.approval)
        || !isDeepStrictEqual(requestFor(current.approval), next.request) || !allowed(current.record, next)) return false;
      if (!current.record) {
        if (this.db.prepare('SELECT 1 FROM hub_journal WHERE operation=?').get(id)) return false;
        const front = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='hub_front'").get();
        if (front && this.db.prepare('SELECT 1 FROM hub_front WHERE operation=?').get(id)) return false;
        if (this.db.prepare(`INSERT INTO hub_merge_ledger(task,revision,operation,state) VALUES(?,?,?,?)
          ON CONFLICT DO NOTHING`).run(taskId, revision, id, next.state).changes !== 1) return false;
      } else if (this.db.prepare(`UPDATE hub_merge_ledger SET state=?,merge_commit=?
        WHERE task=? AND revision=? AND operation=? AND state=?`)
        .run(next.state, next.state === 'merged' ? next.commit : null, taskId, revision, id, current.record.state).changes !== 1) {
        return false;
      }
      if (next.state === 'merged' || next.state === 'stale') {
        const entry = terminalEntry(current.approval, next, this.now());
        const written = this.db.prepare('INSERT INTO hub_journal(operation,task,revision,entry) VALUES(?,?,?,?)')
          .run(id, taskId, entry.revision, JSON.stringify(entry));
        if (written.changes !== 1) throw new HubError(503, '合并终证未写入');
      }
      return true;
    });
  }

  close(): void {
    if (!this.closed) this.db.close();
    this.closed = true;
  }
}
