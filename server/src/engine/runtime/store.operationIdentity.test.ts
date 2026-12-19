import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { EngineQueueItem } from '@cosyee/shared';
import { expect, it } from 'vitest';
import { Store, type OperationIdentity, type RecordData } from './store.js';

const record: RecordData = {
  sessionId: 's', account: { machine: 'local', type: 'test', accountId: 'a' },
  cwd: tmpdir(), model: 'm', kind: 'chat', createdAt: 1, lastActiveAt: 1, revision: 0,
};
const a = { state: 'waiting', extra: { token: '用户字段', identity: ['原件', 1] } };
const b = { ...a, state: 'compacting' };
const original = '  ' + JSON.stringify({ original: a, target: { model: 'M' } }) + '\n';
const next = original.replace('"M"', '"m"');
const head: EngineQueueItem = {
  messageId: 'z', content: [{ type: 'text', text: '同文' }], mode: 'queue', at: 1, state: 'pending',
};
const held: EngineQueueItem = { ...head, state: 'held', heldReason: 'restart' };
const middle = { ...head, messageId: 'b' };
const tail = { ...head, messageId: 'a' };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function temporaryFile() {
  // 每个文件的独立目录由 server 测试夹具创建和清理。
  const dir = realpathSync(process.env.COSYEE_HOME!);
  expect(dirname(dir)).toBe(realpathSync(tmpdir()));
  expect(basename(dir)).toMatch(/^cosyee-/);
  return join(dir, `cosyee-identity-${randomUUID()}.sqlite`);
}

function usingStore<T>(test: (store: Store) => T, file = ':memory:'): T {
  const store = new Store(file);
  try { return test(store); } finally { store.close(); }
}

function twoStores(test: (reader: Store, writer: Store) => void) {
  const file = temporaryFile();
  usingStore(reader => usingStore(writer => test(reader, writer), file), file);
}

function raw(store: Store) { return (store as unknown as { db: DatabaseSync }).db; }

function identities(store: Store) {
  return raw(store).prepare('SELECT kind,session_id AS sessionId,token FROM journal_identity ORDER BY kind,session_id').all();
}

function written(result: OperationIdentity | false, kind: OperationIdentity['kind'], sessionId = 's') {
  if (result === false) throw new Error('条件写入未命中');
  expect(result).toStrictEqual({ kind, sessionId, token: expect.stringMatching(uuid) });
  return result;
}

function usingSqlite<T>(file: string, test: (db: DatabaseSync) => T): T {
  const sqlite: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
  const db = new sqlite.DatabaseSync(file);
  try { return test(db); } finally { db.close(); }
}

function legacyFile(ids = ['s']) {
  const file = temporaryFile();
  usingSqlite(file, db => {
    db.exec(`
      CREATE TABLE sessions(id TEXT PRIMARY KEY, data TEXT NOT NULL, version TEXT NOT NULL);
      CREATE TABLE stops(session_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE quota_journals(
        s TEXT PRIMARY KEY NOT NULL, data TEXT, quarantine TEXT, CHECK(data IS NOT NULL OR quarantine IS NOT NULL)
      );
      CREATE TABLE inputs(s TEXT, id TEXT, item TEXT, PRIMARY KEY(s,id));
    `);
    for (const sessionId of ids) {
      db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(sessionId, JSON.stringify({ ...record, sessionId }), 'legacy');
      db.prepare('INSERT INTO stops VALUES(?,?,?)').run(sessionId, JSON.stringify(a), 1);
      db.prepare('INSERT INTO quota_journals(s,data) VALUES(?,?)').run(sessionId, original);
    }
    db.prepare('INSERT INTO inputs VALUES(?,?,?)').run('s', head.messageId, JSON.stringify(head));
  });
  return file;
}

function positions(db: DatabaseSync) {
  return db.prepare('SELECT rowid,id FROM inputs WHERE s=? ORDER BY rowid').all('s');
}

