// 管理包的语言运行时：uv、Python（uv 管理 + venv）、Node.js，以及往里面装 pip / npm 包。
// 所有东西都落在包目录 root 里（含各种缓存），不写用户目录、注册表，不需要管理员权限。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { downloadFile, extractArchive, findFile, replaceDir, runProcess } from '../fetchFile.js';
import type { DepContext, DepInstaller, DepState } from '../types.js';

export const PYTHON_VERSION = '3.12';
const NODE_MIN_SYSTEM_MAJOR = 18;
const DETECT_TIMEOUT_MS = 10_000;
const INSTALL_TIMEOUT_MS = 30 * 60_000;
const UV_RELEASES = 'https://github.com/astral-sh/uv/releases';
const UV_LATEST_API = 'https://api.github.com/repos/astral-sh/uv/releases/latest';
const NODE_DIST = 'https://nodejs.org/dist';

/** 子进程执行器，测试时可替换 */
export type Runner = typeof runProcess;

const exe = (name: string, platform: NodeJS.Platform) => (platform === 'win32' ? `${name}.exe` : name);
const supported = (platform: NodeJS.Platform) => platform === 'win32' || platform === 'darwin' || platform === 'linux';

// ---------- 路径 ----------

export const uvPath = (root: string, platform: NodeJS.Platform) => path.join(root, 'bin', exe('uv', platform));
const venvDir = (root: string) => path.join(root, 'venv');
const venvBin = (root: string, platform: NodeJS.Platform) => path.join(venvDir(root), platform === 'win32' ? 'Scripts' : 'bin');
export const venvPython = (root: string, platform: NodeJS.Platform) => path.join(venvBin(root, platform), exe('python', platform));
const nodeBinDir = (root: string, platform: NodeJS.Platform) =>
  platform === 'win32' ? path.join(root, 'node') : path.join(root, 'node', 'bin');
const managedNode = (root: string, platform: NodeJS.Platform) => path.join(nodeBinDir(root, platform), exe('node', platform));

// ---------- 环境变量 ----------

/** Windows 的环境变量名不分大小写：沿用已有的写法，并去掉其它大小写的重复键 */
function setEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, name: string, value: string | undefined): void {
  let key = name;
  if (platform === 'win32') {
    const same = Object.keys(env).filter((k) => k.toLowerCase() === name.toLowerCase());
    if (same.length) key = same[0]!;
    for (const k of same.slice(1)) delete env[k];
  }
  if (value === undefined) delete env[key];
  else env[key] = value;
}

function getEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, name: string): string | undefined {
  if (platform !== 'win32') return env[name];
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

/** uv 的所有可写位置都指到 root 里；不往 ~/.local/bin 放垫片，也不写 Windows 注册表 */
function uvDirs(root: string): Record<string, string> {
  return {
    UV_CACHE_DIR: path.join(root, 'cache', 'uv'),
    UV_PYTHON_INSTALL_DIR: path.join(root, 'python'),
    UV_PYTHON_BIN_DIR: path.join(root, 'bin'),
    UV_PYTHON_INSTALL_BIN: '0',
    UV_PYTHON_INSTALL_REGISTRY: '0',
    UV_TOOL_DIR: path.join(root, 'uv-tools'),
    UV_TOOL_BIN_DIR: path.join(root, 'bin'),
  };
}

export function runtimeEnv(root: string, platform: NodeJS.Platform, baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const sep = platform === 'win32' ? ';' : ':';
  const pathKey = platform === 'win32' ? (Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'Path') : 'PATH';
  const front = [
    path.join(root, 'bin'),
    venvBin(root, platform),
    nodeBinDir(root, platform),
    path.join(root, 'node_modules', '.bin'),
  ];
  const rest = (env[pathKey] ?? '').split(sep).filter((p) => p && !front.includes(p));
  setEnv(env, platform, pathKey, [...front, ...rest].join(sep));
  const vars: Record<string, string> = {
    ...uvDirs(root),
    VIRTUAL_ENV: venvDir(root),
    NODE_PATH: path.join(root, 'node_modules'),
    PYTHONUTF8: '1',
  };
  for (const [k, v] of Object.entries(vars)) setEnv(env, platform, k, v);
  setEnv(env, platform, 'PYTHONHOME', undefined); // 设了它 venv 会找错标准库
  return env;
}

/** 安装期间跑 uv 用的环境：不读任何 uv 配置文件，只用自己管理的 Python */
export function uvEnv(root: string, platform: NodeJS.Platform, baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = runtimeEnv(root, platform, baseEnv);
  for (const k of ['PYTHONPATH', 'UV_PYTHON', 'UV_SYSTEM_PYTHON', 'UV_PROJECT_ENVIRONMENT', 'UV_CONFIG_FILE']) {
    setEnv(env, platform, k, undefined);
  }
  setEnv(env, platform, 'UV_NO_CONFIG', '1');
  setEnv(env, platform, 'UV_PYTHON_PREFERENCE', 'only-managed');
  return env;
}

// ---------- 通用小工具 ----------

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new Error('已取消');
}

