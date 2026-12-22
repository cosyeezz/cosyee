import { copyFileSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { FixtureStore } from './contract.js';

const sqlite: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
const managed = /^blob-[a-f0-9-]{36}$/;
const fresh = () => join(mkdtempSync(join(tmpdir(), 'cosyee-storage-')), 'fixture.sqlite');
const files = new WeakMap<object, { file: string; scope: FixtureStore['scope'] }>();

// Only opaque handles created here can reopen a fixture. No application path parameter.
export class Storage implements FixtureStore {
  private readonly db: DatabaseSync;
  private depth = 0;

  constructor(readonly scope: FixtureStore['scope'], handle?: object) {
    const source = handle ? files.get(handle) : { file: fresh(), scope };
    if (!source || source.scope !== scope) throw Error('unknown fixture');
    const { file } = source;
    files.set(this, source);
    this.db = new sqlite.DatabaseSync(file);
    try {
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL');
      if (!handle) this.db.exec(`CREATE TABLE projections(key TEXT PRIMARY KEY, value TEXT NOT NULL, revision INTEGER NOT NULL);
        PRAGMA user_version=1`);
    } catch (e) { this.close(); throw e; }
  }

  connect() { return new Storage(this.scope, this); }
  close() { this.db.close(); }
  sql(query: string) { return this.db.prepare(query); }

  committed<T>(work: () => T): T {
    if (this.depth) throw Error('requires standalone transaction');
    return this.transaction(work);
  }

  transaction<T>(work: () => T): T {
    const nested = this.depth > 0, point = `fixture_${this.depth}`;
    this.db.exec(nested ? `SAVEPOINT ${point}` : 'BEGIN IMMEDIATE');
    this.depth++;
    try {
      const result = work();
      if (result instanceof Promise) throw Error('synchronous transaction required');
      this.db.exec(nested ? `RELEASE ${point}` : 'COMMIT');
      return result;
    } catch (e) {
      this.db.exec(nested ? `ROLLBACK TO ${point}; RELEASE ${point}` : 'ROLLBACK');
      throw e;
    } finally { this.depth--; }
  }

  put(key: string, value: string, expected: number) {
    const result = expected === 0
      ? this.sql('INSERT OR IGNORE INTO projections VALUES(?,?,1)').run(key, value)
      : this.sql('UPDATE projections SET value=?, revision=revision+1 WHERE key=? AND revision=?').run(value, key, expected);
    if (!result.changes) throw Error('revision conflict');
    return expected + 1;
  }

  migrate(from: 1 | 2, to: 1 | 2, checkpoint?: () => void) {
    this.transaction(() => {
      if (this.sql('PRAGMA user_version').get()?.user_version !== from) throw Error('version conflict');
      if (from === to) return;
      if (to === 2) {
        this.db.exec('CREATE TABLE file_refs(file_id TEXT NOT NULL, owner TEXT NOT NULL, PRIMARY KEY(file_id,owner))');
      } else {
        if (this.sql('SELECT 1 FROM file_refs LIMIT 1').get()) throw Error('live references');
        this.db.exec('DROP TABLE file_refs');
      }
      checkpoint?.();
      this.db.exec(to === 2 ? 'PRAGMA user_version=2' : 'PRAGMA user_version=1');
    });
  }

  private path(id: string) {
    if (!managed.test(id)) throw Error('invalid file id');
    return join(dirname(files.get(this)!.file), id);
  }

  createFile(owner: string, data: Uint8Array) {
    if (this.depth) throw Error('file creation requires no active transaction');
    const id = `blob-${randomUUID()}`, path = this.path(id);
    writeFileSync(path, data, { flag: 'wx' });
    try {
      this.sql('INSERT INTO file_refs VALUES(?,?)').run(id, owner);
      return id;
    } catch (e) { unlinkSync(path); throw e; }
  }

  readFile(fileId: string) {
    const path = this.path(fileId);
    if (!this.sql('SELECT 1 FROM file_refs WHERE file_id=? LIMIT 1').get(fileId)) throw Error('unknown file');
    return readFileSync(path);
  }

  retain(fileId: string, owner: string) {
    if (managed.test(fileId)) {
      // A released id cannot be resurrected between commit and unlink.
      if (!this.sql(`INSERT INTO file_refs SELECT ?,? WHERE EXISTS(SELECT 1 FROM file_refs WHERE file_id=?)
        ON CONFLICT DO UPDATE SET owner=excluded.owner`).run(fileId, owner, fileId).changes) throw Error('unknown file');
    } else this.sql('INSERT OR IGNORE INTO file_refs VALUES(?,?)').run(fileId, owner);
  }

  release(fileId: string, owner: string) {
    if (managed.test(fileId) && this.depth) throw Error('file release requires no active transaction');
    const last = this.transaction(() => {
      const removed = this.sql('DELETE FROM file_refs WHERE file_id=? AND owner=?').run(fileId, owner);
      return !!removed.changes && !this.sql('SELECT 1 FROM file_refs WHERE file_id=? LIMIT 1').get(fileId);
    });
    if (last && managed.test(fileId)) unlinkSync(this.path(fileId));
    return last;
  }

  // VACUUM INTO includes committed WAL pages. Restore never overwrites the source.
  backup(): () => Storage {
    const snapshot = fresh();
    if (this.depth) throw Error('backup requires committed state');
    const lock = this.connect();
    try {
      lock.transaction(() => {
        this.sql('VACUUM INTO ?').run(snapshot);
        if (this.sql('PRAGMA user_version').get()?.user_version === 2) {
          for (const row of this.sql('SELECT DISTINCT file_id FROM file_refs').iterate()) {
            const id = String(row.file_id);
            if (managed.test(id)) copyFileSync(this.path(id), join(dirname(snapshot), id));
          }
        }
      });
    } finally { lock.close(); }
    return () => {
      const file = fresh(), handle = {};
      copyFileSync(snapshot, file);
      for (const id of readdirSync(dirname(snapshot))) {
        if (managed.test(id)) copyFileSync(join(dirname(snapshot), id), join(dirname(file), id));
      }
      files.set(handle, { file, scope: this.scope });
      return new Storage(this.scope, handle);
    };
  }
}

// Fixture writer election is explicit. No clock expiry or automatic takeover.
// Use a dedicated connection. SQLite serializes election and the complete write.
export function fixtureWriter(store: Storage) {
  const owner = randomUUID();
  store.sql('CREATE TABLE IF NOT EXISTS fixture_writer(slot INTEGER PRIMARY KEY, owner TEXT)').run();
  return {
    acquire() {
      return !!store.sql('INSERT OR IGNORE INTO fixture_writer VALUES(1,?)').run(owner).changes;
    },
    write<T>(work: () => T) {
      if (Object.prototype.toString.call(work) === '[object AsyncFunction]')
        throw Error('synchronous writer required');
      return store.committed(() => {
        const check = () => {
          if (store.sql('SELECT owner FROM fixture_writer WHERE slot=1').get()?.owner !== owner)
            throw Error('not the writer');
        };
        check();
        const result = work();
        check();
        return result;
      });
    },
    release() {
      return !!store.sql('DELETE FROM fixture_writer WHERE slot=1 AND owner=?').run(owner).changes;
    },
  };
}
