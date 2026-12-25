// Antigravity CLI（agy acp）的 ACP flavor 配置与 AgyBackend 封装。
import { agyAccountArgs, agyAccountEnv, agyGeminiDir, ensureAgyToolGuard } from '../accounts/agy-env.js';
import { AGY_DELEGATE_SYSTEM_PROMPT } from '../accounts/agy-prompt.js';
import { DEFAULT_ID } from '../accounts/index.js';
import { AcpBackend, AcpPool, type AcpCompactContext, type AcpFlavor } from './acpPool.js';
import { type AcpAccountRef, type AcpAccountSource } from './parse/acp.js';
import { AGY_NOT_LOGGED_IN, resolveAgy } from './agy.js';
import { BackendError, type BackendCompactResult } from './backend.js';
import { type AvailableModel, parseAvailable, resolveModelId, splitModelId, toModelList } from './models.js';
import { AgyUsageAdapter } from './usage/agyUsage.js';
import { agyModelNotReady, agyQuotaError, agyUpstreamError } from './parse/agy.js';

/** 接了账号管理、但一个 Antigravity 账号都没有时的提示 */
export const NO_AGY_ACCOUNT = '没有 Antigravity 账号：请在左下角账号菜单「管理账号」里登录';

/** 账号未登录时的报错文案：默认账号沿用原文案，添加的账号提示在左下角账号菜单重新登录 */
export function notLoggedInMessage(account: AcpAccountRef): string {
  if (account.id === DEFAULT_ID) return AGY_NOT_LOGGED_IN;
  return `Antigravity 账号「${account.label || account.id}」未登录：请在左下角账号菜单重新登录`;
}

