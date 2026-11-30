// 管理包（办公 / 工具包）托管依赖用的下载与解包工具：只接受白名单域名的 https 地址，限时限体积，边写边算 sha256。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const DEFAULT_DOWNLOAD_MAX = 800 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30 * 60_000;

/** 允许下载的域名（含跳转前的首个地址；跳转由 fetch 处理） */
export const DOWNLOAD_HOSTS = [
  'github.com',
  'api.github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'nodejs.org',
  'download.documentfoundation.org',
  'downloadarchive.documentfoundation.org',
  'digi.bib.uni-mannheim.de',
];

export interface DownloadOptions {
  fetchFn: typeof globalThis.fetch;
  url: string;
  dest: string;
  signal?: AbortSignal;
  maxBytes?: number;
  timeoutMs?: number;
  hosts?: readonly string[];
  log?: (line: string) => void;
}

export function assertAllowedUrl(url: string, hosts: readonly string[] = DOWNLOAD_HOSTS): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error('下载地址无效');
  }
  if (u.protocol !== 'https:' || !hosts.includes(u.hostname)) throw new Error(`下载地址不在允许范围：${u.hostname}`);
  return u;
}

/** 下载到 dest（先写 dest.part 再改名），返回 sha256 hex */
export async function downloadFile(o: DownloadOptions): Promise<string> {
  assertAllowedUrl(o.url, o.hosts);
  const max = o.maxBytes ?? DEFAULT_DOWNLOAD_MAX;
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  o.signal?.addEventListener('abort', onAbort, { once: true });
  if (o.signal?.aborted) ac.abort();
  const timer = setTimeout(() => ac.abort(), o.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  timer.unref?.();
  const part = `${o.dest}.part`;
  try {
    const res = await o.fetchFn(o.url, { headers: { 'user-agent': 'cosyee' }, signal: ac.signal });
    if (!res.ok) throw new Error(`下载失败（HTTP ${res.status}）`);
    const len = Number(res.headers.get('content-length'));
    if (Number.isFinite(len) && len > max) throw new Error('文件过大，已放弃下载');
    if (!res.body) throw new Error('下载失败（响应没有内容）');
    fs.mkdirSync(path.dirname(o.dest), { recursive: true });
    const hash = crypto.createHash('sha256');
    const fd = fs.openSync(part, 'w', 0o600);
    let bytes = 0;
    try {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
        if (bytes > max) {
          await reader.cancel().catch(() => { /* ignore */ });
          throw new Error('文件过大，已放弃下载');
        }
        hash.update(value);
        let off = 0;
        while (off < value.length) off += fs.writeSync(fd, value, off, value.length - off);
      }
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(part, o.dest);
    o.log?.(`[cosyee] 下载完成 ${(bytes / 1024 / 1024).toFixed(1)} MB`);
    return hash.digest('hex');
  } catch (e) {
    fs.rmSync(part, { force: true });
    if (ac.signal.aborted) throw new Error(o.signal?.aborted ? '已取消' : '下载超时，已终止');
    throw e;
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener('abort', onAbort);
  }
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** 跑一个子进程，逐行回调日志；stdout/stderr 各保留最后 64KB */
export function runProcess(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; onLine?: (line: string) => void; timeoutMs?: number } = {},
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const keep = (prev: string, chunk: string) => (prev + chunk).slice(-64 * 1024);
    let stdout = '';
    let stderr = '';
    const feed = (buf: { rest: string }, chunk: string) => {
      buf.rest += chunk;
      const lines = buf.rest.split(/\r?\n/);
      buf.rest = lines.pop() ?? '';
      for (const l of lines) if (l.trim()) opts.onLine?.(l);
    };
    const ob = { rest: '' };
    const eb = { rest: '' };
    child.stdout.setEncoding('utf8').on('data', (c: string) => { stdout = keep(stdout, c); feed(ob, c); });
    child.stderr.setEncoding('utf8').on('data', (c: string) => { stderr = keep(stderr, c); feed(eb, c); });
    const kill = () => { try { child.kill(); } catch { /* ignore */ } };
    opts.signal?.addEventListener('abort', kill, { once: true });
    const timer = opts.timeoutMs ? setTimeout(kill, opts.timeoutMs) : null;
    timer?.unref?.();
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', kill);
      reject(e);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', kill);
      for (const b of [ob, eb]) if (b.rest.trim()) opts.onLine?.(b.rest);
      if (opts.signal?.aborted) return reject(new Error('已取消'));
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

/** 系统 tar：Windows 用 System32 的 bsdtar（能解 zip，认盘符路径） */
export function tarBin(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? path.join(env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
}

/** 解开 zip / tar.gz / tar.xz 到 outDir */
export async function extractArchive(archive: string, outDir: string, signal?: AbortSignal, log?: (l: string) => void): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true });
  const flags = /\.(tar\.gz|tgz)$/i.test(archive) ? '-xzf' : /\.tar\.xz$/i.test(archive) ? '-xJf' : '-xf';
  const r = await runProcess(tarBin(), [flags, archive, '-C', outDir], { signal, onLine: log });
  if (r.code !== 0) {
    const detail = r.stderr.trim().split(/\r?\n/).pop();
    throw new Error(detail ? `解压失败: ${detail}` : `解压失败（退出码 ${r.code}）`);
  }
}

/** 用 staged 目录整体替换 dest 目录（先挪开旧的，失败挪回去） */
export function replaceDir(staged: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (!fs.existsSync(dest)) {
    fs.renameSync(staged, dest);
    return;
  }
  const old = `${dest}.old-${crypto.randomBytes(4).toString('hex')}`;
  fs.renameSync(dest, old);
  try {
    fs.renameSync(staged, dest);
  } catch (e) {
    fs.renameSync(old, dest);
    throw e;
  }
  try { fs.rmSync(old, { recursive: true, force: true }); } catch { /* 占用时下次清理 */ }
}

/** 在目录树里找第一个名为 name 的文件（最多 depth 层，不跟随符号链接） */
export function findFile(dir: string, name: string, depth = 4): string | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) if (e.isFile() && e.name.toLowerCase() === name.toLowerCase()) return path.join(dir, e.name);
  if (depth <= 0) return null;
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const hit = findFile(path.join(dir, e.name), name, depth - 1);
    if (hit) return hit;
  }
  return null;
}
