// Pi（@earendil-works/pi-coding-agent）本体的版本检查、安装 / 升级与日志。
// 对标 codexCli.ts：版本号直接读包里的 package.json（不起进程）；安装 / 升级只走 npm（用 npm 的绝对路径启动）。
// Pi 每次委派一个短进程，没有常驻池：升级不需要回收进程，执行中的委派继续用旧文件跑完。
import type { PiCliStatus } from '@cosyee/shared';
import { fetchJsonLimited, pickString } from '../components/common.js';
import { HttpError } from '../workspaces.js';
import { type CliCommandRunner, CliManager, customProgramError, defaultFindNpm, hasNewerRelease } from './cliCommon.js';
import { PI_PACKAGE, probePiVersion, resolvePiInfo, type PiInfo } from './pi.js';

export const PI_NPM_LATEST_URL = `https://registry.npmjs.org/${PI_PACKAGE}/latest`;

const CHECK_TIMEOUT_MS = 15_000;
const MANIFEST_MAX_BYTES = 256 * 1024;

export interface PiCliOptions {
  resolvePi?: (env?: NodeJS.ProcessEnv) => PiInfo | null;
  env?: () => NodeJS.ProcessEnv;
  runCommand?: CliCommandRunner;
  fetch?: typeof globalThis.fetch;
  findNpm?: (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null;
  /** 读版本号；默认读 package.json，读不到跑 --version */
  version?: (info: PiInfo, env: NodeJS.ProcessEnv) => string | null;
  /** 正在执行的委派进程数 */
  processes?: () => number;
  platform?: NodeJS.Platform;
  now?: () => number;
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
  private readonly versionFn: (info: PiInfo, env: NodeJS.ProcessEnv) => string | null;
  private readonly processesFn: () => number;
  private readonly checkTimeoutMs: number;

  constructor(o: PiCliOptions = {}) {
    super(o);
    this.resolveFn = o.resolvePi ?? ((env) => resolvePiInfo(env));
    this.fetchFn = o.fetch ?? globalThis.fetch;
    this.findNpmFn = o.findNpm ?? defaultFindNpm;
    this.versionFn = o.version ?? ((info, env) => probePiVersion(info, env));
    this.processesFn = o.processes ?? (() => 0);
    this.checkTimeoutMs = o.checkTimeoutMs ?? CHECK_TIMEOUT_MS;
  }

  private isCustom(env: NodeJS.ProcessEnv, info: PiInfo | null): boolean {
    return info?.installKind === 'custom' || Boolean(env.COSYEE_PI?.trim());
  }

  async status(): Promise<PiCliStatus> {
    const env = this.envFn();
    const info = this.resolveFn(env);
    const version = info ? this.versionFn(info, env) : null;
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
      const next = this.resolveFn(this.envFn());
      if (!next) return job.kind === 'install' ? '安装命令已完成，但没找到 pi' : '升级后没找到 pi';
      const v = this.versionFn(next, this.envFn());
      this.appendLog(v ? `完成，当前版本：${v}` : '完成');
      return () => this.runUpdatedHook();
    });
  }
}
