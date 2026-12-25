// 定位腾讯 CodeBuddy Code CLI（npm 包 @tencent-ai/codebuddy-code，bin 名 codebuddy / cbc）。
// 优先级：COSYEE_CODEBUDDY > PATH > 默认 npm 全局目录。
// npm 安装在 Windows 上只放 codebuddy.cmd / .ps1 / 无扩展名 sh 垫片，真正的入口是 node 脚本
// <pkg>/bin/codebuddy；经 cmd.exe 套一层既慢又杀不干净进程树，所以这里穿透到脚本本身，再用 node 直接启动。
import { withGatewayDomainEnv } from '../proxy/env.js';
import { proxyPending, waitProxyReady, assertProxyReady } from '../proxy/runtime.js';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cachedBinLookup, isFile, spawnSpec } from '../claude/bin.js';

export const CODEBUDDY_PKG = '@tencent-ai/codebuddy-code';

export type CodeBuddyInstallKind = 'npm' | 'standalone' | 'custom';

export interface CodeBuddyInfo {
  /** 实际启动的路径：npm 垫片已穿透到 <pkg>/bin/codebuddy（node 脚本）；穿透不了就是垫片本身 */
  execPath: string;
  /** 在 PATH / 默认目录 / COSYEE_CODEBUDDY 里找到的原始路径 */
  rawPath: string;
  installKind: CodeBuddyInstallKind;
}

export interface ResolveOptions {
  platform?: NodeJS.Platform;
  homedir?: string;
}

/** 包根目录下的入口脚本 */
function entryOf(pkgRoot: string): string | null {
  const p = path.join(pkgRoot, 'bin', 'codebuddy');
  return isFile(p) ? p : null;
}

/** 垫片（.cmd / .ps1 / sh / Unix 符号链接）→ <pkg>/bin/codebuddy；解析不到返回 null */
function resolveNpmShim(raw: string): string | null {
  const dir = path.dirname(raw);
  const roots = [
    path.join(dir, 'node_modules', '@tencent-ai', 'codebuddy-code'),
    path.join(dir, '..', 'lib', 'node_modules', '@tencent-ai', 'codebuddy-code'),
  ];
  try {
    const real = fs.realpathSync(raw);
    if (/[\\/]bin[\\/]codebuddy$/i.test(real) && /[\\/]node_modules[\\/]/i.test(real)) return real;
  } catch { /* ignore */ }
  for (const r of roots) {
    const e = entryOf(path.resolve(r));
    if (e) return e;
  }
  return null;
}

/**
 * 入口脚本所在的 npm 全局前缀（npm install -g 的 --prefix）；不是 npm 全局布局返回 null。
 * Unix：<prefix>/lib/node_modules/@tencent-ai/codebuddy-code/bin/codebuddy
 * Windows：<prefix>/node_modules/@tencent-ai/codebuddy-code/bin/codebuddy
 * 用户可能把它装在自定义前缀（如 ~/.local/share/codebuddy-cli/2.179.0），升级必须装回原处，
 * 否则装进 npm 默认前缀，Cosyee 启动的仍是旧版本。
 */
export function codebuddyNpmPrefix(execPath: string): string | null {
  const pkgRoot = path.dirname(path.dirname(execPath));
  const nodeModules = path.dirname(path.dirname(pkgRoot));
  if (path.basename(pkgRoot) !== 'codebuddy-code' || path.basename(path.dirname(pkgRoot)) !== '@tencent-ai') return null;
  if (path.basename(nodeModules) !== 'node_modules') return null;
  const parent = path.dirname(nodeModules);
  return path.basename(parent) === 'lib' ? path.dirname(parent) : parent;
}

