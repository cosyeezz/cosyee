// CodeBuddy 按模型限额观测的持久化与 CLI transcript 回填。
// 数据源只有每次模型响应的 usage.quota {model, percent, reset_at}；CLI 会把它落盘在账号目录
// <dir>/.codebuddy/projects/<proj>/<sessionId>.jsonl 的 providerData.rawUsage.quota（很多行是 null）。
// 这里只读 transcript 尾部，绝不读 / 存任何凭据。
import fs from 'node:fs';
import path from 'node:path';
import type { CodeBuddyQuotaObserved } from '@cosyee/shared';
import { parseCodeBuddyQuota } from '../engine/adapters/codebuddy/requestUsage.js';

/** 只看最近这么久修改过的 transcript */
export const TRANSCRIPT_MAX_AGE_MS = 3 * 24 * 3600_000;
/** 每账号最多扫这么多个文件（mtime 倒序） */
export const TRANSCRIPT_MAX_FILES = 20;
/** 每个文件只读最后这么多字节 */
export const TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;

type Store = Record<string, CodeBuddyQuotaObserved[]>;

/** 文件没有可信身份，不能独立证明归属。重开及换代均以当前 SQL 行的模型观测为准。 */
export function currentModelQuota(value: unknown, now: number): CodeBuddyQuotaObserved[] {
  if (!Array.isArray(value)) return [];
  return value.map(q => q && typeof q === 'object' ? parseObserved(q, now) : null)
    .filter((q): q is CodeBuddyQuotaObserved => !!q && q.at <= now)
    .sort((a, b) => b.at - a.at);
}

/** 读持久化文件；格式不对、过期（resetAt<=now）的丢弃 */
export function loadQuotaFile(file: string, now: number): Map<string, Map<string, CodeBuddyQuotaObserved>> {
  const out = new Map<string, Map<string, CodeBuddyQuotaObserved>>();
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return out;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, arr] of Object.entries(raw as Store)) {
    if (!Array.isArray(arr)) continue;
    for (const e of arr) {
      if (!e || typeof e !== 'object') continue;
      const q = parseObserved(e, now);
      if (!q) continue;
      let m = out.get(id);
      if (!m) out.set(id, (m = new Map()));
      const prev = m.get(q.model);
      if (!prev || q.at >= prev.at) m.set(q.model, q);
    }
  }
  return out;
}

function parseObserved(e: unknown, now: number): CodeBuddyQuotaObserved | null {
  const o = e as Record<string, unknown>;
  if (typeof o.model !== 'string' || !o.model) return null;
  if (typeof o.percent !== 'number' || !Number.isFinite(o.percent)) return null;
  const resetAt = typeof o.resetAt === 'number' && Number.isFinite(o.resetAt) ? o.resetAt : null;
  if (resetAt !== null && resetAt <= now) return null;
  const at = typeof o.at === 'number' && Number.isFinite(o.at) ? o.at : 0;
  return { model: o.model.slice(0, 80), percent: Math.max(0, Math.min(100, o.percent)), resetAt, at };
}

/** 原子写（临时文件 + rename）；失败静默 */
export function saveQuotaFile(file: string, data: Map<string, Map<string, CodeBuddyQuotaObserved>>, now: number): void {
  const store: Store = {};
  for (const [id, m] of data) {
    const arr = [...m.values()].filter((q) => q.resetAt === null || q.resetAt > now);
    if (arr.length) store[id] = arr;
  }
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(store), 'utf8');
    fs.renameSync(tmp, file);
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch { /* ignore */ }
  }
}

async function readTail(file: string, size: number): Promise<string> {
  const len = Math.min(size, TRANSCRIPT_TAIL_BYTES);
  const fh = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fh.read(buf, 0, len, size - len);
    return buf.toString('utf8', 0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** 扫账号目录下最近的 transcript，返回每个模型最新的非空、未过期 quota */
export async function scanTranscriptQuota(accountDir: string, now: number): Promise<CodeBuddyQuotaObserved[]> {
  const projects = path.join(accountDir, '.codebuddy', 'projects');
  const files: Array<{ file: string; mtime: number; size: number }> = [];
  try {
    for (const p of await fs.promises.readdir(projects, { withFileTypes: true })) {
      if (!p.isDirectory()) continue;
      const pdir = path.join(projects, p.name);
      let names: string[];
      try {
        names = await fs.promises.readdir(pdir);
      } catch {
        continue;
      }
      for (const n of names) {
        if (!n.endsWith('.jsonl')) continue;
        const file = path.join(pdir, n);
        try {
          const st = await fs.promises.stat(file);
          if (st.isFile() && st.mtimeMs >= now - TRANSCRIPT_MAX_AGE_MS) files.push({ file, mtime: st.mtimeMs, size: st.size });
        } catch { /* 文件消失 */ }
      }
    }
  } catch {
    return [];
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const best = new Map<string, CodeBuddyQuotaObserved>();
  for (const f of files.slice(0, TRANSCRIPT_MAX_FILES)) {
    let text: string;
    try {
      text = await readTail(f.file, f.size);
    } catch {
      continue;
    }
    const lines = text.split('\n');
    // 从尾部截取时第一行可能不完整
    if (f.size > TRANSCRIPT_TAIL_BYTES) lines.shift();
    const seen = new Set<string>();
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!;
      if (!line.includes('"quota":{')) continue;
      let j: any;
      try {
        j = JSON.parse(line);
      } catch {
        continue;
      }
      const q = parseCodeBuddyQuota(j?.providerData?.rawUsage?.quota);
      if (!q || q.resetAt === null || q.resetAt <= now || seen.has(q.model)) continue;
      seen.add(q.model); // 文件内倒序，第一条即最新
      const at = typeof j.timestamp === 'number' && j.timestamp > 0 ? j.timestamp : f.mtime;
      const prev = best.get(q.model);
      if (!prev || at > prev.at) best.set(q.model, { model: q.model, percent: q.percent, resetAt: q.resetAt, at });
    }
  }
  return [...best.values()];
}
