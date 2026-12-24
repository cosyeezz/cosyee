// Antigravity（agy）跨账号会话迁移：
// 会话数据位于 <agyAccountsRoot>/<accountId>/ 下：
// - conversations/<sid>.db（及可选 .db-wal / .db-shm / .pb）
// - brain/<sid>/（可选，artifact / scratch 等）
// - annotations/<sid>.pbtxt（可选）
// - conversation_summaries.db（可选，conversation_summaries 表，按 conversation_id 同步并将 app_data_dir 改写为目标账号 id）
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync as DatabaseSyncType, SQLInputValue } from 'node:sqlite';
import { agyAccountsRoot } from '../../paths.js';

const require = createRequire(import.meta.url);
function loadSqlite(): { DatabaseSync: typeof DatabaseSyncType } | null {
  try {
    return require('node:sqlite') as { DatabaseSync: typeof DatabaseSyncType };
  } catch {
    return null;
  }
}

const SAFE_ACCOUNT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface MigrateSessionOptions {
  sessionId: string;
  cwd: string;
  fromAccountId: string;
  toAccountId: string;
  /** 两个账号所在的根目录，默认本机登录的账号根 */
  root?: string;
}

export type MigrateSessionResult = { ok: true; sessionId: string } | { ok: false; reason: string };

