import { mkdtemp, rm } from 'node:fs/promises';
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
function version(store: Store) {
  return String(raw(store).prepare('SELECT version FROM sessions WHERE id=?').get('s')?.version);
}

async function persisted(test: (store: Store) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'engine-store-'));
  const store = new Store(join(root, 'test.sqlite'));
  try { await test(store); }
  finally { store.close(); await rm(root, { force: true, recursive: true }); }
}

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
