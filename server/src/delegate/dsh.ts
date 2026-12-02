// 定位 DeepSeek Harness（dsh）：COSYEE_DSH > PATH 里的 npm 垫片 > npm 全局目录。
// dsh 是纯 node 包（bin = lib/bin.js），垫片只是 `node <pkg>/lib/bin.js`；直接 spawn 垫片既多一层 cmd.exe 又杀不干净，
// 所以这里一律解析到 lib/bin.js，再用 node 启动（垫片同目录的 node.exe 优先，和 npm 垫片的行为一致）。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cachedBinLookup, isFile } from '../claude/bin.js';

/** 未登录时给用户 / 模型看的提示 */
export const DSH_NOT_LOGGED_IN = 'DeepSeek Harness 尚未登录：请先在左下角账号菜单「管理账号」里添加 DeepSeek 账号或 API Key，再重试。';

/** dsh 要求的最低 Node.js 版本（package.json engines：>=24.9） */
export const DSH_MIN_NODE: readonly [number, number] = [24, 9];

export const DSH_PACKAGE = '@deepseek-ai/dsh';

export type DshInstallKind = 'npm' | 'custom';

export interface DshInfo {
  /** dsh 的 node 入口（…/@deepseek-ai/dsh/lib/bin.js）；同时作为进程池分桶键 */
  binJs: string;
  /** 在 PATH / 全局目录 / COSYEE_DSH 里找到的原始路径（可能是垫片） */
  rawPath: string;
  installKind: DshInstallKind;
}

export interface DshResolveOptions {
  platform?: NodeJS.Platform;
  homedir?: string;
}

const isWinOf = (p: NodeJS.Platform) => p === 'win32';

/** 包根（…/node_modules/@deepseek-ai/dsh）→ lib/bin.js；不像 dsh 包返回 null */
function binFromPackageRoot(root: string): string | null {
  const bin = path.join(root, 'lib', 'bin.js');
  if (!isFile(bin)) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { name?: unknown };
    if (pkg.name !== DSH_PACKAGE) return null;
  } catch {
    return null;
  }
  return bin;
}

