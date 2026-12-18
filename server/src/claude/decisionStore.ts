// 主会话纪要持久化：每会话一个 Markdown 列表文件 <state目录>/decisions/<sessionId>.md，每条一行 `- 文本`。
// 同步原子落盘，列表为空时删除文件；旧版 .json 只读兼容，首次写入时写 .md 并删 .json。
// 压缩后通过 renderDecisions 重新注入上下文。
import fs from 'node:fs';
import path from 'node:path';
import type { Decision, DecisionArchiveVersion } from '@cosyee/shared';
import { isSafeId } from '../paths.js';

export const MAX_DECISIONS_PER_SESSION = 200;
export const MAX_DECISION_LEN = 1000;

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function writeTextAtomicSync(file: string, content: string, tmpSuffix: string): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${tmpSuffix}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (i >= 5) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch { /* ignore */ }
        throw e;
      }
      try {
        Atomics.wait(SLEEP_BUF, 0, 0, 10 * (i + 1));
      } catch { /* ignore */ }
    }
  }
}

/** 文本内换行折成空格，去掉首尾空白 */
function normalizeText(text: string): string {
  return text.replace(/\r?\n+/g, ' ').trim();
}

/** 最浅缩进的列表项分条，子项并入父项，独立标题留给下一条。 */
export function parseDecisionsMarkdown(raw: string): string[] {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const bullet = /^(\s*)-\s+/;
  let minIndent = Infinity;
  for (const line of lines) {
    const match = bullet.exec(line);
    if (match) minIndent = Math.min(minIndent, match[1]!.length);
  }
  if (minIndent === Infinity) return lines.map((line) => line.trim()).filter(Boolean);

  const out: string[] = [];
  const heading = /^(?:【[^】]*】$|#)|^[\p{P}\s]+$/u;
  // 落盘后再读，行首的 # 会让整条纪要再次被识别为标题。
  const asPrefix = (text: string) => text.replace(/^#+\s*(.*)$/, '【$1】');
  let prefix = '';
  let current = '';
  let hasChild = false;
  function flush() {
    if (!current) return;
    if (!hasChild && (heading.test(current) || /[：:]$/.test(current))) {
      prefix += asPrefix(current);
    } else {
      out.push(prefix + current);
      prefix = '';
    }
    current = '';
    hasChild = false;
  }

  for (const line of lines) {
    const match = bullet.exec(line);
    const text = line.slice(match?.[0].length ?? 0).trim();
    if (!text) continue;
    if (match && match[1]!.length === minIndent) {
      flush();
      current = text;
    } else if (match) {
      const separator = !current || /[；。，：;,.:]$/.test(current) ? '' : '；';
      current += separator + text;
      hasChild = true;
    } else if (heading.test(text) || (text.length <= 40 && /[：:]$/.test(text))) {
      flush();
      prefix += asPrefix(text);
    } else {
      current = current ? current + ' ' + text : text;
    }
  }
  flush();
  return out;
}

function serializeDecisionsMarkdown(items: readonly Decision[]): string {
  return `${items.map((item) => `- ${normalizeText(item.text)}`).join('\n')}\n`;
}

const ARCHIVE_HEADING_RE = /^## 第 (\d+) 版 · (\S+) · (\d+) → (\d+)\s*$/;

function parseDecisionArchive(raw: string): DecisionArchiveVersion[] {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const versions: DecisionArchiveVersion[] = [];
  let current: { version: number; at: string; from: number; to: number; lines: string[] } | null = null;
  const flush = () => {
    if (!current) return;
    const items: string[] = [];
    for (const line of current.lines) {
      if (!line.startsWith('- ')) continue;
      const text = normalizeText(line.slice(2));
      if (text) items.push(text);
    }
    versions.push({ version: current.version, at: current.at, from: current.from, to: current.to, items });
    current = null;
  };
  for (const line of lines) {
    const m = ARCHIVE_HEADING_RE.exec(line);
    if (m) {
      flush();
      current = {
        version: Number(m[1]),
        at: m[2]!,
        from: Number(m[3]),
        to: Number(m[4]),
        lines: [],
      };
    } else if (current) {
      current.lines.push(line);
    }
  }
  flush();
  return versions;
}

function sameDecisionTexts(a: readonly Decision[], b: readonly Decision[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.text !== b[i]!.text) return false;
  }
  return true;
}

function readLegacyJson(file: string): Decision[] {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
    const list = (raw as { items?: unknown }).items;
    if (!Array.isArray(list)) return [];
    const entries: { n: number; text: string; at: number; replaces?: number }[] = [];
    const seen = new Set<number>();
    for (const entry of list) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const r = entry as Record<string, unknown>;
      if (typeof r.n !== 'number' || !Number.isInteger(r.n) || r.n < 1 || seen.has(r.n)) continue;
      if (typeof r.decision !== 'string') continue;
      const text = normalizeText(r.decision).slice(0, MAX_DECISION_LEN);
      if (!text) continue;
      seen.add(r.n);
      const at = typeof r.at === 'number' && Number.isFinite(r.at) ? r.at : 0;
      const replaces = typeof r.replaces === 'number' && Number.isInteger(r.replaces) && r.replaces >= 1 ? r.replaces : undefined;
      entries.push({ n: r.n, text, at, ...(replaces !== undefined ? { replaces } : {}) });
    }
    entries.sort((a, b) => a.n - b.n);
    const replaced = new Set<number>();
    for (const e of entries) {
      if (e.replaces !== undefined) replaced.add(e.replaces);
    }
    return entries
      .filter((e) => !replaced.has(e.n))
      .slice(0, MAX_DECISIONS_PER_SESSION)
      .map((e) => ({ text: e.text, at: e.at }));
  } catch {
    return [];
  }
}

