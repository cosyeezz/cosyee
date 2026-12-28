import fs from 'node:fs';
import path from 'node:path';
import { ACCOUNT_KIND_ENGINE, MAIN_ENGINE_IDS, MAIN_ENGINES, isMainEngineId, supportsVm, type AccountFamily, type AccountKind } from '@cosyee/shared';
import { cosyeeHome, normalizeDir, pathKey } from '../paths.js';
import { isSafeId } from '../engine/shared/pathIds.js';

const RESERVED_NAMES = new Set(['default', 'shared']);
const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;

/** 虚拟机隔离模式下的账号根目录：<cosyeeHome()>/engine-isolated/accounts/<type> */
export function isolatedAccountsRoot(type: string): string {
  if (!isMainEngineId(type)) {
    throw new Error(`非法的独立账号类型: ${String(type)}`);
  }
  return path.join(cosyeeHome(), 'engine-isolated', 'accounts', type);
}

// 只用于拒绝同步读取，不能代替含真实路径检查的归属校验。
export function outsideHost(dir: string | null): boolean {
  if (!dir) return false;
  if (/^[\\/]{2}/.test(dir)) return true;
  const base = pathKey(normalizeDir(path.join(cosyeeHome(), 'engine-isolated', 'accounts')));
  const target = pathKey(normalizeDir(dir));
  return target === base || target.startsWith(base + path.sep);
}

export function vmAccountRoot(kind: AccountKind): string {
  const type = ACCOUNT_KIND_ENGINE[kind];
  if (!supportsVm(type)) throw new Error(`引擎 ${type} 暂不支持在虚拟机中运行`);
  return isolatedAccountsRoot(type);
}

export function ownsVmDirectory(kind: AccountKind, dir: string | null | undefined): boolean {
  const type = ACCOUNT_KIND_ENGINE[kind];
  return supportsVm(type) && isIsolatedDir(dir, type);
}

/** 阻止同族不同类型的隔离凭据被当成本机凭据读取。 */
export function familyHasVmDirectory(family: AccountFamily, dir: string | null | undefined): boolean {
  return MAIN_ENGINE_IDS.some(type => MAIN_ENGINES[type].family === family && supportsVm(type) && isIsolatedDir(dir, type));
}

export type DirectoryPlace = 'host' | 'vm' | 'invalid';

export async function verifyDirectoryPlace(kind: AccountKind, dir: string): Promise<DirectoryPlace> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      resolveDirectoryPlace(kind, dir),
      new Promise<'invalid'>(resolve => { timer = setTimeout(() => resolve('invalid'), 5000); timer.unref(); }),
    ]);
  } finally { clearTimeout(timer); }
}

/** 登记时解析别名，不把指向其他引擎或隔离根之外的链接当作合法隔离目录。 */
export async function resolveDirectoryPlace(kind: AccountKind, dir: string, missing?: () => void): Promise<DirectoryPlace> {
  if (/^[\\/]{2}/.test(dir)) return 'invalid';
  try {
    const real = normalizeDir(await fs.promises.realpath(dir).catch(error => {
      if (error.code === 'ENOENT') missing?.();
      throw error;
    }));
    if (/^[\\/]{2}/.test(real)) return 'invalid';
    if (!(await fs.promises.stat(real)).isDirectory()) return 'invalid';
    const type = ACCOUNT_KIND_ENGINE[kind];
    if (supportsVm(type)) {
      const root = isolatedAccountsRoot(type);
      const resolved = await fs.promises.realpath(root).catch(() => root);
      if (pathKey(path.dirname(real)) === pathKey(normalizeDir(resolved))) {
        if (!validAccountName(real)) return 'invalid';
        for (const p of [path.dirname(path.dirname(root)), path.dirname(root), root, real]) {
          const stat = await fs.promises.lstat(p);
          if (!stat.isDirectory() || stat.isSymbolicLink()) return 'invalid';
        }
        return 'vm';
      }
    }
    return outsideHost(dir) || outsideHost(real) ? 'invalid' : 'host';
  } catch { return 'invalid'; }
}

/** 新增时仅为标准隔离目录预选位置，不作为真实归属证明。 */
export function initialVmPlace(kind: AccountKind, dir: string): boolean {
  const type = ACCOUNT_KIND_ENGINE[kind];
  if (!supportsVm(type) || !path.isAbsolute(dir) || dir.split(/[\\/]+/).includes('..')) return false;
  const target = normalizeDir(dir);
  return pathKey(path.dirname(target)) === pathKey(normalizeDir(isolatedAccountsRoot(type))) && validAccountName(target);
}

function validAccountName(target: string): boolean {
  const name = path.basename(target);
  return isSafeId(name) && !RESERVED_NAMES.has(name.toLowerCase()) && !WIN_RESERVED_RE.test(name);
}

function checkRealDirOrMissing(p: string): boolean {
  try {
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!st) return true;
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

/**
 * 判断目录是否属于指定类型的虚拟机独立账号根的直接子目录。
 * - 先规范化路径（兼容 Windows 大小写与斜杠差异），拒绝越界与非法名称；
 * - 拒绝独立根（及其 engine-isolated/accounts 祖先）或账号目录本身是符号链接 / junction。
 */
export function isIsolatedDir(dir: string | null | undefined, type: string): boolean {
  if (!isMainEngineId(type)) throw new Error('未登记的引擎类型');
  if (typeof dir !== 'string' || !dir || dir.includes('\0') || !path.isAbsolute(dir)) return false;
  if (dir.split(/[\\/]+/).includes('..')) return false;

  const homeAbs = normalizeDir(cosyeeHome());
  const isolatedBase = normalizeDir(path.join(homeAbs, 'engine-isolated'));
  const accountsBase = normalizeDir(path.join(isolatedBase, 'accounts'));
  const rootAbs = normalizeDir(path.join(accountsBase, type));
  const targetAbs = normalizeDir(dir);

  if (pathKey(targetAbs) === pathKey(rootAbs)) return false;
  if (pathKey(path.dirname(targetAbs)) !== pathKey(rootAbs)) return false;

  if (!validAccountName(targetAbs)) return false;

  for (const p of [isolatedBase, accountsBase, rootAbs, targetAbs]) {
    if (!checkRealDirOrMissing(p)) return false;
  }

  // 若独立根与账号目录都已存在，再通过 realpath.native 复核，防止重解析点绕过。
  try {
    const rootSt = fs.lstatSync(rootAbs, { throwIfNoEntry: false });
    const targetSt = fs.lstatSync(targetAbs, { throwIfNoEntry: false });
    if (rootSt && targetSt) {
      const realRoot = normalizeDir(fs.realpathSync.native(rootAbs));
      const realTarget = normalizeDir(fs.realpathSync.native(targetAbs));
      if (pathKey(path.dirname(realTarget)) !== pathKey(realRoot)) return false;
    }
  } catch {
    return false;
  }

  return true;
}
