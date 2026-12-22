// 回查次数和方式的统计。近期记录与全文同寿命；清理时每份结果留一行进长期库，不含会话、正文和查询词。
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { ToolKind } from './cut.js';

const DAY = 86_400_000;
export const SUMMARY_DAYS = 365;

/** 长期库里的列；都是数量和类别 */
const COUNTERS = ['tokens', 'chars', 'shown', 'shown_chars', 'recalls', 'finds', 'excludes', 'ranges', 'hits', 'returned', 'limited', 'empty'] as const;
const KEPT = ['id', 'at', 'engine', 'model', 'kind', ...COUNTERS].join(', ');
const COLUMNS = `id TEXT PRIMARY KEY, at INTEGER NOT NULL, engine TEXT NOT NULL, model TEXT, kind TEXT NOT NULL,
  ${COUNTERS.map(c => `${c} INTEGER NOT NULL DEFAULT 0`).join(', ')}`;

export interface SavedResult {
  id: string; sessionId: string; engine: string; model?: string; kind: ToolKind;
  chars: number; tokens: number; shownChars: number; shown: number;
}

export interface RecallEntry {
  id: string;
  /** 主会话的回查才计入累计上限 */
  main: boolean;
  /** 已遮盖的查询词 */
  find: string | null; exclude: string | null; lines: string | null;
  hits: number; returned: number;
  /** 因上限没有显示完，或额度已用完 */
  limited: boolean;
  empty: boolean;
}

export interface StatsGroup {
  name: string; results: number; tokens: number; shown: number;
  /** 被回查过的份数、回查总次数 */
  recalled: number; recalls: number;
  finds: number; excludes: number; ranges: number;
  returned: number; limited: number; empty: number;
}
export interface ToolResultStats { days: number; total: StatsGroup; engines: StatsGroup[]; kinds: StatsGroup[] }

class Database {
  private db?: DatabaseSync;
  private retryAt = 0;
  constructor(private readonly file: string, private readonly schema: string) {}

