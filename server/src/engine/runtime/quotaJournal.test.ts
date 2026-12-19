import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { Store, type RecordData } from './store.js';

const record: RecordData = {
  sessionId: 's', account: { machine: 'local', type: 'test', accountId: 'a' },
  cwd: tmpdir(), model: 'm', kind: 'chat', createdAt: 1, lastActiveAt: 1, revision: 0,
};
const original = '  ' + JSON.stringify({
  original: {
    account: record.account, native: { kind: 'native', id: 'N', extra: { path: '原件' } },
    config: { model: 'm', effort: 'low' }, extra: { nested: ['\u0000', 'α'] },
  },
  target: { account: 'b', model: 'M' },
}) + '\n';
const next = original.replace('"M"', '"m"');

function raw(store: Store) { return (store as unknown as { db: DatabaseSync }).db; }

function usingStore(test: (store: Store) => void, file = ':memory:') {
  const store = new Store(file);
  try { test(store); } finally { store.close(); }
}

function temporaryFile() {
  // server 测试夹具为每个文件提供独立临时目录并负责清理。
  const dir = realpathSync(process.env.COSYEE_HOME!);
  expect(dirname(dir)).toBe(realpathSync(tmpdir()));
  expect(basename(dir)).toMatch(/^cosyee-/);
  return join(dir, `quota-${randomUUID()}.sqlite`);
}

it('旧库补表不改历史、会话和旧 stop，重开保留原件、单独隔离和两者并存的状态', () => {
  const file = temporaryFile();
  const sqlite: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
  const old = new sqlite.DatabaseSync(file);
  const stop = { kind: 'rate_limit', state: 'compacting', attempts: 1 };
  try {
    old.exec(`
      CREATE TABLE sessions(id TEXT PRIMARY KEY, data TEXT NOT NULL, version TEXT NOT NULL);
      CREATE TABLE stops(session_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
    `);
    old.prepare('INSERT INTO sessions VALUES(?,?,?)').run('s', JSON.stringify(record), 'legacy');
    old.prepare('INSERT INTO stops VALUES(?,?,?)').run('s', JSON.stringify(stop), 1);
  } finally { old.close(); }
  let mark: string;
  usingStore(store => {
    expect([...store.quotaSessions()]).toEqual([]);
    store.save({ ...record, sessionId: 'bad' });
    store.save({ ...record, sessionId: 'only' });
    store.writeQuotaJournal('s', original);
    store.quarantineQuotaSession('only');
    mark = store.readQuotaState('only')!.quarantine!;
    store.writeQuotaJournal('bad', '{"truncated":');
    store.quarantineQuotaSession('bad');
  }, file);
  usingStore(store => {
    expect(store.get('s')).toEqual(record);
    expect(store.page('s', { since: 'legacy' }).unchanged).toBe(true);
    expect(store.readStop('s')).toEqual(stop);
    expect([...store.quotaSessions()]).toEqual(['bad', 'only', 's']);
    expect(store.readQuotaState('s')).toStrictEqual({ value: original, quarantine: undefined });
    expect(store.readQuotaState('only')).toStrictEqual({ value: undefined, quarantine: mark });
    expect(store.readQuotaState('bad')).toEqual({ value: '{"truncated":', quarantine: expect.any(String) });
    expect(store.clearQuotaJournal('bad', '{}', store.readQuotaRow('bad')!.identity)).toBe(false);
    expect(store.releaseQuotaQuarantine('s', mark, store.readQuotaRow('s')!.identity)).toBe(false);
    expect(store.releaseQuotaQuarantine('only', mark, store.readQuotaRow('only')!.identity)).toBe(true);
    expect(store.clearQuotaJournal('s', original, store.readQuotaRow('s')!.identity)).toBe(true);
  }, file);
  usingStore(store => {
    expect([...store.quotaSessions()]).toEqual(['bad']);
    expect(store.readQuotaState('bad')?.value).toBe('{"truncated":');
  }, file);
});

it('未保存、临时和已删除的会话拒绝写原件和隔离，不留孤行', () => usingStore(store => {
  store.save({ ...record, sessionId: 'temporary', ephemeral: true });
  store.save(record);
  store.remove('s');
  for (const id of ['missing', 'temporary', 's']) {
    const missing = expect.objectContaining({ code: 'SESSION_NOT_FOUND' });
    expect(() => store.writeQuotaJournal(id, original)).toThrowError(missing);
    expect(() => store.quarantineQuotaSession(id)).toThrowError(missing);
    expect(store.readQuotaState(id)).toBeUndefined();
  }
  expect([...store.quotaSessions()]).toEqual([]);
}));