/** 是不是要用 node 启动的脚本（npm 包里的入口，或首行 #!…node 的文件） */
export function isNodeScript(p: string): boolean {
  if (/\.(c|m)?js$/i.test(p)) return true;
  if (/\.(exe|cmd|bat|ps1)$/i.test(p)) return false;
  try {
    const fd = fs.openSync(p, 'r');
    try {
      const buf = Buffer.alloc(64);
      const n = fs.readSync(fd, buf, 0, 64, 0);
      return /^#!.*\bnode\b/.test(buf.subarray(0, n).toString('utf8'));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** 找 node：当前进程就是 node 时直接用它，否则在 PATH 里找（桌面版的宿主可能不是 node） */
export function findNode(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const base = path.basename(process.execPath).toLowerCase();
  if (base === 'node' || base === 'node.exe') return process.execPath;
  const names = platform === 'win32' ? ['node.exe'] : ['node'];
  const dirs = (env.PATH ?? env.Path ?? '')
    .split(path.delimiter)
    .map((d) => (platform === 'win32' ? d.trim().replace(/^"|"$/g, '') : d.trim()))
    .filter((d) => d && path.isAbsolute(d));
  for (const d of dirs) {
    for (const n of names) {
      const p = path.join(d, n);
      if (isFile(p)) return p;
    }
  }
  return 'node';
}

/** 实际 spawn 的命令：node 脚本用 node 直接跑，其它（自定义 exe / 垫片）走 spawnSpec */
export function codebuddySpawnSpec(binPath: string, args: string[]): { command: string; args: string[]; verbatim: boolean } {
  if (isNodeScript(binPath)) return { command: findNode(), args: [binPath, ...args], verbatim: false };
  return spawnSpec(binPath, args);
}

function searchDirs(dirs: string[], platform: NodeJS.Platform): string | null {
  const names = platform === 'win32' ? ['codebuddy.exe', 'codebuddy.cmd', 'codebuddy.bat', 'codebuddy'] : ['codebuddy'];
  for (const d of dirs) {
    for (const n of names) {
      const p = path.join(d, n);
      if (isFile(p)) return p;
    }
  }
  return null;
}

function defaultDirs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string): string[] {
  if (platform === 'win32') {
    const roaming = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return [path.join(roaming, 'npm')];
  }
  return [path.join(home, '.local', 'bin'), path.join(home, '.npm-global', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
}

function finish(raw: string, kind: CodeBuddyInstallKind | null): CodeBuddyInfo {
  const real = resolveNpmShim(raw);
  if (real) return { execPath: real, rawPath: raw, installKind: kind ?? 'npm' };
  const npm = /[\\/]node_modules[\\/]/i.test(raw);
  return { execPath: raw, rawPath: raw, installKind: kind ?? (npm ? 'npm' : 'standalone') };
}

/**
 * 找 CodeBuddy Code CLI。找不到返回 null。
 * COSYEE_CODEBUDDY 指向的文件不存在也返回 null（显式配置错了不静默回退）。
 */
export function resolveCodeBuddyInfo(env: NodeJS.ProcessEnv = process.env, o: ResolveOptions = {}): CodeBuddyInfo | null {
  const platform = o.platform ?? process.platform;
  const home = o.homedir ?? os.homedir();
  const override = env.COSYEE_CODEBUDDY?.trim();
  if (override) {
    if (!isFile(override)) return null;
    return { execPath: override, rawPath: override, installKind: 'custom' };
  }
  const key = `${platform}\0${home}\0${env.APPDATA ?? ''}\0${env.PATH ?? env.Path ?? ''}`;
  return cachedBinLookup('codebuddy', key, (i) => i.execPath, () => {
    const pathDirs = (env.PATH ?? env.Path ?? '')
      .split(path.delimiter)
      .map((d) => (platform === 'win32' ? d.trim().replace(/^"|"$/g, '') : d.trim()))
      .filter(Boolean);
    const hit = searchDirs(pathDirs, platform) ?? searchDirs(defaultDirs(env, platform, home), platform);
    return hit ? finish(hit, null) : null;
  });
}

/** 只要实际启动路径（AcpFlavor.resolveBin 用） */
export function resolveCodeBuddy(env: NodeJS.ProcessEnv = process.env): string | null {
  return resolveCodeBuddyInfo(env)?.execPath ?? null;
}

/** `codebuddy --version` 的输出（如 "2.187.0"）里取版本号 */
export function parseCodeBuddyVersion(out: string): string | null {
  const m = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(out);
  return m ? m[1]! : null;
}

/** 构造 CodeBuddy 版本探测环境（遵循网关域名规则） */
export function codebuddyVersionProbeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return withGatewayDomainEnv({ ...env });
}

/** 同步读版本；失败 / 超时返回 null */
export async function probeCodeBuddyVersion(execPath: string, env: NodeJS.ProcessEnv = process.env, timeoutMs = 8000): Promise<string | null> {
  if (proxyPending()) await waitProxyReady();
  try {
    const spec = codebuddySpawnSpec(execPath, ['--version']);
    assertProxyReady();
    const r = spawnSync(spec.command, spec.args, {
      env: codebuddyVersionProbeEnv(env),
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      windowsVerbatimArguments: spec.verbatim,
    });
    if (r.error || r.status !== 0) return null;
    return parseCodeBuddyVersion(String(r.stdout ?? ''));
  } catch {
    return null;
  }
}
