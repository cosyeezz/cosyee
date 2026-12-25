// Claude CLI 无头委派后端：每次调用起一个 `claude -p --output-format stream-json --verbose` 子进程，
// 使用子代理账号的独立配置空间（CLAUDE_CONFIG_DIR 指向子代理空间，API / Kiro 环境变量仍从主代理账号目录读取，
// 登录凭据经 CLAUDE_SECURESTORAGE_CONFIG_DIR 与主代理账号共用），
// 禁用 Agent 工具防止递归委派，并把 stream-json 事件翻译成 ACP session/update 形状。
import { proxyPending, waitProxyReady, assertProxyReady } from '../proxy/runtime.js';
import { redactSecrets } from './jsonRpc.js';
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { scheduler } from '../scheduler/index.js';
import {
  EFFORTS,
  hasModelMapping,
  PRIMARY_MODELS,
  tunedDenyList,
  type CliModel,
  type DelegateEffort,
  type DelegateModelList,
  type Effort,
  type LedgerAccountKind,
  type SubagentAvailability,
} from '@cosyee/shared';
import { type ApiConfig, readApiConfig } from '../accounts/api-config.js';
import { isIsolatedDir } from '../accounts/isolated.js';
import { DEFAULT_ID } from '../accounts/index.js';
import { apiFlagEnv, claudeEnv, credStorageDirFor, findClaude, killTree, removePrivateSettings, spawnSpec, writePrivateSettings, watchProxyChild } from '../claude/bin.js';
import { delegateEnv, delegateMeta, isBackendDirect, PROXY_VARS } from '../proxy/env.js';
import { formatSpawnCmd, recordChild } from '../childRegistry.js';
import { captureClaudeGeneration, recordClaudeRateLimitEvent } from '../ledger/collect/claudeSnapshots.js';
import { LineSplitter, parseLine } from '../transcript.js';
import {
  BackendError,
  stripInheritedIdentity,
  taskIdentityEnv,
  type BackendCompactOptions,
  type BackendCompactResult,
  type BackendResult,
  type BackendRunOptions,
  type DelegateBackend,
} from './backend.js';
import { safePush } from './usage/index.js';
import { getDelegateTuning } from './tuning.js';
import { NATIVE_SUBAGENT_TOOLS } from './mcp.js';
import { browserCallerEnv } from '../browser/caller.js';
import { ClaudeUsageAdapter } from './usage/claudeUsage.js';
import {
  type CompactBoundaryInfo,
  parseCompactBoundary,
  extractCompactUsage,
  ClaudeStreamTranslator,
  isAuthRetry,
  resolveClaudeDelegateParams,
  CLAUDE_DELEGATE_DISALLOWED_TOOLS,
  claudeNativeCompactWindow,
  mappedDelegateModels,
  mapDefaultModel,
  cachedMappedDelegateModels,
  kiroModelCheck,
  type SubagentAccountContext,
  type ClaudeBackendOptions,
} from './parse/claude.js';

const isWin = process.platform === 'win32';
const STDERR_TAIL_BYTES = 4 * 1024;

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function formatCompactBoundaryNotice(cb: CompactBoundaryInfo): string {
  const kind = cb.trigger === 'manual' ? '上下文压缩完成' : '触发了 Claude 原生自动压缩';
  if (cb.before !== undefined && cb.after !== undefined) return `${kind}（${cb.before} → ${cb.after} tokens）`;
  if (cb.before !== undefined) return `${kind}（压缩前 ${cb.before} tokens）`;
  return kind;
}

/** 构造无头 claude 委派子进程的命令行参数（不含可执行文件；prompt 经 stdin 写入） */
export function buildClaudeDelegateArgs(
  o: Pick<BackendRunOptions, 'sessionId' | 'systemPrompt' | 'defaults' | 'effort' | 'tools' | 'disallowedTools'>,
  claudePath: string,
  settingsFile?: string | null,
  opts?: { allowSlashCommands?: boolean },
): string[] {
  const disallowed: string[] = [...NATIVE_SUBAGENT_TOOLS];
  for (const t of tunedDenyList(CLAUDE_DELEGATE_DISALLOWED_TOOLS, 'claude', getDelegateTuning())) if (!disallowed.includes(t)) disallowed.push(t);
  if (o.disallowedTools?.length) {
    for (const t of o.disallowedTools) {
      const name = t.trim();
      if (name && !disallowed.includes(name)) disallowed.push(name);
    }
  }
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    ...(opts?.allowSlashCommands ? [] : ['--disable-slash-commands']),
    // 只读项目级设置与 CLAUDE.md（project / local），不读用户级 CLAUDE.md、hooks、插件、输出风格；--settings 文件照常生效
    '--setting-sources', 'project,local',
    // 禁止递归委派、原生子代理 / Agent Teams 与委派不会调用的噪声工具（以及智能体 frontmatter 禁用的工具）；子进程也不注册 cosyee MCP
    '--disallowedTools', disallowed.join(','),
  ];
  // --tools 只管内置工具：MCP 工具名（mcp__*）不传，带规则的写法（如 Bash(git:*)）取工具名；
  // frontmatter 写了 tools: 但为空时视为没写，免得把内置工具全部关掉
  const rawTools = (o.tools ?? []).map((t) => t.trim()).filter(Boolean);
  if (rawTools.length && !rawTools.includes('*')) {
    const allowed = [...new Set(rawTools.filter((t) => !t.startsWith('mcp__')).map((t) => t.replace(/\(.*$/, '').trim()).filter(Boolean))];
    args.push('--tools', allowed.join(','));
  }
  // 子代理一律不做工具权限拦截：只读（计划模式 / Explore / Plan）只靠提示词约束
  args.push('--allow-dangerously-skip-permissions', '--permission-mode', 'bypassPermissions');
  const { model, effort } = resolveClaudeDelegateParams(o);
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (o.systemPrompt) {
    // 续聊也要带：--resume 不会沿用上次进程的追加提示词；Windows 下 .cmd/.bat 经 cmd.exe 转发，换行会截断命令行
    const sp = isWin && /\.(cmd|bat)$/i.test(claudePath) ? o.systemPrompt.replace(/[\r\n]+/g, ' ') : o.systemPrompt;
    args.push('--append-system-prompt', sp);
  }
  if (settingsFile) args.push('--settings', settingsFile);
  if (o.sessionId) args.push('--resume', o.sessionId);
  return args;
}

