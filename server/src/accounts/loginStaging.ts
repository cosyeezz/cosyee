import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AccountFamily } from '@cosyee/shared';
import { pathKey } from '../paths.js';
import type { AccountChange, AccountDatabase } from './database.js';
import type { AdapterLoginOutcome } from './types.js';
import { lstat, mkdirPrivate, safeRemoveTreeSync } from './fs.js';

export type LoginCommit = Parameters<AdapterLoginOutcome['commitAccount']>[0];

/** 新行、配置和迁移共用一批写入；原账号排第一，后续只接管默认指向。 */
export function commitStagedAccount(
  db: AccountDatabase,
  add: Extract<AccountChange, { op: 'add' }>,
  changes: readonly AccountChange[],
  commit?: LoginCommit,
  revision?: number,
): void {
  const to = { family: add.family, id: add.account.id };
  if (commit && (commit.id !== to.id || commit.dir !== add.account.dir)) throw new Error('登录目录已变化');
  db.write([
    commit ? { ...add, place: commit.place, vmId: commit.vmId, directoryPlace: commit.directoryPlace } : add,
    ...changes,
    ...(commit?.replaces ?? []).map(({ key, hideIdentity }, index) => ({
      op: 'replaceMoved' as const, from: key, to, at: add.account.createdAt,
      hideIdentity, preserveTargetAttributes: index > 0,
    })),
  ], revision);
}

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
  /** 延迟清理传函数：服务关闭后取账号库会抛错，由统一校验按“无法核对”保留目录 */
  db: Pick<AccountDatabase, 'hasReservedId' | 'hasReservedDir'> | (() => Pick<AccountDatabase, 'hasReservedId' | 'hasReservedDir'>);
  /** 当前仍在进行中的登录目录集合（路径按 pathKey 比较） */
  activeDirs?: ReadonlySet<string>;
  /** 额外保护回调：返回 true 表示不可删除 */
  isProtected?: (id: string, dir: string) => boolean;
  /** 要求标记文件中的 flowId 与本次流程一致 */
  requireFlowId?: string;
  /** 跳过删除时的回调（只传原因，不传路径） */
  onSkip?: (reason: string) => void;
}

