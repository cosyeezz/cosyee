import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { HubError } from './contract.js';
import type { Change, HubTask, JournalEntry, Letter, Operation, Role, TaskStore } from './contract.js';

function text(value: string): void {
  if (typeof value !== 'string' || !value.trim()) throw new HubError(400, '任务字段不能为空');
}

function role(value: string): value is Role {
  return value === 'analyst' || value === 'architect';
}

function checkActor(op: Operation, task: HubTask): void {
  const actor = op.actor;
  if (actor.role !== 'user' && (!role(actor.role) || task.owners[actor.role] !== actor.sessionId)) {
    throw new HubError(403, '不是任务原负责人');
  }
}

function decode(row: Record<string, unknown>): JournalEntry {
  return JSON.parse(String(row.entry));
}

type State = Letter['state'];
const edges: Record<State, readonly State[]> = {
  pending: ['unknown', 'cancelled'],
  // 宿主按原号查证未受理才退 pending，收到权威取消回执才转 cancelled；超时保留 unknown。
  unknown: ['accepted', 'pending', 'cancelled'],
  accepted: [], // 只有收件人的业务提交可以结信。
  handled: [],
  cancelled: [],
};
const openLetters = "state IN ('pending','unknown','accepted')";

/** 任务最新一条日志就是当前快照。回执独立 CAS，不写任务版本，也不驱动调度。 */
export class HubStore implements TaskStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(databasePath: string) {
    const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    if (databasePath !== ':memory:') mkdirSync(dirname(databasePath), { recursive: true });
    this.db = new sqlite.DatabaseSync(databasePath);
    try {
      this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;`);
      this.transaction(() => this.db.exec(`
        CREATE TABLE IF NOT EXISTS hub_snapshot_revision (
          id INTEGER PRIMARY KEY CHECK(id=1), sources TEXT NOT NULL,
          revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991)
        );
        CREATE TABLE IF NOT EXISTS hub_tasks (id INTEGER PRIMARY KEY AUTOINCREMENT);
        CREATE TABLE IF NOT EXISTS hub_owners (
          session TEXT PRIMARY KEY NOT NULL, task INTEGER NOT NULL REFERENCES hub_tasks(id),
          role TEXT NOT NULL CHECK(role IN ('analyst','architect')), UNIQUE(task,role)
        );
        CREATE TABLE IF NOT EXISTS hub_journal (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, operation TEXT NOT NULL UNIQUE,
          task INTEGER NOT NULL REFERENCES hub_tasks(id), revision INTEGER NOT NULL,
          entry TEXT NOT NULL, UNIQUE(task,revision)
        );
        CREATE TABLE IF NOT EXISTS hub_letters (
          id TEXT PRIMARY KEY NOT NULL, task INTEGER NOT NULL, revision INTEGER NOT NULL,
          state TEXT NOT NULL, body TEXT NOT NULL,
          FOREIGN KEY(task,revision) REFERENCES hub_journal(task,revision)
        );
        CREATE INDEX IF NOT EXISTS hub_letters_task ON hub_letters(task);
        CREATE INDEX IF NOT EXISTS hub_letters_open ON hub_letters(state) WHERE ${openLetters};
      `));
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* SQLite 可能已经自动回滚，保留原错误。 */ }
      throw error;
    }
  }

  private receipt(id: string, fingerprint: string): JournalEntry | undefined {
    text(id);
    text(fingerprint);
    const row = this.db.prepare('SELECT entry FROM hub_journal WHERE operation=?').get(id);
    if (!row) {
      // 前台可能晚于任务库初始化，不能缓存“表不存在”。写路径在同一写事务内复核。
      const front = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='hub_front'").get();
      if (front && this.db.prepare('SELECT 1 FROM hub_front WHERE operation=?').get(id)) {
        throw new HubError(409, '操作号已用于前台请求');
      }
      return;
    }
    const entry = decode(row);
    if (entry.operation.actor.role === 'mergeHost' || entry.operation.fingerprint !== fingerprint) {
      throw new HubError(409, '操作号已用于其他请求');
    }
    return entry;
  }

  replay(id: string, fingerprint: string): HubTask | undefined {
    return this.receipt(id, fingerprint)?.task;
  }

  /** 仅在普通操作重放未命中后、同一 BEGIN IMMEDIATE 写事务内调用。 */
  private checkOrdinaryWrite(id: string, taskId?: number): void {
    if (id.startsWith('hub:merge:')) throw new HubError(403, '合并操作号仅供宿主账本使用');
    if (taskId === undefined) return;
    // 账本可在另一连接晚建；按任务查活动占号，不按版本过滤，以免终证落库后重新放行。
    const ledger = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='hub_merge_ledger'").get();
    if (ledger && this.db.prepare("SELECT 1 FROM hub_merge_ledger WHERE task=? AND state <> 'stale' LIMIT 1").get(taskId)) {
      throw new HubError(409, '任务已占用合并操作号，不能变更');
    }
  }

  create(op: Operation, workspaceId: string, original: string): HubTask {
    if (op.actor.role !== 'user') throw new HubError(403, '仅用户可建单');
    if (op.handledLetterId !== undefined) throw new HubError(403, '建单不能处理来信');
    text(workspaceId);
    text(original);
    return this.transaction(() => {
      const prior = this.replay(op.id, op.fingerprint);
      if (prior) {
        if (prior.revision !== 1 || prior.original !== original || prior.workspaceId !== workspaceId) {
          throw new HubError(409, '操作号与建单内容不符');
        }
        return prior;
      }
      this.checkOrdinaryWrite(op.id);
      const id = Number(this.db.prepare('INSERT INTO hub_tasks DEFAULT VALUES').run().lastInsertRowid);
      if (!Number.isSafeInteger(id) || id <= 0) throw new HubError(503, '无法分配任务编号');
      const owners = { analyst: randomUUID(), architect: randomUUID() };
      const insert = this.db.prepare('INSERT INTO hub_owners(session,task,role) VALUES(?,?,?)');
      for (const [name, session] of Object.entries(owners)) insert.run(session, id, name);
      const task: HubTask = {
        id, revision: 1, workspaceId, original, owners, phase: 'analysis', updatedAt: op.at,
        requirement: 0, contract: 0, submission: 0, decisions: [],
      };
      return this.append(op, { type: 'create', text: original, workspaceId }, {
        task, notices: [{ to: 'analyst', text: original }],
      });
    });
  }

  commit(op: Operation, expected: number, event: unknown, change: Change): HubTask {
    return this.transaction(() => {
      const { task } = change;
      const current = this.get(task.id);
      if (!current) throw new HubError(409, '任务不存在');
      checkActor(op, current);
      if (task.original !== current.original || task.workspaceId !== current.workspaceId ||
          !isDeepStrictEqual(task.owners, current.owners)) throw new HubError(403, '不能改写任务来源或负责人');
      const prior = this.receipt(op.id, op.fingerprint);
      if (prior) {
        if (prior.taskId !== task.id || prior.revision === 1 || !isDeepStrictEqual(prior.operation.actor, op.actor) ||
            prior.operation.handledLetterId !== op.handledLetterId ||
            !isDeepStrictEqual(prior.event, JSON.parse(JSON.stringify(event)))) {
          throw new HubError(409, '操作号与任务操作不符');
        }
        return prior.task;
      }
      if (current.revision !== expected || !Number.isSafeInteger(task.revision) || task.revision !== expected + 1) {
        throw new HubError(409, '任务版本已变化');
      }
      this.checkOrdinaryWrite(op.id, current.id);
      // 先结原信，再写含原信编号的操作日志和新信，任一步失败一起回滚。
      if (op.handledLetterId !== undefined) {
        const id = op.handledLetterId;
        text(id);
        const actor = op.actor;
        if (actor.role === 'user') throw new HubError(403, '仅收件人可处理来信');
        const row = this.db.prepare('SELECT body FROM hub_letters WHERE id=? AND task=?').get(id, current.id);
        const letter = row && JSON.parse(String(row.body)) as Letter;
        if (!letter || letter.to !== actor.role || letter.sessionId !== actor.sessionId) {
          throw new HubError(403, '来信不属于本任务收件人');
        }
        const result = this.db.prepare("UPDATE hub_letters SET state='handled' WHERE id=? AND task=? AND state='accepted'")
          .run(id, current.id);
        if (result.changes !== 1) throw new HubError(409, '来信未受理或已处理');
      }
      return this.append(op, event, change);
    });
  }

  private append(operation: Operation, event: unknown, { task, notices }: Change): HubTask {
    const { id: taskId, revision } = task;
    const entry: JournalEntry = { taskId, revision, operation, event, task };
    this.db.prepare('INSERT INTO hub_journal(operation,task,revision,entry) VALUES(?,?,?,?)')
      .run(operation.id, taskId, revision, JSON.stringify(entry));
    const insert = this.db.prepare("INSERT INTO hub_letters(id,task,revision,state,body) VALUES(?,?,?,'pending',?)");
    for (const notice of notices) {
      if (!role(notice.to)) throw new HubError(400, '消息接收角色无效');
      text(notice.text);
      const id = randomUUID();
      insert.run(id, taskId, revision, JSON.stringify({
        id, taskId, revision, to: notice.to, text: notice.text, sessionId: task.owners[notice.to],
      }));
    }
    return task;
  }

  get(id: number): HubTask | undefined {
    if (!Number.isSafeInteger(id) || id <= 0) return;
    const row = this.db.prepare('SELECT entry FROM hub_journal WHERE task=? ORDER BY revision DESC LIMIT 1').get(id);
    return row && decode(row).task;
  }

  bySession(sessionId: string): HubTask | undefined {
    const row = this.db.prepare('SELECT task FROM hub_owners WHERE session=?').get(sessionId);
    return row && this.get(Number(row.task));
  }

  entryAt(taskId: number, revision: number): JournalEntry | undefined {
    if (!Number.isSafeInteger(taskId) || taskId < 1 || !Number.isSafeInteger(revision) || revision < 1) return;
    const row = this.db.prepare('SELECT entry FROM hub_journal WHERE task=? AND revision=?').get(taskId, revision);
    return row && decode(row);
  }

  history(id: number): JournalEntry[] {
    const rows = this.db.prepare('SELECT entry FROM hub_journal WHERE task=? ORDER BY revision').all(id);
    return rows.map(decode);
  }

  snapshot(): ReturnType<TaskStore['snapshot']> {
    // 一条读语句保证全局序号、日志和每个任务的最后版本处于同一 SQLite 快照。
    const tasks = new Map<number, HubTask>();
    const entries: JournalEntry[] = [];
    let revision = 0;
    for (const row of this.db.prepare('SELECT seq,entry FROM hub_journal ORDER BY seq').iterate()) {
      const entry = decode(row);
      entries.push(entry);
      tasks.set(entry.taskId, entry.task);
      revision = Number(row.seq);
    }
    return { revision, tasks: [...tasks.values()], entries };
  }

  /** 独立合成，不核对来源表；同库总装使用 checkedSnapshotRevision。 */
  snapshotRevision(journal: number, front: number, workspaces: string): number {
    return this.composeRevision(journal, front, workspaces, false);
  }

  /** FrontInbox 建表后调用。任一来源已变化，调用方须重读整份展示数据。 */
  checkedSnapshotRevision(journal: number, front: number, workspaces: string): number {
    return this.composeRevision(journal, front, workspaces, true);
  }

  private composeRevision(journal: number, front: number, workspaces: string, checked: boolean): number {
    if (!Number.isSafeInteger(journal) || journal < 0 || !Number.isSafeInteger(front) || front < 0 ||
        typeof workspaces !== 'string') throw new HubError(400, '快照来源无效');
    const sources = JSON.stringify([journal, front, workspaces]);
    // 同一句读当前合成值与两个索引末项；即使未合成过版本也要核对真实来源。
    const query = this.db.prepare(checked ? `
      SELECT (SELECT sources FROM hub_snapshot_revision WHERE id=1) AS sources,
             (SELECT revision FROM hub_snapshot_revision WHERE id=1) AS revision,
             coalesce((SELECT seq FROM hub_journal ORDER BY seq DESC LIMIT 1),0) AS journal,
             coalesce((SELECT version FROM hub_front ORDER BY version DESC LIMIT 1),0) AS front
    ` : 'SELECT sources,revision FROM hub_snapshot_revision WHERE id=1');
    const read = () => {
      const row = query.get();
      if (checked && (row?.journal !== journal || row?.front !== front)) {
        throw new HubError(503, '快照来源已变化，请重新读取');
      }
      return row;
    };
    const cached = read();
    if (cached?.sources === sources) return Number(cached.revision);

    // 未变化的轮询不占写锁；变化时拿锁再读，避免两个连接给同一快照重复升号。
    return this.transaction(() => {
      const current = read();
      if (current?.sources === sources) return Number(current.revision);
      const revision = Number(current?.revision ?? 0) + 1;
      if (!Number.isSafeInteger(revision)) throw new HubError(503, '快照版本已达上限');
      this.db.prepare(`INSERT INTO hub_snapshot_revision(id,sources,revision) VALUES(1,?,?)
        ON CONFLICT(id) DO UPDATE SET sources=excluded.sources, revision=excluded.revision`)
        .run(sources, revision);
      return revision;
    });
  }

  letterById(id: string): Letter | undefined {
    if (typeof id !== 'string' || !id) return;
    const row = this.db.prepare('SELECT body,state FROM hub_letters WHERE id=?').get(id);
    return row && { ...JSON.parse(String(row.body)), state: row.state };
  }

  private readLetters(task?: number): Letter[] {
    const query = this.db.prepare(`SELECT body,state FROM hub_letters WHERE ${task === undefined ? openLetters : 'task=?'} ORDER BY rowid`);
    const rows = task === undefined ? query.all() : query.all(task);
    return rows.map(row => ({ ...JSON.parse(String(row.body)), state: row.state }));
  }

  letters(id: number): Letter[] { return this.readLetters(id); }
  unsettled(): Letter[] { return this.readLetters(); }

  mark(id: string, from: State, to: State): boolean {
    if (!Object.hasOwn(edges, from) || !edges[from].includes(to)) return false;
    return this.db.prepare('UPDATE hub_letters SET state=? WHERE id=? AND state=?').run(to, id, from).changes === 1;
  }

  close(): void {
    if (!this.closed) this.db.close();
    this.closed = true;
  }
}
