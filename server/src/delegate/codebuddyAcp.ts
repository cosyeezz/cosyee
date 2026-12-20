// CodeBuddy Code（codebuddy --acp）的 ACP flavor 与 CodeBuddyBackend。
//
// 实测（2.187.0，2026-11-28）要点：
// - 启动：npm 包入口是 node 脚本，用 node 直接跑（codebuddySpawnSpec）；参数只有 --acp。
// - 账号隔离：codebuddyAccountEnv(<账号目录>)；隐藏工具写在 <账号目录>/.codebuddy/settings.json 的 permissions.deny
//   （ACP 模式下 --disallowedTools 不生效）。
// - 系统提示词：session/new 的 systemPrompt / _meta 都被忽略，只能拼在新会话第一条 prompt 前面。
// - 权限：bypassPermissions 对高危命令仍会请求权限，fullAccess 才完全不问。子代理一律不做工具权限拦截：
//   只读（计划模式 / Explore / Plan）也用 fullAccess、权限请求全部放行，只读只靠智能体提示词约束。
//   （曾用 plan 模式 + 拒绝权限：并行工具里一个被拒，CLI 会吞掉本轮结果永不返回，进程也从此不再执行 prompt。）
// - 工具事件：第一帧 tool_call 的 rawInput 为空，参数由 tool_call_update 流式补齐，齐了再发一次同 id 的 tool_call；
//   工具名在 _meta["codebuddy.ai/toolName"]，输出在 rawOutput.text。AcpProgress 等参数齐了再发 tool_use。
// - 模型：session/set_model；强度：session/set_config_option configId=thought_level，取值是模型 _meta.effortOptions
//   里的档位（low / medium / high / xhigh / max）或 enabled（模型默认）。
// - 并发：同一进程只能同时跑一个 prompt，第二个会话的 prompt 立刻空返回 end_turn、第一个的结果被吞，
//   所以 maxPromptsPerProc=1，多个委派各用各的进程。
// - 取消竞态：session/cancel 后立刻发的下一次 prompt 会直接以 cancelled 返回（实测等约 3s 才恢复），
//   所以 cancelSettleMs=3000：同一会话取消后先等够再发；仍遇到「没取消却 cancelled 且没跑工具」就 close + load 再发一次。
import { DELEGATE_EFFORTS, type DelegateEffort, type DelegateModel } from '@cosyee/shared';
import { codebuddyAccountEnv, ensureCodeBuddySettings } from '../accounts/codebuddy-env.js';
import type { Json } from '../transcript.js';
import {
  AcpBackend,
  AcpPool,
  type AcpAccountRef,
  type AcpAccountSource,
  type AcpCompactContext,
  type AcpFlavor,
  defaultPermissionResult,
} from './acpPool.js';
import type { BackendCompactResult } from './backend.js';
import { codebuddySpawnSpec, resolveCodeBuddy } from './codebuddy.js';
import { type CodeBuddyQuota, CodeBuddyUsageAdapter } from './usage/codebuddyUsage.js';

export const CODEBUDDY_LABEL = 'CodeBuddy';
const CODEBUDDY_COMPACT_TIMEOUT_MS = 60_000;
const CODEBUDDY_COMPACT_USAGE_GRACE_MS = 150;
/** 接了账号管理、但一个 CodeBuddy 账号都没有时的提示 */
export const NO_CODEBUDDY_ACCOUNT = '没有 CodeBuddy 账号：请在左下角账号菜单「管理账号」里登录或复制本机登录';

export function notLoggedInMessage(account: AcpAccountRef): string {
  if (!account.dir) return 'CodeBuddy Code 未登录：请先运行 codebuddy 登录';
  return `CodeBuddy 账号「${account.label || account.id}」未登录：请在左下角账号菜单重新登录`;
}

/** 一个模型的原始信息（parseModels 的 raw） */
export interface CodeBuddyModel {
  id: string;
  name: string;
  /** 如 "x0.29 credits" */
  credits: string;
  efforts: DelegateEffort[];
  maxInputTokens: number | null;
}

/** CodeBuddy 只使用原有委托档位；persistent 是 Codex 专属，不作为它的模型选项 */
const EFFORT_SET = new Set<string>(DELEGATE_EFFORTS.filter((e) => e !== 'persistent'));

