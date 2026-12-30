import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, it, vi } from 'vitest';
import * as assets from './assets.ts';
import { prepareMacAssets } from './macAssets.ts';

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function fixture(magic = 'ARMd', bad = '') {
  const disk = await mkdtemp(join(tmpdir(), 'mac-assets-'));
  dirs.push(disk);
  const image = Buffer.alloc(64);
  image.write(magic, 0x38);
  const verify = assets.ensureAsset;
  const urls: string[] = [];
  vi.spyOn(assets, 'ensureAsset').mockImplementation(async (root, spec, override, signal) => {
    assert.equal(root, disk);
    assert.equal(override, undefined);
    assert.match(spec.sha256, /^[0-9a-f]{64}$/);
    urls.push(spec.url);
    const data = spec.label === 'Linux' ? gzipSync(image) : Buffer.from(spec.label);
    const sha256 = createHash('sha256').update(data).digest('hex');
    const path = join(root, spec.label);
    await writeFile(path, bad === spec.label ? Buffer.from('bad') : data);
    // 使用真实的本地覆盖校验路径，既不请求网络，也不执行下载物。
    return verify(root, { ...spec, sha256 }, path, signal);
  });
  return { disk, image, urls };
}

it('校验五项 arm64 资产，解压内核，客体包保持原样，不复用损坏的 Image', async () => {
  const { disk, image, urls } = await fixture();
  const prepared = await prepareMacAssets(disk);
  assert.deepEqual(urls.map(url => url.split('/').pop()), [
    'vfkit', 'noble-server-cloudimg-arm64-vmlinuz-generic', 'noble-server-cloudimg-arm64-initrd-generic',
    'node-v24.24.0-linux-arm64.tar.xz', 'mihomo-linux-arm64-v1.19.35.gz',
  ]);
  assert.deepEqual(await readFile(prepared.kernel), image);
  assert.equal(await readFile(prepared.initrd, 'utf8'), 'initrd');
  assert.equal(await readFile(prepared.nodeArchive, 'utf8'), 'Node');
  assert.equal(await readFile(prepared.mihomoArchive, 'utf8'), 'mihomo');
  if (process.platform !== 'win32') assert.equal((await stat(prepared.vfkit)).mode & 0o777, 0o700);
  await writeFile(prepared.kernel, 'bad');
  await prepareMacAssets(disk);
  assert.deepEqual(await readFile(prepared.kernel), image);
  assert.equal(dirname(prepared.kernel), disk);
});

it('错误摘要中断后续准备，不发布内核', async () => {
  const { disk, urls } = await fixture('ARMd', 'Linux');
  await assert.rejects(prepareMacAssets(disk), /校验失败/);
  assert.equal(urls.length, 2);
  assert.deepEqual((await readdir(disk)).sort(), ['Linux', 'vfkit']);
});

it('ARM64 标识不匹配保留原 Image，清理中间文件', async () => {
  const { disk } = await fixture('bad!');
  const previous = join(disk, 'Image');
  await writeFile(previous, 'previous');
  await assert.rejects(prepareMacAssets(disk), /ARM64/);
  assert.equal(await readFile(previous, 'utf8'), 'previous');
  assert.ok(!(await readdir(disk)).some(name => name.endsWith('.part')));
});

it('已取消的准备不发布任何结果', async () => {
  const { disk, urls } = await fixture();
  await assert.rejects(prepareMacAssets(disk, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(urls.length, 1);
  assert.ok(!(await readdir(disk)).includes('Image'));
});
