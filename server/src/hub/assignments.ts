import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { DelegateJobInfo, DelegateJobState, DelegateNotification } from '@cosyee/shared';
import type { DelegateJobs } from '../delegate/jobs.js';
import { HubError, type HubTask, type TaskStore } from './contract.js';
import { canImplement } from './rules.js';

/** 兼容尚未写 controlled_owners 的旧委派。只在正式任务库装配前使用，不创建或迁移库。 */
export function earlyOwnerIndex(path: string) {
  let db: DatabaseSync | undefined;
  let lookup: ReturnType<DatabaseSync['prepare']> | undefined;
  return {
    has(session: string) {
      if (!lookup) {
        if (!statSync(path, { throwIfNoEntry: false })) return false;
        const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
        db ??= new sqlite.DatabaseSync(path, { readOnly: true });
        lookup = db.prepare('SELECT 1 FROM hub_owners WHERE session=?');
      }
      return !!lookup.get(session);
    },
    close() { lookup = undefined; db?.close(); db = undefined; },
  };
}

/** 由宿主登记的精确资源编号，不是路径、角色提示或模型提交的 scope。 */
export interface Assignment {
  /** 旧记录缺少三项时仅供对账，不能交给运行适配器。 */
  readonly instanceId?: string;
  readonly requestId?: string;
  readonly readOnly?: boolean;
  readonly taskId: number;
  readonly ownerId: string;
  readonly conversationId: string;
  readonly revision: number;
  readonly requirement: number;
  readonly contract: number;
  readonly scope: readonly string[];
}

type OriginalJobs = Pick<DelegateJobs, 'hasPendingNotification'> & {
  /** 由适配器核实原件已从原实例移除，不能用视图失效推断已签收。 */
  ackNotification(notice: DelegateNotification): boolean;
  hasConversation?(id: string): boolean;
  list(): Pick<DelegateJobInfo, 'conversationId' | 'state'>[];
};

export interface AssignmentPort {
  /** 只取已登记的原实例，不创建、恢复或切换会话。 */
  lookup(ownerId: string): { sessionId: string; jobs: OriginalJobs } | undefined;
  /** 在执行点核验实际调用者、原工作树及全部资源的当前父子许可。 */
  permits(task: HubTask, assignment: Assignment, expected: OriginalJobs): boolean;
  /** 按原 resultId 幂等受理结果引用，未知不能签收。 */
  notifyParent(assignment: Assignment, resultId: string, status: DelegateNotification['status']): Promise<'accepted' | 'unknown'>;
}

function id(value: string) { return typeof value === 'string' && value.trim() !== '' && !value.includes('\0'); }
function normalized(a: Assignment): Assignment {
  if (!Number.isSafeInteger(a.taskId) || a.taskId < 1 || !id(a.ownerId) || !id(a.conversationId)
    || !Number.isSafeInteger(a.revision) || a.revision < 1 || !Number.isSafeInteger(a.requirement) || a.requirement < 1
    || !Number.isSafeInteger(a.contract) || a.contract < 0 || !Array.isArray(a.scope) || !a.scope.length
    || ![...a.scope].every(id) || new Set(a.scope).size !== a.scope.length) throw new HubError(400, '委派登记不完整');
  const tracked = a.instanceId !== undefined || a.requestId !== undefined || a.readOnly !== undefined;
  if (tracked && (!id(a.instanceId!) || !id(a.requestId!) || typeof a.readOnly !== 'boolean')) {
    throw new HubError(400, '委派实例登记不完整');
  }
  return Object.freeze({ ...(tracked && { instanceId: a.instanceId, requestId: a.requestId, readOnly: a.readOnly }), taskId: a.taskId, ownerId: a.ownerId, conversationId: a.conversationId,
    revision: a.revision, requirement: a.requirement, contract: a.contract, scope: Object.freeze([...a.scope].sort()) });
}

/** 只记归属。与 HubStore 共用同一个文件，不写任务阶段、验收、信件或委派执行状态。 */
export class HubAssignments {
  private readonly db: DatabaseSync;

