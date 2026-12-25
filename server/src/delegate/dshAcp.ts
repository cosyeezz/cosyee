// DeepSeek Harness（dsh --profile acp）的 ACP flavor 与 DshBackend。
// 和 agy 的差别：
// - 可执行文件是 node 脚本（lib/bin.js）：spawnCommand 换成 `node bin.js`；
// - 权限模式只能用环境变量 DSH_PERMISSION_MODE 设：一律 danger-full-access，权限请求全部放行（子代理不做工具权限拦截）；
// - 恢复会话用 session/resume；模型 / 思考强度在 configOptions 里，用 session/set_config_option 设；
// - 没有注入系统提示词的参数：新会话的第一条 prompt 前面拼上委派角色说明与智能体正文；
// - 子代理、会话上传等插件靠 --patch 覆盖层禁用（见 dshPatch.ts）。
import { proxyPending, waitProxyReady, assertProxyReady } from '../proxy/runtime.js';
import { type ChildProcess, spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { DelegateEffort, DelegateModel, DelegateModelList, SubagentAvailability } from '@cosyee/shared';
import { dshAccountArgs, dshAccountEnv } from '../accounts/dsh-env.js';
import { readDshAccountMeta } from '../accounts/dsh-status.js';
import { killTree } from '../claude/bin.js';
import { delegateEnv, delegateMeta } from '../proxy/env.js';
import { formatSpawnCmd, recordChild } from '../childRegistry.js';
import { dshAccountsRoot } from '../paths.js';
import type { Json } from '../transcript.js';
import { AcpBackend, AcpPool, AcpRpcError, defaultPermissionResult, type AcpCompactContext, type AcpFlavor } from './acpPool.js';
import { type AcpAccountRef, type AcpAccountSource } from './parse/acp.js';
import { BackendError, type BackendCompactResult, type BackendResult, type BackendRunOptions } from './backend.js';
import { RpcError } from './codexProtocol.js';
import { DSH_NOT_LOGGED_IN, resolveDsh, resolveDshNodeDetailed } from './dsh.js';
import { computeDshCompactRatios, dshEffectiveContextWindow, writeDshCompactPatch } from './dshPatch.js';
import { JsonRpcConnection } from './jsonRpc.js';
import { DshUsageAdapter, bareModel } from './usage/dshUsage.js';
import { safePush } from './usage/index.js';

export const NO_DSH_ACCOUNT = '没有 DeepSeek 账号：请在左下角账号菜单「管理账号」里添加 DeepSeek 账号或 API Key';

export function dshNotLoggedInMessage(account: AcpAccountRef): string {
  if (!account.dir) return DSH_NOT_LOGGED_IN;
  return `DeepSeek 账号「${account.label || account.id}」未登录或凭据已失效：请在左下角账号菜单重新登录`;
}

/** 没绑定账号目录时（理论上不会发生）也不碰用户自己的 ~/.dsh */
function homeOf(account: AcpAccountRef): string {
  return account.dir ?? path.join(dshAccountsRoot(), '_unbound');
}

// ───────────── 模型 / 思考强度 ─────────────

/** dsh 的思考强度档位 → Cosyee 统一档位 */
const EFFORT_FROM_DSH: Record<string, DelegateEffort> = { off: 'none', low: 'low', medium: 'medium', high: 'high', max: 'max' };

/** Cosyee 档位 → dsh 档位（dsh 只有 off / low / high / max） */
export function dshEffortOf(e: DelegateEffort, supported: readonly string[] = ['off', 'low', 'high', 'max']): string {
  const want: Record<DelegateEffort, string[]> = {
    none: ['off', 'low'],
    minimal: ['off', 'low'],
    low: ['low', 'high'],
    medium: ['medium', 'high'],
    high: ['high', 'max'],
    xhigh: ['max', 'high'],
    max: ['max', 'high'],
    ultra: ['max', 'high'],
    persistent: ['max', 'high'],
  };
  return want[e].find((v) => supported.includes(v)) ?? supported[supported.length - 1] ?? 'high';
}

export interface DshModelOption {
  /** set_config_option 用的原始值（JSON 元组字符串，如 '["deepseek-official","deepseek-v4-flash"]'） */
  value: string;
  /** 路由组：deepseek-official（API Key） / deepseek-account（开放平台账号） */
  group: string | null;
  model: string;
  name: string;
}

export interface DshModelsRaw {
  options: DshModelOption[];
  efforts: string[];
  currentValue: string | null;
  currentEffort: string | null;
}

function flattenOptions(list: unknown, group: string | null, out: DshModelOption[]): void {
  if (!Array.isArray(list)) return;
  for (const o of list as Json[]) {
    if (!o || typeof o !== 'object') continue;
    if (Array.isArray(o.options)) {
      flattenOptions(o.options, typeof o.group === 'string' ? o.group : group, out);
      continue;
    }
    if (typeof o.value !== 'string' || !o.value) continue;
    let g = group;
    let model = bareModel(o.value);
    try {
      const t = JSON.parse(o.value) as unknown;
      if (Array.isArray(t) && t.length >= 2 && typeof t[0] === 'string' && typeof t[1] === 'string') {
        g = t[0];
        model = t[1];
      }
    } catch { /* 不是元组：原样 */ }
    out.push({ value: o.value, group: g, model, name: typeof o.name === 'string' && o.name ? o.name : model });
  }
}

/** 解析 session/new / session/resume 返回的 configOptions */
export function parseDshConfigOptions(configOptions: unknown): DshModelsRaw | null {
  if (!Array.isArray(configOptions)) return null;
  const opts = configOptions as Json[];
  const model = opts.find((o) => o?.id === 'model' || o?.category === 'model');
  const effort = opts.find((o) => o?.id === 'reasoning_effort' || o?.category === 'thought_level');
  const options: DshModelOption[] = [];
  if (model) flattenOptions(model.options, null, options);
  const efforts: string[] = [];
  if (effort && Array.isArray(effort.options)) {
    for (const e of effort.options as Json[]) if (typeof e?.value === 'string') efforts.push(e.value);
  }
  if (!options.length) return null;
  return {
    options,
    efforts,
    currentValue: typeof model?.currentValue === 'string' ? model.currentValue : null,
    currentEffort: typeof effort?.currentValue === 'string' ? effort.currentValue : null,
  };
}

function uiEfforts(efforts: readonly string[]): DelegateEffort[] {
  const out: DelegateEffort[] = [];
  for (const e of efforts) {
    const v = EFFORT_FROM_DSH[e];
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

/** 同名模型在多个路由组里只列一次（当前组优先） */
export function dshModelList(raw: DshModelsRaw): DelegateModel[] {
  const curGroup = raw.options.find((o) => o.value === raw.currentValue)?.group ?? null;
  const efforts = uiEfforts(raw.efforts);
  const map = new Map<string, DelegateModel & { group: string | null }>();
  for (const o of raw.options) {
    const prev = map.get(o.model);
    if (prev && !(o.group === curGroup && prev.group !== curGroup)) continue;
    map.set(o.model, { value: o.model, displayName: o.name, efforts: [...efforts], group: o.group });
  }
  return [...map.values()].map(({ group: _g, ...m }) => m);
}

/** 基础模型名 → set_config_option 的值：当前路由组优先，其次 deepseek-account，再 deepseek-official */
export function resolveDshModelValue(raw: DshModelsRaw | undefined, model: string): string | null {
  if (!raw) return null;
  const want = bareModel(model);
  const hits = raw.options.filter((o) => o.model === want || o.value === model);
  if (!hits.length) return null;
  const curGroup = raw.options.find((o) => o.value === raw.currentValue)?.group;
  const rank = (o: DshModelOption) => (o.group === curGroup ? 0 : o.group === 'deepseek-account' ? 1 : o.group === 'deepseek-official' ? 2 : 3);
  return [...hits].sort((a, b) => rank(a) - rank(b))[0]!.value;
}

// ───────────── 认证错误 ─────────────

const AUTH_RE =
  /no API key for provider route|API key has expired|invalid api key|Authentication Fails|Sign in to DeepSeek|ACCOUNT_SIGN_IN_REQUIRED|ACCOUNT_TOKEN_INVALID|ACCOUNT_TOKEN_EXPIRED|\b401\b.*unauthori[sz]ed/i;

export function isDshAuthError(err: unknown): boolean {
  if (err instanceof AcpRpcError) {
    const data = err.data && typeof err.data === 'object' ? JSON.stringify(err.data) : '';
    return AUTH_RE.test(err.message) || AUTH_RE.test(data);
  }
  if (err instanceof Error) return AUTH_RE.test(err.message);
  return typeof err === 'string' && AUTH_RE.test(err);
}

/** 新会话的第一条 prompt：智能体系统提示 + 任务 */
export function dshPromptText(text: string, systemPrompt: string | undefined, isNewSession: boolean): string {
  if (!isNewSession || !systemPrompt?.trim()) return text;
  return `<delegate-instructions>\n${systemPrompt}\n</delegate-instructions>\n\n${text}`;
}

// ───────────── 宿主按需压缩 ─────────────

const COMPACT_INIT_TIMEOUT_MS = 30_000;
const COMPACT_RESUME_TIMEOUT_MS = 60_000;
const COMPACT_PROMPT_TIMEOUT_MS = 180_000;
const COMPACT_CLOSE_TIMEOUT_MS = 5_000;
const COMPACT_TRIGGER_PROMPT = 'ok';
let compactPatchSeq = 0;

function abortError(): Error {
  const e = new Error('已取消');
  e.name = 'AbortError';
  return e;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isCompactionCompletedUpdate(update: Json): boolean {
  const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';
  if (!/compact/i.test(kind)) return false;
  if (/fail|error|start|begin/i.test(kind)) return false;
  if (typeof update.status === 'string' && /fail|error|start|running|pending/i.test(update.status)) return false;
  return true;
}

function compactionAfterTokens(update: Json): number | undefined {
  for (const key of ['after', 'tokensAfter', 'usedAfter', 'used']) {
    const v = update[key];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  }
  return undefined;
}

export interface DshCompactDeps {
  spawn?: typeof nodeSpawn;
  kill?: (pid: number) => void;
  initTimeoutMs?: number;
  resumeTimeoutMs?: number;
  promptTimeoutMs?: number;
  closeTimeoutMs?: number;
  settleMs?: number;
  /** 覆盖模型上下文窗口（默认按账号配置与网关模型目录推算） */
  contextWindow?: number;
}

/**
 * dsh ACP 没有内置压缩 RPC：
 * 1. 按当前用量与实际生效模型窗口计算低阈值临时 patch（独立文件名，不覆盖 cosyee.patch.yml）；
 * 2. await ctx.closeSession() 在常驻进程上释放跨进程会话写锁；
 * 3. 叠加 --patch <临时patch> 另起临时 dsh acp 进程，做最小 ACP 序列：
 *    initialize → session/resume（同 cwd）→ session/prompt("ok") 触发 compaction-basic → session/close → 结束进程；
 * 4. 识别 compaction 完成事件或 usage_update.used 回落，通过 ctx.onUsage 上报账本用量，丢弃极短 prompt 的回答。
 */
export async function compactDshSession(ctx: AcpCompactContext, deps: DshCompactDeps = {}): Promise<BackendCompactResult> {
  if (ctx.signal.aborted) throw abortError();
  const beforeKnown = ctx.lastContextTokens();
  const home = homeOf(ctx.account);
  const meta = readDshAccountMeta(home);
  const baseUrl = meta?.method === 'apiKey' ? meta.baseUrl : null;
  const contextWindow = dshEffectiveContextWindow({ baseUrl, window: deps.contextWindow });
  const ratios = computeDshCompactRatios(beforeKnown, contextWindow);
  if (!ratios) {
    return {
      ok: false,
      ...(beforeKnown !== undefined ? { before: beforeKnown } : {}),
      detail:
        beforeKnown === undefined
          ? '当前上下文用量未知，无法计算压缩阈值'
          : `当前上下文用量过小（${beforeKnown} tokens），无需压缩`,
    };
  }

  let patchPath: string;
  try {
    patchPath = writeDshCompactPatch(home, ratios, { tag: `${ctx.sessionId}-${++compactPatchSeq}` });
  } catch (e) {
    return { ok: false, before: beforeKnown, detail: `写入临时压缩覆盖层失败: ${errMsg(e)}` };
  }

  try {
    try {
      await ctx.closeSession();
    } catch (e) {
      if (ctx.signal.aborted) throw abortError();
      return { ok: false, before: beforeKnown, detail: `释放原会话锁失败: ${errMsg(e)}` };
    }
    if (ctx.signal.aborted) throw abortError();

    if (proxyPending()) await waitProxyReady({ signal: ctx.signal });
    const spec = ctx.spawnSpecFor(['--patch', patchPath]);
    const spawnFn = deps.spawn ?? nodeSpawn;
    const killFn = deps.kill ?? killTree;
    let proc: ChildProcess;
    try {
      assertProxyReady();
      proc = spawnFn(spec.command, spec.args, {
        cwd: ctx.cwd,
        env: delegateEnv(spec.env, 'dsh'),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: spec.verbatim,
      });
    } catch (e) {
      return { ok: false, before: beforeKnown, detail: `无法启动临时压缩进程: ${errMsg(e)}` };
    }
    if (proc.pid) recordChild(proc.pid, 'acp', formatSpawnCmd(spec.command, spec.args), delegateMeta('dsh'));

    let exited = false;
    let killed = false;
    const killProc = () => {
      if (exited || killed) return;
      killed = true;
      try {
        proc.stdin?.end();
      } catch { /* ignore */ }
      if (proc.pid) killFn(proc.pid);
      else {
        try {
          proc.kill();
        } catch { /* ignore */ }
      }
    };

    let inPrompt = false;
    let resumeUsed: number | undefined;
    let promptLastUsed: number | undefined;
    let compactionEventSeen = false;
    let compactionAfter: number | undefined;
    let usage: DshUsageAdapter | null = null;

    const rpc = new JsonRpcConnection({
      write: (line) => {
        if (!proc.stdin || proc.stdin.destroyed) return false;
        proc.stdin.write(line);
        return true;
      },
      onServerRequest: (method, params) => {
        if (method === 'session/request_permission') return defaultPermissionResult(params as Json);
        throw new RpcError(`Method not found: ${method}`, -32601);
      },
      onNotification: (method, params) => {
        if (method !== 'session/update' || !params || typeof params !== 'object') return;
        const sid = (params as Json).sessionId;
        if (typeof sid === 'string' && sid && sid !== ctx.sessionId) return;
        const update = (params as Json).update as Json | undefined;
        if (!update || typeof update !== 'object') return;
        const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';
        if (!inPrompt) {
          if (kind === 'usage_update' && typeof update.used === 'number' && Number.isFinite(update.used) && update.used > 0) {
            resumeUsed = update.used;
          }
          return;
        }
        if (isCompactionCompletedUpdate(update)) {
          compactionEventSeen = true;
          const afterVal = compactionAfterTokens(update);
          if (afterVal !== undefined) compactionAfter = afterVal;
        }
        if (kind === 'usage_update' && typeof update.used === 'number' && Number.isFinite(update.used) && update.used > 0) {
          promptLastUsed = update.used;
        }
        if (usage && ctx.onUsage && (kind === 'usage_update' || kind === 'tool_call' || usage.wants(kind))) {
          for (const pt of safePush(usage, update)) ctx.onUsage(pt, usage.window());
        }
      },
    });

    proc.stdout?.on('data', (d: Buffer | string) => rpc.feed(d));
    proc.stderr?.on('data', (d: Buffer | string) => rpc.feedStderr(d));
    proc.stdin?.on('error', () => {});
    proc.on('error', (err) => {
      exited = true;
      rpc.failAll(new Error(`临时压缩进程错误: ${err.message}`));
    });
    proc.on('close', (code) => {
      exited = true;
      rpc.end();
      const tail = rpc.stderrTail;
      rpc.failAll(new Error(`临时压缩进程退出（退出码 ${code}）${tail ? `\n${tail}` : ''}`));
    });

    const onAbort = () => {
      killProc();
      rpc.failAll(abortError());
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    if (ctx.signal.aborted) onAbort();

    let resumed = false;
    try {
      await rpc.request(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'cosyee', version: '1' },
        },
        { timeoutMs: deps.initTimeoutMs ?? COMPACT_INIT_TIMEOUT_MS, signal: ctx.signal },
      );

      const resumeRes = (await rpc.request(
        'session/resume',
        { sessionId: ctx.sessionId, cwd: ctx.cwd, mcpServers: [] },
        { timeoutMs: deps.resumeTimeoutMs ?? COMPACT_RESUME_TIMEOUT_MS, signal: ctx.signal },
      )) as Json | undefined;
      resumed = true;

      const currentModel = parseDshConfigOptions(resumeRes?.configOptions)?.currentValue ?? null;
      usage = new DshUsageAdapter({
        sessionId: ctx.sessionId,
        home,
        model: currentModel,
        ...(deps.settleMs !== undefined ? { settleMs: deps.settleMs } : {}),
      });
      inPrompt = true;

      await rpc.request(
        'session/prompt',
        { sessionId: ctx.sessionId, prompt: [{ type: 'text', text: COMPACT_TRIGGER_PROMPT }] },
        { timeoutMs: deps.promptTimeoutMs ?? COMPACT_PROMPT_TIMEOUT_MS, signal: ctx.signal },
      );

      if (ctx.onUsage && !ctx.signal.aborted) {
        try {
          const settled = await usage.settle();
          for (const pt of settled) ctx.onUsage(pt, usage.window());
        } catch { /* 账本收尾失败不影响压缩结论 */ }
      }

      const before = resumeUsed ?? beforeKnown;
      const after = promptLastUsed ?? compactionAfter;
      if (compactionEventSeen) {
        return { ok: true, ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}) };
      }
      if (before !== undefined && after !== undefined && after < before) {
        return { ok: true, before, after };
      }
      return {
        ok: false,
        ...(before !== undefined ? { before } : {}),
        ...(after !== undefined ? { after } : {}),
        detail:
          after === undefined
            ? '压缩后未收到用量更新，无法确认是否完成压缩'
            : `压缩后上下文用量未回落（${before} → ${after}）`,
      };
    } catch (e) {
      if (ctx.signal.aborted) throw abortError();
      const before = resumeUsed ?? beforeKnown;
      return { ok: false, ...(before !== undefined ? { before } : {}), detail: errMsg(e) };
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
      if (resumed && !ctx.signal.aborted && !rpc.closed && !exited) {
        await rpc
          .request('session/close', { sessionId: ctx.sessionId }, { timeoutMs: deps.closeTimeoutMs ?? COMPACT_CLOSE_TIMEOUT_MS })
          .catch(() => {});
      }
      killProc();
    }
  } finally {
    try {
      fs.unlinkSync(patchPath);
    } catch { /* ignore */ }
  }
}

export const dshAcpFlavor: AcpFlavor = {
  id: 'dsh',
  label: 'DeepSeek',
  resolveBin: resolveDsh,
  cliMissingMessage: '没有安装 DeepSeek Harness（dsh）',
  cliUnavailableReason: '未安装 DeepSeek Harness',
  noAccountMessage: NO_DSH_ACCOUNT,
  notLoggedInReason: 'DeepSeek 账号未登录',
  accountNotFoundReason: 'DeepSeek 账号不存在',
  accountRemovedReason: 'DeepSeek 账号已移除',

  // bin.js 是 node 脚本：用 node 直接起（不经 npm 垫片 / cmd.exe，killTree 能杀干净）
  // 与可用性检查/模型发现共用 resolveDshNodeDetailed：同一解析结果（同一绝对路径），不兼容时不启动
  spawnCommand: (binPath, args) => {
    const resolved = resolveDshNodeDetailed(binPath);
    if (!resolved.ok) throw new Error(resolved.error ?? 'DeepSeek Harness 需要兼容的 Node.js 运行时');
    return { command: resolved.node, args: [binPath, ...args], verbatim: false };
  },
  spawnArgs: (account) => dshAccountArgs(homeOf(account)),
  spawnEnv: (account) => dshAccountEnv(homeOf(account)),

  // 同进程多会话并发没验证过（CodeBuddy 就不支持，会吞结果）：保守起见一个进程只跑一个 prompt，并行靠多开进程
  maxPromptsPerProc: 1,

  loadSessionMethod: 'session/resume',
  sessionModels: (res) => (Array.isArray(res?.configOptions) ? { configOptions: res.configOptions } : undefined),

  preparePromptText: (text, { runOptions, isNewSession, isCrashRetry }) =>
    dshPromptText(text, runOptions.systemPrompt, isNewSession && !isCrashRetry),

  isAuthError: isDshAuthError,
  isAuthStderr: (tail) => AUTH_RE.test(tail),
  notLoggedInMessage: dshNotLoggedInMessage,

  parseModels: (models, at) => {
    const raw = parseDshConfigOptions(models?.configOptions);
    if (!raw) return null;
    const cur = raw.options.find((o) => o.value === raw.currentValue);
    return {
      list: {
        models: dshModelList(raw),
        current: cur ? { model: cur.model, effort: raw.currentEffort ? (EFFORT_FROM_DSH[raw.currentEffort] ?? null) : null } : null,
        at,
      },
      currentModelId: raw.currentValue ?? undefined,
      raw,
    };
  },

  async configureSession({ session, runOptions: o, isNewSession, sessionResponse, getCachedModels, ensureModels }) {
    const fresh = sessionResponse ? parseDshConfigOptions(sessionResponse.configOptions) : null;
    let raw = fresh ?? (getCachedModels()?.raw as DshModelsRaw | undefined) ?? null;
    let effortNow = fresh?.currentEffort ?? null;
    const model = isNewSession ? (o.defaults?.model ?? undefined) : undefined;
    const effort = isNewSession ? (o.defaults?.effort ?? o.effort ?? undefined) : undefined;
    if ((model || effort) && !raw) raw = ((await ensureModels())?.raw as DshModelsRaw | undefined) ?? null;
    const set = async (configId: string, value: string) => {
      await session.request('session/set_config_option', { sessionId: session.sessionId, configId, value });
    };
    if (model && raw) {
      const value = resolveDshModelValue(raw, model);
      // 用户默认设置的模型在这个账号上没有（如 API Key 账号没有账号专属路由）：沿用当前模型，不让委派失败
      if (value && value !== session.model) {
        try {
          await set('model', value);
          session.model = value;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          throw new BackendError(`切换模型失败: ${msg}`, session.sessionId, session.account.id);
        }
      }
    }
    if (effort && raw) {
      const value = dshEffortOf(effort, raw.efforts.length ? raw.efforts : undefined);
      if (value !== effortNow) {
        try {
          await set('reasoning_effort', value);
          effortNow = value;
        } catch { /* 强度设不上不影响执行 */ }
      }
    }
    if (!session.model) return;
    try {
      const e = effortNow ? (EFFORT_FROM_DSH[effortNow] ?? null) : null;
      o.onModel?.({ model: bareModel(session.model), effort: e });
    } catch { /* 展示出错不影响执行 */ }
  },

  createUsageAdapter: ({ sessionId, model, account }) => new DshUsageAdapter({ sessionId, home: homeOf(account), model }),

  compactSession: (ctx) => compactDshSession(ctx),
};

let shared: AcpPool | null = null;

/** 服务端共享的 dsh AcpPool 单例 */
export function sharedDshPool(): AcpPool {
  if (!shared) {
    const pool = new AcpPool({ flavor: dshAcpFlavor });
    process.once('exit', () => pool.dispose(true));
    shared = pool;
  }
  return shared;
}

export interface DshBackendOptions {
  pool?: AcpPool;
  /** 测试用：固定 bin.js 路径（null = 不可用） */
  binPath?: string | null;
  resolve?: () => string | null;
  accounts?: AcpAccountSource;
  /** Node.js 版本检查（不够返回提示）；测试可替换 */
  nodeError?: (binJs: string) => string | null;
}

export class DshBackend extends AcpBackend {
  private readonly nodeErrorFn: (binJs: string) => string | null;

  constructor(opts: DshBackendOptions = {}) {
    super({
      flavor: dshAcpFlavor,
      pool: opts.pool ?? sharedDshPool(),
      binPath: opts.binPath,
      resolve: opts.resolve,
      accounts: opts.accounts,
    });
    this.nodeErrorFn = opts.nodeError ?? ((bin) => resolveDshNodeDetailed(bin).error);
  }

  /** 装了 dsh 但 Node.js 版本不够：和没装一样不可用，原因写清楚 */
  private nodeProblem(): string | null {
    const bin = this.getPath();
    return bin ? this.nodeErrorFn(bin) : null;
  }

  override availability(): SubagentAvailability {
    const err = this.nodeProblem();
    return err ? { ok: false, reason: err } : super.availability();
  }

  override accountAvailability(accountId: string): SubagentAvailability {
    const err = this.nodeProblem();
    return err ? { ok: false, reason: err } : super.accountAvailability(accountId);
  }

  override async models(o: { cwd: string; refresh?: boolean; accountId?: string }): Promise<DelegateModelList> {
    const err = this.nodeProblem();
    if (err) throw new Error(err);
    return super.models(o);
  }

  override async run(o: BackendRunOptions): Promise<BackendResult> {
    const err = this.nodeProblem();
    if (err) throw new Error(err);
    return super.run(o);
  }

  override prewarm(cwd: string, accountId?: string): void {
    if (this.nodeProblem()) return;
    super.prewarm(cwd, accountId);
  }
}

let sharedBackend: DshBackend | null = null;

export function sharedDshBackend(): DshBackend {
  return (sharedBackend ??= new DshBackend());
}
