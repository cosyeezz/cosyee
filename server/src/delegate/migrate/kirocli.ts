// Kiro CLI（v3 引擎）跨账号会话迁移：
// 会话数据位于 <kirocliHomeRoot>/<accountId>/（KIRO_HOME）下：
// - sessions/<bucket>/<sessionId>/（含 session.json、messages.jsonl 等，跳过 .lock）
// - session-index/<bucket>.jsonl（追加/确保存在 {"op":"add","sessionPath":"<bucket>/<sessionId>","at":...}）
// - cosyee-session-prompts/<sessionId>.txt（可选，Cosyee 持久化的自定义智能体系统提示）
// - cosyee-compact.json（可选，Cosyee 持久化的会话模型与实测窗口映射）
import fs from 'node:fs';
import path from 'node:path';
import { kirocliHomeOf } from '../../accounts/kirocli-env.js';

const SAFE_SESSION_ID = /^[\w.-]{1,200}$/;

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

/** 在 <KIRO_HOME>/sessions/* 中查找包含 <sessionId>/ 的 bucket 目录名 */
function findSessionBucket(sessionsDir: string, sessionId: string): string | null {
  const st = safeLstat(sessionsDir);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
  for (const entry of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
    const candidate = path.join(sessionsDir, entry.name, sessionId);
    const cst = safeLstat(candidate);
    if (cst && !cst.isSymbolicLink() && cst.isDirectory()) return entry.name;
  }
  return null;
}

/** 确保目标账号的 session-index/<bucket>.jsonl 里有一条指向 <bucket>/<sessionId> 的有效 add 记录 */
function syncSessionIndex(fromDir: string, toDir: string, bucket: string, sessionId: string): void {
  const sessionPath = `${bucket}/${sessionId}`;
  let srcAt = Date.now();

  const srcIdx = path.join(fromDir, 'session-index', `${bucket}.jsonl`);
  const srcSt = safeLstat(srcIdx);
  if (srcSt && !srcSt.isSymbolicLink() && srcSt.isFile()) {
    const lines = fs.readFileSync(srcIdx, 'utf8').split(/\r?\n/).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const j = JSON.parse(lines[i]!) as { op?: string; sessionPath?: string; at?: number };
        if (j.sessionPath === sessionPath && j.op === 'add' && typeof j.at === 'number') {
          srcAt = j.at;
          break;
        }
      } catch { /* ignore malformed line */ }
    }
  }

  const dstIdxDir = path.join(toDir, 'session-index');
  fs.mkdirSync(dstIdxDir, { recursive: true });
  const dstIdx = path.join(dstIdxDir, `${bucket}.jsonl`);
  const dstSt = safeLstat(dstIdx);
  let lastOp: string | null = null;
  let needsLeadingNewline = false;
  if (dstSt && !dstSt.isSymbolicLink() && dstSt.isFile()) {
    const raw = fs.readFileSync(dstIdx, 'utf8');
    needsLeadingNewline = raw.length > 0 && !raw.endsWith('\n');
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const j = JSON.parse(line) as { op?: string; sessionPath?: string };
        if (j.sessionPath === sessionPath && typeof j.op === 'string') lastOp = j.op;
      } catch { /* ignore */ }
    }
  }
  if (lastOp === 'add') return;

  const entry = JSON.stringify({ op: 'add', sessionPath, at: srcAt }) + '\n';
  fs.appendFileSync(dstIdx, (needsLeadingNewline ? '\n' : '') + entry, 'utf8');
}