  constructor(databasePath: string, private readonly tasks: Pick<TaskStore, 'get'>, private readonly port: AssignmentPort) {
    const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    this.db = new sqlite.DatabaseSync(databasePath);
    try {
      this.db.exec(`PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS hub_assignments (
          conversation TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL REFERENCES hub_owners(session),
          task INTEGER NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL,
          FOREIGN KEY(task,revision) REFERENCES hub_journal(task,revision)
        );
        CREATE INDEX IF NOT EXISTS hub_assignments_owner ON hub_assignments(owner,conversation);
        CREATE UNIQUE INDEX IF NOT EXISTS hub_assignment_requests ON hub_assignments(owner,json_extract(body,'$.requestId'));
        CREATE TABLE IF NOT EXISTS hub_assignment_launches (
          conversation TEXT PRIMARY KEY NOT NULL REFERENCES hub_assignments(conversation)
        );
        CREATE TABLE IF NOT EXISTS hub_assignment_starts (
          conversation TEXT PRIMARY KEY NOT NULL REFERENCES hub_assignments(conversation), session TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS hub_assignment_results (
          result TEXT PRIMARY KEY NOT NULL, conversation TEXT NOT NULL REFERENCES hub_assignments(conversation)
        );`);
    } catch (error) { this.close(); throw error; }
  }

  close() { this.db.close(); }

  private original(ownerId: string) {
    const parent = this.port.lookup(ownerId);
    return parent?.sessionId === ownerId ? parent.jobs : undefined;
  }

  private read(conversationId: string): Assignment | undefined {
    const row = this.db.prepare('SELECT body FROM hub_assignments WHERE conversation=?').get(conversationId);
    return row && normalized(JSON.parse(String(row.body)));
  }

  private check(a: Assignment, jobs: OriginalJobs) {
    const task = this.tasks.get(a.taskId);
    if (!task || task.id !== a.taskId || task.owners.architect !== a.ownerId || Object.values(task.owners).includes(a.conversationId)) {
      throw new HubError(403, '不是原架构师的委派');
    }
    if (task.revision !== a.revision || task.requirement !== a.requirement || task.contract !== a.contract) {
      throw new HubError(409, '委派许可版本已变化');
    }
    if (!canImplement(task, { role: 'architect', sessionId: a.ownerId }) || this.original(a.ownerId) !== jobs
      || this.port.permits(task, a, jobs) !== true || this.original(a.ownerId) !== jobs) {
      throw new HubError(403, '委派未获实施许可');
    }
  }

  /** 原 DelegateJobs 分配编号后、启动前登记。重复登记不是再次启动的许可。 */
  bind(grant: Assignment): 'created' | 'existing' {
    const a = normalized(grant);
    const jobs = this.original(a.ownerId);
    if (!jobs) throw new HubError(503, '原委派会话不可用');
    this.check(a, jobs);
    const result = this.db.prepare(`INSERT INTO hub_assignments(conversation,owner,task,revision,body)
      SELECT ?,?,?,?,? WHERE (SELECT MAX(revision) FROM hub_journal WHERE task=?)=?
        AND EXISTS (SELECT 1 FROM hub_owners WHERE session=? AND task=? AND role='architect')
      ON CONFLICT DO NOTHING`).run(a.conversationId, a.ownerId, a.taskId, a.revision, JSON.stringify({ ...a, pid: process.pid }),
        a.taskId, a.revision, a.ownerId, a.taskId);
    if (result.changes === 1) return 'created';
    if (isDeepStrictEqual(this.read(a.conversationId), a)) {
      this.check(a, jobs);
      return 'existing';
    }
    throw new HubError(409, '委派编号或许可已变化');
  }

  // 请求与预分配的 conversation 在 bind 同一条 INSERT 中占位；未取得后端号永远不推断为未启动。
  recorded(conversation: string) { return this.read(conversation); }

  claimLaunch(conversation: string) {
    return this.db.prepare(`INSERT INTO hub_assignment_launches SELECT ?
      WHERE NOT EXISTS(SELECT 1 FROM hub_assignment_starts WHERE conversation=?)
      ON CONFLICT DO NOTHING`).run(conversation, conversation).changes === 1;
  }

  started(conversation: string) {
    const row = this.db.prepare('SELECT session FROM hub_assignment_starts WHERE conversation=?').get(conversation);
    return row && String(row.session);
  }

  recordStart(conversation: string, session: string) {
    if (!id(session)) throw new HubError(400, '后端会话编号无效');
    this.db.prepare('INSERT INTO hub_assignment_starts VALUES(?,?) ON CONFLICT DO NOTHING').run(conversation, session);
    if (this.started(conversation) !== session) throw new HubError(409, '后端会话已变化');
  }

  recordResult(conversation: string, result: string) {
    this.db.prepare('INSERT INTO hub_assignment_results VALUES(?,?)').run(result, conversation);
  }

  conversationFor(result: string) {
    const row = this.db.prepare('SELECT conversation FROM hub_assignment_results WHERE result=?').get(result);
    return row && String(row.conversation);
  }

