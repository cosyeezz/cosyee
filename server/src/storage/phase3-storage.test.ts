import { expect, it } from 'vitest';
import { readdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Storage } from './index.js';

it('isolates scopes and rejects stale revisions across connections', () => {
  const a = new Storage('global'), b = a.connect(), local = new Storage('instance');
  try {
    expect(a.put('project', 'mock', 0)).toBe(1);
    expect(() => b.put('project', 'lost', 0)).toThrow(/conflict/);
    expect(local.put('project', 'local', 0)).toBe(1);
    expect(b.put('project', 'mock2', 1)).toBe(2);
  } finally { b.close(); a.close(); local.close(); }
});

it('rolls back nested work and interrupted legacy upgrade, round trips and restores a snapshot', () => {
  const db = new Storage('instance');
  try {
    db.transaction(() => {
      db.put('history', 'legacy', 0);
      expect(() => db.transaction(() => { db.put('history', 'bad', 1); throw Error('interrupt'); })).toThrow('interrupt');
    });
    expect(() => db.migrate(1, 2, () => { throw Error('interrupt'); })).toThrow('interrupt');
    db.migrate(1, 2);
    const restore = db.backup();
    db.put('history', 'changed', 1);
    db.migrate(2, 1);
    expect(db.put('history', 'v1', 2)).toBe(3);
    const restored = restore();
    try {
      expect(restored.sql('SELECT value FROM projections').get()?.value).toBe('legacy');
      restored.migrate(2, 1);
      expect(restored.put('history', 'v1', 1)).toBe(2);
    } finally { restored.close(); }
  } finally { db.close(); }
});

it('backs up actual bytes and references, unlinks on last release and restores independently', () => {
  const db = new Storage('instance');
  try {
    db.migrate(1, 2);
    const dir = dirname(String(db.sql('PRAGMA database_list').get()?.file));
    const bytes = Uint8Array.of(0, 255, 3);
    const id = db.createFile('a', bytes);
    expect(() => db.transaction(() => db.createFile('a', bytes))).toThrow('file creation requires no active transaction');
    expect(() => db.transaction(() => db.release(id, 'a'))).toThrow('file release requires no active transaction');
    expect(readdirSync(dir)).toContain(id);
    db.retain(id, 'b');
    const restore = db.backup();
    expect(db.release(id, 'a')).toBe(false);
    expect([...db.readFile(id)]).toEqual([...bytes]);
    expect(db.release(id, 'b')).toBe(true);
    expect(readdirSync(dir)).not.toContain(id);
    expect(() => db.readFile(id)).toThrow();
    expect(() => db.readFile('../fixture.sqlite')).toThrow();
    const copy = restore();
    try {
      expect([...copy.readFile(id)]).toEqual([...bytes]);
      expect(copy.release(id, 'b')).toBe(false);
      expect(copy.release(id, 'a')).toBe(true);
      expect(() => copy.readFile(id)).toThrow();
    } finally { copy.close(); }
  } finally { db.close(); }
});

it('reclaims only the last reference and refuses lossy downgrade', () => {
  const db = new Storage('instance');
  try {
    db.migrate(1, 2);
    db.retain('file', 'a'); db.retain('file', 'a'); db.retain('file', 'b');
    expect(db.release('file', 'a')).toBe(false);
    expect(() => db.migrate(2, 1)).toThrow(/references/);
    expect(db.release('file', 'b')).toBe(true);
    expect(db.release('file', 'b')).toBe(false);
    db.migrate(2, 1);
  } finally { db.close(); }
});

import { fixtureWriter } from './index.js';
it('fences stale writers and rolls back loss of ownership during a write', () => {
  const a = new Storage('global'), b = a.connect();
  try {
    const x = fixtureWriter(a), y = fixtureWriter(b);
    expect(x.acquire()).toBe(true);
    expect(y.acquire()).toBe(false);
    let ran = false;
    expect(() => x.write(async () => { ran = true; })).toThrow(/synchronous/);
    expect(ran).toBe(false);
    expect(() => y.write(() => b.put('p','bad',0))).toThrow(/writer/);
    expect(() => x.write(() => { a.put('p','lost',0); x.release(); })).toThrow(/writer/);
    expect(x.release()).toBe(true);
    expect(y.acquire()).toBe(true);
    expect(x.release()).toBe(false);
    expect(() => x.write(() => a.put('p','bad',0))).toThrow(/writer/);
    expect(y.write(() => b.put('p','ok',0))).toBe(1);
  } finally { b.close(); a.close(); }
});
