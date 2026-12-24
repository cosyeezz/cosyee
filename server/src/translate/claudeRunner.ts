// Claude 系（group: claude / api / kiro）翻译运行器：预启动一个单次待命的 `claude -p` 进程（stream-json 输入输出），
// 不带工具 / skill / MCP / 项目说明文件、不开思考；请求到来时写入一条 user 消息，流式解析文本增量，结果出来后进程即弃。
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { EFFORTS } from '@cosyee/shared';
import type { DelegateEffort, Effort, LedgerAccountKind } from '@cosyee/shared';
import { readApiConfig } from '../accounts/api-config.js';
import { isIsolatedDir } from '../accounts/isolated.js';
import { fault } from '../engine/contract.js';
import { apiFlagEnv, claudeEnv, credStorageDirFor, killTree, removePrivateSettings, spawnSpec, writePrivateSettings, watchProxyChild } from '../claude/bin.js';
import { formatSpawnCmd, recordChild } from '../childRegistry.js';
import { kiroModelCheck } from '../delegate/claudeBackend.js';
import { ClaudeUsageAdapter } from '../delegate/usage/claudeUsage.js';
import { LineSplitter, parseLine } from '../transcript.js';
import { checkTranslatePrompt, NoTranslateAccountError, pickTranslateAccount, StaleTranslateAccountError, waitTranslateReady, type TextRouteStep, type TranslateCreateOptions, type TranslateRun, type TranslateRunResult, type TranslateRunner } from './engine.js';
import { translateSystemPromptHot, translateUserMessage } from './prompt.js';

const isWin = process.platform === 'win32';

export interface ClaudeTranslateDeps {
  claudePath(): string | null;
  /** 该账号类型下当前可用账号 id（按优先级，停用 / 未登录的已剔除） */
  candidates(route: TextRouteStep): string[];
  /** 准备账号的配置空间（同委派）；账号不存在返回 null */
  prepare(accountId: string): { id: string; dir: string | null; mainDir: string | null } | null;
  executionGeneration?(id: string): number | undefined;
  /** 进程用完后回写凭据 */
  finish?(accountId: string): void;
  apiConfigFor?: (accountId: string) => import('../accounts/api-config.js').ApiConfig | null;
  /** 固定工作目录（空目录，不含 CLAUDE.md / .claude） */
  cwd(): string;
  spawn?: typeof nodeSpawn;
  kill?: (pid: number) => void;
}

/** 构造翻译 / 一次性文本调用用 claude 的命令行参数（不含可执行文件） */
export function buildClaudeTranslateArgs(o: { model: string | null; effort?: Effort | null; settingsFile: string | null; claudePath: string; systemPrompt?: string }): string[] {
  const sys = o.systemPrompt ?? translateSystemPromptHot();
  const args = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--include-partial-messages',
    '--verbose',
    '--no-session-persistence',
    '--tools', '',
    '--disable-slash-commands',
    '--strict-mcp-config',
    // 只读本地设置（cwd 是空目录），不读 user / project 设置里的 hooks、skill、CLAUDE.md 之外的东西；账号凭据不在设置里
    '--setting-sources', 'local',
    '--system-prompt', isWin && /\.(cmd|bat)$/i.test(o.claudePath) ? sys.replace(/[\r\n]+/g, ' ') : sys,
  ];
  if (o.model) args.push('--model', o.model);
  if (o.effort) args.push('--effort', o.effort);
  if (o.settingsFile) args.push('--settings', o.settingsFile);
  return args;
}