/**
 * 将纪要渲染为压缩后重注入的上下文段落。
 * 没有条目时返回空串。
 */
export function renderDecisions(items: readonly Decision[], archivePath?: string): string {
  if (items.length === 0) return '';
  const header = '【纪要】（压缩前记录的信息；后面的与前面冲突时以后面为准）';
  const lines = items.map((item) => `- ${item.text}`);
  if (archivePath) {
    try {
      if (fs.existsSync(archivePath)) {
        lines.push(`整理前的完整纪要已归档在 ${archivePath}，确认缺信息时可读取。`);
      }
    } catch { /* ignore */ }
  }
  return [header, ...lines].join('\n');
}

export type AppendDecisionResult =
  | { ok: true; added: Decision[]; count: number; items: Decision[] }
  | { ok: false; error: string };

export type ReplaceDecisionsResult =
  | { ok: true; count: number; items: Decision[] }
  | { ok: false; error: string };

export class DecisionStore {
  readonly dir: string;
  private tmpSeq = 0;
  private readonly mem = new Map<string, { raw: string; items: Decision[] }>();

  constructor(stateDir: string) {
    this.dir = path.join(stateDir, 'decisions');
  }

  filePath(sessionId: string): string {
    if (!isSafeId(sessionId)) throw new Error(`非法的 sessionId: ${sessionId}`);
    return path.join(this.dir, `${sessionId}.md`);
  }

  legacyJsonPath(sessionId: string): string {
    if (!isSafeId(sessionId)) throw new Error(`非法的 sessionId: ${sessionId}`);
    return path.join(this.dir, `${sessionId}.json`);
  }

  archivePath(sessionId: string): string {
    if (!isSafeId(sessionId)) throw new Error(`非法的 sessionId: ${sessionId}`);
    return path.resolve(this.dir, `${sessionId}.archive.md`);
  }

  list(sessionId: string): Decision[] {
    if (!isSafeId(sessionId)) return [];
    const mdFile = this.filePath(sessionId);
    if (fs.existsSync(mdFile)) {
      try {
        const raw = fs.readFileSync(mdFile, 'utf8');
        const cached = this.mem.get(sessionId);
        if (cached && cached.raw === raw) {
          return cached.items.map((x) => ({ ...x }));
        }
        const mtime = Math.floor(fs.statSync(mdFile).mtimeMs);
        const items = parseDecisionsMarkdown(raw)
          .slice(0, MAX_DECISIONS_PER_SESSION)
          .map((t) => ({ text: t.slice(0, MAX_DECISION_LEN), at: mtime }));
        this.mem.set(sessionId, { raw, items });
        return items.map((x) => ({ ...x }));
      } catch {
        return [];
      }
    }
    this.mem.delete(sessionId);
    const jsonFile = this.legacyJsonPath(sessionId);
    if (fs.existsSync(jsonFile)) {
      return readLegacyJson(jsonFile);
    }
    return [];
  }

  private write(sessionId: string, items: Decision[]): void {
    if (!isSafeId(sessionId)) return;
    const mdFile = this.filePath(sessionId);
    if (items.length === 0) {
      this.removeFile(mdFile);
      this.mem.delete(sessionId);
    } else {
      const raw = serializeDecisionsMarkdown(items);
      writeTextAtomicSync(mdFile, raw, String(++this.tmpSeq));
      this.mem.set(sessionId, { raw, items: items.map((x) => ({ ...x })) });
    }
    this.removeFile(this.legacyJsonPath(sessionId));
  }

