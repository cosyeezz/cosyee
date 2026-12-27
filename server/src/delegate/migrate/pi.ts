// Pi 委派会话跨账号迁移：
// 将源账号 PI_CODING_AGENT_DIR（~/.cosyee/pi-accounts/<fromAccountId>）中的会话文件复制到目标账号目录：
// - 必需：sessions/.../<timestamp>_<sessionId>.jsonl（支持 --session-dir 平铺和按 cwd 分目录两种布局）
// - 可选：prompts/<sessionId>.md（Pi 续聊时通过 --append-system-prompt 复用该系统提示词文件）
//
// 不移动、不删除源文件；目标已有同名文件时以源文件最新内容覆盖（支持来回切换），
// 并清理目标 sessions 下同 sessionId 但路径不同的旧副本，避免 Pi 命中旧文件。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { piAccountsRoot } from '../../paths.js';
import { isSafeId } from '../../engine/shared/pathIds.js';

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

function resolvePiAccountDir(accountId: string): string {
  if (!isSafeId(accountId)) throw new Error(`非法的 Pi 账号 id: ${String(accountId)}`);
  const root = path.resolve(piAccountsRoot());
  const abs = path.resolve(root, accountId);
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep) || rel.includes('/')) {
    throw new Error(`非法的 Pi 账号 id: ${accountId}`);
  }
  return abs;
}

function matchesPiSessionFile(fileName: string, sessionId: string): boolean {
  const lower = fileName.toLowerCase();
  const id = sessionId.toLowerCase();
  return lower === `${id}.jsonl` || lower.endsWith(`_${id}.jsonl`);
}

interface SessionHit {
  absPath: string;
  relPath: string;
  mtimeMs: number;
}

function findPiSessions(accountDir: string, sessionId: string): SessionHit[] {
  const sessionsDir = path.join(accountDir, 'sessions');
  const hits: SessionHit[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 4) return;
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
      } else if (e.isFile() && matchesPiSessionFile(e.name, sessionId)) {
        let mtimeMs = 0;
        try { mtimeMs = fs.statSync(full).mtimeMs; } catch { /* ignore */ }
        hits.push({ absPath: full, relPath: path.relative(sessionsDir, full), mtimeMs });
      }
    }
  };
  walk(sessionsDir, 0);
  hits.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return hits;
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export async function migrateSession(o: {
  sessionId: string;
  cwd: string;
  fromAccountId: string;
  toAccountId: string;
}): Promise<{ ok: true; sessionId: string } | { ok: false; reason: string }> {
  const { sessionId, fromAccountId, toAccountId } = o;
  if (!isSafeId(sessionId)) return { ok: false, reason: `非法的 Pi 会话 id: ${String(sessionId)}` };
  if (!isSafeId(fromAccountId)) return { ok: false, reason: `非法的源账号 id: ${String(fromAccountId)}` };
  if (!isSafeId(toAccountId)) return { ok: false, reason: `非法的目标账号 id: ${String(toAccountId)}` };
  if (fromAccountId === toAccountId) return { ok: true, sessionId };

  let fromDir: string;
  let toDir: string;
  try {
    fromDir = resolvePiAccountDir(fromAccountId);
    toDir = resolvePiAccountDir(toAccountId);
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }

  const hits = findPiSessions(fromDir, sessionId);
  const latest = hits[0];
  if (!latest) {
    return { ok: false, reason: `源账号 ${fromAccountId} 中找不到 Pi 会话文件 (${sessionId})` };
  }

  const dstSession = path.join(toDir, 'sessions', latest.relPath);
  try {
    // 1. 主会话 JSONL（必需）
    copyFileAtomic(latest.absPath, dstSession);

    // 清理目标 sessions 下同 sessionId 但路径不同的旧副本
    const existing = findPiSessions(toDir, sessionId);
    const dstResolved = path.resolve(dstSession);
    for (const hit of existing) {
      if (path.resolve(hit.absPath) !== dstResolved) {
        try { fs.rmSync(hit.absPath, { force: true }); } catch { /* ignore */ }
      }
    }

    // 2. 系统提示词文件（可选，Pi 续聊时复用）
    const srcPrompt = path.join(fromDir, 'prompts', `${sessionId}.md`);
    if (isFile(srcPrompt)) {
      copyFileAtomic(srcPrompt, path.join(toDir, 'prompts', `${sessionId}.md`));
    }

    return { ok: true, sessionId };
  } catch (e) {
    return { ok: false, reason: `复制 Pi 会话文件失败: ${e instanceof Error ? e.message : String(e)}` };
  }
}
