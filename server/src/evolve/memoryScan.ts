// memory 收件箱扫描与整理状态读写（<dataHome>/evolve/memory-state.json）。
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Workspace } from '@cosyee/shared';
import { pathKey } from '../paths.js';
import { encodeCwd } from '../engine/shared/pathIds.js';
import type { IssueReport } from './issues.js';
import { gitCommonDir, listMdFiles, memoryDirsForPaths } from './roots.js';

/** 触发上报的未整理条目数阈值 */
export const MEMORY_INBOX_COUNT_THRESHOLD = 10;
/** 触发上报的距上次整理天数阈值（需至少有 1 条未整理） */
export const MEMORY_INBOX_STALE_DAYS = 14;

const DAY_MS = 24 * 60 * 60_000;
const EVIDENCE_FILE_LIMIT = 8;

/** wsKey → 上次整理时间（ms） */
export type CuratedState = Record<string, number>;

export interface ScanMemoryInboxOptions {
  workspaces: () => Workspace[];
  stateFile: string;
  now: () => number;
  report: (r: IssueReport) => void;
}

export function readCurated(stateFile: string): CuratedState {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: CuratedState = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function markCurated(stateFile: string, wsKey: string, at: number): void {
  const state = readCurated(stateFile);
  state[wsKey] = at;
  fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
  const tmp = `${stateFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', mode: 0o644 });
    fs.renameSync(tmp, stateFile);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

export interface WorkspaceGroup {
  commonDir: string | null;
  rep: Workspace;
  paths: string[];
  seenPaths: Set<string>;
}

export function groupWorkspaces(workspaces: readonly Workspace[]): WorkspaceGroup[] {
  const groups = new Map<string, WorkspaceGroup>();
  for (const w of workspaces) {
    if (!w?.path) continue;
    const resolved = path.resolve(w.path);
    const pk = pathKey(resolved);
    const common = gitCommonDir(w.path);
    const groupKey = common ? `git:${common}` : `dir:${pk}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = { commonDir: common, rep: w, paths: [w.path], seenPaths: new Set([pk]) };
      groups.set(groupKey, group);
      continue;
    }
    if (!group.seenPaths.has(pk)) {
      group.seenPaths.add(pk);
      group.paths.push(w.path);
    }
    // 同 git-common-dir 时优先选主仓库 workspace 作为代表
    if (common && pathKey(path.dirname(common)) === pk) {
      group.rep = w;
    }
  }
  return [...groups.values()];
}

export function maxCuratedAt(curated: CuratedState, wsPaths: readonly string[]): number | undefined {
  let lastCurated: number | undefined;
  for (const wp of wsPaths) {
    const ts = curated[encodeCwd(wp)];
    if (ts !== undefined && (lastCurated === undefined || ts > lastCurated)) {
      lastCurated = ts;
    }
  }
  return lastCurated;
}

/**
 * 扫描各 workspace（同 git-common-dir 归并为主仓库）的 memory 收件箱：
 * 统计除 MEMORY.md 外 mtime 晚于上次整理时间的 .md 文件；
 * 满足「≥10 条」或「≥1 条且距上次整理 ≥14 天（从未整理视为满足）」时上报 memory:<wsKey> 问题。
 */
export function scanMemoryInbox(o: ScanMemoryInboxOptions): void {
  const workspaces = o.workspaces();
  if (!workspaces.length) return;

  const curated = readCurated(o.stateFile);
  const nowMs = o.now();
  const staleMs = MEMORY_INBOX_STALE_DAYS * DAY_MS;

  for (const group of groupWorkspaces(workspaces)) {
    const repKey = encodeCwd(group.rep.path);
    const lastCurated = maxCuratedAt(curated, group.paths);

    const dirs = memoryDirsForPaths(group.paths);
    if (!dirs.length) continue;

    const uncurated: string[] = [];
    for (const { acct, dir } of dirs) {
      for (const rel of listMdFiles(dir)) {
        if (rel === 'MEMORY.md') continue;
        let mtimeMs: number;
        try {
          mtimeMs = fs.statSync(path.join(dir, ...rel.split('/'))).mtimeMs;
        } catch {
          continue;
        }
        if (lastCurated === undefined || mtimeMs > lastCurated) {
          uncurated.push(acct === 'main' ? rel : `${acct}/${rel}`);
        }
      }
    }

    const count = uncurated.length;
    if (count === 0) continue;
    const stale = lastCurated === undefined || nowMs - lastCurated >= staleMs;
    if (count < MEMORY_INBOX_COUNT_THRESHOLD && !stale) continue;

    const preview = uncurated.slice(0, EVIDENCE_FILE_LIMIT).join('、');
    const note = count > EVIDENCE_FILE_LIMIT ? `未整理文件：${preview} 等共 ${count} 条` : `未整理文件：${preview}`;

    try {
      o.report({
        target: `memory:${repKey}`,
        point: 'sys.memory_backlog',
        layer: 'text',
        severe: false,
        title: `记忆收件箱有 ${count} 条未整理`,
        suggestion: '运行 /cosyee:evolve 整理分流',
        evidence: { at: nowMs, sessionId: '', note },
      });
    } catch (e) {
      console.warn('[evolve] memory 扫描上报失败:', e instanceof Error ? e.message : e);
    }
  }
}
