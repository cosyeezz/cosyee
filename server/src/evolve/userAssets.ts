// 用户目录资源层：出厂版本（源码 server/src/<dir>/assets，打包后 skill-assets/<dir>）→ 用户副本 <root>/<dir>。
// 运行时一律读用户副本；每次读取前同步一次出厂版本：
//   <root>/.factory.json           每个文件（键 <dir>/<rel>）的 { baseHash, upstreamPending? }
//   <root>/.factory/<dir>/<rel>    上次同步时的出厂原文（三方合并底稿）
//   <root>/.factory/next/<dir>/<rel>  用户改过、出厂也变了时的新出厂版本（等待合并）
import { isUtf8 } from 'node:buffer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  collectFiles,
  factoryDir,
  getSourceRepo,
  isSourceRepo,
  removeEmptyParents,
  setAssetResolver,
  writeIfChanged,
} from '../skillAssets.js';

/** 有用户副本的出厂资源目录名 */
export const ASSET_DIRS: readonly string[] = [
  'browser',
  'social',
  'video',
  'offices',
  'toolkit',
  'ship',
  'twofa',
  'delegateProbe',
  'builtinSkillCreator',
  'engineOnboarding',
  'promptEngineering',
  'uiDesign',
  'sketchSkill',
  'hello',
  'mail',
  'evolve',
  'delegate',
];

const STATE_NAME = '.factory.json';
const BASE_DIR = '.factory';
const NEXT_DIR = 'next';

export interface SyncReport {
  /** 用户副本缺失、从出厂复制的文件（<dir>/<rel>，下同） */
  copied: string[];
  /** 用户没改过、被新出厂版本替换的文件 */
  updated: string[];
  /** 本次新标记为「出厂版本有更新」（或待合并的新版本又变了）的文件 */
  pending: string[];
  /** 出厂已删除、用户没改过而一并删掉的文件 */
  removed: string[];
}

interface FileState {
  /** 底稿（用户副本所基于的出厂原文）的哈希 */
  baseHash: string;
  upstreamPending?: boolean;
}

type State = Record<string, FileState>;

let root: string | null = null;
let firstRender: { root: string | null; source: string | null; synced: Set<string> } | undefined;

/** 设置用户根目录（<数据目录>/assets）；null 表示不用用户目录，assetDir 直接返回出厂目录 */
export function setUserAssetsRoot(dir: string | null): void {
  root = dir === null ? null : path.resolve(dir);
  setAssetResolver(root === null ? null : resolveUserDir);
}

export function userAssetsRoot(): string | null {
  return root;
}

function resolveUserDir(dir: string): string | null {
  if (!root || !factoryDir(dir)) return null;
  if (firstRender?.root !== root || firstRender.source !== getSourceRepo() || !firstRender.synced.has(dir)) {
    syncUserAssets(dir);
  }
  const target = path.join(root, dir);
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  return target;
}

/** The server synchronizes every asset directory before constructing its
 * plugins. Reuse only successful scans for that same synchronous render,
 * never across an await, a different root, or a watcher refresh. */
export function syncStartupAssets(onError: (dir: string, error: unknown) => void) {
  const batch = { root, source: getSourceRepo(), synced: new Set<string>() };
  for (const dir of ASSET_DIRS) {
    try {
      syncUserAssets(dir);
      batch.synced.add(dir);
    } catch (error) { onError(dir, error); }
  }
  queueMicrotask(() => batch.synced.clear());
  return (render: () => void) => {
    const previous = firstRender;
    firstRender = batch;
    try { render(); }
    finally { firstRender = previous; batch.synced.clear(); }
  };
}

const join = (base: string, rel: string): string => path.join(base, ...rel.split('/'));
const userPath = (r: string, key: string): string => join(r, key);
const basePath = (r: string, key: string): string => join(path.join(r, BASE_DIR), key);
const nextPath = (r: string, key: string): string => join(path.join(r, BASE_DIR, NEXT_DIR), key);

const hashOf = (buf: Buffer): string => crypto.createHash('sha256').update(buf).digest('hex');
const modeOf = (rel: string): number => (rel.startsWith('scripts/') ? 0o755 : 0o644);

