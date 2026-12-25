// DeepSeek Harness（dsh）本体的版本检查、安装 / 升级、日志与常驻进程管理。
// 对标 codebuddyCli.ts（公共部分在 cli/manager.ts 与 cli/command.ts）。差异：
// - 版本直接读包里的 package.json（dsh 是纯 node 包，不用起进程）；
// - dsh 目前只发预发布版（npm 的 latest tag 就是 0.2.2-rc.x），版本比较按 semver 预发布规则；
// - dsh 要求 Node.js >= 24.9，状态里带 nodeError 提示。
// 只走 npm 渠道（npm i -g @deepseek-ai/dsh@latest）；npm 用绝对路径启动（见 defaultFindNpm）。
import type { DshCliStatus } from '@cosyee/shared';
import { fetchJsonLimited, pickString } from '../components/common.js';
import { type CliCommandRunner, defaultFindNpm } from '../cli/command.js';
import { CliManager, type CliPool, customProgramError, poolUsage, stopPool } from '../cli/manager.js';
import { DSH_PACKAGE, type DshInfo, dshNodeError, readDshVersion, resetDshResolveCache, resolveDshInfo } from './dsh.js';

export const DSH_NPM_LATEST_URL = 'https://registry.npmjs.org/@deepseek-ai/dsh/latest';

const CHECK_TIMEOUT_MS = 15_000;
const MANIFEST_MAX_BYTES = 256 * 1024;

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function isDshVersion(v: string | null | undefined): v is string {
  return typeof v === 'string' && SEMVER_RE.test(v.trim());
}

/** semver 优先级比较（含预发布：1.0.0-rc.1 < 1.0.0；数字标识按数值比） */
export function compareDshVersion(a: string, b: string): number {
  const ma = SEMVER_RE.exec(a.trim());
  const mb = SEMVER_RE.exec(b.trim());
  if (!ma || !mb) return 0;
  for (let i = 1; i <= 3; i++) {
    const d = Number(ma[i]) - Number(mb[i]);
    if (d) return d > 0 ? 1 : -1;
  }
  const pa = ma[4];
  const pb = mb[4];
  if (!pa && !pb) return 0;
  if (!pa) return 1;
  if (!pb) return -1;
  const xa = pa.split('.');
  const xb = pb.split('.');
  for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
    const sa = xa[i];
    const sb = xb[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    const na = /^\d+$/.test(sa);
    const nb = /^\d+$/.test(sb);
    if (na && nb) {
      const d = Number(sa) - Number(sb);
      if (d) return d > 0 ? 1 : -1;
    } else if (na !== nb) {
      return na ? -1 : 1;
    } else if (sa !== sb) {
      return sa < sb ? -1 : 1;
    }
  }
  return 0;
}

export type DshCliPool = CliPool;

