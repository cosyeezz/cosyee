import { statSync } from 'node:fs';
import { win32 as path } from 'node:path';
import { fault, type DriverSpawnOptions } from '../contract.js';

export interface WindowsCommand {
  file: string;
  line: string;
  argv: string[];
  cwd: string;
  environment: Buffer;
}

function invalid(): never {
  throw fault('INVALID_ARGUMENT', 'Windows 命令、参数或环境变量无效');
}

function environment(overrides: DriverSpawnOptions['env']) {
  const entries = new Map<string, string>();
  for (const source of [process.env, overrides ?? {}]) {
    for (const [key, value] of Object.entries(source)) {
      if (!key || /[=\0]/.test(key) || value?.includes('\0')) invalid();
      // CreateProcessW 的最终环境块独立合并继承值和覆盖值；两者都不得携带试用配置。
      if (/^COSYEE_.*TRIAL/i.test(key)) continue;
      const name = key.toUpperCase();
      if (value === undefined) entries.delete(name);
      else entries.set(name, key + '=' + value);
    }
  }
  const get = (name: string) => entries.get(name)?.slice(name.length + 1);
  const lines = [...entries.keys()].sort().map(name => entries.get(name));
  return {
    search: get('PATH') ?? '',
    extensions: get('PATHEXT') ?? '.COM;.EXE;.BAT;.CMD',
    block: Buffer.from(lines.join('\0') + '\0\0', 'utf16le'),
  };
}

// 裸命令不隐式搜索工作目录，避免项目里的同名脚本抢先命中。
function resolveFile(command: string, cwd: string, search: string, extensions: string) {
  const explicit = /[\\/]/.test(command);
  const dirs = explicit ? [cwd] : search.split(';').map(d => d.replace(/^"(.*)"$/, '$1'))
    .filter(d => /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(d));
  const supported = /^\.(exe|com|cmd|bat)$/i;
  // 明确指定的二进制直接交给 CreateProcessW，避免对同一路径再做同步文件查询。
  if (explicit && /\.(exe|com)$/i.test(command)) return path.resolve(cwd, command);
  const suffixes = supported.test(path.extname(command)) ? [''] :
    [...new Set(extensions.toLowerCase().split(';').map(e => e.trim()).filter(e => supported.test(e)))];
  for (const dir of dirs) {
    const base = path.resolve(dir, command);
    for (const suffix of suffixes) {
      const file = base + suffix;
      try {
        if (statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
      } catch (error) {
        // 路径里不可访问的目录不应遮住后面的可执行文件。
        if ((error as NodeJS.ErrnoException).code !== 'EACCES') throw error;
      }
    }
  }
  throw fault('ENGINE_UNAVAILABLE', '找不到 Windows 引擎命令');
}

// CRT 的反斜线仅在双引号前加倍（包括末尾的闭引号）。
function quote(value: string) {
  return '"' + value.replace(/\\+|"/g, (part, offset: number) => {
    if (part === '"') return '\\"';
    const next = value[offset + part.length];
    return !next || next === '"' ? part + part : part;
  }) + '"';
}

export function windowsCommand(command: string, args: readonly string[], options: DriverSpawnOptions, systemDir: string): WindowsCommand {
  if (!command || /["\0\r\n]/.test(command) || /^[a-z]:(?![\\/])/i.test(command) ||
      options.cwd?.includes('\0')) invalid();
  let length = command.length;
  for (const arg of args) {
    length += arg.length + 3;
    if (length > 32766 || arg.includes('\0')) invalid();
  }
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const env = environment(options.env);
  const target = resolveFile(command, cwd, env.search, env.extensions);
  const batch = /\.(cmd|bat)$/i.test(target);
  let file = target;
  let argv: string[];
  let line: string;
  if (batch) {
    // %* 可能被再次解析。拒绝展开、控制符和含混的末尾反斜线，不尝试猜测脚本的转发层数。
    const words = [target, ...args];
    if (cwd.startsWith('\\\\') || words.some(s => /[\x00-\x1f"%!^&|<>()]|\\$/.test(s))) {
      throw fault('INVALID_ARGUMENT', '批处理路径或参数无法安全传递，请直接指定可执行文件');
    }
    file = path.join(systemDir, 'cmd.exe');
    const shell = ['/d', '/s', '/v:off', '/c', '"' + words.map(quote).join(' ') + '"'];
    argv = [file, ...shell];
    line = quote(file) + ' ' + shell.join(' ');
  } else {
    argv = [target, ...args];
    line = argv.map(quote).join(' ');
  }
  if (line.length > (batch ? 8191 : 32766)) invalid();
  return { file, line, argv, cwd, environment: env.block };
}
