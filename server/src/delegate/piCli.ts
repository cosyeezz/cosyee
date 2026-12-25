// Pi（@earendil-works/pi-coding-agent）本体的版本检查、安装 / 升级与日志。
// 对标 codexCli.ts：版本号直接读包里的 package.json（不起进程）；安装 / 升级只走 npm（用 npm 的绝对路径启动）。
// Pi 每次委派一个短进程，没有常驻池：升级不需要回收进程，执行中的委派继续用旧文件跑完。
import type { PiCliStatus } from '@cosyee/shared';
import { fetchJsonLimited, pickString } from '../components/common.js';
import { HttpError } from '../workspaces.js';
import {
  type CliCommandRunner,
  type CliFileStat,
  defaultFindNpm,
  defaultStatFile,
  hasNewerRelease,
} from '../cli/command.js';
import {
  CliManager,
  CliVersionProbe,
  customProgramError,
} from '../cli/manager.js';
import { PI_PACKAGE, piPackageVersion, piSpawnSpec, resolvePiInfo, type PiInfo } from './pi.js';

export const PI_NPM_LATEST_URL = `https://registry.npmjs.org/${PI_PACKAGE}/latest`;

const VERSION_TIMEOUT_MS = 8_000;
const CHECK_TIMEOUT_MS = 15_000;
const MANIFEST_MAX_BYTES = 256 * 1024;

function parsePiVersion(out: string): string | null {
  const m = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(out);
  return m ? m[1]! : null;
}

export interface PiCliOptions {
  resolvePi?: (env?: NodeJS.ProcessEnv) => PiInfo | null;
  env?: () => NodeJS.ProcessEnv;
  statFile?: (filePath: string) => CliFileStat | null;
  runCommand?: CliCommandRunner;
  fetch?: typeof globalThis.fetch;
  findNpm?: (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null;
  /** 读版本号；默认读 package.json，读不到异步跑 --version 并按 path+mtime+size 缓存 */
  version?: (info: PiInfo, env: NodeJS.ProcessEnv) => string | null;
  /** 正在执行的委派进程数 */
  processes?: () => number;
  platform?: NodeJS.Platform;
  now?: () => number;
  versionTimeoutMs?: number;
  checkTimeoutMs?: number;
  jobTimeoutMs?: number;
  logMaxLines?: number;
  /** 安装 / 升级成功后（丢模型缓存等） */
  onUpdated?: () => void;
  onChanged?: () => void;
}

export class PiCli extends CliManager<PiCliStatus> {
  private readonly resolveFn: (env?: NodeJS.ProcessEnv) => PiInfo | null;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly findNpmFn: (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null;
  private readonly customVersionFn?: (info: PiInfo, env: NodeJS.ProcessEnv) => string | null;
  private readonly versions: CliVersionProbe;
  private readonly processesFn: () => number;
  private readonly checkTimeoutMs: number;
  private lastInfo: PiInfo | null = null;

  constructor(o: PiCliOptions = {}) {
    super(o);
    this.resolveFn = o.resolvePi ?? ((env) => resolvePiInfo(env));
    this.fetchFn = o.fetch ?? globalThis.fetch;
    this.findNpmFn = o.findNpm ?? defaultFindNpm;
    this.customVersionFn = o.version;
    this.processesFn = o.processes ?? (() => 0);
    this.checkTimeoutMs = o.checkTimeoutMs ?? CHECK_TIMEOUT_MS;
    this.versions = new CliVersionProbe({
      statFile: o.statFile ?? defaultStatFile,
      run: (execPath, signal) => {
        const info = this.lastInfo && (this.lastInfo.cliJs ?? this.lastInfo.rawPath) === execPath
          ? this.lastInfo
          : { rawPath: execPath, cliJs: null, pkgRoot: null, installKind: 'other' as const };
        const spec = piSpawnSpec(info, ['--version']);
        return this.runCmd(spec.command, spec.args, { env: this.envFn(), signal });
      },
      parse: parsePiVersion,
      timeoutMs: o.versionTimeoutMs ?? VERSION_TIMEOUT_MS,
    });
  }

  private async readVersion(info: PiInfo, env: NodeJS.ProcessEnv, force = false): Promise<string | null> {
    if (this.customVersionFn) return this.customVersionFn(info, env);
    const fromPkg = piPackageVersion(info.pkgRoot);
    if (fromPkg) return fromPkg;
    this.lastInfo = info;
    return this.versions.read(info.cliJs ?? info.rawPath, force);
  }

  private isCustom(env: NodeJS.ProcessEnv, info: PiInfo | null): boolean {
    return info?.installKind === 'custom' || Boolean(env.COSYEE_PI?.trim());
  }

  async status(): Promise<PiCliStatus> {
    const env = this.envFn();
    const info = this.resolveFn(env);
    const version = info ? await this.readVersion(info, env) : null;
    const updateAvailable = info !== null && hasNewerRelease(version, this.latest);
    const n = this.processesFn();
    return {
      installed: info !== null,
      custom: this.isCustom(env, info),
      ...(info ? { installKind: info.installKind } : {}),
      version,
      latest: this.latest,
      updateAvailable,
      checkedAt: this.checkedAt,
      checkError: this.checkError,
      processes: n,
      busy: n,
      job: this.jobSnapshot(),
    };
  }

  protected doCheck(): Promise<void> {
    return this.checkNpmLatest(async () => {
      const data = await fetchJsonLimited(this.fetchFn, PI_NPM_LATEST_URL, { timeoutMs: this.checkTimeoutMs, maxBytes: MANIFEST_MAX_BYTES });
      return pickString(data, 'version');
    });
  }

  /** 后台安装（没装）/ 升级（已装）；自定义路径、非 npm 安装或进行中抛 409 */
  async update(): Promise<PiCliStatus> {
    const env = this.envFn();
    const info = this.resolveFn(env);
    if (this.isCustom(env, info)) throw customProgramError('COSYEE_PI');
    if (info && info.installKind !== 'npm') throw new HttpError(409, '本机的 pi 不是通过 npm 安装的，请用原来的方式升级');
    this.assertNoRunningJob();
    const kind = info ? 'update' : 'install';
    return this.startJob(kind, kind === 'install' ? '开始安装 Pi…' : '开始升级 Pi…', env, async (job) => {
      const npm = this.findNpmFn(env, this.platform);
      if (!npm) return `${job.verb}失败：找不到 npm（请确认 Node.js 已安装且在 PATH 中）`;
      const failure = await job.exec(npm, ['install', '-g', `${PI_PACKAGE}@latest`]);
      if (failure) return failure;
      this.versions.clear();
      const next = this.resolveFn(this.envFn());
      if (!next) return job.kind === 'install' ? '安装命令已完成，但没找到 pi' : '升级后没找到 pi';
      const v = await this.readVersion(next, this.envFn(), true);
      this.appendLog(v ? `完成，当前版本：${v}` : '完成');
      return () => this.runUpdatedHook();
    });
  }

  override dispose(): void {
    this.versions.abort();
    super.dispose();
  }
}