export interface CleanupStagingDirsOptions {
  roots: readonly string[];
  family: AccountFamily;
  db: Pick<AccountDatabase, 'hasReservedId' | 'hasReservedDir'>;
  activeDirs?: ReadonlySet<string>;
  isProtected?: (id: string, dir: string) => boolean;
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

const MAX_STAGING_MARKER_BYTES = 4096;

/** 判断目录是否带有登录暂存标记文件（标记本身必须是普通文件，不能是符号链接） */
export function hasStagingMarker(dir: string): boolean {
  try {
    const st = fs.lstatSync(path.join(dir, LOGIN_STAGING_MARKER), { throwIfNoEntry: false });
    return !!st && st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/** 校验暂存标记文件本身及内容归属（普通文件、非链接、合法 JSON、version === 1、family 及可选 flowId 匹配） */
export function verifyStagingMarker(
  dir: string,
  expectedFamily: AccountFamily,
  requireFlowId?: string,
): { ok: true; payload: StagingMarkerPayload } | { ok: false; reason: string } {
  const markerPath = path.join(dir, LOGIN_STAGING_MARKER);
  let st: fs.Stats | undefined;
  try {
    st = fs.lstatSync(markerPath, { throwIfNoEntry: false });
  } catch {
    return { ok: false, reason: 'marker-unreadable' };
  }
  if (!st) return { ok: false, reason: 'no-marker' };
  if (!st.isFile() || st.isSymbolicLink()) return { ok: false, reason: 'marker-not-regular-file' };
  if (st.size <= 0 || st.size > MAX_STAGING_MARKER_BYTES) return { ok: false, reason: 'marker-invalid-size' };

  let parsed: unknown;
  try {
    const raw = fs.readFileSync(markerPath, 'utf8');
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'marker-invalid-json' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'marker-invalid-shape' };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1) return { ok: false, reason: 'marker-invalid-version' };
  if (obj.family !== expectedFamily) return { ok: false, reason: 'marker-family-mismatch' };
  if (typeof obj.createdAt !== 'number' || !Number.isFinite(obj.createdAt)) {
    return { ok: false, reason: 'marker-invalid-createdAt' };
  }
  if (obj.flowId !== undefined && typeof obj.flowId !== 'string') {
    return { ok: false, reason: 'marker-invalid-flowId' };
  }
  if (requireFlowId !== undefined && obj.flowId !== requireFlowId) {
    return { ok: false, reason: 'marker-flow-mismatch' };
  }
  return {
    ok: true,
    payload: {
      version: 1,
      family: expectedFamily,
      ...(typeof obj.flowId === 'string' ? { flowId: obj.flowId } : {}),
      createdAt: obj.createdAt,
    },
  };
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

interface VerifiedStagingTarget {
  absDir: string;
  id: string;
  rootInfo: { base: string; parent: fs.BigIntStats };
  entry: fs.BigIntStats;
}

/** 统一删除前校验：丢弃暂存目录与启动清理共用这一处实现 */
function verifyStagingForRemoval(opts: {
  dir: string;
  root: string;
  family: AccountFamily;
  db: DiscardStagingDirOptions['db'];
  activeKeys: ReadonlySet<string> | null;
  isProtected?: (id: string, dir: string) => boolean;
  requireMarker: boolean;
  requireFlowId?: string;
  rootInfo?: { base: string; parent: fs.BigIntStats };
}): { ok: true; target: VerifiedStagingTarget } | { ok: false; reason: string } {
  const rootInfo = opts.rootInfo ?? verifiedRoot(opts.root);
  if (!rootInfo) return { ok: false, reason: 'root-unsafe' };

  const absDir = path.resolve(opts.dir);
  const entry = verifiedChildDir(rootInfo, absDir);
  if (!entry) return { ok: false, reason: 'outside-or-symlink' };

  const checkMarker = (): { ok: true } | { ok: false; reason: string } => {
    if (opts.requireMarker || opts.requireFlowId !== undefined) {
      const m = verifyStagingMarker(absDir, opts.family, opts.requireFlowId);
      return m.ok ? { ok: true } : m;
    }
    // 旧管理器用 mark: false 分配的目录不传 requireFlowId；无标记时沿用旧行为，若有标记仍校验其归属
    try {
      const st = fs.lstatSync(path.join(absDir, LOGIN_STAGING_MARKER), { throwIfNoEntry: false });
      if (!st) return { ok: true };
    } catch {
      return { ok: false, reason: 'marker-unreadable' };
    }
    const m = verifyStagingMarker(absDir, opts.family);
    return m.ok ? { ok: true } : m;
  };

  const marker = checkMarker();
  if (!marker.ok) return { ok: false, reason: marker.reason };

  const id = path.basename(absDir);
  if (opts.activeKeys?.has(pathKey(absDir))) return { ok: false, reason: 'active-login' };

  let reserved: boolean;
  try {
    const db = typeof opts.db === 'function' ? opts.db() : opts.db;
    reserved = db.hasReservedId({ family: opts.family, id }) || db.hasReservedDir(absDir);
  } catch {
    return { ok: false, reason: 'db-check-failed' };
  }
  if (reserved) return { ok: false, reason: 'registered-or-tombstone' };
  try {
    if (opts.isProtected?.(id, absDir)) return { ok: false, reason: 'protected' };
  } catch {
    console.warn(`[login-staging] ${opts.family} 读取目录占用失败，保留暂存目录`);
    return { ok: false, reason: 'protection-check-failed' };
  }

  // 紧挨删除前二次核对，防止检查期间目录被替换、重新挂链或篡改标记
  const recheckedRoot = verifiedRoot(rootInfo.base);
  if (
    !recheckedRoot
    || recheckedRoot.parent.dev !== rootInfo.parent.dev
    || recheckedRoot.parent.ino !== rootInfo.parent.ino
  ) {
    return { ok: false, reason: 'root-changed' };
  }
  const recheckedEntry = verifiedChildDir(recheckedRoot, absDir);
  if (
    !recheckedEntry
    || recheckedEntry.dev !== entry.dev
    || recheckedEntry.ino !== entry.ino
  ) {
    return { ok: false, reason: 'dir-changed' };
  }
  const recheckedMarker = checkMarker();
  if (!recheckedMarker.ok) {
    return { ok: false, reason: recheckedMarker.reason };
  }

  return { ok: true, target: { absDir, id, rootInfo: recheckedRoot, entry: recheckedEntry } };
}

/** 先删除目录内除暂存标记以外的全部内容，最后再删除标记文件和空目录；中途失败时标记仍保留 */
function removeDirContentsThenMarkerSync(dir: string): void {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === LOGIN_STAGING_MARKER) continue;
    const child = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      fs.unlinkSync(child);
    } else if (entry.isDirectory()) {
      safeRemoveTreeSync(child);
    } else {
      fs.unlinkSync(child);
    }
  }
  const markerPath = path.join(dir, LOGIN_STAGING_MARKER);
  const marker = hasStagingMarker(dir) ? fs.readFileSync(markerPath) : null;
  clearStagingMarker(dir);
  try {
    fs.rmdirSync(dir);
  } catch (err) {
    // 目录被占用删不掉时把标记放回去，否则重试和下次启动都认不出它
    if (marker) {
      try { fs.writeFileSync(markerPath, marker, { flag: 'wx', mode: 0o600 }); } catch { /* 只剩空目录 */ }
    }
    throw err;
  }
}