export const agyAcpFlavor: AcpFlavor = {
  id: 'agy',
  label: 'Antigravity',
  resolveBin: resolveAgy,
  // 每个进程只跑一个任务，避免同进程并发任务共用进程级浏览器 caller / 页签；maxProcsPerCwd 会自动算成 12
  maxPromptsPerProc: 1,
  cliMissingMessage: '没有安装 Antigravity CLI（agy）',
  cliUnavailableReason: '未安装 Antigravity CLI',
  noAccountMessage: NO_AGY_ACCOUNT,
  notLoggedInReason: 'Antigravity 账号未登录',
  accountNotFoundReason: 'Antigravity 账号不存在',
  accountRemovedReason: 'Antigravity 账号已移除',

  spawnArgs: (account) => {
    ensureAgyToolGuard(agyGeminiDir(account.dir));
    return ['acp', '--dangerously-skip-permissions', ...agyAccountArgs(account.dir)];
  },
  spawnEnv: (account) => agyAccountEnv(account.dir),

  newSessionParams: ({ systemPrompt, runOptions }) => {
    if (!runOptions && !systemPrompt) return undefined;
    const append = systemPrompt ? `${AGY_DELEGATE_SYSTEM_PROMPT}\n\n${systemPrompt}` : AGY_DELEGATE_SYSTEM_PROMPT;
    return { _meta: { antigravity: { systemPrompt: { append } } } };
  },

  notLoggedInMessage,

  resultError: (result, account) =>
    agyModelNotReady(result.response)
      ? 'Antigravity 模型配置未就绪：' + result.response.trim().split(/\r?\n/)[0]
      : agyQuotaError(result.response, account) ?? agyUpstreamError(result.response),

  shouldReloadAndRetry: (result, { totalToolCalls, reloaded }) =>
    !reloaded && totalToolCalls === 0 && result.toolCalls === 0 && agyModelNotReady(result.response),

  parseModels: (models, at) => {
    const available = parseAvailable(models);
    const currentModelId = typeof models?.currentModelId === 'string' && models.currentModelId ? models.currentModelId : undefined;
    if (!available.length) return null;
    return {
      list: toModelList(available, currentModelId ?? null, at),
      currentModelId,
      raw: available,
    };
  },

  async configureSession({ session, runOptions: o, isNewSession, forceModel, getCachedModels, ensureModels }) {
    const model = (isNewSession ? o.defaults?.model : o.resume?.model) || (forceModel ? session.model : undefined);
    // 用户设置里的默认强度优先，没填再用智能体定义里的强度；续接按委派路线恢复
    const effort = isNewSession ? (o.defaults?.effort ?? o.effort ?? undefined) : (o.resume?.effort ?? undefined);
    if (model || effort) {
      // 只给了基础模型或强度，得有列表才能拼出完整 id
      const complete = !!model && (!!effort || !!splitModelId(model).effort);
      const cached = !complete && !getCachedModels() ? await ensureModels() : getCachedModels();
      const available = (cached?.raw as AvailableModel[] | undefined) ?? [];
      let r = resolveModelId(available, {
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        strictEffort: false,
        current: session.model ?? null,
      });
      // 用户默认设置的模型在另一账号不可用时：回退到该账号的 current 模型，不让委派整个失败
      if ('error' in r && model) {
        if (effort && session.model) {
          const fallback = resolveModelId(available, { effort, strictEffort: false, current: session.model });
          r = 'error' in fallback ? { id: session.model } : fallback;
        } else if (session.model) {
          r = { id: session.model };
        } else {
          r = { id: '' };
        }
      }
      if ('error' in r) throw new BackendError(r.error, session.sessionId, session.account.id);
      if (r.id && (forceModel || session.model !== r.id)) {
        try {
          await session.request('session/set_model', { sessionId: session.sessionId, modelId: r.id });
          session.model = r.id;
        } catch (e) {
          // 默认设置切模型失败同样回退到 current，不让委派失败
          if (!model) {
            const msg = e instanceof Error ? e.message : String(e);
            throw new BackendError(`切换模型失败: ${msg}`, session.sessionId, session.account.id);
          }
        }
      }
    }
    if (!session.model) return;
    try {
      o.onModel?.(splitModelId(session.model));
    } catch { /* 展示出错不影响执行 */ }
  },

  createUsageAdapter: ({ sessionId, model }) => new AgyUsageAdapter({ sessionId, model }),

  async compactSession(ctx: AcpCompactContext): Promise<BackendCompactResult> {
    const before = ctx.lastContextTokens();
    let observedAfter: number | undefined;
    const unsub = ctx.onSessionUpdate((update) => {
      ctx.onUpdate?.(update);
      if (update?.sessionUpdate === 'usage_update' && typeof update.used === 'number' && Number.isFinite(update.used)) {
        observedAfter = update.used;
      }
    });
    try {
      const res = await ctx.request('session/prompt', {
        sessionId: ctx.sessionId,
        prompt: [{ type: 'text', text: '/compact' }],
      });
      // /compact 期间 agy 报的 usage_update 是摘要请求本身的用量（往往大于压缩前），不是压缩后的上下文：
      // 只在它确实回落时当作 after 展示；成败按 /compact 这一轮正常结束判定（实测压缩后下一轮上下文已回落）
      const after = observedAfter !== undefined && before !== undefined && observedAfter < before ? observedAfter : undefined;
      if (res?.stopReason !== 'end_turn') {
        return {
          ok: false,
          ...(before !== undefined ? { before } : {}),
          detail: res?.stopReason === 'cancelled' ? '压缩被取消' : `压缩未正常结束（${String(res?.stopReason ?? 'unknown')}）`,
        };
      }
      return { ok: true, ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}) };
    } finally {
      unsub();
    }
  },
};

let shared: AcpPool | null = null;

/** 服务端共享的 agy AcpPool 单例；首次创建时注册退出钩子 */
export function sharedAcpPool(): AcpPool {
  if (!shared) {
    const pool = new AcpPool({ flavor: agyAcpFlavor });
    process.once('exit', () => pool.dispose(true));
    shared = pool;
  }
  return shared;
}

export interface AgyBackendOptions {
  pool?: AcpPool;
  /** 测试用：固定 agy 路径（null = 不可用）；不传则每次按需调用 resolveAgy() */
  agyPath?: string | null;
  resolve?: () => string | null;
  /** 多账号来源；不传则始终使用默认账号 */
  accounts?: AcpAccountSource;
}

export class AgyBackend extends AcpBackend {
  constructor(opts: AgyBackendOptions = {}) {
    super({
      flavor: agyAcpFlavor,
      pool: opts.pool ?? sharedAcpPool(),
      binPath: opts.agyPath,
      resolve: opts.resolve,
      accounts: opts.accounts,
    });
  }
}

let sharedBackend: AgyBackend | null = null;

export function sharedAgyBackend(): AgyBackend {
  return (sharedBackend ??= new AgyBackend());
}
