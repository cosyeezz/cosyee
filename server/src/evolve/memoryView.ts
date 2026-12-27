// 面板「记忆」只读视图：复用 memoryScan 的 workspace 归并与整理状态、roots 的目录发现，
// 解析每条记忆文件的 frontmatter、索引链接状态与悬空链接。
import fs from 'node:fs';
import path from 'node:path';
import type {
  EvolveMemoryDir,
  EvolveMemoryEntry,
  EvolveMemoryView,
  EvolveMemoryWorkspace,
  Workspace,
} from '@cosyee/shared';
import { encodeCwd } from '../engine/shared/pathIds.js';
import { countChars } from './budget.js';
import {
  MEMORY_INBOX_COUNT_THRESHOLD,
  MEMORY_INBOX_STALE_DAYS,
  groupWorkspaces,
  maxCuratedAt,
  readCurated,
} from './memoryScan.js';
import { listMdFiles, memoryDirsForPaths } from './roots.js';

export interface BuildMemoryViewOptions {
  workspaces: () => Workspace[];
  stateFile: string;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const EMPTY_FRONTMATTER_RE = /^---\r?\n---(?:\r?\n|$)/;
const MD_LINK_RE = /(?<!!)\[[^\]]*\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

function unquote(value: string): string {
  const s = value.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1);
  }
  return s;
}

/** 解析 YAML-ish frontmatter（name / description / metadata.type 或顶层 type）；无 frontmatter 时原样返回正文 */
export function parseMemoryFrontmatter(raw: string): {
  name: string;
  description: string;
  type: string;
  body: string;
} {
  const text = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  const emptyMatch = EMPTY_FRONTMATTER_RE.exec(text);
  if (emptyMatch) {
    return {
      name: '',
      description: '',
      type: '',
      body: text.slice(emptyMatch[0].length).replace(/^(?:\r?\n)+/, ''),
    };
  }
  const match = FRONTMATTER_RE.exec(text);
  if (!match) {
    return { name: '', description: '', type: '', body: text };
  }

  let name = '';
  let description = '';
  let topType = '';
  let metaType = '';
  let inMetadata = false;

  for (const line of match[1]!.split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (/^[ \t]+/.test(line)) {
      if (!inMetadata) continue;
      const m = /^[ \t]+([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (m && m[1] === 'type') {
        metaType = unquote(m[2]!);
      }
      continue;
    }
    inMetadata = false;
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1]!;
    const val = m[2]!.trim();
    if (key === 'metadata' && !val) {
      inMetadata = true;
    } else if (key === 'name') {
      name = unquote(val);
    } else if (key === 'description') {
      description = unquote(val);
    } else if (key === 'type') {
      topType = unquote(val);
    }
  }

  return {
    name,
    description,
    type: metaType || topType,
    body: text.slice(match[0].length).replace(/^(?:\r?\n)+/, ''),
  };
}

/** 从 MEMORY.md 提取相对 .md 链接目标（去重保序，去掉 ./ 前缀与 #fragment / ?query） */
export function extractMemoryLinks(indexText: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of indexText.matchAll(MD_LINK_RE)) {
    let target = (m[1] ?? m[2] ?? '').trim();
    if (!target) continue;
    target = target.split(/[?#]/, 1)[0] ?? '';
    if (!target) continue;
    if (SCHEME_RE.test(target) || target.startsWith('/') || target.startsWith('\\')) continue;
    target = target.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
    if (!target || !target.endsWith('.md')) continue;
    if (!seen.has(target)) {
      seen.add(target);
      out.push(target);
    }
  }
  return out;
}

export function buildMemoryView(o: BuildMemoryViewOptions): EvolveMemoryView {
  const rawWorkspaces = o.workspaces();
  const curated = readCurated(o.stateFile);
  const workspaces: EvolveMemoryWorkspace[] = [];

  for (const group of groupWorkspaces(rawWorkspaces)) {
    const memDirs = memoryDirsForPaths(group.paths);
    if (!memDirs.length) continue;

    const repKey = encodeCwd(group.rep.path);
    const lastCurated = maxCuratedAt(curated, group.paths);
    const dirs: EvolveMemoryDir[] = [];
    const entries: EvolveMemoryEntry[] = [];

    for (const { acct, dir } of memDirs) {
      const indexPath = path.join(dir, 'MEMORY.md');
      let index: string | null = null;
      try {
        index = fs.readFileSync(indexPath, 'utf8');
      } catch {
        index = null;
      }

      const allFiles = listMdFiles(dir);
      const existingFiles = new Set(allFiles);
      const links = index !== null ? extractMemoryLinks(index) : [];
      const linkedSet = new Set(links);
      const danglingLinks = links.filter((target) => !existingFiles.has(target));

      dirs.push({
        account: acct,
        path: dir,
        index,
        danglingLinks,
      });

      for (const rel of allFiles) {
        if (rel === 'MEMORY.md') continue;
        const abs = path.join(dir, ...rel.split('/'));
        let raw: string;
        let mtimeMs: number;
        try {
          mtimeMs = fs.statSync(abs).mtimeMs;
          raw = fs.readFileSync(abs, 'utf8');
        } catch {
          continue;
        }
        const parsed = parseMemoryFrontmatter(raw);
        const unorganized = lastCurated === undefined || mtimeMs > lastCurated;
        entries.push({
          account: acct,
          file: rel,
          name: parsed.name,
          description: parsed.description,
          type: parsed.type,
          body: parsed.body,
          chars: countChars(parsed.body),
          mtime: mtimeMs,
          unorganized,
          indexed: linkedSet.has(rel),
        });
      }
    }

    entries.sort((a, b) => b.mtime - a.mtime || a.account.localeCompare(b.account) || a.file.localeCompare(b.file));
    const unorganizedCount = entries.filter((e) => e.unorganized).length;

    workspaces.push({
      wsKey: repKey,
      name: group.rep.name,
      path: group.rep.path,
      lastCuratedAt: lastCurated ?? null,
      unorganized: unorganizedCount,
      dirs,
      entries,
    });
  }

  return {
    workspaces,
    thresholds: {
      count: MEMORY_INBOX_COUNT_THRESHOLD,
      days: MEMORY_INBOX_STALE_DAYS,
    },
  };
}
