// DeepSeek Harness（dsh --profile acp）的 ACP flavor 与 DshBackend。
// 和 agy 的差别：
// - 可执行文件是 node 脚本（lib/bin.js）：spawnCommand 换成 `node bin.js`；
// - 权限模式只能用环境变量 DSH_PERMISSION_MODE 设：只读任务按变体 'ro' 单独起进程；
// - 恢复会话用 session/resume；模型 / 思考强度在 configOptions 里，用 session/set_config_option 设；
// - 没有注入系统提示词的参数：新会话的第一条 prompt 前面拼上委派角色说明与智能体正文；
// - 子代理、会话上传等插件靠 --patch 覆盖层禁用（见 dshPatch.ts）。
import path from 'node:path';
import type { DelegateEffort, DelegateModel, DelegateModelList, SubagentAvailability } from '@cosyee/shared';
import { dshAccountArgs, dshAccountEnv } from '../accounts/dsh-env.js';
import { dshAccountsRoot } from '../paths.js';
import type { Json } from '../transcript.js';
import {
  AcpBackend,
  AcpPool,
  AcpRpcError,
  defaultPermissionResult,
  type AcpAccountRef,
  type AcpAccountSource,
  type AcpFlavor,
} from './acpPool.js';
import { BackendError, type BackendResult, type BackendRunOptions } from './backend.js';
import { DELEGATE_ROLE_INSTRUCTIONS } from './codexAppServer.js';
import { DSH_NOT_LOGGED_IN, dshNodeError, resolveDsh, resolveDshNode } from './dsh.js';
import { DshUsageAdapter, bareModel } from './usage/dshUsage.js';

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

/** 只读进程里遇到的权限请求一律拒绝：优先「拒绝一次」，没有拒绝选项就取消 */
export function dshPermissionResult(params: Json, variant: string): Json {
  if (variant !== 'ro') return defaultPermissionResult(params);
  const opts: Json[] = Array.isArray(params?.options) ? params.options : [];
  const pick = opts.find((o) => o.kind === 'reject_once') ?? opts.find((o) => o.kind === 'reject_always');
  return { outcome: pick ? { outcome: 'selected', optionId: pick.optionId } : { outcome: 'cancelled' } };
}

/** 新会话的第一条 prompt：委派角色说明 + 智能体正文 / 项目规则 + 任务 */
export function dshPromptText(text: string, systemPrompt: string | undefined, isNewSession: boolean): string {
  if (!isNewSession) return text;
  const head = systemPrompt ? `${DELEGATE_ROLE_INSTRUCTIONS}\n\n${systemPrompt}` : DELEGATE_ROLE_INSTRUCTIONS;
  return `<delegate-instructions>\n${head}\n</delegate-instructions>\n\n${text}`;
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
  spawnCommand: (binPath, args) => ({ command: resolveDshNode(binPath), args: [binPath, ...args], verbatim: false }),
  variantOf: (o) => (o.readOnly || o.agentReadOnly ? 'ro' : ''),
  spawnArgs: (account) => dshAccountArgs(homeOf(account)),
  spawnEnv: (account, variant) => dshAccountEnv(homeOf(account), variant === 'ro' ? 'ro' : 'rw'),

  loadSessionMethod: 'session/resume',
  sessionModels: (res) => (Array.isArray(res?.configOptions) ? { configOptions: res.configOptions } : undefined),

  preparePromptText: (text, { runOptions, isNewSession, isCrashRetry }) =>
    dshPromptText(text, runOptions.systemPrompt, isNewSession && !isCrashRetry),

  handlePermissionRequest: (params, { variant }) => dshPermissionResult(params, variant),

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
    this.nodeErrorFn = opts.nodeError ?? ((bin) => dshNodeError(bin));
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