it('同键重复写读仅一行，清理精确比较全文，旧回调不删新版或其它会话', () => usingStore(store => {
  for (const sessionId of ['s', 'other']) {
    store.save({ ...record, sessionId });
    store.writeQuotaJournal(sessionId, original);
    store.writeQuotaJournal(sessionId, original);
    expect(store.readQuotaState(sessionId)?.value).toBe(original);
    expect(store.clearQuotaJournal(sessionId, original.trim(), store.readQuotaRow(sessionId)!.identity)).toBe(false);
  }
  expect([...store.quotaSessions()]).toEqual(['other', 's']);
  const originalIdentity = store.readQuotaRow('s')!.identity;
  store.writeQuotaJournal('s', next);
  expect(store.clearQuotaJournal('s', original, originalIdentity)).toBe(false);
  expect(store.readQuotaState('s')?.value).toBe(next);
  expect(store.readQuotaState('other')?.value).toBe(original);
  const nextIdentity = store.readQuotaRow('s')!.identity;
  store.writeQuotaJournal('other', next);
  expect(store.clearQuotaJournal('s', next, nextIdentity)).toBe(true);
  expect(store.clearQuotaJournal('s', next, nextIdentity)).toBe(false);
  expect(store.readQuotaState('s')).toBeUndefined();
  expect(store.readQuotaState('other')?.value).toBe(next);
  expect([...store.quotaSessions()]).toEqual(['other']);
}));

it('清原件不能解隔离，重新隔离或隔离中再写使旧修复确认失效', () => usingStore(store => {
  store.save(record);
  store.quarantineQuotaSession('s');
  const first = store.readQuotaState('s')!.quarantine!;
  expect(first).toBeTruthy();
  store.quarantineQuotaSession('s');
  const second = store.readQuotaState('s')!.quarantine!;
  expect(second).not.toBe(first);
  expect(store.releaseQuotaQuarantine('s', first, store.readQuotaRow('s')!.identity)).toBe(false);
  store.writeQuotaJournal('s', original);
  store.writeQuotaJournal('s', next);
  const latest = store.readQuotaState('s')!.quarantine!;
  const latestIdentity = store.readQuotaRow('s')!.identity;
  expect(latest).toBeTruthy();
  expect(latest).not.toBe(second);
  expect(store.releaseQuotaQuarantine('s', latest, latestIdentity)).toBe(false);
  expect(store.clearQuotaJournal('s', original, latestIdentity)).toBe(false);
  expect(store.readQuotaState('s')).toEqual({ value: next, quarantine: latest });
  expect(store.clearQuotaJournal('s', next, latestIdentity)).toBe(true);
  expect(store.readQuotaState('s')).toStrictEqual({ value: undefined, quarantine: latest });
  const clearedIdentity = store.readQuotaRow('s')!.identity;
  expect(store.releaseQuotaQuarantine('s', second, clearedIdentity)).toBe(false);
  expect(store.releaseQuotaQuarantine('s', latest, clearedIdentity)).toBe(true);
  expect(store.releaseQuotaQuarantine('s', latest, clearedIdentity)).toBe(false);
  expect([...store.quotaSessions()]).toEqual([]);
}));

function checkQuarantineRotation(change: (store: Store) => void, expected: string) {
  usingStore(store => {
    store.save(record);
    store.quarantineQuotaSession('s');
    store.writeQuotaJournal('s', original);
    const before = store.readQuotaState('s')!;
    expect(before).toEqual({ value: original, quarantine: expect.any(String) });

    change(store);
    const current = store.readQuotaState('s')!;
    expect(current).toEqual({ value: expected, quarantine: expect.any(String) });
    expect(current.quarantine).not.toBe(before.quarantine);
    // 先清掉当前原件，旧确认只能因标记过期被拒绝。
    expect(store.clearQuotaJournal('s', expected, store.readQuotaRow('s')!.identity)).toBe(true);
    const clearedIdentity = store.readQuotaRow('s')!.identity;
    expect(store.releaseQuotaQuarantine('s', before.quarantine!, clearedIdentity)).toBe(false);
    expect(store.readQuotaState('s')).toStrictEqual({ value: undefined, quarantine: current.quarantine });
    expect(store.releaseQuotaQuarantine('s', current.quarantine!, clearedIdentity)).toBe(true);
    expect(store.readQuotaState('s')).toBeUndefined();
  }, temporaryFile());
}