export function parseCodeBuddyModels(models: Json | undefined): CodeBuddyModel[] {
  const list: Json[] = Array.isArray(models?.availableModels) ? models.availableModels : [];
  const out: CodeBuddyModel[] = [];
  for (const m of list) {
    if (!m || typeof m.modelId !== 'string' || !m.modelId) continue;
    const meta = m._meta && typeof m._meta === 'object' ? m._meta : {};
    const efforts: DelegateEffort[] = [];
    for (const o of Array.isArray(meta.effortOptions) ? meta.effortOptions : []) {
      const v = typeof o?.value === 'string' ? o.value : '';
      if (EFFORT_SET.has(v) && !efforts.includes(v as DelegateEffort)) efforts.push(v as DelegateEffort);
    }
    efforts.sort((a, b) => DELEGATE_EFFORTS.indexOf(a) - DELEGATE_EFFORTS.indexOf(b));
    const credits = typeof m.description === 'string' ? m.description.trim().slice(0, 40) : '';
    out.push({
      id: m.modelId,
      name: typeof m.name === 'string' && m.name ? m.name : m.modelId,
      credits,
      // 只有一档的不让选（选了也等于默认）
      efforts: efforts.length > 1 ? efforts : [],
      maxInputTokens: typeof meta.maxInputTokens === 'number' && meta.maxInputTokens > 0 ? meta.maxInputTokens : null,
    });
  }
  return out;
}

/** 界面模型列表：同名模型（如免费版与付费版都叫 Hy4 flash）靠积分倍率区分，所以显示名一律带上倍率 */
export function toDelegateModels(list: CodeBuddyModel[]): DelegateModel[] {
  return list.map((m) => ({
    value: m.id,
    displayName: m.credits ? `${m.name} · ${m.credits.replace(/\s*credits?$/i, ' 积分')}` : m.name,
    efforts: m.efforts,
  }));
}

/** 离 want 最近的档位（一样近取低的）；没有档位返回 null */
export function nearestEffort(efforts: readonly DelegateEffort[], want: DelegateEffort): DelegateEffort | null {
  if (!efforts.length) return null;
  const dist = (e: DelegateEffort) => Math.abs(DELEGATE_EFFORTS.indexOf(e) - DELEGATE_EFFORTS.indexOf(want));
  return efforts.reduce((best, e) => (dist(e) < dist(best) ? e : best));
}

/** 新会话第一条 prompt 前面拼上的系统提示词 */
export function withSystemPrompt(systemPrompt: string | undefined, text: string): string {
  const sp = systemPrompt?.trim();
  if (!sp) return text;
  return `<system-instructions>\n${sp}\n</system-instructions>\n\n${text}`;
}


/** 识别 CodeBuddy `/compact` 的完成标记帧 */
export function isCodeBuddyCompactMarker(u: Json): boolean {
  if (!u || typeof u !== 'object' || u.sessionUpdate !== 'agent_message_chunk') return false;
  const meta = u._meta && typeof u._meta === 'object' ? (u._meta as Json) : null;
  if (!meta || meta['codebuddy.ai/isCompactInternal'] !== true) return false;
  const ct = meta.compactType ?? meta['codebuddy.ai/compactType'] ?? u.compactType;
  return ct === undefined || ct === 'user-command';
}

type QuotaSink = (accountId: string, q: CodeBuddyQuota, generation?: number) => void;
let quotaSink: QuotaSink | null = null;

/** 账号管理注册：委派用量帧里观测到的额度百分比 */
export function setCodeBuddyQuotaSink(fn: QuotaSink | null): void {
  quotaSink = fn;
}

