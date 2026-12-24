import fs from 'node:fs';
import path from 'node:path';
import { cosyeeHome, isSafeId, normalizeDir, pathKey } from '../paths.js';

const TYPE_RE = /^[a-z0-9_-]{1,32}$/;
const RESERVED_NAMES = new Set(['default', 'shared']);
const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;

/** 虚拟机隔离模式下的账号根目录：<cosyeeHome()>/engine-isolated/accounts/<type> */
export function isolatedAccountsRoot(type = 'claude'): string {
  if (typeof type !== 'string' || !TYPE_RE.test(type)) {
    throw new Error(`非法的独立账号类型: ${String(type)}`);
  }
  return path.join(cosyeeHome(), 'engine-isolated', 'accounts', type);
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
export function isIsolatedDir(dir: string | null | undefined, type = 'claude'): boolean {
  if (typeof dir !== 'string' || !dir || dir.includes('\0') || !path.isAbsolute(dir)) return false;
  if (typeof type !== 'string' || !TYPE_RE.test(type)) return false;
  if (dir.split(/[\\/]+/).includes('..')) return false;

  const homeAbs = normalizeDir(cosyeeHome());
  const isolatedBase = normalizeDir(path.join(homeAbs, 'engine-isolated'));
  const accountsBase = normalizeDir(path.join(isolatedBase, 'accounts'));
  const rootAbs = normalizeDir(path.join(accountsBase, type));
  const targetAbs = normalizeDir(dir);

  if (pathKey(targetAbs) === pathKey(rootAbs)) return false;
  if (pathKey(path.dirname(targetAbs)) !== pathKey(rootAbs)) return false;

  const name = path.basename(targetAbs);
  if (!isSafeId(name) || RESERVED_NAMES.has(name.toLowerCase()) || WIN_RESERVED_RE.test(name)) {
    return false;
  }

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
