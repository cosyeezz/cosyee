import type { DatabaseSync } from 'node:sqlite';

export class SerialWriter {
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;
  private open = true;
  constructor(private readonly capacity = 256) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw Error('invalid capacity');
  }
  enqueue<T>(work: (waitMs: number) => T): Promise<T> {
    if (!this.open || this.pending >= this.capacity) return Promise.reject(Error(this.open ? 'queue full' : 'released'));
    const submitted = performance.now();
    this.pending++;
    const result = this.tail.then(() => work(performance.now() - submitted));
    const done = () => { this.pending--; };
    this.tail = result.then(done, done);
    return result;
  }
  close() {
    this.open = false;
    return this.tail;
  }
}

type Outcome = { status: 'committed'; result: string; duplicate: boolean } | { status: 'unknown' };
type Entry = {
  key: string; content: string; work: () => string; promise: Promise<Outcome>;
  resolve: (outcome: Outcome) => void; reject: (error: unknown) => void;
};

// 独占连接。work 只能在本连接同步写入，不能自行结束事务或产生外部副作用。
export class CommitQueue {
  private readonly pending = new Map<string, Entry>();
  private readonly entries: Entry[] = [];
  private closed = false;
  private scheduled = false;
  private broken = false;

  constructor(private readonly db: DatabaseSync) {
    db.exec(`PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS phase3_receipts(k TEXT PRIMARY KEY, content TEXT NOT NULL, result TEXT) STRICT`);
  }

  query(key: string, content: string): Outcome | undefined {
    if (this.broken) throw Error('reopen connection');
    if (this.db.isTransaction) throw Error('transaction active');
    const row = this.db.prepare('SELECT content,result FROM phase3_receipts WHERE k=?').get(key);
    if (!row) return undefined;
    if (row.content !== content) throw Error('key conflict');
    return row.result === null ? { status: 'unknown' } : { status: 'committed', result: String(row.result), duplicate: true };
  }

  async enqueue(key: string, content: string, work: () => string): Promise<Outcome> {
    if (this.closed) throw Error('released');
    const first = this.pending.get(key);
    if (first) {
      if (first.content !== content) throw Error('key conflict');
      const outcome = await first.promise;
      return outcome.status === 'committed' ? { ...outcome, duplicate: true } : outcome;
    }
    const receipt = this.query(key, content);
    if (receipt) return receipt;
    if (this.pending.size >= 256) throw Error('queue full');
    let resolve!: Entry['resolve'], reject!: Entry['reject'];
    const promise = new Promise<Outcome>((ok, fail) => { resolve = ok; reject = fail; });
    const entry = { key, content, work, promise, resolve, reject };
    this.pending.set(key, entry);
    this.entries.push(entry);
    this.schedule();
    return promise;
  }

  async close() {
    this.closed = true;
    await Promise.allSettled(Array.from(this.pending.values(), entry => entry.promise));
  }

  private schedule() {
    if (this.scheduled || !this.entries.length) return;
    this.scheduled = true;
    setImmediate(() => setImmediate(() => this.flush()));
  }

  private flush() {
    const batch = this.entries.splice(0, 16);
    const db = this.db;
    let reserved = false, committing = false;
    try {
      if (this.broken) throw Error('reopen connection');
      // 在执行前持久化意图。写线程退出时空结果只允许查询，不能重新执行。
      const values = batch.map(() => '(?,?)').join(',');
      db.prepare(`INSERT INTO phase3_receipts(k,content) VALUES ${values}`)
        .run(...batch.flatMap(entry => [entry.key, entry.content]));
      reserved = true;
      db.exec('BEGIN IMMEDIATE');
      const update = db.prepare('UPDATE phase3_receipts SET result=? WHERE k=?');
      const remove = db.prepare('DELETE FROM phase3_receipts WHERE k=?');
      const settle = batch.map(entry => {
        db.exec('SAVEPOINT item');
        let result: string;
        try {
          result = entry.work();
          if (typeof result !== 'string') throw Error('sync string result required');
        } catch (error) {
          db.exec('ROLLBACK TO item; RELEASE item');
          remove.run(entry.key);
          return () => entry.reject(error);
        }
        update.run(result, entry.key);
        db.exec('RELEASE item');
        return () => entry.resolve({ status: 'committed', result, duplicate: false });
      });
      committing = true;
      db.exec('COMMIT');
      for (const finish of settle) finish();
    } catch (error) {
      try {
        if (db.isTransaction) db.exec('ROLLBACK');
        if (reserved && !committing) {
          const keys = batch.map(() => '?').join(',');
          db.prepare(`DELETE FROM phase3_receipts WHERE k IN (${keys})`).run(...batch.map(entry => entry.key));
        }
      } catch { this.broken = true; }
      for (const entry of batch) {
        if (committing || this.broken) entry.resolve({ status: 'unknown' });
        else entry.reject(error);
      }
    } finally {
      for (const entry of batch) this.pending.delete(entry.key);
      this.scheduled = false;
      this.schedule();
    }
  }
}
