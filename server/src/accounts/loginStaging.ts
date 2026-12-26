import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AccountFamily } from '@cosyee/shared';
import { pathKey } from '../paths.js';
import type { AccountDatabase } from './database.js';
import { lstat, mkdirPrivate, safeRemoveAccountDir, safeRemoveTreeSync } from './fs.js';

/** 新账号登录暂存目录的标记文件名；登录成功写入账号行后再删除 */
export const LOGIN_STAGING_MARKER = '.cosyee-login-staging';

export const STAGING_ACCOUNT_ID_RE = /^[a-z0-9]{4,32}$/;

const RESERVED_DIR_NAMES = new Set(['default', 'shared']);
const WIN_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;

export interface StagingMarkerPayload {
  version: 1;
  family: AccountFamily;
  flowId?: string;
  createdAt: number;
}

export interface AllocatedStagingDir {
  id: string;
  dir: string;
  markerPath?: string;
}

export interface AllocateStagingDirOptions {
  root: string;
  family: AccountFamily;
  db: Pick<AccountDatabase, 'hasReservedId' | 'hasReservedDir'>;
  /** 是否写入暂存标记文件，默认 true；旧管理器兼容分配目录时可传 false */
  mark?: boolean;
  flowId?: string;
  now?: () => number;
  /** 分配完目录后的额外初始化（例如确保子目录存在），失败时自动回滚删除目录 */
  prepare?: (dir: string) => void;
}

export interface DiscardStagingDirOptions {
  dir: string;
  root: string;
  family: AccountFamily;
  db: Pick<AccountDatabase, 'hasReservedId' | 'hasReservedDir'>;
  /** 当前仍在进行中的登录目录集合（路径按 pathKey 比较） */
  activeDirs?: ReadonlySet<string>;
  /** 额外保护回调：返回 true 表示不可删除 */
  isProtected?: (id: string, dir: string) => boolean;
}

export interface CleanupStagingDirsOptions {
  roots: readonly string[];
  family: AccountFamily;
  db: Pick<AccountDatabase, 'hasReservedId' | 'hasReservedDir'>;
  activeDirs?: ReadonlySet<string>;
  /** 跳过日志回调（不输出敏感信息，只给原因与目录名） */
  onSkip?: (reason: string, name: string) => void;
  onCleaned?: (name: string) => void;
}

export interface CleanupStagingResult {
  cleaned: string[];
  skipped: Array<{ name: string; reason: string }>;
}

function newAccountId(): string {
  return crypto.randomBytes(5).toString('hex');
}

