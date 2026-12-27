// 会话纪要的旧接口：存取都交给 notes 模块，这里保留原有方法签名和旧归档的只读查看。
import fs from 'node:fs';
import type { Decision, DecisionArchiveVersion } from '@cosyee/shared';
import { isSafeId } from '../engine/shared/pathIds.js';
import { normalizeText, parseDecisionsMarkdown } from '../notes/markdown.js';
import { NotesStore, type NotesStoreOptions } from '../notes/store.js';

export { parseDecisionsMarkdown };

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

export type AppendDecisionResult =
  | { ok: true; added: Decision[]; count: number; items: Decision[] }
  | { ok: false; error: string };

export type ReplaceDecisionsResult =
  | { ok: true; count: number; items: Decision[] }
  | { ok: false; error: string };

export class DecisionStore {
  /** 新链路直接用它：目录位置、原文、详情、复制和整理提醒 */
  readonly notes: NotesStore;

  constructor(stateDir: string, options: NotesStoreOptions = {}) {
    this.notes = new NotesStore(stateDir, options);
  }

  filePath(sessionId: string): string {
    return this.notes.filePath(sessionId);
  }

  /** 只读解析会话纪要目录（不创建任何目录或文件） */
  notesDir(sessionId: string, cwd?: string): string {
    return this.notes.resolveDir(sessionId, cwd);
  }

  legacyJsonPath(sessionId: string): string {
    return this.notes.legacyPath(sessionId, 'json');
  }

  /** 旧版整理前的归档，不再产生新版本 */
  archivePath(sessionId: string): string {
    return this.notes.legacyPath(sessionId, 'archive.md');
  }

  /** 读取失败按没有纪要处理，不影响会话打开 */
  list(sessionId: string): Decision[] {
    try {
      return this.notes.list(sessionId);
    } catch {
      return [];
    }
  }

  append(sessionId: string, text: string, at = Date.now()): AppendDecisionResult {
    const res = this.notes.append(sessionId, text, at);
    return res.ok ? { ...res, count: res.added.length } : res;
  }

  replaceAll(sessionId: string, all: string, at = Date.now()): ReplaceDecisionsResult {
    if (typeof all !== 'string') return { ok: false, error: 'all 必须是字符串' };
    const res = this.notes.replaceAll(sessionId, all, at);
    return res.ok ? { ok: true, count: res.items.length, items: res.items } : res;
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
    const versions = this.archiveVersions(sessionId);
    if (!versions.length) return 0;
    const current = new Set(this.list(sessionId).map((item) => item.text));
    return new Set(versions.flatMap((v) => v.items).filter((text) => !current.has(text))).size;
  }

  delete(sessionId: string): void {
    this.notes.delete(sessionId);
  }
}
