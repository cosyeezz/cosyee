// DeepSeek Harness（dsh）跨账号会话迁移：
// 会话数据位于 <dshAccountsRoot>/<accountId>/（DSH_HOME）下：
// - sessions/<encoded-cwd>/<sessionId>/（含 session.v4.jsonl.zstd 或 session.jsonl.zstd 等）
// - storages/session_projcache/sessions/<sessionId>.json（可选，新版会话投影缓存）
// - storages/session_projcache.json（可选，旧版单文件投影缓存，按 tables.sessions[sessionId] 合并）
import fs from 'node:fs';
import path from 'node:path';
import { dshAccountsRoot } from '../../paths.js';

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
  return path.join(path.resolve(dshAccountsRoot()), accountId);
}

/** 在 <DSH_HOME>/sessions/* 中查找包含 <sessionId>/ 的项目子目录名 */
function findSessionBucket(sessionsDir: string, sessionId: string): string | null {
  const st = safeLstat(sessionsDir);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
  for (const entry of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const candidate = path.join(sessionsDir, entry.name, sessionId);
    const cst = safeLstat(candidate);
    if (cst && !cst.isSymbolicLink() && cst.isDirectory()) return entry.name;
  }
  return null;
}

/** 合并旧版单文件 storages/session_projcache.json 中的对应会话记录（如存在） */
function mergeLegacyProjCache(fromDir: string, toDir: string, sessionId: string): void {
  const srcFile = path.join(fromDir, 'storages', 'session_projcache.json');
  const st = safeLstat(srcFile);
  if (!st || st.isSymbolicLink() || !st.isFile()) return;
  const srcData = JSON.parse(fs.readFileSync(srcFile, 'utf8')) as {
    unit?: unknown;
    global?: unknown;
    tables?: { sessions?: Record<string, unknown> };
  };
  const record = srcData?.tables?.sessions?.[sessionId];
  if (!record || typeof record !== 'object') return;

  const dstFile = path.join(toDir, 'storages', 'session_projcache.json');
  fs.mkdirSync(path.dirname(dstFile), { recursive: true });
  let dstData: { unit?: unknown; global?: unknown; tables?: { sessions?: Record<string, unknown> } };
  const dstSt = safeLstat(dstFile);
  if (dstSt && !dstSt.isSymbolicLink() && dstSt.isFile()) {
    try {
      dstData = JSON.parse(fs.readFileSync(dstFile, 'utf8'));
    } catch {
      dstData = { unit: srcData.unit, global: srcData.global ?? null, tables: { sessions: {} } };
    }
  } else {
    dstData = { unit: srcData.unit, global: srcData.global ?? null, tables: { sessions: {} } };
  }
  if (!dstData.tables || typeof dstData.tables !== 'object') dstData.tables = {};
  if (!dstData.tables.sessions || typeof dstData.tables.sessions !== 'object') dstData.tables.sessions = {};
  dstData.tables.sessions[sessionId] = record;
  fs.writeFileSync(dstFile, JSON.stringify(dstData, null, 2));
}

export async function migrateSession(o: MigrateSessionOptions): Promise<MigrateSessionResult> {
  const { sessionId, fromAccountId, toAccountId } = o;
  if (!SAFE_SESSION_ID.test(sessionId)) {
    return { ok: false, reason: `非法的 sessionId: ${sessionId}` };
  }
  if (!SAFE_ACCOUNT_ID.test(fromAccountId) || !SAFE_ACCOUNT_ID.test(toAccountId)) {
    return { ok: false, reason: '非法的账号 ID' };
  }

  const fromDir = accountDir(fromAccountId);
  const toDir = accountDir(toAccountId);
  const fromSessions = path.join(fromDir, 'sessions');
  const bucket = findSessionBucket(fromSessions, sessionId);
  if (!bucket) {
    return { ok: false, reason: `源账号 ${fromAccountId} 中不存在会话目录 sessions/*/${sessionId}` };
  }

  if (fromAccountId === toAccountId) {
    return { ok: true, sessionId };
  }

  try {
    // 1) 复制 sessions/<encoded-cwd>/<sessionId>/
    const srcSessDir = path.join(fromSessions, bucket, sessionId);
    const dstSessDir = path.join(toDir, 'sessions', bucket, sessionId);
    fs.mkdirSync(path.dirname(dstSessDir), { recursive: true });
    fs.rmSync(dstSessDir, { recursive: true, force: true });
    fs.cpSync(srcSessDir, dstSessDir, { recursive: true, force: true, verbatimSymlinks: true });

    // 2) 复制 storages/session_projcache/sessions/<sessionId>.json（如存在）
    const srcProj = path.join(fromDir, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`);
    const projSt = safeLstat(srcProj);
    if (projSt && !projSt.isSymbolicLink() && projSt.isFile()) {
      const dstProjDir = path.join(toDir, 'storages', 'session_projcache', 'sessions');
      fs.mkdirSync(dstProjDir, { recursive: true });
      fs.copyFileSync(srcProj, path.join(dstProjDir, `${sessionId}.json`));
    }

    // 3) 合并旧版 storages/session_projcache.json 中该会话记录（如存在，非致命）
    try {
      mergeLegacyProjCache(fromDir, toDir, sessionId);
    } catch { /* 投影缓存可由 dsh 重建，不影响 resume */ }

    return { ok: true, sessionId };
  } catch (e) {
    return { ok: false, reason: `迁移 dsh 会话失败: ${e instanceof Error ? e.message : String(e)}` };
  }
}
