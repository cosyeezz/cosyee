// 定位 DeepSeek Harness（dsh）：COSYEE_DSH > PATH 里的 npm 垫片 > npm 全局目录。
// dsh 是纯 node 包（bin = lib/bin.js），垫片只是 `node <pkg>/lib/bin.js`；直接 spawn 垫片既多一层 cmd.exe 又杀不干净，
// 所以这里一律解析到 lib/bin.js，再用按安装包 engines.node 筛选出的 node 启动（垫片邻近 Node/专用运行时优先）。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import semver from 'semver';
import { cachedBinLookup, isFile } from '../cli/process.js';
import { cosyeeHome, pathKey } from '../paths.js';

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

/** 旧兜底门槛（安装包 engines.node 缺失/无效时使用，保持与旧版 dsh 要求一致） */
const LEGACY_ENGINE_RANGE = `>=${DSH_MIN_NODE[0]}.${DSH_MIN_NODE[1]}.0`;
const LEGACY_ENGINE_DISPLAY = `>=${DSH_MIN_NODE[0]}.${DSH_MIN_NODE[1]}`;

/**
 * 跑 dsh 用的 node 候选（按优先级去重）：
 * npm 垫片邻近 node(.exe)（包在 npm 全局 node_modules 时垫片目录 = node_modules 上一级）
 * > Cosyee 专用运行时 <COSYEE_HOME>/dsh-runtime/node（macOS/Linux bin/node，Windows node/node.exe）
 * > PATH 里的 node > 当前进程的 node。
 */
function nodeCandidates(binJs: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (p: string) => {
    if (!isFile(p)) return;
    const key = pathKey(path.resolve(p));
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(p);
  };
  const exe = isWinOf(platform) ? 'node.exe' : 'node';
  const pkgRoot = path.dirname(path.dirname(binJs));
  const nm = path.dirname(path.dirname(pkgRoot));
  const shimDir = path.basename(nm).toLowerCase() === 'node_modules' ? path.dirname(nm) : null;
  if (shimDir) {
    add(path.join(shimDir, exe));
    if (!isWinOf(platform)) add(path.join(path.dirname(shimDir), 'bin', 'node'));
  }
  const home = env.COSYEE_HOME || cosyeeHome();
  add(path.join(home, 'dsh-runtime', 'node', isWinOf(platform) ? 'node.exe' : 'bin/node'));
  for (const d of splitPath(env, platform)) add(path.join(d, exe));
  add(process.execPath);
  return candidates;
}

interface DshPackageEngine {
  /** 有效 engines.node 范围；缺失/无效为 null（回退 LEGACY_ENGINE_RANGE） */
  range: string | null;
  /** 用于错误提示的范围（缺失/无效时为 >=24.9 兼容文案） */
  displayRange: string;
  mtimeMs: number;
  size: number;
}

const packageEngineCache = new Map<string, DshPackageEngine>();

/** 读 dsh 包 package.json 的 engines.node（按文件 mtime+size 缓存，不起进程；读不到/无效返回兜底） */
function readDshEngine(binJs: string): DshPackageEngine {
  const pkgPath = path.join(path.dirname(path.dirname(binJs)), 'package.json');
  let st: fs.Stats;
  try {
    st = fs.statSync(pkgPath);
  } catch {
    return { range: null, displayRange: LEGACY_ENGINE_DISPLAY, mtimeMs: -1, size: -1 };
  }
  const hit = packageEngineCache.get(pkgPath);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
  let range: string | null = null;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { engines?: { node?: unknown } };
    const raw = pkg.engines?.node;
    if (typeof raw === 'string' && raw.trim() && semver.validRange(raw)) range = raw.trim();
  } catch { range = null; }
  const entry: DshPackageEngine = { range, displayRange: range ?? LEGACY_ENGINE_DISPLAY, mtimeMs: st.mtimeMs, size: st.size };
  packageEngineCache.set(pkgPath, entry);
  return entry;
}

interface NodeProbe {
  /** 探测时的可执行文件签名（mtime+size）；同路径被替换时失效重测 */
  mtimeMs: number;
  size: number;
  at: number;
  version: string | null;
}

const nodeVersionCache = new Map<string, NodeProbe>();
let nodeProbeCount = 0;
let nodeResolveCount = 0;

/** 测试用：累计探测次数（真正 spawn `node --version` 的次数，不含 process.execPath 与缓存命中）与解析/检查调用次数 */
export function dshNodeProbeStats(): { spawns: number; calls: number } {
  return { spawns: nodeProbeCount, calls: nodeResolveCount };
}

/** 测试用：清 node 版本与 engines 缓存、探测计数 */
export function resetDshNodeCache(): void {
  nodeVersionCache.clear();
  packageEngineCache.clear();
  nodeProbeCount = 0;
  nodeResolveCount = 0;
}

function fileSignature(p: string): { mtimeMs: number; size: number } | null {
  try {
    const st = fs.statSync(p);
    return st.isFile() ? { mtimeMs: st.mtimeMs, size: st.size } : null;
  } catch {
    return null;
  }
}

/**
 * 探测 `node --version`（同步；缓存 10 分钟且按可执行文件 mtime/size 签名失效：同路径替换后重测）；
 * 失败或输出不是有效版本返回 null。process.execPath 直接读 process.version，不计为探测。
 */
