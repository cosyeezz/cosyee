// 管理包的命令行工具：Poppler、Pandoc、qpdf、rtk，从各自 GitHub 仓库的最新 release 下载免安装包。
// 工具装在 <root>/tools/<id>/（可执行文件所在的相对目录记在 .bin-dir），rtk 是单个文件，装到 <root>/bin/。
// 先在 <root>/cache/ 下的临时目录里下载、校验、解包、试跑，通过了才换掉旧的；不需要管理员权限。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fetchJsonLimited } from '../../components/common.js';
import { downloadFile, extractArchive, findFile, replaceDir, runProcess } from '../fetchFile.js';
import type { DepContext, DepInstaller, DepState } from '../types.js';

const DETECT_TIMEOUT_MS = 10_000;
/** 刚解出来的程序第一次运行可能要等杀毒软件扫描 */
const VERIFY_TIMEOUT_MS = 60_000;
const RELEASE_MAX_BYTES = 4 * 1024 * 1024;
const ASSET_MAX_BYTES = 300 * 1024 * 1024;
const CHECKSUMS_MAX_BYTES = 256 * 1024;
const BIN_DIR_FILE = '.bin-dir';

export interface ReleaseAsset {
  name: string;
  url: string;
  /** release 接口给的 sha256；老的 release 可能没有 */
  sha256: string | null;
}

/** 子进程执行器，测试时可替换 */
export interface ToolIo {
  /** detect 用：同步跑一次；起不来或超时返回 null */
  probe(cmd: string, args: string[], env: NodeJS.ProcessEnv): { status: number | null; output: string } | null;
  /** install 试跑用 */
  run: typeof runProcess;
}

const defaultIo: ToolIo = {
  probe(cmd, args, env) {
    try {
      const r = spawnSync(cmd, args, { env, encoding: 'utf8', timeout: DETECT_TIMEOUT_MS, windowsHide: true });
      if (r.error) return null;
      return { status: r.status, output: `${r.stdout}\n${r.stderr}` };
    } catch {
      return null;
    }
  },
  run: runProcess,
};

// ---------- release 解析与资产匹配（纯函数） ----------

export function releaseAssets(release: unknown): ReleaseAsset[] {
  const list = (release as { assets?: unknown } | null)?.assets;
  if (!Array.isArray(list)) return [];
  const out: ReleaseAsset[] = [];
  for (const a of list as Array<{ name?: unknown; browser_download_url?: unknown; digest?: unknown } | null>) {
    if (!a || typeof a.name !== 'string' || typeof a.browser_download_url !== 'string') continue;
    const sha = typeof a.digest === 'string' ? a.digest.match(/^sha256:([0-9a-f]{64})$/i)?.[1] : undefined;
    out.push({ name: a.name, url: a.browser_download_url, sha256: sha?.toLowerCase() ?? null });
  }
  return out;
}

/** tag 里的版本号：去掉开头的 v 和结尾的打包修订号（poppler-windows 的 v26.09.0-0），与程序自报的版本同一写法 */
export function releaseVersion(release: unknown): string | null {
  const tag = (release as { tag_name?: unknown } | null)?.tag_name;
  return typeof tag === 'string' ? (tag.match(/^v?(\d+(?:\.\d+)+)(?:-\d+)?$/)?.[1] ?? null) : null;
}

const isDesktopCpu = (arch: string) => arch === 'x64' || arch === 'arm64';

function findAsset(release: unknown, ...patterns: RegExp[]): ReleaseAsset | null {
  const assets = releaseAssets(release);
  for (const re of patterns) {
    const hit = assets.find((a) => re.test(a.name));
    if (hit) return hit;
  }
  return null;
}

/** 只有 x64 包；Windows on ARM 靠系统转译运行 */
export function pickPopplerAsset(release: unknown, platform: NodeJS.Platform, arch: string): ReleaseAsset | null {
  if (platform !== 'win32' || !isDesktopCpu(arch)) return null;
  return findAsset(release, /^Release-[\d.-]+\.zip$/);
}

export function pickPandocAsset(release: unknown, platform: NodeJS.Platform, arch: string): ReleaseAsset | null {
  if (!isDesktopCpu(arch)) return null;
  // Windows 只有 x86_64 包，ARM 上靠系统转译运行
  const suffix =
    platform === 'win32' ? 'windows-x86_64\\.zip'
    : platform === 'darwin' ? `${arch === 'x64' ? 'x86_64' : 'arm64'}-macOS\\.zip`
    : platform === 'linux' ? `linux-${arch === 'x64' ? 'amd64' : 'arm64'}\\.tar\\.gz`
    : null;
  return suffix ? findAsset(release, new RegExp(`^pandoc-\\d+(?:\\.\\d+)*-${suffix}$`)) : null;
}