  /** 重启后按原父逐页对账。查不到不是未启动；即使过期也保留原归属。 */
  reconcile(ownerId: string, after = '') {
    if (!id(ownerId)) throw new HubError(403, '缺少原负责人');
    if (after !== '' && !id(after)) throw new HubError(400, '委派游标无效');
    const rows = this.db.prepare(`SELECT body,
      EXISTS(SELECT 1 FROM hub_assignment_starts s WHERE s.conversation=hub_assignments.conversation) AS started,
      EXISTS(SELECT 1 FROM hub_assignment_launches l WHERE l.conversation=hub_assignments.conversation) AS claimed
      FROM hub_assignments WHERE owner=? AND conversation>?
      ORDER BY conversation LIMIT 100`).all(ownerId, after);
    const states = new Map<string, DelegateJobState>();
    for (const job of this.original(ownerId)?.list() ?? []) states.set(job.conversationId, job.state);
    return rows.map(row => {
      const assignment = normalized(JSON.parse(String(row.body)));
      const state: DelegateJobState | 'unknown' = states.get(assignment.conversationId) ?? 'unknown';
      return { assignment, state, ...(assignment.requestId && { start: row.started ? 'started' : row.claimed ? 'launching' : 'pending' }) };
    });
  }

  // 只有确认旧宿主已退出，才允许原负责人接管。PID 复用、未知旧记录、无权探测均拒绝。
  private exited(pid: unknown): boolean {
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff || pid === process.pid) return false;
    try { process.kill(pid, 0); return false; }
    catch (e) { return (e as NodeJS.ErrnoException).code === 'ESRCH'; }
  }

  /** 仅供原宿主在续聊、追加、恢复实际执行前同步检查；不调用任何启动方法。 */
  checkResume(grant: Assignment, recover?: () => boolean): void {
    const a = normalized(grant);
    const raw = this.db.prepare('SELECT body FROM hub_assignments WHERE conversation=?').get(a.conversationId)?.body;
    if (typeof raw !== 'string') throw new HubError(403, '无原委派');
    const body = JSON.parse(raw), old = normalized(body);
    const changed = old.instanceId !== a.instanceId;
    if (!isDeepStrictEqual(changed ? { ...old, instanceId: a.instanceId } : old, a)
      || (changed && (!recover || !old.instanceId || !a.instanceId || !this.started(a.conversationId) || !this.exited(body.pid)))) {
      throw new HubError(403, '委派归属或范围不符');
    }
    const jobs = this.original(a.ownerId);
    if (!jobs || !(jobs.hasConversation?.(a.conversationId) ?? jobs.list().some(job => job.conversationId === a.conversationId))) {
      throw new HubError(503, '未查证原委派');
    }
    this.check(a, jobs);
    if (!changed) return;
    // 所有可能重入的宿主核验在写入前完成，原记录和任务版本一并比较，绝不重置 claim。
    if (!recover?.() || this.db.prepare(`UPDATE hub_assignments SET body=? WHERE conversation=? AND body=?
      AND (SELECT MAX(revision) FROM hub_journal WHERE task=?)=?
      AND EXISTS(SELECT 1 FROM hub_assignment_starts WHERE conversation=? AND length(session)>0)`)
      .run(JSON.stringify({ ...a, pid: process.pid }), a.conversationId, raw, a.taskId, a.revision, a.conversationId).changes !== 1) {
      throw new HubError(409, '原委派不可接管');
    }
  }

  /** 迟到结果仍归原父，携带原版本，不授予续跑权。只签收原实例中确实待投的通知对象。 */
  async notify(ownerId: string, notice: DelegateNotification): Promise<boolean> {
    const { conversationId, resultId, status } = notice;
    if (!id(ownerId) || !id(conversationId) || !resultId || !id(resultId)) return false;
    const a = this.read(conversationId);
    if (!a || a.ownerId !== ownerId || this.tasks.get(a.taskId)?.owners.architect !== ownerId) return false;
    const jobs = this.original(ownerId);
    if (!jobs?.hasPendingNotification(notice)) return false;
    if (a.instanceId) {
      try { this.check(a, jobs); } catch { return false; }
    }
    if (await this.port.notifyParent(a, resultId, status) !== 'accepted') return false;
    if (a.instanceId) {
      try { this.check(a, jobs); } catch { return false; }
    }
    if (this.original(ownerId) !== jobs || !jobs.hasPendingNotification(notice) || notice.resultId !== resultId
      || notice.conversationId !== conversationId || notice.status !== status) return false;
    return jobs.ackNotification(notice) === true;
  }
}