function isValidEntryName(name: string): boolean {
  if (!name || name === '.' || name === '..' || name.includes('\0') || name.includes('\ufffd')) return false;
  if (RESERVED_DIR_NAMES.has(name.toLowerCase())) return false;
  if (process.platform === 'win32' && (/[<>:"|?*\x00-\x1f]|[. ]$/.test(name) || WIN_RESERVED_NAME_RE.test(name))) {
    return false;
  }
  return STAGING_ACCOUNT_ID_RE.test(name);
}

/** 校验路径本身是真实目录（非符号链接/重解析点），且 realpath 与原路径一致 */
function verifiedRealDir(dir: string): fs.BigIntStats | null {
  try {
    const st = fs.lstatSync(dir, { bigint: true });
    if (!st.isDirectory() || st.isSymbolicLink()) return null;
    if (pathKey(fs.realpathSync.native(dir)) !== pathKey(dir)) return null;
    return st;
  } catch {
    return null;
  }
}

/** 从盘符逐级校验账号根目录，不允许穿过任何符号链接或 junction */
function verifiedRoot(root: string): { base: string; parent: fs.BigIntStats } | null {
  if (!root || typeof root !== 'string' || root.includes('\0') || !path.isAbsolute(root)) return null;
  const resolved = path.resolve(root);
  const drive = path.parse(resolved).root;
  const windows = process.platform === 'win32';
  if (!drive || (windows && !/^[a-z]:[\\/]$/i.test(drive))) return null;

  let current = drive;
  let stat: fs.BigIntStats | null = null;
  const parts = resolved.slice(drive.length).split(windows ? /[\\/]/ : '/').filter(Boolean);
  if (parts.length === 0) return null;

  for (const part of parts) {
    if (part === '.' || part === '..' || part.includes('\ufffd')) return null;
    if (windows && (/[<>:"|?*\x00-\x1f]|[. ]$/.test(part) || WIN_RESERVED_NAME_RE.test(part))) return null;
    current = path.join(current, part);
    stat = verifiedRealDir(current);
    if (!stat) return null;
  }
  if (!stat) return null;
  return { base: current, parent: stat };
}

/** 校验 target 是 verifiedRoot 的直接真实子目录（解析链接后仍在根内） */
function verifiedChildDir(
  rootInfo: { base: string; parent: fs.BigIntStats },
  target: string,
): fs.BigIntStats | null {
  const abs = path.resolve(target);
  if (pathKey(path.dirname(abs)) !== pathKey(rootInfo.base)) return null;
  const name = path.basename(abs);
  if (!isValidEntryName(name)) return null;

  const entry = verifiedRealDir(abs);
  if (!entry) return null;
  if (entry.dev !== rootInfo.parent.dev || entry.ino === rootInfo.parent.ino) return null;

  try {
    const realRoot = fs.realpathSync.native(rootInfo.base);
    const realTarget = fs.realpathSync.native(abs);
    if (pathKey(path.dirname(realTarget)) !== pathKey(realRoot)) return null;
  } catch {
    return null;
  }
  return entry;
}

/** 判断目录是否带有登录暂存标记文件（标记本身必须是普通文件，不能是符号链接） */
export function hasStagingMarker(dir: string): boolean {
  try {
    const st = fs.lstatSync(path.join(dir, LOGIN_STAGING_MARKER), { throwIfNoEntry: false });
    return !!st && st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/** 在目录中写入登录暂存标记文件 */
export function writeStagingMarker(
  dir: string,
  family: AccountFamily,
  opts: { flowId?: string; now?: () => number } = {},
): string {
  const markerPath = path.join(dir, LOGIN_STAGING_MARKER);
  const payload: StagingMarkerPayload = {
    version: 1,
    family,
    ...(opts.flowId ? { flowId: opts.flowId } : {}),
    createdAt: (opts.now ?? Date.now)(),
  };
  const fd = fs.openSync(markerPath, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(payload), 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return markerPath;
}

/** 账号写入数据库成功后清除暂存标记文件 */
export function clearStagingMarker(dir: string): void {
  const markerPath = path.join(dir, LOGIN_STAGING_MARKER);
  try {
    const st = fs.lstatSync(markerPath, { throwIfNoEntry: false });
    if (st && st.isFile() && !st.isSymbolicLink()) {
      fs.unlinkSync(markerPath);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
}

/** 为登录分配一个新的唯一账号目录（可选写入暂存标记） */
export function allocateStagingDir(opts: AllocateStagingDirOptions): AllocatedStagingDir {
  const { root, family, db, flowId, now, prepare } = opts;
  const mark = opts.mark ?? true;
  let id = newAccountId();
  while (
    db.hasReservedId({ family, id })
    || db.hasReservedDir(path.join(root, id))
    || fs.existsSync(path.join(root, id))
  ) {
    id = newAccountId();
  }
  const dir = path.join(root, id);
  mkdirPrivate(dir);
  try {
    const markerPath = mark ? writeStagingMarker(dir, family, { flowId, now }) : undefined;
    prepare?.(dir);
    return markerPath ? { id, dir, markerPath } : { id, dir };
  } catch (err) {
    try {
      safeRemoveTreeSync(dir);
    } catch { /* 留待启动清理处理 */ }
    throw err;
  }
}

function toActiveDirKeySet(activeDirs?: ReadonlySet<string>): Set<string> | null {
  if (!activeDirs || activeDirs.size === 0) return null;
  const out = new Set<string>();
  for (const entry of activeDirs) {
    out.add(pathKey(path.resolve(entry)));
  }
  return out;
}

function canDiscard(opts: DiscardStagingDirOptions): { ok: true; rootInfo: { base: string; parent: fs.BigIntStats } } | { ok: false } {
  const { dir, root, family, db, activeDirs, isProtected } = opts;
  const rootInfo = verifiedRoot(root);
  if (!rootInfo) return { ok: false };
  const entry = verifiedChildDir(rootInfo, dir);
  if (!entry) return { ok: false };

  const id = path.basename(path.resolve(dir));
  const activeKeys = toActiveDirKeySet(activeDirs);
  if (activeKeys?.has(pathKey(path.resolve(dir)))) return { ok: false };
  try {
    if (db.hasReservedId({ family, id }) || db.hasReservedDir(dir)) return { ok: false };
  } catch {
    return { ok: false };
  }
  if (isProtected?.(id, dir)) return { ok: false };
  return { ok: true, rootInfo };
}

/** 同步丢弃未登记的新账号/暂存目录 */
export function discardStagingDirSync(opts: DiscardStagingDirOptions): boolean {
  try {
    const check = canDiscard(opts);
    if (!check.ok) return false;
    safeRemoveTreeSync(path.resolve(opts.dir));
    return true;
  } catch {
    return false;
  }
}

/** 异步丢弃未登记的新账号/暂存目录（Windows 句柄占用时带重试） */
export async function discardStagingDir(opts: DiscardStagingDirOptions): Promise<boolean> {
  try {
    const check = canDiscard(opts);
    if (!check.ok) return false;
    await safeRemoveAccountDir(path.resolve(opts.dir), check.rootInfo.base);
    return true;
  } catch {
    return false;
  }
}

/**
 * 启动时清理上次崩溃留下的暂存目录。
 * 必须同时满足以下三个条件才删，缺一不删，只记日志：
 * 1. 目录在账号根目录内（解析链接后的真实路径，不穿过根或子目录链接）
 * 2. 目录内存在暂存标记文件 `.cosyee-login-staging`
 * 3. 账号表（含墓碑）中没有登记该 ID 或目录，且不在活跃登录中
 */
export function cleanupStagingDirs(opts: CleanupStagingDirsOptions): CleanupStagingResult {
  const { roots, family, db, activeDirs, onSkip, onCleaned } = opts;
  const cleaned: string[] = [];
  const skipped: Array<{ name: string; reason: string }> = [];
  const activeKeys = toActiveDirKeySet(activeDirs);

  const recordSkip = (reason: string, name: string) => {
    skipped.push({ name, reason });
    onSkip?.(reason, name);
  };

  for (const root of roots) {
    if (!root || !lstat(root)) continue;
    const rootInfo = verifiedRoot(root);
    if (!rootInfo) {
      recordSkip('root-unsafe', path.basename(root) || root);
      continue;
    }

    let entries: string[];
    try {
      entries = fs.readdirSync(rootInfo.base);
    } catch {
      recordSkip('root-unreadable', path.basename(rootInfo.base));
      continue;
    }

    for (const name of entries) {
      const dir = path.join(rootInfo.base, name);
      if (!isValidEntryName(name)) {
        if (hasStagingMarker(dir)) recordSkip('invalid-name', name);
        continue;
      }

      const entry = verifiedChildDir(rootInfo, dir);
      if (!entry) {
        recordSkip('outside-or-symlink', name);
        continue;
      }

      if (!hasStagingMarker(dir)) {
        recordSkip('no-marker', name);
        continue;
      }

      if (activeKeys?.has(pathKey(path.resolve(dir)))) {
        recordSkip('active-login', name);
        continue;
      }

      let reserved: boolean;
      try {
        reserved = db.hasReservedId({ family, id: name }) || db.hasReservedDir(dir);
      } catch {
        recordSkip('db-check-failed', name);
        continue;
      }
      if (reserved) {
        recordSkip('registered-or-tombstone', name);
        continue;
      }

      // 二次核对，防止检查期间目录被替换或重新挂链
      const recheckedRoot = verifiedRoot(rootInfo.base);
      if (!recheckedRoot || recheckedRoot.parent.dev !== rootInfo.parent.dev || recheckedRoot.parent.ino !== rootInfo.parent.ino) {
        recordSkip('root-changed', name);
        break;
      }
      const recheckedEntry = verifiedChildDir(recheckedRoot, dir);
      if (!recheckedEntry || recheckedEntry.dev !== entry.dev || recheckedEntry.ino !== entry.ino || !hasStagingMarker(dir)) {
        recordSkip('dir-changed', name);
        continue;
      }

      try {
        safeRemoveTreeSync(dir);
        cleaned.push(name);
        onCleaned?.(name);
      } catch {
        recordSkip('remove-failed', name);
      }
    }
  }

  return { cleaned, skipped };
}