// 只演练父版的 SQL，不加载另一份 Store。已有行同值覆盖，另一会话走插入分支。
function parentRoundTrip(db: DatabaseSync) {
  expect(db.prepare('SELECT data FROM sessions WHERE id=?').get('s')).toEqual({ data: JSON.stringify(record) });
  expect(db.prepare('SELECT data FROM stops WHERE session_id=?').get('s')).toEqual({ data: JSON.stringify(b) });
  expect(db.prepare('SELECT data,quarantine FROM quota_journals WHERE s=?').get('s'))
    .toEqual({ data: next, quarantine: null });
  expect(db.prepare('SELECT item FROM inputs WHERE s=? AND item IS NOT NULL ORDER BY rowid').all('s'))
    .toEqual([head, middle].map(item => ({ item: JSON.stringify(item) })));
  const stop = db.prepare(`INSERT INTO stops VALUES(?,?,?) ON CONFLICT(session_id) DO UPDATE SET
    data=excluded.data, updated_at=excluded.updated_at`);
  const quota = db.prepare(`INSERT INTO quota_journals(s,data) SELECT id,? FROM sessions WHERE id=?
    ON CONFLICT(s) DO UPDATE SET data=excluded.data,
      quarantine=CASE WHEN quarantine IS NOT NULL THEN ? END`);
  for (const id of ['s', 'other']) {
    expect(stop.run(id, JSON.stringify(b), 2).changes).toBe(1);
    expect(quota.run(next, id, randomUUID()).changes).toBe(1);
  }
  db.prepare('INSERT INTO inputs VALUES(?,?,?)').run('s', tail.messageId, JSON.stringify(tail));
  const before = positions(db);
  expect(db.prepare('UPDATE inputs SET item=? WHERE s=? AND id=? AND item=?')
    .run(JSON.stringify(held), 's', head.messageId, JSON.stringify(head)).changes).toBe(1);
  expect(positions(db)).toEqual(before);
  return before;
}

it('旧库迁移重开后兼容父版位置写入和原位暂扣，同值回写使新版身份失效', () => {
  const file = legacyFile();
  usingStore(store => {
    expect(store.get('s')).toEqual(record);
    expect(store.readStop('s')).toEqual(a);
    expect(store.readQuotaState('s')).toStrictEqual({ value: original, quarantine: undefined });
    expect(store.pending('s')).toEqual([head]);
    expect(identities(store)).toEqual([]);
  }, file);
  const before = usingStore(store => {
    store.save({ ...record, sessionId: 'other' });
    const stop = written(store.writeStop('s', b, 2, store.readStopRow('s')!.identity), 'stop');
    const quota = written(store.writeQuotaJournal('s', next, store.readQuotaRow('s')!.identity), 'quota');
    store.enqueue('s', middle);
    return { stop, quota, rows: positions(raw(store)) };
  }, file);
  const rows = usingSqlite(file, parentRoundTrip);
  expect(rows.slice(0, 2)).toEqual(before.rows);
  usingStore(store => {
    expect(store.writeStop('s', a, 3, before.stop)).toBe(false);
    expect(store.clearQuotaJournal('s', next, before.quota)).toBe(false);
    for (const sessionId of ['s', 'other']) {
      expect(store.get(sessionId)).toEqual({ ...record, sessionId });
      const stop = written(store.readStopRow(sessionId)!.identity, 'stop', sessionId);
      const quota = written(store.readQuotaRow(sessionId)!.identity, 'quota', sessionId);
      expect(stop.token).not.toBe(before.stop.token);
      expect(quota.token).not.toBe(before.quota.token);
      expect(store.readStop(sessionId)).toEqual(b);
      expect(store.readQuotaState(sessionId)).toStrictEqual({ value: next, quarantine: undefined });
    }
    expect(raw(store).prepare('SELECT updated_at FROM stops ORDER BY session_id').all())
      .toEqual([{ updated_at: 2 }, { updated_at: 2 }]);
    expect(positions(raw(store))).toEqual(rows);
    expect(store.pending('s')).toEqual([held, middle, tail]);
  }, file);
});

it('旧 stop 的 NULL 身份只匹配首次改写，不等于缺行或通配', () => usingStore(store => {
  const old = store.readStopRow('s')!;
  expect(old).toEqual({ data: a, identity: { kind: 'stop', sessionId: 's', token: null } });
  expect([...store.stopRows()]).toEqual([{ sessionId: 's', ...old }]);
  expect(store.writeStop('s', b, 1, null)).toBe(false);
  const current = written(store.writeStop('s', a, 1, old.identity), 'stop');
  expect(store.writeStop('s', b, 1, old.identity)).toBe(false);
  expect(store.deleteStop('s', old.identity)).toBe(false);
  expect(store.readStopRow('s')).toEqual({ data: a, identity: current });
  expect(store.deleteStop('s', current)).toBe(true);
}, legacyFile()));

