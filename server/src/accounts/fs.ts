// 账号目录通用的安全文件工具（agy / codex 等多账号管理共用，与具体 CLI 无关）：
// 删除只解除链接、不跟进；Windows 占用时带重试；令牌类文件原子替换并可回滚。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathKey } from '../paths.js';
import { removeLink } from './links.js';

export const RETRY_ERRORS = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES']);

/** 邮箱归一化（去首尾空白与标点、转小写）后算 sha256 哈希；无效返回 null */
export function hashEmail(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const email = raw.replace(/[.,;:!?]+$/, '').trim().toLowerCase();
  if (!email) return null;
  return crypto.createHash('sha256').update(email).digest('hex');
}

export function lstat(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

/** 递归安全删除目录树：遇到 symlink / junction 只解除链接，绝不跟进删除目标内容 */
export function safeRemoveTreeSync(dir: string): void {
  const st = lstat(dir);
  if (!st) return;
  if (st.isSymbolicLink()) {
    removeLink(dir);
    return;
  }
  if (!st.isDirectory()) {
    fs.unlinkSync(dir);
    return;
  }
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const cst = lstat(p);
    if (!cst) continue;
    if (cst.isSymbolicLink()) removeLink(p);
    else if (cst.isDirectory()) safeRemoveTreeSync(p);
    else fs.unlinkSync(p);
  }
  fs.rmdirSync(dir);
}

/** 启动清理只允许原路径上的真实目录，不能把链接解析到的目标当作清理根。 */
function startupDirectory(dir: string) {
  const st = fs.lstatSync(dir, { bigint: true });
  if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync.native(dir) !== dir) return;
  return st;
}

function startupRoot(root: string) {
  const drive = path.parse(root).root;
  const windows = process.platform === 'win32';
  if (!drive || (windows && !/^[a-z]:[\\/]$/i.test(drive))) return;
  let current = drive;
  let stat: fs.BigIntStats | undefined;
  for (const part of root.slice(drive.length).split(windows ? /[\\/]/ : '/')) {
    if (!part) continue;
    if (part === '.' || part === '..' || part.includes('\ufffd')) return;
    if (windows && /[<>:"|?*\x00-\x1f]|[. ]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part)) return;
    current = path.join(current, part);
    stat = startupDirectory(current);
    if (!stat) return;
  }
  if (stat) return { base: current, parent: stat };
}

/** 启动时只能回收旧空目录。登录失败的备份、会话及其他未知文件一律保留。 */
export function cleanupEmptyAccountDirs(
  root: string, cutoff: number, idPattern: RegExp, canRemove: (id: string, dir: string) => boolean,
): void {
  try {
    const checked = startupRoot(root);
    if (!checked || !Number.isFinite(cutoff)) return;
    const { base, parent } = checked;
    for (const name of fs.readdirSync(base)) {
      if (name === 'default' || name === 'shared' || !idPattern.test(name)) continue;
      const dir = path.join(base, name);
      if (path.dirname(dir) !== base || path.basename(dir) !== name) continue;
      try {
        const entry = startupDirectory(dir);
        if (!entry || entry.dev !== parent.dev || entry.ino === parent.ino || Number(entry.mtimeMs) >= cutoff) continue;
        if (!canRemove(name, dir)) continue;
        // 业务检查期间可能换了根或候选目录。复核身份，最终由 rmdir 原子判空，不重试。
        const current = startupRoot(base)?.parent;
        if (!current || current.dev !== parent.dev || current.ino !== parent.ino) return;
        const latest = startupDirectory(dir);
        if (!latest || latest.dev !== entry.dev || latest.ino !== entry.ino || latest.mtimeNs !== entry.mtimeNs) continue;
        fs.rmdirSync(dir);
      } catch { /* 非空、占用或无法确认安全时保留 */ }
    }
  } catch { /* 根目录缺失或无法验证，跳过本轮清理 */ }
}

/** 校验 dir 是 root 的直接子目录（含 realpath 校验），通过后安全删除；Windows 占用时重试几次 */
export async function safeRemoveAccountDir(dir: string, root: string): Promise<void> {
  const rootAbs = path.resolve(root);
  const abs = path.resolve(dir);
  const rel = path.relative(rootAbs, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep) || rel.includes('/')) return;
  const st = lstat(abs);
  if (!st) return;
  if (st.isSymbolicLink()) {
    removeLink(abs);
    return;
  }
  let rootReal: string;
  let parentReal: string;
  try {
    rootReal = fs.realpathSync(rootAbs);
    parentReal = fs.realpathSync(path.dirname(abs));
  } catch {
    return;
  }
  if (pathKey(parentReal) !== pathKey(rootReal)) return;

  for (let i = 0; ; i++) {
    try {
      safeRemoveTreeSync(abs);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (i >= 5 || !code || !RETRY_ERRORS.has(code)) throw e;
      await new Promise((r) => setTimeout(r, 50 * (i + 1)));
    }
  }
}

/** 通用文件 / 目录操作占用重试（Windows 句柄释放延迟）；失败静默 */
export async function retrySilently(fn: () => void, maxRetries = 8): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      fn();
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') return;
      if (i >= maxRetries || !code || !RETRY_ERRORS.has(code)) return;
      await new Promise((r) => setTimeout(r, 50 * (i + 1)));
    }
  }
}

