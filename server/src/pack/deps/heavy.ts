// 重型依赖：Tesseract OCR 与 LibreOffice。只在 Windows 上托管安装到包目录（不提权、不污染系统）；其它平台只检测系统已装的。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { downloadFile, findFile, replaceDir } from '../fetchFile.js';
import type { DepContext, DepInstaller, DepState } from '../types.js';

const TESSERACT_RELEASES = 'https://api.github.com/repos/tesseract-ocr/tesseract/releases?per_page=30';
const TESSDATA_BASE = 'https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/main/';
export const TESSDATA_LANGS = ['chi_sim', 'eng'] as const;
export const LIBREOFFICE_STABLE = 'https://download.documentfoundation.org/libreoffice/stable/';
const INSTALL_TIMEOUT_MS = 15 * 60_000;
/** 托管安装的版本标记：安装目录里没有可靠的版本文件（version.ini 只有 buildid 和兼容版本号） */
const VERSION_MARKER = 'cosyee-version.txt';

// ---------- 通用 ----------

export function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

async function fetchResponse(fetchFn: typeof globalThis.fetch, url: string, signal?: AbortSignal): Promise<Response> {
  const timeout = AbortSignal.timeout(30_000);
  return fetchFn(url, { headers: { 'user-agent': 'cosyee' }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
}

async function fetchText(fetchFn: typeof globalThis.fetch, url: string, signal?: AbortSignal): Promise<string> {
  const res = await fetchResponse(fetchFn, url, signal);
  if (!res.ok) throw new Error(`查询版本失败（HTTP ${res.status}）`);
  return res.text();
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** 在 PATH 和给定的常见安装目录里找可执行文件 */
function findSystemBin(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, extraDirs: string[]): string | null {
  const win = platform === 'win32';
  const raw = env.PATH ?? env.Path ?? '';
  const dirs = [...raw.split(win ? ';' : ':'), ...extraDirs].filter(Boolean);
  for (const d of dirs) {
    const p = path.join(d, win ? `${name}.exe` : name);
    if (isFile(p)) return p;
  }
  return null;
}

function versionOutput(bin: string, env: NodeJS.ProcessEnv): string | null {
  const r = spawnSync(bin, ['--version'], { env, encoding: 'utf8', timeout: 10_000, windowsHide: true });
  if (r.error || r.status !== 0) return null;
  return `${r.stdout}\n${r.stderr}`;
}

/** 大文件偶尔被镜像中途断开：整个重下几次（官方地址每次跳转到的镜像可能不同；不支持断点续传） */
export async function downloadWithRetry(
  options: Parameters<typeof downloadFile>[0],
  attempts = 3,
): Promise<string> {
  for (let i = 1; ; i++) {
    try {
      return await downloadFile(options);
    } catch (e) {
      if (options.signal?.aborted) throw new Error('已取消');
      const reason = e instanceof Error ? e.message : String(e);
      if (i >= attempts) throw new Error(`下载失败（已尝试 ${attempts} 次）：${reason}`);
      options.log?.(`[cosyee] 下载中断（${reason}），第 ${i + 1} 次尝试`);
    }
  }
}

/** 参数原样拼进命令行（NSIS 的 /D= 与 msiexec 的 属性="值" 都不能让 Node 自动加引号） */
function runVerbatim(exe: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<number> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('已取消'));
    const child = spawn(exe, args, { env, windowsHide: true, windowsVerbatimArguments: true, argv0: `"${exe}"`, stdio: 'ignore' });
    let timedOut = false;
    const kill = () => { try { child.kill(); } catch { /* ignore */ } };
    const timer = setTimeout(() => { timedOut = true; kill(); }, INSTALL_TIMEOUT_MS);
    signal.addEventListener('abort', kill, { once: true });
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', kill);
    };
    child.on('error', (e) => { done(); reject(e); });
    child.on('close', (code) => {
      done();
      if (signal.aborted) return reject(new Error('已取消'));
      if (timedOut) return reject(new Error('安装超时，已终止'));
      resolve(code ?? -1);
    });
  });
}

/** 清理上次安装残留的 tools/.work-* 目录（删不掉就跳过）；传 id 时只清该依赖的，避免影响并发安装 */
export function cleanupStaleWorkDirs(root: string, id?: string): void {
  const toolsDir = path.resolve(root, 'tools');
  let entries: string[];
  try {
    entries = fs.readdirSync(toolsDir);
  } catch {
    return;
  }
  const prefix = id ? `.work-${id}-` : '.work-';
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    try {
      fs.rmSync(path.join(toolsDir, name), { recursive: true, force: true });
    } catch { /* 占用时跳过 */ }
  }
}