/** 构造 /compact 进程的命令行参数：复用 buildClaudeDelegateArgs，仅去掉 --disable-slash-commands */
export function buildClaudeCompactArgs(sessionId: string, claudePath: string, settingsFile?: string | null): string[] {
  return buildClaudeDelegateArgs({ sessionId }, claudePath, settingsFile, { allowSlashCommands: true });
}

const DEFAULT_EXIT_GRACE_MS = 5000;

export class ClaudeBackend implements DelegateBackend {
  readonly id = 'claude';
  readonly label = 'Claude';
  private readonly fixedPath: string | null | undefined;
  private readonly resolveFn: () => string | null;
  private readonly subagentAccountIdFn?: () => string;
  private readonly isLoggedInFn?: () => boolean;
  private readonly isAccountLoggedInFn?: (accountId: string) => boolean | null;
  private readonly prepareAccountFn?: ClaudeBackendOptions['prepareAccount'];
  private readonly finishAccountFn?: ClaudeBackendOptions['finishAccount'];
  private readonly resolveAccountFn?: ClaudeBackendOptions['resolveAccount'];
  private readonly apiConfigForFn?: ClaudeBackendOptions['apiConfigFor'];
  private readonly claudeGeneration?: ClaudeBackendOptions['claudeGeneration'];
  private readonly cliModelListFn?: ClaudeBackendOptions['cliModelList'];
  private readonly accountLabelFn?: ClaudeBackendOptions['accountLabel'];
  private readonly spawnFn: typeof nodeSpawn;
  private readonly killFn: (pid: number) => void;
  private readonly exitGraceMs: number;
  private readonly idleOutputMs: number;
  private readonly toolIdleMs: number;
  /** 按账号 id 统计当前运行中的无头 Claude 子代理进程数 */
  private readonly activeByAccount = new Map<string, number>();
  private readonly activeAborters = new Map<string, Set<() => void>>();

  constructor(opts: ClaudeBackendOptions = {}) {
    this.fixedPath = opts.claudePath;
    this.resolveFn = opts.resolve ?? findClaude;
    this.subagentAccountIdFn = opts.subagentAccountId;
    this.isLoggedInFn = opts.isLoggedIn;
    this.isAccountLoggedInFn = opts.isAccountLoggedIn;
    this.prepareAccountFn = opts.prepareAccount;
    this.finishAccountFn = opts.finishAccount;
    this.resolveAccountFn = opts.resolveAccount;
    this.apiConfigForFn = opts.apiConfigFor;
    this.claudeGeneration = opts.claudeGeneration;
    this.cliModelListFn = opts.cliModelList;
    this.accountLabelFn = opts.accountLabel;
    this.spawnFn = opts.spawn ?? nodeSpawn;
    this.killFn = opts.kill ?? killTree;
    this.exitGraceMs = opts.exitGraceMs ?? DEFAULT_EXIT_GRACE_MS;
    this.idleOutputMs = opts.idleOutputMs ?? 10 * 60_000;
    this.toolIdleMs = opts.toolIdleMs ?? 30 * 60_000;
  }

  private getPath(): string | null {
    if (this.fixedPath !== undefined) return this.fixedPath;
    return this.resolveFn();
  }

  private pickAccount(
    o: Pick<BackendRunOptions, 'sessionId' | 'accountId' | 'routeAccountId' | 'account'>,
  ): SubagentAccountContext {
    const isResume = !!(o.sessionId && o.accountId);
    const targetId = isResume ? o.accountId! : (o.routeAccountId ?? this.subagentAccountIdFn?.() ?? o.account?.id ?? DEFAULT_ID);
    const rejectIsolated = (ctx: SubagentAccountContext): SubagentAccountContext => {
      if (isIsolatedDir(ctx.dir, 'claude') || isIsolatedDir(ctx.mainDir, 'claude')) {
        throw new BackendError('这个账号只能在虚拟机里使用', o.sessionId, ctx.id);
      }
      return ctx;
    };

    if (this.prepareAccountFn) {
      let prepared: SubagentAccountContext | null;
      try {
        prepared = this.prepareAccountFn(targetId);
      } catch (e) {
        throw new BackendError(errMsg(e), o.sessionId, targetId);
      }
      if (!prepared) {
        throw new BackendError(
          isResume ? '创建这个委派会话的账号已移除，请新建委派' : '子代理账号不存在，请在子代理设置里重新选择',
          o.sessionId,
          targetId,
        );
      }
      return rejectIsolated(prepared);
    }

    if (isResume) {
      if (o.account && o.account.id === targetId) return rejectIsolated({ id: o.account.id, dir: o.account.dir, mainDir: o.account.dir });
      if (this.resolveAccountFn) {
        const found = this.resolveAccountFn(targetId);
        if (!found) throw new BackendError('创建这个委派会话的账号已移除，请新建委派', o.sessionId, targetId);
        return rejectIsolated({ id: found.id, dir: found.dir, mainDir: found.dir });
      }
      if (targetId === DEFAULT_ID) return { id: DEFAULT_ID, dir: null, mainDir: null };
      throw new BackendError('创建这个委派会话的账号已移除，请新建委派', o.sessionId, targetId);
    }
    if (o.routeAccountId !== undefined && o.routeAccountId !== o.account?.id) {
      const found = this.resolveAccountFn?.(o.routeAccountId) ?? (o.routeAccountId === DEFAULT_ID ? { id: DEFAULT_ID, dir: null } : null);
      if (!found) throw new BackendError('子代理账号不存在，请在子代理设置里重新选择', undefined, o.routeAccountId);
      return rejectIsolated({ id: found.id, dir: found.dir, mainDir: found.dir });
    }
    const base = o.account ?? { id: DEFAULT_ID, dir: null };
    return rejectIsolated({ id: base.id, dir: base.dir, mainDir: base.dir });
  }

