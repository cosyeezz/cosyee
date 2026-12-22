import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AttemptKey, JobSources, LegacyResult, NewTask, Outcome, RelationLookup, ResultNotice } from './phase3-jobs-contract.js';

// Dedicated synthetic database only. No user_version or migration of an existing job store.
const schema = `
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, child TEXT NOT NULL, requirement TEXT NOT NULL, current_id TEXT NOT NULL,
  description TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_child ON tasks(child);
CREATE TABLE IF NOT EXISTS attempts (
  id TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES tasks(id), state TEXT NOT NULL,
  cancelled INTEGER NOT NULL DEFAULT 0, corrections TEXT NOT NULL DEFAULT '[]', partial_ref TEXT, error TEXT
);
CREATE TABLE IF NOT EXISTS append_refs (
  message_id TEXT PRIMARY KEY, attempt TEXT NOT NULL REFERENCES attempts(id), digest TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS turn_refs (
  attempt TEXT NOT NULL REFERENCES attempts(id), turn TEXT NOT NULL, messages TEXT NOT NULL,
  PRIMARY KEY(attempt, turn)
);
CREATE TABLE IF NOT EXISTS turn_messages (
  message_id TEXT PRIMARY KEY NOT NULL, attempt TEXT NOT NULL, turn TEXT NOT NULL,
  FOREIGN KEY(attempt, turn) REFERENCES turn_refs(attempt, turn)
);
CREATE TABLE IF NOT EXISTS results (
  id TEXT PRIMARY KEY, attempt TEXT NOT NULL UNIQUE REFERENCES attempts(id), file_ref TEXT NOT NULL UNIQUE,
  units INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS deliveries (
  result TEXT NOT NULL REFERENCES results(id), recipient TEXT NOT NULL, delivered INTEGER NOT NULL,
  unread INTEGER NOT NULL, PRIMARY KEY(result, recipient)
);
CREATE TABLE IF NOT EXISTS acceptances (
  result TEXT NOT NULL, recipient TEXT NOT NULL, PRIMARY KEY(result, recipient),
  FOREIGN KEY(result, recipient) REFERENCES deliveries(result, recipient)
);`;

function check(ok: unknown, message = 'invalid or stale attempt'): asserts ok {
  if (!ok) throw new Error(message);
}

/** Offline single writer. Mutations from the executor (turn/finish) are not tool entry points. */
export class Phase3Jobs {
  constructor(private readonly db: DatabaseSync, private readonly lookup: RelationLookup, private readonly sources: JobSources = {}) {
    db.exec('PRAGMA foreign_keys=ON');
    check(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys === 1, 'Phase3Jobs requires foreign_keys=ON');
    this.atomic(() => {
      db.exec(schema);
      // Roll back schema creation too if legacy turns lack message ownership.
      check(!db.prepare(`SELECT 1 FROM turn_refs r, json_each(r.messages) m
        LEFT JOIN turn_messages t ON t.message_id=m.value AND t.attempt=r.attempt AND t.turn=r.turn
        WHERE t.message_id IS NULL LIMIT 1`).get(),
        'missing turn message ownership');
    });
  }

  // Nested finish/restore savepoints share ownership until the outermost release.
  private staged?: string[];

  private atomic<T>(fn: () => T): T {
    this.db.exec('SAVEPOINT phase3_jobs');
    const outer = !this.staged;
    const files = this.staged ??= [];
    const start = files.length;
    try {
      const value = fn();
      this.db.exec('RELEASE phase3_jobs');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK TO phase3_jobs; RELEASE phase3_jobs');
      for (const path of files.splice(start)) unlinkSync(path);
      throw error;
    } finally {
      if (outer) this.staged = undefined;
    }
  }

  private parent(child: string) {
    const relation = this.lookup(child);
    check(relation?.kind === 'delegate' && relation.parent !== child &&
      this.lookup(relation.parent)?.kind === 'main', 'not a direct delegation');
    return relation.parent;
  }

