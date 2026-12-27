// Claude 委派会话跨账号迁移：
// 将源账号子代理配置空间（~/.claude-subagents/<fromAccountId>）中的会话文件复制到目标账号子代理空间，
// 不移动、不删除源文件；目标已有同名文件时以源文件最新内容覆盖（支持同一会话在多个账号间来回切换）。
//
// 复制内容：
// - 必需：projects/<encodedCwd>/<sessionId>.jsonl
// - 可选（存在时复制）：
//   - projects/<encodedCwd>/<sessionId>/（tool-results、subagents 等）
//   - session-env/<sessionId>/
//   - file-history/<sessionId>/
//   - tasks/<sessionId>/
//   - todos/<sessionId>-*（或 <sessionId>.json）
//
// 注：Claude CLI 2.1.x 会话首行虽含 session-owner（accountUuid / organizationUuid），
// 实测跨不同订阅账号 --resume 时 CLI 不校验该字段，原样复制即可恢复。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeDir, subagentAccountDir } from '../../paths.js';
import { encodeCwdCandidates, isSafeId } from '../../engine/shared/pathIds.js';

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

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** 在 fromDir/projects 下定位包含 <sessionId>.jsonl 的项目目录名 */
function findProjectDirName(fromDir: string, cwd: string, sessionId: string): string | null {
  const projectsRoot = path.join(fromDir, 'projects');
  if (!isDir(projectsRoot)) return null;

  const fileName = `${sessionId}.jsonl`;
  const candidates = new Set<string>();
  if (cwd) {
    for (const c of encodeCwdCandidates(cwd)) candidates.add(c);
    try {
      for (const c of encodeCwdCandidates(normalizeDir(cwd))) candidates.add(c);
    } catch { /* ignore */ }
  }

  for (const enc of candidates) {
    if (isFile(path.join(projectsRoot, enc, fileName))) return enc;
  }

  // 兜底：若 cwd 经过符号链接或大小写差异导致编码未直接命中，遍历 projects 下一层目录查找
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(projectsRoot, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (candidates.has(e.name)) continue;
    if (isFile(path.join(projectsRoot, e.name, fileName))) return e.name;
  }
  return null;
}

function copyDirIfExists(src: string, dst: string): void {
  if (!isDir(src)) return;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: true, force: true });
}

export async function migrateSession(o: {
  sessionId: string;
  cwd: string;
  fromAccountId: string;
  toAccountId: string;
}): Promise<{ ok: true; sessionId: string } | { ok: false; reason: string }> {
  const { sessionId, cwd, fromAccountId, toAccountId } = o;
  if (!isSafeId(sessionId)) return { ok: false, reason: `非法的 Claude 会话 id: ${String(sessionId)}` };
  if (!isSafeId(fromAccountId)) return { ok: false, reason: `非法的源账号 id: ${String(fromAccountId)}` };
  if (!isSafeId(toAccountId)) return { ok: false, reason: `非法的目标账号 id: ${String(toAccountId)}` };
  if (fromAccountId === toAccountId) return { ok: true, sessionId };

  let fromDir: string;
  let toDir: string;
  try {
    fromDir = subagentAccountDir(fromAccountId);
    toDir = subagentAccountDir(toAccountId);
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }

  const projectDir = findProjectDirName(fromDir, cwd, sessionId);
  if (!projectDir) {
    return { ok: false, reason: `源账号 ${fromAccountId} 中找不到 Claude 会话文件 ${sessionId}.jsonl` };
  }

  try {
    // 1. 主会话记录（必需）
    const srcJsonl = path.join(fromDir, 'projects', projectDir, `${sessionId}.jsonl`);
    const dstJsonl = path.join(toDir, 'projects', projectDir, `${sessionId}.jsonl`);
    copyFileAtomic(srcJsonl, dstJsonl);

    // 2. 同会话附属目录（tool-results / subagents 等）
    copyDirIfExists(
      path.join(fromDir, 'projects', projectDir, sessionId),
      path.join(toDir, 'projects', projectDir, sessionId),
    );

    // 3. 其它按 sessionId 隔离的可选目录
    for (const sub of ['session-env', 'file-history', 'tasks'] as const) {
      copyDirIfExists(path.join(fromDir, sub, sessionId), path.join(toDir, sub, sessionId));
    }

    // 4. todos 目录下以 <sessionId>- 开头或同名的文件
    const srcTodos = path.join(fromDir, 'todos');
    if (isDir(srcTodos)) {
      const prefix = `${sessionId}-`;
      const exact = `${sessionId}.json`;
      for (const e of fs.readdirSync(srcTodos, { withFileTypes: true })) {
        if (!e.isFile()) continue;
        if (e.name === exact || e.name.startsWith(prefix)) {
          copyFileAtomic(path.join(srcTodos, e.name), path.join(toDir, 'todos', e.name));
        }
      }
    }

    return { ok: true, sessionId };
  } catch (e) {
    return { ok: false, reason: `复制 Claude 会话文件失败: ${e instanceof Error ? e.message : String(e)}` };
  }
}
