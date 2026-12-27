// evolve 多根路径模型：assets（无前缀）、@hello/<wsKey>/<rel>、@memory/<wsKey>/<acct>/<rel>。
// wsKey 仅接受 Workspaces 已登记的白名单；rel 沿用 isSafeAssetPath 同规则（禁止 ..、绝对路径、隐藏段）。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { EvolveTarget, EvolveWorkspaceInfo, Workspace } from '@cosyee/shared';
import { encodeCwd, isSafeId } from '../engine/shared/pathIds.js';
import {
  pathKey,
  projectsDir,
  subagentAccountDir,
  subagentAccountsRoot,
} from '../paths.js';
import { encodeObjectDir } from './points.js';
import { USER_SKILL_FILE_PREFIX, isEvaluableTarget, targetOfFile, userSkillDir } from './targets.js';
import { userAssetsRoot } from './userAssets.js';

export const HELLO_INDEX_LIMIT = 300;
export const HELLO_LEAF_LIMIT = 1500;
export const GLOBAL_LIMIT = 300;
/** 用户层成长目录文件路径前缀：`@growth/<对象 id>/points.json|spec.json` */
export const GROWTH_FILE_PREFIX = '@growth/';

export type RootKind = 'assets' | 'hello' | 'memory' | 'userskill' | 'growth';

export interface ResolvedFile {
  kind: RootKind;
  abs: string;
  /** 清理空父目录时的停止根（不可删除该目录本身及其上级） */
  rootDir: string;
  target: EvolveTarget;
  wsKey?: string;
  budget: { maxChars?: number; factory: boolean };
  allowCreate: boolean;
  allowDelete: boolean;
}

export type WorkspaceSource = () => readonly { path: string; name: string }[];

let workspaceSource: WorkspaceSource | null = null;

/** 注入已登记的 workspace 列表来源（由 server.ts 启动时注册；测试可传 null 清空） */
export function setWorkspaceSource(fn: WorkspaceSource | null): void {
  workspaceSource = fn;
}

/** 读取已登记的 workspace 列表（未注册来源时返回空数组） */
export function listWorkspaces(): Workspace[] {
  return workspaceSource ? workspaceSource().map((w) => ({ path: w.path, name: w.name })) : [];
}

/** 按 wsKey（encodeCwd(workspace.path)）查找已登记的 workspace；未登记或命中多个时返回 null */
export function workspaceByKey(wsKey: string): { path: string; name: string } | null {
  if (!wsKey || !workspaceSource) return null;
  let hit: { path: string; name: string } | null = null;
  for (const w of workspaceSource()) {
    if (encodeCwd(w.path) === wsKey) {
      if (hit) return null;
      hit = { path: w.path, name: w.name };
    }
  }
  return hit;
}

/** 相对路径安全校验：不含反斜杠、盘符、前导斜杠、空段或以点开头的段（过滤 . / .. / 隐藏文件） */
function isSafeRelPath(rel: string): boolean {
  if (!rel || /[\\:]/.test(rel) || rel.startsWith('/')) return false;
  const parts = rel.split('/');
  return parts.length >= 1 && parts.every((p) => p.length > 0 && !p.startsWith('.'));
}

function isWithinDir(base: string, target: string): boolean {
  const rel = path.relative(path.resolve(base), path.resolve(target));
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isExistingDir(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** 递归收集目录下所有安全路径的 .md 文件（返回相对路径，posix 分隔符，按字典序排序） */
export function listMdFiles(rootDir: string): string[] {
  if (!isExistingDir(rootDir)) return [];
  const out: string[] = [];
  const walk = (cur: string, prefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.name || e.name.startsWith('.')) continue;
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      const full = path.join(cur, e.name);
      if (e.isDirectory()) {
        walk(full, rel);
      } else if (e.isFile() && e.name.endsWith('.md')) {
        if (isSafeRelPath(rel)) out.push(rel);
      }
    }
  };
  walk(rootDir, '');
  return out.sort();
}

/** workspace 下 docs/hello/** 的所有 .md 文件（相对 docs/hello/） */
export function helloFiles(wsPath: string): string[] {
  return listMdFiles(path.join(wsPath, 'docs', 'hello'));
}

export function gitCommonDir(dir: string): string | null {
  if (!isExistingDir(dir)) return null;
  const r = spawnSync('git', ['rev-parse', '--git-common-dir'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 3000,
    windowsHide: true,
  });
  if (r.error || r.status !== 0) return null;
  const out = r.stdout.trim();
  if (!out) return null;
  return pathKey(path.resolve(dir, out));
}

function existingSubagentAccounts(): { acct: string; base: string }[] {
  const root = subagentAccountsRoot();
  if (!isExistingDir(root)) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: { acct: string; base: string }[] = [];
  for (const e of entries) {
    if (!e.isDirectory() && !e.isSymbolicLink()) continue;
    if (e.name === 'main' || !isSafeId(e.name)) continue;
    try {
      const base = subagentAccountDir(e.name);
      if (isExistingDir(base)) out.push({ acct: e.name, base });
    } catch {
      /* 忽略非法目录名 */
    }
  }
  return out.sort((a, b) => a.acct.localeCompare(b.acct));
}

