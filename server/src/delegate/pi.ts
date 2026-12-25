// 定位 Pi（@earendil-works/pi-coding-agent）：COSYEE_PI > PATH > 默认 npm 全局目录。
// npm 在 Windows 上只放 pi.cmd / pi.ps1 / 无扩展名 sh 垫片（node 跑 dist/bundle/cli.js），
// 直接 spawn 垫片要经 cmd.exe，慢且杀不干净进程树，所以解析到 cli.js，用 node 直接跑（桌面打包版的 process.execPath 不是 node）。
import { proxyPending, waitProxyReady, assertProxyReady } from '../proxy/runtime.js';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cachedBinLookup, isFile, spawnSpec } from '../cli/process.js';
import { resolveNodeBin } from '../engine/runtime/nodeBin.js';

export const PI_PACKAGE = '@earendil-works/pi-coding-agent';

/** 没有可用 Pi 账号时给用户 / 模型看的提示 */
export const PI_NOT_LOGGED_IN = 'Pi 尚未登录：请先在设置里添加 Pi 账号（订阅登录或 API Key），再重试。';

export type PiInstallKind = 'npm' | 'other' | 'custom';

export interface PiInfo {
  /** 在 PATH / 默认目录 / COSYEE_PI 里找到的原始路径（可能是垫片） */
  rawPath: string;
  /** 解析到的 cli.js（用 node 直接跑）；解析不到为 null，此时 spawn 垫片本身 */
  cliJs: string | null;
  /** npm 包根目录（含 package.json）；解析不到为 null */
  pkgRoot: string | null;
  installKind: PiInstallKind;
}

export interface PiResolveOptions {
  platform?: NodeJS.Platform;
  homedir?: string;
}

const PKG_SEG = ['node_modules', '@earendil-works', 'pi-coding-agent'];

function readJson(file: string): Record<string, unknown> | null {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 1024 * 1024) return null;
    const v = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 包根 → bin 指向的 cli.js（读 package.json 的 bin.pi；读不到用 dist/bundle/cli.js） */
export function cliFromPackageRoot(pkgRoot: string): string | null {
  const pj = readJson(path.join(pkgRoot, 'package.json'));
  if (!pj || pj.name !== PI_PACKAGE) return null;
  const bin = pj.bin;
  let rel: string | null = null;
  if (typeof bin === 'string') rel = bin;
  else if (bin && typeof bin === 'object' && typeof (bin as Record<string, unknown>).pi === 'string') rel = (bin as Record<string, string>).pi;
  const cand = path.join(pkgRoot, rel ?? path.join('dist', 'bundle', 'cli.js'));
  return isFile(cand) ? cand : null;
}

const piPkgVersionCache = new Map<string, { mtimeMs: number; size: number; version: string | null }>();

/** 包根里 package.json 的版本号（按 path+mtime+size 缓存）；读不到为 null */
export function piPackageVersion(pkgRoot: string | null): string | null {
  if (!pkgRoot) return null;
  const pkgPath = path.join(pkgRoot, 'package.json');
  try {
    const st = fs.statSync(pkgPath);
    if (!st.isFile() || st.size > 1024 * 1024) return null;
    const hit = piPkgVersionCache.get(pkgPath);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.version;
    const pj = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
    const v = pj && typeof pj === 'object' && !Array.isArray(pj) ? pj.version : undefined;
    const version = typeof v === 'string' && /^\d+\.\d+\.\d+/.test(v) ? v : null;
    piPkgVersionCache.set(pkgPath, { mtimeMs: st.mtimeMs, size: st.size, version });
    return version;
  } catch {
    return null;
  }
}

