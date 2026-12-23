import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUILTIN_PRICES } from '@cosyee/shared';
import { expect, it, vi } from 'vitest';
import { openUsageBooks } from './usageBooks.js';
import { usageDirectory } from './usageService/directory.fixture.ts';
import * as hosts from './usageService/host.js';
import { row, until } from './usageService/official.fixture.ts';

const open = (dir: string, enabled = true) => openUsageBooks({ dir, enabled, prices: () => BUILTIN_PRICES, accountInfo: () => null });
async function seed(dir: string) {
  const old = await open(dir, false);
  try {
    expect(old.api).toBeUndefined();
    old.sink.record(row());
  } finally { await old.stop(); }
}

it('对账期读旧账、两本都写；迁入后只写新账本，关闭时的最后一笔重启仍在', async ({ onTestFinished }) => {
  const dir = usageDirectory(onTestFinished), file = join(dir, 'usage-ledger.sqlite');
  await seed(dir);
  const books = await open(dir);
  let before: Buffer;
  try {
    expect(books.official()).toBe(false);
    books.sink.record(row({ id: 'second' }));
    expect(await books.reader!.sessionRequests('s1')).toHaveLength(2);
    await until(() => books.api!.status().intake.written > 0);
    expect(books.api!.adopt()).toBe(true);
    expect(books.api!.adopt()).toBe(false);
    await until(() => !books.api!.status().adoption.running);
    expect(books.api!.status()).toMatchObject({ official: true, adoption: { report: { missing: 0 } } });
    expect(books.api!.adopt()).toBe(false);
    before = readFileSync(file);
    books.sink.record(row({ id: 'third' }));
  } finally { await Promise.all([books.stop(), books.stop()]); }
  const again = await open(dir);
  try {
    expect(again.official()).toBe(true);
    await until(async () => (await again.reader!.sessionRequests('s1')).length === 3);
    expect(readFileSync(file).equals(before)).toBe(true);
  } finally { await again.stop(); }
});

it('核对发现缺笔时不切换，核对期间扣下的旧账补写一次', async ({ onTestFinished }) => {
  const dir = usageDirectory(onTestFinished);
  await seed(dir);
  const real = hosts.openOfficialUsageHost;
  let during: () => void;
  const spy = vi.spyOn(hosts, 'openOfficialUsageHost').mockImplementationOnce(async options => {
    const host = await real(options);
    return { ...host, async reconcile(file) {
      during();
      return { ...await host.reconcile(file), missing: 1 };
    } };
  });
  const books = await open(dir).finally(() => spy.mockRestore());
  try {
    during = () => books.sink.record(row({ id: 'held' }));
    expect(books.api!.adopt()).toBe(true);
    await until(() => !books.api!.status().adoption.running);
    expect(books.api!.status().adoption.error).toContain('1 笔');
    expect(books.official()).toBe(false);
    expect(existsSync(join(dir, 'usage-v2', 'official.json'))).toBe(false);
    expect(await books.reader!.sessionRequests('s1')).toHaveLength(2);
  } finally { await books.stop(); }
});

it('新安装直接正式；新账本被占用时拒绝读取，暂记旧文件，下次补录', async ({ onTestFinished }) => {
  const dir = usageDirectory(onTestFinished);
  const owner = await open(dir);
  try {
    expect(owner.official()).toBe(true);
    expect(existsSync(join(dir, 'usage-ledger.sqlite'))).toBe(false);
    const broken = await open(dir);
    try {
      expect(broken.api).toBeNull();
      broken.sink.record(row());
      const r = broken.reader!;
      for (const read of [() => r.list({}), () => r.detail('invalid'), () => r.summary('1d'), () => r.sessionRequests('s1')]) {
        await expect(read()).rejects.toThrow('用量账本不可用');
      }
    } finally { await broken.stop(); }
  } finally { await owner.stop(); }
  const again = await open(dir);
  try {
    expect(again.official()).toBe(true);
    await until(async () => (await again.reader!.sessionRequests('s1')).length === 1);
  } finally { await again.stop(); }
});