export const codebuddyAcpFlavor: AcpFlavor = {
  id: 'codebuddy',
  gatewayDomains: true,
  label: CODEBUDDY_LABEL,
  resolveBin: resolveCodeBuddy,
  cliMissingMessage: '没有安装 CodeBuddy Code（npm i -g @tencent-ai/codebuddy-code）',
  cliUnavailableReason: '未安装 CodeBuddy Code',
  noAccountMessage: NO_CODEBUDDY_ACCOUNT,
  notLoggedInReason: 'CodeBuddy 账号未登录',
  accountNotFoundReason: 'CodeBuddy 账号不存在',
  accountRemovedReason: 'CodeBuddy 账号已移除',

  spawnArgs: () => ['--acp'],
  spawnEnv: (account) => {
    if (account.dir) ensureCodeBuddySettings(account.dir);
    const env = codebuddyAccountEnv(account.dir);
    // 原生自动压缩只作兜底（目标约真实模型窗口 90%，见 compact.ts nativeCompactTokens）：
    // 起进程时还不知道具体会话会选哪个模型（session/set_model 按会话切，窗口从 200k 到 960k 不等），
    // 不再用 CODEBUDDY_AUTO_COMPACT_WINDOW / CODEBUDDY_AUTOCOMPACT_PCT_OVERRIDE 把触发点强行压到 19 万，
    // 去掉覆盖以沿用 CLI 默认（真实模型窗口 × 92%）。
    delete env.CODEBUDDY_AUTO_COMPACT_WINDOW;
    delete env.CODEBUDDY_AUTOCOMPACT_PCT_OVERRIDE;
    return env;
  },
  spawnCommand: codebuddySpawnSpec,

  // 系统提示只能拼在新会话第一条 prompt 前面（续接 / 崩溃重试时会话里已有）；/compact 绝不加前缀
  preparePromptText: (text, { runOptions, isNewSession, isCrashRetry }) =>
    isNewSession && !isCrashRetry && !/^\/compact(?:\s|$)/.test(text.trim()) ? withSystemPrompt(runOptions.systemPrompt, text) : text,

  // 子代理不做工具权限拦截：全部放行
  handlePermissionRequest: (params) => defaultPermissionResult(params),

  // 同进程两个会话同时 prompt：第二个立刻空返回 end_turn，第一个的结果被吞、永不返回（实测 2.187.0）。
  // 一个进程只跑一个 prompt，并行靠多开进程
  maxPromptsPerProc: 1,

  // 取消后立刻在同一会话上 prompt 会直接返回 cancelled（实测需等约 3s），先等它收尾
  cancelSettleMs: 3_000,
  shouldReloadAndRetry: (result, { reloaded }) => !reloaded && result.stopReason === 'cancelled' && result.toolCalls === 0,

  isAuthStderr: (tail) => /Authentication required|not logged in|未登录|请先登录/i.test(tail),

  notLoggedInMessage,

  parseModels: (models, at) => {
    const raw = parseCodeBuddyModels(models);
    if (!raw.length) return null;
    const currentModelId = typeof models?.currentModelId === 'string' && models.currentModelId ? models.currentModelId : undefined;
    return {
      list: { models: toDelegateModels(raw), current: currentModelId ? { model: currentModelId, effort: null } : null, at },
      currentModelId,
      raw,
    };
  },

  async configureSession({ session, runOptions: o, isNewSession, isFirstAttempt, getCachedModels }) {
    const sid = session.sessionId;
    // 每轮都设 fullAccess（续接的旧会话可能还停在以前的 plan 模式）；只读只靠提示词，不切权限模式
    await session.request('session/set_mode', { sessionId: sid, modeId: 'fullAccess' }).catch(() => {});

    const warn = (msg: string) => {
      try {
        o.onWarn?.(msg);
      } catch { /* 告警出错不影响执行 */ }
    };

    const setModel = async (modelId: string): Promise<boolean> => {
      try {
        await session.request('session/set_model', { sessionId: sid, modelId });
        session.model = modelId;
        return true;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        warn(`CodeBuddy session/set_model(${modelId}) 失败：${msg}`);
        return false;
      }
    };

    const readFallbackModel = (exclude?: string): string | undefined => {
      if (session.model && session.model !== exclude) return session.model;
      const cached = getCachedModels();
      const id = cached?.currentModelId || cached?.list?.current?.model || undefined;
      return id && id !== exclude ? id : undefined;
    };

    // 续接（或崩溃/取消后重新 load 的会话）一律显式调一次 session/set_model：
    // CLI 对带历史但无显式模型的会话会跳过 usage_update（replay hydrate race），不能因 session.model 相同而跳过。
    const mustSetModel = !isNewSession || isFirstAttempt === false;
    const wantModel = isNewSession ? (o.defaults?.model ?? undefined) : (o.resume?.model ?? undefined);
    const wantEffort = isNewSession ? (o.defaults?.effort ?? o.effort ?? undefined) : (o.resume?.effort ?? undefined);

    if (wantModel) {
      if (mustSetModel || wantModel !== session.model) {
        const ok = await setModel(wantModel);
        if (!ok && mustSetModel) {
          const fallback = readFallbackModel(wantModel);
          if (fallback) {
            await setModel(fallback);
          } else if (session.model !== wantModel) {
            warn('CodeBuddy 续接未取到账号当前模型，跳过兜底 session/set_model');
          }
        }
      }
    } else if (mustSetModel) {
      const fallback = readFallbackModel();
      if (fallback) {
        await setModel(fallback);
      } else {
        warn('CodeBuddy 续接未取到账号当前模型，跳过 session/set_model');
      }
    }

    let effort: DelegateEffort | null = null;
    if (wantEffort) {
      const list = (getCachedModels()?.raw as CodeBuddyModel[] | undefined) ?? [];
      const cur = session.model ? list.find((m) => m.id === session.model) : undefined;
      effort = cur ? nearestEffort(cur.efforts, wantEffort) : wantEffort;
      if (effort) {
        const effortVal = effort;
        try {
          await session.request('session/set_config_option', { sessionId: sid, configId: 'thought_level', value: effortVal });
        } catch (e) {
          effort = null;
          const msg = e instanceof Error ? e.message : String(e);
          warn(`CodeBuddy session/set_config_option(thought_level=${effortVal}) 失败：${msg}`);
        }
      }
    }

    if (!session.model) return;
    try {
      o.onModel?.({ model: session.model, effort });
    } catch { /* 展示出错不影响执行 */ }
  },

  createUsageAdapter: ({ sessionId, model, account }) =>
    new CodeBuddyUsageAdapter({
      sessionId,
      model,
      onQuota: (q) => quotaSink?.(account.id, q, account.generation),
    }),

  async compactSession(ctx: AcpCompactContext): Promise<BackendCompactResult> {
    const before = ctx.lastContextTokens();
    let sawMarker = false;
    let after: number | undefined;
    let resolveUsage: (() => void) | null = null;

    const off = ctx.onSessionUpdate((u) => {
      ctx.onUpdate?.(u);
      if (isCodeBuddyCompactMarker(u)) sawMarker = true;
      if (u.sessionUpdate === 'usage_update' && typeof u.used === 'number' && Number.isFinite(u.used) && u.used > 0) {
        after = u.used;
        resolveUsage?.();
      }
    });

    try {
      await ctx.request(
        'session/prompt',
        { sessionId: ctx.sessionId, prompt: [{ type: 'text', text: '/compact' }] },
        { timeoutMs: CODEBUDDY_COMPACT_TIMEOUT_MS },
      );
      // 完成标记之后往往紧跟一条 usage_update；若 prompt 先返回则短暂等一下以拿到 after
      if (sawMarker && after === undefined && !ctx.signal.aborted) {
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            ctx.signal.removeEventListener('abort', done);
            resolveUsage = null;
            resolve();
          };
          const timer = setTimeout(done, CODEBUDDY_COMPACT_USAGE_GRACE_MS);
          resolveUsage = done;
          ctx.signal.addEventListener('abort', done, { once: true });
        });
      }
      const dropped = before !== undefined && after !== undefined && after < before;
      const ok = sawMarker || dropped;
      return {
        ok,
        ...(before !== undefined ? { before } : {}),
        // 压缩期间的 usage_update 可能是摘要请求本身的用量（实测大于压缩前），没回落就不当作压缩后的上下文展示
        ...(after !== undefined && (before === undefined || dropped) ? { after } : {}),
        ...(!ok ? { detail: 'CodeBuddy 未报告压缩完成事件' } : {}),
      };
    } catch (e) {
      if (ctx.signal.aborted) throw e;
      return {
        ok: false,
        ...(before !== undefined ? { before } : {}),
        detail: e instanceof Error ? e.message : String(e),
      };
    } finally {
      off();
    }
  },
};

let shared: AcpPool | null = null;

/** 服务端共享的 CodeBuddy AcpPool 单例；首次创建时注册退出钩子 */
export function sharedCodeBuddyPool(): AcpPool {
  if (!shared) {
    const pool = new AcpPool({ flavor: codebuddyAcpFlavor });
    process.once('exit', () => pool.dispose(true));
    shared = pool;
  }
  return shared;
}

export interface CodeBuddyBackendOptions {
  pool?: AcpPool;
  /** 测试用：固定 CLI 路径（null = 不可用）；不传则每次按需解析 */
  binPath?: string | null;
  resolve?: () => string | null;
  accounts?: AcpAccountSource;
}

export class CodeBuddyBackend extends AcpBackend {
  constructor(opts: CodeBuddyBackendOptions = {}) {
    super({
      flavor: codebuddyAcpFlavor,
      pool: opts.pool ?? sharedCodeBuddyPool(),
      binPath: opts.binPath,
      resolve: opts.resolve,
      accounts: opts.accounts,
    });
  }
}
