import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { Header } from 'tar';
import { fault } from '../engine/contract.ts';
import { assets } from './assets.ts';

export const wslConf = '[boot]\nsystemd=false\n[automount]\nenabled=false\nmountFsTab=false\n[interop]\nenabled=false\nappendWindowsPath=false\n';

// 固定镜像的两个配置各带一条 PAX 扩展记录。其余记录原样保留（含设备、链接和权限），不解包到 Windows。
async function* configure(source: AsyncIterable<Buffer>) {
  let tail: Buffer = Buffer.alloc(0);
  let remaining = 0, removed = 0;
  let skip = false;
  for await (const chunk of source) {
    const data = tail.length ? Buffer.concat([tail, chunk]) : chunk;
    const end = data.length - data.length % 512;
    let start = 0;
    for (let pos = 0; pos < end;) {
      if (!remaining) {
        const header = new Header(data, pos);
        const path = header.path?.replace(/^\.\//, '');
        skip = !!path && /^etc\/(PaxHeaders\/)?wsl(-distribution)?\.conf$/.test(path);
        if (skip) {
          if (pos > start) yield data.subarray(start, pos);
          if (path === 'etc/wsl.conf') {
            const config = Buffer.alloc(1024);
            new Header({ path, size: Buffer.byteLength(wslConf), mode: 0o644, uid: 0, gid: 0, type: 'File' }).encode(config);
            config.write(wslConf, 512);
            yield config;
          }
          removed++;
        }
        remaining = 512 + Math.ceil((header.size ?? 0) / 512) * 512;
      }
      const length = Math.min(remaining, end - pos);
      pos += length;
      remaining -= length;
      if (skip) start = pos;
    }
    if (start < end) yield data.subarray(start, end);
    tail = data.subarray(end);
  }
  if (tail.length || remaining || removed !== 4) throw fault('ENGINE_UNAVAILABLE', '镜像隔离配置预处理失败');
}

export async function prepareImage(src: string, dest: string, signal?: AbortSignal) {
  const hash = createHash('sha256');
  const input = createReadStream(src);
  input.on('data', chunk => hash.update(chunk));
  await pipeline(input, createGunzip({ chunkSize: 256 * 1024 }), configure, createWriteStream(dest, { flags: 'wx' }), { signal });
  if (hash.digest('hex') !== assets.rootfs.sha256) throw fault('ENGINE_UNAVAILABLE', 'Ubuntu 镜像校验失败');
}