  private authorize(actor: string, child: string, readOnly = false) {
    const parent = this.parent(child);
    // The lookup is scoped to an authorized viewer, never a model-supplied role.
    check(parent === actor || (readOnly && this.lookup(actor)?.kind === 'user'), 'not authorized');
    return parent;
  }

  private attempt(key: AttemptKey, active = true) {
    const row = this.db.prepare(`SELECT t.child,t.current_id,a.state FROM tasks t
      JOIN attempts a ON a.task=t.id WHERE t.id=? AND a.id=?`).get(key.taskId, key.attemptId);
    check(row && (!active || (row.current_id === key.attemptId && row.state === 'running')));
    return { child: String(row.child), current: row.current_id, state: row.state };
  }

  private begin(key: AttemptKey, child: string) {
    check(key.attemptId.trim());
    check(!this.db.prepare(`SELECT 1 FROM tasks t JOIN attempts a ON a.id=t.current_id
      WHERE t.child=? AND a.state='running' LIMIT 1`).get(child), 'child busy');
    this.db.prepare(`INSERT INTO attempts(id,task,state) VALUES(?,?,'running')`).run(key.attemptId, key.taskId);
  }

  start(actor: string, task: NewTask) {
    this.atomic(() => {
      this.authorize(actor, task.child);
      check(task.taskId.trim() && task.requirement.trim());
      this.db.prepare('INSERT INTO tasks VALUES(?,?,?,?,?)').run(task.taskId, task.child, task.requirement,
        task.attemptId, (task.description ?? '').slice(0, 160));
      this.begin(task, task.child);
    });
  }

  retry(actor: string, previous: AttemptKey, attemptId: string) {
    this.atomic(() => {
      const row = this.attempt(previous, false);
      this.authorize(actor, row.child);
      check(row.current === previous.attemptId && row.state !== 'running');
      this.begin({ taskId: previous.taskId, attemptId }, row.child);
      this.db.prepare('UPDATE tasks SET current_id=? WHERE id=?').run(attemptId, previous.taskId);
    });
  }

  /** Correlation only: recorded does not imply queued, delivered or executed. */
  append(actor: string, key: AttemptKey, messageId: string, text: string) {
    return this.atomic(() => {
      this.authorize(actor, this.attempt(key, false).child);
      check(messageId.trim() && text.trim());
      const digest = createHash('sha256').update(text, 'utf16le').digest('hex');
      const prior = this.db.prepare('SELECT attempt,digest FROM append_refs WHERE message_id=?').get(messageId);
      if (prior) {
        check(prior.attempt === key.attemptId && prior.digest === digest, 'message id conflict');
        return 'duplicate' as const;
      }
      check(!this.sources.message?.(messageId) && !this.db.prepare('SELECT 1 FROM turn_messages WHERE message_id=?').get(messageId),
        'message id conflict');
      this.correct(actor, key, text);
      this.db.prepare('INSERT INTO append_refs VALUES(?,?,?)').run(messageId, key.attemptId, digest);
      return 'recorded' as const;
    });
  }

  correct(actor: string, key: AttemptKey, text: string) {
    this.atomic(() => {
      this.authorize(actor, this.attempt(key).child);
      check(text.trim());
      check(this.db.prepare(`UPDATE attempts SET corrections=json_insert(corrections,'$[#]',?)
        WHERE id=? AND cancelled=0`).run(text, key.attemptId).changes);
    });
  }

  cancel(actor: string, key: AttemptKey) {
    this.atomic(() => {
      this.authorize(actor, this.attempt(key).child);
      this.db.prepare('UPDATE attempts SET cancelled=1 WHERE id=?').run(key.attemptId);
    });
  }

