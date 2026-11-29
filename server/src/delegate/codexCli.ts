// OpenAI Codex CLI（codex）本体的版本检查、升级 / 安装、日志与常驻进程管理。
// 对标 agyCli.ts：版本缓存按路径 + stat 失效、超时、409 冲突、日志增量游标与脱敏、restart/dispose（公共部分在 cliCommon.ts）。
import type { CodexCliStatus } from '@cosyee/shared';
import { fetchJsonLimited, pickString } from '../components/common.js';
import {
  type CliCommandOpts,
  type CliCommandResult,
  type CliCommandRunner,
  type CliFileStat,
  CliManager,
  type CliPool,
  CliVersionProbe,
  customProgramError,
  defaultFindNpm,
  defaultStatFile,
  hasNewerRelease,
  officialScriptCommand,
  poolUsage,
  stopPool,
} from './cliCommon.js';
import { type CodexInfo, resolveCodexInfo } from './codex.js';
import { parseCodexVersion } from './codexProtocol.js';

export { defaultFindNpm } from './cliCommon.js';

/** npm 官方 latest tag（稳定版） */
export const CODEX_NPM_LATEST_URL = 'https://registry.npmjs.org/@openai/codex/latest';
/** 官方独立安装脚本地址（写死常量，绝不拼接外部输入） */
export const CODEX_INSTALL_PS1_URL = 'https://chatgpt.com/codex/install.ps1';
export const CODEX_INSTALL_SH_URL = 'https://chatgpt.com/codex/install.sh';

const VERSION_TIMEOUT_MS = 8_000;
const CHECK_TIMEOUT_MS = 15_000;
const MANIFEST_MAX_BYTES = 256 * 1024;

export type CodexCommandOpts = CliCommandOpts;
export type CodexCommandResult = CliCommandResult;
export type CodexCommandRunner = CliCommandRunner;
export type CodexCliPool = CliPool;

export interface CodexCliOptions {
  /** 常驻 app-server 进程池；不传则视为无常驻进程 */
  pool?: CodexCliPool;
  /** 定位 codex；默认 resolveCodexInfo */
  resolveCodex?: (env?: NodeJS.ProcessEnv) => CodexInfo | null;
  /** 环境变量；默认 () => process.env */
  env?: () => NodeJS.ProcessEnv;
  /** 读取文件元信息（判断二进制 mtime / size 是否变化）；默认 fs.statSync */
  statFile?: (filePath: string) => CliFileStat | null;
  /** 执行外部命令（--version / npm install / 官方安装脚本） */
  runCommand?: CodexCommandRunner;
  /** HTTP 请求（查 npm registry） */
  fetch?: typeof globalThis.fetch;
  /** 定位本机 npm 的绝对路径（未安装 codex 时有 npm 就优先用 npm 安装，更可预期）；默认查 PATH */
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

export class CodexCli extends CliManager<CodexCliStatus> {
  private readonly pool?: CodexCliPool;
  private readonly resolveCodexFn: (env?: NodeJS.ProcessEnv) => CodexInfo | null;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly findNpmFn: (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null;
  private readonly checkTimeoutMs: number;
  private readonly versions: CliVersionProbe;

  constructor(opts: CodexCliOptions = {}) {
    super(opts);
    this.pool = opts.pool;
    this.resolveCodexFn = opts.resolveCodex ?? resolveCodexInfo;
    this.fetchFn = opts.fetch ?? globalThis.fetch;
    this.findNpmFn = opts.findNpm ?? defaultFindNpm;
    this.checkTimeoutMs = opts.checkTimeoutMs ?? CHECK_TIMEOUT_MS;
    this.versions = new CliVersionProbe({
      statFile: opts.statFile ?? defaultStatFile,
      run: (execPath, signal) => this.runCmd(execPath, ['--version'], { env: this.envFn(), signal }),
      parse: parseCodexVersion,
      timeoutMs: opts.versionTimeoutMs ?? VERSION_TIMEOUT_MS,
    });
  }

  private isCustom(env: NodeJS.ProcessEnv, info?: CodexInfo | null): boolean {
    return info?.installKind === 'custom' || Boolean(env.COSYEE_CODEX?.trim());
  }

  /**
   * 同步返回已缓存的版本号（供 CodexBackend.availability 使用，不阻塞事件循环）。
   * 缓存缺失或二进制文件变更时返回 null，并在后台触发一次异步预读。
   */
  cachedVersion(): string | null {
    const info = this.resolveCodexFn(this.envFn());
    return info ? this.peekVersion(this.versions, info.execPath) : null;
  }

  /** 启动时后台预读一次版本（不抛错、不阻塞） */
  prefetchVersion(): void {
    if (this.disposed) return;
    const info = this.resolveCodexFn(this.envFn());
    if (info) this.readVersionInBackground(this.versions, info.execPath);
  }

  /** 读取当前状态（不访问网络） */
  async status(): Promise<CodexCliStatus> {
    const env = this.envFn();
    const info = this.resolveCodexFn(env);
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
      const data = await fetchJsonLimited(this.fetchFn, CODEX_NPM_LATEST_URL, {
        timeoutMs: this.checkTimeoutMs,
        maxBytes: MANIFEST_MAX_BYTES,
      });
      return pickString(data, 'version');
    });
  }

  /** 启动后台升级（已安装）或安装（未安装）；custom 或进行中抛 409 */
  async update(): Promise<CodexCliStatus> {
    const env = this.envFn();
    const info = this.resolveCodexFn(env);
    if (this.isCustom(env, info)) throw customProgramError('COSYEE_CODEX');
    this.assertNoRunningJob();

    const kind = info ? 'update' : 'install';
    return this.startJob(kind, kind === 'install' ? '开始安装 Codex CLI…' : '开始升级 Codex CLI…', env, async (job) => {
      // 升级：按当前 installKind 决定渠道；
      // 未安装：若本机已有 npm，优先走 npm install -g @openai/codex@latest（相比远程 curl/irm 脚本，npm 渠道路径固定、退出码与日志更可预期且跨平台一致）；无 npm 时回退官方安装脚本。
      const npmPath = this.findNpmFn(env, this.platform);
      const useNpm = info ? info.installKind === 'npm' : npmPath !== null;
      let command: { cmd: string; args: string[] };
      if (useNpm) {
        if (!npmPath) return '升级失败：Codex CLI 是通过 npm 安装的，但找不到 npm（请确认 Node.js 已安装且在 PATH 中）';
        command = { cmd: npmPath, args: ['install', '-g', '@openai/codex@latest'] };
      } else if (this.platform === 'win32') {
        command = {
          cmd: 'powershell.exe',
          args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `irm ${CODEX_INSTALL_PS1_URL} | iex`],
        };
      } else {
        command = { cmd: 'sh', args: ['-c', `curl -fsSL ${CODEX_INSTALL_SH_URL} | sh`] };
      }
      const failure = await job.exec(command.cmd, command.args);
      if (failure) return failure;

      // 成功后清理版本缓存并重新定位 / 读取版本
      this.versions.clear();
      const nextInfo = this.resolveCodexFn(this.envFn());
      if (!nextInfo) {
        return job.kind === 'install' ? '安装命令已完成，但未找到 codex 可执行文件' : '升级后未找到 codex 可执行文件';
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

  /** 回收常驻 codex app-server 进程；有执行中任务且未 force 时抛 409 RunningError */
  async restart(opts?: { force?: boolean }): Promise<CodexCliStatus> {
    stopPool(this.pool, Boolean(opts?.force));
    return this.status();
  }

  protected override abortReads(): void {
    this.versions.abort();
  }
}
