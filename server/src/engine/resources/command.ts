import fs from 'node:fs';
import path from 'node:path';

function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * 把 stdio MCP 的 command 解析成绝对路径：已是绝对路径原样返回，相对路径按 cwd 解析，
 * 裸命令名按 env 的 PATH 查找（非 win32 要求可执行，win32 按 PATHEXT 补扩展名且只要求是文件）；
 * 找不到时原样返回，让后端自己报错。
 */
export function resolveMcpCommand(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  const isWin = platform === 'win32';
  const p = isWin ? path.win32 : path.posix;
  if (p.isAbsolute(command)) return command;
  if (command.includes('/') || (isWin && command.includes('\\'))) return p.resolve(cwd, command);
  const dirs = (envValue(env, 'PATH', platform) ?? '')
    .split(isWin ? ';' : ':')
    .map((d) => (isWin ? d.trim().replace(/^"|"$/g, '') : d))
    .filter((d) => d && p.isAbsolute(d));
  const find = (dir: string, name: string): string | null => {
    const full = p.join(dir, name);
    if (isWin) {
      if (isFile(full)) return full;
      // 测试在非 Windows 宿主机上以 platform='win32' 调用时，反斜杠路径在宿主机上访问不到
      if (platform !== process.platform && isFile(path.join(dir, name))) return full;
      return null;
    }
    if (!isFile(full)) return null;
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {
      return null;
    }
  };
  if (isWin) {
    const exts = (envValue(env, 'PATHEXT', platform) || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
    const names = p.extname(command) ? [command, ...exts.map((e) => command + e)] : exts.map((e) => command + e);
    for (const dir of dirs) {
      for (const name of names) {
        const hit = find(dir, name);
        if (hit) return hit;
      }
    }
  } else {
    for (const dir of dirs) {
      const hit = find(dir, command);
      if (hit) return hit;
    }
  }
  return command;
}
