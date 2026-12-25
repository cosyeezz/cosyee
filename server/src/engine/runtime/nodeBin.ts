import { statSync } from 'node:fs';
import path from 'node:path';

export interface NodeBinOptions {
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  isFile?: (file: string) => boolean;
}

function defaultIsFile(file: string) {
  try { return statSync(file).isFile(); }
  catch { return false; }
}

/**
 * 解析用于执行 .js/.mjs 脚本的 Node 可执行文件：
 * 桌面打包版后端由 Electron utilityProcess 启动，process.execPath 是 Cosyee.exe 而非 node。
 * 当前进程就是 node 时直接返回 execPath；否则从 PATH 的绝对目录中寻找 node/node.exe；找不到回退 'node'。
 */
export function resolveNodeBin(opts?: NodeBinOptions): string {
  const execPath = opts?.execPath ?? process.execPath;
  const platform = opts?.platform ?? process.platform;
  const p = platform === 'win32' ? path.win32 : path.posix;
  const base = p.basename(execPath).toLowerCase();
  if (base === 'node' || base === 'node.exe') return execPath;

  const env = opts?.env ?? process.env;
  const pathEnv = env.PATH ?? env.Path ?? '';
  const sep = platform === 'win32' ? ';' : ':';
  const bin = platform === 'win32' ? 'node.exe' : 'node';
  const isFile = opts?.isFile ?? defaultIsFile;

  for (const raw of pathEnv.split(sep)) {
    const dir = raw.trim().replace(/^"|"$/g, '');
    if (!dir || !p.isAbsolute(dir)) continue;
    const candidate = p.join(dir, bin);
    if (isFile(candidate)) return candidate;
  }
  return 'node';
}
