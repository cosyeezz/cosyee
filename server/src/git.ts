// 读取 cwd 的 git 分支。失败或非仓库返回 null；detached HEAD 返回短 sha。
// 按 cwd 短时缓存 + stale-while-revalidate，避免频繁起 git 子进程。
import { execFile } from 'node:child_process';

export const GIT_BRANCH_TTL_MS = 5_000;
const GIT_CACHE_MAX = 64;

function git(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: 3000, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
      if (err) return resolve(null);
      const s = String(stdout).trim();
      resolve(s || null);
    });
  });
}

async function fetchGitBranch(cwd: string): Promise<string | null> {
  const name = await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (name && name !== 'HEAD') return name;
  if (name === 'HEAD') {
    // detached：返回短 sha
    return git(cwd, ['rev-parse', '--short', 'HEAD']);
  }
  // 还没有任何提交的新仓库：rev-parse 会失败，但 symbolic-ref 能读到分支名
  return git(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']);
}

interface GitCacheEntry {
  at: number;
  branch: string | null;
  refreshing: Promise<string | null> | null;
}

const branchCache = new Map<string, GitCacheEntry>();
const branchInflight = new Map<string, Promise<string | null>>();

function setCache(key: string, entry: GitCacheEntry): void {
  branchCache.delete(key);
  branchCache.set(key, entry);
  if (branchCache.size > GIT_CACHE_MAX) {
    const oldest = branchCache.keys().next().value;
    if (oldest !== undefined) branchCache.delete(oldest);
  }
}

export function clearGitBranchCache(): void {
  branchCache.clear();
  branchInflight.clear();
}

export async function waitForGitBranchRefresh(): Promise<void> {
  const pending: Promise<unknown>[] = [...branchInflight.values()];
  for (const e of branchCache.values()) {
    if (e.refreshing) pending.push(e.refreshing);
  }
  if (pending.length) await Promise.allSettled(pending);
}

export interface GitBranchOptions {
  ttlMs?: number;
  now?: () => number;
  fetcher?: (cwd: string) => Promise<string | null>;
}

export async function gitBranch(cwd: string, opts: GitBranchOptions = {}): Promise<string | null> {
  const ttlMs = opts.ttlMs ?? GIT_BRANCH_TTL_MS;
  const now = opts.now ?? Date.now;
  const fetcher = opts.fetcher ?? fetchGitBranch;
  const hit = branchCache.get(cwd);
  if (hit) {
    if (now() - hit.at < ttlMs) return hit.branch;
    if (!hit.refreshing) {
      const p = fetcher(cwd)
        .catch(() => hit.branch)
        .then((branch) => {
          setCache(cwd, { at: now(), branch, refreshing: null });
          return branch;
        });
      hit.refreshing = p;
    }
    return hit.branch;
  }
  const existing = branchInflight.get(cwd);
  if (existing) return existing;
  const p = fetcher(cwd)
    .catch(() => null)
    .then((branch) => {
      setCache(cwd, { at: now(), branch, refreshing: null });
      return branch;
    })
    .finally(() => {
      if (branchInflight.get(cwd) === p) branchInflight.delete(cwd);
    });
  branchInflight.set(cwd, p);
  return p;
}
