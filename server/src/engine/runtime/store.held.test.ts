import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import type { EngineQueueItem } from '@cosyee/shared';
import { Store } from './store.js';

const pending: EngineQueueItem = {
  messageId: 'b', content: [{ type: 'text', text: '同文' }], mode: 'queue', at: 1, state: 'pending',
};
const held: EngineQueueItem = { ...pending, state: 'held', heldReason: 'restart' };

function usingStore(test: (store: Store) => void, file = ':memory:') {
  const store = new Store(file);
  try { test(store); } finally { store.close(); }
}

function temporaryFile() {
  // server 测试夹具为每个文件提供独立临时目录并负责清理。
  const dir = realpathSync(process.env.COSYEE_HOME!);
  expect(dirname(dir)).toBe(realpathSync(tmpdir()));
  expect(basename(dir)).toMatch(/^cosyee-/);
  return join(dir, `cosyee-held-${randomUUID()}.sqlite`);
}

function rowids(store: Store) {
  const { db } = store as unknown as { db: DatabaseSync };
  return db.prepare('SELECT rowid, id FROM inputs WHERE s=? ORDER BY rowid').all('s');
}

it('只改指定会话和消息，保留同文队列的 rowid 与顺序，重开可见', () => {
  const file = temporaryFile();
  const other = { ...pending, messageId: 'a' };
  usingStore(store => {
    store.enqueue('s', pending);
    store.enqueue('s', other);
    store.enqueue('other', pending);
    const before = rowids(store);
    expect(store.updatePending('s', pending, { ...held, messageId: 'a' })).toBe(false);
    expect(store.pending('s')).toEqual([pending, other]);
    expect(store.updatePending('s', pending, held)).toBe(true);
    expect(rowids(store)).toEqual(before);
    expect(store.pending('s')).toEqual([held, other]);
    expect(store.pending('other')).toEqual([pending]);
  }, file);
  usingStore(store => {
    expect(store.pending('s')).toEqual([held, other]);
    expect(store.pending('other')).toEqual([pending]);
  }, file);
});

it('另一连接只改暂存原因后，旧快照不能解除暂存', () => {
  const file = temporaryFile();
  const compact: EngineQueueItem = { ...held, heldReason: 'compact' };
  usingStore(store => {
    store.enqueue('s', held);
    const stale = store.pending('s')[0]!;
    usingStore(writer => {
      expect(writer.updatePending('s', held, compact)).toBe(true);
      expect(store.updatePending('s', stale, pending)).toBe(false);
      expect(writer.pending('s')).toEqual([compact]);
    }, file);
  }, file);
});

it('确认和撤销后都不能恢复待投，只有确认保留去重凭据', () => {
  usingStore(store => {
    store.enqueue('s', held);
    store.acknowledge('s', held.messageId);
    expect(store.updatePending('s', held, pending)).toBe(false);
    expect(store.pending('s')).toEqual([]);
    expect(store.seen('s', held.messageId)).toBe(true);

    store.enqueue('other', held);
    store.reject('other', held.messageId);
    expect(store.updatePending('other', held, pending)).toBe(false);
    expect(store.pending('other')).toEqual([]);
    expect(store.seen('other', held.messageId)).toBe(false);
  });
});

it('外层事务失败时回滚暂存更新', () => {
  usingStore(store => {
    store.enqueue('s', pending);
    expect(() => store.transaction(() => {
      expect(store.updatePending('s', pending, held)).toBe(true);
      expect(store.pending('s')).toEqual([held]);
      throw new Error('rollback');
    })).toThrow('rollback');
    expect(store.pending('s')).toEqual([pending]);
  });
});