  /** 打不开时一分钟内不再重试 */
  open(): DatabaseSync {
    if (this.db) return this.db;
    if (Date.now() < this.retryAt) throw new Error('统计库暂不可用');
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
      const connect = () => {
        const db = new DatabaseSync(this.file, { timeout: 200 });
        try {
          db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON; ${this.schema}`);
        } catch (error) {
          db.close();
          throw error;
        }
        return db;
      };
      try {
        return this.db = connect();
      } catch (error) {
        // 11、26：文件已损坏。里面只有统计，重建即可
        if (![11, 26].includes((error as { errcode?: number }).errcode ?? 0)) throw error;
        for (const suffix of ['', '-wal', '-shm']) fs.rmSync(this.file + suffix, { force: true });
        return this.db = connect();
      }
    } catch (error) {
      this.retryAt = Date.now() + 60_000;
      throw error;
    }
  }
  run(sql: string, ...params: SQLInputValue[]) { return this.open().prepare(sql).run(...params); }
  all(sql: string, ...params: SQLInputValue[]) { return this.open().prepare(sql).all(...params) as Record<string, number | string | null>[]; }
  close() {
    try { this.db?.close(); } catch { /* 已损坏 */ }
    this.db = undefined;
  }
}

export class Stats {
  private readonly recent: Database;
  private readonly summary: Database;
  /** 库不可用时累计上限仍有效 */
  private readonly used = new Map<string, number>();
  private warned = false;

  constructor(recentFile: string, summaryFile: string) {
    this.recent = new Database(recentFile, `
      CREATE TABLE IF NOT EXISTS results(${COLUMNS}, session TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS recalls(seq INTEGER PRIMARY KEY, id TEXT NOT NULL, at INTEGER NOT NULL, main INTEGER NOT NULL,
        find TEXT, exclude TEXT, lines TEXT, hits INTEGER NOT NULL, returned INTEGER NOT NULL, limited INTEGER NOT NULL, empty INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS recalls_id ON recalls(id);`);
    this.summary = new Database(summaryFile, `CREATE TABLE IF NOT EXISTS results(${COLUMNS});`);
  }

  saved(r: SavedResult, now = Date.now()): void {
    this.attempt(() => this.recent.run(
      'INSERT INTO results(id, at, engine, model, kind, chars, tokens, shown_chars, shown, session) VALUES(?,?,?,?,?,?,?,?,?,?)',
      r.id, now, r.engine, r.model ?? null, r.kind, r.chars, r.tokens, r.shownChars, r.shown, r.sessionId));
  }

  /** 主会话在这份结果上已取回多少 Token */
  usedTokens(id: string): number {
    const stored = this.attempt(() => Number(this.recent.all('SELECT used FROM results WHERE id=?', id)[0]?.used ?? 0)) ?? 0;
    return Math.max(stored, this.used.get(id) ?? 0);
  }

  recalled(e: RecallEntry, now = Date.now()): void {
    const spent = e.main ? e.returned : 0;
    this.used.set(e.id, this.usedTokens(e.id) + spent);
    this.attempt(() => this.transaction(this.recent, () => {
      this.recent.run('INSERT INTO recalls(id, at, main, find, exclude, lines, hits, returned, limited, empty) VALUES(?,?,?,?,?,?,?,?,?,?)',
        e.id, now, +e.main, e.find, e.exclude, e.lines, e.hits, e.returned, +e.limited, +e.empty);
      this.recent.run(`UPDATE results SET recalls=recalls+1, finds=finds+?, excludes=excludes+?, ranges=ranges+?, hits=hits+?,
        returned=returned+?, limited=limited+?, empty=empty+?, used=used+? WHERE id=?`,
        +(e.find !== null), +(e.exclude !== null), +(e.lines !== null), e.hits, e.returned, +e.limited, +e.empty, spent, e.id);
    }));
  }

  /** 早于 before、还没清理的记录；是否清理由调用方核对全文后决定 */
  older(before: number): { id: string; sessionId: string }[] {
    return (this.attempt(() => this.recent.all("SELECT id, session FROM results WHERE at<? AND session<>''", before)) ?? [])
      .map(row => ({ id: String(row.id), sessionId: String(row.session) }));
  }

  /** 全文已删：查询词立即删，数量转进长期库；转不进去就留到下次 */
  retire(which: { ids: string[] } | { session: string }): void {
    const [filter, value] = 'ids' in which ? ['id IN (SELECT value FROM json_each(?))', JSON.stringify(which.ids)]
      : ['session=?', which.session];
    this.attempt(() => this.recent.run(`DELETE FROM recalls WHERE id IN (SELECT id FROM results WHERE ${filter})`, value));
    this.attempt(() => {
      // 会话编号不必等长期库
      this.recent.run(`UPDATE results SET session='' WHERE ${filter}`, value);
    });
    if ('ids' in which) for (const id of which.ids) this.used.delete(id);
    this.attempt(() => {
      const rows = this.recent.all(`SELECT ${KEPT} FROM results WHERE session=''`);
      if (!rows.length) return;
      const marks = KEPT.split(', ').map(() => '?').join(',');
      this.transaction(this.summary, () => {
        for (const row of rows) this.summary.run(`INSERT OR IGNORE INTO results(${KEPT}) VALUES(${marks})`, ...Object.values(row));
      });
      this.transaction(this.recent, () => {
        for (const row of rows) this.recent.run('DELETE FROM results WHERE id=?', row.id!);
      });
    });
  }

  expire(now = Date.now()): void {
    this.attempt(() => this.summary.run('DELETE FROM results WHERE at<?', now - SUMMARY_DAYS * DAY));
  }

  read(days: number, now = Date.now()): ToolResultStats {
    const since = now - days * DAY;
    const rows = new Map<string, Record<string, number | string | null>>();
    for (const db of [this.summary, this.recent]) {
      for (const row of this.attempt(() => db.all(`SELECT ${KEPT} FROM results WHERE at>=?`, since)) ?? []) rows.set(String(row.id), row);
    }
    const group = (name: string): StatsGroup => ({ name, results: 0, tokens: 0, shown: 0, recalled: 0, recalls: 0,
      finds: 0, excludes: 0, ranges: 0, returned: 0, limited: 0, empty: 0 });
    const total = group('全部'), engines = new Map<string, StatsGroup>(), kinds = new Map<string, StatsGroup>();
    const of = (groups: Map<string, StatsGroup>, name: string) => {
      if (!groups.has(name)) groups.set(name, group(name));
      return groups.get(name)!;
    };
    for (const row of rows.values()) for (const g of [total, of(engines, String(row.engine)), of(kinds, String(row.kind))]) {
      g.results++;
      if (row.recalls) g.recalled++;
      for (const key of ['tokens', 'shown', 'recalls', 'finds', 'excludes', 'ranges', 'returned', 'limited', 'empty'] as const) g[key] += Number(row[key]);
    }
    const sorted = (groups: Map<string, StatsGroup>) => [...groups.values()].sort((a, b) => b.results - a.results);
    return { days, total, engines: sorted(engines), kinds: sorted(kinds) };
  }

  close(): void {
    this.recent.close();
    this.summary.close();
  }

  private transaction(db: Database, work: () => void): void {
    db.open().exec('BEGIN IMMEDIATE');
    try {
      work();
      db.open().exec('COMMIT');
    } catch (error) {
      try { db.open().exec('ROLLBACK'); } catch { /* 已自动回滚 */ }
      throw error;
    }
  }

  /** 统计失败不影响截短和回查，只提醒一次 */
  private attempt<T>(work: () => T): T | undefined {
    try {
      return work();
    } catch (error) {
      if (!this.warned) console.warn('[tool-results] 统计写入失败，截短和回查不受影响：', error instanceof Error ? error.message : '未知错误');
      this.warned = true;
      return undefined;
    }
  }
}