it('隔离中用不同原件覆盖已有原件，覆盖前的修复确认失效', () => {
  checkQuarantineRotation(store => store.writeQuotaJournal('s', next), next);
});

it('已有原件时再次隔离，原件不变但上一次的修复确认失效', () => {
  checkQuarantineRotation(store => store.quarantineQuotaSession('s'), original);
});

it('建表 CHECK 约束拒绝原件和隔离标记均为 NULL 的行', () => usingStore(store => {
  store.save(record);
  const insert = raw(store).prepare('INSERT INTO quota_journals(s,data,quarantine) VALUES(?,NULL,NULL)');
  expect(() => insert.run('s')).toThrow(/CHECK constraint failed: data IS NOT NULL OR quarantine IS NOT NULL/);
  expect(store.readQuotaState('s')).toBeUndefined();
}));

it('两个隔离会话原件相同也只清指定会话，单独隔离随删除清理', () => usingStore(store => {
  for (const sessionId of ['s', 'other']) {
    store.save({ ...record, sessionId });
    store.writeQuotaJournal(sessionId, original);
    store.quarantineQuotaSession(sessionId);
  }
  const neighbor = store.readQuotaState('other');
  expect(store.clearQuotaJournal('s', original, store.readQuotaRow('s')!.identity)).toBe(true);
  expect(store.readQuotaState('other')).toEqual(neighbor);
  expect(store.readQuotaState('s')?.quarantine).toBeTruthy();
  store.remove('s');
  expect([...store.quotaSessions()]).toEqual(['other']);
  expect(store.readQuotaState('other')).toEqual(neighbor);
}));

it('同库另一连接只见已提交状态，旧读者不能清掉新原件', () => {
  const file = temporaryFile();
  usingStore(writer => {
    writer.save(record);
    writer.writeQuotaJournal('s', original);
    usingStore(reader => {
      const old = reader.readQuotaState('s')!;
      const oldIdentity = reader.readQuotaRow('s')!.identity;
      writer.transaction(() => {
        writer.writeQuotaJournal('s', next);
        writer.quarantineQuotaSession('s');
        expect(reader.readQuotaState('s')).toEqual(old);
      });
      expect(reader.clearQuotaJournal('s', old.value!, oldIdentity)).toBe(false);
      const committed = reader.readQuotaState('s')!;
      expect(committed).toEqual({ value: next, quarantine: expect.any(String) });
      expect(() => writer.transaction(() => {
        writer.remove('s');
        expect(writer.readQuotaState('s')).toBeUndefined();
        expect(reader.get('s')).toEqual(record);
        expect(reader.readQuotaState('s')).toEqual(committed);
        throw new Error('undo remove');
      })).toThrow('undo remove');
      expect(writer.readQuotaState('s')).toEqual(committed);
      writer.remove('s');
      expect(reader.get('s')).toBeUndefined();
      expect(reader.readQuotaState('s')).toBeUndefined();
    }, file);
  }, file);
});

it('损坏的空串仍是原件，非文本存储报错且仍可扫描、隔离，不回退成缺失', () => usingStore(store => {
  store.save(record);
  store.writeQuotaJournal('s', '');
  expect(store.readQuotaState('s')?.value).toBe('');
  expect(store.clearQuotaJournal('s', '{}', store.readQuotaRow('s')!.identity)).toBe(false);
  raw(store).exec("UPDATE quota_journals SET data=x'7B7D' WHERE s='s'");
  expect(() => store.readQuotaState('s')).toThrow(/存储类型无效/);
  const quarantined = store.quarantineQuotaSession('s');
  if (!quarantined) throw new Error('隔离未写入');
  expect([...store.quotaSessions()]).toEqual(['s']);
  expect(store.clearQuotaJournal('s', '{}', quarantined)).toBe(false);
  expect(raw(store).prepare('SELECT quarantine FROM quota_journals').get()?.quarantine).toBeTruthy();
  raw(store).exec("UPDATE quota_journals SET data=NULL, quarantine=x'00' WHERE s='s'");
  expect(() => store.readQuotaState('s')).toThrow(/存储类型无效/);
}));