  private appendArchive(sessionId: string, oldItems: readonly Decision[], nextCount: number, at: number): void {
    const file = this.archivePath(sessionId);
    const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const versions = parseDecisionArchive(existing);
    const version = versions.reduce((max, v) => Math.max(max, v.version), 0) + 1;
    const heading = `## 第 ${version} 版 · ${new Date(at).toISOString()} · ${oldItems.length} → ${nextCount}`;
    const body = serializeDecisionsMarkdown(oldItems);
    const gap = existing ? (existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n') : '';
    writeTextAtomicSync(file, `${existing}${gap}${heading}\n${body}`, String(++this.tmpSeq));
  }

  append(sessionId: string, text: string, at = Date.now()): AppendDecisionResult {
    if (!isSafeId(sessionId)) return { ok: false, error: '非法的 sessionId' };
    if (typeof text !== 'string') return { ok: false, error: '内容不能为空' };
    const parsed = parseDecisionsMarkdown(text)
      .map((t) => normalizeText(t))
      .filter(Boolean);
    if (parsed.length === 0) return { ok: false, error: '内容不能为空' };
    for (const t of parsed) {
      if (t.length > MAX_DECISION_LEN) {
        return { ok: false, error: `单条内容不能超过 ${MAX_DECISION_LEN} 字` };
      }
    }
    const items = this.list(sessionId);
    if (items.length + parsed.length > MAX_DECISIONS_PER_SESSION) {
      return { ok: false, error: `纪要已达上限（${MAX_DECISIONS_PER_SESSION} 条）` };
    }
    const added: Decision[] = parsed.map((t) => ({ text: t, at }));
    const next = [...items, ...added];
    this.write(sessionId, next);
    return { ok: true, added, count: added.length, items: next };
  }

  replaceAll(sessionId: string, all: string, at = Date.now()): ReplaceDecisionsResult {
    if (!isSafeId(sessionId)) return { ok: false, error: '非法的 sessionId' };
    if (typeof all !== 'string') return { ok: false, error: 'all 必须是字符串' };
    const parsed = parseDecisionsMarkdown(all)
      .map((t) => normalizeText(t))
      .filter(Boolean);
    if (parsed.length > MAX_DECISIONS_PER_SESSION) {
      return { ok: false, error: `纪要已达上限（${MAX_DECISIONS_PER_SESSION} 条）` };
    }
    for (const t of parsed) {
      if (t.length > MAX_DECISION_LEN) {
        return { ok: false, error: `单条内容不能超过 ${MAX_DECISION_LEN} 字` };
      }
    }
    const next: Decision[] = parsed.map((text) => ({ text, at }));
    const oldItems = this.list(sessionId);
    const keepHint = '请保留用户要求、决定、id、实测结论后重新整理';
    if (oldItems.length > 0 && next.length === 0) {
      return { ok: false, error: `整理后为空（原 ${oldItems.length} 条），删得过多，未替换。${keepHint}` };
    }
    if (oldItems.length >= 8 && next.length * 4 < oldItems.length) {
      return { ok: false, error: `整理后只剩 ${next.length} 条（原 ${oldItems.length} 条），删得过多，未替换。${keepHint}` };
    }
    if (oldItems.length > 0 && !sameDecisionTexts(oldItems, next)) {
      this.appendArchive(sessionId, oldItems, next.length, at);
    }
    this.write(sessionId, next);
    return { ok: true, count: next.length, items: next };
  }

  archiveVersions(sessionId: string): DecisionArchiveVersion[] {
    if (!isSafeId(sessionId)) return [];
    try {
      const file = this.archivePath(sessionId);
      if (!fs.existsSync(file)) return [];
      return parseDecisionArchive(fs.readFileSync(file, 'utf8'));
    } catch {
      return [];
    }
  }

  archivedCount(sessionId: string): number {
    if (!isSafeId(sessionId)) return 0;
    const current = new Set(this.list(sessionId).map((item) => item.text));
    const archived = new Set<string>();
    for (const version of this.archiveVersions(sessionId)) {
      for (const text of version.items) {
        if (!current.has(text)) archived.add(text);
      }
    }
    return archived.size;
  }

  delete(sessionId: string): void {
    if (!isSafeId(sessionId)) return;
    this.mem.delete(sessionId);
    this.removeFile(this.filePath(sessionId));
    this.removeFile(this.archivePath(sessionId));
    this.removeFile(this.legacyJsonPath(sessionId));
  }

  private removeFile(file: string): void {
    try {
      fs.rmSync(file, { force: true });
    } catch { /* ignore */ }
  }
}