export function probeNodeVersion(nodePath: string, timeoutMs = 8000): string | null {
  if (nodePath === process.execPath) return process.version;
  const sig = fileSignature(nodePath);
  if (!sig) return null;
  const hit = nodeVersionCache.get(nodePath);
  if (hit && hit.mtimeMs === sig.mtimeMs && hit.size === sig.size && Date.now() - hit.at < 10 * 60_000) return hit.version;
  let version: string | null = null;
  nodeProbeCount++;
  try {
    const r = spawnSync(nodePath, ['--version'], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
    if (!r.error && r.status === 0) version = String(r.stdout ?? '').trim() || null;
  } catch { /* ignore */ }
  if (version && !semver.valid(version.replace(/^v/, ''))) version = null;
  nodeVersionCache.set(nodePath, { mtimeMs: sig.mtimeMs, size: sig.size, at: Date.now(), version });
  return version;
}

/** `v24.19.0` / `24.9.1` → [24, 19]（兼容旧调用）；认不出返回 null */
export function parseNodeVersion(raw: string): [number, number] | null {
  const m = /v?(\d+)\.(\d+)/.exec(raw.trim());
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/** 旧兼容门槛判断（>=24.9，不读 engines）；保留导出供旧调用/测试使用 */
export function nodeVersionOk(v: [number, number] | null): boolean {
  if (!v) return false;
  return v[0] > DSH_MIN_NODE[0] || (v[0] === DSH_MIN_NODE[0] && v[1] >= DSH_MIN_NODE[1]);
}

function nodeVersionOfRaw(raw: string): string | null {
  const clean = raw.trim().replace(/^v/, '');
  return semver.valid(clean) ?? semver.coerce(clean)?.version ?? null;
}

function probeSatisfies(raw: string | null, range: string): boolean {
  if (!raw) return false;
  const v = nodeVersionOfRaw(raw);
  return !!v && semver.satisfies(v, range);
}

interface DshNodeChoice {
  /** 选中的绝对路径：第一个兼容候选；都不兼容时为首个候选（供错误提示） */
  node: string;
  ok: boolean;
  engine: DshPackageEngine;
  /** 实际探测过的候选与版本（按探测顺序） */
  tried: { node: string; raw: string | null }[];
}

/**
 * 依次探测候选并按 engines 范围挑选第一个兼容项（不兼容/不可执行就继续下一个）。
 * 结果并入 nodeVersionCache（按文件签名失效），不另设一层会过期的路径缓存：
 * 同一 binJs + env 下重复调用只做 stat 与缓存命中，不再起进程；可执行文件被替换后候选版本重新探测并重新挑选。
 */
function chooseDshNode(binJs: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): DshNodeChoice {
  const engine = readDshEngine(binJs);
  const range = engine.range ?? LEGACY_ENGINE_RANGE;
  const candidates = nodeCandidates(binJs, env, platform);
  const tried: { node: string; raw: string | null }[] = [];
  let firstNode = candidates[0] ?? process.execPath;
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    const raw = probeNodeVersion(candidate);
    if (i === 0) firstNode = candidate;
    tried.push({ node: candidate, raw });
    if (probeSatisfies(raw, range)) return { node: candidate, ok: true, engine, tried };
  }
  return { node: firstNode, ok: false, engine, tried };
}

/**
 * 解析跑 dsh 用的 node 绝对路径：按安装包 engines.node（缺失/无效回退旧 >=24.9 门槛）筛选，
 * 顺序为 npm 垫片邻近 Node > Cosyee 专用运行时 > PATH > 当前进程，跳过不兼容/不可执行候选；
 * 没有任何兼容解释器时抛错（简短版本提示，不含本地路径），不返回不兼容的 node。
 */
export function resolveDshNode(binJs: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const resolved = resolveDshNodeDetailed(binJs, env, platform);
  if (!resolved.ok) throw new Error(resolved.error ?? 'DeepSeek Harness 需要兼容的 Node.js 运行时');
  return resolved.node;
}

/** 安装包声明的有效 engines.node 范围；缺失/无效返回 null（表示走旧门槛兜底） */
export function dshNodeRange(binJs: string): string | null {
  return readDshEngine(binJs).range;
}

/** 解析结果与拒绝原因（可用性检查、模型发现与 spawn 共用同一结果/绝对路径） */
export interface DshNodeResolution {
  node: string;
  ok: boolean;
  /** 无兼容解释器时的简短版本提示（不含本地路径）；可用为 null */
  error: string | null;
}

function nodeErrorMessage(choice: DshNodeChoice): string {
  const prefix = `DeepSeek Harness 需要 Node.js ${choice.engine.displayRange} 以上`;
  const detected = choice.tried
    .map((t) => (t.raw ? nodeVersionOfRaw(t.raw) ?? t.raw.replace(/^v/, '') : null))
    .filter((v): v is string => !!v);
  if (detected.length) return `${prefix}，本机是 ${detected[0]}`;
  return `${prefix}，没有找到可用的 node`;
}

/**
 * 解析 dsh 运行时 Node 并返回是否可用：ok=false 时 node 保留首个候选仅作兼容，
 * error 是给界面展示的简短版本提示（不含本地路径）。
 */
export function resolveDshNodeDetailed(binJs: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): DshNodeResolution {
  nodeResolveCount++;
  const choice = chooseDshNode(binJs, env, platform);
  return { node: choice.node, ok: choice.ok, error: choice.ok ? null : nodeErrorMessage(choice) };
}

/**
 * Node.js 版本不满足 dsh 安装包 engines.node 时返回清晰提示，满足或找到兼容解释器返回 null。
 * 保持 (binJs, env) 调用兼容；提示不含本地路径（只带版本范围与版本号），供 routeStatus.reason 展示给前端。
 */
export function dshNodeError(binJs: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  return resolveDshNodeDetailed(binJs, env, platform).error;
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