/** 同步丢弃未登记的新账号/暂存目录 */
export function discardStagingDirSync(opts: DiscardStagingDirOptions): boolean {
  try {
    const check = verifyStagingForRemoval({
      dir: opts.dir,
      root: opts.root,
      family: opts.family,
      db: opts.db,
      activeKeys: toActiveDirKeySet(opts.activeDirs),
      isProtected: opts.isProtected,
      requireMarker: opts.requireFlowId !== undefined,
      requireFlowId: opts.requireFlowId,
    });
    if (!check.ok) {
      opts.onSkip?.(check.reason);
      return false;
    }
    removeDirContentsThenMarkerSync(check.target.absDir);
    return true;
  } catch {
    return false;
  }
}

const RETRYABLE_REMOVE_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES']);
const ASYNC_REMOVE_RETRY_DELAYS_MS = [0, 50, 150, 300] as const;

/** 异步丢弃未登记的新账号/暂存目录（Windows 句柄占用时带重试，每轮重试均重新校验归属与标记） */
export async function discardStagingDir(opts: DiscardStagingDirOptions): Promise<boolean> {
  for (let attempt = 0; attempt < ASYNC_REMOVE_RETRY_DELAYS_MS.length; attempt += 1) {
    const delay = ASYNC_REMOVE_RETRY_DELAYS_MS[attempt]!;
    if (delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    const check = verifyStagingForRemoval({
      dir: opts.dir,
      root: opts.root,
      family: opts.family,
      db: opts.db,
      activeKeys: toActiveDirKeySet(opts.activeDirs),
      isProtected: opts.isProtected,
      requireMarker: opts.requireFlowId !== undefined,
      requireFlowId: opts.requireFlowId,
    });
    if (!check.ok) {
      if (attempt > 0 && !lstat(path.resolve(opts.dir))) return true;
      opts.onSkip?.(check.reason);
      return false;
    }
    try {
      removeDirContentsThenMarkerSync(check.target.absDir);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' && !lstat(check.target.absDir)) return true;
      if (!code || !RETRYABLE_REMOVE_CODES.has(code) || attempt === ASYNC_REMOVE_RETRY_DELAYS_MS.length - 1) {
        return false;
      }
    }
  }
  return false;
}

/**
 * 启动时清理上次崩溃留下的暂存目录。
 * 必须同时满足以下条件才删，缺一不删，只记日志：
 * 1. 目录在账号根目录内（解析链接后的真实路径，不穿过根或子目录链接）
 * 2. 目录内存在合法的暂存标记文件 `.cosyee-login-staging`（普通文件、JSON 合法、version===1、family 匹配）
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

      const check = verifyStagingForRemoval({
        dir,
        root: rootInfo.base,
        family,
        db,
        activeKeys,
        isProtected: opts.isProtected,
        requireMarker: true,
        rootInfo,
      });
      if (!check.ok) {
        recordSkip(check.reason, name);
        if (check.reason === 'root-changed') break;
        continue;
      }

      try {
        removeDirContentsThenMarkerSync(check.target.absDir);
        cleaned.push(name);
        onCleaned?.(name);
      } catch {
        recordSkip('remove-failed', name);
      }
    }
  }

  return { cleaned, skipped };
}
