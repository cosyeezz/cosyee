import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { QueueStore } from '../../claude/queueStore.js';
import { Store } from '../runtime/store.js';
import { ApplicationQueue } from './applicationQueue.js';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'cosyee-delivery-'));
  const file = join(root, 'engine.sqlite');
  const legacy = new QueueStore(root);
  const id = '22222222-2222-4222-8222-222222222222';
  const input = { messageId: 'first', content: [{ type: 'text', text: 'expanded' }],
    mode: 'queue', at: 12, meta: { displayText: 'original' } } as const;
  for (const name of ['first', 'second']) {
    legacy.upsert(id, { id: name, text: 'original', state: 'held', heldReason: 'restart', mode: 'later', createdAt: 12 });
  }
  return { file, legacy, id, item: { ...input, content: [...input.content] } };
}

it('uses one sender between dispatch and the first SQLite receipt, even if an old owner exits late', () => {
  const { id, file, legacy, item } = fixture();
  const store = new Store(file);
  try {
    const queue = new ApplicationQueue(store);
    const original = legacy.read(id)[0]!;
    const old = {}, next = {};
    expect(queue.canTransfer(id, legacy, original)).toBe(true);
    queue.transferring(id, original.id, old);
    expect(queue.canTransfer(id, legacy, original)).toBe(false);
    expect(queue.outstanding(id)).toBe(true);
    expect(queue.owns(id, original.id)).toBe(true);
    expect(queue.owns('other', original.id)).toBe(false);
    queue.release(id, old, original.id);
    expect(queue.canTransfer(id, legacy, original)).toBe(true);
    queue.transferring(id, original.id, next);
    queue.release(id, old);
    expect(queue.canTransfer(id, legacy, original)).toBe(false);
    store.enqueue(id, item);
    queue.release(id, next);
    expect(queue.canTransfer(id, legacy, original)).toBe(false);
    expect(legacy.read(id).map(q => q.id)).toEqual(['first', 'second']);
  } finally { store.close(); }
});

it('keeps an unconfirmed reservation through close and reopen without handing the input to a second sender', () => {
  const { id, file, legacy, item } = fixture();
  const before = new Store(file);
  try {
    before.enqueue(id, item);
    expect(before.receipts.reserve(id, 'one', [item])).toBeTruthy();
  } finally { before.close(); }
  const after = new Store(file);
  try {
    const queue = new ApplicationQueue(after);
    expect(queue.blocked(id)).toBe(true);
    expect(queue.owns(id, 'first')).toBe(true);
    expect(queue.pending(id)).toEqual([{ id: 'first', text: 'original', mode: 'later', at: 12 }]);
    expect(queue.unclaimed(id, legacy, legacy.read(id)).map(m => m.id)).toEqual(['second']);
    expect(legacy.read(id).map(m => m.id)).toEqual(['first', 'second']);
    expect(after.receipts.reserve(id, 'two', [item])).toBe(false);
    expect(queue.blocked('other')).toBe(false);
  } finally { after.close(); }
});

it('reconciles a confirmed delivery after a crash before the old queue file was updated', () => {
  const { id, file, legacy, item } = fixture();
  const store = new Store(file);
  try {
    const queue = new ApplicationQueue(store);
    store.enqueue(id, item);
    expect(queue.unclaimed(id, legacy, legacy.read(id)).map(m => m.id)).toEqual(['second']);
    expect(legacy.read(id)).toHaveLength(2);
    const claim = store.receipts.reserve(id, 'original', [item]);
    if (!claim) throw new Error('expected a delivery reservation');
    store.transaction(() => expect(store.receipts.confirm(claim, key => store.acknowledge(id, key))).toBe(true));
    expect(queue.blocked(id)).toBe(false);
    expect(queue.unclaimed(id, legacy, legacy.read(id)).map(m => m.id)).toEqual(['second']);
    expect(legacy.read(id).map(m => m.id)).toEqual(['second']);
    expect(queue.pending(id)).toEqual([]);
    expect(queue.owns(id, 'first')).toBe(true);
  } finally { store.close(); }
});