/** 只托管 Windows 的 MSVC zip；.exe 是要装进系统的安装包，不用 */
export function pickQpdfAsset(release: unknown, platform: NodeJS.Platform, arch: string): ReleaseAsset | null {
  if (platform !== 'win32' || !isDesktopCpu(arch)) return null;
  return findAsset(release, new RegExp(`^qpdf-[\\d.]+-${arch === 'x64' ? 'msvc64' : 'msvc-arm64'}\\.zip$`));
}

/** 只认 rtk-<target> 这组名字，rtk-oss-* / rtk-proxy-* 变体不会匹配上 */
export function pickRtkAsset(release: unknown, platform: NodeJS.Platform, arch: string): ReleaseAsset | null {
  if (!isDesktopCpu(arch)) return null;
  const cpu = arch === 'x64' ? 'x86_64' : 'aarch64';
  // Windows 只有 x86_64 包，ARM 上靠系统转译运行
  const targets =
    platform === 'win32' ? ['x86_64-pc-windows-msvc.zip']
    : platform === 'darwin' ? [`${cpu}-apple-darwin.tar.gz`]
    : platform === 'linux' ? [`${cpu}-unknown-linux-musl.tar.gz`, `${cpu}-unknown-linux-gnu.tar.gz`]
    : [];
  const assets = releaseAssets(release);
  for (const t of targets) {
    const hit = assets.find((a) => a.name === `rtk-${t}`);
    if (hit) return hit;
  }
  return null;
}

/** sha256sum 格式清单里 name 那一行的哈希 */
export function parseChecksum(text: string, name: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (m && m[2] === name) return m[1]!.toLowerCase();
  }
  return null;
}

// ---------- 工具清单 ----------

export type ToolId = 'poppler' | 'pandoc' | 'qpdf' | 'rtk';

interface ToolSpec {
  id: ToolId;
  name: string;
  repo: string;
  /** 用来探测版本的程序名（不带 .exe） */
  program: string;
  versionArg: string;
  versionRe: RegExp;
  /** 打印版本时算正常的退出码 */
  okExit: readonly number[];
  platforms: readonly NodeJS.Platform[];
  pick: (release: unknown, platform: NodeJS.Platform, arch: string) => ReleaseAsset | null;
  /** 不托管的平台上怎么自己装 */
  systemHint: string;
  /** release 里带的校验清单文件名；有则必须校验通过 */
  checksums?: string;
  /** 单个可执行文件，装到 <root>/bin/ */
  singleBinary?: boolean;
}

const ALL_DESKTOP: readonly NodeJS.Platform[] = ['win32', 'darwin', 'linux'];

const SPECS: Record<ToolId, ToolSpec> = {
  poppler: {
    id: 'poppler',
    name: 'Poppler',
    repo: 'oschwartz10612/poppler-windows',
    program: 'pdftotext',
    versionArg: '-v',
    versionRe: /^pdftotext(?:\.exe)? version (\d+(?:\.\d+)+)/m,
    okExit: [0, 99], // 旧版 poppler 打印版本后以 99 退出
    platforms: ['win32'],
    pick: pickPopplerAsset,
    systemHint: 'macOS 运行 brew install poppler，Debian / Ubuntu 运行 apt install poppler-utils',
  },
  pandoc: {
    id: 'pandoc',
    name: 'Pandoc',
    repo: 'jgm/pandoc',
    program: 'pandoc',
    versionArg: '--version',
    versionRe: /^pandoc(?:\.exe)? (\d+(?:\.\d+)+)/m,
    okExit: [0],
    platforms: ALL_DESKTOP,
    pick: pickPandocAsset,
    systemHint: '请用系统的包管理器安装 pandoc',
  },
  qpdf: {
    id: 'qpdf',
    name: 'qpdf',
    repo: 'qpdf/qpdf',
    program: 'qpdf',
    versionArg: '--version',
    versionRe: /^qpdf(?:\.exe)? version (\d+(?:\.\d+)+)/m,
    okExit: [0],
    platforms: ['win32'],
    pick: pickQpdfAsset,
    systemHint: 'macOS 运行 brew install qpdf，Debian / Ubuntu 运行 apt install qpdf',
  },
  rtk: {
    id: 'rtk',
    name: 'rtk',
    repo: 'rtk-ai/rtk',
    program: 'rtk',
    versionArg: '--version',
    versionRe: /^rtk(?:\.exe)? (\d+(?:\.\d+)+(?:-[0-9A-Za-z.]+)?)/m,
    okExit: [0],
    platforms: ALL_DESKTOP,
    pick: pickRtkAsset,
    systemHint: '请按 rtk 项目说明自行安装',
    checksums: 'checksums.txt',
    singleBinary: true,
  },
};