function safeLstat(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function accountDir(accountId: string, root = agyAccountsRoot()): string {
  return path.join(path.resolve(root), accountId);
}

/** 将源账号 conversation_summaries.db 中该会话的摘要行同步到目标账号，并将 app_data_dir 改写为目标账号 id */
function syncSummaryRow(fromDir: string, toDir: string, sessionId: string, toAccountId: string): void {
  const srcPath = path.join(fromDir, 'conversation_summaries.db');
  const srcSt = safeLstat(srcPath);
  if (!srcSt || srcSt.isSymbolicLink() || !srcSt.isFile()) return;

  const sqlite = loadSqlite();
  if (!sqlite) return;
  const { DatabaseSync } = sqlite;

  let srcDb: DatabaseSyncType | null = null;
  let dstDb: DatabaseSyncType | null = null;
  try {
    try {
      srcDb = new DatabaseSync(srcPath, { readOnly: true });
    } catch {
      // WAL 模式且尚未生成 -shm 时 readOnly 可能失败，退回普通模式（只执行 SELECT）
      srcDb = new DatabaseSync(srcPath);
    }

    const tableMeta = srcDb
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summaries'")
      .get() as { sql?: string } | undefined;
    if (!tableMeta?.sql) return;

    const row = srcDb
      .prepare('SELECT * FROM conversation_summaries WHERE conversation_id = ?')
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!row) return;

    fs.mkdirSync(toDir, { recursive: true });
    const dstPath = path.join(toDir, 'conversation_summaries.db');
    dstDb = new DatabaseSync(dstPath);

    const dstTable = dstDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summaries'")
      .get() as { name?: string } | undefined;
    if (!dstTable?.name) {
      dstDb.exec(tableMeta.sql);
    }

    const dstCols = (
      dstDb.prepare('PRAGMA table_info(conversation_summaries)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    const cols = dstCols.filter((c) => Object.prototype.hasOwnProperty.call(row, c));
    if (!cols.length) return;

    const values: SQLInputValue[] = cols.map((c) => {
      if (c === 'app_data_dir') return toAccountId;
      const v = row[c];
      return (v === undefined ? null : v) as SQLInputValue;
    });
    const placeholders = cols.map(() => '?').join(', ');
    const quotedCols = cols.map((c) => `"${c.replace(/"/g, '""')}"`).join(', ');
    dstDb.prepare(`INSERT OR REPLACE INTO conversation_summaries (${quotedCols}) VALUES (${placeholders})`).run(...values);
  } finally {
    try { srcDb?.close(); } catch { /* ignore */ }
    try { dstDb?.close(); } catch { /* ignore */ }
  }
}

export async function migrateSession(o: MigrateSessionOptions): Promise<MigrateSessionResult> {
  const { sessionId, fromAccountId, toAccountId } = o;
  if (!SAFE_SESSION_ID.test(sessionId)) {
    return { ok: false, reason: `非法的 sessionId: ${sessionId}` };
  }
  if (!SAFE_ACCOUNT_ID.test(fromAccountId) || !SAFE_ACCOUNT_ID.test(toAccountId)) {
    return { ok: false, reason: '非法的账号 ID' };
  }

  const fromDir = accountDir(fromAccountId, o.root);
  const toDir = accountDir(toAccountId, o.root);
  const srcConvDir = path.join(fromDir, 'conversations');
  const srcDb = path.join(srcConvDir, `${sessionId}.db`);
  const srcDbSt = safeLstat(srcDb);
  if (!srcDbSt || srcDbSt.isSymbolicLink() || !srcDbSt.isFile()) {
    return { ok: false, reason: `源账号 ${fromAccountId} 中不存在会话文件 conversations/${sessionId}.db` };
  }

  if (fromAccountId === toAccountId) {
    return { ok: true, sessionId };
  }

  try {
    // 1) 复制 conversations/<sid>.db 及其 WAL/SHM/PB 伴随文件
    const dstConvDir = path.join(toDir, 'conversations');
    fs.mkdirSync(dstConvDir, { recursive: true });

    // 先清理目标可能残留的旧 WAL / SHM，避免覆盖 .db 后旧 WAL 污染数据
    for (const suffix of ['.db-wal', '.db-shm']) {
      const stale = path.join(dstConvDir, `${sessionId}${suffix}`);
      const st = safeLstat(stale);
      if (st && !st.isDirectory()) fs.unlinkSync(stale);
    }

    for (const suffix of ['.db', '.db-wal', '.db-shm', '.pb']) {
      const srcFile = path.join(srcConvDir, `${sessionId}${suffix}`);
      const st = safeLstat(srcFile);
      if (!st || st.isSymbolicLink() || !st.isFile()) continue;
      fs.copyFileSync(srcFile, path.join(dstConvDir, `${sessionId}${suffix}`));
    }

    // 2) 复制 brain/<sid>/（如存在）
    const srcBrain = path.join(fromDir, 'brain', sessionId);
    const brainSt = safeLstat(srcBrain);
    if (brainSt && !brainSt.isSymbolicLink() && brainSt.isDirectory()) {
      const dstBrain = path.join(toDir, 'brain', sessionId);
      fs.mkdirSync(path.dirname(dstBrain), { recursive: true });
      fs.rmSync(dstBrain, { recursive: true, force: true });
      fs.cpSync(srcBrain, dstBrain, { recursive: true, force: true, verbatimSymlinks: true });
    }

    // 3) 复制 annotations/<sid>.pbtxt（如存在）
    const srcAnn = path.join(fromDir, 'annotations', `${sessionId}.pbtxt`);
    const annSt = safeLstat(srcAnn);
    if (annSt && !annSt.isSymbolicLink() && annSt.isFile()) {
      const dstAnnDir = path.join(toDir, 'annotations');
      fs.mkdirSync(dstAnnDir, { recursive: true });
      fs.copyFileSync(srcAnn, path.join(dstAnnDir, `${sessionId}.pbtxt`));
    }

    // 4) 同步 conversation_summaries.db 中对应记录（非致命，失败不阻断迁移）
    try {
      syncSummaryRow(fromDir, toDir, sessionId, toAccountId);
    } catch { /* 摘要表缺失或被锁时不影响主会话库恢复 */ }

    return { ok: true, sessionId };
  } catch (e) {
    return { ok: false, reason: `迁移 agy 会话失败: ${e instanceof Error ? e.message : String(e)}` };
  }
}
