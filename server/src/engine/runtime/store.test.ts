import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Store, type RecordData } from './store.js';

const record: RecordData = {
  sessionId: 's', account: { machine: 'local', type: 'test', accountId: 'a' },
  cwd: tmpdir(), model: 'm', kind: 'chat', createdAt: 1, lastActiveAt: 1, revision: 0,
};

type RawDb = {
  exec(sql: string): void;
  prepare(sql: string): { get(...args: unknown[]): Record<string, unknown> | undefined };
};

function raw(store: Store) { return (store as unknown as { db: RawDb }).db; }
function depth(store: Store) { return (store as unknown as { depth: number }).depth; }
function version(store: Store) {
  return String(raw(store).prepare('SELECT version FROM sessions WHERE id=?').get('s')?.version);
}

async function persisted(test: (store: Store) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'engine-store-'));
  const store = new Store(join(root, 'test.sqlite'));
  try { await test(store); }
  finally { store.close(); await rm(root, { force: true, recursive: true }); }
}

it('打开缺少新索引的旧 schema 数据库时自动补建索引并保留数据', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-store-legacy-'));
  const file = join(root, 'legacy.sqlite');
  try {
    const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const old = new sqlite.DatabaseSync(file);
    old.exec(`
      CREATE TABLE sessions(id TEXT PRIMARY KEY, data TEXT NOT NULL, version TEXT NOT NULL);
      CREATE TABLE inputs(s TEXT, id TEXT, item TEXT, PRIMARY KEY(s,id));
      CREATE INDEX pending ON inputs(s) WHERE item IS NOT NULL;
      CREATE TABLE turns(s TEXT, id TEXT, data TEXT, anchor TEXT, PRIMARY KEY(s,id));
      CREATE INDEX ordered_turns ON turns(s);
      CREATE TABLE frames(s TEXT, t TEXT, n INTEGER, data TEXT, PRIMARY KEY(s,n));
      CREATE INDEX turn_frames ON frames(s,t,n);
      CREATE TABLE locations(s TEXT, id TEXT, n INTEGER, PRIMARY KEY(s,id));
      CREATE TABLE usages(s TEXT, id TEXT, t TEXT, data TEXT, PRIMARY KEY(s,id));
    `);
    old.prepare('INSERT INTO usages VALUES(?,?,?,?)').run('s', 'req-old', 'turn-old',
      JSON.stringify({ requestId: 'req-old', at: 1, scope: 'main', input: 1, output: 1, cacheRead: null, cacheWrite: null }));
    const save = old.prepare('INSERT INTO sessions VALUES(?,?,?)');
    for (const sessionId of ['s', 'done', 'mixed']) {
      save.run(sessionId, JSON.stringify({ ...record, sessionId }), 'old');
    }
    old.exec(`INSERT INTO turns VALUES
      ('s','earlier','{}',NULL),('s','latest','{}',NULL),
      ('done','finished','{"endedAt":2}',NULL),
      ('mixed','unfinished','{}',NULL),('mixed','last','{"endedAt":3,"outcome":"interrupted"}',NULL)`);
    old.close();
    const store = new Store(file);
    try {
      expect(raw(store).prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='turn_usages'").get()?.name)
        .toBe('turn_usages');
      expect(raw(store).prepare('SELECT t FROM usages WHERE s=? AND id=?').get('s', 'req-old')?.t).toBe('turn-old');
      expect([...store.inflight()]).toEqual([{ sessionId: 's', turnId: 'latest', tool: false }]);
      store.finishInflight('s', 'latest');
      store.writeStop('s', { opaque: [1] }, 10);
      store.writeStop('s', { opaque: [2] }, 20);
    } finally { store.close(); }
    const reopened = new Store(file);
    try {
      expect(reopened.readStop('s')).toEqual({ opaque: [2] });
      expect(raw(reopened).prepare('SELECT updated_at FROM stops').get()?.updated_at).toBe(20);
      expect([...reopened.inflight()]).toEqual([]);
    } finally { reopened.close(); }
  } finally { await rm(root, { force: true, recursive: true }); }
});

