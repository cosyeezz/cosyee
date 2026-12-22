import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fault } from '../engine/contract.ts';
import { waitProxyReady } from '../proxy/runtime.ts';

export const assets = {
  rootfs: {
    label: 'Ubuntu', url: 'https://releases.ubuntu.com/24.04/ubuntu-24.04.5-wsl-amd64.wsl',
    sha256: 'bb415d824822c4b878125729af451a5d18fb13d1cf5cbed9a7393ad64ac6039e', size: 388975696,
  },
  node: {
    label: 'Node', url: 'https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64.tar.xz',
    sha256: 'e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17', size: 32331820,
  },
  mihomo: {
    label: 'mihomo', url: 'https://github.com/MetaCubeX/mihomo/releases/download/v1.19.35/mihomo-linux-amd64-compatible-v1.19.35.gz',
    sha256: '798912cbd19709af3851cfa774870c60750f6475d78dbf3379b56c68cd81ed6f', size: 22782316,
  },
};

const STALL_MS = 45_000;

export async function ensureAsset(disk: string, spec: typeof assets.node, override?: string, signal?: AbortSignal,
  onProgress?: (ratio: number) => void) {
  const dir = join(disk, spec.sha256);
  const target = join(dir, 'asset');
  const invalid = () => fault('ENGINE_UNAVAILABLE', `${spec.label} 安装包校验失败`);
  signal?.throwIfAborted();
  try {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(override ?? target, { signal })) hash.update(chunk);
    if (hash.digest('hex') === spec.sha256) return override ?? target;
    if (override) throw invalid();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    if (override) throw fault('ENGINE_UNAVAILABLE', `找不到指定的 ${spec.label} 安装包`);
  }
  await mkdir(dir, { recursive: true });
  for (let attempt = 0; ; attempt++) {
    const tmp = join(dir, randomUUID() + '.part');
    // 只限制停滞时间：慢速网络可以下完，连不上或中途断流会及时失败。
    const stall = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      // 服务端的全局 dispatcher 负责分流；等待代理就绪，不另开直连。
      await waitProxyReady({ signal });
      timer = setTimeout(() => stall.abort(), STALL_MS);
      const active = signal ? AbortSignal.any([signal, stall.signal]) : stall.signal;
      const response = await fetch(spec.url, { signal: active });
      if (!response.ok || !response.body || !response.url.startsWith('https://')) {
        await response.body?.cancel();
        throw new Error(`HTTP ${response.status}`);
      }
      const hash = createHash('sha256');
      let bytes = 0, percent = 0;
      const body = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream, { signal: active });
      await pipeline(body, async function* (source) {
        for await (const chunk of source) {
          bytes += chunk.length;
          if (bytes > spec.size) throw invalid();
          timer?.refresh();
          hash.update(chunk);
          const next = Math.floor(bytes / spec.size * 100);
          if (next > percent) onProgress?.((percent = next) / 100);
          yield chunk;
        }
      }, createWriteStream(tmp, { flags: 'wx' }), { signal: active });
      if (hash.digest('hex') !== spec.sha256) throw invalid();
      active.throwIfAborted();
      await rename(tmp, target);
      return target;
    } catch (e) {
      signal?.throwIfAborted();
      if (['ENOSPC', 'EACCES', 'EPERM', 'ENGINE_UNAVAILABLE'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
      if (attempt) throw fault('ENGINE_UNAVAILABLE', `${spec.label} 下载失败，请检查网络和代理后重试`);
    } finally {
      clearTimeout(timer);
      await rm(tmp, { force: true });
    }
  }
}