export function parseToolVersion(id: ToolId, output: string): string | null {
  return output.match(SPECS[id].versionRe)?.[1] ?? null;
}

// ---------- 路径与探测 ----------

const exe = (name: string, platform: NodeJS.Platform) => (platform === 'win32' ? `${name}.exe` : name);
const toolDir = (root: string, id: ToolId) => path.join(root, 'tools', id);

/** .bin-dir 记录的可执行文件目录（相对工具目录）；没装、内容为绝对路径或指到工具目录外面时返回 null */
function recordedBinDir(root: string, id: ToolId): string | null {
  const base = toolDir(root, id);
  let rel: string;
  try {
    rel = fs.readFileSync(path.join(base, BIN_DIR_FILE), 'utf8').trim();
  } catch {
    return null;
  }
  if (!rel || path.isAbsolute(rel)) return null;
  const dir = path.resolve(base, rel);
  const back = path.relative(path.resolve(base), dir);
  return back === '..' || back.startsWith(`..${path.sep}`) || path.isAbsolute(back) ? null : dir;
}

function binDirOf(spec: ToolSpec, root: string): string {
  if (spec.singleBinary) return path.join(root, 'bin');
  return recordedBinDir(root, spec.id) ?? path.join(toolDir(root, spec.id), 'bin');
}

function probeVersion(spec: ToolSpec, io: ToolIo, cmd: string, env: NodeJS.ProcessEnv): string | null {
  const r = io.probe(cmd, [spec.versionArg], env);
  if (!r || r.status === null || !spec.okExit.includes(r.status)) return null;
  return parseToolVersion(spec.id, r.output);
}

function detectTool(spec: ToolSpec, io: ToolIo, root: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): DepState {
  const missing: DepState = { installed: false, version: null };
  try {
    if (!spec.platforms.includes(platform)) {
      // 不托管的平台：交给系统按 PATH 找
      const version = probeVersion(spec, io, spec.program, env);
      return version ? { installed: true, version, system: true } : missing;
    }
    if (!spec.singleBinary && !recordedBinDir(root, spec.id)) return missing;
    const file = path.join(binDirOf(spec, root), exe(spec.program, platform));
    if (!fs.existsSync(file)) return missing;
    const version = probeVersion(spec, io, file, env);
    return version ? { installed: true, version } : missing;
  } catch {
    return missing;
  }
}

// ---------- 安装 ----------

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new Error('已取消');
}

async function fetchLatestRelease(fetchFn: typeof globalThis.fetch, repo: string, signal?: AbortSignal): Promise<unknown> {
  // fetchJsonLimited 自带超时信号，这里把调用方的取消信号并进去
  const withSignal: typeof globalThis.fetch = signal
    ? (input, init) => fetchFn(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal })
    : fetchFn;
  try {
    return await fetchJsonLimited(withSignal, `https://api.github.com/repos/${repo}/releases/latest`, { maxBytes: RELEASE_MAX_BYTES });
  } catch (e) {
    if (signal?.aborted) throw new Error('已取消');
    throw e;
  }
}

/** 下载 asset 到 dest 并校验：release 接口的 sha256 和（要求时）release 里的校验清单都得对上 */
async function downloadVerified(spec: ToolSpec, ctx: DepContext, release: unknown, asset: ReleaseAsset, work: string): Promise<string> {
  const base = { fetchFn: ctx.fetchFn, signal: ctx.signal };
  const expected = asset.sha256 ? [asset.sha256] : [];
  if (spec.checksums) {
    const list = releaseAssets(release).find((a) => a.name === spec.checksums);
    if (!list) throw new Error(`release 里没有校验清单 ${spec.checksums}`);
    const file = path.join(work, 'checksums');
    await downloadFile({ ...base, url: list.url, dest: file, maxBytes: CHECKSUMS_MAX_BYTES });
    const sum = parseChecksum(fs.readFileSync(file, 'utf8'), asset.name);
    if (!sum) throw new Error(`校验清单里没有 ${asset.name}`);
    expected.push(sum);
  }
  ctx.log(`[cosyee] 下载 ${asset.name}`);
  // 资产名来自接口，上面的匹配规则保证它是不含路径分隔符的单个文件名
  const archive = path.join(work, asset.name);
  const actual = await downloadFile({ ...base, url: asset.url, dest: archive, maxBytes: ASSET_MAX_BYTES, log: ctx.log });
  if (expected.some((sum) => sum !== actual)) throw new Error(`${asset.name} 校验失败（sha256 不一致）`);
  if (!expected.length) ctx.log(`[cosyee] 这个 release 没有提供 ${asset.name} 的校验值，跳过校验`);
  return archive;
}