function readOrNull(file: string): Buffer | null {
  try {
    return fs.readFileSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/** 出厂文件哈希缓存：每次渲染都会同步，元数据没变就不重读全文 */
const hashCache = new Map<string, { sig: string; hash: string }>();

function factoryHash(file: string): string {
  const st = fs.statSync(file);
  const sig = `${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
  const hit = hashCache.get(file);
  if (hit?.sig === sig) return hit.hash;
  const hash = hashOf(fs.readFileSync(file));
  hashCache.set(file, { sig, hash });
  return hash;
}

/** 键必须落在某个目录之内（不含 ..、反斜杠、盘符、空段） */
function isSafeKey(key: string): boolean {
  const parts = key.split('/');
  return parts.length >= 2 && !/[\\:]/.test(key) && parts.every((p) => p !== '' && p !== '.' && p !== '..');
}

function readState(r: string): State {
  const out: State = {};
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(r, STATE_NAME), 'utf8')) as Record<string, unknown>;
    for (const [key, v] of Object.entries(raw ?? {})) {
      const s = v as Partial<FileState> | null;
      if (!isSafeKey(key) || typeof s?.baseHash !== 'string') continue;
      out[key] = { baseHash: s.baseHash, ...(s.upstreamPending ? { upstreamPending: true } : {}) };
    }
  } catch {
    /* 不存在或损坏：按底稿文件重建记录 */
  }
  return out;
}

function writeState(r: string, state: State): void {
  const sorted = Object.fromEntries(Object.keys(state).sort().map((k) => [k, state[k]!]));
  writeIfChanged(path.join(r, STATE_NAME), JSON.stringify(sorted, null, 2) + '\n', 0o644);
}

/** 删掉 .factory 下的底稿 / 待合并文件，顺带清掉空目录 */
function removeInternal(r: string, file: string): void {
  fs.rmSync(file, { force: true });
  removeEmptyParents(path.dirname(file), path.join(r, BASE_DIR));
}

/** 底稿推进到 buf，待合并版本清掉 */
function setBase(r: string, state: State, key: string, buf: Buffer): void {
  writeIfChanged(basePath(r, key), buf, 0o644);
  removeInternal(r, nextPath(r, key));
  state[key] = { baseHash: hashOf(buf) };
}

/**
 * 把某个目录的出厂版本同步到用户目录：缺失的复制；没改过的跟随出厂更新 / 删除；
 * 改过的保留，出厂又有更新时把新版本放到 .factory/next 等待合并。
 * 没设置用户根目录或找不到出厂目录时返回空报告。
 */
export function syncUserAssets(dir: string): SyncReport {
  const report: SyncReport = { copied: [], updated: [], pending: [], removed: [] };
  const r = root;
  const src = r ? factoryDir(dir) : null;
  if (!r || !src) return report;

  const state = readState(r);
  let dirty = false;
  const present = new Set<string>();

  for (const rel of collectFiles(src).sort()) {
    present.add(rel);
    const key = `${dir}/${rel}`;
    const factoryFile = join(src, rel);
    const userFile = userPath(r, key);

    if (!fs.existsSync(userFile)) {
      const buf = fs.readFileSync(factoryFile);
      writeIfChanged(userFile, buf, modeOf(rel));
      setBase(r, state, key, buf);
      report.copied.push(key);
      dirty = true;
      continue;
    }

    let rec = state[key];
    if (!rec) {
      // 记录丢失：有底稿就按底稿重建；没有就以当前出厂为底稿、保留用户副本
      const base = readOrNull(basePath(r, key));
      dirty = true;
      if (!base) {
        setBase(r, state, key, fs.readFileSync(factoryFile));
        continue;
      }
      rec = state[key] = { baseHash: hashOf(base) };
    }

    if (factoryHash(factoryFile) === rec.baseHash) {
      // 出厂又改回了底稿：没有可合并的内容了
      if (rec.upstreamPending) {
        delete rec.upstreamPending;
        removeInternal(r, nextPath(r, key));
        dirty = true;
      }
      continue;
    }

    const next = fs.readFileSync(factoryFile);
    const nextHash = hashOf(next);
    const userHash = hashOf(fs.readFileSync(userFile));
    if (userHash === rec.baseHash || userHash === nextHash) {
      if (userHash !== nextHash) {
        writeIfChanged(userFile, next, modeOf(rel));
        report.updated.push(key);
      }
      setBase(r, state, key, next);
      dirty = true;
    } else if (!rec.upstreamPending || !readOrNull(nextPath(r, key))?.equals(next)) {
      writeIfChanged(nextPath(r, key), next, 0o644);
      rec.upstreamPending = true;
      report.pending.push(key);
      dirty = true;
    }
  }

  // 出厂已删除的文件
  for (const [key, rec] of Object.entries(state)) {
    if (!key.startsWith(`${dir}/`) || present.has(key.slice(dir.length + 1))) continue;
    const userFile = userPath(r, key);
    const user = readOrNull(userFile);
    if (user && hashOf(user) !== rec.baseHash) {
      // 改过的保留；记录和底稿也留着，出厂文件恢复后仍能三方合并
      if (rec.upstreamPending) {
        delete rec.upstreamPending;
        removeInternal(r, nextPath(r, key));
        dirty = true;
      }
      continue;
    }
    if (user) {
      fs.rmSync(userFile, { force: true });
      removeEmptyParents(path.dirname(userFile), path.join(r, dir));
      report.removed.push(key);
    }
    removeInternal(r, basePath(r, key));
    removeInternal(r, nextPath(r, key));
    delete state[key];
    dirty = true;
  }

  if (dirty) writeState(r, state);
  return report;
}

/** 解析 <dir>/<rel>：只接受清单内目录下的相对路径 */
function splitFile(file: string): { dir: string; rel: string } {
  const slash = file.indexOf('/');
  const dir = file.slice(0, slash);
  if (!isSafeKey(file) || !ASSET_DIRS.includes(dir)) throw new Error(`不是内置资源文件: ${file}`);
  return { dir, rel: file.slice(slash + 1) };
}

function requireRoot(): string {
  if (!root) throw new Error('未设置用户资源目录');
  return root;
}

const textOf = (buf: Buffer | null): string | null => (buf === null ? null : buf.toString('utf8').replace(/\r\n/g, '\n'));

/** 用户目录里的资源文件（<dir>/<rel>，先同步再列）；没设置用户根目录时返回空数组 */
export function userAssetFiles(dir?: string): string[] {
  const r = root;
  if (!r) return [];
  const out: string[] = [];
  for (const d of dir === undefined ? ASSET_DIRS : ASSET_DIRS.filter((x) => x === dir)) {
    syncUserAssets(d);
    const target = path.join(r, d);
    if (!fs.existsSync(target)) continue;
    out.push(...collectFiles(target).sort().map((rel) => `${d}/${rel}`));
  }
  return out;
}

/** 当前出厂原文（统一 LF）；出厂没有这个文件时返回 null */
export function factoryText(file: string): string | null {
  const { dir, rel } = splitFile(file);
  const src = factoryDir(dir);
  return src ? textOf(readOrNull(join(src, rel))) : null;
}

/** 底稿原文（用户副本所基于的出厂版本，统一 LF）；没有时返回 null */
export function baseText(file: string): string | null {
  splitFile(file);
  return root ? textOf(readOrNull(basePath(root, file))) : null;
}

/** 出厂版本有更新、等待合并的文件（按上次同步的结果） */
export function pendingUpstream(): { file: string; base: string; next: string }[] {
  const r = root;
  if (!r) return [];
  const out: { file: string; base: string; next: string }[] = [];
  for (const [file, rec] of Object.entries(readState(r))) {
    if (!rec.upstreamPending) continue;
    const next = textOf(readOrNull(nextPath(r, file)));
    if (next === null) continue;
    out.push({ file, base: textOf(readOrNull(basePath(r, file))) ?? '', next });
  }
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

/** 仅供已核准的单文件合并读取；不触发同步，不用空字符串代替缺失的底稿。 */
export function readMergeSnapshot(file: string) {
  const { dir, rel } = splitFile(file);
  const r = requireRoot();
  const rec = readState(r)[file];
  if (!rec?.upstreamPending) return null;
  const src = factoryDir(dir);
  const next = readOrNull(nextPath(r, file));
  const user = readOrNull(userPath(r, file));
  if (!src || !next || !user || !readOrNull(join(src, rel))?.equals(next)) return null;
  if ([user, next].some((buf) => !isUtf8(buf) || buf.includes(0))) return null;
  const base = readOrNull(basePath(r, file));
  const baseHash = base && hashOf(base);
  const nextHash = hashOf(next);
  const revision = hashOf(Buffer.from(JSON.stringify([file, rec.baseHash, baseHash, hashOf(user), nextHash])));
  return {
    revision, nextHash,
    base: base && baseHash === rec.baseHash && isUtf8(base) && !base.includes(0) ? textOf(base) : null,
    user: textOf(user)!, next: textOf(next)!,
  };
}

/** 合并完成（合并结果已写进用户副本）：待合并版本提升为底稿；用户副本不动。没有待合并版本时抛错 */
export function markMerged(file: string, expectedNextHash?: string): void {
  splitFile(file);
  const r = requireRoot();
  const state = readState(r);
  const next = state[file]?.upstreamPending ? readOrNull(nextPath(r, file)) : null;
  if (!next) throw new Error(`没有待合并的出厂更新: ${file}`);
  if (expectedNextHash !== undefined && hashOf(next) !== expectedNextHash) throw new Error(`待合并版本已变化: ${file}`);
  setBase(r, state, file, next);
  writeState(r, state);
}

/** 仅源码仓库：把用户副本回写为出厂版本 server/src/<dir>/assets/<rel>，并更新底稿 */
export function promoteToFactory(file: string): void {
  const { dir, rel } = splitFile(file);
  const repo = getSourceRepo();
  if (!repo || !isSourceRepo(repo)) throw new Error('仅源码模式可回写出厂版本');
  const r = requireRoot();
  syncUserAssets(dir);
  const state = readState(r);
  if (state[file]?.upstreamPending) throw new Error(`出厂版本有更新尚未合并，先合并再回写: ${file}`);
  const user = readOrNull(userPath(r, file));
  if (!user) throw new Error(`用户目录里没有这个文件: ${file}`);
  writeIfChanged(join(path.join(repo, 'server', 'src', dir, 'assets'), rel), user, modeOf(rel));
  setBase(r, state, file, user);
  writeState(r, state);
}
