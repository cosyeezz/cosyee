// CodeBuddy Code 跨账号会话迁移：
// 会话数据位于 <codebuddyAccountsRoot>/<accountId>/.codebuddy/projects/<encoded-cwd>/ 下：
// - <sessionId>.jsonl（会话主记录）
// - <sessionId>/（可选，例如 tool-results/ 大输出持久化目录）
import fs from 'node:fs';
import path from 'node:path';
import { codebuddyAccountsRoot } from '../../paths.js';

const SAFE_ACCOUNT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface MigrateSessionOptions {
  sessionId: string;
  cwd: string;
  fromAccountId: string;
  toAccountId: string;
}

export type MigrateSessionResult = { ok: true; sessionId: string } | { ok: false; reason: string };

function safeLstat(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function accountDir(accountId: string): string {
  return path.join(path.resolve(codebuddyAccountsRoot()), accountId);
}

/** 在 <home>/.codebuddy/projects/* 中查找包含 <sessionId>.jsonl 的项目子目录名 */
function findProjectBucket(projectsDir: string, sessionId: string): string | null {
  const st = safeLstat(projectsDir);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
  const targetFile = `${sessionId}.jsonl`;
  for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const candidate = path.join(projectsDir, entry.name, targetFile);
    const fst = safeLstat(candidate);
    if (fst && !fst.isSymbolicLink() && fst.isFile()) return entry.name;
  }
  return null;
}

export async function migrateSession(o: MigrateSessionOptions): Promise<MigrateSessionResult> {
  const { sessionId, fromAccountId, toAccountId } = o;
  if (!SAFE_SESSION_ID.test(sessionId)) {
    return { ok: false, reason: `非法的 sessionId: ${sessionId}` };
  }
  if (!SAFE_ACCOUNT_ID.test(fromAccountId) || !SAFE_ACCOUNT_ID.test(toAccountId)) {
    return { ok: false, reason: '非法的账号 ID' };
  }

  const fromProjects = path.join(accountDir(fromAccountId), '.codebuddy', 'projects');
  const bucket = findProjectBucket(fromProjects, sessionId);
  if (!bucket) {
    return { ok: false, reason: `源账号 ${fromAccountId} 中不存在会话文件 ${sessionId}.jsonl` };
  }

  if (fromAccountId === toAccountId) {
    return { ok: true, sessionId };
  }

  try {
    const srcProjDir = path.join(fromProjects, bucket);
    const dstProjDir = path.join(accountDir(toAccountId), '.codebuddy', 'projects', bucket);
    fs.mkdirSync(dstProjDir, { recursive: true });

    // 1) 复制 <sessionId>.jsonl
    fs.copyFileSync(path.join(srcProjDir, `${sessionId}.jsonl`), path.join(dstProjDir, `${sessionId}.jsonl`));

    // 2) 复制 <sessionId>/ 伴随目录（如 tool-results/）
    const srcSub = path.join(srcProjDir, sessionId);
    const subSt = safeLstat(srcSub);
    if (subSt && !subSt.isSymbolicLink() && subSt.isDirectory()) {
      const dstSub = path.join(dstProjDir, sessionId);
      fs.rmSync(dstSub, { recursive: true, force: true });
      fs.cpSync(srcSub, dstSub, { recursive: true, force: true, verbatimSymlinks: true });
    }

    return { ok: true, sessionId };
  } catch (e) {
    return { ok: false, reason: `迁移 CodeBuddy 会话失败: ${e instanceof Error ? e.message : String(e)}` };
  }
}