export function createClaudeRunner(deps: ClaudeTranslateDeps, route: TextRouteStep, opts?: TranslateCreateOptions): TranslateRunner {
  const claudePath = deps.claudePath();
  if (!claudePath) throw new Error('未安装 Claude CLI');
  const selected = pickTranslateAccount(deps.candidates(route), opts?.exclude, deps);
  if (!selected) throw new NoTranslateAccountError('没有可用的 Claude 账号（未登录或已停用）');
  const { accountId, accountCurrent } = selected;
  const account = deps.prepare(accountId);
  if (!account) throw new Error('翻译用的 Claude 账号不存在，请重新选择');
  if (isIsolatedDir(account.dir, 'claude') || isIsolatedDir(account.mainDir, 'claude')) {
    throw fault('ACCOUNT_UNAVAILABLE', '这个账号只能在虚拟机里使用');
  }
  if (account.id !== accountId || !accountCurrent()) throw new StaleTranslateAccountError();
  const finish = (): void => {
    // finish 是子空间凭据回写，不是进程租约释放；旧代不得回写同 id 的新账号。
    if (!accountCurrent()) return;
    try {
      deps.finish?.(accountId);
    } catch { /* ignore */ }
  };
  const failBeforeSpawn = (message: string): never => {
    finish();
    throw new Error(message);
  };
  let apiCfg: ReturnType<typeof readApiConfig>;
  try {
    apiCfg = deps.apiConfigFor ? deps.apiConfigFor(account.id) : readApiConfig(account.mainDir);
  } catch {
    return failBeforeSpawn('Claude 账号配置不可用');
  }
  const accountKind: LedgerAccountKind = apiCfg?.kiro ? 'kiro' : apiCfg ? 'api' : 'subscription';
  let model = route.model;
  const effort = (EFFORTS.find((e) => e.id === (opts?.effort ?? route.effort))?.id ?? null) as DelegateEffort | null;
  if (apiCfg?.kiro) {
    const check = kiroModelCheck(apiCfg.models, { model: route.model, effort });
    if (check.error) failBeforeSpawn(`Kiro 账号没有 ${check.error} 模型`);
    if (check.model) model = check.model;
  }
  const sharedCred = account.dir !== account.mainDir ? credStorageDirFor(account.mainDir) : undefined;
  const env = claudeEnv(account.dir, account.mainDir, sharedCred);
  const apiEnv = apiFlagEnv(account.mainDir);
  let settingsFile: string | null = null;
  try {
    // 未指定 effort 时关思考；不读 CLAUDE.md / AGENTS.md 走 --settings 的 env（用户 settings.json 的 env 会盖过进程环境变量）
    const settingsEnv: Record<string, string> = {
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      ...apiEnv,
    };
    if (!effort) settingsEnv.MAX_THINKING_TOKENS = '0';
    settingsFile = writePrivateSettings(`translate-${randomUUID()}`, {
      env: settingsEnv,
      ...(effort ? {} : { alwaysThinkingEnabled: false }),
    });
  } catch (e) {
    removePrivateSettings(settingsFile);
    throw e;
  }
  const spec = spawnSpec(claudePath, buildClaudeTranslateArgs({ model, effort, settingsFile, claudePath, systemPrompt: opts?.systemPrompt }));
  const spawnFn = deps.spawn ?? nodeSpawn;
  const kill = deps.kill ?? killTree;

  let disposed = false;
  let proc: ReturnType<typeof nodeSpawn>;
  try {
    const cwd = deps.cwd();
    fs.mkdirSync(cwd, { recursive: true });
    if (!accountCurrent()) throw new StaleTranslateAccountError();
    proc = spawnFn(spec.command, spec.args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: spec.verbatim });
  } catch (e) {
    removePrivateSettings(settingsFile);
    if (e instanceof StaleTranslateAccountError) throw e;
    return failBeforeSpawn(`无法启动 Claude：${e instanceof Error ? e.message : String(e)}`);
  }
  watchProxyChild(proc);
  if (proc.pid) recordChild(proc.pid, 'claude-delegate', formatSpawnCmd(spec.command, spec.args));
  let stderrTail = '';
  let exitReason: string | null = null;
  let onLine: ((msg: Record<string, any>) => void) | null = null;
  let onExit: ((reason: string) => void) | null = null;
  let resolveExited!: (r: string) => void;
  const exited = new Promise<string>((r) => (resolveExited = r));
  let resolveReady!: () => void;
  let rejectReady!: (e: Error) => void;
  const ready = new Promise<void>((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });
  ready.catch(() => {});

  const die = (reason: string): void => {
    if (exitReason !== null) return;
    exitReason = reason;
    rejectReady(new Error(reason));
    onExit?.(reason);
    if (!disposed) resolveExited(reason);
  };
  const splitter = new LineSplitter();
  proc.stdout?.on('data', (d: Buffer | string) => {
    for (const line of splitter.push(d)) {
      const msg = parseLine(line);
      if (msg) onLine?.(msg as Record<string, any>);
    }
  });
  proc.stderr?.on('data', (d: Buffer | string) => {
    stderrTail = (stderrTail + d.toString()).slice(-2000);
  });
  proc.stdin?.on('error', () => { /* 进程提前退出 */ });
  proc.on('error', (e) => die(`无法启动 Claude：${e.message}`));
  proc.once('close', (code, sig) => {
    removePrivateSettings(settingsFile);
    finish();
    const tail = stderrTail.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' ').slice(0, 300);
    die(`Claude 翻译进程退出（${code ?? sig ?? '?'}）${tail ? `：${tail}` : ''}`);
  });
  // 进程创建成功即视为就绪：CLI 在 stream-json 输入模式下直接在 stdin 上等第一条消息
  proc.on('spawn', () => resolveReady());

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    rejectReady(new Error('翻译进程已关闭'));
    if (exitReason === null) {
      try {
        proc.stdin?.destroy();
      } catch { /* ignore */ }
      if (proc.pid) {
        try {
          kill(proc.pid);
        } catch { /* ignore */ }
      }
    }
  };

  let used = false;
  const run = async (r: TranslateRun): Promise<TranslateRunResult> => {
    if (used) throw new Error('翻译进程只能用一次');
    used = true;
    if (disposed) throw new Error('翻译进程已关闭');
    try {
      await waitTranslateReady(ready, r.signal, accountCurrent);
    } catch (e) {
      dispose();
      throw e;
    }
    return new Promise<TranslateRunResult>((resolve, reject) => {
      let text = '';
      let streamed = '';
      let modelName: string | undefined;
      let settled = false;
      // 用量：逐帧喂给委派同款适配器；取消 / 出错前已到的点照样上报
      const usage = r.onUsage ? new ClaudeUsageAdapter() : null;
      const done = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        onLine = null;
        onExit = null;
        r.signal.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = (): void => {
        done(() => reject(new Error('已取消')));
        dispose();
      };
      r.signal.addEventListener('abort', onAbort, { once: true });
      onExit = (reason) => done(() => reject(new Error(reason)));
      onLine = (msg) => {
        if (usage) {
          try {
            for (const pt of usage.push(msg)) r.onUsage?.(pt, { backend: 'claude', account: accountId, accountKind });
          } catch { /* 用量只为记账 */ }
        }
        if (msg.type === 'system' && typeof msg.model === 'string') modelName = msg.model;
        if (msg.type === 'stream_event') {
          const ev = msg.event;
          if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string' && ev.delta.text) {
            streamed += ev.delta.text;
            r.onDelta(ev.delta.text);
          }
          return;
        }
        if (msg.type === 'assistant' && typeof msg.message?.model === 'string') modelName = msg.message.model;
        if (msg.type === 'result') {
          const isError = msg.is_error === true || (typeof msg.subtype === 'string' && msg.subtype.startsWith('error'));
          const final = typeof msg.result === 'string' ? msg.result : '';
          if (isError) {
            done(() => reject(new Error(final || `Claude 翻译失败（${String(msg.subtype ?? 'error')}）`)));
          } else {
            text = streamed || final;
            // 没流出增量（没开 partial 或模型一次吐完）：把整段补发一次
            if (!streamed && final) r.onDelta(final);
            done(() => resolve({ text, ...(modelName ? { model: modelName } : {}) }));
          }
          dispose();
        }
      };
      try {
        const userText = opts?.rawMessage ? r.text : translateUserMessage(r.lang, r.text);
        const payload = { type: 'user', message: { role: 'user', content: [
          { type: 'text', text: userText },
          ...(r.images ?? []).map(({ data, mimeType }) => ({ type: 'image', source: { type: 'base64', media_type: mimeType, data } })),
        ] } };
        const line = `${JSON.stringify(payload)}\n`;
        checkTranslatePrompt(r.signal, accountCurrent);
        if (disposed || exitReason !== null || !proc.stdin) throw new Error(exitReason ?? '翻译进程已关闭');
        proc.stdin.write(line);
      } catch (e) {
        done(() => reject(e instanceof StaleTranslateAccountError || r.signal.aborted ? e : new Error(`写入 Claude 失败：${e instanceof Error ? e.message : String(e)}`)));
        dispose();
      }
    });
  };
  return { oneShot: true, accountFamily: 'claude', ...selected, ready, exited, run, dispose };
}