/** 合并 Cosyee 持久化的 cosyee-compact.json 中该会话的模型与对应窗口信息 */
function syncCompactState(fromDir: string, toDir: string, sessionId: string): void {
  const srcFile = path.join(fromDir, 'cosyee-compact.json');
  const st = safeLstat(srcFile);
  if (!st || st.isSymbolicLink() || !st.isFile()) return;
  const src = JSON.parse(fs.readFileSync(srcFile, 'utf8')) as {
    windows?: Record<string, number>;
    sessions?: Record<string, string>;
  };
  const model = typeof src?.sessions?.[sessionId] === 'string' ? src.sessions[sessionId] : null;
  if (!model) return;

  const dstFile = path.join(toDir, 'cosyee-compact.json');
  let dst: { windows: Record<string, number>; sessions: Record<string, string> } = { windows: {}, sessions: {} };
  const dstSt = safeLstat(dstFile);
  if (dstSt && !dstSt.isSymbolicLink() && dstSt.isFile()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(dstFile, 'utf8')) as {
        windows?: Record<string, number>;
        sessions?: Record<string, string>;
      };
      if (parsed?.windows && typeof parsed.windows === 'object') dst.windows = { ...parsed.windows };
      if (parsed?.sessions && typeof parsed.sessions === 'object') dst.sessions = { ...parsed.sessions };
    } catch { /* 重建 */ }
  }
  dst.sessions[sessionId] = model;
  const w = src.windows?.[model];
  if (typeof w === 'number' && w > 0 && !(model in dst.windows)) {
    dst.windows[model] = w;
  }
  fs.mkdirSync(toDir, { recursive: true });
  fs.writeFileSync(dstFile, JSON.stringify(dst));
}

export async function migrateSession(o: MigrateSessionOptions): Promise<MigrateSessionResult> {
  const { sessionId, fromAccountId, toAccountId } = o;
  if (!SAFE_SESSION_ID.test(sessionId) || sessionId === '.' || sessionId === '..' || sessionId.includes('..')) {
    return { ok: false, reason: `非法的 sessionId: ${sessionId}` };
  }

  const fromDir = kirocliHomeOf(fromAccountId);
  const toDir = kirocliHomeOf(toAccountId);
  if (!fromDir || !toDir) {
    return { ok: false, reason: '非法的账号 ID' };
  }

  const fromSessions = path.join(fromDir, 'sessions');
  const bucket = findSessionBucket(fromSessions, sessionId);
  if (!bucket) {
    return { ok: false, reason: `源账号 ${fromAccountId} 中不存在会话目录 sessions/*/${sessionId}` };
  }

  if (fromAccountId === toAccountId) {
    return { ok: true, sessionId };
  }

  try {
    // 1) 复制 sessions/<bucket>/<sessionId>/（跳过 .lock 锁文件）
    const srcSessDir = path.join(fromSessions, bucket, sessionId);
    const dstSessDir = path.join(toDir, 'sessions', bucket, sessionId);
    fs.mkdirSync(path.dirname(dstSessDir), { recursive: true });
    fs.rmSync(dstSessDir, { recursive: true, force: true });
    fs.cpSync(srcSessDir, dstSessDir, {
      recursive: true,
      force: true,
      verbatimSymlinks: true,
      filter: (src) => path.basename(src) !== '.lock',
    });

    // 2) 更新 session-index/<bucket>.jsonl
    syncSessionIndex(fromDir, toDir, bucket, sessionId);

    // 3) 复制 Cosyee 持久化的会话智能体提示词（如存在）
    const srcPrompt = path.join(fromDir, 'cosyee-session-prompts', `${sessionId}.txt`);
    const promptSt = safeLstat(srcPrompt);
    if (promptSt && !promptSt.isSymbolicLink() && promptSt.isFile()) {
      const dstPromptDir = path.join(toDir, 'cosyee-session-prompts');
      fs.mkdirSync(dstPromptDir, { recursive: true });
      fs.copyFileSync(srcPrompt, path.join(dstPromptDir, `${sessionId}.txt`));
    }

    // 4) 合并 Cosyee 持久化的会话模型与窗口缓存（如存在，非致命）
    try {
      syncCompactState(fromDir, toDir, sessionId);
    } catch { /* ignore */ }

    return { ok: true, sessionId };
  } catch (e) {
    return { ok: false, reason: `迁移 Kiro CLI 会话失败: ${e instanceof Error ? e.message : String(e)}` };
  }
}
