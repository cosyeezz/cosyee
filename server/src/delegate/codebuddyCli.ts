// 腾讯 CodeBuddy Code CLI（codebuddy）本体的版本检查、升级 / 安装、日志与常驻进程管理。
// 对标 codexCli.ts：版本缓存按路径 + stat 失效、超时、409 冲突、日志增量游标与脱敏、restart/dispose（公共部分在 cli/manager.ts 与 cli/command.ts）。
// 只走 npm 渠道（npm i -g @tencent-ai/codebuddy-code@latest）；npm 用绝对路径启动（见 defaultFindNpm）。
import type { CodeBuddyCliStatus } from '@cosyee/shared';
import { withGatewayDomainEnv } from '../proxy/env.js';
import { fetchJsonLimited, pickString } from '../components/common.js';
import {
  type CliCommandOpts,
  type CliCommandResult,
  type CliCommandRunner,
  type CliFileStat,
  defaultFindNpm,
  defaultStatFile,
  hasNewerRelease,
} from '../cli/command.js';
import {
  CliManager,
  type CliPool,
  CliVersionProbe,
  customProgramError,
  poolUsage,
  stopPool,
} from '../cli/manager.js';
import { CODEBUDDY_PKG, type CodeBuddyInfo, codebuddyNpmPrefix, codebuddySpawnSpec, parseCodeBuddyVersion, resolveCodeBuddyInfo } from './codebuddy.js';

/** npm 官方 latest tag（稳定版） */
export const CODEBUDDY_NPM_LATEST_URL = 'https://registry.npmjs.org/@tencent-ai/codebuddy-code/latest';

const VERSION_TIMEOUT_MS = 8_000;
const CHECK_TIMEOUT_MS = 15_000;
const MANIFEST_MAX_BYTES = 256 * 1024;

export type CodeBuddyCommandOpts = CliCommandOpts;
export type CodeBuddyCommandResult = CliCommandResult;
export type CodeBuddyCommandRunner = CliCommandRunner;
export type CodeBuddyCliPool = CliPool;