/** 在包目录下开一个一次性工作目录，结束后删掉 */
async function withWorkDir<T>(root: string, id: string, fn: (work: string) => Promise<T>): Promise<T> {
  const work = path.resolve(root, 'tools', `.work-${id}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(work, { recursive: true });
  try {
    return await fn(work);
  } finally {
    try { fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch { /* 占用时留着 */ }
  }
}

function assertManaged(platform: NodeJS.Platform, arch: string, hint: string): void {
  if (platform !== 'win32') throw new Error(hint);
  if (arch !== 'x64' && arch !== 'arm64') throw new Error('只支持 64 位 Windows');
}

// ---------- Tesseract ----------

export interface TesseractRelease {
  version: string;
  url: string;
  sha256: string | null;
}

interface GithubRelease {
  draft?: boolean;
  prerelease?: boolean;
  assets?: { name?: string; browser_download_url?: string; digest?: string | null }[];
}

/**
 * 从 GitHub release 列表里挑最新的 Windows 64 位安装包（UB Mannheim 维护，发布在上游仓库）。
 * 不是每个 release 都带安装包，所以不能只看 releases/latest。
 */
export function pickTesseractInstaller(releases: unknown): TesseractRelease | null {
  if (!Array.isArray(releases)) return null;
  let best: TesseractRelease | null = null;
  for (const r of releases as GithubRelease[]) {
    if (r.draft || r.prerelease) continue;
    for (const a of r.assets ?? []) {
      const m = /^tesseract-ocr-w64-setup-(\d+(?:\.\d+)+)\.exe$/.exec(a.name ?? '');
      if (!m || !a.browser_download_url) continue;
      if (best && compareVersions(m[1]!, best.version) <= 0) continue;
      const digest = /^sha256:([0-9a-f]{64})$/i.exec(a.digest ?? '');
      best = { version: m[1]!, url: a.browser_download_url, sha256: digest ? digest[1]!.toLowerCase() : null };
    }
  }
  return best;
}

export function parseTesseractVersion(output: string): string | null {
  return /^tesseract\s+v?(\d+(?:\.\d+)+)/im.exec(output)?.[1] ?? null;
}

async function findTesseractRelease(fetchFn: typeof globalThis.fetch, signal?: AbortSignal): Promise<TesseractRelease> {
  const hit = pickTesseractInstaller(JSON.parse(await fetchText(fetchFn, TESSERACT_RELEASES, signal)));
  if (!hit) throw new Error('没有找到 Tesseract 的 Windows 安装包');
  return hit;
}

const tesseractDir = (root: string) => path.resolve(root, 'tools', 'tesseract');

const TESSERACT_HINT =
  '此系统不支持自动安装 Tesseract，请用系统包管理器安装：macOS 用 brew install tesseract tesseract-lang；Debian/Ubuntu 用 sudo apt install tesseract-ocr tesseract-ocr-chi-sim';

const regExe = (env: NodeJS.ProcessEnv) => path.join(env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows', 'System32', 'reg.exe');

/** 安装器写在注册表里的「已安装版本」记录所在的键 */
function tesseractRegistryHives(env: NodeJS.ProcessEnv): string[] {
  return ['HKCU', 'HKLM'].filter((hive) => {
    const r = spawnSync(regExe(env), ['query', `${hive}\\SOFTWARE\\Tesseract-OCR`, '/v', 'CurrentVersion', '/reg:64'], {
      timeout: 10_000,
      windowsHide: true,
    });
    return r.status === 0;
  });
}

/**
 * 应用本身以管理员身份运行时，安装器能写进 HKLM（登记卸载项，还会挡住下次更新）。
 * 只在记录指向本次安装目录时删除。
 */
function removeOwnTesseractRegistry(env: NodeJS.ProcessEnv, installDir: string): void {
  const reg = (args: string[]) => spawnSync(regExe(env), [...args, '/reg:64'], { encoding: 'utf8', timeout: 10_000, windowsHide: true });
  const r = reg(['query', 'HKLM\\SOFTWARE\\Tesseract-OCR', '/v', 'InstallDir']);
  if (r.status !== 0 || !r.stdout.toLowerCase().includes(installDir.toLowerCase())) return;
  reg(['delete', 'HKLM\\SOFTWARE\\Tesseract-OCR', '/f']);
  reg(['delete', 'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Tesseract-OCR', '/f']);
}

async function installTesseract(ctx: DepContext): Promise<void> {
  assertManaged(ctx.platform, ctx.arch, TESSERACT_HINT);
  cleanupStaleWorkDirs(ctx.root, 'tesseract');
  // 静默模式下安装器发现已装记录会默认「先卸载」，卸载会删掉那个目录，所以有记录就绝不运行它
  if (tesseractRegistryHives(ctx.env).length > 0) {
    throw new Error('系统里已经装过 Tesseract，静默运行安装包会先把它卸载，已中止。请直接使用系统版本，或手动卸载后再试');
  }
  const release = await findTesseractRelease(ctx.fetchFn, ctx.signal);
  await withWorkDir(ctx.root, 'tesseract', async (work) => {
    const setup = path.join(work, 'download', 'tesseract-setup.exe');
    ctx.log(`[cosyee] 下载 Tesseract ${release.version}`);
    const sha = await downloadFile({ fetchFn: ctx.fetchFn, url: release.url, dest: setup, signal: ctx.signal, log: ctx.log });
    if (release.sha256 && sha !== release.sha256) throw new Error('Tesseract 安装包校验失败');

    const staged = path.join(work, 'app');
    const startMenu = ctx.env.APPDATA
      ? path.join(ctx.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Tesseract-OCR')
      : null;
    const hadStartMenu = startMenu !== null && fs.existsSync(startMenu);
    ctx.log('[cosyee] 静默安装 Tesseract');
    try {
      // 安装器清单是 highestAvailable，管理员账户下会要求提权；RunAsInvoker 让它按当前权限运行。
      // /D= 必须放最后且不能加引号（路径带空格也一样）。
      const code = await runVerbatim(setup, ['/S', '/CurrentUser', `/D=${staged}`], { ...ctx.env, __COMPAT_LAYER: 'RunAsInvoker' }, ctx.signal);
      if (code !== 0) throw new Error(`Tesseract 安装失败（退出码 ${code}）`);
    } finally {
      // 安装器总会建开始菜单快捷方式，删掉本次新建的
      if (startMenu && !hadStartMenu) fs.rmSync(startMenu, { recursive: true, force: true });
      removeOwnTesseractRegistry(ctx.env, staged);
    }
    if (!isFile(path.join(staged, 'tesseract.exe'))) throw new Error('Tesseract 安装失败：目标目录里没有 tesseract.exe');

    const tessdata = path.join(staged, 'tessdata');
    for (const lang of TESSDATA_LANGS) {
      ctx.log(`[cosyee] 下载识别语言 ${lang}`);
      await downloadFile({
        fetchFn: ctx.fetchFn,
        url: `${TESSDATA_BASE}${lang}.traineddata`,
        dest: path.join(tessdata, `${lang}.traineddata`),
        signal: ctx.signal,
        log: ctx.log,
      });
    }
    // 卸载程序会整目录删除且按注册表找位置，托管安装用不到
    fs.rmSync(path.join(staged, 'tesseract-uninstall.exe'), { force: true });
    replaceDir(staged, tesseractDir(ctx.root));
  });
}

export const tesseractDep: DepInstaller = {
  id: 'tesseract',
  name: 'Tesseract OCR',
  managed: (platform) => platform === 'win32',
  detect(root, env, platform): DepState {
    if (platform === 'win32') {
      const dir = tesseractDir(root);
      const bin = path.join(dir, 'tesseract.exe');
      if (isFile(bin)) {
        const out = versionOutput(bin, { ...env, TESSDATA_PREFIX: path.join(dir, 'tessdata') });
        if (out !== null) return { installed: true, version: parseTesseractVersion(out) };
      }
    }
    const extra = platform === 'win32'
      ? [env.ProgramFiles, env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')]
        .flatMap((d) => (d ? [path.join(d, 'Tesseract-OCR')] : []))
      : [];
    const sys = findSystemBin('tesseract', env, platform, extra);
    const out = sys ? versionOutput(sys, env) : null;
    return out !== null ? { installed: true, version: parseTesseractVersion(out), system: true } : { installed: false, version: null };
  },
  install: installTesseract,
  async latest(fetchFn, platform) {
    if (platform !== 'win32') return null;
    return (await findTesseractRelease(fetchFn)).version;
  },
  binDirs: (root) => [tesseractDir(root)],
  env(root, platform): Record<string, string> {
    // 没有托管安装时不设，免得把系统版 Tesseract 指到不存在的目录
    const dir = tesseractDir(root);
    return platform === 'win32' && isFile(path.join(dir, 'tesseract.exe')) ? { TESSDATA_PREFIX: path.join(dir, 'tessdata') } : {};
  },
};

// ---------- LibreOffice ----------

/** 解析镜像目录页里的版本子目录，从新到旧 */
export function parseLibreOfficeVersions(html: string): string[] {
  const found = new Set<string>();
  for (const m of html.matchAll(/href="(\d+\.\d+\.\d+)\/"/g)) found.add(m[1]!);
  return [...found].sort((a, b) => compareVersions(b, a));
}

export function libreofficeMsiUrl(version: string): string {
  return `${LIBREOFFICE_STABLE}${version}/win/x86_64/LibreOffice_${version}_Win_x86-64.msi`;
}

export function parseSofficeVersion(output: string): string | null {
  return /LibreOffice\s+(\d+\.\d+\.\d+)/i.exec(output)?.[1] ?? null;
}

async function findLibreOfficeVersion(fetchFn: typeof globalThis.fetch, signal?: AbortSignal): Promise<string> {
  const version = parseLibreOfficeVersions(await fetchText(fetchFn, LIBREOFFICE_STABLE, signal))[0];
  if (!version) throw new Error('没有解析到 LibreOffice 的最新版本号');
  return version;
}

export interface Checksum {
  algo: 'sha256' | 'md5';
  hex: string;
}

/**
 * 管理解包出来的目录要补两处才能当便携版用：
 * 自带字体摊在 Fonts/（正常安装时才装进系统），挪进 share/fonts/truetype 后 soffice 才读得到；
 * 用户配置默认写到 %APPDATA%\LibreOffice，改到安装目录下的 profile/。
 */
export function preparePortableLayout(appRoot: string): void {
  const fonts = path.join(appRoot, 'Fonts');
  if (fs.existsSync(fonts)) {
    const dest = path.join(appRoot, 'share', 'fonts', 'truetype');
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(fonts)) fs.renameSync(path.join(fonts, name), path.join(dest, name));
    fs.rmdirSync(fonts);
  }
  const ini = path.join(appRoot, 'program', 'bootstrap.ini');
  const text = fs.readFileSync(ini, 'utf8');
  if (!/^UserInstallation=/m.test(text)) throw new Error('LibreOffice 解包失败：bootstrap.ini 里没有 UserInstallation');
  fs.writeFileSync(ini, text.replace(/^UserInstallation=[^\r\n]*/m, () => 'UserInstallation=$ORIGIN/../profile'));
}

/** 先找 .sha256，没有再找 .md5；两个都 404 返回 null */
export async function fetchChecksum(fetchFn: typeof globalThis.fetch, url: string, signal?: AbortSignal): Promise<Checksum | null> {
  for (const algo of ['sha256', 'md5'] as const) {
    const res = await fetchResponse(fetchFn, `${url}.${algo}`, signal);
    if (res.status === 404) continue;
    if (!res.ok) throw new Error(`读取校验值失败（HTTP ${res.status}）`);
    const hex = (await res.text()).trim().split(/\s+/)[0]!.toLowerCase();
    if (!new RegExp(`^[0-9a-f]{${algo === 'sha256' ? 64 : 32}}$`).test(hex)) throw new Error('校验值格式无效');
    return { algo, hex };
  }
  return null;
}

async function md5File(file: string): Promise<string> {
  const hash = crypto.createHash('md5');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

const libreofficeDir = (root: string) => path.resolve(root, 'tools', 'libreoffice');

const LIBREOFFICE_HINT =
  '此系统不支持自动安装 LibreOffice，请用系统包管理器安装：macOS 用 brew install --cask libreoffice；Debian/Ubuntu 用 sudo apt install libreoffice';

async function installLibreOffice(ctx: DepContext): Promise<void> {
  assertManaged(ctx.platform, ctx.arch, LIBREOFFICE_HINT);
  cleanupStaleWorkDirs(ctx.root, 'libreoffice');
  const version = await findLibreOfficeVersion(ctx.fetchFn, ctx.signal);
  const url = libreofficeMsiUrl(version);
  const checksum = await fetchChecksum(ctx.fetchFn, url, ctx.signal);
  await withWorkDir(ctx.root, 'libreoffice', async (work) => {
    const msi = path.join(work, 'libreoffice.msi');
    ctx.log(`[cosyee] 下载 LibreOffice ${version}（约 360 MB）`);
    const sha = await downloadWithRetry({ fetchFn: ctx.fetchFn, url, dest: msi, signal: ctx.signal, log: ctx.log });
    if (!checksum) ctx.log('[cosyee] 官方没有提供校验值，跳过校验');
    else if ((checksum.algo === 'sha256' ? sha : await md5File(msi)) !== checksum.hex) throw new Error('LibreOffice 安装包校验失败');

    const staged = path.join(work, 'app');
    const msiLog = path.join(work, 'msiexec.log');
    ctx.log('[cosyee] 解包 LibreOffice');
    const msiexec = path.join(ctx.env.SystemRoot ?? ctx.env.SYSTEMROOT ?? 'C:\\Windows', 'System32', 'msiexec.exe');
    // /a 是「管理安装」：只把文件摊开到 TARGETDIR，不登记产品、不需要提权
    const code = await runVerbatim(msiexec, ['/a', `"${msi}"`, '/qn', '/norestart', '/L*e', `"${msiLog}"`, `TARGETDIR="${staged}"`], ctx.env, ctx.signal);
    if (code !== 0 && code !== 3010) {
      // 日志随工作目录一起删，失败时先把末尾几行转出来（msiexec 写的是 UTF-16）
      if (isFile(msiLog)) for (const line of fs.readFileSync(msiLog, 'utf16le').trim().split(/\r?\n/).slice(-8)) ctx.log(line);
      throw new Error(code === 1618 ? '另一个安装程序正在运行，请稍后再试' : `LibreOffice 解包失败（msiexec 退出码 ${code}）`);
    }
    const soffice = findFile(staged, 'soffice.exe');
    if (!soffice) throw new Error('LibreOffice 解包失败：没有找到 soffice.exe');
    const program = path.dirname(soffice);
    // VC 运行库被摊在 System64/ 下，系统没装运行库时要放到 soffice 旁边
    const appRoot = path.dirname(program);
    const runtimeDir = path.join(appRoot, 'System64');
    if (fs.existsSync(runtimeDir)) {
      for (const name of fs.readdirSync(runtimeDir)) {
        const dest = path.join(program, name);
        if (/\.dll$/i.test(name) && !fs.existsSync(dest)) fs.copyFileSync(path.join(runtimeDir, name), dest);
      }
    }
    // TARGETDIR 里还会留一份去掉了文件数据的 msi
    for (const name of fs.readdirSync(appRoot)) if (/\.msi$/i.test(name)) fs.rmSync(path.join(appRoot, name), { force: true });
    preparePortableLayout(appRoot);
    fs.writeFileSync(path.join(appRoot, VERSION_MARKER), `${version}\n`);
    replaceDir(appRoot, libreofficeDir(ctx.root));
  });
}

function readVersionMarker(dir: string): string | null {
  try {
    return fs.readFileSync(path.join(dir, VERSION_MARKER), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

export const libreofficeDep: DepInstaller = {
  id: 'libreoffice',
  name: 'LibreOffice',
  managed: (platform) => platform === 'win32',
  detect(root, env, platform): DepState {
    if (platform === 'win32') {
      const dir = libreofficeDir(root);
      if (isFile(path.join(dir, 'program', 'soffice.exe'))) {
        const version = readVersionMarker(dir);
        if (version) return { installed: true, version };
      }
      const extra = [env.ProgramFiles, env['ProgramFiles(x86)']].flatMap((d) => (d ? [path.join(d, 'LibreOffice', 'program')] : []));
      const sys = findSystemBin('soffice', env, platform, extra);
      if (!sys) return { installed: false, version: null };
      // soffice.exe 是窗口程序拿不到输出，同目录的 soffice.com 才是控制台入口（实测约 2 秒、无窗口）
      const out = versionOutput(path.join(path.dirname(sys), 'soffice.com'), env);
      return { installed: true, version: out === null ? null : parseSofficeVersion(out), system: true };
    }
    const extra = platform === 'darwin' ? ['/Applications/LibreOffice.app/Contents/MacOS'] : [];
    const sys = findSystemBin('soffice', env, platform, extra);
    const out = sys ? versionOutput(sys, env) : null;
    return out !== null ? { installed: true, version: parseSofficeVersion(out), system: true } : { installed: false, version: null };
  },
  install: installLibreOffice,
  async latest(fetchFn, platform) {
    if (platform !== 'win32') return null;
    return findLibreOfficeVersion(fetchFn);
  },
  binDirs: (root) => [path.join(libreofficeDir(root), 'program')],
  pathLast: true,
};
