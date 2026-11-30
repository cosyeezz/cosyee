// 从 GitHub 仓库某个 ref 取一个子目录的快照（文件清单 + 逐个下载），整体替换到本地目录；以及查某路径的最新提交。
// 只访问 api.github.com / raw.githubusercontent.com，请求只带通用 User-Agent。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fetchJsonLimited } from './common.js';

const TREE_MAX_BYTES = 16 * 1024 * 1024;
const FILE_TIMEOUT_MS = 30_000;
const VERSION_FILE = '.version';
const DEFAULT_LIMITS = { fileMax: 512 * 1024, totalMax: 8 * 1024 * 1024, filesMax: 300 };
const MAX_DEPTH = 6;
const SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;
const REF_RE = /^[A-Za-z0-9_][A-Za-z0-9_.+/-]{0,199}$/;
/** prefix 的各段允许以点开头（如 .claude/skills），但不能是 . 或 .. */
const PREFIX_SEGMENT_RE = /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/;
const SHA1_RE = /^[0-9a-f]{40}$/i;

function assertRepo(repo: string): void {
  const name = repo.split('/')[1];
  if (!REPO_RE.test(repo) || name === '.' || name === '..') throw new Error('仓库名格式不对');
}

/** tag、分支名（可带 /）或 40 位 sha */
function assertRef(ref: string): void {
  if (!REF_RE.test(ref) || ref.includes('..') || ref.split('/').some((s) => !s || s.startsWith('.') || s.endsWith('.'))) {
    throw new Error('ref 格式不对');
  }
}

function assertPrefix(prefix: string): void {
  if (!prefix.split('/').every((s) => PREFIX_SEGMENT_RE.test(s))) throw new Error('目录前缀格式不对');
}

function isSafeRelPath(rel: string): boolean {
  const parts = rel.split('/');
  return parts.length <= MAX_DEPTH && parts.every((s) => SEGMENT_RE.test(s));
}

export async function fetchGitHubTree(opts: {
  fetchFn: typeof globalThis.fetch;
  repo: string;
  ref: string;
  prefix: string;
  signal?: AbortSignal;
}): Promise<Array<{ path: string; size: number | null }>> {
  const { fetchFn, repo, ref, prefix, signal } = opts;
  assertRepo(repo);
  assertRef(ref);
  assertPrefix(prefix);
  if (signal?.aborted) throw new Error('已取消');
  // fetchJsonLimited 自带超时信号，这里把调用方的取消信号并进去
  const withSignal: typeof globalThis.fetch = signal
    ? (input, init) => fetchFn(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal })
    : fetchFn;
  let data: unknown;
  try {
    data = await fetchJsonLimited(withSignal, `https://api.github.com/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`, {
      maxBytes: TREE_MAX_BYTES,
    });
  } catch (e) {
    if (signal?.aborted) throw new Error('已取消');
    throw e;
  }
  const items = (data as { tree?: unknown } | null)?.tree;
  if (!Array.isArray(items)) throw new Error('文件清单格式不对');
  return items
    .filter((t): t is { path: string; type: string; size?: unknown } => !!t && typeof t.path === 'string' && t.type === 'blob')
    .filter((t) => t.path.startsWith(`${prefix}/`))
    .map((t) => ({ path: t.path, size: typeof t.size === 'number' ? t.size : null }));
}

/** 读响应内容（二进制安全）；超过 maxBytes 抛错 */
async function readBytesLimited(res: Response, maxBytes: number): Promise<Uint8Array> {
  const tooBig = () => new Error('响应体积超出限制');
  if (Number(res.headers.get('content-length')) > maxBytes) throw tooBig();
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw tooBig();
    return buf;
  }
  // 边读边数，超限立刻停，不先把整个响应读进内存
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => { /* ignore */ });
        throw tooBig();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