it('删除会话和 stop 共用事务，最后一步失败时一并回滚', () => {
  const store = new Store(':memory:');
  try {
    store.save(record);
    store.start('s', { turnId: 't', messageIds: [], startedBy: 'engine', startedAt: 1 });
    store.writeStop('s', { data: 1 }, 1);
    store.writeStop('other', { data: 2 }, 2);
    raw(store).exec(`CREATE TRIGGER fail_remove BEFORE DELETE ON sessions
      BEGIN SELECT RAISE(ABORT, 'remove failure'); END`);
    expect(() => store.remove('s')).toThrow(/remove failure/);
    expect(store.readStop('s')).toEqual({ data: 1 });
    expect(store.hasInflight('s', 't')).toBe(true);
    expect(store.get('s')).toEqual(record);
    raw(store).exec('DROP TRIGGER fail_remove');
    store.remove('s');
    expect(store.readStop('s')).toBeUndefined();
    expect(store.hasInflight('s', 't')).toBe(false);
    expect(store.get('s')).toBeUndefined();
    expect(store.readStop('other')).toEqual({ data: 2 });
  } finally { store.close(); }
});

it('usage 中途失败时不会留下半条用量或版本变更', async () => {
  await persisted(async (store) => {
    store.save(record);
    const before = version(store);
    raw(store).exec(`CREATE TRIGGER fail_usage BEFORE UPDATE OF version ON sessions
      WHEN NEW.id='s' BEGIN SELECT RAISE(ABORT, 'usage failure'); END`);
    expect(() => store.usage('s', 'turn-1', {
      requestId: 'req-1', at: 1, scope: 'main', input: 1, output: 1, cacheRead: null, cacheWrite: null,
    })).toThrow(/usage failure/);
    expect(Number(raw(store).prepare('SELECT count(*) AS n FROM usages WHERE s=?').get('s')?.n)).toBe(0);
    expect(version(store)).toBe(before);
  });
});

it('frame 写定位中途失败时整帧和已写定位一起回滚', async () => {
  await persisted(async (store) => {
    store.save(record);
    const before = version(store);
    raw(store).exec(`CREATE TRIGGER fail_location BEFORE INSERT ON locations
      WHEN NEW.s='s' AND NEW.id='highlight' BEGIN SELECT RAISE(ABORT, 'frame failure'); END`);
    expect(() => store.frame(record, 'turn-1', {
      type: 'assistant', uuid: 'frame-2',
      message: { content: [{ type: 'tool_use', id: 'highlight' }] },
    }, 10)).toThrow(/frame failure/);
    expect(Number(raw(store).prepare('SELECT count(*) AS n FROM frames WHERE s=?').get('s')?.n)).toBe(0);
    expect(Number(raw(store).prepare('SELECT count(*) AS n FROM locations WHERE s=?').get('s')?.n)).toBe(0);
    expect(version(store)).toBe(before);
    raw(store).exec('DROP TRIGGER fail_location');
    store.frame(record, 'turn-1', { type: 'user', uuid: 'ok', message: { role: 'user', content: 'ok' } }, 11);
    expect(store.page('s', {}).entries).toHaveLength(1);
  });
});

it('messageMetas 按 500 分块取回超过 500 个 ID 的全部元数据', async () => {
  await persisted(async (store) => {
    store.save(record);
    store.transaction(() => {
      for (let i = 0; i < 501; i++) {
        store.frame(record, 'turn-1', {
          type: 'user', uuid: `m-${i}`, meta: { index: i },
          message: { role: 'user', content: `m-${i}` },
        }, i + 1);
      }
    });
    const ids = Array.from({ length: 501 }, (_, i) => `m-${i}`);
    const metas = store.messageMetas('s', [...ids, 'm-0', 'missing']);
    expect(metas.size).toBe(501);
    expect(metas.get('m-0')).toEqual({ index: 0 });
    expect(metas.get('m-499')).toEqual({ index: 499 });
    expect(metas.get('m-500')).toEqual({ index: 500 });
    expect(metas.has('missing')).toBe(false);
  });
});