  turn(key: AttemptKey, turnId: string, messageIds: readonly string[]) {
    this.atomic(() => {
      this.attempt(key, false);
      check(turnId.trim());
      const ids = [...messageIds], messages = JSON.stringify(ids);
      const prior = this.db.prepare('SELECT messages FROM turn_refs WHERE attempt=? AND turn=?').get(key.attemptId, turnId);
      if (prior) {
        check(prior.messages === messages, 'turn conflict');
        return;
      }
      this.attempt(key);
      this.db.prepare('INSERT INTO turn_refs VALUES(?,?,?)').run(key.attemptId, turnId, messages);
      const appended = this.db.prepare('SELECT attempt FROM append_refs WHERE message_id=?');
      const claim = this.db.prepare('INSERT INTO turn_messages VALUES(?,?,?)');
      for (const id of ids) {
        check(id.trim(), 'empty message id');
        const ref = appended.get(id);
        if (ref) check(ref.attempt === key.attemptId, 'append attempt mismatch');
        else {
          const owner = this.sources.message?.(id);
          check(owner && owner.taskId === key.taskId && owner.attemptId === key.attemptId, 'unknown or misplaced message');
        }
        claim.run(id, key.attemptId, turnId);
      }
    });
  }

  view(actor: string, key: AttemptKey) {
    this.authorize(actor, this.attempt(key, false).child, true);
    const row = this.db.prepare(`SELECT t.requirement,a.state,a.cancelled,a.corrections,a.partial_ref,
      (SELECT count(*) FROM turn_refs WHERE attempt=a.id) AS turns, r.id AS result_id
      FROM attempts a JOIN tasks t ON t.id=a.task LEFT JOIN results r ON r.attempt=a.id WHERE a.id=?`).get(key.attemptId)!;
    return { requirement: String(row.requirement), state: String(row.state), cancelled: !!row.cancelled,
      corrections: JSON.parse(String(row.corrections)) as string[], turns: Number(row.turns),
      partialRef: row.partial_ref, resultId: row.result_id };
  }

  finish(key: AttemptKey, outcome: Outcome) {
    this.atomic(() => {
      this.parent(this.attempt(key).child);
      const { resultId, text, state } = outcome;
      check(['done', 'error', 'cancelled'].includes(state));
      check((resultId === undefined && text === undefined) || (resultId?.trim() && typeof text === 'string'));
      this.db.prepare('UPDATE attempts SET state=?,partial_ref=?,error=? WHERE id=?')
        .run(state, outcome.partialRef ?? null, outcome.error?.slice(0, 256) ?? null, key.attemptId);
      if (resultId && text !== undefined) this.saveResult(key, resultId, text);
    });
  }

  /** A late result belongs to the exact terminal attempt, not the child's latest task. */
  saveResult(key: AttemptKey, resultId: string, text: string) {
    this.atomic(() => {
      const row = this.attempt(key, false);
      check(row.state !== 'running' && resultId.trim() && typeof text === 'string');
      const recipient = this.parent(row.child);
      const ref = `cosyee-result-${randomUUID()}.utf16`;
      const path = join(tmpdir(), ref);
      this.db.prepare('INSERT INTO results VALUES(?,?,?,?)').run(resultId, key.attemptId, ref, text.length);
      const fd = openSync(path, 'wx', 0o600);
      this.staged!.push(path);
      try {
        for (let i = 0; i < text.length; i += 65536) {
          writeFileSync(fd, text.slice(i, i + 65536), 'utf16le');
        }
      } finally { closeSync(fd); }
      this.db.prepare('INSERT INTO deliveries VALUES(?,?,0,1)').run(resultId, recipient);
    });
  }

  private delivery(actor: string, id: string, readOnly = false) {
    const row = this.db.prepare(`SELECT t.child FROM results r JOIN attempts a ON a.id=r.attempt
      JOIN tasks t ON t.id=a.task WHERE r.id=?`).get(id);
    check(row, 'unknown result');
    const recipient = this.authorize(actor, String(row.child), readOnly);
    const item = this.db.prepare(`SELECT d.delivered,d.unread,x.result IS NOT NULL AS accepted
      FROM deliveries d LEFT JOIN acceptances x USING(result,recipient) WHERE d.result=? AND d.recipient=?`).get(id, recipient);
    check(item, 'unknown recipient');
    return { delivered: !!item.delivered, unread: !!item.unread, accepted: !!item.accepted };
  }

