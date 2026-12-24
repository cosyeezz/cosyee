// Kiro CLI（kiro-cli acp，v3 引擎）的 ACP flavor 与 KiroCliBackend。
//
// 实测（3.7.1，2026-11-29）要点：
// - 启动：kiro-cli acp --agent-engine v3 --auth-method client。v3 引擎要令牌时向客户端发
//   _kiro/auth/getAccessToken（params {}），由 Cosyee 从 kiro.rs 里同一个 Kiro 账号的凭据取令牌应答
//   （{ accessToken, expiresAt(ISO，须晚于 now+180s), profileArn, authMethod: social|IdC, provider }）——
//   所以 Kiro CLI 不另设登录，和 claude 后端的 Kiro 账号共用 kiro.rs 的登录态。API Key 账号用 KIRO_API_KEY 环境变量。
// - 隔离：KIRO_HOME / KIRO_TEST_DB_PATH 指向 ~/.cosyee/kirocli/<账号 id>（必须绝对路径），不碰本机 ~/.kiro 和 kiro-cli 登录。
// - 角色指令 / 禁子代理：session/new 的 _meta.kiro 里定义一个自定义智能体 cosyee-delegate（prompt = 委派角色说明 + 智能体正文，
//   excludedTools 去掉 invoke_sub_agent / delegate / run_workflow / subagent_*）并用 modeId 选中它。
//   智能体必须带 model，否则 configOptions 里的 model 选项会消失、set model 不生效。
// - 权限：v3 的工具调用都发 session/request_permission；子代理不做权限拦截，一律放行（只读只靠提示词）。
// - 模型：session/new 不返回 models，模型在 configOptions（id = model）里，选项 _meta.kiro.rateMultiplier 是 credits 倍率；
//   切换用 session/set_config_option configId=model。没有思考强度（hasEffort 全为 false）。
// - 续聊：session/load 回放历史；load 之后 mode 会回到 vibe，要再 set_config_option mode=cosyee-delegate，
//   这一步会把模型重置成智能体的 model，所以先记下 load 返回的当前模型，切完再设回去。
// - 取消：session/cancel 必须是通知（发请求回 -32603），约 30ms 收尾，之后立刻 prompt 正常。
// - contentCollection 默认 enabled（上传对话内容用于改进服务）：每个会话都设成 disabled。
// - 自动压缩：引擎只认百分比（0–80，默认 80，超出范围 session/new 直接报错），阈值 = maxInputTokens × pct / 100。
//   本地模式要走会话级设置 _meta.kiro.settings.compaction = { enabled: true, autoCompactionThreshold }，session/new 和
//   session/load 都要带（实测少了 enabled: true 仍按 80；回显见 context_usage 帧的 summarizationThreshold）。
//   每轮 session/prompt 的 _meta.kiro.__autoCompactionThreshold 只在引擎的 sandbox 执行环境读取，本地会被忽略，所以不用。
import { contextWindowOf, tunedDenyList, type DelegateModel } from '@cosyee/shared';
import fs from 'node:fs';
import path from 'node:path';
import { isIsolatedDir } from '../accounts/isolated.js';
import type { Json } from '../transcript.js';
import {
  AcpBackend,
  AcpPool,
  AcpRpcError,
  type AcpAccountRef,
  type AcpAccountSource,
  type AcpCompactContext,
  type AcpFlavor,
  type AcpPoolBaseOptions,
  defaultPermissionResult,
} from './acpPool.js';
import type { BackendCompactResult } from './backend.js';
import { nativeCompactTokens } from './compact.js';
import { resolveKiroCli } from './kirocli.js';
import { getDelegateTuning } from './tuning.js';
import {
  isKiroSummarizationCompleted,
  KIROCLI_DEFAULT_WINDOW,
  KiroCliUsageAdapter,
  kiroContextUsageFromUpdate,
} from './usage/kirocliUsage.js';

