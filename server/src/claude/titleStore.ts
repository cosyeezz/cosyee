import { createRequire } from 'node:module';
import { pathKey } from '../paths.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

export type TitleState = 'pending' | 'generated' | 'manual';
export interface TitleRow {
  id: string;
  cwd: string;
  state: TitleState;
  title: string;
  prompt: string;
  sync: number;
  attempts: number;
  due: number;
}

// Keep the first message only until completion. The title itself is authoritative,
// even while the transcript mirror is offline.
export class TitleStore {
  private readonly db: InstanceType<typeof DatabaseSync>;

  constructor(file = ':memory:') {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA busy_timeout=2000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS titles (
        workspace TEXT, id TEXT, cwd TEXT, state TEXT CHECK(state IN ('pending','generated','manual')),
        title TEXT, prompt TEXT, sync INTEGER, attempts INTEGER DEFAULT 0, due INTEGER DEFAULT 0,
        PRIMARY KEY(workspace,id)
      );
      CREATE INDEX IF NOT EXISTS title_jobs ON titles(due) WHERE state='pending' OR sync=1;
      CREATE INDEX IF NOT EXISTS title_ids ON titles(id);
    `);
  }

  get(id: string, cwd?: string): TitleRow | undefined {
    const row = cwd
      ? this.db.prepare('SELECT * FROM titles WHERE workspace=? AND id=?').get(pathKey(cwd), id)
      : this.db.prepare('SELECT * FROM titles WHERE id=?').get(id);
    return row as unknown as TitleRow | undefined;
  }

  workspaceTitles(cwd: string) {
    const titles = new Map<string, string>();
    for (const row of this.db.prepare('SELECT id,title FROM titles WHERE workspace=?').iterate(pathKey(cwd))) {
      titles.set(String(row.id), String(row.title));
    }
    return titles;
  }

  // List rendering must not load a whole pending prompt (possibly a long paste).
  lookup(id: string, cwd?: string): string | undefined {
    const row = cwd
      ? this.db.prepare('SELECT title FROM titles WHERE workspace=? AND id=?').get(pathKey(cwd), id)
      : this.db.prepare('SELECT title FROM titles WHERE id=?').get(id);
    return row?.title as string | undefined;
  }

  pinTitles(pins: readonly { id: string; cwd: string }[]) {
    const rows = this.db.prepare(`SELECT t.id,t.title FROM json_each(?) p JOIN titles t
      ON t.workspace=json_extract(p.value,'$[0]') AND t.id=json_extract(p.value,'$[1]')`)
      .all(JSON.stringify(pins.map(p => [pathKey(p.cwd), p.id])));
    return new Map(rows.map(row => [String(row.id), String(row.title)]));
  }

  seed(id: string, cwd: string, prompt: string, state: TitleState = 'pending', title = '') {
    this.db.prepare('INSERT OR IGNORE INTO titles(workspace,id,cwd,state,title,prompt,sync) VALUES(?,?,?,?,?,?,0)')
      .run(pathKey(cwd), id, cwd, state, title, state === 'pending' ? prompt : '');
  }

  save(id: string, cwd: string, title: string, state: 'manual' | 'generated'): boolean {
    const result = this.db.prepare(`INSERT INTO titles(workspace,id,cwd,state,title,prompt,sync)
      VALUES(?,?,?,?,?,'',1) ON CONFLICT(workspace,id) DO UPDATE SET
      state=excluded.state,title=excluded.title,prompt='',sync=1,attempts=0,due=0
      WHERE excluded.state='manual' OR titles.state='pending'`).run(pathKey(cwd), id, cwd, state, title);
    return !!result.changes;
  }

  jobs(limit: number, enabled: boolean) {
    return this.db.prepare(`SELECT * FROM titles WHERE (state='pending' OR sync=1)
      AND (sync=1 OR ?=1) AND due<=? ORDER BY due LIMIT ?`).all(Number(enabled), Date.now(), limit) as unknown as TitleRow[];
  }

  finish(row: TitleRow, success: boolean) {
    const delay = Math.min(6 * 3600_000, 30_000 * 2 ** Math.min(row.attempts, 10));
    this.db.prepare(`UPDATE titles SET sync=?,attempts=?,due=?
      WHERE workspace=? AND id=? AND state=? AND title=?`).run(
      success ? 0 : row.sync, success ? 0 : row.attempts + 1, success ? 0 : Date.now() + delay,
      pathKey(row.cwd), row.id, row.state, row.title);
  }

  close() { this.db.close(); }
}