async function fetchFileBytes(fetchFn: typeof globalThis.fetch, url: string, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
  if (signal?.aborted) throw new Error('已取消');
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => ac.abort(), FILE_TIMEOUT_MS);
  timer.unref?.();
  try {
    const res = await fetchFn(url, { headers: { 'user-agent': 'cosyee' }, signal: ac.signal });
    if (!res.ok) throw new Error(`下载失败（HTTP ${res.status}）`);
    return await readBytesLimited(res, maxBytes);
  } catch (e) {
    if (signal?.aborted) throw new Error('已取消');
    if (ac.signal.aborted) throw new Error('下载超时');
    throw e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** 用 staged 整体换掉 dest：先挪开旧目录，换不上就挪回去 */
function swapDir(staged: string, dest: string): void {
  if (!fs.existsSync(dest)) {
    fs.renameSync(staged, dest);
    return;
  }
  const old = path.join(path.dirname(dest), `.${path.basename(dest)}-old-${crypto.randomBytes(6).toString('hex')}`);
  fs.renameSync(dest, old);
  try {
    fs.renameSync(staged, dest);
  } catch (e) {
    fs.renameSync(old, dest);
    throw e;
  }
  try {
    fs.rmSync(old, { recursive: true, force: true });
  } catch { /* 新目录已换上，旧目录删不掉（被占用）不算失败 */ }
}

/**
 * 下载 repo 在 ref 下 prefix/ 的文件到 dest（去掉 prefix），并写 dest/.version。任何一步失败 dest 保持原样。
 * required、pathAllow 针对相对 prefix 的路径；不安全、不允许、清单里体积超 fileMax 的文件跳过。
 * filesMax 按清单里 prefix 下的全部文件数算。返回实际写入的文件数。
 */
export async function downloadSnapshot(opts: {
  fetchFn: typeof globalThis.fetch;
  repo: string;
  ref: string;
  prefix: string;
  dest: string;
  limits?: { fileMax: number; totalMax: number; filesMax: number };
  pathAllow?: RegExp;
  required?: string[];
  version: string;
  log?: (line: string) => void;
  signal?: AbortSignal;
}): Promise<{ files: number }> {
  const { fetchFn, repo, ref, prefix, dest, pathAllow, required = [], version, log, signal } = opts;
  const limits = opts.limits ?? DEFAULT_LIMITS;
  const listed = await fetchGitHubTree({ fetchFn, repo, ref, prefix, signal });
  const entries = listed.map((f) => ({ ...f, rel: f.path.slice(prefix.length + 1) }));
  for (const r of required) {
    if (!entries.some((f) => f.rel === r)) throw new Error(`${ref} 里没有 ${prefix}/${r}`);
  }
  if (entries.length > limits.filesMax) throw new Error('文件太多');

  const parent = path.dirname(dest);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const tmp = path.join(parent, `.${path.basename(dest)}-${crypto.randomBytes(6).toString('hex')}`);
  try {
    fs.mkdirSync(tmp, { mode: 0o700 });
    const rawBase = `https://raw.githubusercontent.com/${repo}/${ref.split('/').map(encodeURIComponent).join('/')}`;
    let total = 0;
    let written = 0;
    for (const f of entries) {
      // search 不受 g / y 标志的 lastIndex 影响
      if (!isSafeRelPath(f.rel) || (pathAllow && f.rel.search(pathAllow) < 0)) continue; // 不认识的路径跳过，不写
      if (f.size !== null && f.size > limits.fileMax) continue;
      const bytes = await fetchFileBytes(fetchFn, `${rawBase}/${f.path}`, limits.fileMax, signal);
      total += bytes.byteLength;
      if (total > limits.totalMax) throw new Error('文件总量过大');
      const target = path.join(tmp, f.rel);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.writeFileSync(target, bytes, { mode: 0o600 });
      written++;
    }
    fs.writeFileSync(path.join(tmp, VERSION_FILE), version + '\n', { mode: 0o600 });
    if (signal?.aborted) throw new Error('已取消');
    swapDir(tmp, dest);
    log?.(`[cosyee] 已下载 ${repo}@${ref} 的 ${prefix}/（${written} 个文件）`);
    return { files: written };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** dest/.version 的内容；没有或为空返回 null */
export function readSnapshotVersion(dest: string): string | null {
  try {
    return fs.readFileSync(path.join(dest, VERSION_FILE), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

export async function latestCommitForPath(opts: {
  fetchFn: typeof globalThis.fetch;
  repo: string;
  path: string;
  ref?: string;
}): Promise<{ sha: string; short: string; date: string | null }> {
  const { fetchFn, repo, ref } = opts;
  assertRepo(repo);
  if (ref !== undefined) assertRef(ref);
  const sha = ref === undefined ? '' : `&sha=${encodeURIComponent(ref)}`;
  const data = await fetchJsonLimited(
    fetchFn,
    `https://api.github.com/repos/${repo}/commits?path=${encodeURIComponent(opts.path)}&per_page=1${sha}`,
  );
  if (!Array.isArray(data)) throw new Error('提交记录格式不对');
  if (data.length === 0) throw new Error(`没有找到 ${opts.path} 的提交记录`);
  const first = data[0] as {
    sha?: unknown;
    commit?: { committer?: { date?: unknown } | null; author?: { date?: unknown } | null } | null;
  } | null;
  if (!first || typeof first.sha !== 'string' || !SHA1_RE.test(first.sha)) throw new Error('提交记录格式不对');
  const date = first.commit?.committer?.date ?? first.commit?.author?.date;
  return { sha: first.sha, short: first.sha.slice(0, 7), date: typeof date === 'string' ? date : null };
}