/** 垫片 / 符号链接 → lib/bin.js；解析不到返回 null */
function binFromShim(raw: string): string | null {
  if (/[\\/]lib[\\/]bin\.js$/i.test(raw) && isFile(raw)) return binFromPackageRoot(path.dirname(path.dirname(raw))) ?? null;
  const dir = path.dirname(raw);
  const roots = [
    path.join(dir, 'node_modules', '@deepseek-ai', 'dsh'),
    path.join(dir, '..', '@deepseek-ai', 'dsh'),
    path.join(dir, '..', 'lib', 'node_modules', '@deepseek-ai', 'dsh'),
  ];
  try {
    const real = fs.realpathSync(raw);
    if (/[\\/]lib[\\/]bin\.js$/i.test(real)) roots.unshift(path.dirname(path.dirname(real)));
  } catch { /* ignore */ }
  try {
    const st = fs.statSync(raw);
    if (st.size <= 64 * 1024) {
      const text = fs.readFileSync(raw, 'utf8');
      const m = /(?:%~?dp0%?|\$basedir|\$\{basedir\}|\$PSScriptRoot)?[\\/]*((?:[^"'\s%$]*?[\\/])?@deepseek-ai[\\/]dsh)[\\/]lib[\\/]bin\.js/i.exec(text);
      if (m) {
        const rel = m[1]!.replace(/[\\/]+/g, path.sep);
        roots.push(path.isAbsolute(rel) ? rel : path.join(dir, rel));
      }
    }
  } catch { /* ignore */ }
  const seen = new Set<string>();
  for (const r of roots) {
    const k = path.resolve(r);
    if (seen.has(k)) continue;
    seen.add(k);
    const bin = binFromPackageRoot(k);
    if (bin) return bin;
  }
  return null;
}

function splitPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  return (env.PATH ?? env.Path ?? '')
    .split(isWinOf(platform) ? ';' : ':')
    .map((d) => (isWinOf(platform) ? d.trim().replace(/^"|"$/g, '') : d.trim()))
    .filter((d) => d && path.isAbsolute(d));
}

function searchShim(dirs: string[], platform: NodeJS.Platform): string | null {
  const names = isWinOf(platform) ? ['dsh.cmd', 'dsh.ps1', 'dsh'] : ['dsh'];
  for (const d of dirs) {
    for (const n of names) {
      const p = path.join(d, n);
      if (!isFile(p)) continue;
      const bin = binFromShim(p);
      if (bin) return p;
    }
  }
  return null;
}

function globalRoots(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string): string[] {
  const out: string[] = [];
  if (env.npm_config_prefix) {
    out.push(isWinOf(platform) ? path.join(env.npm_config_prefix, 'node_modules') : path.join(env.npm_config_prefix, 'lib', 'node_modules'));
  }
  if (isWinOf(platform)) {
    const roaming = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    out.push(path.join(roaming, 'npm', 'node_modules'));
  } else {
    out.push(
      path.join(home, '.npm-global', 'lib', 'node_modules'),
      '/opt/homebrew/lib/node_modules',
      '/usr/local/lib/node_modules',
      '/usr/lib/node_modules',
    );
  }
  return out;
}

/**
 * 找 dsh：COSYEE_DSH（bin.js / 垫片 / 包目录）> PATH 垫片 > npm 全局目录。找不到返回 null。
 * COSYEE_DSH 指向的东西解析不出 dsh 也返回 null（显式配置错了不静默回退）。
 */
export function resolveDshInfo(env: NodeJS.ProcessEnv = process.env, o: DshResolveOptions = {}): DshInfo | null {
  const platform = o.platform ?? process.platform;
  const home = o.homedir ?? os.homedir();
  const override = env.COSYEE_DSH;
  if (override) {
    let bin: string | null = null;
    try {
      bin = fs.statSync(override).isDirectory() ? binFromPackageRoot(override) : binFromShim(override);
    } catch {
      bin = null;
    }
    return bin ? { binJs: bin, rawPath: override, installKind: 'custom' } : null;
  }
  const key = `${platform}\0${home}\0${env.APPDATA ?? ''}\0${env.PATH ?? env.Path ?? ''}`;
  return cachedBinLookup('dsh', key, (i) => [i.binJs, path.join(path.dirname(path.dirname(i.binJs)), 'package.json')], () => {
    const shim = searchShim(splitPath(env, platform), platform);
    if (shim) {
      const bin = binFromShim(shim);
      if (bin) return { binJs: bin, rawPath: shim, installKind: 'npm' };
    }
    for (const root of globalRoots(env, platform, home)) {
      const bin = binFromPackageRoot(path.join(root, '@deepseek-ai', 'dsh'));
      if (bin) return { binJs: bin, rawPath: bin, installKind: 'npm' };
    }
    return null;
  });
}

let cache: { key: string; at: number; info: DshInfo | null } | null = null;
const CACHE_MS = 5000;

/** resolveDshInfo 的 5 秒缓存版（PATH / COSYEE_DSH 变了立即失效）；返回 bin.js 路径 */
export function resolveDsh(): string | null {
  const key = `${process.env.COSYEE_DSH ?? ''}\0${process.env.PATH ?? process.env.Path ?? ''}`;
  const now = Date.now();
  if (!cache || cache.key !== key || now - cache.at > CACHE_MS || (cache.info && !isFile(cache.info.binJs))) {
    cache = { key, at: now, info: resolveDshInfo() };
  }
  return cache.info?.binJs ?? null;
}

/** 测试用：清缓存 */
export function resetDshResolveCache(): void {
  cache = null;
}

/**
 * 跑 dsh 用的 node：npm 垫片同目录的 node(.exe) > PATH 里的 node > 当前进程的 node。
 * 包在 npm 全局目录（%APPDATA%\npm\node_modules\@deepseek-ai\dsh）时，垫片目录就是 node_modules 的上一级。
 */
export function resolveDshNode(binJs: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const exe = isWinOf(platform) ? 'node.exe' : 'node';
  const pkgRoot = path.dirname(path.dirname(binJs));
  const nm = path.dirname(path.dirname(pkgRoot));
  const shimDir = path.basename(nm).toLowerCase() === 'node_modules' ? path.dirname(nm) : null;
  if (shimDir) {
    const p = path.join(shimDir, exe);
    if (isFile(p)) return p;
    if (!isWinOf(platform)) {
      const unixBin = path.join(path.dirname(shimDir), 'bin', 'node');
      if (isFile(unixBin)) return unixBin;
    }
  }
  for (const d of splitPath(env, platform)) {
    const p = path.join(d, exe);
    if (isFile(p)) return p;
  }
  return process.execPath;
}

/** 'v24.19.0' / '24.9.1' → [24, 19]；认不出返回 null */
export function parseNodeVersion(raw: string): [number, number] | null {
  const m = /v?(\d+)\.(\d+)/.exec(raw.trim());
  return m ? [Number(m[1]), Number(m[2])] : null;
}

export function nodeVersionOk(v: [number, number] | null): boolean {
  if (!v) return false;
  return v[0] > DSH_MIN_NODE[0] || (v[0] === DSH_MIN_NODE[0] && v[1] >= DSH_MIN_NODE[1]);
}

const nodeVersionCache = new Map<string, { at: number; v: string | null }>();

/** `node --version`（同步、缓存 10 分钟）；失败返回 null */
export function probeNodeVersion(nodePath: string, timeoutMs = 8000): string | null {
  if (nodePath === process.execPath) return process.version;
  const hit = nodeVersionCache.get(nodePath);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.v;
  let v: string | null = null;
  try {
    const r = spawnSync(nodePath, ['--version'], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
    if (!r.error && r.status === 0) v = String(r.stdout ?? '').trim() || null;
  } catch { /* ignore */ }
  nodeVersionCache.set(nodePath, { at: Date.now(), v });
  return v;
}

/** Node.js 版本不够时的提示；够了返回 null */
export function dshNodeError(binJs: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const node = resolveDshNode(binJs, env);
  const raw = probeNodeVersion(node);
  const v = raw ? parseNodeVersion(raw) : null;
  if (nodeVersionOk(v)) return null;
  const need = `${DSH_MIN_NODE[0]}.${DSH_MIN_NODE[1]}`;
  return raw ? `DeepSeek Harness 需要 Node.js ${need} 以上，本机是 ${raw}` : `DeepSeek Harness 需要 Node.js ${need} 以上，没有找到可用的 node`;
}

const dshPkgVersionCache = new Map<string, { mtimeMs: number; size: number; version: string | null }>();

/** 从包目录的 package.json 读版本（按 path+mtime+size 缓存，不起进程）；读不到返回 null */
export function readDshVersion(binJs: string): string | null {
  const pkgPath = path.join(path.dirname(path.dirname(binJs)), 'package.json');
  try {
    const st = fs.statSync(pkgPath);
    if (!st.isFile()) return null;
    const hit = dshPkgVersionCache.get(pkgPath);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.version;
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    const version = typeof pkg.version === 'string' && /^\d+\.\d+\.\d+/.test(pkg.version) ? pkg.version : null;
    dshPkgVersionCache.set(pkgPath, { mtimeMs: st.mtimeMs, size: st.size, version });
    return version;
  } catch {
    return null;
  }
}