async function runChecked(
  run: Runner,
  ctx: DepContext,
  what: string,
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  throwIfAborted(ctx.signal);
  const r = await run(cmd, args, { cwd: ctx.root, env, signal: ctx.signal, onLine: ctx.log, timeoutMs: INSTALL_TIMEOUT_MS });
  if (r.code !== 0) {
    const detail = r.stderr.trim().split(/\r?\n/).slice(-3).join(' / ');
    throw new Error(`${what}失败（退出码 ${r.code}）${detail ? `: ${detail}` : ''}`);
  }
}

/** 同步跑 `--version`；跑不起来返回 null */
function versionOutput(cmd: string, env: NodeJS.ProcessEnv): string | null {
  try {
    const r = spawnSync(cmd, ['--version'], { env, encoding: 'utf8', timeout: DETECT_TIMEOUT_MS, windowsHide: true });
    return r.status === 0 ? `${r.stdout}${r.stderr}`.trim() : null;
  } catch {
    return null;
  }
}

export function parseVersion(output: string | null): string | null {
  return output?.match(/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.]+)?)/)?.[1] ?? null;
}

function detectBinary(file: string, env: NodeJS.ProcessEnv): DepState {
  const version = fs.existsSync(file) ? parseVersion(versionOutput(file, env)) : null;
  return { installed: version !== null, version };
}

/** 从校验清单里取 name 的 sha256；单文件的 .sha256 允许只有哈希没有文件名 */
export function parseSha256(text: string, name: string): string | null {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    const m = line.match(/^([0-9a-fA-F]{64})(?:\s+\*?(.+))?$/);
    if (!m) continue;
    if (m[2] === name || (!m[2] && lines.length === 1)) return m[1]!.toLowerCase();
  }
  return null;
}