export const KIROCLI_LABEL = 'Kiro CLI';
export const KIROCLI_AGENT_ID = 'cosyee-delegate';
/** 委派会话里禁用的工具：Kiro 自带的子代理 / 工作流 / 会话信息更新 */
export const KIROCLI_EXCLUDED_TOOLS = ['invoke_sub_agent', 'delegate', 'run_workflow', 'subagent_*', 'update_session_information'];
export const KIROCLI_SPAWN_ARGS = ['acp', '--agent-engine', 'v3', '--auth-method', 'client'];
export const NO_KIROCLI_ACCOUNT = '没有可用的 Kiro 账号：请在左下角账号菜单「管理账号」里添加 Kiro 账号';
export const KIRO_ACCESS_TOKEN_METHOD = '_kiro/auth/getAccessToken';
export const KIRO_COMPACT_METHOD = '_kiro/session/compact';
const KIROCLI_COMPACT_TIMEOUT_MS = 120_000;
const KIROCLI_COMPACT_EVENT_WAIT_MS = 5_000;
const KIROCLI_COMPACT_USAGE_GRACE_MS = 150;

/** getAccessToken 的应答 */
export interface KiroAccessTokenReply {
  accessToken: string;
  /** ISO 时间 */
  expiresAt: string;
  profileArn?: string;
  authMethod: 'social' | 'IdC';
  /** Google / Github / BuilderId / Internal / Enterprise / ExternalIdp */
  provider: string;
}

/** Kiro CLI 的认证来源：和 kiro.rs 共用的 Kiro 账号凭据 */
export interface KiroCliAuth {
  /** 回答 _kiro/auth/getAccessToken；accountId = Kiro 账号的 AccountEntry.id */
  accessToken(accountId: string): Promise<KiroAccessTokenReply>;
  /** 同步：API Key（ksk_）登录的账号返回密钥，其它返回 null */
  apiKey(accountId: string): string | null;
}

let auth: KiroCliAuth | null = null;

/** 服务端装配时注册认证来源 */
export function setKiroCliAuth(a: KiroCliAuth | null): void {
  auth = a;
}

export function kirocliNotLoggedInMessage(account: AcpAccountRef): string {
  return `Kiro 账号「${account.label || account.id}」的凭据不可用（Kiro 拒绝了令牌，或连不上 Kiro 服务）：请在左下角账号菜单「管理账号」里检查这个 Kiro 账号和 kiro.rs`;
}

/** 子进程环境：隔离目录 + API Key（非 API Key 账号去掉继承来的 KIRO_API_KEY，大小写不敏感） */
export function kirocliAccountEnv(dir: string | null, apiKey: string | null, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    const up = k.toUpperCase();
    if (up === 'KIRO_API_KEY' || up === 'KIRO_HOME' || up === 'KIRO_TEST_DB_PATH') continue;
    env[k] = v;
  }
  if (dir) {
    if (isIsolatedDir(dir, 'kirocli')) throw new Error('这个账号只能在虚拟机里使用');
    const home = path.resolve(dir);
    env.KIRO_HOME = home;
    env.KIRO_TEST_DB_PATH = path.join(home, 'data.sqlite3');
  }
  if (apiKey) env.KIRO_API_KEY = apiKey;
  // 关闭 Kiro CLI 自带会话标题 LLM 调用，由宿主辅助模型统一负责
  env.KIRO_DISABLE_SESSION_TITLE_LLM = '1';
  return env;
}

// ───────────── 模型 ─────────────

export interface KiroCliModel {
  id: string;
  name: string;
  /** credits 倍率；未知为 null */
  rate: number | null;
}

export interface KiroCliModelsRaw {
  models: KiroCliModel[];
  currentValue: string | null;
}

/**
 * 从 configOptions 里取模型选项。
 * 拉不到模型目录时（如令牌缺 profileArn、ListAvailableModels 失败）kiro-cli 会按工作区 .kiro/settings/cli.json 的
 * chat.defaultModel 凑一个占位选项：只有 1 项、没有 description 也没有 _meta.kiro（真选项都带）。这种当“列表未知”返回 null，
 * 免得被模型缓存当成真列表留住。
 */