  accountAvailability(accountId: string): SubagentAvailability {
    if (this.getPath() === null) return { ok: false, reason: '未安装 Claude CLI' };
    const logged = this.isAccountLoggedInFn?.(accountId);
    if (logged === null) return { ok: false, reason: 'Claude 账号已移除' };
    if (logged === false) return { ok: false, reason: 'Claude 账号未登录' };
    return { ok: true };
  }

  availability(): SubagentAvailability {
    if (this.getPath() === null) return { ok: false, reason: '未安装 Claude CLI' };
    if (this.isLoggedInFn && !this.isLoggedInFn()) return { ok: false, reason: 'Claude 子代理账号未登录' };
    return { ok: true };
  }

  available(): boolean {
    return this.availability().ok;
  }

  /** 当前运行中的 Claude 委派子进程数（传 accountId 时仅统计该账号，不传返回总数） */
  runningCount(accountId?: string): number {
    if (accountId !== undefined) return this.activeByAccount.get(accountId) ?? 0;
    let total = 0;
    for (const n of this.activeByAccount.values()) total += n;
    return total;
  }

  /** 强制中断指定账号正在执行的 Claude 委派任务（移除账号 force 时用） */
  stopAccount(accountId: string): void {
    const set = this.activeAborters.get(accountId);
    if (!set) return;
    for (const abort of [...set]) {
      try {
        abort();
      } catch { /* ignore */ }
    }
  }

  /** Claude 每次任务单独启动，忙进程随任务退出，不会复用到下一轮。 */
  retireAll(): void {
    for (const id of this.activeAborters.keys()) {
      if (!this.runningCount(id)) this.stopAccount(id);
    }
  }

  private addAborter(accountId: string, fn: () => void): void {
    let set = this.activeAborters.get(accountId);
    if (!set) {
      set = new Set();
      this.activeAborters.set(accountId, set);
    }
    set.add(fn);
  }

  private removeAborter(accountId: string, fn: () => void): void {
    const set = this.activeAborters.get(accountId);
    if (!set) return;
    set.delete(fn);
    if (set.size === 0) this.activeAborters.delete(accountId);
  }

  /**
   * 委派可选的模型。配了模型映射的 API / Kiro 账号只列映射里的模型（别名显示实际模型名，没配的别名不列，
   * extra 用实际 id）；没配映射的账号（订阅、直通 API）仍是标准的四个别名。
   */
  async models(o: { cwd?: string; refresh?: boolean; accountId?: string } = {}): Promise<DelegateModelList> {
    const accountId = o.accountId ?? this.subagentAccountIdFn?.() ?? DEFAULT_ID;
    if (this.apiConfigForFn) {
      // 先取 CLI 模型表：Kiro 账号刷新时会重新拉映射并写回配置，之后再读映射
      let list: readonly CliModel[] | null = null;
      try {
        list = (await this.cliModelListFn?.(accountId, !!o.refresh)) ?? null;
      } catch { /* 拿不到列表时强度按全部档位 */ }
      let cfg: ApiConfig | null = null;
      try {
        cfg = this.apiConfigForFn(accountId);
      } catch { /* 读不到配置按订阅账号处理 */ }
      if (cfg?.models && hasModelMapping(cfg.models)) {
        const def = cfg.kiro && !cfg.models.fallback ? mapDefaultModel(cfg.models) : null;
        return {
          models: mappedDelegateModels(cfg.models, list),
          current: def ? { model: def, effort: null } : null,
          at: Date.now(),
        };
      }
    }
    const allEfforts = EFFORTS.map((e) => e.id).filter((e): e is DelegateEffort => e !== 'default');
    return {
      models: PRIMARY_MODELS.map((m) => ({ value: m.id, displayName: m.label, efforts: [...allEfforts] })),
      current: null,
      at: Date.now(),
    };
  }

  /** 配了模型映射的 API / Kiro 账号返回映射里的模型列表；无映射（订阅 / 直通 API）返回 null 表示不限 */
  cachedModels(accountId?: string): DelegateModelList | null {
    if (!this.apiConfigForFn) return null;
    const id = accountId ?? this.subagentAccountIdFn?.() ?? DEFAULT_ID;
    let cfg: ApiConfig | null = null;
    try {
      cfg = this.apiConfigForFn(id);
    } catch {
      return null;
    }
    return cachedMappedDelegateModels(cfg?.models, !!cfg?.kiro);
  }

  private runtimeApiConfig(account: SubagentAccountContext, sessionId?: string): ApiConfig | null {
    try {
      return this.apiConfigForFn ? this.apiConfigForFn(account.id) : readApiConfig(account.mainDir);
    } catch {
      try {
        this.finishAccountFn?.(account.id);
      } catch { /* ignore */ }
      throw new BackendError('Claude 账号配置不可用', sessionId, account.id);
    }
  }