/** 垫片文本里写死的包根（%dp0% / $basedir 替换成垫片目录） */
function pkgRootFromShimText(shim: string): string | null {
  let text: string;
  try {
    const st = fs.statSync(shim);
    if (st.size > 64 * 1024) return null;
    text = fs.readFileSync(shim, 'utf8');
  } catch {
    return null;
  }
  const m = /((?:%~?dp0%?|\$basedir|\$\{basedir\}|\$PSScriptRoot|\$\(dirname[^)]*\))?[\\/]*(?:[^"'\s]*?[\\/])?node_modules[\\/]@earendil-works[\\/]pi-coding-agent)[\\/]/i.exec(text);
  if (!m) return null;
  let rel = m[1]!.replace(/^(?:%~?dp0%?|\$basedir|\$\{basedir\}|\$PSScriptRoot|\$\(dirname[^)]*\))/i, '').replace(/^[\\/]+/, '');
  rel = rel.replace(/[\\/]+/g, path.sep);
  return path.isAbsolute(rel) ? rel : path.join(path.dirname(shim), rel);
}

/** 原始路径 → 包根：直接是 cli.js / 垫片同目录 node_modules / Unix 符号链接 / 垫片文本 */
function pkgRootFor(raw: string): string | null {
  const roots: string[] = [];
  const dir = path.dirname(raw);
  try {
    const real = fs.realpathSync(raw);
    // …/pi-coding-agent/dist/bundle/cli.js
    if (/\.js$/i.test(real)) roots.push(path.resolve(path.dirname(real), '..', '..'));
  } catch { /* ignore */ }
  roots.push(path.join(dir, ...PKG_SEG));
  roots.push(path.join(dir, '..', 'lib', ...PKG_SEG));
  const fromText = pkgRootFromShimText(raw);
  if (fromText) roots.push(fromText);
  const seen = new Set<string>();
  for (const r of roots) {
    const k = path.resolve(r);
    if (seen.has(k)) continue;
    seen.add(k);
    if (cliFromPackageRoot(k)) return k;
  }
  return null;
}

function searchDirs(dirs: string[], platform: NodeJS.Platform): string | null {
  const names = platform === 'win32' ? ['pi.cmd', 'pi.exe', 'pi.bat', 'pi.ps1', 'pi'] : ['pi'];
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
  return [path.join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.npm-global', 'bin')];
}

function finish(raw: string, custom: boolean): PiInfo {
  const pkgRoot = pkgRootFor(raw);
  const cliJs = pkgRoot ? cliFromPackageRoot(pkgRoot) : null;
  const installKind: PiInstallKind = custom ? 'custom' : pkgRoot ? 'npm' : 'other';
  return { rawPath: raw, cliJs, pkgRoot, installKind };
}

/**
 * 找 Pi：COSYEE_PI > PATH > 默认目录。找不到返回 null。
 * COSYEE_PI 指向的文件不存在也返回 null（显式配置错了不静默回退）。
 * 只认 @earendil-works/pi-coding-agent：PATH 里同名的别的 `pi` 解析不到包根时 installKind = 'other'。
 */
export function resolvePiInfo(env: NodeJS.ProcessEnv = process.env, o: PiResolveOptions = {}): PiInfo | null {
  const platform = o.platform ?? process.platform;
  const home = o.homedir ?? os.homedir();
  const override = env.COSYEE_PI;
  if (override) {
    if (!isFile(override)) return null;
    return finish(override, true);
  }
  const key = `${platform}\0${home}\0${env.APPDATA ?? ''}\0${env.PATH ?? env.Path ?? ''}`;
  return cachedBinLookup(
    'pi',
    key,
    (i) => (i.pkgRoot ? [i.cliJs ?? i.rawPath, path.join(i.pkgRoot, 'package.json')] : i.cliJs ?? i.rawPath),
    () => {
    const pathDirs = (env.PATH ?? env.Path ?? '')
      .split(path.delimiter)
      .map((d) => (platform === 'win32' ? d.trim().replace(/^"|"$/g, '') : d.trim()))
      .filter(Boolean);
    // PATH 里找到的不是 npm 版 Pi（如同名别的工具）时，再看默认 npm 目录
    const first = searchDirs(pathDirs, platform);
    if (first) {
      const info = finish(first, false);
      if (info.cliJs) return info;
      const fallback = searchDirs(defaultDirs(env, platform, home), platform);
      if (fallback && path.resolve(fallback) !== path.resolve(first)) {
        const alt = finish(fallback, false);
        if (alt.cliJs) return alt;
      }
      return info;
    }
    const hit = searchDirs(defaultDirs(env, platform, home), platform);
    return hit ? finish(hit, false) : null;
  });
}

export interface PiSpawn {
  command: string;
  args: string[];
  verbatim: boolean;
}

/** 起 pi 的命令：解析到 cli.js 时用 node 直接跑，否则走垫片 */
export function piSpawnSpec(info: PiInfo, args: string[]): PiSpawn {
  if (info.cliJs) return { command: resolveNodeBin(), args: [info.cliJs, ...args], verbatim: false };
  const s = spawnSpec(info.rawPath, args);
  return { command: s.command, args: s.args, verbatim: s.verbatim };
}

/** Pi 的版本号：优先读包里的 package.json（不起进程），读不到再跑 `pi --version` */
export async function probePiVersion(info: PiInfo, env: NodeJS.ProcessEnv, timeoutMs = 8000): Promise<string | null> {
  if (proxyPending()) await waitProxyReady();
  const fromPkg = piPackageVersion(info.pkgRoot);
  if (fromPkg) return fromPkg;
  try {
    const spec = piSpawnSpec(info, ['--version']);
    assertProxyReady();
    const r = spawnSync(spec.command, spec.args, {
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      windowsVerbatimArguments: spec.verbatim,
    });
    if (r.error || r.status !== 0) return null;
    const m = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(String(r.stdout ?? ''));
    return m ? m[1]! : null;
  } catch {
    return null;
  }
}

/** pi-ai 包里各提供方的模块文件（OAuth 登录用）；找不到返回 null */
export function piAiProvidersDir(info: PiInfo): string | null {
  if (!info.pkgRoot) return null;
  const cands = [
    path.join(info.pkgRoot, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers'),
    path.join(info.pkgRoot, '..', 'pi-ai', 'dist', 'providers'),
  ];
  for (const c of cands) {
    try {
      if (fs.statSync(c).isDirectory()) return path.resolve(c);
    } catch { /* ignore */ }
  }
  return null;
}