it('嵌套事务内层失败后深度复位外层可继续提交，外层失败回滚内层写入', async () => {
  await persisted(async (store) => {
    store.save(record);
    const usage = (requestId: string) => ({
      requestId, at: 1, scope: 'main' as const, input: 1, output: 1, cacheRead: null, cacheWrite: null,
    });
    const has = (requestId: string) =>
      !!raw(store).prepare('SELECT 1 AS n FROM usages WHERE s=? AND id=?').get('s', requestId);
    expect(depth(store)).toBe(0);
    expect(() => store.transaction(() => {
      expect(depth(store)).toBe(1);
      store.usage('s', 'turn-1', usage('outer-before'));
      try {
        store.transaction(() => {
          expect(depth(store)).toBe(2);
          store.usage('s', 'turn-1', usage('inner-fail'));
          throw new Error('inner fail');
        });
      } catch {}
      expect(depth(store)).toBe(1);
      store.usage('s', 'turn-1', usage('outer-after'));
    })).not.toThrow();
    expect(depth(store)).toBe(0);
    expect(has('outer-before')).toBe(true);
    expect(has('inner-fail')).toBe(false);
    expect(has('outer-after')).toBe(true);
    store.transaction(() => store.usage('s', 'turn-1', usage('root-after-inner')));
    expect(has('root-after-inner')).toBe(true);

    expect(() => store.transaction(() => {
      store.usage('s', 'turn-1', usage('outer-fail'));
      store.transaction(() => store.usage('s', 'turn-1', usage('inner-committed')));
      throw new Error('outer fail');
    })).toThrow('outer fail');
    expect(has('outer-fail')).toBe(false);
    expect(has('inner-committed')).toBe(false);
    expect(depth(store)).toBe(0);
    store.transaction(() => store.usage('s', 'turn-1', usage('root-after-outer')));
    expect(has('root-after-outer')).toBe(true);
    expect(depth(store)).toBe(0);
  });
});

it('fork 与 rewind 写 usage 失败时与回合、帧和定位一起回滚', async () => {
  await persisted(async (store) => {
    store.save(record);
    const usage = (requestId: string) => ({
      requestId, at: 1, scope: 'main' as const, input: 1, output: 1, cacheRead: null, cacheWrite: null,
    });
    store.start('s', { turnId: 't1', messageIds: ['m1'], startedBy: 'message', startedAt: 1 });
    store.user(record, 't1', { messageId: 'm1', content: [{ type: 'text', text: 'm1' }], mode: 'queue', at: 1 }, 'start');
    store.start('s', { turnId: 't2', messageIds: ['m2'], startedBy: 'message', startedAt: 2 });
    store.user(record, 't2', { messageId: 'm2', content: [{ type: 'text', text: 'm2' }], mode: 'queue', at: 2 }, 'start');
    store.usage('s', 't1', usage('req-1'));
    store.usage('s', 't2', usage('req-2'));
    const { row } = store.point('s', 'm2');
    const count = (table: string, s: string) =>
      Number(raw(store).prepare(`SELECT count(*) AS n FROM ${table} WHERE s=?`).get(s)?.n);

    raw(store).exec(`CREATE TRIGGER fail_fork_usage BEFORE INSERT ON usages
      WHEN NEW.s='fork' BEGIN SELECT RAISE(ABORT, 'fork usage failure'); END`);
    expect(() => store.branch('s', row, 'fork')).toThrow(/fork usage failure/);
    for (const table of ['turns', 'frames', 'locations', 'usages']) expect(count(table, 'fork')).toBe(0);
    raw(store).exec('DROP TRIGGER fail_fork_usage');

    raw(store).exec(`CREATE TRIGGER fail_rewind_usage BEFORE DELETE ON usages
      WHEN OLD.s='s' BEGIN SELECT RAISE(ABORT, 'rewind usage failure'); END`);
    expect(() => store.branch('s', row)).toThrow(/rewind usage failure/);
    raw(store).exec('DROP TRIGGER fail_rewind_usage');
    expect(count('turns', 's')).toBe(2);
    expect(count('frames', 's')).toBe(2);
    expect(count('locations', 's')).toBe(2);
    expect(count('usages', 's')).toBe(2);
  });
});