async function verifyRuns(spec: ToolSpec, io: ToolIo, ctx: DepContext, file: string): Promise<string> {
  const r = await io.run(file, [spec.versionArg], { env: ctx.env, signal: ctx.signal, timeoutMs: VERIFY_TIMEOUT_MS });
  const version = spec.okExit.includes(r.code) ? parseToolVersion(spec.id, `${r.stdout}\n${r.stderr}`) : null;
  if (!version) {
    const detail = r.stderr.trim().split(/\r?\n/).pop();
    throw new Error(`下载的 ${spec.name} 运行不起来（退出码 ${r.code}）${detail ? `: ${detail}` : ''}`);
  }
  return version;
}

/** 换掉单个可执行文件。Windows 上正在运行的程序不能覆盖但能改名，所以先把旧的挪开 */
function replaceFile(staged: string, dest: string): void {
  const dir = path.dirname(dest);
  fs.mkdirSync(dir, { recursive: true });
  const oldPrefix = `${path.basename(dest)}.old-`;
  const remove = (file: string) => {
    try { fs.rmSync(file, { force: true }); } catch { /* 还在运行，下次清理 */ }
  };
  for (const name of fs.readdirSync(dir)) if (name.startsWith(oldPrefix)) remove(path.join(dir, name));
  const old = path.join(dir, `${oldPrefix}${crypto.randomBytes(4).toString('hex')}`);
  const had = fs.existsSync(dest);
  if (had) fs.renameSync(dest, old);
  try {
    fs.renameSync(staged, dest);
  } catch (e) {
    if (had) fs.renameSync(old, dest);
    throw e;
  }
  if (had) remove(old);
}

async function installTool(spec: ToolSpec, io: ToolIo, ctx: DepContext): Promise<void> {
  const { platform, arch } = ctx;
  if (!spec.platforms.includes(platform)) {
    throw new Error(`这个系统上不支持由应用安装 ${spec.name}，${spec.systemHint}`);
  }
  throwIfAborted(ctx.signal);
  const release = await fetchLatestRelease(ctx.fetchFn, spec.repo, ctx.signal);
  const asset = spec.pick(release, platform, arch);
  if (!asset) {
    throw new Error(`${spec.name} 最新版没有适用于 ${platform}/${arch} 的免安装包，请自行安装后加入 PATH`);
  }
  // 临时目录放在 root 里，保证最后能直接改名过去（同一个盘）
  const work = path.join(ctx.root, 'cache', `dl-${spec.id}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(work, { recursive: true });
  try {
    const archive = await downloadVerified(spec, ctx, release, asset, work);
    ctx.log('[cosyee] 解压中');
    const out = path.join(work, 'out');
    await extractArchive(archive, out, ctx.signal, ctx.log);
    throwIfAborted(ctx.signal);
    const program = exe(spec.program, platform);
    const found = findFile(out, program);
    if (!found) throw new Error(`${asset.name} 里没有找到 ${program}`);
    if (platform !== 'win32') fs.chmodSync(found, 0o755);
    const version = await verifyRuns(spec, io, ctx, found);
    throwIfAborted(ctx.signal);
    if (spec.singleBinary) {
      replaceFile(found, path.join(ctx.root, 'bin', program));
    } else {
      const rel = path.relative(out, path.dirname(found)).split(path.sep).join('/') || '.';
      fs.writeFileSync(path.join(out, BIN_DIR_FILE), `${rel}\n`);
      replaceDir(out, toolDir(ctx.root, spec.id));
    }
    ctx.log(`[cosyee] ${spec.name} ${version} 已安装`);
  } finally {
    try { fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 }); } catch { /* 占用时留着 */ }
  }
}

// ---------- 导出 ----------

function createTool(spec: ToolSpec, io: ToolIo): DepInstaller {
  return {
    id: spec.id,
    name: spec.name,
    managed: (platform) => spec.platforms.includes(platform),
    detect: (root, env, platform) => detectTool(spec, io, root, env, platform),
    install: (ctx) => installTool(spec, io, ctx),
    async latest(fetchFn, platform, arch) {
      if (!spec.platforms.includes(platform)) return null;
      const release = await fetchLatestRelease(fetchFn, spec.repo);
      return spec.pick(release, platform, arch) ? releaseVersion(release) : null;
    },
    binDirs: (root) => [binDirOf(spec, root)],
  };
}

export function createToolDeps(io: ToolIo = defaultIo): Record<ToolId, DepInstaller> {
  return {
    poppler: createTool(SPECS.poppler, io),
    pandoc: createTool(SPECS.pandoc, io),
    qpdf: createTool(SPECS.qpdf, io),
    rtk: createTool(SPECS.rtk, io),
  };
}

export const { poppler: popplerDep, pandoc: pandocDep, qpdf: qpdfDep, rtk: rtkDep } = createToolDeps();