  private prepareRuntime(
    account: SubagentAccountContext,
    opts: {
      model?: string | null;
      apiCfg: ApiConfig | null;
      parentSessionId?: string;
      taskId?: string;
    },
  ): { env: NodeJS.ProcessEnv; settingsFile: string } {
    // 子代理空间与主代理共用凭据存储（同一份令牌、同一把刷新锁），不再各持一份 refresh token 互相踢掉
    const sharedCred = account.dir !== account.mainDir ? credStorageDirFor(account.mainDir) : undefined;
    const env = stripInheritedIdentity(claudeEnv(account.dir, account.mainDir, sharedCred));
    Object.assign(env, taskIdentityEnv(opts), browserCallerEnv(opts.taskId));
    const direct = isBackendDirect('claude');
    delegateEnv(env, 'claude');
    const apiEnv = apiFlagEnv(account.mainDir, !direct);
    // 原生自动压缩仅作兜底（约窗口 90%，窗口未知时不覆盖用 CLI 默认）。走 flag settings 而不是进程环境变量：
    // claudeEnv 会剥掉 CLAUDE_CODE_*，且用户 settings.json 的 env 会盖过进程环境变量，所以每次都写 settings 文件
    const compactWindow = claudeNativeCompactWindow(opts.model, opts.apiCfg?.models);
    const settingsEnv: Record<string, string> = {
      ...(compactWindow !== null ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(compactWindow) } : {}),
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      ...apiEnv,
      ...(direct ? Object.fromEntries(PROXY_VARS.flatMap(key => [[key, ''], [key.toLowerCase(), '']])) : {}),
    };
    const settingsFile = writePrivateSettings(`delegate-${randomUUID()}`, {
      ...(Object.keys(settingsEnv).length ? { env: settingsEnv } : {}),
      autoCompactEnabled: true,
      // 子代理不用用户的自动记忆与输出风格（local 设置里可能带用户选的风格，这里强制默认）
      autoMemoryEnabled: false,
      outputStyle: 'default',
    });
    return { env, settingsFile };
  }

  async run(o: BackendRunOptions): Promise<BackendResult> {
    if (proxyPending()) await waitProxyReady({ signal: o.signal });
    if (o.signal.aborted) throw new Error('已取消');
    const claudePath = this.getPath();
    if (!claudePath) throw new Error('未安装 Claude CLI');

    const account = this.pickAccount(o);
    const isCurrentQuota = captureClaudeGeneration(account.id, this.claudeGeneration);
    const apiCfg = this.runtimeApiConfig(account, o.sessionId);
    const accountKind: LedgerAccountKind = apiCfg?.kiro ? 'kiro' : apiCfg ? 'api' : 'subscription';
    const accountName = () => {
      try {
        return this.accountLabelFn?.(account.id) || account.id;
      } catch {
        return account.id;
      }
    };
    // Kiro 账号：映射就是该账号能用的全部模型，没有的模型请求 kiro.rs 只会回 401（CLI 还会重试 10 次近 3 分钟），
    // 所以启动前先校验，不支持就立即失败（委派会换默认重跑）；没指定模型时传账号默认模型，不让 CLI 落到 Opus 全名
    if (apiCfg?.kiro && !o.sessionId) {
      const check = kiroModelCheck(apiCfg.models, o.defaults);
      if (check.error) {
        try {
          this.finishAccountFn?.(account.id);
        } catch { /* ignore */ }
        const avail = check.available.length ? `（可用：${check.available.join('、')}）` : '';
        throw new BackendError(`Kiro 账号 ${accountName()} 没有 ${check.error} 模型${avail}`, undefined, account.id, { replyIsError: true });
      }
      if (check.model) o = { ...o, defaults: { ...(o.defaults ?? { model: null, effort: null }), model: check.model } };
    }
    let env: NodeJS.ProcessEnv;
    let settingsFile: string | null = null;
    let chosenEffort: Effort | null;
    let spec: ReturnType<typeof spawnSpec>;
    try {
      const resolved = resolveClaudeDelegateParams(o);
      chosenEffort = resolved.effort;
      ({ env, settingsFile } = this.prepareRuntime(account, {
        model: resolved.model ?? o.resume?.model ?? null,
        apiCfg,
        parentSessionId: o.parentSessionId,
        taskId: o.taskId,
      }));
      const args = buildClaudeDelegateArgs(o, claudePath, settingsFile);
      spec = spawnSpec(claudePath, args);
    } catch (e) {
      removePrivateSettings(settingsFile);
      throw e;
    }

    return new Promise<BackendResult>((resolve, reject) => {
      let settled = false;
      let aborted = false;
      let finishedAccount = false;
      let activeTracked = false;
      let stderrTail = '';
      let reportedSession: string | undefined;
      let reportedModel = false;
      let exitGraceTimer: ReturnType<typeof setTimeout> | null = null;
      let resultGraceTimer: ReturnType<typeof setTimeout> | null = null;
      const runKey = o.taskId ?? o.sessionId ?? randomUUID();
      let idleJob: string | null = null;
      let idleDeadline = 0;
      let idleWithTools = false;
      const runningTools = new Set<string>();
      let proc: ReturnType<typeof nodeSpawn> | null = null;
      const translator = new ClaudeStreamTranslator();
      const usage = o.onUsage ? new ClaudeUsageAdapter() : null;
      const splitter = new LineSplitter();

      const decActiveOnce = () => {
        if (!activeTracked) return;
        activeTracked = false;
        this.removeAborter(account.id, onAbort);
        const n = (this.activeByAccount.get(account.id) ?? 0) - 1;
        if (n > 0) this.activeByAccount.set(account.id, n);
        else this.activeByAccount.delete(account.id);
      };

      const finishAccountOnce = () => {
        if (finishedAccount) return;
        finishedAccount = true;
        try {
          this.finishAccountFn?.(account.id);
        } catch { /* 回写失败不阻断结果返回 */ }
      };

      const onAbort = () => {
        aborted = true;
        if (proc?.pid) {
          try {
            this.killFn(proc.pid);
          } catch { /* ignore */ }
        }
        done(() => reject(new Error('已取消')));
      };

      const cleanup = () => {
        decActiveOnce();
        o.signal.removeEventListener('abort', onAbort);
        if (exitGraceTimer) {
          clearTimeout(exitGraceTimer);
          exitGraceTimer = null;
        }
        if (resultGraceTimer) {
          clearTimeout(resultGraceTimer);
          resultGraceTimer = null;
        }
        if (idleJob) {
          scheduler.unregister(idleJob);
          idleJob = null;
        }
        removePrivateSettings(settingsFile);
        settingsFile = null;
      };
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };

      const settleFromExit = (code: number | null, sig: NodeJS.Signals | null, whyOverride?: string) => {
        finishAccountOnce();
        for (const line of splitter.flush()) consumeLine(line);
        if (aborted) return done(() => reject(new Error('已取消')));
        const sid = translator.sessionId ?? o.sessionId ?? '';
        const res = translator.result;
        if (res) {
          if (res.isError) {
            const errText = res.errorMessage ?? 'Claude 委派执行失败';
            // 没调过工具、流出来的文字就是这条报错（如模型名不对时 CLI 以 assistant 文本回一句 API Error）：不算真正开始
            const seen = translator.seenText.trim();
            // 比较时忽略空白差异：多条消息之间补的空行不该让「回答就是报错」认不出来
            const norm = (x: string) => x.replace(/\s+/g, ' ').trim();
            const replyIsError = translator.toolCalls === 0 && (!seen || norm(seen) === norm(errText));
            return done(() => reject(new BackendError(errText, sid || undefined, account.id, { replyIsError })));
          }
          return done(() =>
            resolve({
              stopReason: res.stopReason,
              response: res.response,
              sessionId: sid,
              accountId: account.id,
              toolCalls: translator.toolCalls,
              ...(res.usage ? { usage: res.usage } : {}),
            }),
          );
        }
        if (code === 0 && translator.finalText) {
          return done(() =>
            resolve({
              stopReason: 'end_turn',
              response: translator.finalText,
              sessionId: sid,
              accountId: account.id,
              toolCalls: translator.toolCalls,
            }),
          );
        }
        // 报错会给主代理和界面看：先把 Key / Token 之类遮掉
        const tail = redactSecrets(stderrTail.trim());
        const why = whyOverride ?? (sig ? `被信号 ${sig} 终止` : `退出码 ${code}`);
        done(() =>
          reject(
            new BackendError(
              `Claude 委派进程异常退出（${why}）${tail ? `\n${tail}` : ''}`,
              sid || undefined,
              account.id,
            ),
          ),
        );
      };

      /** 有输出就重新计时：长时间没有任何输出（API 重试也会有 system 事件）就杀掉进程按无响应结束 */
      const armIdle = () => {
        if (settled) return;
        idleWithTools = runningTools.size > 0;
        const ms = idleWithTools ? Math.max(this.toolIdleMs, this.idleOutputMs) : this.idleOutputMs;
        const delayMs = Math.max(1, ms);
        idleDeadline = Date.now() + delayMs;
        if (idleJob) {
          scheduler.reschedule(idleJob, { kind: 'delay', delayMs });
          return;
        }
        idleJob = scheduler.upsertKeyed({
          id: 'delegate.claude.run.watchdog',
          owner: `delegate:${runKey}`,
          title: 'Claude 委派运行看门狗',
          group: 'delegate',
          lane: 'memory',
          cost: 'low',
          critical: true,
          schedule: { kind: 'delay', delayMs },
          run: (ctx) => {
            if (settled || ctx.now() < idleDeadline) return;
            if (proc?.pid) {
              try {
                this.killFn(proc.pid);
              } catch { /* ignore */ }
            }
            finishAccountOnce();
            const ms = idleWithTools ? Math.max(this.toolIdleMs, this.idleOutputMs) : this.idleOutputMs;
            const span = ms >= 60_000 ? `${Math.round(ms / 60_000)} 分钟内` : `${Math.max(1, Math.round(ms / 1000))}s 内`;
            const sid = translator.sessionId ?? o.sessionId;
            done(() =>
              reject(
                new BackendError(`委派任务无响应（${idleWithTools ? '有工具调用一直没结束，' : ''}${span}没有任何输出），可以用 conversation_id 重试`, sid || undefined, account.id),
              ),
            );
          },
        }, `${runKey}:${randomUUID()}`);
      };

      const armResultGrace = (reason: string) => {
        if (settled || resultGraceTimer) return;
        resultGraceTimer = setTimeout(() => {
          resultGraceTimer = null;
          if (settled) return;
          if (proc?.pid) {
            try {
              this.killFn(proc.pid);
            } catch { /* ignore */ }
          }
          settleFromExit(null, null, reason);
        }, this.exitGraceMs);
        resultGraceTimer.unref?.();
      };

      try {
        assertProxyReady();
        proc = this.spawnFn(spec.command, spec.args, {
          cwd: o.cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          windowsVerbatimArguments: spec.verbatim,
        });
      } catch (e) {
        cleanup();
        reject(new BackendError(`无法启动 Claude 委派进程: ${errMsg(e)}`, o.sessionId, account.id));
        return;
      }

      if (!isBackendDirect('claude')) watchProxyChild(proc);
      activeTracked = true;
      this.activeByAccount.set(account.id, (this.activeByAccount.get(account.id) ?? 0) + 1);
      this.addAborter(account.id, onAbort);
      if (proc.pid) {
        recordChild(proc.pid, 'claude-delegate', formatSpawnCmd(spec.command, spec.args), delegateMeta('claude'));
        try {
          o.onPid?.(proc.pid);
        } catch { /* 回调出错不影响执行 */ }
      }
      o.signal.addEventListener('abort', onAbort, { once: true });

      const consumeLine = (line: string) => {
        if (settled) return;
        const msg = parseLine(line);
        if (!msg) return;
        if (msg.type === 'rate_limit_event') {
          recordClaudeRateLimitEvent(msg, account.id, accountKind, Date.now(), isCurrentQuota);
        }
        if (apiCfg && isAuthRetry(msg)) {
          // API / Kiro 账号是静态 Key：401/403 重试不会变好，CLI 却对 401 一律退避重试 10 次（约 170 秒）。
          // 容忍一次偶发，第二次仍被拒就杀进程直接失败。订阅账号不走这里（CLI 的 401 重试会刷新 OAuth 令牌）
          if (proc?.pid) {
            try {
              this.killFn(proc.pid);
            } catch { /* ignore */ }
          }
          finishAccountOnce();
          const seen = translator.seenText.trim();
          const sid = translator.sessionId ?? o.sessionId;
          const status = Number(msg.error_status);
          const model = translator.model ?? resolveClaudeDelegateParams(o).model;
          const why = apiCfg.kiro
            ? `Kiro 账号 ${accountName()} 的请求被 kiro.rs 拒绝（${status}）：登录已失效、额度已用完，或该账号用不了${model ? `模型 ${model}` : '所选模型'}`
            : `API 账号 ${accountName()} 认证失败（${status}）：API Key 无效 / 已过期，或该 Key 用不了${model ? `模型 ${model}` : '所选模型'}`;
          done(() => reject(new BackendError(why, sid || undefined, account.id, { replyIsError: translator.toolCalls === 0 && !seen })));
          return;
        }
        const step = translator.push(msg);
        if (step.sessionId && step.sessionId !== reportedSession) {
          reportedSession = step.sessionId;
          try {
            o.onSession?.(step.sessionId, account.id);
          } catch { /* 回调出错不影响执行 */ }
        }
        if (step.model && !reportedModel) {
          reportedModel = true;
          try {
            o.onModel?.({ model: step.model, effort: chosenEffort });
          } catch { /* 展示出错不影响执行 */ }
        }
        for (const u of step.updates) {
          if (u.sessionUpdate === 'tool_call' && typeof u.toolCallId === 'string') runningTools.add(u.toolCallId);
          else if (u.sessionUpdate === 'tool_call_update' && typeof u.toolCallId === 'string') runningTools.delete(u.toolCallId);
          try {
            o.onUpdate?.(u);
          } catch { /* 展示出错不影响执行 */ }
        }
        if (step.compactBoundary) {
          try {
            o.onWarn?.(formatCompactBoundaryNotice(step.compactBoundary));
          } catch { /* 告警回调出错不影响执行 */ }
        }
        if (usage) {
          for (const pt of safePush(usage, msg)) {
            try {
              o.onUsage?.(pt, usage.window());
            } catch { /* 展示出错不影响执行 */ }
          }
        }
        if (step.result) armResultGrace('输出结束后进程未退出');
      };

      proc.stdout?.on('data', (d: Buffer | string) => {
        for (const line of splitter.push(d)) consumeLine(line);
        armIdle();
      });
      proc.stdout?.on('end', () => {
        for (const line of splitter.flush()) consumeLine(line);
        armResultGrace('stdout 结束后进程未退出');
      });
      proc.stderr?.on('data', (d: Buffer | string) => {
        stderrTail = (stderrTail + d.toString()).slice(-STDERR_TAIL_BYTES);
      });
      proc.stdin?.on('error', () => { /* 进程提前退出时的 EPIPE 由 close 处理 */ });
      proc.on('error', (err) => {
        done(() => reject(new BackendError(`无法启动 Claude 委派进程: ${err.message}`, translator.sessionId ?? o.sessionId, account.id)));
      });
      proc.on('exit', (code, sig) => {
        if (settled || exitGraceTimer) return;
        exitGraceTimer = setTimeout(() => {
          exitGraceTimer = null;
          if (settled) return;
          proc?.stdout?.destroy();
          proc?.stderr?.destroy();
          settleFromExit(code, sig);
        }, Math.min(this.exitGraceMs, 1000));
        exitGraceTimer.unref?.();
      });
      proc.on('close', (code, sig) => {
        settleFromExit(code, sig);
      });

      armIdle();
      // 通过 stdin 传入 prompt，避开 Windows 命令行长度与换行限制
      try {
        proc.stdin?.end(o.prompt);
      } catch { /* 由 close 处理 */ }
    });
  }

  /**
   * 宿主按需压缩：起一次性 `claude -p --resume <sessionId>` 进程（不带 --disable-slash-commands），
   * stdin 直接写入 `/compact [instructions]`；只认主线程的 `system/compact_boundary` 事件。
   */
  async compact(o: BackendCompactOptions): Promise<BackendCompactResult> {
    if (proxyPending()) await waitProxyReady({ signal: o.signal });
    if (o.signal.aborted) throw new Error('已取消');
    const claudePath = this.getPath();
    if (!claudePath) return { ok: false, detail: '未安装 Claude CLI' };

    let account: SubagentAccountContext;
    try {
      account = this.pickAccount({ sessionId: o.sessionId, accountId: o.accountId });
    } catch (e) {
      return { ok: false, detail: errMsg(e) };
    }
    const isCurrentQuota = captureClaudeGeneration(account.id, this.claudeGeneration);
    let apiCfg: ApiConfig | null;
    try {
      apiCfg = this.runtimeApiConfig(account, o.sessionId);
    } catch {
      return { ok: false, detail: 'Claude 账号配置不可用' };
    }
    const accountKind: LedgerAccountKind = apiCfg?.kiro ? 'kiro' : apiCfg ? 'api' : 'subscription';
    const accountName = () => {
      try {
        return this.accountLabelFn?.(account.id) || account.id;
      } catch {
        return account.id;
      }
    };

    let env: NodeJS.ProcessEnv;
    let settingsFile: string | null = null;
    let spec: ReturnType<typeof spawnSpec>;
    try {
      // compact 不传 --model，只用生效的默认模型估算原生压缩窗口。
      const map = apiCfg?.models;
      const model = map?.fallback || (apiCfg?.kiro && map ? mapDefaultModel(map) : null);
      ({ env, settingsFile } = this.prepareRuntime(account, { apiCfg, model }));
      const args = buildClaudeCompactArgs(o.sessionId, claudePath, settingsFile);
      spec = spawnSpec(claudePath, args);
    } catch (e) {
      removePrivateSettings(settingsFile);
      try {
        this.finishAccountFn?.(account.id);
      } catch { /* ignore */ }
      return { ok: false, detail: errMsg(e) };
    }

    const inst = o.instructions?.trim();
    const compactPrompt = inst ? `/compact ${inst}` : '/compact';

    return new Promise<BackendCompactResult>((resolve, reject) => {
      let settled = false;
      let aborted = false;
      let finishedAccount = false;
      let activeTracked = false;
      let stderrTail = '';
      let currentModel: string | undefined;
      let boundary: CompactBoundaryInfo | null = null;
      let gotResult = false;
      let resultError: string | undefined;
      let resultText = '';
      let exitGraceTimer: ReturnType<typeof setTimeout> | null = null;
      let resultGraceTimer: ReturnType<typeof setTimeout> | null = null;
      const runKey = o.sessionId;
      let idleJob: string | null = null;
      let idleDeadline = 0;
      let proc: ReturnType<typeof nodeSpawn> | null = null;
      const splitter = new LineSplitter();

      const decActiveOnce = () => {
        if (!activeTracked) return;
        activeTracked = false;
        this.removeAborter(account.id, onAbort);
        const n = (this.activeByAccount.get(account.id) ?? 0) - 1;
        if (n > 0) this.activeByAccount.set(account.id, n);
        else this.activeByAccount.delete(account.id);
      };

      const finishAccountOnce = () => {
        if (finishedAccount) return;
        finishedAccount = true;
        try {
          this.finishAccountFn?.(account.id);
        } catch { /* 回写失败不阻断结果返回 */ }
      };

      const onAbort = () => {
        aborted = true;
        if (proc?.pid) {
          try {
            this.killFn(proc.pid);
          } catch { /* ignore */ }
        }
        finishAccountOnce();
        done(() => reject(new Error('已取消')));
      };

      const cleanup = () => {
        decActiveOnce();
        o.signal.removeEventListener('abort', onAbort);
        if (exitGraceTimer) {
          clearTimeout(exitGraceTimer);
          exitGraceTimer = null;
        }
        if (resultGraceTimer) {
          clearTimeout(resultGraceTimer);
          resultGraceTimer = null;
        }
        if (idleJob) {
          scheduler.unregister(idleJob);
          idleJob = null;
        }
        removePrivateSettings(settingsFile);
        settingsFile = null;
      };

      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };

      const settleFromExit = (code: number | null, sig: NodeJS.Signals | null, whyOverride?: string) => {
        finishAccountOnce();
        for (const line of splitter.flush()) consumeLine(line);
        if (aborted) return done(() => reject(new Error('已取消')));

        const tail = redactSecrets(stderrTail.trim());
        // 仅在收到 result 且无报错、进程滞留被宽限杀掉时允许 code === null
        const exitOk = code === 0 || (code === null && !sig && !!whyOverride && gotResult && !resultError);
        if (!exitOk) {
          const why = whyOverride ?? (sig ? `被信号 ${sig} 终止` : `退出码 ${code}`);
          return done(() =>
            resolve({
              ok: false,
              detail: `Claude 压缩进程异常退出（${why}）${tail ? `\n${tail}` : ''}`,
            }),
          );
        }
        if (resultError) {
          return done(() => resolve({ ok: false, detail: resultError }));
        }
        if (!boundary) {
          return done(() =>
            resolve({
              ok: false,
              detail: resultText || tail || '未收到 compact_boundary 事件',
            }),
          );
        }
        return done(() =>
          resolve({
            ok: true,
            ...(boundary!.before !== undefined ? { before: boundary!.before } : {}),
            ...(boundary!.after !== undefined ? { after: boundary!.after } : {}),
          }),
        );
      };

      const armIdle = () => {
        if (settled) return;
        const ms = this.idleOutputMs;
        const delayMs = Math.max(1, ms);
        idleDeadline = Date.now() + delayMs;
        if (idleJob) {
          scheduler.reschedule(idleJob, { kind: 'delay', delayMs });
          return;
        }
        idleJob = scheduler.upsertKeyed({
          id: 'delegate.claude.compact.watchdog',
          owner: `session:${runKey}`,
          title: 'Claude 委派压缩看门狗',
          group: 'delegate',
          lane: 'memory',
          cost: 'low',
          critical: true,
          schedule: { kind: 'delay', delayMs },
          run: (ctx) => {
            if (settled || ctx.now() < idleDeadline) return;
            if (proc?.pid) {
              try {
                this.killFn(proc.pid);
              } catch { /* ignore */ }
            }
            finishAccountOnce();
            const span = ms >= 60_000 ? `${Math.round(ms / 60_000)} 分钟内` : `${Math.max(1, Math.round(ms / 1000))}s 内`;
            done(() => resolve({ ok: false, detail: `Claude 压缩无响应（${span}没有任何输出）` }));
          },
        }, `${runKey}:${randomUUID()}`);
      };

      const armResultGrace = (reason: string) => {
        if (settled || resultGraceTimer) return;
        resultGraceTimer = setTimeout(() => {
          resultGraceTimer = null;
          if (settled) return;
          if (proc?.pid) {
            try {
              this.killFn(proc.pid);
            } catch { /* ignore */ }
          }
          settleFromExit(null, null, reason);
        }, this.exitGraceMs);
        resultGraceTimer.unref?.();
      };

      const consumeLine = (line: string) => {
        if (settled) return;
        const msg = parseLine(line);
        if (!msg) return;
        if (msg.type === 'rate_limit_event') {
          recordClaudeRateLimitEvent(msg, account.id, accountKind, Date.now(), isCurrentQuota);
        }
        if (apiCfg && isAuthRetry(msg)) {
          if (proc?.pid) {
            try {
              this.killFn(proc.pid);
            } catch { /* ignore */ }
          }
          finishAccountOnce();
          const status = Number(msg.error_status);
          const why = apiCfg.kiro
            ? `Kiro 账号 ${accountName()} 的压缩请求被 kiro.rs 拒绝（${status}）`
            : `API 账号 ${accountName()} 压缩认证失败（${status}）`;
          done(() => resolve({ ok: false, detail: why }));
          return;
        }
        if (msg.type === 'system' && msg.subtype === 'init') {
          if (typeof msg.model === 'string' && msg.model) currentModel = msg.model;
          return;
        }
        if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
          const cb = parseCompactBoundary(msg);
          if (cb) {
            boundary = cb;
            try {
              o.onUpdate?.({
                sessionUpdate: 'compact_boundary',
                ...(cb.trigger ? { trigger: cb.trigger } : {}),
                ...(cb.before !== undefined ? { before: cb.before } : {}),
                ...(cb.after !== undefined ? { after: cb.after } : {}),
              });
            } catch { /* 展示出错不影响执行 */ }
          }
          return;
        }
        if (msg.type === 'result') {
          gotResult = true;
          const subtype = typeof msg.subtype === 'string' ? msg.subtype : '';
          const isError = msg.is_error === true || (subtype !== '' && subtype !== 'success');
          const text = typeof msg.result === 'string' ? msg.result.trim() : '';
          if (text) resultText = text;
          if (isError) {
            const errFromList = Array.isArray(msg.errors)
              ? msg.errors.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).join('\n')
              : '';
            resultError = text || errFromList || `Claude 压缩失败（${subtype || 'error'}）`;
          }
          if (o.onUsage) {
            for (const { point, window: win } of extractCompactUsage(msg, currentModel)) {
              try {
                o.onUsage(point, win);
              } catch { /* 上报出错不影响执行 */ }
            }
          }
          armResultGrace('输出结束后进程未退出');
        }
      };

      try {
        assertProxyReady();
        proc = this.spawnFn(spec.command, spec.args, {
          cwd: o.cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          windowsVerbatimArguments: spec.verbatim,
        });
      } catch (e) {
        finishAccountOnce();
        cleanup();
        resolve({ ok: false, detail: `无法启动 Claude 压缩进程: ${errMsg(e)}` });
        return;
      }

      if (!isBackendDirect('claude')) watchProxyChild(proc);
      activeTracked = true;
      this.activeByAccount.set(account.id, (this.activeByAccount.get(account.id) ?? 0) + 1);
      this.addAborter(account.id, onAbort);
      if (proc.pid) {
        recordChild(proc.pid, 'claude-delegate', formatSpawnCmd(spec.command, spec.args), delegateMeta('claude'));
      }
      o.signal.addEventListener('abort', onAbort, { once: true });

      proc.stdout?.on('data', (d: Buffer | string) => {
        for (const line of splitter.push(d)) consumeLine(line);
        armIdle();
      });
      proc.stdout?.on('end', () => {
        for (const line of splitter.flush()) consumeLine(line);
        armResultGrace('stdout 结束后进程未退出');
      });
      proc.stderr?.on('data', (d: Buffer | string) => {
        stderrTail = (stderrTail + d.toString()).slice(-STDERR_TAIL_BYTES);
      });
      proc.stdin?.on('error', () => { /* 进程提前退出时的 EPIPE 由 close 处理 */ });
      proc.on('error', (err) => {
        finishAccountOnce();
        done(() => resolve({ ok: false, detail: `无法启动 Claude 压缩进程: ${err.message}` }));
      });
      proc.on('exit', (code, sig) => {
        if (settled || exitGraceTimer) return;
        exitGraceTimer = setTimeout(() => {
          exitGraceTimer = null;
          if (settled) return;
          proc?.stdout?.destroy();
          proc?.stderr?.destroy();
          settleFromExit(code, sig);
        }, Math.min(this.exitGraceMs, 1000));
        exitGraceTimer.unref?.();
      });
      proc.on('close', (code, sig) => {
        settleFromExit(code, sig);
      });

      armIdle();
      try {
        proc.stdin?.end(compactPrompt);
      } catch { /* 由 close 处理 */ }
    });
  }
}
