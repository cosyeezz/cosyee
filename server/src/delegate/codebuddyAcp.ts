// CodeBuddy Code（codebuddy --acp）的 ACP flavor 与 CodeBuddyBackend。
//
// 实测（2.187.0，2026-11-28）要点：
// - 启动：npm 包入口是 node 脚本，用 node 直接跑（codebuddySpawnSpec）；参数只有 --acp。
// - 账号隔离：codebuddyAccountEnv(<账号目录>)；隐藏工具写在 <账号目录>/.codebuddy/settings.json 的 permissions.deny
//   （ACP 模式下 --disallowedTools 不生效）。
// - 系统提示词：session/new 的 systemPrompt / _meta 都被忽略，只能拼在新会话第一条 prompt 前面。
// - 权限：bypassPermissions 对高危命令仍会请求权限，fullAccess 才完全不问；只读用 plan 模式并拒绝所有权限请求。
//   拒绝一次后这一轮常以 cancelled 结束（模型答完了也照样报 cancelled）：AcpPool 自动续跑或改判 end_turn；
//   只读 prompt 里还拼了 READ_ONLY_NOTE，告诉模型别调 Bash / 写文件工具（实测加了就不再调）。
// - 工具事件：第一帧 tool_call 的 rawInput 为空，参数由 tool_call_update 流式补齐，齐了再发一次同 id 的 tool_call；
//   工具名在 _meta["codebuddy.ai/toolName"]，输出在 rawOutput.text。AcpProgress 等参数齐了再发 tool_use。
// - 模型：session/set_model；强度：session/set_config_option configId=thought_level，取值是模型 _meta.effortOptions
//   里的档位（low / medium / high / xhigh / max）或 enabled（模型默认）。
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
  type AcpFlavor,
  defaultPermissionResult,
} from './acpPool.js';
import { BackendError } from './backend.js';
import { codebuddySpawnSpec, resolveCodeBuddy } from './codebuddy.js';
import { type CodeBuddyQuota, CodeBuddyUsageAdapter } from './usage/codebuddyUsage.js';

export const CODEBUDDY_LABEL = 'CodeBuddy';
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

const EFFORT_SET = new Set<string>(DELEGATE_EFFORTS);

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

/**
 * 只读会话给模型的说明。CodeBuddy 在 plan 模式下调 Bash 等会请求权限，我们一律拒绝；
 * 并行调用工具时被拒会让整轮以 cancelled 结束（AcpPool 会自动续跑，但白白多一轮），所以先讲清楚。
 */
export const READ_ONLY_NOTE =
  'This session is read-only. Bash, shell commands and tools that create or modify files are unavailable: ' +
  'any call to them is rejected and interrupts your turn. Use only read-only tools such as Read, Grep and Glob.';

/** 只读会话的 prompt：新会话把说明放进系统提示，续接 / 崩溃重试（系统提示不会再拼）放在 prompt 前面 */
export function codebuddyPromptText(
  text: string,
  { systemPrompt, readOnly, withSystem }: { systemPrompt?: string; readOnly: boolean; withSystem: boolean },
): string {
  if (withSystem) {
    const sp = readOnly ? [systemPrompt?.trim(), READ_ONLY_NOTE].filter(Boolean).join('\n\n') : systemPrompt;
    return withSystemPrompt(sp, text);
  }
  return readOnly ? `<system-reminder>${READ_ONLY_NOTE}</system-reminder>\n\n${text}` : text;
}

/** 只读会话（计划模式 / 只读智能体）：权限请求一律拒绝 */
const readOnlySessions = new Set<string>();

export function rejectPermission(params: Json): Json {
  const opts: Json[] = Array.isArray(params?.options) ? params.options : [];
  const pick = opts.find((o) => o.kind === 'reject_once') ?? opts.find((o) => o.kind === 'reject_always');
  return { outcome: pick ? { outcome: 'selected', optionId: pick.optionId } : { outcome: 'cancelled' } };
}

type QuotaSink = (accountId: string, q: CodeBuddyQuota) => void;
let quotaSink: QuotaSink | null = null;

/** 账号管理注册：委派用量帧里观测到的额度百分比 */
export function setCodeBuddyQuotaSink(fn: QuotaSink | null): void {
  quotaSink = fn;
}

export const codebuddyAcpFlavor: AcpFlavor = {
  id: 'codebuddy',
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
    return codebuddyAccountEnv(account.dir);
  },
  spawnCommand: codebuddySpawnSpec,

  preparePromptText: (text, { runOptions, isNewSession, isCrashRetry }) =>
    codebuddyPromptText(text, {
      systemPrompt: runOptions.systemPrompt,
      readOnly: !!(runOptions.readOnly || runOptions.agentReadOnly),
      withSystem: isNewSession && !isCrashRetry,
    }),

  handlePermissionRequest: (params, { sessionId }) =>
    sessionId && readOnlySessions.has(sessionId) ? rejectPermission(params) : defaultPermissionResult(params),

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

  async configureSession({ session, runOptions: o, isNewSession, getCachedModels, ensureModels }) {
    const sid = session.sessionId;
    const readOnly = !!(o.readOnly || o.agentReadOnly);
    if (readOnly) readOnlySessions.add(sid);
    else readOnlySessions.delete(sid);
    // 权限模式每轮都设（续接时主会话可能刚进 / 出计划模式）
    try {
      await session.request('session/set_mode', { sessionId: sid, modeId: readOnly ? 'plan' : 'fullAccess' });
    } catch (e) {
      if (readOnly) {
        const msg = e instanceof Error ? e.message : String(e);
        throw new BackendError(`无法进入只读模式: ${msg}`, sid, session.account.id);
      }
    }

    const wantModel = isNewSession ? (o.defaults?.model ?? undefined) : undefined;
    const wantEffort = isNewSession ? (o.defaults?.effort ?? o.effort ?? undefined) : undefined;
    let effort: DelegateEffort | null = null;
    if (wantModel || wantEffort) {
      const cached = getCachedModels() ?? (await ensureModels());
      const list = (cached?.raw as CodeBuddyModel[] | undefined) ?? [];
      // 默认模型在这个账号不可用时沿用账号自己的当前模型，不让委派失败
      if (wantModel && wantModel !== session.model && (!list.length || list.some((m) => m.id === wantModel))) {
        try {
          await session.request('session/set_model', { sessionId: sid, modelId: wantModel });
          session.model = wantModel;
        } catch { /* 回退到当前模型 */ }
      }
      if (wantEffort) {
        const cur = list.find((m) => m.id === session.model);
        effort = cur ? nearestEffort(cur.efforts, wantEffort) : null;
        if (effort) {
          try {
            await session.request('session/set_config_option', { sessionId: sid, configId: 'thought_level', value: effort });
          } catch {
            effort = null;
          }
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
      onQuota: (q) => quotaSink?.(account.id, q),
    }),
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
