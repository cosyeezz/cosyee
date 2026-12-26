// 纪要放在哪：<项目>/.cosyee/notes/<会话 id>/；工作树里的会话放主仓库；写不了退回 <数据目录>/notes/<会话 id>/。
import fs from 'node:fs';
import path from 'node:path';
import { isRealDir, lstatOrNull, readTextOrNull, tmpSuffix } from './files.js';

export const NOTES_FILE = 'notes.md';

/** 从 cwd 向上找最近的 .git；找不到返回 null */
function findGitEntry(cwd: string): string | null {
  for (let dir = path.resolve(cwd); ;) {
    const entry = path.join(dir, '.git');
    if (lstatOrNull(entry)) return entry;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * 工作树对应的主仓库根目录。
 * - undefined：不是工作树（普通仓库、子模块、不在仓库里），用 cwd
 * - null：是工作树，但主仓库没有工作目录（裸仓库等）
 */
function mainRepoOf(cwd: string): string | null | undefined {
  const entry = findGitEntry(cwd);
  if (!entry || !lstatOrNull(entry)?.isFile()) return undefined;
  const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(readTextOrNull(entry) ?? '')?.[1];
  if (!pointer) return undefined;
  const gitDir = path.resolve(path.dirname(entry), pointer);
  const common = readTextOrNull(path.join(gitDir, 'commondir'))?.trim();
  if (!common) return undefined;
  const commonDir = path.resolve(gitDir, common);
  if (path.basename(commonDir) !== '.git' || !isRealDir(commonDir)) return null;
  return path.dirname(commonDir);
}

/** 纪要所属的项目目录；没有合适位置时返回 null。只读文件，不启动 git */
export function projectDirOf(cwd: string | undefined): string | null {
  if (!cwd || !path.isAbsolute(cwd)) return null;
  // 网络路径（含 \\wsl$）同步读写可能长时间卡住服务，也可能拉起虚拟机
  if (/^[\\/]{2}/.test(cwd)) return null;
  try {
    if (!fs.statSync(cwd).isDirectory()) return null;
    const main = mainRepoOf(cwd);
    return main === undefined ? path.resolve(cwd) : main;
  } catch {
    return null;
  }
}

/** 会话在项目里的纪要目录（不创建）；没有合适位置时返回 null */
export function projectNotesDir(cwd: string | undefined, sessionId: string): string | null {
  const project = projectDirOf(cwd);
  if (!project) return null;
  const cosyee = path.join(project, '.cosyee');
  const root = path.join(cosyee, 'notes');
  // 仓库里带来的链接可能指向别处，不跟过去写
  for (const dir of [cosyee, root]) {
    if (lstatOrNull(dir) && !isRealDir(dir)) return null;
  }
  return path.join(root, sessionId);
}

export function fallbackNotesDir(stateDir: string, sessionId: string): string {
  return path.join(path.resolve(stateDir), 'notes', sessionId);
}

/** 只读检查能否在 dir 下建立会话纪要目录（不创建任何目录或文件） */
export function canWriteNotesDir(dir: string): boolean {
  let probe = path.resolve(dir);
  for (;;) {
    const st = lstatOrNull(probe);
    if (st) {
      if (!st.isDirectory() || st.isSymbolicLink()) return false;
      try {
        fs.accessSync(probe, fs.constants.W_OK);
        return true;
      } catch {
        return false;
      }
    }
    const parent = path.dirname(probe);
    if (parent === probe) return false;
    probe = parent;
  }
}

/** 建好会话目录和 .gitignore；失败时抛出 */
export function createNotesDir(dir: string): void {
  const root = path.dirname(dir);
  fs.mkdirSync(root, { recursive: true });
  try {
    fs.writeFileSync(path.join(root, '.gitignore'), '*\n', { flag: 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  fs.mkdirSync(dir, { recursive: true });
  if (!isRealDir(dir)) throw new Error('纪要目录不是普通目录');
  // Windows 上查权限位不准，实际写一次才知道能不能写
  const probe = path.join(dir, `.${tmpSuffix()}`);
  fs.writeFileSync(probe, '', { flag: 'wx' });
  fs.rmSync(probe, { force: true });
}

/** 递归删除前的核对：只认 <…>/.cosyee/notes/<id> 和 <数据目录>/notes/<id>，沿途不能是链接 */
export function isRemovableNotesDir(dir: string, sessionId: string, stateDir: string): boolean {
  const target = path.resolve(dir);
  const root = path.dirname(target);
  const holder = path.dirname(root);
  if (path.basename(target) !== sessionId || path.basename(root) !== 'notes') return false;
  const inProject = path.basename(holder) === '.cosyee' && isRealDir(holder);
  const inState = target === fallbackNotesDir(stateDir, sessionId);
  return (inProject || inState) && isRealDir(root) && isRealDir(target);
}
