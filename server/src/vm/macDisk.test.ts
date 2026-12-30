import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, it, vi } from 'vitest';
import { prepareMacDisk } from './macDisk.ts';

const mocks = vi.hoisted(() => ({ asset: vi.fn(), spawn: vi.fn() }));
vi.mock('./assets.ts', () => ({ ensureAsset: mocks.asset }));
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
// 让小夹具只在查询大小时呈现正式盘容量，不在测试机实际创建 16 GiB 文件。
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, lstat: async (path: string) => {
    const stat = await fs.lstat(path);
    if (path.endsWith('root.img') && stat.size === 4096) stat.size = 16 * 1024 ** 3;
    if (path.endsWith('archive')) stat.size = 521755126;
    return stat;
  } };
});

const dirs: string[] = [];
async function fixture() {
  const disk = await mkdtemp(join(tmpdir(), 'mac-disk-'));
  dirs.push(disk);
  return disk;
}
afterEach(async () => {
  vi.resetAllMocks();
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

it('已有工作盘仅检查结构，保持用户内容和实例 ID，不下载不复制', async () => {
  const disk = await fixture(), dir = join(disk, 'mac-instance');
  const instanceId = '11111111-1111-4111-8111-111111111111';
  const rootDisk = join(dir, 'root.img');
  const data = Buffer.alloc(4096);
  data.writeUInt16LE(0xef53, 0x438);
  data.write('user content', 2048);
  await mkdir(dir);
  await writeFile(rootDisk, data);
  await writeFile(join(dir, 'instance-id'), instanceId);
  for (const result of await Promise.all([prepareMacDisk(disk), prepareMacDisk(disk)])) {
    assert.deepEqual(result, { rootDisk, instanceId });
  }
  assert.deepEqual(await prepareMacDisk(disk), { rootDisk, instanceId });
  assert.deepEqual(await readFile(rootDisk), data);
  assert.equal(mocks.asset.mock.calls.length, 0);
});

it('残缺实例不重建、不覆盖任何已有用户盘', async () => {
  const disk = await fixture(), dir = join(disk, 'mac-instance');
  await mkdir(dir);
  const root = join(dir, 'root.img');
  await writeFile(root, 'keep');
  await assert.rejects(prepareMacDisk(disk), /保留原文件/);
  assert.equal(await readFile(root, 'utf8'), 'keep');
  assert.equal(mocks.asset.mock.calls.length, 0);
});

it('并发失败只下载一次，失败后释放槽，后加入者取消不影响首个调用', async () => {
  const disk = await fixture();
  mocks.asset.mockRejectedValue(new Error('offline'));
  const controller = new AbortController();
  const first = prepareMacDisk(disk), other = prepareMacDisk(disk);
  const cancelled = prepareMacDisk(disk, controller.signal);
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  await Promise.all([first, other].map(p => assert.rejects(p, /offline/)));
  assert.equal(mocks.asset.mock.calls.length, 1);
  await assert.rejects(prepareMacDisk(disk), /offline/);
  assert.equal(Number(mocks.asset.mock.calls.length), 2);
  assert.equal(mocks.spawn.mock.calls.length, 0);
  assert.deepEqual(await readdir(disk), []);
});

it('仅提取指定成员，短流失败不发布基础盘或实例', async () => {
  const disk = await fixture(), archive = join(disk, 'archive');
  await writeFile(archive, 'fixture');
  mocks.asset.mockResolvedValue(archive);
  mocks.spawn.mockImplementation(() => {
    const tar = Object.assign(new EventEmitter(), { stdout: Readable.from([Buffer.alloc(512)]), exitCode: 0 });
    queueMicrotask(() => tar.emit('close', 0));
    return tar;
  });
  await assert.rejects(prepareMacDisk(disk), /校验失败/);
  assert.deepEqual(mocks.spawn.mock.calls[0].slice(0, 2), [
    '/usr/bin/tar', ['-xOf', archive, 'noble-server-cloudimg-arm64.img'],
  ]);
  assert.deepEqual(await readdir(disk), ['archive']);
});
