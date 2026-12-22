import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';

/** 同一连接上的多个使用者共用一层事务，内层并入外层。 */
export interface SharedDatabase { db: DatabaseSync; atomic<T>(run: () => T): T }

export function shareDatabase(db: DatabaseSync): SharedDatabase {
  let nested = false;
  return {
    db,
    atomic(run) {
      if (nested) return run();
      db.exec('BEGIN IMMEDIATE');
      nested = true;
      try {
        const result = run();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* 保留首个故障 */ }
        throw error;
      } finally { nested = false; }
    },
  };
}

export function openIntakeDatabase(file: string) {
  const sqlite: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
  const db = new sqlite.DatabaseSync(file);
  try {
    // 进程崩溃不丢；整机断电可能丢最后几笔还没送达的。
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=3000');
    return shareDatabase(db);
  } catch (error) {
    db.close();
    throw error;
  }
}

export type OutboxKind = 'request' | 'snapshot';
export interface OutboxRow { seq: number; kind: OutboxKind; body: string }
export type Outbox = ReturnType<typeof createOutbox>;

/** 待投递表：记账先同步写到这里，新账本确认提交后才删。 */
export function createOutbox({ db, atomic }: SharedDatabase) {
  db.exec(`CREATE TABLE IF NOT EXISTS outbox(seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, body TEXT NOT NULL, dead TEXT);
    CREATE INDEX IF NOT EXISTS outbox_live ON outbox(seq) WHERE dead IS NULL`);
  const insert = db.prepare('INSERT INTO outbox(kind,body) VALUES(?,?)');
  const live = db.prepare('SELECT seq,kind,body FROM outbox WHERE dead IS NULL AND seq>? ORDER BY seq LIMIT ?');
  const remove = db.prepare('DELETE FROM outbox WHERE seq IN (SELECT value FROM json_each(?))');
  const mark = db.prepare('UPDATE outbox SET dead=? WHERE seq IN (SELECT value FROM json_each(?))');
  const revive = db.prepare('UPDATE outbox SET dead=NULL WHERE dead=?');
  const count = db.prepare('SELECT dead,count(*) n FROM outbox GROUP BY dead');
  return {
    atomic,
    add(kind: OutboxKind, value: unknown) { insert.run(kind, JSON.stringify(value)); },
    take(limit: number, after = 0) { return live.all(after, limit) as unknown as OutboxRow[]; },
    done(seqs: readonly number[]) { if (seqs.length) remove.run(JSON.stringify(seqs)); },
    /** 不能入账的留下来供排查，不挡后面的。 */
    bury(seqs: readonly number[], reason: string) { if (seqs.length) mark.run(reason, JSON.stringify(seqs)); },
    revive(reason: string) { return Number(revive.run(reason).changes); },
    counts() {
      const dead: Record<string, number> = {};
      let pending = 0;
      for (const row of count.all()) {
        if (row.dead === null) pending = Number(row.n);
        else dead[String(row.dead)] = Number(row.n);
      }
      return { pending, dead };
    },
  };
}
