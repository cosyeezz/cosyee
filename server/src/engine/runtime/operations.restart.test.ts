import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Store } from './store.js';

function database() {
  return join(mkdtempSync(join(tmpdir(), 'operations-')), 'engine.db');
}

it('冷启动暂存与输入接管只有一个所有者，确认后旧编号不重投', () => {
  const db = database();
  let store = new Store(db);
  try {
    const item = { messageId: 'a', content: [{ type: 'text' as const, text: '首条' }], mode: 'queue' as const, at: 1 };
    for (const id of ['a', 'b']) expect(store.stage('s', id, { id })).toBe(true);
    store.close(); store = new Store(db);
    expect(store.intents('send', 's').map(x => x.id)).toEqual(['a', 'b']);
    store.enqueue('s', item);
    store.close(); store = new Store(db);
    expect(store.intents('send', 's').map(x => x.id)).toEqual(['b']);
    expect(store.pending('s')).toEqual([item]);
    store.acknowledge('s', 'a');
    store.close(); store = new Store(db);
    expect(store.stage('s', 'a', item)).toBe(false);
    store.remove('s');
    expect(store.intents('send')).toEqual([]);
  } finally { store.close(); }
});

it('合成 200 次首写', () => {
  const store = new Store(database());
  try {
    const times = Array.from({ length: 200 }, (_, i) => {
      const id = String(i);
      const send = { engine: 'claude', cwd: '/test', accountId: 'fake', args: ['文字'.repeat(512), { model: 'test' }, id] };
      const start = performance.now();
      store.stage('s', id, send);
      return performance.now() - start;
    }).sort((a,b) => a-b);
    console.log('stage ms p50/p95', times[99], times[189]);
    expect(store.intents('send')).toHaveLength(200);
  } finally { store.close(); }
});