it('普通开轮、设置、历史和旧 stop 与内部状态隔离，fork 不复制，回退不清除', () => usingStore(store => {
  store.save(record);
  const version = store.page('s', {}).version;
  store.writeStop('s', { state: 'waiting' }, 1);
  store.writeQuotaJournal('s', original);
  store.quarantineQuotaSession('s');
  const state = store.readQuotaState('s');
  expect(store.page('s', { since: version }).unchanged).toBe(true);
  expect([...store.records()]).toEqual([record]);
  expect([...store.stops()]).toEqual([{ sessionId: 's', data: { state: 'waiting' } }]);
  store.deleteStop('s');
  const changed = { ...record, model: 'new' };
  store.save(changed);
  store.start('s', { turnId: 't', startedAt: 1, startedBy: 'engine', messageIds: [] });
  expect(store.page('s', {}).version).not.toBe(version);
  expect(store.get('s')).toEqual(changed);
  expect(store.readQuotaState('s')).toEqual(state);
  store.save({ ...record, sessionId: 'fork' });
  store.branch('s', store.point('s').row, 'fork');
  expect(store.hasTurn('fork', 't')).toBe(true);
  expect(store.readQuotaState('fork')).toBeUndefined();
  store.branch('s', 1);
  expect(store.readQuotaState('s')).toEqual(state);
}));

it('内层失败仅撤销内层写入，外层失败回滚已完成的清理、解除和删除', () => usingStore(store => {
  store.save(record);
  store.transaction(() => {
    store.writeQuotaJournal('s', original);
    expect(() => store.transaction(() => {
      store.writeQuotaJournal('s', next);
      store.quarantineQuotaSession('s');
      throw new Error('inner');
    })).toThrow('inner');
    expect(store.readQuotaState('s')).toStrictEqual({ value: original, quarantine: undefined });
    store.quarantineQuotaSession('s');
  });
  const before = store.readQuotaState('s')!;
  const beforeIdentity = store.readQuotaRow('s')!.identity;
  expect(() => store.transaction(() => {
    expect(store.clearQuotaJournal('s', original, beforeIdentity)).toBe(true);
    expect(store.releaseQuotaQuarantine('s', before.quarantine!, store.readQuotaRow('s')!.identity)).toBe(true);
    store.remove('s');
    expect(store.readQuotaState('s')).toBeUndefined();
    throw new Error('outer');
  })).toThrow('outer');
  expect(store.get('s')).toEqual(record);
  expect(store.readQuotaState('s')).toEqual(before);
}));

it('remove 在最后一步中断时整笔回滚，删除再建不继承旧状态或误伤邻居', () => usingStore(store => {
  for (const sessionId of ['s', 'other']) {
    store.save({ ...record, sessionId });
    store.writeStop(sessionId, { state: 'compacting' }, 1);
    store.writeQuotaJournal(sessionId, original);
    store.quarantineQuotaSession(sessionId);
  }
  const before = store.readQuotaState('s')!;
  const beforeIdentity = store.readQuotaRow('s')!.identity;
  const neighbor = store.readQuotaState('other');
  raw(store).exec(`CREATE TRIGGER fail_remove BEFORE DELETE ON sessions
    WHEN OLD.id='s' AND NOT EXISTS (SELECT 1 FROM quota_journals WHERE s=OLD.id)
    BEGIN SELECT RAISE(ABORT, 'remove interrupted'); END`);
  store.transaction(() => {
    expect(() => store.remove('s')).toThrow(/remove interrupted/);
    expect(store.get('s')).toEqual(record);
    expect(store.readStop('s')).toEqual({ state: 'compacting' });
    expect(store.readQuotaState('s')).toEqual(before);
  });
  raw(store).exec('DROP TRIGGER fail_remove');
  store.remove('s');
  expect(store.readQuotaState('s')).toBeUndefined();
  expect(store.readStop('s')).toBeUndefined();
  store.save(record);
  expect(store.readQuotaState('s')).toBeUndefined();
  store.quarantineQuotaSession('s');
  expect(store.releaseQuotaQuarantine('s', before.quarantine!, beforeIdentity)).toBe(false);
  store.writeQuotaJournal('s', next);
  expect(store.clearQuotaJournal('s', original, beforeIdentity)).toBe(false);
  expect(store.readQuotaState('s')?.value).toBe(next);
  expect(store.readQuotaState('other')).toEqual(neighbor);
}));