it('双连接同毫秒 A→B→A 拒绝旧写，返回身份与落库值一致', () => twoStores((reader, writer) => {
  const first = written(writer.writeStop('s', a, 7), 'stop');
  const stale = reader.readStopRow('s')!;
  expect(stale).toEqual({ data: a, identity: first });
  const changed = written(writer.writeStop('s', b, 7, first), 'stop');
  expect(reader.readStopRow('s')).toEqual({ data: b, identity: changed });
  const last = written(writer.writeStop('s', a, 7, changed), 'stop');
  expect(new Set([first.token, changed.token, last.token]).size).toBe(3);
  expect(reader.writeStop('s', b, 7, stale.identity)).toBe(false);
  expect(reader.readStopRow('s')).toEqual({ data: a, identity: last });
  expect(identities(reader)).toEqual([last]);
  expect(raw(reader).prepare('SELECT updated_at FROM stops').get()?.updated_at).toBe(7);
}));

it('删除后旧写不补插，同键重建拒绝旧写和旧删，移除不留身份', () => usingStore(store => {
  store.save(record);
  const old = written(store.writeStop('s', a, 1, null), 'stop');
  expect(store.deleteStop('s', old)).toBe(true);
  expect(store.writeStop('s', a, 1, old)).toBe(false);
  expect(store.readStopRow('s')).toBeUndefined();
  expect(identities(store)).toEqual([]);
  const current = written(store.writeStop('s', a, 1, null), 'stop');
  expect(current.token).not.toBe(old.token);
  expect(store.writeStop('s', b, 1, old)).toBe(false);
  expect(store.deleteStop('s', old)).toBe(false);
  expect(store.readStopRow('s')).toEqual({ data: a, identity: current });
  const quota = written(store.writeQuotaJournal('s', original), 'quota');
  expect(identities(store)).toEqual([quota, current]);
  store.remove('s');
  expect(store.get('s')).toBeUndefined();
  expect(identities(store)).toEqual([]);
}));

it('双连接同读缺行仅首写成功，后写不覆盖也不隔离', () => twoStores((reader, writer) => {
  writer.save(record);
  for (const store of [reader, writer]) {
    expect(store.readStopRow('s')).toBeUndefined();
    expect(store.readQuotaRow('s')).toBeUndefined();
  }
  const stop = written(writer.writeStop('s', a, 1, null), 'stop');
  const quota = written(reader.writeQuotaJournal('s', original, null), 'quota');
  expect(reader.writeStop('s', b, 2, null)).toBe(false);
  expect(writer.writeQuotaJournal('s', next, null)).toBe(false);
  expect(writer.quarantineQuotaSession('s', null)).toBe(false);
  expect(reader.readStopRow('s')).toEqual({ data: a, identity: stop });
  expect(writer.readQuotaRow('s')).toEqual({ value: original, identity: quota });
  expect(identities(reader)).toEqual([quota, stop]);
  expect(() => writer.writeQuotaJournal('missing', next, null))
    .toThrowError(expect.objectContaining({ code: 'SESSION_NOT_FOUND' }));
}));

it('同一 token 错种类或错会话均拒绝，旧 NULL 也不跨槽', () => {
  usingStore(store => {
    const stop = store.readStopRow('s')!.identity;
    const quota = store.readQuotaRow('s')!.identity;
    expect(stop.token).toBeNull();
    expect(quota.token).toBeNull();
    for (const wrong of [quota, store.readStopRow('other')!.identity]) {
      expect(store.writeStop('s', b, 2, wrong)).toBe(false);
      expect(store.deleteStop('s', wrong)).toBe(false);
    }
    for (const wrong of [stop, store.readQuotaRow('other')!.identity]) {
      expect(store.writeQuotaJournal('s', next, wrong)).toBe(false);
      expect(store.quarantineQuotaSession('s', wrong)).toBe(false);
      expect(store.clearQuotaJournal('s', original, wrong)).toBe(false);
    }
    expect(identities(store)).toEqual([]);
    const current = written(store.writeStop('s', b, 2, stop), 'stop');
    expect(store.deleteStop('s', { ...current, kind: 'quota' })).toBe(false);
    expect(store.deleteStop('s', { ...current, sessionId: 'other' })).toBe(false);
    expect(store.deleteStop('s', current)).toBe(true);
    expect(store.clearQuotaJournal('s', original, quota)).toBe(true);
    expect(store.readStop('other')).toEqual(a);
    expect(store.readQuotaState('other')?.value).toBe(original);
  }, legacyFile(['s', 'other']));
});