/** 列出给定一组 workspace 路径下所有现存的 memory 目录（main + 各已存在的 subagent 账号目录，按目录去重） */
export function memoryDirsForPaths(wsPaths: readonly string[]): { acct: string; dir: string; wsKey: string }[] {
  const subAccounts = existingSubagentAccounts();
  const out: { acct: string; dir: string; wsKey: string }[] = [];
  const seenDirs = new Set<string>();

  const pushIfExists = (acct: string, dir: string, wsKey: string): void => {
    const dk = pathKey(dir);
    if (seenDirs.has(dk)) return;
    if (!isExistingDir(dir)) return;
    seenDirs.add(dk);
    out.push({ acct, dir, wsKey });
  };

  for (const wp of wsPaths) {
    const wk = encodeCwd(wp);
    pushIfExists('main', path.join(projectsDir(), wk, 'memory'), wk);
    for (const sub of subAccounts) {
      pushIfExists(sub.acct, path.join(sub.base, 'projects', wk, 'memory'), wk);
    }
  }
  return out;
}

/**
 * 列出某 workspace 关联的全部现存 memory 目录：
 * main + 各已存在的 subagent 账号目录 + 同 git-common-dir 主仓库下其他已登记 workspace（worktree）的目录。
 */
export function memoryDirs(wsPath: string): { acct: string; dir: string; wsKey: string }[] {
  const wsPaths: string[] = [wsPath];
  const seenWs = new Set<string>([pathKey(wsPath)]);

  const common = gitCommonDir(wsPath);
  if (common && workspaceSource) {
    for (const w of workspaceSource()) {
      const pk = pathKey(w.path);
      if (seenWs.has(pk)) continue;
      if (gitCommonDir(w.path) === common) {
        seenWs.add(pk);
        wsPaths.push(w.path);
      }
    }
  }

  return memoryDirsForPaths(wsPaths);
}

/** 列出已登记的 workspace 汇总（同 git-common-dir 的 worktree 归并到主仓库），供 evolve list 发现 hello:/memory: 对象 */
export function listWorkspaceSummaries(): EvolveWorkspaceInfo[] {
  const all = listWorkspaces();
  if (!all.length) return [];

  interface Group {
    rep: Workspace;
    paths: string[];
    seen: Set<string>;
  }
  const groups = new Map<string, Group>();
  for (const w of all) {
    if (!w?.path) continue;
    const pk = pathKey(path.resolve(w.path));
    const common = gitCommonDir(w.path);
    const key = common ? `git:${common}` : `dir:${pk}`;
    let g = groups.get(key);
    if (!g) {
      g = { rep: w, paths: [w.path], seen: new Set([pk]) };
      groups.set(key, g);
      continue;
    }
    if (!g.seen.has(pk)) {
      g.seen.add(pk);
      g.paths.push(w.path);
    }
    if (common && pathKey(path.dirname(common)) === pk) {
      g.rep = w;
    }
  }

  const out: EvolveWorkspaceInfo[] = [];
  for (const g of groups.values()) {
    let memoryFiles = 0;
    for (const { dir } of memoryDirsForPaths(g.paths)) {
      memoryFiles += listMdFiles(dir).length;
    }
    out.push({
      wsKey: encodeCwd(g.rep.path),
      name: g.rep.name,
      path: g.rep.path,
      hasHello: helloFiles(g.rep.path).length > 0,
      memoryFiles,
    });
  }
  return out;
}

/** docs/hello/index.md 与 docs/hello/<domain>/index.md 为索引层（300 字），其余为叶子（1500 字） */
function isHelloIndex(rel: string): boolean {
  return rel === 'index.md' || /^[^/]+\/index\.md$/.test(rel);
}

/**
 * 解析 evolve 文件路径到绝对路径、所属对象、预算与建删权限；非法或不在白名单时返回 null。
 * includeEvolve：只读路径（list / 评估）放行 evolve 自身的文件，apply 路径不传。
 */