  notification(actor: string, id: string): ResultNotice {
    this.delivery(actor, id, true);
    const row = this.db.prepare(`SELECT a.task,a.id,t.description,a.state,a.error FROM results r
      JOIN attempts a ON a.id=r.attempt JOIN tasks t ON t.id=a.task WHERE r.id=?`).get(id)!;
    return { taskId: String(row.task), attemptId: String(row.id), description: String(row.description),
      status: row.state as Outcome['state'], resultId: id, ...(row.error ? { error: String(row.error) } : {}) };
  }

  notice(actor: string, id: string) {
    return this.delivery(actor, id, true);
  }

  delivered(actor: string, id: string) {
    this.delivery(actor, id);
    this.db.prepare('UPDATE deliveries SET delivered=1 WHERE result=? AND recipient=?').run(id, actor);
  }

  accept(actor: string, id: string) {
    this.delivery(actor, id);
    this.db.prepare('INSERT OR IGNORE INTO acceptances VALUES(?,?)').run(id, actor);
  }

  read(actor: string, id: string, offset = 0) {
    return this.page(actor,id,offset,true);
  }

  /** Recovery source. Reading never acknowledges even the last page. */
  peek(actor: string, id: string, offset = 0) {
    return this.page(actor,id,offset,false);
  }

  private page(actor:string, id:string, offset:number, acknowledge:boolean) {
    const notice = this.delivery(actor, id, true);
    check(Number.isSafeInteger(offset) && offset >= 0 && offset <= Number.MAX_SAFE_INTEGER / 2, 'invalid offset');
    const page = this.db.prepare('SELECT file_ref,units FROM results WHERE id=?').get(id)!;
    const size = Number(page.units);
    check(offset === 0 || offset < size, 'past end');
    const ref = String(page.file_ref);
    check(/^cosyee-result-[a-f0-9-]{36}\.utf16$/.test(ref), 'invalid file reference');
    const chunk = Buffer.allocUnsafe(Math.min(size - offset, 20000) * 2);
    const fd = openSync(join(tmpdir(), ref), 'r');
    try {
      check(fstatSync(fd).size === size * 2, 'result length mismatch');
      for (let i = 0; i < chunk.length;) {
        const count = readSync(fd, chunk, i, chunk.length - i, offset * 2 + i);
        check(count, 'short result');
        i += count;
      }
    } finally { closeSync(fd); }
    let text = chunk.toString('utf16le');
    check(!offset || !/^[\uDC00-\uDFFF]/.test(text), 'split surrogate');
    if (offset + text.length < size && /[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
    const next = offset + text.length < size ? offset + text.length : null;
    if (acknowledge && next === null && notice.unread && this.lookup(actor)?.kind === 'main') {
      this.db.prepare('UPDATE deliveries SET unread=0 WHERE result=? AND recipient=?').run(id, actor);
    }
    return { text, next };
  }

  /** Import a matched terminal record, never start a backend or manufacture a lost result. */
  async restore(actor: string, task: NewTask, old: LegacyResult) {
    task = { ...task };
    const n = { ...old.notification }, job = { ...old.job };
    const { truncated, delivered, unread } = old;
    this.authorize(actor, task.child);
    check(n.resultId && n.conversationId === job.conversationId && n.toolUseId === job.toolUseId);
    const verifyMapping = () => {
      const target = this.sources.legacy?.(job.conversationId, job.toolUseId);
      check(target && target.parent === actor && target.child === task.child && target.taskId === task.taskId
        && target.attemptId === task.attemptId && target.resultId === n.resultId, 'missing or mismatched legacy mapping');
    };
    verifyMapping();
    const text = await old.readResult(n.resultId) ?? (truncated ? null : n.result);
    check(text !== null, 'missing full result');
    this.atomic(() => {
      verifyMapping();
      this.start(actor, { ...task, description: job.description, requirement: job.prompt || task.requirement });
      this.finish(task, { state: n.status === 'stopped' ? 'cancelled' : n.status, error: n.error, resultId: n.resultId, text });
      this.db.prepare('UPDATE deliveries SET delivered=?,unread=? WHERE result=? AND recipient=?')
        .run(+delivered, +unread, n.resultId!, actor);
    });
  }
}
