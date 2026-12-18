// 内核下载安装（D1：运行时下载）：GitHub release 最新版 → 按平台选资产 → 校验 release digest 的 sha256 → 解包出单个可执行文件。
// 安装到 ~/.cosyee/proxy/bin/{mihomo,xray}/；mihomo 资产是 .zip（Windows）或单文件 .gz，Xray 是 .zip。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { parseRelease } from '../../browser/install.js';
import { fetchJsonLimited } from '../../components/common.js';
import { DOWNLOAD_HOSTS, downloadFile, extractArchive, findFile } from '../../pack/fetchFile.js';
import { proxyDir } from '../settings.js';
import { withBootstrap, type BootstrapOpts } from './net.js';
import type { KernelKind } from '../../egress/subscription.js';

const REPOS: Record<KernelKind, string> = { mihomo: 'MetaCubeX/mihomo', xray: 'XTLS/Xray-core' };
const MAX_BYTES = 120 * 1024 * 1024;
const HOSTS = [...DOWNLOAD_HOSTS, 'release-assets.githubusercontent.com'];

/** 按平台挑资产名（amd64 优先 compatible 版，避免老 CPU 缺指令集） */
export function pickAsset(kind: KernelKind, names: string[], platform: NodeJS.Platform, arch: string): string | null {
  if (kind === 'mihomo') {
    const os = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'darwin' : platform === 'linux' ? 'linux' : null;
    const a = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : null;
    if (!os || !a) return null;
    const ext = os === 'windows' ? 'zip' : 'gz';
    const pref = a === 'amd64' ? [new RegExp(`^mihomo-${os}-amd64-compatible-v[\\d.]+\\.${ext}$`), new RegExp(`^mihomo-${os}-amd64-v[\\d.]+\\.${ext}$`)] : [new RegExp(`^mihomo-${os}-${a}-v[\\d.]+\\.${ext}$`)];
    for (const re of pref) {
      const hit = names.find((n) => re.test(n));
      if (hit) return hit;
    }
    return null;
  }
  const os = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : platform === 'linux' ? 'linux' : null;
  const a = arch === 'x64' ? '64' : arch === 'arm64' ? 'arm64-v8a' : null;
  if (!os || !a) return null;
  const want = `Xray-${os}-${a}.zip`;
  return names.includes(want) ? want : null;
}

interface Meta {
  version: string | null;
  latest: string | null;
  checkedAt: number | null;
  checkError: string | null;
  /** 最近一次下载经由 */
  via?: string;
}

export interface KernelInstallStatus extends Meta {
  installed: boolean;
  installing: boolean;
  error: string | null;
}

export class KernelInstall {
  private installing: Promise<void> | null = null;
  private lastError: string | null = null;
  private readonly lines: string[] = [];

  constructor(
    readonly kind: KernelKind,
    private readonly opts: { root?: () => string; bootstrap?: () => BootstrapOpts; platform?: NodeJS.Platform; arch?: string } = {},
  ) {}

  dir(): string {
    return path.join(this.opts.root?.() ?? path.join(proxyDir(), 'bin'), this.kind);
  }

  binPath(): string {
    return path.join(this.dir(), (this.opts.platform ?? process.platform) === 'win32' ? `${this.kind}.exe` : this.kind);
  }

  private metaFile(): string {
    return path.join(this.dir(), 'meta.json');
  }

  private readMeta(): Meta {
    try {
      return { version: null, latest: null, checkedAt: null, checkError: null, ...(JSON.parse(fs.readFileSync(this.metaFile(), 'utf8')) as Partial<Meta>) };
    } catch {
      return { version: null, latest: null, checkedAt: null, checkError: null };
    }
  }

  private writeMeta(patch: Partial<Meta>): void {
    const next = { ...this.readMeta(), ...patch };
    fs.mkdirSync(this.dir(), { recursive: true });
    fs.writeFileSync(this.metaFile(), JSON.stringify(next, null, 2));
  }

  installed(): boolean {
    return fs.existsSync(this.binPath());
  }

  status(): KernelInstallStatus {
    return { ...this.readMeta(), installed: this.installed(), installing: !!this.installing, error: this.lastError };
  }

  log(from: number): { lines: string[]; next: number } {
    return { lines: this.lines.slice(from), next: this.lines.length };
  }

  private say(line: string): void {
    this.lines.push(line);
    if (this.lines.length > 500) this.lines.splice(0, this.lines.length - 500);
  }

  private api(): string {
    return `https://api.github.com/repos/${REPOS[this.kind]}/releases/latest`;
  }

  async check(): Promise<void> {
    try {
      const { value } = await withBootstrap(this.opts.bootstrap?.() ?? {}, async (f) => parseRelease(await fetchJsonLimited(f, this.api())));
      this.writeMeta({ latest: value.tag, checkedAt: Date.now(), checkError: null });
    } catch (e) {
      this.writeMeta({ checkedAt: Date.now(), checkError: (e as Error).message });
      throw e;
    }
  }