async function fetchOk(fetchFn: typeof globalThis.fetch, url: string, signal?: AbortSignal): Promise<Response> {
  const timeout = AbortSignal.timeout(30_000);
  const res = await fetchFn(url, {
    headers: { 'user-agent': 'cosyee' },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) throw new Error(`请求失败（HTTP ${res.status}）: ${new URL(url).hostname}`);
  return res;
}

/** 下载压缩包、按清单校验、解到临时目录后交给 place 安放；临时目录无论成败都删 */
async function downloadAndExtract(
  ctx: DepContext,
  url: string,
  sumsUrl: string,
  asset: string,
  place: (extracted: string) => void,
): Promise<void> {
  const sums = await (await fetchOk(ctx.fetchFn, sumsUrl, ctx.signal)).text();
  const expected = parseSha256(sums, asset);
  if (!expected) throw new Error(`校验清单里没有 ${asset}`);
  const work = path.join(ctx.root, 'cache', `dl-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(work, { recursive: true });
  try {
    const archive = path.join(work, asset);
    ctx.log(`[cosyee] 下载 ${asset}`);
    const actual = await downloadFile({ fetchFn: ctx.fetchFn, url, dest: archive, signal: ctx.signal, log: ctx.log });
    if (actual !== expected) throw new Error(`${asset} 校验失败（sha256 不一致）`);
    ctx.log('[cosyee] 解压中');
    const out = path.join(work, 'out');
    await extractArchive(archive, out, ctx.signal, ctx.log);
    throwIfAborted(ctx.signal);
    place(out);
  } finally {
    try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* 占用时留着 */ }
  }
}

// ---------- uv ----------

export function uvAssetName(platform: NodeJS.Platform, arch: string): string | null {
  const cpu = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'aarch64' : null;
  if (!cpu) return null;
  if (platform === 'win32') return `uv-${cpu}-pc-windows-msvc.zip`;
  if (platform === 'darwin') return `uv-${cpu}-apple-darwin.tar.gz`;
  if (platform === 'linux') return `uv-${cpu}-unknown-linux-gnu.tar.gz`;
  return null;
}

async function uvLatestTag(fetchFn: typeof globalThis.fetch, signal?: AbortSignal): Promise<string> {
  let tag: string | undefined;
  try {
    tag = ((await (await fetchOk(fetchFn, UV_LATEST_API, signal)).json()) as { tag_name?: string }).tag_name;
  } catch (e) {
    if (signal?.aborted) throw new Error('已取消');
    // 未登录的 GitHub API 每小时只有 60 次：退回网页地址，跳转后的 URL 里带 tag
    const res = await fetchOk(fetchFn, `${UV_RELEASES}/latest`, signal).catch(() => { throw e; });
    tag = res.url.match(/\/releases\/tag\/([^/?#]+)/)?.[1];
    await res.body?.cancel().catch(() => { /* ignore */ });
  }
  if (!tag || !/^v?\d+\.\d+\.\d+$/.test(tag)) throw new Error('没能读到 uv 最新版本号');
  return tag;
}

/** 覆盖可能正在运行的可执行文件：直接改名不行时，先把旧的挪开 */
function replaceFile(src: string, dest: string): void {
  try {
    fs.renameSync(src, dest);
    return;
  } catch (e) {
    if (!fs.existsSync(dest)) throw e;
  }
  const old = `${dest}.old-${crypto.randomBytes(4).toString('hex')}`;
  fs.renameSync(dest, old);
  try {
    fs.renameSync(src, dest);
  } catch (e) {
    fs.renameSync(old, dest);
    throw e;
  }
  try { fs.rmSync(old, { force: true }); } catch { /* 占用中 */ }
}

export const uvDep: DepInstaller = {
  id: 'uv',
  name: 'uv',
  managed: supported,
  detect: (root, env, platform) => detectBinary(uvPath(root, platform), env),
  async latest(fetchFn, platform, arch) {
    if (!uvAssetName(platform, arch)) return null;
    return (await uvLatestTag(fetchFn)).replace(/^v/, '');
  },
  async install(ctx) {
    const asset = uvAssetName(ctx.platform, ctx.arch);
    if (!asset) throw new Error(`暂不支持在 ${ctx.platform}-${ctx.arch} 上安装 uv，请用系统包管理器安装`);
    const tag = await uvLatestTag(ctx.fetchFn, ctx.signal);
    const url = `${UV_RELEASES}/download/${tag}/${asset}`;
    await downloadAndExtract(ctx, url, `${url}.sha256`, asset, (out) => {
      const bin = path.join(ctx.root, 'bin');
      fs.mkdirSync(bin, { recursive: true });
      const files = ['uv', 'uvx'].map((n) => exe(n, ctx.platform));
      // uvw.exe 只有 Windows 的包里有
      if (ctx.platform === 'win32' && findFile(out, 'uvw.exe')) files.push('uvw.exe');
      const found = files.map((f) => {
        const hit = findFile(out, f);
        if (!hit) throw new Error(`压缩包里没有 ${f}`);
        return [hit, path.join(bin, f)] as const;
      });
      for (const [from, to] of found) {
        if (ctx.platform !== 'win32') fs.chmodSync(from, 0o755);
        replaceFile(from, to);
      }
    });
    ctx.log(`[cosyee] uv ${tag} 安装完成`);
  },
  binDirs: (root) => [path.join(root, 'bin')],
};

// ---------- Python ----------

export function createPythonInstall(run: Runner = runProcess) {
  return async (ctx: DepContext): Promise<void> => {
    const uv = uvPath(ctx.root, ctx.platform);
    if (!fs.existsSync(uv)) throw new Error('需要先安装 uv');
    const env = uvEnv(ctx.root, ctx.platform, ctx.env);
    // --upgrade：已装过 3.12 时也升到最新补丁版
    await runChecked(run, ctx, '安装 Python ', uv, ['python', 'install', PYTHON_VERSION, '--upgrade'], env);
    const python = venvPython(ctx.root, ctx.platform);
    const probe = fs.existsSync(python)
      ? await run(python, ['--version'], { env, signal: ctx.signal, timeoutMs: DETECT_TIMEOUT_MS }).catch(() => null)
      : null;
    throwIfAborted(ctx.signal);
    // 能用且版本对的 venv 保留（里面装过的包不丢），否则重建
    if (probe?.code === 0 && parseVersion(`${probe.stdout}${probe.stderr}`)?.startsWith(`${PYTHON_VERSION}.`)) {
      ctx.log('[cosyee] 已有可用的虚拟环境，保留');
      return;
    }
    fs.rmSync(venvDir(ctx.root), { recursive: true, force: true });
    await runChecked(run, ctx, '创建虚拟环境', uv, ['venv', venvDir(ctx.root), '--python', PYTHON_VERSION], env);
  };
}

export const pythonDep: DepInstaller = {
  id: 'python',
  name: 'Python',
  managed: supported,
  detect: (root, env, platform) => detectBinary(venvPython(root, platform), runtimeEnv(root, platform, env)),
  async install(ctx) {
    if (!supported(ctx.platform)) throw new Error(`暂不支持在 ${ctx.platform} 上安装 Python，请用系统包管理器安装`);
    await createPythonInstall()(ctx);
  },
  binDirs: (root, platform) => [venvBin(root, platform)],
};

// ---------- pip ----------

const PIP_SPEC = /^[A-Za-z0-9_.\-\[\],<>=!~ ]+$/;

export function assertPipSpec(spec: string): void {
  // 字符白名单之外再要求字母数字开头：挡掉 "-r x"、"--no-deps" 这类选项和 "."、".." 本地目录；也不接受本地压缩包 / wheel
  if (!PIP_SPEC.test(spec) || !/^[A-Za-z0-9]/.test(spec) || /\.(whl|zip|tar\.gz|tgz)\s*$/i.test(spec)) {
    throw new Error(`不合法的 Python 包名: ${JSON.stringify(spec)}`);
  }
}

export async function pipInstall(ctx: DepContext, pkgs: string[], run: Runner = runProcess): Promise<void> {
  pkgs.forEach(assertPipSpec);
  if (!pkgs.length) return;
  const uv = uvPath(ctx.root, ctx.platform);
  const python = venvPython(ctx.root, ctx.platform);
  if (!fs.existsSync(uv) || !fs.existsSync(python)) throw new Error('需要先安装 Python');
  await runChecked(run, ctx, '安装 Python 包', uv, ['pip', 'install', '--python', python, ...pkgs], uvEnv(ctx.root, ctx.platform, ctx.env));
}

const pipName = (name: string) => name.toLowerCase().replace(/[-_.]+/g, '-');

function listDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/** 只看包是否在，不比较版本约束 */
export function pipInstalled(root: string, pkg: string): boolean {
  const name = pkg.match(/^\s*([A-Za-z0-9_.-]+)/)?.[1];
  if (!name) return false;
  const lib = path.join(venvDir(root), 'lib');
  const sites = [
    path.join(venvDir(root), 'Lib', 'site-packages'),
    ...listDir(lib).filter((d) => d.startsWith('python')).map((d) => path.join(lib, d, 'site-packages')),
  ];
  const want = pipName(name);
  return sites.some((site) =>
    listDir(site).some((d) => {
      const m = d.match(/^(.+?)-[^-]+\.dist-info$/);
      return m !== null && pipName(m[1]!) === want;
    }),
  );
}

// ---------- Node.js ----------

export function nodeAssetName(version: string, platform: NodeJS.Platform, arch: string): string | null {
  const v = `v${version.replace(/^v/, '')}`;
  if (arch !== 'x64' && arch !== 'arm64' && !(arch === 'arm' && platform === 'linux')) return null;
  if (platform === 'win32') return `node-${v}-win-${arch}.zip`;
  if (platform === 'darwin') return `node-${v}-darwin-${arch}.tar.gz`;
  if (platform === 'linux') return `node-${v}-linux-${arch === 'arm' ? 'armv7l' : arch}.tar.gz`;
  return null;
}

/** 从 index.json 里取版本号最大的 LTS（不带 v） */
export function pickLatestLts(index: unknown): string | null {
  if (!Array.isArray(index)) return null;
  const versions: number[][] = [];
  for (const e of index as { version?: unknown; lts?: unknown }[]) {
    const m = e?.lts && typeof e.version === 'string' ? e.version.match(/^v(\d+)\.(\d+)\.(\d+)$/) : null;
    if (m) versions.push([Number(m[1]), Number(m[2]), Number(m[3])]);
  }
  versions.sort((a, b) => b[0]! - a[0]! || b[1]! - a[1]! || b[2]! - a[2]!);
  return versions[0]?.join('.') ?? null;
}

async function nodeLatestVersion(fetchFn: typeof globalThis.fetch, signal?: AbortSignal): Promise<string> {
  const version = pickLatestLts(await (await fetchOk(fetchFn, `${NODE_DIST}/index.json`, signal)).json());
  if (!version) throw new Error('没能读到 Node.js 最新 LTS 版本号');
  return version;
}

function findOnPath(names: string[], env: NodeJS.ProcessEnv, platform: NodeJS.Platform, skip: string): string | null {
  const dirs = (getEnv(env, platform, 'PATH') ?? '').split(platform === 'win32' ? ';' : ':');
  for (const raw of dirs) {
    const dir = raw.replace(/^"|"$/g, '');
    // 相对路径项会随工作目录变化，不认；root 里的是托管的，不算系统自带
    if (!dir || !path.isAbsolute(dir) || path.resolve(dir).startsWith(path.resolve(skip) + path.sep)) continue;
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        if (fs.statSync(file).isFile()) return file;
      } catch { /* 不存在 */ }
    }
  }
  return null;
}

export interface NpmCommand {
  cmd: string;
  /** 放在 npm 参数前面的部分 */
  prefix: string[];
}

/**
 * 怎么调 npm：优先托管 node 自带的，否则系统的；都没有返回 null。
 * Windows 上 npm.cmd 不能不经 shell 直接 spawn，一律用 node 跑 npm-cli.js。
 */
export function resolveNpm(root: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): NpmCommand | null {
  const cliUnder = (dir: string) => path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const node = managedNode(root, platform);
  const managedCli = cliUnder(platform === 'win32' ? path.join(root, 'node') : path.join(root, 'node', 'lib'));
  if (fs.existsSync(node) && fs.existsSync(managedCli)) return { cmd: node, prefix: [managedCli] };
  if (platform !== 'win32') {
    const npm = findOnPath(['npm'], env, platform, root);
    return npm ? { cmd: npm, prefix: [] } : null;
  }
  const npm = findOnPath(['npm.cmd'], env, platform, root);
  const sysNode = findOnPath(['node.exe'], env, platform, root);
  if (!npm || !sysNode) return null;
  const cli = [cliUnder(path.dirname(npm)), cliUnder(path.dirname(sysNode))].find((f) => fs.existsSync(f));
  return cli ? { cmd: sysNode, prefix: [cli] } : null;
}

function detectNode(root: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): DepState {
  const managed = detectBinary(managedNode(root, platform), env);
  if (managed.installed) return managed;
  const node = findOnPath([exe('node', platform)], env, platform, root);
  const version = node ? parseVersion(versionOutput(node, env)) : null;
  if (version && Number(version.split('.')[0]) >= NODE_MIN_SYSTEM_MAJOR && findOnPath([platform === 'win32' ? 'npm.cmd' : 'npm'], env, platform, root)) {
    return { installed: true, version, system: true };
  }
  return { installed: false, version: null };
}

export const nodeDep: DepInstaller = {
  id: 'node',
  name: 'Node.js',
  managed: supported,
  detect: detectNode,
  async latest(fetchFn, platform, arch) {
    if (!nodeAssetName('0.0.0', platform, arch)) return null;
    return nodeLatestVersion(fetchFn);
  },
  async install(ctx) {
    if (!nodeAssetName('0.0.0', ctx.platform, ctx.arch)) {
      throw new Error(`暂不支持在 ${ctx.platform}-${ctx.arch} 上安装 Node.js，请用系统包管理器安装`);
    }
    const version = await nodeLatestVersion(ctx.fetchFn, ctx.signal);
    const asset = nodeAssetName(version, ctx.platform, ctx.arch)!;
    const base = `${NODE_DIST}/v${version}`;
    await downloadAndExtract(ctx, `${base}/${asset}`, `${base}/SHASUMS256.txt`, asset, (out) => {
      const top = path.join(out, asset.replace(/\.(zip|tar\.gz)$/, ''));
      if (!fs.existsSync(top)) throw new Error('压缩包结构不符合预期');
      try {
        replaceDir(top, path.join(ctx.root, 'node'));
      } catch (e) {
        throw new Error(`替换 node 目录失败（可能有进程正在使用）: ${(e as Error).message}`);
      }
    });
    ctx.log(`[cosyee] Node.js ${version} 安装完成`);
  },
  binDirs: (root, platform) => [nodeBinDir(root, platform)],
};

// ---------- npm ----------

// 只接受 registry 上的包名（可带版本范围或 tag）：不接受路径、URL、git 简写
const NPM_SPEC = /^((?:@[a-z0-9~-][a-z0-9._~-]*\/)?[A-Za-z0-9~-][A-Za-z0-9._~-]*)(?:@([A-Za-z0-9.^~<>=*| +-]+))?$/;

export function parseNpmSpec(spec: string): { name: string; range: string | null } {
  const m = spec.match(NPM_SPEC);
  if (!m || m[1]!.startsWith('-') || /\.(tgz|tar|tar\.gz)$/i.test(spec)) {
    throw new Error(`不合法的 npm 包名: ${JSON.stringify(spec)}`);
  }
  return { name: m[1]!, range: m[2] ?? null };
}

function installedNpmVersion(root: string, name: string): string | null {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'node_modules', name, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch {
    return null;
  }
}

export function npmInstalled(root: string, pkg: string): boolean {
  try {
    return installedNpmVersion(root, parseNpmSpec(pkg).name) !== null;
  } catch {
    return false;
  }
}

const npmManifest = (root: string) => path.join(root, 'npm-packages.json');

function readNpmManifest(root: string): string[] {
  try {
    const list = JSON.parse(fs.readFileSync(npmManifest(root), 'utf8')) as unknown;
    return Array.isArray(list) ? list.filter((n): n is string => typeof n === 'string') : [];
  } catch {
    return [];
  }
}

const npmQueue = new Map<string, Promise<unknown>>();

async function doNpmInstall(ctx: DepContext, pkgs: string[], run: Runner): Promise<void> {
  const requested = pkgs.map((spec) => ({ spec, name: parseNpmSpec(spec).name }));
  throwIfAborted(ctx.signal);
  const npm = resolveNpm(ctx.root, ctx.env, ctx.platform);
  if (!npm) throw new Error('没有找到 npm，请先安装 Node.js');
  // --save=false 时 npm 会把这次没点名的包当多余的删掉，所以之前装过的要按现有版本一起带上
  const previous = readNpmManifest(ctx.root);
  const keep: string[] = [];
  for (const name of previous) {
    if (requested.some((r) => r.name === name)) continue;
    const version = installedNpmVersion(ctx.root, name);
    if (version) keep.push(`${name}@${version}`);
  }
  const env = runtimeEnv(ctx.root, ctx.platform, ctx.env);
  // 缓存和日志也留在 root 里
  setEnv(env, ctx.platform, 'npm_config_cache', path.join(ctx.root, 'cache', 'npm'));
  setEnv(env, ctx.platform, 'npm_config_update_notifier', 'false');
  setEnv(env, ctx.platform, 'npm_config_global', 'false');
  fs.mkdirSync(ctx.root, { recursive: true });
  const args = ['install', '--prefix', ctx.root, '--no-audit', '--no-fund', '--save=false', ...keep, ...requested.map((r) => r.spec)];
  await runChecked(run, ctx, '安装 npm 包', npm.cmd, [...npm.prefix, ...args], env);
  const names = [...new Set([...previous, ...requested.map((r) => r.name)])].filter((n) => installedNpmVersion(ctx.root, n) !== null);
  fs.writeFileSync(npmManifest(ctx.root), `${JSON.stringify(names, null, 2)}\n`);
}

/** 同一个 root 的安装排队执行，免得互相删包 */
export async function npmInstall(ctx: DepContext, pkgs: string[], run: Runner = runProcess): Promise<void> {
  if (!pkgs.length) return;
  const key = path.resolve(ctx.root);
  const task = (npmQueue.get(key) ?? Promise.resolve()).catch(() => { /* 前一个失败不影响后面 */ }).then(() => doNpmInstall(ctx, pkgs, run));
  npmQueue.set(key, task);
  try {
    await task;
  } finally {
    if (npmQueue.get(key) === task) npmQueue.delete(key);
  }
}