/** Windows 偶发占用时带重试的 rename */
export async function renameRetry(from: string, to: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await fs.promises.rename(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (i >= 5 || !code || !RETRY_ERRORS.has(code)) throw e;
      await new Promise((r) => setTimeout(r, 50 * (i + 1)));
    }
  }
}

/** 创建 0700 权限的账号目录 */
export function mkdirPrivate(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch { /* Windows 忽略 */ }
}

export class AuthFileRollbackError extends Error {
  constructor() {
    super('更新登录失败，无法确认原凭据已完整恢复，请检查账号目录');
  }
}

/**
 * 四参数用法保留原有语义：移动存在的新文件，缺失的可选文件不动。
 * 重登可指定多份必需文件，并在换入和清除标记后同步提交 SQL。
 * 提交前保留私有备份，任一步抛错则逆序撤回；回滚失败时保留备份。
 */
export async function replaceAuthFiles(
  tempDir: string, targetDir: string, names: readonly string[], requiredName: string | readonly string[],
  commit?: () => void, clear: readonly string[] = [],
): Promise<void> {
  const required = typeof requiredName === 'string' ? [requiredName] : requiredName;
  const all = [...names, ...clear];
  if (!required.length || required.some((name) => !names.includes(name))) throw new Error('未找到新的令牌文件');
  if (new Set(all).size !== all.length || all.some((name) => !name || path.basename(name) !== name || name === '.' || name === '..')) {
    throw new Error('认证文件名无效');
  }
  const parent = fs.lstatSync(targetDir, { throwIfNoEntry: false });
  if (parent && !parent.isDirectory()) throw new Error('账号目录不可用');
  if (!parent || !commit) mkdirPrivate(targetDir);
  const stage = await fs.promises.mkdtemp(path.join(targetDir, '.login-'));
  const files: { target: string; backup: string | null; fresh: string | null }[] = [];
  let applied = 0;
  let rollbackFailed = false;
  try {
    for (const name of all) {
      let fresh: string | null = null;
      if (names.includes(name)) {
        const src = path.join(tempDir, name);
        const incoming = fs.lstatSync(src, { throwIfNoEntry: false });
        if (!incoming && !required.includes(name)) continue;
        if (!incoming?.isFile()) throw new Error('未找到新的令牌文件');
        fresh = src;
        if (commit) {
          // 登录临时目录可能跨盘。先在目标目录内准备好新文件，再逐个原子换入。
          fresh = path.join(stage, 'new-' + name);
          await fs.promises.copyFile(src, fresh, fs.constants.COPYFILE_EXCL);
          await fs.promises.chmod(fresh, 0o600);
        }
      }
      const target = path.join(targetDir, name);
      const old = fs.lstatSync(target, { throwIfNoEntry: false });
      if (old && !old.isFile()) throw new Error('认证文件不可用');
      const backup = old ? path.join(stage, 'old-' + name) : null;
      if (fresh && backup) await fs.promises.copyFile(target, backup, fs.constants.COPYFILE_EXCL);
      if (fresh || backup) files.push({ target, backup, fresh });
    }
    for (const file of files) {
      if (file.fresh) await renameRetry(file.fresh, file.target);
      else await renameRetry(file.target, file.backup!);
      applied++;
    }
    commit?.();
  } catch (error) {
    while (applied) {
      const file = files[--applied];
      try {
        if (file.backup) await renameRetry(file.backup, file.target);
        else await renameRetry(file.target, file.fresh!);
      } catch {
        rollbackFailed = true;
      }
    }
    if (rollbackFailed) throw new AuthFileRollbackError();
    throw error;
  } finally {
    // 已提交的事务不能因清理失败而重试。只清理本次 mkdtemp 创建的目录。
    if (!rollbackFailed) await safeRemoveAccountDir(stage, targetDir).catch(() => {
      console.warn('登录暂存目录未能清理');
    });
  }
}