export function parseKiroCliModels(configOptions: unknown): KiroCliModelsRaw | null {
  if (!Array.isArray(configOptions)) return null;
  const opt = (configOptions as Json[]).find((o) => o?.id === 'model');
  if (!opt || !Array.isArray(opt.options)) return null;
  if (opt.options.length === 1 && isPlaceholderModelOption(opt.options[0])) return null;
  const models: KiroCliModel[] = [];
  for (const o of opt.options as Json[]) {
    const id = typeof o?.value === 'string' ? o.value : '';
    if (!id || models.some((m) => m.id === id)) continue;
    const rate = o?._meta?.kiro?.rateMultiplier;
    models.push({
      id,
      name: typeof o.name === 'string' && o.name.trim() ? o.name.trim() : id,
      rate: typeof rate === 'number' && Number.isFinite(rate) && rate >= 0 ? rate : null,
    });
  }
  if (!models.length) return null;
  const cur = typeof opt.currentValue === 'string' && opt.currentValue ? opt.currentValue : null;
  return { models, currentValue: cur };
}

/** 会话当前模型（model 选项的 currentValue）；占位列表也照读——那是会话实际在用的模型 */
export function kiroCliCurrentModel(configOptions: unknown): string | null {
  if (!Array.isArray(configOptions)) return null;
  const opt = (configOptions as Json[]).find((o) => o?.id === 'model');
  return typeof opt?.currentValue === 'string' && opt.currentValue ? opt.currentValue : null;
}

function isPlaceholderModelOption(o: Json): boolean {
  if (!o || typeof o !== 'object') return true;
  const hasDesc = typeof o.description === 'string' && o.description.trim() !== '';
  const kiroMeta = o._meta && typeof o._meta === 'object' ? o._meta.kiro : undefined;
  return !hasDesc && (kiroMeta === undefined || kiroMeta === null);
}

function fmtRate(r: number): string {
  return `${Number(r.toFixed(2))}x credits`;
}

export function kirocliDelegateModels(raw: KiroCliModelsRaw): DelegateModel[] {
  return raw.models.map((m) => ({
    value: m.id,
    displayName: m.rate !== null ? `${m.name} · ${fmtRate(m.rate)}` : m.name,
    efforts: [],
  }));
}

/** 自定义智能体：委派角色说明 + 智能体正文，去掉 Kiro 自带的子代理工具 */
export function kirocliAgent(prompt: string, model: string): Json {
  return {
    id: KIROCLI_AGENT_ID,
    description: 'Delegated sub-agent',
    prompt,
    tools: '*',
    model,
    excludedTools: tunedDenyList(KIROCLI_EXCLUDED_TOOLS, 'kirocli', getDelegateTuning()),
  };
}

/** 引擎接受的自动压缩百分比上限（也是它的默认值；实测超过 80 时 session/new 直接报错） */
export const KIROCLI_MAX_COMPACT_PERCENT = 80;

/**
 * 把原生兜底触发点（nativeCompactTokens = 窗口 90%，不低于 19 万）换算成这个窗口下的百分比（两位小数，夹到 [1, 80]）；
 * Kiro CLI 引擎只允许 0–80（超出直接报错），因此 90% 兜底上限夹在 80；窗口未知返回 null。
 */
export function kirocliCompactPercent(window: number | null | undefined): number | null {
  if (!window || !Number.isFinite(window) || window <= 0) return null;
  const pct = Math.round((nativeCompactTokens(window) / window) * 10_000) / 100;
  return Math.min(KIROCLI_MAX_COMPACT_PERCENT, Math.max(1, pct));
}

/** compactPercent 为 null / 不传时不带 settings，沿用引擎默认的 80% */
export function kirocliSessionMeta(prompt: string, model: string, compactPercent?: number | null): Json {
  return {
    kiro: {
      modeId: KIROCLI_AGENT_ID,
      customAgents: [kirocliAgent(prompt, model)],
      ...(compactPercent != null ? { settings: { compaction: { enabled: true, autoCompactionThreshold: compactPercent } } } : {}),
    },
  };
}

// ───────────── 会话状态（进程内） ─────────────

const MAX_REMEMBERED = 500;
/** sessionId -> 新建时的智能体 prompt（session/load 也得带上同一个智能体定义） */
const promptBySession = new Map<string, string>();
const COMPACT_STATE_FILE = 'cosyee-compact.json';