export interface DshCliOptions {
  pool?: DshCliPool;
  resolveDsh?: (env?: NodeJS.ProcessEnv) => DshInfo | null;
  readVersion?: (binJs: string) => string | null;
  nodeError?: (binJs: string, env: NodeJS.ProcessEnv) => string | null;
  env?: () => NodeJS.ProcessEnv;
  runCommand?: CliCommandRunner;
  fetch?: typeof globalThis.fetch;
  findNpm?: (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null;
  platform?: NodeJS.Platform;
  now?: () => number;
  checkTimeoutMs?: number;
  jobTimeoutMs?: number;
  logMaxLines?: number;
  onUpdated?: () => void;
  onChanged?: () => void;
}

export class DshCli extends CliManager<DshCliStatus> {
  private readonly pool?: DshCliPool;
  private readonly resolveFn: (env?: NodeJS.ProcessEnv) => DshInfo | null;
  private readonly readVersionFn: (binJs: string) => string | null;
  private readonly nodeErrorFn: (binJs: string, env: NodeJS.ProcessEnv) => string | null;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly findNpmFn: (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null;
  private readonly checkTimeoutMs: number;

  constructor(opts: DshCliOptions = {}) {
    super(opts);
    this.pool = opts.pool;
    this.resolveFn = opts.resolveDsh ?? resolveDshInfo;
    this.readVersionFn = opts.readVersion ?? readDshVersion;
    this.nodeErrorFn = opts.nodeError ?? dshNodeError;
    this.fetchFn = opts.fetch ?? globalThis.fetch;
    this.findNpmFn = opts.findNpm ?? defaultFindNpm;
    this.checkTimeoutMs = opts.checkTimeoutMs ?? CHECK_TIMEOUT_MS;
  }

  private isCustom(env: NodeJS.ProcessEnv, info?: DshInfo | null): boolean {
    return info?.installKind === 'custom' || Boolean(env.COSYEE_DSH?.trim());
  }

  /** 同步读本机版本（读 package.json，不起进程） */
  cachedVersion(): string | null {
    const info = this.resolveFn(this.envFn());
    return info ? this.readVersionFn(info.binJs) : null;
  }

  /** dsh 目前只发预发布版，最新版允许带预发布后缀 */
  protected override isValidLatest(v: string): boolean {
    return isDshVersion(v);
  }

  async status(): Promise<DshCliStatus> {
    const env = this.envFn();
    const info = this.resolveFn(env);
    const installed = info !== null;
    const version = info ? this.readVersionFn(info.binJs) : null;
    const updateAvailable = Boolean(installed && version && this.latest && compareDshVersion(this.latest, version) > 0);
    const { processes, busy } = poolUsage(this.pool);
    let nodeError: string | null = null;
    if (info) {
      try {
        nodeError = this.nodeErrorFn(info.binJs, env);
      } catch {
        nodeError = null;
      }
    }
    return {
      installed,
      custom: this.isCustom(env, info),
      ...(info ? { installKind: info.installKind } : {}),
      version,
      latest: this.latest,
      updateAvailable,
      checkedAt: this.checkedAt,
      checkError: this.checkError,
      nodeError,
      processes,
      busy,
      job: this.jobSnapshot(),
    };
  }

  /** 查 npm 上 latest tag 的版本 */
  protected doCheck(): Promise<void> {
    return this.checkNpmLatest(async () => {
      const data = await fetchJsonLimited(this.fetchFn, DSH_NPM_LATEST_URL, { timeoutMs: this.checkTimeoutMs, maxBytes: MANIFEST_MAX_BYTES });
      return pickString(data, 'version');
    });
  }

  /** 启动后台升级（已安装）或安装（未安装）；custom 或进行中抛 409 */
  async update(): Promise<DshCliStatus> {
    const env = this.envFn();
    const info = this.resolveFn(env);
    if (this.isCustom(env, info)) throw customProgramError('COSYEE_DSH');
    this.assertNoRunningJob();
    const kind = info ? 'update' : 'install';
    return this.startJob(kind, kind === 'install' ? '开始安装 DeepSeek Harness…' : '开始升级 DeepSeek Harness…', env, async (job) => {
      const npmPath = this.findNpmFn(env, this.platform);
      if (!npmPath) return `${job.verb}失败：找不到 npm（DeepSeek Harness 通过 npm 安装，请先安装 Node.js 24.9 以上）`;
      const failure = await job.exec(npmPath, ['install', '-g', `${DSH_PACKAGE}@latest`]);
      if (failure) return failure;
      resetDshResolveCache();
      const next = this.resolveFn(this.envFn());
      if (!next) return job.kind === 'install' ? '安装命令已完成，但未找到 dsh' : '升级后未找到 dsh';
      const ver = this.readVersionFn(next.binJs);
      this.appendLog(ver ? `完成，当前版本：${ver}` : '完成');
      const nodeErr = this.nodeErrorFn(next.binJs, this.envFn());
      if (nodeErr) this.appendLog(`注意：${nodeErr}`);
      return () => {
        // 回收空闲常驻进程（新版本下次起进程生效），执行中的任务不打断
        this.pool?.retireAll();
        this.runUpdatedHook();
      };
    });
  }

  /** 回收常驻 dsh 进程；有执行中任务且未 force 时抛 409 RunningError */
  async restart(opts?: { force?: boolean }): Promise<DshCliStatus> {
    stopPool(this.pool, Boolean(opts?.force));
    return this.status();
  }
}