it('同值写轮换 UUID，重开保留身份且旧投影和序列化仅含业务字段', () => {
  const file = temporaryFile();
  const saved = usingStore(store => {
    store.save(record);
    const first = written(store.writeStop('s', a, 1), 'stop');
    const journal = written(store.writeQuotaJournal('s', original), 'quota');
    const stop = written(store.writeStop('s', a, 1), 'stop');
    const quota = written(store.writeQuotaJournal('s', original), 'quota');
    expect(new Set([first.token, journal.token, stop.token, quota.token]).size).toBe(4);
    return { stop, quota };
  }, file);
  usingStore(store => {
    expect(store.readStopRow('s')).toEqual({ data: a, identity: saved.stop });
    expect([...store.stopRows()]).toEqual([{ sessionId: 's', data: a, identity: saved.stop }]);
    expect(store.readQuotaRow('s')).toEqual({ value: original, identity: saved.quota });
    expect(store.readStop('s')).toStrictEqual(a);
    expect([...store.stops()]).toStrictEqual([{ sessionId: 's', data: a }]);
    expect(store.readQuotaState('s')).toStrictEqual({ value: original, quarantine: undefined });
    expect([...store.quotaSessions()]).toStrictEqual(['s']);
    expect([...store.records()]).toStrictEqual([record]);
    expect(raw(store).prepare('SELECT data FROM stops').get()?.data).toBe(JSON.stringify(a));
    expect(raw(store).prepare('SELECT data FROM quota_journals').get()?.data).toBe(original);
  }, file);
});

it('外层事务失败回滚跨表改写、嵌套删除及两份身份', () => usingStore(store => {
  store.save(record);
  const stop = written(store.writeStop('s', a, 1), 'stop');
  const quota = written(store.writeQuotaJournal('s', original), 'quota');
  expect(() => store.transaction(() => {
    const changed = written(store.writeStop('s', b, 2, stop), 'stop');
    const marked = written(store.quarantineQuotaSession('s', quota), 'quota');
    expect(identities(store)).toEqual([marked, changed]);
    expect(store.readStop('s')).toEqual(b);
    expect(store.readQuotaState('s')?.quarantine).toBeTruthy();
    store.remove('s');
    expect(identities(store)).toEqual([]);
    expect(store.get('s')).toBeUndefined();
    throw new Error('undo identities');
  })).toThrow('undo identities');
  expect(store.get('s')).toEqual(record);
  expect(store.readStopRow('s')).toEqual({ data: a, identity: stop });
  expect(store.readQuotaRow('s')).toEqual({ value: original, identity: quota });
  expect(identities(store)).toEqual([quota, stop]);
  expect(store.clearQuotaJournal('s', original, quota)).toBe(true);
  expect(store.deleteStop('s', stop)).toBe(true);
}));

it('旧 quota 的 NULL 可精确写和清，缺身份、伪造及失效身份不能清同文', () => {
  usingStore(store => {
    const old = store.readQuotaRow('s')!;
    expect(old).toEqual({ value: original, identity: { kind: 'quota', sessionId: 's', token: null } });
    const other = store.readQuotaRow('other')!;
    expect(store.clearQuotaJournal('other', original, other.identity)).toBe(true);
    expect(store.readQuotaRow('other')).toBeUndefined();
    expect(store.writeQuotaJournal('s', next, null)).toBe(false);
    expect(store.clearQuotaJournal('s', original, undefined)).toBe(false);
    const current = written(store.writeQuotaJournal('s', original, old.identity), 'quota');
    for (const stale of [old.identity, { ...current, token: randomUUID() }]) {
      expect(store.writeQuotaJournal('s', next, stale)).toBe(false);
      expect(store.clearQuotaJournal('s', original, stale)).toBe(false);
    }
    expect(store.clearQuotaJournal('s', original.trim(), current)).toBe(false);
    expect(store.readQuotaRow('s')).toEqual({ value: original, identity: current });
    expect(store.clearQuotaJournal('s', original, current)).toBe(true);
    expect(identities(store)).toEqual([]);
  }, legacyFile(['s', 'other']));
});