/** 换算压缩百分比要用的状态：百分比只能在 session/new、session/load 时给，那时就得知道模型和窗口 */
interface CompactState {
  /** 模型 id -> 用 context_usage 实测出来的窗口（不同模型窗口不一样，不能只按账号记） */
  windows: Map<string, number>;
  /** sessionId -> 会话用的模型（续聊发 load 时还没有响应可读） */
  sessions: Map<string, string>;
}

/** 账号（id + 目录） -> 状态 */
const compactStates = new Map<string, CompactState>();

const PROMPT_DIR = 'cosyee-session-prompts';
const SAFE_SID = /^[\w.-]{1,200}$/;

function rememberInMemory(sid: string, prompt: string): void {
  promptBySession.delete(sid);
  promptBySession.set(sid, prompt);
  while (promptBySession.size > MAX_REMEMBERED) {
    const first = promptBySession.keys().next().value;
    if (first === undefined) break;
    promptBySession.delete(first);
  }
}

function remember(sid: string, prompt: string, accountDir?: string | null): void {
  rememberInMemory(sid, prompt);
  // 也存进账号目录：服务重启后 load 回来的会话还是同一个智能体定义（不然会丢掉智能体正文与项目规则）
  if (!accountDir || !SAFE_SID.test(sid)) return;
  try {
    const dir = path.join(accountDir, PROMPT_DIR);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${sid}.txt`), prompt);
    const names = fs.readdirSync(dir);
    if (names.length > MAX_REMEMBERED) {
      const aged = names
        .map((n) => {
          try {
            return { n, t: fs.statSync(path.join(dir, n)).mtimeMs };
          } catch {
            return { n, t: 0 };
          }
        })
        .sort((a, b) => a.t - b.t);
      for (const { n } of aged.slice(0, names.length - MAX_REMEMBERED)) {
        try {
          fs.rmSync(path.join(dir, n), { force: true });
        } catch { /* ignore */ }
      }
    }
  } catch { /* 存不下就只留内存里的 */ }
}

function recall(sid: string, accountDir?: string | null): string | undefined {
  const mem = promptBySession.get(sid);
  if (mem !== undefined) return mem;
  if (!accountDir || !SAFE_SID.test(sid)) return undefined;
  try {
    const text = fs.readFileSync(path.join(accountDir, PROMPT_DIR, `${sid}.txt`), 'utf8');
    rememberInMemory(sid, text);
    return text;
  } catch {
    return undefined;
  }
}

/** 也存进账号目录：服务重启后马上能用上之前实测的窗口 */
function compactStateOf(account: AcpAccountRef): CompactState {
  const key = JSON.stringify([account.id, account.dir]);
  let state = compactStates.get(key);
  if (state) return state;
  state = { windows: new Map(), sessions: new Map() };
  if (account.dir) {
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(account.dir, COMPACT_STATE_FILE), 'utf8')) as Json;
      for (const [m, w] of Object.entries(saved?.windows ?? {})) if (typeof w === 'number' && w > 0) state.windows.set(m, w);
      for (const [sid, m] of Object.entries(saved?.sessions ?? {})) if (typeof m === 'string' && m) state.sessions.set(sid, m);
    } catch { /* 没存过或读不了 */ }
  }
  compactStates.set(key, state);
  return state;
}

function saveCompactState(account: AcpAccountRef): void {
  if (!account.dir) return;
  const { windows, sessions } = compactStateOf(account);
  try {
    fs.writeFileSync(
      path.join(account.dir, COMPACT_STATE_FILE),
      JSON.stringify({ windows: Object.fromEntries(windows), sessions: Object.fromEntries(sessions) }),
    );
  } catch { /* 存不下就只留内存里的 */ }
}

/** 记一项并落盘；值没变不写 */
function noteCompact<V>(account: AcpAccountRef, map: Map<string, V>, key: string, value: V): void {
  if (map.get(key) === value) return;
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_REMEMBERED) map.delete(map.keys().next().value!);
  saveCompactState(account);
}

/**
 * 这个模型的压缩百分比。窗口实测优先，其次按模型 id 推算，都没有返回 null（不猜）。
 * 推算只对 claude-* 用：Kiro 上其它模型的窗口不一定和官方一致（如 deepseek-3.2 会被按 DeepSeek 官方的 1M 算），
 * 窗口估大了百分比就偏小，会过度压缩。
 */
function compactPercentFor(account: AcpAccountRef | undefined, model: string | null | undefined): number | null {
  if (!model) return null;
  const measured = account ? compactStateOf(account).windows.get(model) : undefined;
  return kirocliCompactPercent(measured ?? (/^claude-/i.test(model) ? contextWindowOf(model) : null));
}

/** 测试用（只清内存，账号目录里存的不动） */
export function resetKirocliState(): void {
  promptBySession.clear();
  compactStates.clear();
}

// ───────────── 认证错误 ─────────────

const AUTH_RE =
  /getAccessToken|access ?token (?:is )?(?:missing|expired|invalid)|invalid.?token|token.?(?:expired|invalid)|not (?:logged in|authenticated)|unauthori[sz]ed|\b401\b|AccessDeniedException|could not load the available models|凭据不可用/i;

/**
 * stderr 用的更窄的版本：日志里随处可见的 401（工具抓网页等）和「拉不到模型列表」（网络抖动也会）不算登录失效
 */
const STDERR_AUTH_RE =
  /getAccessToken|access ?token (?:is )?(?:missing|expired|invalid)|invalid.?token|token.?(?:expired|invalid)|not (?:logged in|authenticated)|AccessDeniedException|凭据不可用/i;

export function isKirocliAuthError(err: unknown): boolean {
  if (err instanceof AcpRpcError) {
    const data = err.data && typeof err.data === 'object' ? JSON.stringify(err.data) : '';
    return AUTH_RE.test(err.message) || AUTH_RE.test(data);
  }
  if (err instanceof Error) return AUTH_RE.test(err.message);
  return typeof err === 'string' && AUTH_RE.test(err);
}

function wantModelFor(want: string | null | undefined, raw: KiroCliModelsRaw | null | undefined): string | null {
  if (!want) return null;
  if (!raw) return want;
  return raw.models.some((m) => m.id === want) ? want : null;
}

export const kirocliAcpFlavor: AcpFlavor = {
  id: 'kirocli',
  label: KIROCLI_LABEL,
  resolveBin: resolveKiroCli,
  cliMissingMessage: '没有安装 Kiro CLI（kiro-cli）：请在「组件」里安装',
  cliUnavailableReason: '未安装 Kiro CLI',
  noAccountMessage: NO_KIROCLI_ACCOUNT,
  notLoggedInReason: 'Kiro 账号凭据不可用',
  accountNotFoundReason: 'Kiro 账号不存在',
  accountRemovedReason: 'Kiro 账号已移除',

  // 同进程多会话并发没验证过（CodeBuddy 就不支持，会吞结果）：保守起见一个进程只跑一个 prompt，并行靠多开进程
  maxPromptsPerProc: 1,

  spawnArgs: () => [...KIROCLI_SPAWN_ARGS],
  spawnEnv: (account) => {
    if (account.dir) {
      try {
        fs.mkdirSync(account.dir, { recursive: true });
      } catch { /* 起进程时会报错 */ }
    }
    let key: string | null = null;
    try {
      key = auth?.apiKey(account.id) ?? null;
    } catch { /* 读不到就走令牌 */ }
    return kirocliAccountEnv(account.dir, key);
  },

  sessionModels: (res) => (Array.isArray(res?.configOptions) ? { configOptions: res.configOptions } : undefined),

  // 智能体的 model 固定 auto（必须有，否则 model 选项消失）；要的模型在 configureSession 里按账号的模型列表再设，
  // 免得默认模型在这个账号上没有时 session/new 直接失败
  // 压缩百分比按会话将要用的模型算（不指定模型时就是智能体的 auto）
  newSessionParams: ({ systemPrompt, account, runOptions }) => ({
    _meta: kirocliSessionMeta(systemPrompt ?? '', 'auto', compactPercentFor(account, runOptions?.defaults?.model || 'auto')),
  }),

  // 续聊沿用会话原来的模型；没记到时退到这次的默认模型，再没有就不猜
  // 续聊带了最新系统提示词时重写 remember 内容并使用新提示
  loadSessionParams: ({ sessionId, account, runOptions }) => {
    let prompt: string;
    if (runOptions?.systemPrompt !== undefined) {
      prompt = runOptions.systemPrompt;
      remember(sessionId, prompt, account?.dir);
    } else {
      prompt = recall(sessionId, account?.dir) ?? '';
    }
    return {
      _meta: kirocliSessionMeta(
        prompt,
        'auto',
        compactPercentFor(account, (account && compactStateOf(account).sessions.get(sessionId)) || runOptions?.defaults?.model),
      ),
    };
  },

  handleAgentRequest: (method, _params, { account }) => {
    if (method !== KIRO_ACCESS_TOKEN_METHOD) return undefined;
    if (!auth) return Promise.reject(new Error('Kiro 账号凭据服务未就绪'));
    return auth.accessToken(account.id) as unknown as Promise<Json>;
  },

  // 子代理不做工具权限拦截：全部放行
  handlePermissionRequest: (params) => defaultPermissionResult(params),

  isAuthError: isKirocliAuthError,
  isAuthStderr: (tail) => STDERR_AUTH_RE.test(tail),
  notLoggedInMessage: kirocliNotLoggedInMessage,

  parseModels: (models, at) => {
    const raw = parseKiroCliModels(models?.configOptions);
    if (!raw) return null;
    return {
      list: { models: kirocliDelegateModels(raw), current: raw.currentValue ? { model: raw.currentValue, effort: null } : null, at },
      currentModelId: raw.currentValue ?? undefined,
      raw,
    };
  },

  async configureSession({ session, runOptions: o, isNewSession, sessionResponse, getCachedModels, ensureModels }) {
    const sid = session.sessionId;
    const set = (configId: string, value: string) =>
      session.request('session/set_config_option', { sessionId: sid, configId, value });
    const fresh = sessionResponse ? parseKiroCliModels(sessionResponse.configOptions) : null;
    // 列表是占位的（fresh 为 null）时当前模型照样从 currentValue 读
    const freshCur = sessionResponse ? kiroCliCurrentModel(sessionResponse.configOptions) : null;
    if (isNewSession) {
      remember(sid, o.systemPrompt ?? '', session.account?.dir);
      const raw = fresh ?? (getCachedModels()?.raw as KiroCliModelsRaw | undefined) ?? ((await ensureModels())?.raw as KiroCliModelsRaw | undefined);
      const want = wantModelFor(o.defaults?.model, raw);
      const cur = freshCur ?? session.model ?? null;
      if (want && want !== cur) {
        try {
          await set('model', want);
          session.model = want;
        } catch { /* 沿用当前模型 */ }
      } else if (cur) session.model = cur;
    } else if (sessionResponse) {
      // 刚 load 回来：mode 回到了 vibe，切回委派智能体（会把模型重置成智能体的 model），再把原来的模型设回去
      const before = freshCur ?? session.model ?? null;
      session.model = before ?? undefined;
      try {
        await set('mode', KIROCLI_AGENT_ID);
        session.model = 'auto';
      } catch { /* 沿用 load 返回的模型 */ }
      if (before && before !== 'auto') {
        try {
          await set('model', before);
          session.model = before;
        } catch { /* 保留切换模式后的实际模型 */ }
      }
    }
    if (sessionResponse) await set('contentCollection', 'disabled').catch(() => {});
    if (!session.model) return;
    if (sessionResponse && session.account) noteCompact(session.account, compactStateOf(session.account).sessions, sid, session.model);
    try {
      o.onModel?.({ model: session.model, effort: null });
    } catch { /* 展示出错不影响执行 */ }
  },

  createUsageAdapter: ({ sessionId, model, account }) =>
    new KiroCliUsageAdapter({
      sessionId,
      model,
      window: model ? (compactStateOf(account).windows.get(model) ?? null) : null,
      onWindow: (w) => {
        if (model) noteCompact(account, compactStateOf(account).windows, model, w);
      },
    }),

  onForgetSession(accountId, sessionId) {
    promptBySession.delete(sessionId);
    for (const key of [...compactStates.keys()]) {
      try {
        const parsed = JSON.parse(key) as [string, string | null];
        if (parsed[0] === accountId) compactStates.delete(key);
      } catch { /* ignore */ }
    }
  },

  async compactSession(ctx: AcpCompactContext): Promise<BackendCompactResult> {
    const before = ctx.lastContextTokens();
    const state = compactStateOf(ctx.account);
    const model = state.sessions.get(ctx.sessionId);
    const knownWindow = (model ? state.windows.get(model) : undefined) ?? KIROCLI_DEFAULT_WINDOW;
    let sawCompleted = false;
    let after: number | undefined;
    let resolveCompleted: (() => void) | null = null;
    let resolveUsage: (() => void) | null = null;

    const off = ctx.onSessionUpdate((u) => {
      ctx.onUpdate?.(u);
      if (isKiroSummarizationCompleted(u)) {
        sawCompleted = true;
        resolveCompleted?.();
        return;
      }
      const cu = kiroContextUsageFromUpdate(u, knownWindow);
      if (cu) {
        after = cu.tokens;
        if (model) noteCompact(ctx.account, state.windows, model, cu.window);
        if (sawCompleted) resolveUsage?.();
      }
    });

    const waitFlag = (ms: number, setResolver: (fn: (() => void) | null) => void): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        if (ctx.signal.aborted) return reject(new Error('已取消'));
        const onAbort = () => {
          clearTimeout(timer);
          setResolver(null);
          reject(new Error('已取消'));
        };
        const done = () => {
          clearTimeout(timer);
          ctx.signal.removeEventListener('abort', onAbort);
          setResolver(null);
          resolve();
        };
        const timer = setTimeout(done, ms);
        setResolver(done);
        ctx.signal.addEventListener('abort', onAbort, { once: true });
      });

    try {
      const params: Json = { sessionId: ctx.sessionId };
      if (ctx.instructions?.trim()) params.value = ctx.instructions.trim();
      const res = await ctx.request(KIRO_COMPACT_METHOD, params, { timeoutMs: KIROCLI_COMPACT_TIMEOUT_MS });
      if (res?.success !== true) {
        const detail =
          (typeof res?.error === 'string' && res.error) ||
          (typeof res?.message === 'string' && res.message) ||
          'Kiro CLI 拒绝压缩';
        return { ok: false, ...(before !== undefined ? { before } : {}), detail };
      }
      if (!sawCompleted) {
        await waitFlag(KIROCLI_COMPACT_EVENT_WAIT_MS, (fn) => {
          resolveCompleted = fn;
        });
      }
      if (sawCompleted && after === undefined) {
        await waitFlag(KIROCLI_COMPACT_USAGE_GRACE_MS, (fn) => {
          resolveUsage = fn;
        });
      }
      return {
        ok: true,
        ...(before !== undefined ? { before } : {}),
        ...(after !== undefined ? { after } : {}),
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

/** 服务端共享的 Kiro CLI AcpPool 单例；首次创建时注册退出钩子 */
export function sharedKirocliPool(opts: AcpPoolBaseOptions = {}): AcpPool {
  if (!shared) {
    const pool = new AcpPool({ ...opts, flavor: kirocliAcpFlavor });
    process.once('exit', () => pool.dispose(true));
    shared = pool;
  }
  return shared;
}

export interface KiroCliBackendOptions {
  pool?: AcpPool;
  /** 测试用：固定 CLI 路径（null = 不可用）；不传则每次按需解析 */
  binPath?: string | null;
  resolve?: () => string | null;
  accounts?: AcpAccountSource;
}

export class KiroCliBackend extends AcpBackend {
  constructor(opts: KiroCliBackendOptions = {}) {
    super({
      flavor: kirocliAcpFlavor,
      pool: opts.pool ?? sharedKirocliPool(),
      binPath: opts.binPath,
      resolve: opts.resolve,
      accounts: opts.accounts,
    });
  }
}
