import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUILTIN_PRICES } from '@cosyee/shared';
import { expect, it } from 'vitest';
import { LegacyFixture } from './usageService/legacy.fixture.ts';
import { openAutoUsageBooks } from './autoUsageBooks.js';
import { usageDirectory } from './usageService/directory.fixture.ts';
import { row, until } from './usageService/official.fixture.ts';

const open = (dir: string) => openAutoUsageBooks({ dir, prices: () => BUILTIN_PRICES, accountInfo: () => null });
function seed(file: string, id = 'm1') {
  const old = new LegacyFixture({ path: file });
  try { old.record(row({ id })); old.flush(); } finally { old.close(); }
}

it('启动自动迁入，实时重复请求与历史只计一次，重启跳过未变化的旧账', async ({ onTestFinished }) => {
  const dir = usageDirectory(onTestFinished), file = join(dir, 'usage-ledger.sqlite');
  seed(file);
  const before = readFileSync(file);
  for (const pass of [1, 2, 3]) {
    if (pass === 3) seed(file, 'late');
    const books = await open(dir);
    try {
      expect(books.official()).toBe(true);
      if (pass === 1) {
        books.sink!.record(row());
        books.sink!.record(row({ id: 'second' }));
      }
      await until(() => !books.api!.status().adoption.running);
      expect(books.api!.status().adoption.imported).toMatchObject({ failed: 0, skipped: pass === 2 });
      expect(books.api!.retry()).toBe(false);
      const count = pass === 3 ? 3 : 2;
      await until(async () => (await books.reader!.sessionRequests('s1')).length === count);
      const query = { filter: { machine: 'local', account: 'default', session: 's1', days: 7 as const }, page: 1 };
      await until(async () => {
        const response = await books.api!.request('query', query, '', new AbortController().signal);
        return (response.data as { totals?: { requests: number } })?.totals?.requests === count;
      });
      if (pass < 3) expect(readFileSync(file)).toEqual(before);
    } finally { await Promise.all([books.stop(), books.stop()]); }
  }
}, 30000);

it('旧账损坏不写完成标记，新请求仍可入账，修好重启自动恢复', async ({ onTestFinished }) => {
  const dir = usageDirectory(onTestFinished), file = join(dir, 'usage-ledger.sqlite');
  seed(file);
  const good = readFileSync(file);
  writeFileSync(file, 'not sqlite');
  const books = await open(dir);
  try {
    await until(() => !books.api!.status().adoption.running);
    expect(books.api!.status().adoption.error).toBeTruthy();
    expect(existsSync(join(dir, 'usage-v2', 'import.json'))).toBe(false);
    books.sink!.record(row({ id: 'during' }));
    // 修好后可以直接重试，失败时仍能再试
    expect(books.api!.retry()).toBe(true);
    expect(books.api!.retry()).toBe(false);
    await until(() => !books.api!.status().adoption.running);
    expect(books.api!.status().adoption.error).toBeTruthy();
  } finally { await books.stop(); }
  writeFileSync(file, good);
  const again = await open(dir);
  try {
    await until(() => !again.api!.status().adoption.running);
    expect(again.api!.status().adoption.imported).toMatchObject({ failed: 0, scanned: 1 });
    await until(async () => (await again.reader!.sessionRequests('s1')).length === 2);
  } finally { await again.stop(); }
});

it('不重启也能重试迁入；空库与实例锁冲突均不创建旧账本，打不开时读取报错', async ({ onTestFinished }) => {
  const damaged = usageDirectory(onTestFinished), file = join(damaged, 'usage-ledger.sqlite');
  seed(file);
  const good = readFileSync(file);
  writeFileSync(file, 'not sqlite');
  const books = await open(damaged);
  try {
    await until(() => !!books.api!.status().adoption.error);
    writeFileSync(file, good);
    expect(books.api!.retry()).toBe(true);
    await until(() => !books.api!.status().adoption.running);
    expect(books.api!.status().adoption).toEqual({ running: false, imported: expect.objectContaining({ failed: 0, scanned: 1 }) });
    expect(books.api!.retry()).toBe(false);
  } finally { await books.stop(); }

  const dir = usageDirectory(onTestFinished);
  const owner = await open(dir);
  try {
    expect(owner.official()).toBe(true);
    const broken = await open(dir);
    try {
      expect(broken.api).toBeNull();
      expect(broken.sink).toBeNull();
      const r = broken.reader;
      for (const read of [() => r.list({}), () => r.detail('x'), () => r.summary('1d'), () => r.sessionRequests('s1')]) {
        await expect(read()).rejects.toThrow('用量账本不可用');
      }
    } finally { await broken.stop(); }
  } finally { await owner.stop(); }
  expect(existsSync(join(dir, 'usage-ledger.sqlite'))).toBe(false);
});
