import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Store } from '../engine/runtime/store.js';
import { ForwardingStore } from './forwarding.js';

const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
const available = () => 'available' as const;
const databases = new Set<InstanceType<typeof DatabaseSync>>();
function open(file = ':memory:') {
  const db = new DatabaseSync(file);
  databases.add(db);
  return { db, links: new ForwardingStore(db), close() { db.close(); databases.delete(db); } };
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of databases) db.close();
  databases.clear();
});

it.each(['tool', 'schedule', 'peer'] as const)('%s 沿开启关系转到最后一站，关闭的下一跳不查可用性', by => {
  const { links } = open();
  links.establish('a', 'b', 1);
  links.establish('b', 'c', 2);
  links.establish('c', 'd', 3);
  links.setEnabled('c', false);
  const check = vi.fn(available);
  expect(links.resolve('a', by, check)).toEqual({ sessionId: 'c' });
  expect(check.mock.calls).toEqual([['b'], ['c']]);
});

it('系统续跑、重试和本会话通知不转交也不解除；用户亲发只解除当前会话，可重开', () => {
  const { links } = open();
  links.establish('a', 'b', 1);
  links.establish('b', 'c', 2);
  const check = vi.fn(available);
  expect(links.resolve('a', 'system', check)).toEqual({ sessionId: 'a' });
  expect(links.get('a')?.enabled).toBe(true);
  expect(links.resolve('a', 'user', check)).toEqual({ sessionId: 'a' });
  expect(links.resolve('a', 'peer', check)).toEqual({ sessionId: 'a' });
  expect(check).not.toHaveBeenCalled();
  expect(links.get('a')).toEqual({ target: 'b', enabled: false, createdAt: 1 });
  links.setEnabled('a', true);
  expect(links.resolve('a', 'tool', available)).toEqual({ sessionId: 'c' });
});

it('环不必包含起点，回到原会话而非上一站，关系保留', () => {
  const { links } = open();
  links.establish('a', 'b', 1);
  links.establish('b', 'c', 2);
  links.establish('c', 'b', 3);
  const check = vi.fn(available);
  expect(links.resolve('a', 'tool', check)).toEqual({ sessionId: 'a', warning: expect.stringContaining('成环') });
  expect(check.mock.calls).toEqual([['b'], ['c']]);
  expect(links.get('c')?.enabled).toBe(true);
});

it.each([['deleted', '删除'], ['archived', '归档'], ['unopenable', '无法打开'], ['throws', '无法打开']] as const)(
  '末站 %s 时原地提示，恢复后仍可转交', (status, reason) => {
    const { links } = open();
    links.establish('a', 'b', 1);
    links.establish('b', 'c', 2);
    const route = links.resolve('a', 'schedule', id => {
      if (id === 'b') return 'available';
      if (status === 'throws') throw new Error('内部错误');
      return status;
    });
    expect(route).toEqual({ sessionId: 'a', warning: expect.stringContaining(reason) });
    expect(route.warning).not.toContain('内部错误');
    expect(links.resolve('a', 'schedule', available)).toEqual({ sessionId: 'c' });
  });

it('没有关系时只查一次，不因开关补建历史关系', () => {
  const { links } = open();
  links.setEnabled('a', true);
  const get = vi.spyOn(links, 'get');
  const check = vi.fn(available);
  expect(links.resolve('a', 'peer', check)).toEqual({ sessionId: 'a' });
  expect(get).toHaveBeenCalledTimes(1);
  expect(check).not.toHaveBeenCalled();
  expect(links.get('a')).toBeUndefined();
});

it('解除和新交接随调用方回滚；关闭状态、目标和建立时间跨数据库重开保留', () => {
  const file = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
  const { db, links, close } = open(file);
  links.establish('a', 'b', 1);
  db.exec('BEGIN IMMEDIATE');
  links.resolve('a', 'user', available);
  expect(links.get('a')?.enabled).toBe(false);
  links.establish('a', 'c', 2);
  db.exec('ROLLBACK');
  expect(links.get('a')).toEqual({ target: 'b', enabled: true, createdAt: 1 });
  links.resolve('a', 'user', available);
  close();
  const reopened = open(file).links;
  expect(reopened.get('a')).toEqual({ target: 'b', enabled: false, createdAt: 1 });
  reopened.establish('a', 'd', 3);
  expect(reopened.get('a')).toEqual({ target: 'd', enabled: true, createdAt: 3 });
});

it('信箱同一写事务先查已受理编号，改投、消费、用户重试均不改变归属或解除新关系', () => {
  const store = new Store(':memory:');
  try {
    const db = store['db'];
    const links = new ForwardingStore(db);
    const owner = db.prepare('SELECT s FROM inputs WHERE id=? UNION ALL SELECT s FROM delivery_receipts WHERE id=? LIMIT 1');
    const accept = (by: 'peer' | 'user') => store.transaction(() => {
      const existing = owner.get('m', 'm');
      if (existing) return existing.s;
      const { sessionId } = links.resolve('a', by, available);
      store.enqueue(sessionId, { messageId: 'm', at: 1, mode: 'queue', content: [{ type: 'text', text: '正文' }] });
      return sessionId;
    });
    links.establish('a', 'b', 1);
    expect(accept('peer')).toBe('b');
    links.establish('a', 'c', 2);
    expect(accept('peer')).toBe('b');
    expect(store.pending('b')).toHaveLength(1);
    store.acknowledge('b', 'm');
    expect(accept('user')).toBe('b');
    expect(links.get('a')?.enabled).toBe(true);
    expect(db.prepare('SELECT s FROM inputs').all()).toEqual([{ s: 'b' }]);
  } finally { store.close(); }
});
