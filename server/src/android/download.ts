// 安卓组件的下载与解压：只放行指定域名，流式算哈希，残片不续传（先删再从 0 下），zip 用系统 tar 解。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { runProcess } from '../video/proc.js';

export type Runner = typeof runProcess;

export interface DownloadOpts {
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
  algo: 'sha1' | 'sha256';
  /** 期望哈希（小写十六进制）；不给就只算不比 */
  expect?: string;
  size?: number;
  /** 允许的域名（含跳转后的最终地址） */
  hosts: readonly string[];
  onProgress?: (done: number, total: number | null) => void;
}

const hostOk = (url: string, hosts: readonly string[]) => {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && hosts.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
  } catch {
    return false;
  }
};

/** 下载到 dest（先写 dest.part，校验通过才改名），返回实际哈希 */
export async function downloadFile(url: string, dest: string, o: DownloadOpts): Promise<string> {
  if (!hostOk(url, o.hosts)) throw new Error(`不允许的下载地址：${url}`);
  const part = `${dest}.part`;
  fs.rmSync(part, { force: true });
  fs.rmSync(dest, { force: true });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const res = await (o.fetch ?? fetch)(url, { headers: { 'User-Agent': 'cosyee' }, redirect: 'follow', signal: o.signal });
  if (!res.ok || !res.body) throw new Error(`下载失败（HTTP ${res.status}）：${url}`);
  if (res.url && !hostOk(res.url, o.hosts)) throw new Error(`下载被跳转到不允许的地址：${res.url}`);
  const lenHeader = Number(res.headers.get('content-length'));
  const total = o.size ?? (Number.isFinite(lenHeader) && lenHeader > 0 ? lenHeader : null);
  const hash = crypto.createHash(o.algo);
  const fd = fs.openSync(part, 'w');
  let done = 0;
  let last = 0;
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      const buf = Buffer.from(value);
      hash.update(buf);
      let off = 0;
      while (off < buf.length) off += fs.writeSync(fd, buf, off);
      done += buf.length;
      const now = Date.now();
      if (o.onProgress && now - last > 500) {
        last = now;
        o.onProgress(done, total);
      }
    }
  } catch (e) {
    fs.closeSync(fd);
    fs.rmSync(part, { force: true });
    throw e;
  }
  fs.closeSync(fd);
  o.onProgress?.(done, total);
  const got = hash.digest('hex');
  if (o.size !== undefined && done !== o.size) {
    fs.rmSync(part, { force: true });
    throw new Error(`下载不完整（${done} / ${o.size} 字节），已删除残片，可重试`);
  }
  if (o.expect && got !== o.expect.toLowerCase()) {
    fs.rmSync(part, { force: true });
    throw new Error(`校验失败（${o.algo} 不一致），已删除残片，可重试`);
  }
  fs.renameSync(part, dest);
  return got;
}

/** Windows 用系统自带的 bsdtar（%SystemRoot%\System32\tar.exe，认 zip）；其它平台用 PATH 里的 tar */
export function tarBin(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return 'tar';
  return path.win32.join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', 'tar.exe');
}

/** 解压到 out（out 必须为空或不存在） */
export async function extractArchive(
  archive: string,
  out: string,
  o: { runner?: Runner; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; signal?: AbortSignal },
): Promise<void> {
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const env = o.env ?? process.env;
  const r = await (o.runner ?? runProcess)(tarBin(env, o.platform ?? process.platform), ['-xf', archive, '-C', out], {
    signal: o.signal,
    timeoutMs: 60 * 60_000,
  });
  if (r.code !== 0) throw new Error(`解压失败：${(r.stderr || r.stdout).trim().slice(0, 300) || `退出码 ${r.code}`}`);
}

/** 解压目录里唯一的顶层目录（SDK 包的 zip 都是一层目录包着）；不是一层时返回 out 本身 */
export function singleTopDir(out: string): string {
  const entries = fs.readdirSync(out, { withFileTypes: true }).filter((e) => !e.name.startsWith('__MACOSX'));
  if (entries.length === 1 && entries[0]!.isDirectory()) return path.join(out, entries[0]!.name);
  return out;
}

/** 用 src 替换 dest：旧的先挪成 .old，新的改名到位后再删旧的；改名失败就回滚 */
export function replaceDir(src: string, dest: string): void {
  const old = `${dest}.old-${process.pid}`;
  fs.rmSync(old, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const had = fs.existsSync(dest);
  if (had) fs.renameSync(dest, old);
  try {
    fs.renameSync(src, dest);
  } catch (e) {
    if (had) fs.renameSync(old, dest);
    throw e;
  }
  if (had) fs.rmSync(old, { recursive: true, force: true });
}