export function resolveEvolveFile(file: string, opts: { includeEvolve?: boolean; growthDir?: string | null } = {}): ResolvedFile | null {
  if (!file || typeof file !== 'string') return null;

  // 用户层成长目录：@growth/<对象 id>/points.json | spec.json（对象 id 必须是可评估对象；可新建，不可删除）
  if (file.startsWith(GROWTH_FILE_PREFIX)) {
    const base = opts.growthDir;
    if (!base) return null;
    const rest = file.slice(GROWTH_FILE_PREFIX.length);
    const slash = rest.lastIndexOf('/');
    if (slash <= 0) return null;
    const id = rest.slice(0, slash);
    const name = rest.slice(slash + 1);
    if (name !== 'points.json' && name !== 'spec.json') return null;
    if (!isEvaluableTarget(id)) return null;
    let dir: string;
    try {
      dir = encodeObjectDir(id);
    } catch {
      return null;
    }
    const abs = path.join(base, dir, name);
    if (!isWithinDir(base, abs)) return null;
    return {
      kind: 'growth',
      abs,
      rootDir: path.resolve(base),
      target: id as EvolveTarget,
      budget: { factory: false },
      allowCreate: true,
      allowDelete: false,
    };
  }

  // 自装 skill 原件：@userskill/<name>/<rel>，只允许 .md；可新建 references/*.md，不可删除
  if (file.startsWith(USER_SKILL_FILE_PREFIX)) {
    const rest = file.slice(USER_SKILL_FILE_PREFIX.length);
    const slash = rest.indexOf('/');
    if (slash <= 0) return null;
    const name = rest.slice(0, slash);
    const rel = rest.slice(slash + 1);
    if (!isSafeRelPath(rel) || !rel.endsWith('.md')) return null;
    const dir = userSkillDir(name);
    if (!dir) return null;
    const abs = path.join(dir, ...rel.split('/'));
    if (!isWithinDir(dir, abs)) return null;
    return {
      kind: 'userskill',
      abs,
      rootDir: path.resolve(dir),
      target: `skill:user:${name}`,
      budget: { factory: false },
      allowCreate: rel.startsWith('references/'),
      allowDelete: false,
    };
  }

  if (file.startsWith('@hello/')) {
    const rest = file.slice('@hello/'.length);
    const slash = rest.indexOf('/');
    if (slash <= 0) return null;
    const wsKey = rest.slice(0, slash);
    const rel = rest.slice(slash + 1);
    if (!isSafeRelPath(rel) || !rel.endsWith('.md')) return null;
    const ws = workspaceByKey(wsKey);
    if (!ws) return null;
    const base = path.join(ws.path, 'docs', 'hello');
    const abs = path.join(base, ...rel.split('/'));
    if (!isWithinDir(base, abs)) return null;
    return {
      kind: 'hello',
      abs,
      rootDir: path.resolve(ws.path),
      target: `hello:${wsKey}`,
      wsKey,
      budget: { maxChars: isHelloIndex(rel) ? HELLO_INDEX_LIMIT : HELLO_LEAF_LIMIT, factory: false },
      allowCreate: true,
      allowDelete: true,
    };
  }

  if (file.startsWith('@memory/')) {
    const rest = file.slice('@memory/'.length);
    const first = rest.indexOf('/');
    if (first <= 0) return null;
    const wsKey = rest.slice(0, first);
    const afterWs = rest.slice(first + 1);
    const second = afterWs.indexOf('/');
    if (second <= 0) return null;
    const acct = afterWs.slice(0, second);
    const rel = afterWs.slice(second + 1);
    if (!isSafeRelPath(rel) || !rel.endsWith('.md')) return null;
    const ws = workspaceByKey(wsKey);
    if (!ws) return null;

    let base: string;
    const encoded = encodeCwd(ws.path);
    if (acct === 'main') {
      base = path.join(projectsDir(), encoded, 'memory');
    } else {
      if (!isSafeId(acct)) return null;
      try {
        base = path.join(subagentAccountDir(acct), 'projects', encoded, 'memory');
      } catch {
        return null;
      }
    }
    const abs = path.join(base, ...rel.split('/'));
    if (!isWithinDir(base, abs)) return null;
    return {
      kind: 'memory',
      abs,
      rootDir: path.resolve(base),
      target: `memory:${wsKey}`,
      wsKey,
      budget: { factory: false },
      allowCreate: rel === 'MEMORY.md',
      allowDelete: true,
    };
  }

  if (file.startsWith('@')) return null;

  const root = userAssetsRoot();
  if (!root) return null;
  const target = targetOfFile(file, opts);
  if (!target) return null;
  const abs = path.join(root, ...file.split('/'));
  if (!isWithinDir(root, abs)) return null;
  const assetRoot = path.resolve(root, file.split('/')[0]!);
  const isGlobal = file === 'hello/global.md';
  if (isGlobal) {
    return {
      kind: 'assets',
      abs,
      rootDir: assetRoot,
      target,
      budget: { maxChars: GLOBAL_LIMIT, factory: false },
      allowCreate: false,
      allowDelete: false,
    };
  }

  // 内置 skill 项目分节：<skillDir>/projects/<wsKey>.md（wsKey 须为已登记 workspace）
  if (target.startsWith('skill:cosyee:')) {
    const slash = file.indexOf('/');
    const rel = slash >= 0 ? file.slice(slash + 1) : '';
    if (rel.startsWith('projects/')) {
      const m = /^projects\/([^/]+)\.md$/.exec(rel);
      if (!m) return null;
      const wsKey = m[1]!;
      if (!workspaceByKey(wsKey)) return null;
      return {
        kind: 'assets',
        abs,
        rootDir: assetRoot,
        target,
        wsKey,
        budget: { maxChars: HELLO_LEAF_LIMIT, factory: false },
        allowCreate: true,
        allowDelete: true,
      };
    }
  }

  return {
    kind: 'assets',
    abs,
    rootDir: assetRoot,
    target,
    budget: { factory: true },
    allowCreate: false,
    allowDelete: false,
  };
}
