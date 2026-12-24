// Antigravity CLI（agy acp）的 ACP flavor 配置与 AgyBackend 封装。
import { agyAccountArgs, agyAccountEnv, agyGeminiDir, ensureAgyToolGuard } from '../accounts/agy-env.js';
import { AGY_DELEGATE_SYSTEM_PROMPT } from '../accounts/agy-prompt.js';
import { DEFAULT_ID } from '../accounts/index.js';
import {
  AcpBackend,
  AcpPool,
  type AcpAccountRef,
  type AcpAccountSource,
  type AcpCompactContext,
  type AcpFlavor,
} from './acpPool.js';
import { AGY_NOT_LOGGED_IN, resolveAgy } from './agy.js';
import { BackendError, type BackendCompactResult } from './backend.js';
import { type AvailableModel, parseAvailable, resolveModelId, splitModelId, toModelList } from './models.js';
import { parseHms } from './quota.js';
import { AgyUsageAdapter } from './usage/agyUsage.js';

/** 接了账号管理、但一个 Antigravity 账号都没有时的提示 */
export const NO_AGY_ACCOUNT = '没有 Antigravity 账号：请在左下角账号菜单「管理账号」里登录';

/** 账号未登录时的报错文案：默认账号沿用原文案，添加的账号提示在左下角账号菜单重新登录 */
export function notLoggedInMessage(account: AcpAccountRef): string {
  if (account.id === DEFAULT_ID) return AGY_NOT_LOGGED_IN;
  return `Antigravity 账号「${account.label || account.id}」未登录：请在左下角账号菜单重新登录`;
}

/** agy 冷启动竞态：会话建立时模型配置为空，prompt 立即以文字报这个错 */
const MODEL_NOT_READY = /^(?:⚠️?\s*)?(?:failed to construct executor:\s*(?:unknown model key MODEL_PLACEHOLDER_M\d+:\s*model not found|plan model not specified\b.*)|plan model not specified)$/i;

export function agyModelNotReady(text: string): boolean {
  const lines = text.trim().split('\n').map(line => line.trim()).filter(Boolean);
  return lines.length > 0 && lines.every(line => MODEL_NOT_READY.test(line));
}

export function agyModelNotReadyPrefix(text: string): boolean {
  const start = text.trimStart().replace(/^⚠️?\s*/, '').slice(0, 'failed to construct executor'.length).toLowerCase();
  return ['failed to construct executor', 'plan model not specified'].some(
    prefix => prefix.startsWith(start) || start.startsWith(prefix),
  );
}

/**
 * 账号额度用完：agy 不报错，而是以 end_turn 回一句「⚠ Individual quota reached. … Resets in 3h36m4s.」；
 * Claude 等第三方模型的额度单独计算，用完时回「⚠ Third-party quota reached. Please switch to Gemini models … Resets in 4h32m15s.」
 */
const QUOTA_RE = /^\s*(?:⚠️?\s*)?Individual quota reached\b/i;
const THIRD_PARTY_QUOTA_RE = /^\s*(?:⚠️?\s*)?Third-party quota reached\b/i;
const RESETS_RE = /Resets in\s+([0-9hms ]+?)\s*\.?\s*$/i;

export function agyQuotaResetMs(response: string): number | null {
  const span = RESETS_RE.exec(response)?.[1];
  return span ? parseHms(span) : null;
}

/** 账号被封：同样以 end_turn 回一句「⚠ This service has been disabled in this account for violation of Terms of Service. …」 */
const DISABLED_RE = /^\s*(?:⚠️?\s*)?This service has been disabled in this account\b/i;

/** 回答只有额度提示 / 封号提示时的报错文案；都不是返回 null */
export function agyQuotaError(response: string, account: AcpAccountRef): string | null {
  const text = response.trim();
  const who = account.id === DEFAULT_ID ? 'Antigravity 账号' : `Antigravity 账号「${account.label || account.id}」`;
  if (DISABLED_RE.test(text)) return `${who}已被 Google 停用（违反服务条款）：请换一个账号，或按提示提交申诉`;
  const thirdParty = THIRD_PARTY_QUOTA_RE.test(text);
  if (!thirdParty && !QUOTA_RE.test(text)) return null;
  const resets = RESETS_RE.exec(text)?.[1]?.trim();
  const when = resets ? `，约 ${resets} 后重置` : '';
  if (thirdParty) return `${who}的 Claude 等第三方模型额度已用完${when}：请改用 Gemini 模型、换一个账号或稍后再试`;
  return `${who}额度已用完${when}：请换一个账号或稍后再试`;
}

/**
 * 上游接口传输错误：agy 同样不报错，而是以 end_turn 回一句「⚠ NOT_FOUND (code 404): Requested entity was not found.」，
 * 可能接在这一轮已输出的文字和工具调用之后；只认结尾这一行，原文交给失败分类决定重试还是换号。
 */
const UPSTREAM_ERROR_RE = /(?:^|\n)[ \t]*⚠️?[ \t]*([A-Z][A-Z_]+ \(code \d{3}\):[^\n]*)$/;

/** 回答以上游接口报错结尾时的报错文案；不是返回 null */
export function agyUpstreamError(response: string): string | null {
  const m = UPSTREAM_ERROR_RE.exec(response.trimEnd());
  return m ? `Antigravity 上游接口报错：${m[1]!.trim()}` : null;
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
