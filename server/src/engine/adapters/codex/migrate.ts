// Codex 委派会话跨账号迁移：
// 将源账号 CODEX_HOME（~/.cosyee/codex-accounts/<fromAccountId>）中的 rollout 文件复制到目标账号 CODEX_HOME
// 相同相对路径下（如 sessions/YYYY/MM/DD/rollout-<ts>-<threadId>.jsonl 或 .jsonl.zst），
// 不移动、不删除源文件；目标已有同名文件时以源文件最新内容覆盖（支持来回切换），
// 并清理目标 sessions 下同 threadId 但路径不同的旧副本，避免产生重复 rollout。
//
// 注：实测 codex-cli 0.172.0 app-server 的 thread/resume 在目标账号已有 state_5.sqlite 且不含该 thread 记录时，
// 仍会自动从 CODEX_HOME/sessions 下按 threadId 找到并加载 rollout 历史，无需改写 rollout 内容或直接操作 sqlite。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function copyFileAtomic(src: string, dst: string): void {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.copyFileSync(src, tmp);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, dst);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (i >= 5 || !code || !RETRY_CODES.has(code)) {
        try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
        throw e;
      }
      const until = Date.now() + 30 * (i + 1);
      while (Date.now() < until) { /* Windows 目标被占用时短暂重试 */ }
    }
  }
}

function resolveCodexAccountDir(accountId: string, base: string, isSafeId: (id: string) => boolean): string {
  if (!isSafeId(accountId)) throw new Error(`非法的 Codex 账号 id: ${String(accountId)}`);
  const root = path.resolve(base);
  const abs = path.resolve(root, accountId);
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep) || rel.includes('/')) {
    throw new Error(`非法的 Codex 账号 id: ${accountId}`);
  }
  return abs;
}

function matchesThreadRollout(fileName: string, threadId: string): boolean {
  const lower = fileName.toLowerCase();
  const id = threadId.toLowerCase();
  return (
    lower === `${id}.jsonl` ||
    lower === `${id}.jsonl.zst` ||
    lower.endsWith(`-${id}.jsonl`) ||
    lower.endsWith(`-${id}.jsonl.zst`)
  );
}

interface RolloutHit {
  absPath: string;
  relPath: string;
  mtimeMs: number;
}

/** 递归扫描 baseDir/subDir 下所有匹配 threadId 的 rollout 文件 */
function findRollouts(baseDir: string, subDir: string, threadId: string): RolloutHit[] {
  const startDir = path.join(baseDir, subDir);
  const hits: RolloutHit[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 6) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(full, depth + 1);
      } else if (e.isFile() && matchesThreadRollout(e.name, threadId)) {
        let mtimeMs = 0;
        try { mtimeMs = fs.statSync(full).mtimeMs; } catch { /* ignore */ }
        hits.push({ absPath: full, relPath: path.relative(baseDir, full), mtimeMs });
      }
    }
  };
  walk(startDir, 0);
  hits.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return hits;
}

export async function migrateSession(o: {
  root: string;
  sessionId: string;
  cwd: string;
  fromAccountId: string;
  toAccountId: string;
}, isSafeId: (id: string) => boolean): Promise<{ ok: true; sessionId: string } | { ok: false; reason: string }> {
  const { sessionId, fromAccountId, toAccountId } = o;
  if (!isSafeId(sessionId)) return { ok: false, reason: `非法的 Codex threadId: ${String(sessionId)}` };
  if (!isSafeId(fromAccountId)) return { ok: false, reason: `非法的源账号 id: ${String(fromAccountId)}` };
  if (!isSafeId(toAccountId)) return { ok: false, reason: `非法的目标账号 id: ${String(toAccountId)}` };
  if (fromAccountId === toAccountId) return { ok: true, sessionId };

  let fromDir: string;
  let toDir: string;
  try {
    fromDir = resolveCodexAccountDir(fromAccountId, o.root, isSafeId);
    toDir = resolveCodexAccountDir(toAccountId, o.root, isSafeId);
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }

  let hits = findRollouts(fromDir, 'sessions', sessionId);
  if (!hits.length) {
    hits = findRollouts(fromDir, 'archived_sessions', sessionId);
  }
  const latest = hits[0];
  if (!latest) {
    return { ok: false, reason: `源账号 ${fromAccountId} 中找不到 Codex rollout 文件 (${sessionId})` };
  }

  // 若源在 archived_sessions，复制到目标时也放进 sessions（保证 thread/resume 能直接扫描到）
  const targetRel = latest.relPath.startsWith(`archived_sessions${path.sep}`)
    ? path.join('sessions', latest.relPath.slice(`archived_sessions${path.sep}`.length))
    : latest.relPath;
  const dstPath = path.join(toDir, targetRel);

  try {
    copyFileAtomic(latest.absPath, dstPath);

    // 清理目标 sessions 下同 threadId 但路径不同的旧副本（例如 .jsonl 与 .jsonl.zst 并存）
    const existing = findRollouts(toDir, 'sessions', sessionId);
    const dstResolved = path.resolve(dstPath);
    for (const hit of existing) {
      if (path.resolve(hit.absPath) !== dstResolved) {
        try { fs.rmSync(hit.absPath, { force: true }); } catch { /* ignore */ }
      }
    }

    return { ok: true, sessionId };
  } catch (e) {
    return { ok: false, reason: `复制 Codex rollout 文件失败: ${e instanceof Error ? e.message : String(e)}` };
  }
}
