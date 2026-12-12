import fs from 'node:fs';
import path from 'node:path';

let cached: { key: string; node: string | null } | undefined;

/** 服务可以运行在 Electron 内，只有 PATH 上也有 node 才能让代理直接执行脚本。 */
export function findNodeOnPath(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string | null {
  const win = platform === 'win32';
  const dirs = env.PATH ?? (win ? env.Path : '') ?? '';
  const ext = env.PATHEXT ?? env.PathExt ?? '.EXE';
  const key = JSON.stringify([platform, dirs, ext]);
  if (cached?.key === key) return cached.node;
  let node = null;
  if (!win || ext.toUpperCase().split(';').includes('.EXE')) {
    for (const dir of dirs.split(win ? ';' : ':')) {
      if (!dir) continue;
      const file = path.join(dir.replace(/^"(.*)"$/, '$1'), win ? 'node.exe' : 'node');
      try {
        fs.accessSync(file, fs.constants.X_OK);
        if (!fs.statSync(file).isFile()) continue;
        node = file;
        break;
      } catch {
        // 跳过不存在或无权执行的候选。
      }
    }
  }
  cached = { key, node };
  return node;
}

export function agentCommand({ mjs, fallback, nodeOnPath = findNodeOnPath() }: {
  mjs: string;
  fallback: string;
  nodeOnPath?: string | null;
}): string {
  return nodeOnPath ? `node "${mjs.replace(/\\/g, '/')}"` : fallback;
}