it('隔离、再隔离、换原件和仅清原件各自换代，旧身份不能凭相同标记解除', () => usingStore(store => {
  store.save(record);
  store.save({ ...record, sessionId: 'other' });
  const neighbor = written(store.quarantineQuotaSession('other', null), 'quota', 'other');
  const other = store.readQuotaRow('other')!;
  expect(other).toEqual({ identity: neighbor, quarantine: expect.stringMatching(uuid) });
  const first = written(store.writeQuotaJournal('s', original), 'quota');
  const marked = written(store.quarantineQuotaSession('s', first), 'quota');
  const one = store.readQuotaRow('s')!;
  expect(one).toEqual({ value: original, quarantine: expect.stringMatching(uuid), identity: marked });
  const again = written(store.quarantineQuotaSession('s', marked), 'quota');
  const two = store.readQuotaRow('s')!;
  expect(two).toEqual({ value: original, quarantine: expect.stringMatching(uuid), identity: again });
  const updated = written(store.writeQuotaJournal('s', next, again), 'quota');
  const both = store.readQuotaRow('s')!;
  expect(both).toEqual({ value: next, quarantine: expect.stringMatching(uuid), identity: updated });
  const mark = both.quarantine!;
  expect(store.releaseQuotaQuarantine('s', mark, updated)).toBe(false);
  expect(store.clearQuotaJournal('s', next, again)).toBe(false);
  expect(store.clearQuotaJournal('s', next, updated)).toBe(true);
  const cleared = written(store.readQuotaRow('s')!.identity, 'quota');
  expect(store.readQuotaRow('s')).toEqual({ quarantine: mark, identity: cleared });
  const tokens = [first, marked, again, updated, cleared, neighbor].map(id => id.token);
  expect(new Set([...tokens, one.quarantine, two.quarantine, mark, other.quarantine]).size).toBe(10);
  expect(store.releaseQuotaQuarantine('s', mark, updated)).toBe(false);
  expect(store.releaseQuotaQuarantine('s', mark, undefined)).toBe(false);
  expect(store.releaseQuotaQuarantine('s', mark, { ...cleared, sessionId: 'other' })).toBe(false);
  expect(store.releaseQuotaQuarantine('s', mark, { ...cleared, kind: 'stop' })).toBe(false);
  expect(store.releaseQuotaQuarantine('s', two.quarantine!, cleared)).toBe(false);
  expect(store.releaseQuotaQuarantine('s', mark, cleared)).toBe(true);
  expect(store.readQuotaRow('s')).toBeUndefined();
  expect(store.readQuotaRow('other')).toEqual(other);
  expect(identities(store)).toEqual([neighbor]);
}));

it('另一连接同文换日志后拒绝过期清理和隔离，删除后不残留也不补插', () => twoStores((reader, writer) => {
  writer.save(record);
  const first = written(writer.writeQuotaJournal('s', original), 'quota');
  const stale = reader.readQuotaRow('s')!;
  expect(stale).toEqual({ value: original, identity: first });
  const current = written(writer.writeQuotaJournal('s', original), 'quota');
  expect(current.token).not.toBe(stale.identity.token);
  expect(reader.clearQuotaJournal('s', stale.value!, stale.identity)).toBe(false);
  expect(reader.quarantineQuotaSession('s', stale.identity)).toBe(false);
  expect(reader.readQuotaRow('s')).toEqual({ value: original, identity: current });
  expect(identities(reader)).toEqual([current]);
  expect(writer.clearQuotaJournal('s', original, current)).toBe(true);
  expect(reader.writeQuotaJournal('s', original, current)).toBe(false);
  expect(reader.quarantineQuotaSession('s', current)).toBe(false);
  expect(reader.readQuotaRow('s')).toBeUndefined();
  expect(identities(reader)).toEqual([]);
}));
