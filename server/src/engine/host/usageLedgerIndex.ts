import { createRequire } from 'node:module';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { LedgerBackend } from '@cosyee/shared';
import { RETENTION_MS } from '../../ledger/store.js';
import { shareDatabase, type SharedDatabase } from '../../usageService/outbox.js';

export interface UsageIndexEntry {
  data: string;
  expires: number;
}

const batch = 256;

/** 独立于旧账本的本机归属索引。宿主显式指定文件或共用已打开的连接，测试可传 :memory:。 */
export class UsageLedgerIndex {
  private readonly db: DatabaseSync;
  private readonly transaction: SharedDatabase['atomic'];
  private readonly owned: boolean;
  private readonly select: StatementSync;
  private readonly insert: StatementSync;
  private readonly update: StatementSync;
  private readonly clock: () => number;
  private readonly limit: number;
  private nextSweep = 0;
  private closed = false;

  constructor(source: string | SharedDatabase, options: { now?: () => number; maxKeys?: number } = {}) {
    this.clock = options.now ?? Date.now;
    this.limit = options.maxKeys ?? 4_000_000;
    if (!source || !Number.isSafeInteger(this.limit) || this.limit < 2) throw new Error('归属索引配置无效');
    this.owned = typeof source === 'string';
    const sqlite: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
    const shared = typeof source === 'string' ? shareDatabase(new sqlite.DatabaseSync(source)) : source;
    const db = this.db = shared.db;
    this.transaction = shared.atomic;
    try {
      db.exec(`
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS usage_keys(
          backend TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, expires INTEGER NOT NULL,
          PRIMARY KEY(backend,id)
        );
        CREATE INDEX IF NOT EXISTS usage_expiry ON usage_keys(expires);
        CREATE TABLE IF NOT EXISTS usage_bounds(
          singleton INTEGER PRIMARY KEY, entries INTEGER NOT NULL, retired INTEGER NOT NULL
        );
        INSERT OR IGNORE INTO usage_bounds VALUES(1,0,0);
      `);
      this.select = db.prepare('SELECT data,expires FROM usage_keys WHERE backend=? AND id=?');
      this.insert = db.prepare('INSERT OR IGNORE INTO usage_keys VALUES(?,?,?,?)');
      this.update = db.prepare(
        'UPDATE usage_keys SET data=? WHERE backend=? AND id=? AND data=? AND expires=? AND expires>?');
      this.prune();
    } catch (error) {
      if (this.owned) db.close();
      throw error;
    }
  }

  /** 首次接管缺少历史映射的旧库、索引故障恢复时，宿主也应显式调用。 */
  requireProof() {
    this.db.exec('UPDATE usage_bounds SET retired=1 WHERE singleton=1');
  }

  private retire(count: number) {
    if (count) this.db.prepare('UPDATE usage_bounds SET entries=entries-?,retired=1 WHERE singleton=1').run(count);
  }

  /** 每次最多清一批。过期后，旧账本中不存在这个键已经不足以证明它是新请求。 */
  prune() {
    const now = this.clock();
    const removed = this.transaction(() => {
      const n = Number(this.db.prepare(`DELETE FROM usage_keys WHERE rowid IN
        (SELECT rowid FROM usage_keys WHERE expires<=? ORDER BY expires LIMIT ?)`).run(now, batch).changes);
      this.retire(n);
      return n;
    });
    this.nextSweep = removed === batch ? now : now + 24 * 3600_000;
    return removed;
  }

  active(row: UsageIndexEntry) {
    if (this.closed) throw new Error('归属索引已关闭');
    return row.expires > this.clock();
  }

  read(backend: LedgerBackend, id: string) {
    const now = this.clock();
    if (now >= this.nextSweep) this.prune();
    const row = this.select.get(backend, id);
    if (!row) return;
    if (typeof row.data !== 'string' || typeof row.expires !== 'number') throw new Error('归属索引记录无效');
    if (row.expires > now) return { data: row.data, expires: row.expires };
    this.transaction(() => {
      const n = this.db.prepare('DELETE FROM usage_keys WHERE backend=? AND id=? AND expires<=?').run(backend, id, now);
      this.retire(Number(n.changes));
    });
  }

  /** 冷键插入、别名预留和计数同一事务。已知键只允许更新刚刚核过的原记录。 */
  save(backend: LedgerBackend, id: string, data: string, previous: UsageIndexEntry | undefined,
      alias?: string, fresh?: boolean): UsageIndexEntry | 'conflict' | 'unverified' {
    if (data.length > 32_768 || id.length > 4096 || (alias && alias.length > 4096)) {
      throw new Error('归属索引字段过长');
    }
    const now = this.clock();
    const expires = previous?.expires ?? now + RETENTION_MS;
    return this.transaction(() => {
      const extra = (previous ? 0 : 1) + (alias ? 1 : 0);
      if (extra || fresh !== undefined) {
        const state = this.db.prepare('SELECT entries,retired FROM usage_bounds WHERE singleton=1').get();
        if (!state || typeof state.entries !== 'number' || state.entries + extra > this.limit) {
          throw new Error('归属索引不可分配');
        }
        if (state.retired && fresh === false) return 'unverified';
      }
      if (previous) {
        if (!this.update.run(data, backend, id, previous.data, previous.expires, now).changes) return 'conflict';
      } else if (!this.insert.run(backend, id, data, expires).changes) return 'conflict';
      // 第二个键冲突必须连第一个键一起撤销。
      if (alias && !this.insert.run(backend, alias, JSON.stringify({ aliasOf: id }), expires).changes) {
        throw new Error('归属别名已占用');
      }
      if (extra) this.db.prepare('UPDATE usage_bounds SET entries=entries+? WHERE singleton=1').run(extra);
      return { data, expires };
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.owned) this.db.close();
  }
}
