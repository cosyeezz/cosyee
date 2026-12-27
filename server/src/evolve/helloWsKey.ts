// 任务 cwd → hello 对象的 wsKey（worktree 归并到主仓库），与 hello CLI 的 resolveWorkspace 同法
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { encodeCwd } from '../engine/shared/pathIds.js';

/** 与 hello CLI 的 normalizeDir 一致：绝对路径、去尾部分隔符、Windows 盘符大写 */
function normalizeDir(p: string): string {
  let r = path.resolve(p);
  const root = path.parse(r).root;
  if (r.length > root.length) r = r.replace(/[\\/]+$/, '');
  if (process.platform === 'win32' && /^[a-z]:/.test(r)) r = r[0]!.toUpperCase() + r.slice(1);
  return r;
}

function gitOut(args: string[], cwd: string): string | null {
  try {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 3000, windowsHide: true });
    if (r.error || r.status !== 0) return null;
    return (r.stdout || '').trim() || null;
  } catch {
    return null;
  }
}

/** 任务 cwd 所在仓库主根目录的 wsKey（与 hello CLI 的 resolveWorkspace 同法：worktree 归到主仓库）；cwd 不存在时返回 null */
export function helloWsKeyOf(cwd: string): string | null {
  if (!cwd || !fs.existsSync(cwd)) return null;
  const top = gitOut(['rev-parse', '--show-toplevel'], cwd);
  if (!top) return encodeCwd(normalizeDir(cwd));
  const common =
    gitOut(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd) ?? gitOut(['rev-parse', '--git-common-dir'], cwd);
  const root = common ? path.dirname(path.resolve(cwd, common)) : top;
  return encodeCwd(normalizeDir(root));
}
