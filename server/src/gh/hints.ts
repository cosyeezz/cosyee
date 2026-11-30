// 给用户 / 代理看的 gh 提示文案：安装与登录都引导到 Cosyee 客户端的组件，命令行写法带实际路径作为备选。
import path from 'node:path';
import { shq } from '../browser/skill.js';
import { isRegularFile, resolveGh, type ResolveGhOptions } from './locate.js';

export const GH_INSTALL_HINT = '请在客户端的组件面板里安装 GitHub CLI';

/** 解析出的、确实存在的 gh 程序路径；没装（或 COSYEE_GH 指向的文件不存在）时为 null */
export function usableGhPath(opts: ResolveGhOptions = {}): string | null {
  const resolved = resolveGh(opts);
  return resolved && isRegularFile(resolved.path) ? resolved.path : null;
}

/** 用户可直接粘到终端的 gh 命令。路径带空格等字符时，Windows 给 PowerShell 写法 */
export function ghTerminalCommand(
  bin: string,
  args: string,
  platform: NodeJS.Platform = process.platform,
): { shell: string; command: string } {
  const win = platform === 'win32';
  const safe = win ? /^[A-Za-z0-9_.:\\/-]+$/ : /^[A-Za-z0-9_./-]+$/;
  if (safe.test(bin)) return { shell: '终端', command: `${bin} ${args}` };
  if (win) return { shell: 'PowerShell ', command: `& '${bin.replace(/'/g, "''")}' ${args}` };
  return { shell: '终端', command: `${shq(bin)} ${args}` };
}

/**
 * 没登录 / 凭据失效时的提示。
 * bin 传实际运行过的程序（绝对路径或裸 `gh`）；不传则按组件约定解析。
 */
export function ghLoginHint(bin?: string, opts: ResolveGhOptions = {}): string {
  const file = bin && (bin === 'gh' || path.isAbsolute(bin)) ? bin : usableGhPath(opts);
  if (!file) return `${GH_INSTALL_HINT}，然后点「登录 GitHub」`;
  const { shell, command } = ghTerminalCommand(file, 'auth login', opts.platform);
  return `请在客户端组件面板里的 GitHub CLI 点「登录 GitHub」（或在${shell}运行：${command}）`;
}