  /** 安装或更新到最新版；并发调用复用同一次 */
  install(beforeReplace?: () => Promise<void>, allowDirect = false): Promise<void> {
    this.installing ??= this.doInstall(beforeReplace, allowDirect)
      .then(() => {
        this.lastError = null;
      })
      .catch((e: unknown) => {
        this.lastError = (e as Error).message;
        this.say(`[cosyee] 失败：${this.lastError}`);
        throw e;
      })
      .finally(() => {
        this.installing = null;
      });
    return this.installing;
  }

  private async doInstall(beforeReplace?: () => Promise<void>, allowDirect = false): Promise<void> {
    const platform = this.opts.platform ?? process.platform;
    const arch = this.opts.arch ?? process.arch;
    this.say(`[cosyee] 查询 ${REPOS[this.kind]} 最新版本`);
    const { value: rel, via } = await withBootstrap({ ...this.opts.bootstrap?.(), allowDirect }, async (f) => {
      const r = parseRelease(await fetchJsonLimited(f, this.api()));
      const name = pickAsset(this.kind, r.assets.map((a) => a.name), platform, arch);
      if (!name) throw new Error(`没有适配 ${platform}-${arch} 的 ${this.kind} 安装包`);
      const asset = r.assets.find((a) => a.name === name)!;
      if (!asset.sha256) throw new Error(`${name} 缺少 sha256 摘要，拒绝安装`);
      fs.mkdirSync(path.dirname(this.dir()), { recursive: true });
      const tmpDir = fs.mkdtempSync(path.join(path.dirname(this.dir()), `.${this.kind}-`));
      try {
        const file = path.join(tmpDir, name);
        this.say(`[cosyee] 下载 ${name}`);
        const sha = await downloadFile({ fetchFn: f, url: asset.url, dest: file, maxBytes: MAX_BYTES, hosts: HOSTS, log: (l) => this.say(l) });
        if (sha !== asset.sha256) throw new Error('SHA256 校验失败');
        return { tag: r.tag, tmpDir, file };
      } catch (e) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        throw e;
      }
    });
    this.say(`[cosyee] 下载经由：${via}`);
    try {
      const exe = await this.unpack(rel.file, rel.tmpDir, platform);
      if (platform !== 'win32') fs.chmodSync(exe, 0o755);
      await beforeReplace?.();
      fs.mkdirSync(this.dir(), { recursive: true });
      const dest = this.binPath();
      const staged = `${dest}.new`;
      try {
        fs.copyFileSync(exe, staged);
        if (platform !== 'win32') fs.chmodSync(staged, 0o755);
        fs.renameSync(staged, dest);
      } catch (e) {
        try { fs.rmSync(staged, { force: true }); } catch { /* 保留原始安装错误 */ }
        throw e;
      }
      this.writeMeta({ version: rel.tag, latest: rel.tag, checkedAt: Date.now(), checkError: null, via });
      this.say(`[cosyee] 已安装 ${this.kind} ${rel.tag}`);
    } finally {
      fs.rmSync(rel.tmpDir, { recursive: true, force: true });
    }
  }

  private async unpack(file: string, tmpDir: string, platform: NodeJS.Platform): Promise<string> {
    const out = path.join(tmpDir, 'x');
    fs.mkdirSync(out);
    if (file.endsWith('.gz')) {
      const exe = path.join(out, this.kind);
      fs.writeFileSync(exe, zlib.gunzipSync(fs.readFileSync(file)));
      return exe;
    }
    if (platform === 'linux') await unzipLinux(file, out);
    else await extractArchive(file, out, undefined, (l) => this.say(l));
    const want = this.kind === 'xray' ? (platform === 'win32' ? 'xray.exe' : 'xray') : null;
    const exe = want ? findFile(out, want) : findMihomoExe(out);
    if (!exe) throw new Error('安装包里没有找到可执行文件');
    return exe;
  }
}

function findMihomoExe(dir: string): string | null {
  for (const n of fs.readdirSync(dir)) if (/^mihomo.*(\.exe)?$/i.test(n)) return path.join(dir, n);
  return null;
}

/** Linux 的 GNU tar 解不了 zip：优先 unzip，退回 bsdtar，再退回 python -m zipfile */
async function unzipLinux(file: string, out: string): Promise<void> {
  const tries: [string, string[]][] = [
    ['unzip', ['-o', '-q', file, '-d', out]],
    ['bsdtar', ['-xf', file, '-C', out]],
    ['python3', ['-m', 'zipfile', '-e', file, out]],
  ];
  const errs: string[] = [];
  for (const [cmd, args] of tries) {
    try {
      await new Promise<void>((resolve, reject) => execFile(cmd, args, { timeout: 120_000 }, (e) => (e ? reject(e) : resolve())));
      return;
    } catch (e) {
      errs.push(`${cmd}: ${(e as Error).message}`);
    }
  }
  throw new Error(`解压失败（需要 unzip、bsdtar 或 python3 之一）：${errs.join('；')}`);
}
