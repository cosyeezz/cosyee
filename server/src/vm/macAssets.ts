import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, open, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { ensureAsset } from './assets.ts';

const ubuntu = 'https://cloud-images.ubuntu.com/noble/20261213/unpacked/noble-server-cloudimg-arm64-';
const releases = {
  vfkit: {
    label: 'vfkit', url: 'https://github.com/crc-org/vfkit/releases/download/v0.6.4/vfkit',
    sha256: '0ed83fc8ca7aa708598835480dba1362406aa7cd1dab3b27464eb76327d9652d',
  },
  kernel: {
    label: 'Linux', url: ubuntu + 'vmlinuz-generic',
    sha256: '73d8d133e8992c398b0295ee4f2398f589a746e4ec6afad5407ae5b8e556865c',
  },
  initrd: {
    label: 'initrd', url: ubuntu + 'initrd-generic',
    sha256: '84fb1ec7cdb3653f96a0dca89f243639df4f55dd2885e9985627023a93a8f4f1',
  },
  node: {
    label: 'Node', url: 'https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-arm64.tar.xz',
    sha256: '1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31',
  },
  mihomo: {
    label: 'mihomo', url: 'https://github.com/MetaCubeX/mihomo/releases/download/v1.19.35/mihomo-linux-arm64-v1.19.35.gz',
    sha256: 'c905e5b269be631c0b0335ea23e26693d168f01ffc6bedcd818f6e7fa86fcf94',
  },
};

// 本地资源上限，不是官方文件大小。ensureAsset 以 size 限流量，不使用其百分比。
const MAX_DOWNLOAD = 256 * 1024 * 1024;
const MAX_IMAGE = 512 * 1024 * 1024;

export interface MacAssets {
  vfkit: string;
  kernel: string;
  initrd: string;
  nodeArchive: string;
  mihomoArchive: string;
}

async function unpackKernel(source: string, signal?: AbortSignal) {
  // 没有独立的解压后摘要，每次从已校验的 gzip 重建，不信任旧 Image。
  const dir = dirname(source);
  const target = join(dir, 'Image');
  const tmp = join(dir, randomUUID() + '.part');
  try {
    let bytes = 0;
    await pipeline(createReadStream(source), createGunzip(), async function* (chunks) {
      for await (const chunk of chunks) {
        bytes += chunk.length;
        if (bytes > MAX_IMAGE) throw new Error('Linux 内核解压超过大小限制');
        yield chunk;
      }
    }, createWriteStream(tmp, { flags: 'wx', mode: 0o600 }), { signal });
    const file = await open(tmp, 'r');
    try {
      const magic = Buffer.alloc(4);
      const { bytesRead } = await file.read(magic, 0, 4, 0x38);
      if (bytesRead !== 4 || !magic.equals(Buffer.from('ARMd'))) throw new Error('Linux 内核 ARM64 标识校验失败');
    } finally {
      await file.close();
    }
    signal?.throwIfAborted();
    await rename(tmp, target);
    return target;
  } finally {
    await rm(tmp, { force: true });
  }
}

// disk 为上游独占的私有资产缓存。客体安装包保持原格式，宿主不执行或展开它们。
export async function prepareMacAssets(disk: string, signal?: AbortSignal): Promise<MacAssets> {
  const get = (key: keyof typeof releases) =>
    ensureAsset(disk, { ...releases[key], size: MAX_DOWNLOAD }, undefined, signal);
  const vfkit = await get('vfkit');
  const compressed = await get('kernel');
  const initrd = await get('initrd');
  const nodeArchive = await get('node');
  const mihomoArchive = await get('mihomo');
  const kernel = await unpackKernel(compressed, signal);
  signal?.throwIfAborted();
  await chmod(vfkit, 0o700);
  return { vfkit, kernel, initrd, nodeArchive, mihomoArchive };
}