export interface CodeBuddyCliOptions {
  /** 常驻 codebuddy --acp 进程池；不传则视为无常驻进程 */
  pool?: CodeBuddyCliPool;
  /** 定位 codebuddy；默认 resolveCodeBuddyInfo */
  resolveCodeBuddy?: (env?: NodeJS.ProcessEnv) => CodeBuddyInfo | null;
  /** 环境变量；默认 () => process.env */
  env?: () => NodeJS.ProcessEnv;
  /** 读取文件元信息（判断二进制 mtime / size 是否变化）；默认 fs.statSync */
  statFile?: (filePath: string) => CliFileStat | null;
  /** 执行外部命令（--version / npm install） */
  runCommand?: CodeBuddyCommandRunner;
  /** HTTP 请求（查 npm registry） */
  fetch?: typeof globalThis.fetch;
  /** 定位本机 npm 的绝对路径；默认查 PATH */
  findNpm?: (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null;
  /** 系统平台（测试可注入） */
  platform?: NodeJS.Platform;
  /** 时钟（测试可注入） */
  now?: () => number;
  /** 读取版本超时（ms），默认 8000 */
  versionTimeoutMs?: number;
  /** 检查最新版超时（ms），默认 15000 */
  checkTimeoutMs?: number;
  /** 安装 / 升级总超时（ms），默认 10 分钟 */
  jobTimeoutMs?: number;
  /** 日志缓冲区最大行数，默认 2000 */
  logMaxLines?: number;
  /** 安装 / 升级成功后的钩子（用于调用 backend.clearIncompatible() 等） */
  onUpdated?: () => void;
  /** 状态变化回调（安装 / 升级开始或结束时触发） */
  onChanged?: () => void;
}

export class CodeBuddyCli extends CliManager<CodeBuddyCliStatus> {
  private readonly pool?: CodeBuddyCliPool;
  private readonly resolveFn: (env?: NodeJS.ProcessEnv) => CodeBuddyInfo | null;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly findNpmFn: (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null;
  private readonly checkTimeoutMs: number;
  private readonly versions: CliVersionProbe;

  constructor(opts: CodeBuddyCliOptions = {}) {
    super(opts);
    this.pool = opts.pool;
    this.resolveFn = opts.resolveCodeBuddy ?? resolveCodeBuddyInfo;
    this.fetchFn = opts.fetch ?? globalThis.fetch;
    this.findNpmFn = opts.findNpm ?? defaultFindNpm;
    this.checkTimeoutMs = opts.checkTimeoutMs ?? CHECK_TIMEOUT_MS;
    this.versions = new CliVersionProbe({
      statFile: opts.statFile ?? defaultStatFile,
      run: (execPath, signal) => {
        // npm 包入口是 node 脚本：用 node 直接跑
        const spec = codebuddySpawnSpec(execPath, ['--version']);
        return this.runCmd(spec.command, spec.args, { env: withGatewayDomainEnv({ ...this.envFn() }), signal, versionBackend: 'codebuddy' });
      },
      parse: parseCodeBuddyVersion,
      timeoutMs: opts.versionTimeoutMs ?? VERSION_TIMEOUT_MS,
    });
  }

  private isCustom(env: NodeJS.ProcessEnv, info?: CodeBuddyInfo | null): boolean {
    return info?.installKind === 'custom' || Boolean(env.COSYEE_CODEBUDDY?.trim());
  }

  /**
   * 同步返回已缓存的版本号（供 availability 使用，不阻塞事件循环）。
   * 缓存缺失或二进制文件变更时返回 null，并在后台触发一次异步预读。
   */
  cachedVersion(): string | null {
    const info = this.resolveFn(this.envFn());
    return info ? this.peekVersion(this.versions, info.execPath) : null;
  }

  /** 启动时后台预读一次版本（不抛错、不阻塞） */
  prefetchVersion(): void {
    if (this.disposed) return;
    const info = this.resolveFn(this.envFn());
    if (info) this.readVersionInBackground(this.versions, info.execPath);
  }

  /** 读取当前状态（不访问网络） */
  async status(): Promise<CodeBuddyCliStatus> {
    const env = this.envFn();
    const info = this.resolveFn(env);
    const custom = this.isCustom(env, info);
    const installed = info !== null;
    const version = info ? await this.versions.read(info.execPath) : null;
    const updateAvailable = installed && hasNewerRelease(version, this.latest);
    const { processes, busy } = poolUsage(this.pool);
    return {
      installed,
      custom,
      ...(info ? { installKind: info.installKind } : {}),
      version,
      latest: this.latest,
      updateAvailable,
      checkedAt: this.checkedAt,
      checkError: this.checkError,
      processes,
      busy,
      job: this.jobSnapshot(),
    };
  }

  /** 查询 npm registry 上的最新稳定版（只接受 x.y.z，排除 alpha / beta 等预发布 tag） */
  protected doCheck(): Promise<void> {
    return this.checkNpmLatest(async () => {
      const data = await fetchJsonLimited(this.fetchFn, CODEBUDDY_NPM_LATEST_URL, {
        timeoutMs: this.checkTimeoutMs,
        maxBytes: MANIFEST_MAX_BYTES,
      });
      return pickString(data, 'version');
    });
  }

  /** 启动后台升级（已安装）或安装（未安装）；custom 或进行中抛 409 */
  async update(): Promise<CodeBuddyCliStatus> {
    const env = this.envFn();
    const info = this.resolveFn(env);
    if (this.isCustom(env, info)) throw customProgramError('COSYEE_CODEBUDDY');
    this.assertNoRunningJob();

    const kind = info ? 'update' : 'install';
    return this.startJob(kind, kind === 'install' ? '开始安装 CodeBuddy Code…' : '开始升级 CodeBuddy Code…', env, async (job) => {
      // 只走 npm：CodeBuddy Code 官方发布渠道就是 npm 包；独立安装（非 npm）的不自动升级
      if (info && info.installKind !== 'npm') return '升级失败：CodeBuddy Code 不是通过 npm 安装的，请用原来的安装方式升级';
      const npmPath = this.findNpmFn(env, this.platform);
      if (!npmPath) return `${job.verb}失败：找不到 npm（CodeBuddy Code 通过 npm 安装，请先安装 Node.js）`;
      // 已安装的按它所在的前缀升级，避免装进 npm 默认前缀而旧版本原地不动
      const prefix = info ? codebuddyNpmPrefix(info.execPath) : null;
      const failure = await job.exec(npmPath, ['install', '-g', ...(prefix ? ['--prefix', prefix] : []), `${CODEBUDDY_PKG}@latest`]);
      if (failure) return failure;

      // 成功后清理版本缓存并重新定位 / 读取版本
      this.versions.clear();
      const nextInfo = this.resolveFn(this.envFn());
      if (!nextInfo) {
        return job.kind === 'install' ? '安装命令已完成，但未找到 codebuddy 可执行文件' : '升级后未找到 codebuddy 可执行文件';
      }
      const nextVer = await this.versions.read(nextInfo.execPath, true);
      this.appendLog(nextVer ? `完成，当前版本：${nextVer}` : '完成');
      return () => {
        // 回收空闲常驻进程，清除协议不兼容标记，执行中的任务不打断
        this.pool?.retireAll();
        this.runUpdatedHook();
      };
    });
  }

  /** 回收常驻 codebuddy --acp 进程；有执行中任务且未 force 时抛 409 RunningError */
  async restart(opts?: { force?: boolean }): Promise<CodeBuddyCliStatus> {
    stopPool(this.pool, Boolean(opts?.force));
    return this.status();
  }

  protected override abortReads(): void {
    this.versions.abort();
  }
}
