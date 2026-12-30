import { spawn } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, open, readFile, rename, rm, truncate, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fault } from '../engine/contract.ts';
import { ensureAsset } from './assets.ts';

const archive = {
  label: 'Ubuntu ARM64',
  url: 'https://cloud-images.ubuntu.com/noble/20261213/noble-server-cloudimg-arm64.tar.gz',
  size: 521755126,
  sha256: '8c4e8a774c4a908336168ae73705afc7bc68156195471b0bd68bcccbd7db7d85',
};
const member = 'noble-server-cloudimg-arm64.img';
const imageSize = 2047868928;
const imageHash = '03aa6e9e4a8b2570f4e52c656cd7ddc3a649a09b83aa45a3278fc6def4076b22';
const capacity = 16 * 1024 ** 3;
const invalid = () => fault('ENGINE_UNAVAILABLE', 'Ubuntu ARM64 基础盘校验失败');
const damaged = () => fault('ENGINE_UNAVAILABLE', '虚拟机工作盘或实例标识异常，已保留原文件');

export interface MacDisk {
  rootDisk: string;
  instanceId: string;
}

async function info(path: string) {
  return lstat(path).catch(err => {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return undefined;
  });
}

async function checkExt4(path: string, base: boolean) {
  const file = await open(path, 'r');
  try {
    const header = Buffer.alloc(0x58);
    const { bytesRead } = await file.read(header, 0, header.length, 0x430);
    if (bytesRead !== header.length || header.readUInt16LE(8) !== 0xef53) throw base ? invalid() : damaged();
    if (base && header.toString('latin1', 0x48) !== 'cloudimg-rootfs\0') throw invalid();
  } finally {
    await file.close();
  }
}

async function existing(dir: string): Promise<MacDisk | undefined> {
  const state = await info(dir);
  if (!state) return;
  if (!state.isDirectory()) throw damaged();
  const rootDisk = join(dir, 'root.img');
  const id = join(dir, 'instance-id');
  const root = await info(rootDisk), meta = await info(id);
  if (!root?.isFile() || root.size !== capacity || root.nlink !== 1 || !meta?.isFile() || meta.size !== 36) throw damaged();
  const instanceId = await readFile(id, 'utf8');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(instanceId)) throw damaged();
  // 用户盘已被客体修改，不再按初始摘要检查，也不再次截断或扩容。
  await checkExt4(rootDisk, false);
  return { rootDisk, instanceId };
}

async function* verify(source: AsyncIterable<Buffer>) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of source) {
    bytes += chunk.length;
    if (bytes > imageSize) throw invalid();
    hash.update(chunk);
    yield chunk;
  }
  if (bytes !== imageSize || hash.digest('hex') !== imageHash) throw invalid();
}

async function extract(src: string, tmp: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  // 使用 macOS bsdtar 恢复稀疏成员的逻辑字节；仅输出指定成员，不让归档选择落盘路径。
  const tar = spawn('/usr/bin/tar', ['-xOf', src, member], {
    stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin' }, shell: false,
  });
  let failure: Error | undefined;
  const closed = new Promise<number | null>(done => {
    tar.once('error', err => { failure = err; });
    tar.once('close', done);
  });
  const kill = () => { if (tar.exitCode === null && tar.signalCode === null) tar.kill('SIGKILL'); };
  signal?.addEventListener('abort', kill, { once: true });
  try {
    await pipeline(tar.stdout, verify, createWriteStream(tmp, { flags: 'wx', mode: 0o600 }), { signal });
    if (await closed !== 0 || failure) throw failure ?? invalid();
    await checkExt4(tmp, true);
  } finally {
    signal?.removeEventListener('abort', kill);
    kill();
    await closed;
  }
}

async function ensureBase(disk: string, signal?: AbortSignal) {
  const base = join(disk, `${imageHash}.img`);
  const cached = await info(base);
  if (!cached) {
    const src = await ensureAsset(disk, archive, undefined, signal);
    if ((await lstat(src)).size !== archive.size) throw invalid();
    const tmp = join(disk, `${randomUUID()}.part`);
    try {
      await extract(src, tmp, signal);
      await chmod(tmp, 0o400);
      signal?.throwIfAborted();
      try {
        // 原子创建，绝不替换另一进程已经发布的基础盘。
        await link(tmp, base);
        return base;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    } finally {
      await rm(tmp, { force: true });
    }
  }
  const file = cached ?? await lstat(base);
  if (!file.isFile() || file.size !== imageSize || (file.mode & 0o222)) throw invalid();
  for await (const _ of verify(createReadStream(base, { signal }))) { /* 复核缓存 */ }
  await checkExt4(base, true);
  return base;
}

async function prepare(disk: string, signal?: AbortSignal): Promise<MacDisk> {
  signal?.throwIfAborted();
  const dir = join(disk, 'mac-instance');
  const current = await existing(dir);
  signal?.throwIfAborted();
  if (current) return current;
  await mkdir(disk, { recursive: true, mode: 0o700 });
  const base = await ensureBase(disk, signal);
  signal?.throwIfAborted();
  const stage = await mkdtemp(join(disk, '.mac-instance-'));
  try {
    const root = join(stage, 'root.img');
    // APFS 优先写时复制，不支持则独立复制；仅在新工作盘上稀疏扩展块设备。
    await copyFile(base, root, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    await chmod(root, 0o600);
    await truncate(root, capacity);
    const instanceId = randomUUID();
    await writeFile(join(stage, 'instance-id'), instanceId, { flag: 'wx', mode: 0o600 });
    signal?.throwIfAborted();
    try {
      await rename(stage, dir);
    } catch (err) {
      // 并发赢家的非空目录不会被 rename 覆盖；只接受完整实例。
      const winner = await existing(dir);
      if (winner) return winner;
      throw err;
    }
    return { rootDisk: join(dir, 'root.img'), instanceId };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

const pending = new Map<string, Promise<MacDisk>>();

// 同一私有缓存共用首次准备，后加入者取消等待不会打断正在进行的复制。
export async function prepareMacDisk(disk: string, signal?: AbortSignal): Promise<MacDisk> {
  const key = resolve(disk);
  signal?.throwIfAborted();
  const previous = pending.get(key);
  if (previous) {
    if (!signal) return previous;
    return new Promise<MacDisk>((done, reject) => {
      const listener = addAbortListener(signal, () => reject(signal.reason));
      void previous.then(done, reject).finally(() => listener[Symbol.dispose]());
    });
  }
  const task = prepare(key, signal);
  pending.set(key, task);
  try { return await task; } finally { pending.delete(key); }
}
