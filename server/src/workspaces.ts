// 工作空间列表与持久化：~/.cosyee/state.json = { workspaces, current, unread }，原子写。
import { isEngineId } from './engine/sessionEngines.js';
import type { EngineId } from './engine/types.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isLockedTool, DEFAULT_SPEECH_EDGE_VOICE, DEFAULT_SPEECH_END_SILENCE_MS, DEFAULT_SPEECH_MONTHLY_CAP_YUAN, DEFAULT_SPEECH_SETTINGS, DEFAULT_SPEECH_VOICE, DEFAULT_SPEECH_VOICE3, DEFAULT_SUBAGENTS, DEFAULT_AUXILIARY_MODELS_CONFIG, DEFAULT_AUXILIARY_TITLE_CONFIG, DEFAULT_AUXILIARY_TRANSLATE_CONFIG, DEFAULT_VIDEO_SETTINGS, copyAuxiliaryModelsConfig, copyAuxiliaryTitleConfig, copyAuxiliaryTranslateConfig, isTranslateLang, ACCOUNT_FAMILIES, isAccountFamily, DELEGATE_ACCOUNT_GROUPS, DELEGATE_BACKEND_IDS, DELEGATE_EFFORTS, MODEL_ALIASES, SKILL_MODES, SKILL_STAGES, SUBAGENT_MODES, backendForGroup, isDelegateAccountGroup, isDelegateBackendId, sanitizeDelegateTuning, type AccountFamily, type AuxiliaryModelsConfig, type AuxiliaryTitleConfig, type AuxiliaryTranslateConfig, type CollabSettings, type DelegateAccountGroup, type DelegateBackendId, type DelegateEffort, type DelegateProbeRecord, type DelegateProbeStale, type DelegateTuning, type Effort, type HandoffChoice, type HandoffPref, type ModelAlias, type PeerOrigin, type PlanStatus, type ReplyMap, type SessionConfig, type SkillMode, type SkillStageKey, type SpeechBillingPolicy, type SpeechPronunciationRule, type SpeechProvider, type SpeechSettings, type StopInfo, type StopKind, type StopState, type SubagentConfig, type SubagentMode, type SubagentRoute, type SubagentRouteStep, type SubagentTypeOverrides, type ToolProfile, type VideoSettings, type Workspace } from '@cosyee/shared';
import { sanitizeIdleCompact, DEFAULT_DELEGATE_MAX_RUNS, DELEGATE_MAX_RUNS_LIMIT, DEFAULT_MAIL_SETTINGS, DEFAULT_VAULT_SETTINGS, isVaultAutoLock, type VaultSettings, type VaultSettingsPatch, DEFAULT_PROMPT_COUNTDOWN, MAIL_AI_BACKENDS, MAIL_SYNC_CHOICES, type IdleCompactSettings, type MailSettings, type PromptCountdownSettings, type SessionOrigin } from '@cosyee/shared';
import { readApiConfig } from './accounts/api-config.js';
import { cosyeeHome, defaultCollabWorkspace, isSafeId, normalizeDir, pathKey } from './paths.js';
import { sanitizeReplies } from './replies.js';
import { ToolProfiles, type ToolProfileState } from './toolProfiles.js';

export interface PlanRecord {
  promptId: string;
  toolUseId?: string;
  status: PlanStatus;
  at: number;
  handoffTo?: string;
  auto?: boolean;
}

export const MAX_PLAN_SESSIONS = 2000;

export interface PlanOrigin {
  sessionId: string;
  toolUseId?: string;
}

interface UnknownSessionConfig {
  engine: string;
  model: string;
  effort: Effort;
  ultracode?: true;
  permissionMode?: 'plan';
}

export interface PersistedState {
  workspaces: Workspace[];
  current: string | null;
  unread: Record<string, true>;
  /** 上次选的模型与思考强度（全局），新会话与未改过配置的会话沿用 */
  defaults: SessionConfig | null;
  /** 按主会话账号 id 记住的最后一次模型配置（模型 + 思考强度）：新会话草稿切到该账号时自动选回 */
  accountConfigs: Record<string, SessionConfig>;
  engineConfigs?: Record<string, SessionConfig>;
  /** 上次新会话底栏选的主代理类型（claude / agy / pi / codex）；缺省按 claude */
  lastDraftEngine?: EngineId;
  /** 上次新会话底栏选的执行账号 id（Claude，兼容旧字段）；下次新建会话默认选它（账号已删除 / 停用 / 未登录时前端忽略） */
  lastDraftAccount?: string;
  /** 按主代理类型记住的上次新会话执行账号 id（claude / agy / pi / codex 各自独立记忆） */
  lastDraftAccounts?: Partial<Record<EngineId, string>>;
  /** 「交给新会话」的设置记忆：key = 原会话交接前的账号 id，值 = 整理用 / 新会话用各一组（账号、模型、思考程度） */
  handoffPrefs: Record<string, HandoffPref>;
  /** 手动置顶：会话 id -> 所属工作空间与置顶时间；一直保留到取消置顶 */
  pinned: Record<string, { cwd: string; pinnedAt: number }>;
  /** 自动置顶：新会话 / 有状态点（橙 / 绿 / 蓝）的会话自动置顶；at = 最近一次状态消失 / 查看 / 活动的时间，无状态后空闲满 15 分钟失效；
   * since = 进入置顶区的时间（决定置顶区里的排列顺序，查看 / 活动不改它；旧数据没有时按 at 补） */
  autoPinned: Record<string, { cwd: string; at: number; since?: number }>;
  /** 已删除（软删除）：会话记录文件原样保留，只是从列表隐藏；title 为删除时的快照 */
  deleted: Record<string, { cwd: string; title: string; deletedAt: number }>;
  /** skill 状态（全局）：启动会话时经 --settings、运行中经 apply_flag_settings 下发；不写 ~/.claude 配置 */
  skillOverrides: Record<string, SkillMode>;
  /**
   * 见过的外部 skill 名（基线）：不在其中、用户也没设过的外部 skill 视为新出现，默认手动并在面板标「新」。
   * 缺省（undefined）= 还没建立基线，此时不做默认手动；首次采集上下文时以当时已有的 skill 建立。
   */
  seenSkills?: string[];
  /** 是否开启内置能力自我优化（默认 true；关闭后不再记录监控与问题，新会话不附带相关提示与工具） */
  evolveEnabled: boolean;
  /** 每个会话最近一次使用的配置（模型 / 思考强度 / ultracode）：发送与切换配置时写入，刷新页面后据此还原 */
  sessionConfigs: Record<string, SessionConfig>;
  /** 未知引擎配置旁路保存，禁止进入运行时配置。 */
  unknownSessionConfigs?: Record<string, UnknownSessionConfig>;
  /**
   * 分支（fork）出来的会话 → 它的来源会话：新会话 id -> { cwd, src, at }。
   * 分支只复制主记录，子代理记录仍在来源会话的 <src>/subagents/ 下，打开分支点之前的子代理面板要顺着这条链去找。
   */
  forks: Record<string, { cwd: string; src: string; at: number }>;
  /** 按会话记录的回复关系：sessionId -> (回复消息 id -> 被回复的原文列表) */
  replies?: Record<string, ReplyMap>;
  /** 被关闭的内置工具名（全局）：启动会话时经 --settings permissions.deny 下发，运行中经 apply_flag_settings */
  disabledTools: string[];
  /** 最近一次 system/init 报告的内置工具名：探测进程收不到 init，服务重启后也要能列出工具 */
  knownTools: string[];
  /** 最近一次从会话记录观测到的懒加载工具名：新会话尚未产生记录或已停用工具的分类兜底 */
  knownDeferredTools: string[];
  /** 被关闭的智能体名（全局）：以 Agent(名字) 并入 permissions.deny 下发 */
  disabledAgents: string[];
  /** 已执行过的子代理出厂预设迁移版本号（< 1 时给各 profile 补齐默认预设） */
  subagentPresets?: number;
  /**
   * 自动压缩窗口（全局，token 数）：经 --settings env.CLAUDE_CODE_AUTO_COMPACT_WINDOW 下发，运行中经 apply_flag_settings；
   * null = 不覆盖（沿用 ~/.claude/settings.json 或 CLI 默认）
   */
  compactWindow: number | null;
  /** 闲置预压缩（全局）；缺省按 IDLE_COMPACT_DEFAULT */
  idleCompact?: IdleCompactSettings;
  /** 子代理配置（全局，旧版镜像字段：与 currentProfile 保持同步，兼容旧版本读取） */
  subagents: SubagentConfig;
  /** 工具 / 子代理设置的版本化快照表（按 id 索引） */
  toolProfiles: Record<string, ToolProfile>;
  /** 当前全局生效的快照 id */
  currentProfile: string;
  /** 首次「新会话生效」提交前的旧全局快照 id（供未显式绑定的已有会话沿用）；null 表示全部一致 */
  legacyProfile: string | null;
  /** 会话 id → 绑定的快照 id（LRU） */
  sessionProfiles: Record<string, string>;
  /**
   * 额外账号（默认账号 = 基础配置目录，不在列表里）；active 为 null 表示默认账号。
   * sessions：会话 id → 它绑定的账号 id（'default' 或添加的账号）；会话按它启动进程，没有绑定的会话用 active（新会话默认账号）。
   * subagent：子代理按类型选用的账号 id（claude 委派用，与主代理模式和当前账号无关；账号不存在时退回 'default'）。
   */
  accounts: {
    list: StoredAccount[];
    active: string | null;
    sessions: Record<string, string>;
    /** @deprecated 旧版兜底字段，仅迁移读取，不再使用 */
    subagent?: { claude: string };
  };
  /** 各账号类型的默认委派账号 id（没设或对应账号不可用时回落为列表第一个） */
  delegateDefaultAccounts: Partial<Record<DelegateAccountGroup, string>>;
  /** 用户停用的账号（按存储族）：保持登录与刷新，但不可选、不可切换、不参与委派 */
  disabledAccounts: Partial<Record<AccountFamily, string[]>>;
  /** 在额度面板显示的账号（`${family}:${id}`）；缺省 = 全部显示，首次设置时按当时全部账号初始化 */
  quotaPanelAccounts?: string[];
  /** 各账号委派同时运行上限（`${family}:${id}` → 整数 1..DELEGATE_MAX_RUNS_LIMIT）；未设置 = 默认 DEFAULT_DELEGATE_MAX_RUNS (12) */
  accountMaxRuns?: Record<string, number>;
  /** 用户从 Cosyee 移除的本机默认账号（claude / codex）：记录移除时的本机登录身份，身份换号后自动失效，绝不删除本机凭据 */
  hiddenLocalAccounts?: Partial<Record<'claude' | 'codex', string>>;
  /** Antigravity（agy）额外账号（默认账号 = 本机系统凭据，不在列表里）；active 为 null 表示默认账号 */
  agyAccounts: { list: StoredAccount[]; active: string | null };
  /** Codex 额外账号（默认账号目录 = ~/.cosyee/codex-accounts/default，不在列表里）；active 为 null 表示默认账号 */
  codexAccounts: { list: StoredAccount[]; active: string | null };
  /** CodeBuddy Code 账号（没有本机默认账号，全部在 Cosyee 里添加：网页登录或复制本机登录） */
  codebuddyAccounts: { list: StoredAccount[]; active: string | null };
  /** DeepSeek Harness 账号（没有本机默认账号，全部在 Cosyee 里添加：开放平台账号或 API Key） */
  dshAccounts: { list: StoredAccount[]; active: string | null };
  /** Pi 账号（只有在 Cosyee 里添加的，没有默认账号）；active 为 null 表示用列表里第一个已登录的 */
  piAccounts: { list: PiStoredAccount[]; active: string | null };
  /** 会话因错误停止的记录（自动重试 / 显示错误原因），按 sessionId 索引 */
  stops: Record<string, StopInfo>;
  /** 执行中的轮次，服务关闭/崩溃后启动时据此补记中断 */
  inflight: Record<string, { cwd: string; at: number }>;
  /** 视频理解设置（时长上限、每日上限） */
  video?: VideoSettings;
  /** 意图确认卡与计划卡的倒计时秒数（10–1800 整数；0 = 不倒计时） */
  promptCountdown?: PromptCountdownSettings;
  /** 语音设置（提供方、音色、语速、自定义热词） */
  speech?: SpeechSettings;
  /** 辅助模型统一设置（翻译、会话标题等） */
  auxiliary?: AuxiliaryModelsConfig;
  /** 邮件模块设置（后台同步间隔、远程图片、AI 整理、微软 OAuth 自定义应用） */
  mail?: MailSettings;
  vault?: VaultSettings;
  /** 委派各后端禁用名单的覆盖（默认在代码里；最终 = 默认 ∪ extraDenied − allowed） */
  delegateTuning?: DelegateTuning;
  /** 各委派后端上次探测启动成本时的 CLI 版本；第一次见到某个后端时直接记下当前版本当基线 */
  delegateProbe?: Partial<Record<DelegateBackendId, DelegateProbeRecord>>;
  /** 按会话记录的计划结局（每会话最多 20 条，总会话上限 2000 淘汰最旧） */
  plans: Record<string, PlanRecord[]>;
  /** 转新会话执行时，新会话 id → 来源会话与计划块 tool_use id */
  planOrigins: Record<string, PlanOrigin>;
  /** 账号「交给新会话」新建的会话：新会话 id → 原会话 id（只记本机交接新建） */
  handoffOrigins: Record<string, { sessionId: string }>;
  /** 本机 session_send 新建会话 id → 原会话 */
  sendOrigins: Record<string, { sessionId: string }>;
  /** 跨机协同来源：sessionId → 来源机器与来源会话（每次请求刷新 title） */
  sessionPeers?: Record<string, PeerOrigin>;
  /** 跨机经 session_send 新建的会话：sessionId → 来源机器名（本机新建不记） */
  sessionCreatedBy?: Record<string, string>;
  /** Skill 五阶段隐藏会话：sessionId → { target, stage }（不进左侧会话列表与置顶） */
  skillOptSessions?: Record<string, { target: string; stage: SkillStageKey }>;
  /** 跨机协同设置（工作空间等） */
  collab?: CollabSettings;
}

export interface StoredAccount {
  /** 短 id，同时是 accountsRoot 下的子目录名 */
  id: string;
  /** 用户起的备注名（工作 / 个人…），可为空 */
  label: string;
  /** 配置目录（绝对路径） */
  dir: string;
  createdAt: number;
  /** 仅服务端用于判重的身份哈希（如邮箱 sha256），绝不下发 */
  identityHash?: string;
  /** 怎么加进来的（目前只有 CodeBuddy 记录：browser = 网页登录，importLocal = 复制本机登录） */
  source?: 'browser' | 'importLocal';
}

/** Pi 账号：一个独立的 PI_CODING_AGENT_DIR + 一个提供方的凭据 */
export interface PiStoredAccount extends StoredAccount {
  /** auth.json 里的提供方 id */
  provider: string;
  authType: 'oauth' | 'apiKey' | 'custom';
  /** 自定义接口的地址（只用于显示主机名） */
  baseUrl?: string;
}

/** 账号 id：只允许短的安全字符（同时是目录名） */
export const ACCOUNT_ID_RE = /^[a-z0-9]{4,32}$/;

/** Pi 提供方 id */
export const PI_PROVIDER_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** skill 名（含插件前缀）：只允许常见字符，避免拼进命令行时出问题 */
export const SKILL_NAME_RE = /^[A-Za-z0-9._:@+/-]{1,200}$/;

/**
 * 工具面板管理的工具名：内置工具（Bash / Read / WebFetch …，字母数字下划线）+ MCP 工具（mcp__<server>__<tool>）。
 */
export const TOOL_NAME_RE = /^(?:(?!mcp__)[A-Za-z][A-Za-z0-9_]{0,63}|mcp__[A-Za-z0-9_-]{1,64}__[A-Za-z][A-Za-z0-9_-]{0,63})$/;

/** 智能体名（Explore / my-reviewer / 插件:名字）：不能含括号、空白，拼成 Agent(名字) 规则才不会歧义 */
export const AGENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/;

/** 自动压缩窗口的允许范围（触发点 = 窗口 - 33k，窗口太小会一直压缩） */
export const COMPACT_WINDOW_MIN = 50_000;
export const COMPACT_WINDOW_MAX = 1_000_000;

/** 合法的压缩窗口原样返回（取整），否则 null */
export function sanitizeCompactWindow(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  const n = Math.round(v);
  return n >= COMPACT_WINDOW_MIN && n <= COMPACT_WINDOW_MAX ? n : null;
}

function validVideoInt(v: unknown, min: number, max: number): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : null;
}

/** 校验各委派后端的探测版本记录 */
export function sanitizeDelegateProbe(v: unknown): Partial<Record<DelegateBackendId, DelegateProbeRecord>> {
  const out: Partial<Record<DelegateBackendId, DelegateProbeRecord>> = {};
  if (!isPlainObj(v)) return out;
  for (const id of DELEGATE_BACKEND_IDS) {
    const r = v[id];
    if (!isPlainObj(r)) continue;
    if (typeof r.version !== 'string' || !r.version.trim() || r.version.length > 100) continue;
    if (typeof r.at !== 'number' || !Number.isFinite(r.at)) continue;
    out[id] = { version: r.version.trim(), at: r.at };
  }
  return out;
}

/** 校验跨机协同来源；字段不全或类型不对返回 null */
export function sanitizePeerOrigin(v: unknown): PeerOrigin | null {
  if (!isPlainObj(v)) return null;
  if (typeof v.machine !== 'string' || typeof v.sessionId !== 'string' || typeof v.title !== 'string') return null;
  const machine = v.machine.trim();
  const sessionId = v.sessionId.trim();
  if (!machine || !sessionId) return null;
  return { machine, sessionId, title: v.title };
}

/** 校验跨机协同设置；空串或非字符串忽略 */
export function sanitizeCollabSettings(v: unknown): CollabSettings {
  if (!isPlainObj(v)) return {};
  if (typeof v.workspace === 'string') {
    const ws = v.workspace.trim();
    if (ws) return { workspace: ws };
  }
  return {};
}

/** 校验并合并倒计时设置（10–1800 的整数，或 0 表示不倒计时）；未提供字段沿用 current，非法值回落默认 */
function validCountdownSeconds(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isInteger(v)) return null;
  if (v === 0 || (v >= 10 && v <= 1800)) return v;
  return null;
}

export function sanitizePromptCountdown(
  patch: unknown,
  current: PromptCountdownSettings = DEFAULT_PROMPT_COUNTDOWN,
): PromptCountdownSettings {
  const base: PromptCountdownSettings = {
    intentSeconds: validCountdownSeconds(current?.intentSeconds) ?? DEFAULT_PROMPT_COUNTDOWN.intentSeconds,
    planSeconds: validCountdownSeconds(current?.planSeconds) ?? DEFAULT_PROMPT_COUNTDOWN.planSeconds,
  };
  if (!isPlainObj(patch)) return base;
  return {
    intentSeconds:
      patch.intentSeconds === undefined
        ? base.intentSeconds
        : (validCountdownSeconds(patch.intentSeconds) ?? DEFAULT_PROMPT_COUNTDOWN.intentSeconds),
    planSeconds:
      patch.planSeconds === undefined
        ? base.planSeconds
        : (validCountdownSeconds(patch.planSeconds) ?? DEFAULT_PROMPT_COUNTDOWN.planSeconds),
  };
}

/** 校验并合并视频理解设置；未提供的字段沿用 current，非法值回落默认 */
export function sanitizeVideoSettings(patch: unknown, current: VideoSettings = DEFAULT_VIDEO_SETTINGS): VideoSettings {
  const base: VideoSettings = {
    maxMinutes: validVideoInt(current?.maxMinutes, 1, 180) ?? DEFAULT_VIDEO_SETTINGS.maxMinutes,
    dailyLimit: validVideoInt(current?.dailyLimit, 1, 100) ?? DEFAULT_VIDEO_SETTINGS.dailyLimit,
  };
  if (!isPlainObj(patch)) return base;
  return {
    maxMinutes: patch.maxMinutes === undefined ? base.maxMinutes : (validVideoInt(patch.maxMinutes, 1, 180) ?? DEFAULT_VIDEO_SETTINGS.maxMinutes),
    dailyLimit: patch.dailyLimit === undefined ? base.dailyLimit : (validVideoInt(patch.dailyLimit, 1, 100) ?? DEFAULT_VIDEO_SETTINGS.dailyLimit),
  };
}

const SPEECH_VOICE_RE = /^[A-Za-z0-9._-]{1,120}$/;

function validSpeechProvider(v: unknown): SpeechProvider | null {
  return v === 'doubao' || v === 'local' ? v : null;
}

function validSpeechVoice(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return SPEECH_VOICE_RE.test(s) ? s : null;
}

function validSpeechSpeed(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  if (v < 0.5 || v > 2.0) return null;
  return Math.round(v * 100) / 100;
}

function validSpeechHotwords(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of v) {
    if (typeof item !== 'string') continue;
    const w = item.trim();
    if (!w || w.length > 64) continue;
    const key = w.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(w);
    if (out.length >= 100) break;
  }
  return out;
}

function validSpeechPronunciation(v: unknown): SpeechPronunciationRule[] | null {
  if (!Array.isArray(v)) return null;
  const out: SpeechPronunciationRule[] = [];
  const seen = new Set<string>();
  for (const item of v) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    if (typeof o.word !== 'string' || typeof o.say !== 'string') continue;
    const word = o.word.trim();
    const say = o.say.trim();
    if (!word || !say || word.length > 64 || say.length > 128 || word.includes('/')) continue;
    if (seen.has(word)) continue;
    seen.add(word);
    out.push({ word, say });
    if (out.length >= 200) break;
  }
  return out;
}

function validSpeechEndSilenceMs(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  const n = Math.round(v);
  if (n < 500 || n > 5000) return null;
  return n;
}

function validSpeechBilling(v: unknown): SpeechBillingPolicy | null {
  return v === 'free-only' || v === 'allow-paid' ? v : null;
}

function validSpeechMonthlyCap(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  if (v < 0 || v > 100_000) return null;
  return Math.round(v * 100) / 100;
}

function validSpeechBool(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null;
}

/** 校验并合并语音设置；未提供的字段沿用 current，非法值回落默认（兼容旧版 state.json 迁移） */
export function sanitizeSpeechSettings(patch: unknown, current: SpeechSettings = DEFAULT_SPEECH_SETTINGS): SpeechSettings {
  const cur = current as Partial<SpeechSettings> | undefined;
  const base: SpeechSettings = {
    provider: validSpeechProvider(cur?.provider) ?? DEFAULT_SPEECH_SETTINGS.provider,
    edgeEnabled: validSpeechBool(cur?.edgeEnabled) ?? DEFAULT_SPEECH_SETTINGS.edgeEnabled,
    edgeVoice: validSpeechVoice(cur?.edgeVoice) ?? DEFAULT_SPEECH_EDGE_VOICE,
    voice3: validSpeechVoice(cur?.voice3) ?? DEFAULT_SPEECH_VOICE3,
    voice: validSpeechVoice(cur?.voice) ?? DEFAULT_SPEECH_VOICE,
    speed: validSpeechSpeed(cur?.speed) ?? DEFAULT_SPEECH_SETTINGS.speed,
    hotwords: validSpeechHotwords(cur?.hotwords) ?? [],
    pronunciation: validSpeechPronunciation(cur?.pronunciation) ?? [],
    endSilenceMs: validSpeechEndSilenceMs(cur?.endSilenceMs) ?? DEFAULT_SPEECH_END_SILENCE_MS,
    billing: validSpeechBilling(cur?.billing) ?? DEFAULT_SPEECH_SETTINGS.billing,
    monthlyCapYuan: validSpeechMonthlyCap(cur?.monthlyCapYuan) ?? DEFAULT_SPEECH_MONTHLY_CAP_YUAN,
  };
  if (!isPlainObj(patch)) return base;
  return {
    provider: patch.provider === undefined ? base.provider : (validSpeechProvider(patch.provider) ?? DEFAULT_SPEECH_SETTINGS.provider),
    edgeEnabled: patch.edgeEnabled === undefined ? base.edgeEnabled : (validSpeechBool(patch.edgeEnabled) ?? DEFAULT_SPEECH_SETTINGS.edgeEnabled),
    edgeVoice: patch.edgeVoice === undefined ? base.edgeVoice : (validSpeechVoice(patch.edgeVoice) ?? DEFAULT_SPEECH_EDGE_VOICE),
    voice3: patch.voice3 === undefined ? base.voice3 : (validSpeechVoice(patch.voice3) ?? DEFAULT_SPEECH_VOICE3),
    voice: patch.voice === undefined ? base.voice : (validSpeechVoice(patch.voice) ?? DEFAULT_SPEECH_VOICE),
    speed: patch.speed === undefined ? base.speed : (validSpeechSpeed(patch.speed) ?? DEFAULT_SPEECH_SETTINGS.speed),
    hotwords: patch.hotwords === undefined ? [...base.hotwords] : (validSpeechHotwords(patch.hotwords) ?? []),
    pronunciation:
      patch.pronunciation === undefined
        ? base.pronunciation.map((p) => ({ ...p }))
        : (validSpeechPronunciation(patch.pronunciation) ?? []),
    endSilenceMs:
      patch.endSilenceMs === undefined
        ? base.endSilenceMs
        : (validSpeechEndSilenceMs(patch.endSilenceMs) ?? DEFAULT_SPEECH_END_SILENCE_MS),
    billing: patch.billing === undefined ? base.billing : (validSpeechBilling(patch.billing) ?? DEFAULT_SPEECH_SETTINGS.billing),
    monthlyCapYuan:
      patch.monthlyCapYuan === undefined
        ? base.monthlyCapYuan
        : (validSpeechMonthlyCap(patch.monthlyCapYuan) ?? DEFAULT_SPEECH_MONTHLY_CAP_YUAN),
  };
}

const DELEGATE_MODEL_RE = /^[A-Za-z0-9._:/@+-]{1,120}$/;
const MAX_SUBAGENT_OVERRIDES = 200;

function sanitizeAgentOverrides<M extends string>(
  raw: unknown,
  checkModel: (m: unknown) => M | null,
): SubagentTypeOverrides<M> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: SubagentTypeOverrides<M> = {};
  let count = 0;
  for (const [name, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_SUBAGENT_OVERRIDES) break;
    if (!AGENT_NAME_RE.test(name)) continue;
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    const item = v as Record<string, unknown>;
    let model: M | null = null;
    if (item.model !== null && item.model !== undefined) {
      model = checkModel(item.model);
      if (model === null) continue;
    }
    let effort: Effort | null = null;
    if (item.effort !== null && item.effort !== undefined) {
      if (!EFFORT_IDS.includes(item.effort as Effort)) continue;
      effort = item.effort as Effort;
    }
    if (model === null && effort === null) continue;
    out[name] = { model, effort };
    count++;
  }
  return count > 0 ? out : undefined;
}

/** 接口提交的子代理配置：顶层结构不合法返回 null；agents 内的非法项静默丢弃 */
export function parseSubagents(v: unknown): SubagentConfig | null {
  if (!isPlainObj(v)) return null;
  const o = v;
  if (!SUBAGENT_MODES.includes(o.mode as SubagentMode)) return null;
  if (!isPlainObj(o.native) || !isPlainObj(o.delegate)) return null;
  if (o.native.agents !== undefined && !isPlainObj(o.native.agents)) return null;
  if (o.delegate.agents !== undefined && !isPlainObj(o.delegate.agents)) return null;
  if (o.hiddenAgents !== undefined && !Array.isArray(o.hiddenAgents)) return null;
  const def = o.delegate.default;
  if (def !== null && def !== undefined && !sanitizeRoute(def)) return null;
  const c = sanitizeSubagents(v);
  const same = o.native.model === c.native.model && o.native.effort === c.native.effort;
  return same ? c : null;
}

function isPlainObj(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === 'object' && !Array.isArray(x);
}

export const ROUTE_ACCOUNT_RE = /^[A-Za-z0-9._-]{1,80}$/;

export interface RouteSanitizeOptions {
  /** 允许把旧格式（backend + accountId，无 group）迁移为新格式（backend + group） */
  migrate?: boolean;
  /** 迁移 backend='claude' 的旧路线时，根据账号 id 判定它实际所属类型（claude / api / kiro） */
  claudeGroup?: (accountId: string) => 'claude' | 'api' | 'kiro';
  /** 迁移旧路线时回调其原来的 accountId，供写入该类型的默认账号 */
  onLegacyAccount?: (group: DelegateAccountGroup, accountId: string) => void;
  /** 内部用：不解析 fallbacks（备选项自己不能再带备选） */
  noFallbacks?: boolean;
}

/** 校验各账号类型的默认委派账号映射 */
export function sanitizeDelegateDefaultAccounts(v: unknown): Partial<Record<DelegateAccountGroup, string>> {
  const out: Partial<Record<DelegateAccountGroup, string>> = {};
  if (!isPlainObj(v)) return out;
  for (const group of DELEGATE_ACCOUNT_GROUPS) {
    const id = v[group];
    if (typeof id === 'string' && ROUTE_ACCOUNT_RE.test(id)) out[group] = id;
  }
  return out;
}

/** 从配置值与当前列表算出该账号类型生效的默认账号 id（没设或不在列表里则回落为列表第一个已登录账号 / 第一个账号） */
export function effectiveDefaultAccount(
  configured: string | undefined,
  allItems: readonly { id: string; loggedIn?: boolean | null; disabled?: boolean }[],
): string | null {
  // 停用的账号不能当默认：配置的默认若已停用则不认，回退时也跳过
  const items = allItems.filter((x) => !x.disabled);
  if (configured && items.some((x) => x.id === configured)) return configured;
  const firstLoggedIn = items.find((x) => x.loggedIn !== false);
  return firstLoggedIn?.id ?? items[0]?.id ?? null;
}

/** 校验停用账号映射：只留合法族、合法 id（ACCOUNT_ID_RE 或 'default'），去重 */
export function sanitizeDisabledAccounts(v: unknown): Partial<Record<AccountFamily, string[]>> {
  const out: Partial<Record<AccountFamily, string[]>> = {};
  if (!isPlainObj(v)) return out;
  for (const family of ACCOUNT_FAMILIES) {
    const raw = v[family];
    if (!Array.isArray(raw)) continue;
    const ids = [...new Set(raw.filter((id): id is string => typeof id === 'string' && (id === 'default' || ACCOUNT_ID_RE.test(id))))];
    if (ids.length) out[family] = ids;
  }
  return out;
}

/** 校验额度面板账号名单：非数组 = undefined（全部显示）；元素须是 `${family}:${id}` 字符串，去重 */
export function sanitizeQuotaPanelAccounts(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const ok = (x: unknown): x is string => {
    if (typeof x !== 'string') return false;
    const i = x.indexOf(':');
    return i > 0 && isAccountFamily(x.slice(0, i)) && x.length > i + 1;
  };
  return [...new Set(v.filter(ok))];
}

/** 校验各账号委派同时运行上限映射：key 须为 `${family}:${id}`，值须为 1..DELEGATE_MAX_RUNS_LIMIT 整数（默认值 12 不存） */
export function sanitizeAccountMaxRuns(v: unknown): Record<string, number> | undefined {
  if (!isPlainObj(v)) return undefined;
  const out: Record<string, number> = {};
  for (const [k, raw] of Object.entries(v)) {
    const i = k.indexOf(':');
    if (i <= 0) continue;
    const family = k.slice(0, i);
    const id = k.slice(i + 1);
    if (!isAccountFamily(family) || !(id === 'default' || ACCOUNT_ID_RE.test(id))) continue;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > DELEGATE_MAX_RUNS_LIMIT) continue;
    if (raw === DEFAULT_DELEGATE_MAX_RUNS) continue;
    out[k] = raw;
  }
  return Object.keys(out).length ? out : undefined;
}

/** 校验被隐藏的本机默认账号映射：只留 claude / codex 的非空身份标识 */
export function sanitizeHiddenLocalAccounts(v: unknown): Partial<Record<'claude' | 'codex', string>> | undefined {
  if (!isPlainObj(v)) return undefined;
  const out: Partial<Record<'claude' | 'codex', string>> = {};
  for (const k of ['claude', 'codex'] as const) {
    const raw = v[k];
    if (typeof raw === 'string') {
      const s = raw.trim().slice(0, 256);
      if (s) out[k] = s;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/** 一条委派路线：类型（group）不合法返回 null；模型、强度不合法落回 null（= 默认）。claude 仅允许 Effort，kirocli 不支持强度 */
export function sanitizeRoute(v: unknown, opts?: RouteSanitizeOptions): SubagentRoute | null {
  if (!isPlainObj(v)) return null;
  let group: DelegateAccountGroup | null = null;
  if (isDelegateAccountGroup(v.group)) {
    const expected = backendForGroup(v.group);
    if (v.backend !== undefined && v.backend !== expected) return null;
    group = v.group;
  } else if (opts?.migrate && isDelegateBackendId(v.backend) && typeof v.accountId === 'string' && ROUTE_ACCOUNT_RE.test(v.accountId)) {
    group = v.backend === 'claude' ? (opts.claudeGroup?.(v.accountId) ?? 'claude') : v.backend;
    opts.onLegacyAccount?.(group, v.accountId);
  } else {
    return null;
  }
  const backend = backendForGroup(group);
  // Kiro CLI 没有思考强度参数
  const allowedEfforts: readonly string[] = backend === 'claude' ? EFFORT_IDS : backend === 'kirocli' ? [] : DELEGATE_EFFORTS;
  const pinAccount = typeof v.pinAccount === 'string' && ROUTE_ACCOUNT_RE.test(v.pinAccount) ? v.pinAccount : undefined;
  const fallbacks = opts?.noFallbacks ? [] : sanitizeRouteSteps(v.fallbacks, group);
  return {
    backend,
    group,
    ...(pinAccount ? { pinAccount } : {}),
    model: typeof v.model === 'string' && DELEGATE_MODEL_RE.test(v.model) ? v.model : null,
    effort: typeof v.effort === 'string' && allowedEfforts.includes(v.effort) ? (v.effort as DelegateEffort) : null,
    ...(fallbacks.length ? { fallbacks } : {}),
  };
}

/**
 * 备选账号类型链：非数组 = 空；丢弃非法项（group 不合法、model / effort 不合法的落回 null），
 * 同一条路线里 group 只出现一次（主类型与前面的项都算，按 group 去重而不是 backend），数量不超过 group 总数。
 */
export function sanitizeRouteSteps(v: unknown, mainGroup: DelegateAccountGroup): SubagentRouteStep[] {
  if (!Array.isArray(v)) return [];
  const seen = new Set<DelegateAccountGroup>([mainGroup]);
  const out: SubagentRouteStep[] = [];
  for (const item of v) {
    if (out.length >= DELEGATE_ACCOUNT_GROUPS.length - 1) break;
    if (!isPlainObj(item) || !isDelegateAccountGroup(item.group) || seen.has(item.group)) continue;
    const r = sanitizeRoute({ group: item.group, model: item.model, effort: item.effort }, { noFallbacks: true });
    if (!r) continue;
    seen.add(r.group);
    out.push({ group: r.group, model: r.model, effort: r.effort });
  }
  return out;
}

/** 辅助模型·翻译设置：结构或路线不合法返回 null；保留 effort 与单层去重 fallbacks */
export function sanitizeAuxiliaryTranslateConfig(v: unknown): AuxiliaryTranslateConfig | null {
  if (!isPlainObj(v)) return null;
  let route: SubagentRoute | null = null;
  if (v.route !== null && v.route !== undefined) {
    route = sanitizeRoute(v.route);
    if (!route) return null;
  }
  const target = isTranslateLang(v.target) ? v.target : DEFAULT_AUXILIARY_TRANSLATE_CONFIG.target;
  let alt = isTranslateLang(v.alt) ? v.alt : DEFAULT_AUXILIARY_TRANSLATE_CONFIG.alt;
  if (alt === target) alt = target === 'zh' ? 'en' : 'zh';
  return {
    route,
    warm: v.warm === undefined ? DEFAULT_AUXILIARY_TRANSLATE_CONFIG.warm : v.warm === true,
    target,
    alt,
  };
}

/** 辅助模型·会话标题设置：结构或路线不合法返回 null；保留 effort 与单层去重 fallbacks */
export function sanitizeAuxiliaryTitleConfig(v: unknown): AuxiliaryTitleConfig | null {
  if (!isPlainObj(v)) return null;
  let route: SubagentRoute | null = null;
  if (v.route !== null && v.route !== undefined) {
    route = sanitizeRoute(v.route);
    if (!route) return null;
  }
  return { route };
}

/** 辅助模型统一设置：非对象返回 null；显式传入非法子项返回 null，未传子项使用默认值 */
export function sanitizeAuxiliaryConfig(v: unknown): AuxiliaryModelsConfig | null {
  if (!isPlainObj(v)) return null;
  const translate = v.translate !== undefined
    ? sanitizeAuxiliaryTranslateConfig(v.translate)
    : copyAuxiliaryTranslateConfig(DEFAULT_AUXILIARY_TRANSLATE_CONFIG);
  if (!translate) return null;
  const title = v.title !== undefined
    ? sanitizeAuxiliaryTitleConfig(v.title)
    : copyAuxiliaryTitleConfig(DEFAULT_AUXILIARY_TITLE_CONFIG);
  if (!title) return null;
  return { translate, title };
}

const MAIL_GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAIL_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const MAIL_TENANT_NAMED = new Set(['consumers', 'organizations', 'common']);

export function copyVaultSettings(settings: VaultSettings): VaultSettings {
  return structuredClone(settings);
}

export function sanitizeVaultSettings(v: unknown, base = DEFAULT_VAULT_SETTINGS): VaultSettings {
  const out = copyVaultSettings(base);
  if (isPlainObj(v) && 'autoLock' in v) {
    const { value, unit } = isVaultAutoLock(v.autoLock) ? v.autoLock : DEFAULT_VAULT_SETTINGS.autoLock;
    out.autoLock = { value, unit };
  }
  if (!isPlainObj(v) || !isPlainObj(v.ai)) return out;
  for (const key of ['organize', 'search'] as const) {
    const config = v.ai[key];
    if (!isPlainObj(config)) continue;
    if (typeof config.enabled === 'boolean') out.ai[key].enabled = config.enabled;
    if (key === 'organize' && config.imageRoute !== undefined) {
      const r = isPlainObj(config.imageRoute) && config.imageRoute.backend === 'pi'
        ? sanitizeRoute(config.imageRoute, { noFallbacks: true }) : null;
      out.ai.organize.imageRoute = r
        ? { backend: r.backend, group: r.group, model: r.model, effort: r.effort } : null;
    }
    if (config.route !== undefined) {
      const r = sanitizeRoute(config.route, { noFallbacks: true });
      out.ai[key].route = r ? { backend: r.backend, group: r.group, model: r.model, effort: r.effort } : null;
    }
  }
  return out;
}

export function copyMailSettings(c: MailSettings): MailSettings {
  const digest = c.digest ?? DEFAULT_MAIL_SETTINGS.digest;
  return {
    syncMinutes: c.syncMinutes,
    remoteImages: c.remoteImages,
    ai: {
      enabled: c.ai.enabled,
      route: c.ai.route ? { ...c.ai.route } : null,
    },
    digest: {
      frequency: digest.frequency,
      hour: digest.hour,
      minute: digest.minute,
      weekday: digest.weekday,
      route: digest.route ? { ...digest.route } : null,
    },
    msClientId: c.msClientId,
    msTenant: c.msTenant,
  };
}

const MAIL_DIGEST_FREQS = new Set(['off', 'daily', 'weekly']);

/** 邮件设置校验：非法字段落回 base（默认 DEFAULT_MAIL_SETTINGS） */
export function sanitizeMailSettings(v: unknown, base: MailSettings = DEFAULT_MAIL_SETTINGS): MailSettings {
  const out = copyMailSettings(base);
  if (!isPlainObj(v)) return out;

  if (typeof v.syncMinutes === 'number' && (MAIL_SYNC_CHOICES as readonly number[]).includes(v.syncMinutes)) {
    out.syncMinutes = v.syncMinutes;
  }
  if (typeof v.remoteImages === 'boolean') {
    out.remoteImages = v.remoteImages;
  }
  if (isPlainObj(v.ai)) {
    if (typeof v.ai.enabled === 'boolean') {
      out.ai.enabled = v.ai.enabled;
    }
    if (v.ai.route === null) {
      out.ai.route = null;
    } else if (v.ai.route !== undefined) {
      const r = sanitizeRoute(v.ai.route, { noFallbacks: true });
      out.ai.route = r && MAIL_AI_BACKENDS.includes(r.backend)
        ? { backend: r.backend, group: r.group, model: r.model, effort: r.effort }
        : null;
    }
  }
  if (isPlainObj(v.digest)) {
    if (typeof v.digest.frequency === 'string' && MAIL_DIGEST_FREQS.has(v.digest.frequency)) {
      out.digest.frequency = v.digest.frequency as MailSettings['digest']['frequency'];
    }
    if (typeof v.digest.hour === 'number' && Number.isInteger(v.digest.hour) && v.digest.hour >= 0 && v.digest.hour <= 23) {
      out.digest.hour = v.digest.hour;
    }
    if (typeof v.digest.minute === 'number' && Number.isInteger(v.digest.minute) && v.digest.minute >= 0 && v.digest.minute <= 59) {
      out.digest.minute = v.digest.minute;
    }
    if (typeof v.digest.weekday === 'number' && Number.isInteger(v.digest.weekday) && v.digest.weekday >= 0 && v.digest.weekday <= 6) {
      out.digest.weekday = v.digest.weekday;
    }
    if (v.digest.route === null) {
      out.digest.route = null;
    } else if (v.digest.route !== undefined) {
      const r = sanitizeRoute(v.digest.route, { noFallbacks: true });
      out.digest.route = r && MAIL_AI_BACKENDS.includes(r.backend)
        ? { backend: r.backend, group: r.group, model: r.model, effort: r.effort }
        : null;
    }
  }
  if (typeof v.msClientId === 'string') {
    const trimmed = v.msClientId.trim();
    if (trimmed === '' || MAIL_GUID_RE.test(trimmed)) {
      out.msClientId = trimmed;
    }
  }
  if (typeof v.msTenant === 'string') {
    const trimmed = v.msTenant.trim();
    const lower = trimmed.toLowerCase();
    if (trimmed === '' || MAIL_TENANT_NAMED.has(lower) || MAIL_GUID_RE.test(trimmed) || MAIL_DOMAIN_RE.test(trimmed)) {
      out.msTenant = MAIL_TENANT_NAMED.has(lower) ? lower : trimmed;
    }
  }
  return out;
}

/** 子代理配置：非法的字段落回默认值；agents 内的非法项或全 null 项直接丢弃 */
export function sanitizeSubagents(v: unknown, opts?: RouteSanitizeOptions): SubagentConfig {
  const obj = (x: unknown): Record<string, unknown> => (isPlainObj(x) ? x : {});
  const root = obj(v);
  const native = obj(root.native);
  const delegate = obj(root.delegate);
  const d = DEFAULT_SUBAGENTS;
  const checkAlias = (m: unknown): ModelAlias | null => (MODEL_ALIASES.includes(m as ModelAlias) ? (m as ModelAlias) : null);
  const nativeAgents = sanitizeAgentOverrides(native.agents, checkAlias);
  // 先处理默认路线再处理各类型路线，确保迁移时默认路线的旧 accountId 优先成为该类型的默认账号
  const defRoute = sanitizeRoute(delegate.default, opts);
  const routes: Record<string, SubagentRoute> = {};
  let count = 0;
  for (const [name, r] of Object.entries(obj(delegate.agents))) {
    if (count >= MAX_SUBAGENT_OVERRIDES) break;
    if (!AGENT_NAME_RE.test(name)) continue;
    const route = sanitizeRoute(r, opts);
    if (!route) continue;
    routes[name] = route;
    count++;
  }
  let hiddenAgents: string[] | undefined;
  if (Array.isArray(root.hiddenAgents)) {
    const seen = new Set<string>();
    for (const item of root.hiddenAgents) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
    }
    if (seen.size) hiddenAgents = [...seen];
  }
  return {
    mode: SUBAGENT_MODES.includes(root.mode as SubagentMode) ? (root.mode as SubagentMode) : d.mode,
    native: {
      model: MODEL_ALIASES.includes(native.model as ModelAlias) ? (native.model as ModelAlias) : d.native.model,
      effort: EFFORT_IDS.includes(native.effort as Effort) ? (native.effort as Effort) : d.native.effort,
      ...(nativeAgents ? { agents: nativeAgents } : {}),
    },
    delegate: {
      default: defRoute,
      ...(count ? { agents: routes } : {}),
    },
    ...(hiddenAgents ? { hiddenAgents } : {}),
  };
}

/**
 * 旧版（kind = native / claude / agy / codex，每个后端一份默认模型与按类型覆盖）转成新版：
 * kind 不是 native 的转成 delegate，默认路线用原来选的后端（Claude 用 subagent.claude 那个账号，agy 用当前账号），
 * 该后端的按类型覆盖搬成各类型自己的路线（没写的字段跟随该后端的默认）。codex 没有接入：退回原生。
 */
function migrateLegacySubagents(old: Record<string, unknown>, raw: Record<string, unknown>, opts: RouteSanitizeOptions): SubagentConfig {
  const obj = (x: unknown): Record<string, unknown> => (isPlainObj(x) ? x : {});
  const native = obj(old.native);
  const base = sanitizeSubagents({ mode: 'native', native, delegate: { default: null } });
  const kind = old.kind;
  if (kind !== 'claude' && kind !== 'agy') return base;
  const accounts = obj(raw.accounts);
  const agy = obj(raw.agyAccounts);
  let accountId: string | null;
  if (kind === 'claude') {
    const sub = obj(accounts.subagent).claude;
    accountId = typeof sub === 'string' && sub ? sub : 'default';
  } else {
    const list = Array.isArray(agy.list) ? (agy.list as unknown[]) : [];
    const first = list.map((a) => obj(a).id).find((id): id is string => typeof id === 'string');
    accountId = typeof agy.active === 'string' && agy.active ? agy.active : (first ?? null);
  }
  if (!accountId) return base;
  const sec = obj(old[kind]);
  const def = sanitizeRoute({ backend: kind, accountId, model: sec.model, effort: sec.effort }, opts);
  if (!def) return base;
  const agents: Record<string, unknown> = {};
  for (const [name, ov] of Object.entries(obj(sec.agents))) {
    const o = obj(ov);
    agents[name] = { backend: def.backend, group: def.group, model: o.model ?? def.model, effort: o.effort ?? def.effort };
  }
  return sanitizeSubagents({ mode: 'delegate', native, delegate: { default: def, agents } }, opts);
}

/** 从持久化对象读取子代理配置；旧版（kind 结构或带 accountId 的旧路线）转成新版；没有 subagents 时从更早的 agentModels + nativeAgents 迁移 */
export function migrateSubagents(raw: Record<string, unknown>, opts?: RouteSanitizeOptions): SubagentConfig {
  const mOpts: RouteSanitizeOptions = { migrate: true, ...opts };
  if (isPlainObj(raw.subagents)) {
    const sub = raw.subagents;
    if (sub.mode === undefined && sub.kind !== undefined) return migrateLegacySubagents(sub, raw, mOpts);
    return sanitizeSubagents(sub, mOpts);
  }
  const old = isPlainObj(raw.agentModels) ? raw.agentModels : {};
  return migrateLegacySubagents({ kind: raw.nativeAgents === false ? 'agy' : 'native', native: old.claude, agy: old.agy }, raw, mOpts);
}

const MODEL_ID_RE = /^[A-Za-z0-9._\[\]-]{1,100}$/;
const IDENTITY_HASH_RE = /^[0-9a-f]{64}$/;

/** 补齐出厂子代理预设中缺少的键（已有键原样保留） */
function applySubagentPresets(cfg: SubagentConfig): void {
  const defNative = DEFAULT_SUBAGENTS.native.agents;
  if (defNative) {
    const na = (cfg.native.agents ??= {});
    for (const [k, v] of Object.entries(defNative)) {
      if (!(k in na)) na[k] = { ...v };
    }
  }
  const defDelegate = DEFAULT_SUBAGENTS.delegate.agents;
  if (defDelegate) {
    const da = (cfg.delegate.agents ??= {});
    for (const [k, v] of Object.entries(defDelegate)) {
      if (!(k in da)) da[k] = { ...v };
    }
  }
}

const SUBAGENT_PRESETS_V2_KEYS = ['ui-review'] as const;

/** v2 预设迁移：为已有配置补齐新增的 ui-review 委派路线（已有键原样保留，不碰其它类型） */
function applySubagentPresetsV2(cfg: SubagentConfig): void {
  const defDelegate = DEFAULT_SUBAGENTS.delegate.agents;
  if (!defDelegate) return;
  const da = (cfg.delegate.agents ??= {});
  for (const k of SUBAGENT_PRESETS_V2_KEYS) {
    const v = defDelegate[k];
    if (v && !(k in da)) da[k] = { ...v };
  }
}

function emptyState(): PersistedState {
  const subagents = structuredClone(DEFAULT_SUBAGENTS);
  const profiles = ToolProfiles.migrate({ subagents, disabledTools: [], disabledAgents: [] });
  return { workspaces: [], current: null, unread: {}, defaults: null, accountConfigs: {}, handoffPrefs: {}, pinned: {}, autoPinned: {}, deleted: {}, skillOverrides: {}, evolveEnabled: true, sessionConfigs: {}, forks: {}, replies: {}, disabledTools: [], knownTools: [], knownDeferredTools: [], disabledAgents: [], subagentPresets: 2, compactWindow: null, subagents, ...profiles, accounts: { list: [], active: null, sessions: {} }, delegateDefaultAccounts: {}, disabledAccounts: {}, agyAccounts: { list: [], active: null }, codexAccounts: { list: [], active: null }, codebuddyAccounts: { list: [], active: null }, dshAccounts: { list: [], active: null }, piAccounts: { list: [], active: null }, stops: {}, inflight: {}, video: { ...DEFAULT_VIDEO_SETTINGS }, speech: { ...DEFAULT_SPEECH_SETTINGS, hotwords: [] }, auxiliary: copyAuxiliaryModelsConfig(DEFAULT_AUXILIARY_MODELS_CONFIG), mail: copyMailSettings(DEFAULT_MAIL_SETTINGS), vault: copyVaultSettings(DEFAULT_VAULT_SETTINGS), delegateTuning: { extraDenied: {}, allowed: {} }, delegateProbe: {}, plans: {}, planOrigins: {}, handoffOrigins: {}, sendOrigins: {}, sessionPeers: {}, sessionCreatedBy: {}, skillOptSessions: {}, collab: {} };
}

function entries(v: unknown): [string, Record<string, unknown>][] {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return [];
  const out: [string, Record<string, unknown>][] = [];
  for (const [k, e] of Object.entries(v as Record<string, unknown>)) {
    if (e && typeof e === 'object' && typeof (e as Record<string, unknown>).cwd === 'string') out.push([k, e as Record<string, unknown>]);
  }
  return out;
}

const num = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

function sanitize(raw: unknown): PersistedState {
  const s = emptyState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return s;
  const o = raw as Record<string, unknown>;
  if (Array.isArray(o.workspaces)) {
    for (const w of o.workspaces) {
      if (w && typeof (w as Workspace).path === 'string') {
        const p = (w as Workspace).path;
        s.workspaces.push({ path: p, name: typeof (w as Workspace).name === 'string' ? (w as Workspace).name : workspaceName(p) });
      }
    }
  }
  if (typeof o.current === 'string') s.current = o.current;
  if (o.unread && typeof o.unread === 'object') {
    for (const [k, v] of Object.entries(o.unread as Record<string, unknown>)) if (v) s.unread[k] = true;
  }
  const d = o.defaults as Record<string, unknown> | undefined;
  if (d && typeof d.model === 'string' && /^[A-Za-z0-9._\[\]-]{1,100}$/.test(d.model) && EFFORT_IDS.includes(d.effort as Effort)) {
    s.defaults = { model: d.model, effort: d.effort as Effort };
  }
  if (o.engineConfigs && typeof o.engineConfigs === 'object') {
    for (const [key, c] of Object.entries(o.engineConfigs as Record<string, SessionConfig>)) {
      if (!c || !['agy', 'pi', 'codex'].includes(c.engine ?? '') || !key.startsWith(c.engine + ':')) continue;
      if (typeof c.model !== 'string' || !c.model.trim() || !EFFORT_IDS.includes(c.effort)) continue;
      (s.engineConfigs ??= {})[key] = { engine: c.engine, model: c.model, effort: c.effort };
    }
  }
  if (o.accountConfigs && typeof o.accountConfigs === 'object' && !Array.isArray(o.accountConfigs)) {
    for (const [aid, v] of Object.entries(o.accountConfigs as Record<string, unknown>)) {
      const c = v as Record<string, unknown> | null;
      if (!(aid === 'default' || ACCOUNT_ID_RE.test(aid)) || !c || typeof c !== 'object') continue;
      if (typeof c.model !== 'string' || !MODEL_ID_RE.test(c.model) || !EFFORT_IDS.includes(c.effort as Effort)) continue;
      s.accountConfigs[aid] = { model: c.model, effort: c.effort as Effort };
    }
  }
  if (isEngineId(o.lastDraftEngine)) {
    s.lastDraftEngine = o.lastDraftEngine;
  }
  if (typeof o.lastDraftAccount === 'string' && (o.lastDraftAccount === 'default' || ACCOUNT_ID_RE.test(o.lastDraftAccount))) {
    s.lastDraftAccount = o.lastDraftAccount;
  }
  if (o.lastDraftAccounts && typeof o.lastDraftAccounts === 'object' && !Array.isArray(o.lastDraftAccounts)) {
    for (const [eng, aid] of Object.entries(o.lastDraftAccounts as Record<string, unknown>)) {
      if (!isEngineId(eng) || typeof aid !== 'string') continue;
      if (!(aid === 'default' || ACCOUNT_ID_RE.test(aid))) continue;
      (s.lastDraftAccounts ??= {})[eng] = aid;
    }
  }
  // 兼容同步：旧 state.json 只有 lastDraftAccount，或只写了 lastDraftAccounts.claude 时保持两边一致
  if (s.lastDraftAccount && !s.lastDraftAccounts?.claude) {
    (s.lastDraftAccounts ??= {}).claude = s.lastDraftAccount;
  } else if (!s.lastDraftAccount && s.lastDraftAccounts?.claude) {
    s.lastDraftAccount = s.lastDraftAccounts.claude;
  }
  for (const [id, e] of entries(o.pinned)) s.pinned[id] = { cwd: e.cwd as string, pinnedAt: num(e.pinnedAt, 0) };
  for (const [id, e] of entries(o.autoPinned)) {
    s.autoPinned[id] = { cwd: e.cwd as string, at: num(e.at, 0) };
    if (typeof e.since === 'number') s.autoPinned[id]!.since = e.since;
  }
  for (const [id, e] of entries(o.deleted)) {
    s.deleted[id] = { cwd: e.cwd as string, title: typeof e.title === 'string' ? e.title : '', deletedAt: num(e.deletedAt, 0) };
  }
  if (o.skillOverrides && typeof o.skillOverrides === 'object' && !Array.isArray(o.skillOverrides)) {
    for (const [k, v] of Object.entries(o.skillOverrides as Record<string, unknown>)) {
      if (SKILL_NAME_RE.test(k) && SKILL_MODES.includes(v as SkillMode)) s.skillOverrides[k] = v as SkillMode;
    }
  }
  if (Array.isArray(o.seenSkills)) {
    s.seenSkills = [...new Set(o.seenSkills.filter((k): k is string => typeof k === 'string' && SKILL_NAME_RE.test(k)))];
  }
  // 旧状态里的 evolveSkills 字段不再使用，读到时直接忽略
  if (typeof o.evolveEnabled === 'boolean') s.evolveEnabled = o.evolveEnabled;
  if (o.sessionConfigs && typeof o.sessionConfigs === 'object' && !Array.isArray(o.sessionConfigs)) {
    for (const [sid, v] of Object.entries(o.sessionConfigs as Record<string, unknown>)) {
      const c = v as Record<string, unknown> | null;
      if (!isSafeId(sid) || !c || typeof c !== 'object') continue;
      const engine = c.engine === 'agy' || c.engine === 'pi' || c.engine === 'codex' ? c.engine : undefined;
      if (typeof c.model !== 'string' || !(engine ? c.model.trim() : MODEL_ID_RE.test(c.model)) || !EFFORT_IDS.includes(c.effort as Effort)) {
        if (typeof c.engine === 'string' && c.engine !== 'claude' && typeof c.model === 'string' && c.model.trim() && EFFORT_IDS.includes(c.effort as Effort)) {
          (s.unknownSessionConfigs ??= {})[sid] = { engine: c.engine, model: c.model, effort: c.effort as Effort, ...(c.ultracode === true ? { ultracode: true } : {}), ...(c.permissionMode === 'plan' ? { permissionMode: 'plan' } : {}) };
        }
        continue;
      }
      s.sessionConfigs[sid] = {
        ...(engine ? { engine } : {}),
        model: c.model,
        effort: c.effort as Effort,
        ...(c.ultracode === true ? { ultracode: true } : {}),
        ...(c.permissionMode === 'plan' ? { permissionMode: 'plan' as const } : {}), // 只认 plan / auto，auto 是缺省不存
      };
    }
  }
  for (const [id, e] of entries(o.forks)) {
    if (!isSafeId(id) || !isSafeId(e.src) || e.src === id) continue;
    s.forks[id] = { cwd: e.cwd as string, src: e.src, at: num(e.at, 0) };
  }
  if (o.plans && typeof o.plans === 'object' && !Array.isArray(o.plans)) {
    for (const [sid, v] of Object.entries(o.plans as Record<string, unknown>)) {
      if (!isSafeId(sid) || !Array.isArray(v)) continue;
      const list: PlanRecord[] = [];
      for (const item of v) {
        const r = item as Record<string, unknown> | null;
        if (!r || typeof r !== 'object') continue;
        if (typeof r.promptId !== 'string' || !r.promptId) continue;
        if (!PLAN_STATUSES.includes(r.status as PlanStatus)) continue;
        const rec: PlanRecord = {
          promptId: r.promptId,
          status: r.status as PlanStatus,
          at: num(r.at, 0),
        };
        if (typeof r.toolUseId === 'string' && r.toolUseId.length > 0) rec.toolUseId = r.toolUseId;
        if (typeof r.handoffTo === 'string' && isSafeId(r.handoffTo)) rec.handoffTo = r.handoffTo;
        if (r.auto === true) rec.auto = true;
        list.push(rec);
      }
      if (list.length > 0) s.plans[sid] = list.slice(-20);
    }
  }
  if (o.planOrigins && typeof o.planOrigins === 'object' && !Array.isArray(o.planOrigins)) {
    for (const [newId, v] of Object.entries(o.planOrigins as Record<string, unknown>)) {
      const e = v as Record<string, unknown> | null;
      if (!isSafeId(newId) || !e || typeof e !== 'object') continue;
      if (typeof e.sessionId !== 'string' || !isSafeId(e.sessionId) || e.sessionId === newId) continue;
      const origin: PlanOrigin = { sessionId: e.sessionId };
      if (typeof e.toolUseId === 'string' && e.toolUseId.length > 0) origin.toolUseId = e.toolUseId;
      s.planOrigins[newId] = origin;
    }
  }
  for (const key of ['handoffOrigins', 'sendOrigins'] as const) {
    const origins = o[key];
    if (!origins || typeof origins !== 'object' || Array.isArray(origins)) continue;
    const entries = Object.entries(origins).filter(([newId, v]) => {
      const e = v as Record<string, unknown> | null;
      return isSafeId(newId) && e && typeof e === 'object' &&
        typeof e.sessionId === 'string' && isSafeId(e.sessionId) && e.sessionId !== newId;
    });
    for (const [newId, e] of entries.slice(key === 'sendOrigins' ? -MAX_PLAN_SESSIONS : 0)) {
      s[key][newId] = { sessionId: (e as { sessionId: string }).sessionId };
    }
  }
  s.replies = sanitizeReplies(o.replies);
  if (Array.isArray(o.disabledTools)) {
    for (const t of o.disabledTools) {
      if (typeof t === 'string' && TOOL_NAME_RE.test(t) && !isLockedTool(t) && !s.disabledTools.includes(t)) s.disabledTools.push(t);
    }
  }
  if (Array.isArray(o.disabledAgents)) {
    for (const t of o.disabledAgents) {
      if (typeof t === 'string' && AGENT_NAME_RE.test(t) && !s.disabledAgents.includes(t)) s.disabledAgents.push(t);
    }
  }
  if (Array.isArray(o.knownTools)) {
    for (const t of o.knownTools) {
      if (typeof t === 'string' && TOOL_NAME_RE.test(t) && !s.knownTools.includes(t)) s.knownTools.push(t);
    }
  }
  if (Array.isArray(o.knownDeferredTools)) {
    for (const t of o.knownDeferredTools) {
      if (typeof t === 'string' && TOOL_NAME_RE.test(t) && !s.knownDeferredTools.includes(t)) s.knownDeferredTools.push(t);
    }
  }
  s.compactWindow = sanitizeCompactWindow(o.compactWindow);
  s.idleCompact = sanitizeIdleCompact(o.idleCompact);
  // 先读 accounts.list，供下面迁移旧路线（backend='claude' + accountId）判定账号实际类型（claude / api / kiro）
  const acc = o.accounts as Record<string, unknown> | undefined;
  if (acc && typeof acc === 'object') {
    if (Array.isArray(acc.list)) {
      for (const a of acc.list as Record<string, unknown>[]) {
        if (!a || typeof a !== 'object') continue;
        if (typeof a.id !== 'string' || !ACCOUNT_ID_RE.test(a.id) || typeof a.dir !== 'string' || !path.isAbsolute(a.dir)) continue;
        if (s.accounts.list.some((x) => x.id === a.id)) continue;
        s.accounts.list.push({
          id: a.id,
          label: typeof a.label === 'string' ? a.label.slice(0, 40) : '',
          dir: a.dir,
          createdAt: num(a.createdAt, 0),
        });
      }
    }
    if (typeof acc.active === 'string' && s.accounts.list.some((x) => x.id === acc.active)) s.accounts.active = acc.active;
    if (acc.sessions && typeof acc.sessions === 'object' && !Array.isArray(acc.sessions)) {
      for (const [sid, v] of Object.entries(acc.sessions as Record<string, unknown>)) {
        if (!isSafeId(sid) || typeof v !== 'string') continue;
        // 保留已移除账号的绑定（打开会话时据此提示重选账号），只校验 id 格式合法
        if (v === 'default' || ACCOUNT_ID_RE.test(v)) s.accounts.sessions[sid] = v;
      }
    }
    // 旧版会话级覆盖 pins 迁移成会话绑定（幂等）：pin 覆盖 sessions[sid]；once 只在没有绑定时写入；之后 pins 与 mode 都丢弃
    if (acc.pins && typeof acc.pins === 'object' && !Array.isArray(acc.pins)) {
      const onces: Array<[string, string]> = [];
      for (const [sid, v] of Object.entries(acc.pins as Record<string, unknown>)) {
        if (!isSafeId(sid) || !v || typeof v !== 'object' || Array.isArray(v)) continue;
        const p = v as Record<string, unknown>;
        if (typeof p.account !== 'string') continue;
        if (p.account !== 'default' && !s.accounts.list.some((x) => x.id === p.account)) continue;
        if (p.kind === 'pin') s.accounts.sessions[sid] = p.account;
        else if (p.kind === 'once') onces.push([sid, p.account]);
      }
      for (const [sid, account] of onces) if (!(sid in s.accounts.sessions)) s.accounts.sessions[sid] = account;
    }
  }
  s.delegateDefaultAccounts = sanitizeDelegateDefaultAccounts(o.delegateDefaultAccounts);
  s.disabledAccounts = sanitizeDisabledAccounts(o.disabledAccounts);
  const quotaPanel = sanitizeQuotaPanelAccounts(o.quotaPanelAccounts);
  if (quotaPanel) s.quotaPanelAccounts = quotaPanel;
  const accountMaxRuns = sanitizeAccountMaxRuns(o.accountMaxRuns);
  if (accountMaxRuns) s.accountMaxRuns = accountMaxRuns;
  const hiddenLocal = sanitizeHiddenLocalAccounts(o.hiddenLocalAccounts);
  if (hiddenLocal) s.hiddenLocalAccounts = hiddenLocal;
  const claudeGroupOf = (accountId: string): 'claude' | 'api' | 'kiro' => {
    if (accountId === 'default') return 'claude';
    const found = s.accounts.list.find((x) => x.id === accountId);
    if (!found) return 'claude';
    const api = readApiConfig(found.dir);
    if (api?.kiro) return 'kiro';
    if (api) return 'api';
    return 'claude';
  };
  const routeMigrateOpts: RouteSanitizeOptions = {
    migrate: true,
    claudeGroup: claudeGroupOf,
    onLegacyAccount: (group, accountId) => {
      if (!s.delegateDefaultAccounts[group]) s.delegateDefaultAccounts[group] = accountId;
    },
  };
  let rawProfiles: Partial<ToolProfileState> | undefined;
  if (isPlainObj(o.toolProfiles) && typeof o.currentProfile === 'string') {
    const toolProfiles: Record<string, ToolProfile> = {};
    // 当前快照优先迁移，确保其旧路线的 accountId 优先成为对应类型的默认账号
    const profEntries = Object.entries(o.toolProfiles);
    profEntries.sort(([a], [b]) => (a === o.currentProfile ? -1 : b === o.currentProfile ? 1 : 0));
    for (const [id, v] of profEntries) {
      if (!id || id.length > 64 || !isPlainObj(v)) continue;
      const disabledTools: string[] = [];
      if (Array.isArray(v.disabledTools)) {
        for (const t of v.disabledTools) {
          if (typeof t === 'string' && TOOL_NAME_RE.test(t) && !isLockedTool(t) && !disabledTools.includes(t)) disabledTools.push(t);
        }
      }
      const sanitizeAgentList = (rawList: unknown): string[] => {
        const out: string[] = [];
        if (Array.isArray(rawList)) {
          for (const t of rawList) {
            if (typeof t === 'string' && AGENT_NAME_RE.test(t) && !out.includes(t)) out.push(t);
          }
        }
        return out;
      };
      let disabledAgents: Record<SubagentMode, string[]>;
      if (Array.isArray(v.disabledAgents)) {
        const list = sanitizeAgentList(v.disabledAgents);
        disabledAgents = { native: [...list], delegate: [...list] };
      } else if (isPlainObj(v.disabledAgents)) {
        disabledAgents = {
          native: sanitizeAgentList(v.disabledAgents.native),
          delegate: sanitizeAgentList(v.disabledAgents.delegate),
        };
      } else {
        disabledAgents = { native: [], delegate: [] };
      }
      toolProfiles[id] = {
        subagents: sanitizeSubagents(v.subagents, routeMigrateOpts),
        disabledTools,
        disabledAgents,
      };
    }
    const sessionProfiles: Record<string, string> = {};
    if (isPlainObj(o.sessionProfiles)) {
      for (const [sid, pid] of Object.entries(o.sessionProfiles)) {
        if (isSafeId(sid) && typeof pid === 'string') sessionProfiles[sid] = pid;
      }
    }
    rawProfiles = {
      toolProfiles,
      currentProfile: o.currentProfile,
      legacyProfile: typeof o.legacyProfile === 'string' ? o.legacyProfile : null,
      sessionProfiles,
    };
  }
  s.subagents = migrateSubagents(o, routeMigrateOpts);
  // 旧的 accounts.subagent.claude 兜底字段：迁移时若对应类型还没有默认账号就用它，之后不再读取
  if (acc && isPlainObj(acc.subagent)) {
    const cid = acc.subagent.claude;
    if (typeof cid === 'string' && ROUTE_ACCOUNT_RE.test(cid) && (cid === 'default' || s.accounts.list.some((x) => x.id === cid))) {
      const g = claudeGroupOf(cid);
      if (!s.delegateDefaultAccounts[g]) s.delegateDefaultAccounts[g] = cid;
    }
  }
  const migratedProfiles = ToolProfiles.migrate(
    { subagents: s.subagents, disabledTools: s.disabledTools, disabledAgents: s.disabledAgents },
    rawProfiles,
  );
  s.toolProfiles = migratedProfiles.toolProfiles;
  s.currentProfile = migratedProfiles.currentProfile;
  s.legacyProfile = migratedProfiles.legacyProfile;
  s.sessionProfiles = migratedProfiles.sessionProfiles;
  const presetsVer = typeof o.subagentPresets === 'number' && Number.isFinite(o.subagentPresets) ? o.subagentPresets : 0;
  if (presetsVer < 1) {
    for (const prof of Object.values(s.toolProfiles)) {
      applySubagentPresets(prof.subagents);
    }
  }
  if (presetsVer < 2) {
    for (const prof of Object.values(s.toolProfiles)) {
      applySubagentPresetsV2(prof.subagents);
    }
  }
  s.subagentPresets = Math.max(presetsVer, 2);
  // 旧平铺字段保持为当前快照的镜像，兼容旧版客户端直接读取 state.json
  const curProf = migratedProfiles.toolProfiles[migratedProfiles.currentProfile]!;
  s.subagents = structuredClone(curProf.subagents);
  s.disabledTools = [...curProf.disabledTools];
  s.disabledAgents = [...curProf.disabledAgents[curProf.subagents.mode]];
  s.video = sanitizeVideoSettings(o.video, DEFAULT_VIDEO_SETTINGS);
  s.promptCountdown = sanitizePromptCountdown(o.promptCountdown, DEFAULT_PROMPT_COUNTDOWN);
  s.speech = sanitizeSpeechSettings(o.speech, DEFAULT_SPEECH_SETTINGS);
  s.auxiliary = sanitizeAuxiliaryConfig(o.auxiliary) ?? copyAuxiliaryModelsConfig(DEFAULT_AUXILIARY_MODELS_CONFIG);
  s.vault = sanitizeVaultSettings(o.vault);
  s.mail = sanitizeMailSettings(o.mail, DEFAULT_MAIL_SETTINGS);
  s.delegateTuning = sanitizeDelegateTuning(o.delegateTuning);
  s.delegateProbe = sanitizeDelegateProbe(o.delegateProbe);
  s.collab = sanitizeCollabSettings(o.collab);
  if (isPlainObj(o.sessionPeers)) {
    const peers: Record<string, PeerOrigin> = {};
    for (const [sid, val] of Object.entries(o.sessionPeers)) {
      if (!isSafeId(sid)) continue;
      const clean = sanitizePeerOrigin(val);
      if (clean) peers[sid] = clean;
    }
    s.sessionPeers = peers;
  }
  if (isPlainObj(o.sessionCreatedBy)) {
    const createdBy: Record<string, string> = {};
    for (const [sid, val] of Object.entries(o.sessionCreatedBy)) {
      if (!isSafeId(sid) || typeof val !== 'string') continue;
      const m = val.trim();
      if (m && m.length <= 120) createdBy[sid] = m;
    }
    s.sessionCreatedBy = createdBy;
  }
  if (isPlainObj(o.skillOptSessions)) {
    const opts: Record<string, { target: string; stage: SkillStageKey }> = {};
    for (const [sid, val] of Object.entries(o.skillOptSessions)) {
      if (!isSafeId(sid) || !isPlainObj(val)) continue;
      const target = typeof val.target === 'string' ? val.target.trim() : '';
      const stage = typeof val.stage === 'string' ? val.stage : '';
      if (target && (SKILL_STAGES as readonly string[]).includes(stage)) {
        opts[sid] = { target, stage: stage as SkillStageKey };
      }
    }
    s.skillOptSessions = opts;
  }
  const agy = o.agyAccounts as Record<string, unknown> | undefined;
  if (agy && typeof agy === 'object') {
    if (Array.isArray(agy.list)) {
      for (const a of agy.list as Record<string, unknown>[]) {
        if (!a || typeof a !== 'object') continue;
        if (typeof a.id !== 'string' || !ACCOUNT_ID_RE.test(a.id) || typeof a.dir !== 'string' || !path.isAbsolute(a.dir)) continue;
        const dir = a.dir;
        if (s.agyAccounts.list.some((x) => x.id === a.id || pathKey(x.dir) === pathKey(dir))) continue;
        const hash = typeof a.identityHash === 'string' && IDENTITY_HASH_RE.test(a.identityHash) ? a.identityHash : undefined;
        s.agyAccounts.list.push({
          id: a.id,
          label: typeof a.label === 'string' ? a.label.slice(0, 40) : '',
          dir: a.dir,
          createdAt: num(a.createdAt, 0),
          ...(hash ? { identityHash: hash } : {}),
        });
      }
    }
    if (typeof agy.active === 'string' && s.agyAccounts.list.some((x) => x.id === agy.active)) s.agyAccounts.active = agy.active;
  }
  const cx = o.codexAccounts as Record<string, unknown> | undefined;
  if (cx && typeof cx === 'object') {
    if (Array.isArray(cx.list)) {
      for (const a of cx.list as Record<string, unknown>[]) {
        if (!a || typeof a !== 'object') continue;
        if (typeof a.id !== 'string' || !ACCOUNT_ID_RE.test(a.id) || typeof a.dir !== 'string' || !path.isAbsolute(a.dir)) continue;
        const dir = a.dir;
        if (s.codexAccounts.list.some((x) => x.id === a.id || pathKey(x.dir) === pathKey(dir))) continue;
        const hash = typeof a.identityHash === 'string' && IDENTITY_HASH_RE.test(a.identityHash) ? a.identityHash : undefined;
        s.codexAccounts.list.push({
          id: a.id,
          label: typeof a.label === 'string' ? a.label.slice(0, 40) : '',
          dir: a.dir,
          createdAt: num(a.createdAt, 0),
          ...(hash ? { identityHash: hash } : {}),
        });
      }
    }
    if (typeof cx.active === 'string' && s.codexAccounts.list.some((x) => x.id === cx.active)) s.codexAccounts.active = cx.active;
  }
  const cb = o.codebuddyAccounts as Record<string, unknown> | undefined;
  if (cb && typeof cb === 'object') {
    if (Array.isArray(cb.list)) {
      for (const a of cb.list as Record<string, unknown>[]) {
        if (!a || typeof a !== 'object') continue;
        if (typeof a.id !== 'string' || !ACCOUNT_ID_RE.test(a.id) || typeof a.dir !== 'string' || !path.isAbsolute(a.dir)) continue;
        const dir = a.dir;
        if (s.codebuddyAccounts.list.some((x) => x.id === a.id || pathKey(x.dir) === pathKey(dir))) continue;
        const hash = typeof a.identityHash === 'string' && IDENTITY_HASH_RE.test(a.identityHash) ? a.identityHash : undefined;
        const source = a.source === 'browser' || a.source === 'importLocal' ? a.source : undefined;
        s.codebuddyAccounts.list.push({
          id: a.id,
          label: typeof a.label === 'string' ? a.label.slice(0, 40) : '',
          dir: a.dir,
          createdAt: num(a.createdAt, 0),
          ...(hash ? { identityHash: hash } : {}),
          ...(source ? { source } : {}),
        });
      }
    }
    if (typeof cb.active === 'string' && s.codebuddyAccounts.list.some((x) => x.id === cb.active)) s.codebuddyAccounts.active = cb.active;
  }
  const ds = o.dshAccounts as Record<string, unknown> | undefined;
  if (ds && typeof ds === 'object') {
    if (Array.isArray(ds.list)) {
      for (const a of ds.list as Record<string, unknown>[]) {
        if (!a || typeof a !== 'object') continue;
        if (typeof a.id !== 'string' || !ACCOUNT_ID_RE.test(a.id) || typeof a.dir !== 'string' || !path.isAbsolute(a.dir)) continue;
        const dir = a.dir;
        if (s.dshAccounts.list.some((x) => x.id === a.id || pathKey(x.dir) === pathKey(dir))) continue;
        const hash = typeof a.identityHash === 'string' && IDENTITY_HASH_RE.test(a.identityHash) ? a.identityHash : undefined;
        s.dshAccounts.list.push({
          id: a.id,
          label: typeof a.label === 'string' ? a.label.slice(0, 40) : '',
          dir: a.dir,
          createdAt: num(a.createdAt, 0),
          ...(hash ? { identityHash: hash } : {}),
        });
      }
    }
    if (typeof ds.active === 'string' && s.dshAccounts.list.some((x) => x.id === ds.active)) s.dshAccounts.active = ds.active;
  }
  const pi = o.piAccounts as Record<string, unknown> | undefined;
  if (pi && typeof pi === 'object') {
    if (Array.isArray(pi.list)) {
      for (const a of pi.list as Record<string, unknown>[]) {
        if (!a || typeof a !== 'object') continue;
        if (typeof a.id !== 'string' || !ACCOUNT_ID_RE.test(a.id) || typeof a.dir !== 'string' || !path.isAbsolute(a.dir)) continue;
        if (typeof a.provider !== 'string' || !PI_PROVIDER_RE.test(a.provider)) continue;
        if (a.authType !== 'oauth' && a.authType !== 'apiKey' && a.authType !== 'custom') continue;
        const dir = a.dir;
        if (s.piAccounts.list.some((x) => x.id === a.id || pathKey(x.dir) === pathKey(dir))) continue;
        const hash = typeof a.identityHash === 'string' && IDENTITY_HASH_RE.test(a.identityHash) ? a.identityHash : undefined;
        const baseUrl = typeof a.baseUrl === 'string' && /^https?:\/\//i.test(a.baseUrl) && a.baseUrl.length <= 500 ? a.baseUrl : undefined;
        s.piAccounts.list.push({
          id: a.id,
          label: typeof a.label === 'string' ? a.label.slice(0, 40) : '',
          dir: a.dir,
          createdAt: num(a.createdAt, 0),
          provider: a.provider,
          authType: a.authType,
          ...(baseUrl ? { baseUrl } : {}),
          ...(hash ? { identityHash: hash } : {}),
        });
      }
    }
    if (typeof pi.active === 'string' && s.piAccounts.list.some((x) => x.id === pi.active)) s.piAccounts.active = pi.active;
  }
  if (o.stops && typeof o.stops === 'object' && !Array.isArray(o.stops)) {
    for (const [sid, v] of Object.entries(o.stops as Record<string, unknown>)) {
      const e = v as Record<string, unknown> | null;
      if (!isSafeId(sid) || !e || typeof e !== 'object') continue;
      if (!STOP_KINDS.includes(e.kind as StopKind) || !STOP_STATES.includes(e.state as StopState)) continue;
      if (typeof e.reason !== 'string') continue;
      const attempts = Math.max(0, Math.floor(num(e.attempts, 0)));
      const info: StopInfo = {
        kind: e.kind as StopKind,
        reason: e.reason,
        attempts,
        state: e.state as StopState,
        at: num(e.at, 0),
      };
      if (typeof e.retryAt === 'number' && Number.isFinite(e.retryAt)) info.retryAt = e.retryAt;
      if (typeof e.resetsAt === 'number' && Number.isFinite(e.resetsAt) && e.resetsAt > 0) info.resetsAt = e.resetsAt;
      if (typeof e.cwd === 'string' && e.cwd.length > 0) info.cwd = e.cwd;
      if (typeof e.account === 'string' && e.account.length > 0) info.account = e.account;
      const sg = e.suggest as Record<string, unknown> | undefined;
      if (sg && typeof sg === 'object' && typeof sg.account === 'string' && sg.account.length > 0 && typeof sg.remainPct === 'number' && Number.isFinite(sg.remainPct)) {
        info.suggest = { account: sg.account, remainPct: sg.remainPct };
      }
      if (e.onReset === 'retry' || e.onReset === 'handoff' || e.onReset === 'switch') info.onReset = e.onReset;
      s.stops[sid] = info;
    }
  }
  s.handoffPrefs = sanitizeHandoffPrefs(o.handoffPrefs, (aid, engine) => {
    const accounts = engine && engine !== 'claude' ? s[`${engine}Accounts` as const] : s.accounts;
    return aid === 'default' || accounts.list.some(x => x.id === aid);
  });
  for (const [id, e] of entries(o.inflight)) {
    if (!isSafeId(id)) continue;
    s.inflight[id] = { cwd: e.cwd as string, at: num(e.at, 0) };
  }
  // 已删除的会话不可能同时置顶，也不再保留停止重试记录与执行中标记
  for (const id of Object.keys(s.deleted)) {
    delete s.pinned[id];
    delete s.autoPinned[id];
    delete s.stops[id];
    delete s.inflight[id];
  }
  return s;
}

const EFFORT_IDS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

function sanitizeHandoffChoice(v: unknown, accountOk: (aid: string, engine?: SessionConfig['engine']) => boolean, source: SessionConfig['engine'], target: boolean): HandoffChoice | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const c = v as Record<string, unknown>;
  if (c.engine !== undefined && (!isEngineId(c.engine) || (!target && c.engine !== source))) return null;
  const engine = c.engine ?? source;
  if (typeof c.account !== 'string' || !accountOk(c.account, engine)) return null;
  if (typeof c.model !== 'string' || !(engine !== 'claude' ? c.model.trim() : MODEL_ID_RE.test(c.model))) return null;
  const out: HandoffChoice = { account: c.account, model: c.model };
  if (c.engine) out.engine = c.engine;
  if (EFFORT_IDS.includes(c.effort as Effort)) out.effort = c.effort as Effort;
  return out;
}

/** 交接设置清洗：key 账号和两组里的账号都须存在，模型 / 思考程度格式合法；不合法的条目丢弃 */
export function sanitizeHandoffPrefs(raw: unknown, accountOk: (aid: string, engine?: SessionConfig['engine']) => boolean): Record<string, HandoffPref> {
  const out: Record<string, HandoffPref> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [aid, v] of Object.entries(raw as Record<string, unknown>)) {
    const match = /^(agy|pi|codex):(.+)$/.exec(aid);
    const engine = (match?.[1] ?? 'claude') as SessionConfig['engine'];
    const known = (id: string) => accountOk(id, engine);
    if (!known(match?.[2] ?? aid) || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    const o = v as Record<string, unknown>;
    const organize = sanitizeHandoffChoice(o.organize, accountOk, engine, false);
    const target = sanitizeHandoffChoice(o.target, accountOk, engine, true);
    if (organize && target) out[aid] = { organize, target };
  }
  return out;
}
const PLAN_STATUSES: PlanStatus[] = ['pending', 'approved', 'handoff', 'dropped'];
const STOP_KINDS: StopKind[] = ['rate_limit', 'transient', 'fatal', 'interrupted'];
const STOP_STATES: StopState[] = ['waiting', 'retrying', 'gave_up', 'stopped'];

export function workspaceName(p: string): string {
  const base = path.basename(p);
  return base || p;
}

/** 持久化存储：内存缓存 + 原子写（临时文件再 rename），写入串行化。 */
export class StateStore {
  private data: PersistedState;
  private writing: Promise<void> = Promise.resolve();
  private dirty = false;
  private tmpSeq = 0;
  private revision = 0;
  private loadFailed = false;
  lastSaveError: Error | null = null;

  constructor(private readonly file: string = path.join(cosyeeHome(), 'state.json')) {
    this.data = this.load();
  }

  private load(): PersistedState {
    let raw: string;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          raw = fs.readFileSync(this.file, 'utf8');
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') return emptyState();
          if (attempt >= 3 || (code !== 'EBUSY' && code !== 'EPERM')) throw error;
          // 构造期间必须同步完成加载，限制等待总时长。
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * 2 ** attempt);
        }
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        fs.copyFileSync(this.file, this.file + '.corrupt-' + Date.now(), fs.constants.COPYFILE_EXCL);
        return emptyState();
      }
      return sanitize(parsed);
    } catch (error) {
      this.loadFailed = true;
      console.error('状态加载失败，已禁止覆盖原文件', error);
      return emptyState();
    }
  }

  get state(): PersistedState {
    return this.data;
  }

  /** state.json 所在目录（同目录下存放 inflight.json 等独立恢复状态文件） */
  get dir(): string {
    return path.dirname(this.file);
  }

  /** 读取视频理解设置（副本） */
  getVideoSettings(): VideoSettings {
    return { ...(this.data.video ?? DEFAULT_VIDEO_SETTINGS) };
  }

  /** 更新视频理解设置（局部补丁，校验后原子落盘） */
  setVideoSettings(patch: Partial<VideoSettings>): VideoSettings {
    const next = sanitizeVideoSettings(patch, this.getVideoSettings());
    this.data.video = next;
    this.save();
    return { ...next };
  }

  /** 读取意图确认卡与计划卡的倒计时设置（副本） */
  getPromptCountdown(): PromptCountdownSettings {
    return sanitizePromptCountdown(this.data.promptCountdown, DEFAULT_PROMPT_COUNTDOWN);
  }

  /** 更新意图确认卡与计划卡的倒计时设置（局部补丁，校验后原子落盘） */
  setPromptCountdown(patch: Partial<PromptCountdownSettings>): PromptCountdownSettings {
    const next = sanitizePromptCountdown(patch, this.getPromptCountdown());
    this.data.promptCountdown = next;
    this.save();
    return { ...next };
  }

  /** 读取会话的跨机协同来源（副本） */
  sessionOriginOf(id: string): SessionOrigin | undefined {
    const state = this.state;
    if (state.planOrigins[id]) return { sessionId: state.planOrigins[id].sessionId, kind: 'plan' };
    if (state.handoffOrigins[id]) return { sessionId: state.handoffOrigins[id].sessionId, kind: 'handoff' };
    if (state.sendOrigins[id]) return { sessionId: state.sendOrigins[id].sessionId, kind: 'send' };
    return undefined;
  }

  getSessionPeer(id: string): PeerOrigin | undefined {
    const p = this.data.sessionPeers?.[id];
    return p ? { ...p } : undefined;
  }

  /** 记录或刷新会话的跨机协同来源（每次刷新 title；内容不变不写盘）。返回是否有变更 */
  setSessionPeer(id: string, peer: PeerOrigin): boolean {
    if (!isSafeId(id)) return false;
    const clean = sanitizePeerOrigin(peer);
    if (!clean) return false;
    const map = (this.data.sessionPeers ??= {});
    const cur = map[id];
    if (cur && cur.machine === clean.machine && cur.sessionId === clean.sessionId && cur.title === clean.title) {
      return false;
    }
    map[id] = clean;
    this.save();
    return true;
  }

  /** 清除会话的跨机协同来源 */
  deleteSessionPeer(id: string): boolean {
    if (!this.data.sessionPeers || !(id in this.data.sessionPeers)) return false;
    delete this.data.sessionPeers[id];
    this.save();
    return true;
  }

  /** 读取跨机 session_send 新建会话的来源机器名 */
  getSessionCreatedBy(id: string): string | undefined {
    return this.data.sessionCreatedBy?.[id];
  }

  /** 记录跨机 session_send 新建会话的来源机器名（内容不变不写盘）。返回是否有变更 */
  setSessionCreatedBy(id: string, machine: string): boolean {
    if (!isSafeId(id)) return false;
    const m = machine.trim();
    if (!m || m.length > 120) return false;
    const map = (this.data.sessionCreatedBy ??= {});
    if (map[id] === m) return false;
    map[id] = m;
    this.save();
    return true;
  }

  /** 清除会话的跨机新建来源记录 */
  deleteSessionCreatedBy(id: string): boolean {
    if (!this.data.sessionCreatedBy || !(id in this.data.sessionCreatedBy)) return false;
    delete this.data.sessionCreatedBy[id];
    this.save();
    return true;
  }

  /** 读取 Skill 优化阶段隐藏会话标记（副本） */
  getSkillOptSession(id: string): { target: string; stage: SkillStageKey } | undefined {
    const v = this.data.skillOptSessions?.[id];
    return v ? { ...v } : undefined;
  }

  /** 全部 Skill 优化阶段会话标记（副本）：侧栏「自我优化」组用 */
  listSkillOptSessions(): Array<{ id: string; target: string; stage: SkillStageKey }> {
    return Object.entries(this.data.skillOptSessions ?? {}).map(([id, v]) => ({ id, ...v }));
  }

  /** 记录 Skill 优化阶段隐藏会话标记（不进左侧会话列表与置顶） */
  setSkillOptSession(id: string, info: { target: string; stage: SkillStageKey }): boolean {
    if (!isSafeId(id) || !info.target.trim() || !(SKILL_STAGES as readonly string[]).includes(info.stage)) return false;
    const map = (this.data.skillOptSessions ??= {});
    const cur = map[id];
    if (cur && cur.target === info.target && cur.stage === info.stage) return false;
    map[id] = { target: info.target.trim(), stage: info.stage };
    this.save();
    return true;
  }

  /** 清除 Skill 优化阶段隐藏会话标记 */
  deleteSkillOptSession(id: string): boolean {
    if (!this.data.skillOptSessions || !(id in this.data.skillOptSessions)) return false;
    delete this.data.skillOptSessions[id];
    this.save();
    return true;
  }

  /** 启动补登记：按 planOrigins / handoffOrigins / sendOrigins 链式补齐从阶段会话派生的隐藏会话（不动阶段指针） */
  inheritStageOrigins(): number {
    const map = this.data.skillOptSessions;
    if (!map) return 0;
    const origins = [this.data.planOrigins, this.data.handoffOrigins, this.data.sendOrigins];
    let added = 0;
    let progress = true;
    while (progress) {
      progress = false;
      for (const table of origins) {
        if (!table) continue;
        for (const [newId, rec] of Object.entries(table)) {
          if (!rec || map[newId] || !isSafeId(newId)) continue;
          const mark = map[rec.sessionId];
          if (!mark) continue;
          map[newId] = { target: mark.target, stage: mark.stage };
          added++;
          progress = true;
        }
      }
    }
    if (added > 0) this.save();
    return added;
  }

  /** 检查 state.json 里是否存在以该会话 id 为键的残留记录（不含回收站 deleted） */
  hasSessionState(id: string): boolean {
    const st = this.data;
    const has = (map: Record<string, unknown> | undefined): boolean =>
      !!map && Object.prototype.hasOwnProperty.call(map, id);
    return (
      has(st.unread) ||
      has(st.pinned) ||
      has(st.autoPinned) ||
      has(st.sessionConfigs) ||
      has(st.unknownSessionConfigs) ||
      has(st.forks) ||
      has(st.replies) ||
      has(st.sessionProfiles) ||
      has(st.accounts.sessions) ||
      has(st.stops) ||
      has(st.inflight) ||
      has(st.plans) ||
      has(st.planOrigins) ||
      has(st.handoffOrigins) ||
      has(st.sendOrigins) ||
      has(st.sessionPeers) ||
      has(st.sessionCreatedBy) ||
      has(st.skillOptSessions)
    );
  }

  /** 清掉 state.json 里以该会话 id 为键的所有记录；返回是否有改动。 */
  clearSessionState(id: string): boolean {
    const st = this.data;
    let dirty = false;
    const drop = (map: Record<string, unknown> | undefined): void => {
      if (map && Object.prototype.hasOwnProperty.call(map, id)) {
        delete map[id];
        dirty = true;
      }
    };
    drop(st.unread);
    drop(st.pinned);
    drop(st.autoPinned);
    drop(st.deleted);
    drop(st.sessionConfigs);
    drop(st.unknownSessionConfigs);
    drop(st.forks);
    drop(st.replies);
    drop(st.sessionProfiles);
    drop(st.accounts.sessions);
    drop(st.stops);
    drop(st.inflight);
    drop(st.plans);
    drop(st.planOrigins);
    drop(st.handoffOrigins);
    drop(st.sendOrigins);
    drop(st.sessionPeers);
    drop(st.sessionCreatedBy);
    drop(st.skillOptSessions);
    if (dirty) this.save();
    return dirty;
  }

  /** 读取跨机协同设置（副本） */
  getCollabSettings(): CollabSettings {
    return { ...(this.data.collab ?? {}) };
  }

  /** 更新跨机协同设置（校验后原子落盘） */
  setCollabSettings(next: CollabSettings): CollabSettings {
    const clean = sanitizeCollabSettings(next);
    this.data.collab = clean;
    this.save();
    return { ...clean };
  }

  /** 跨机协同实际生效的工作空间：未配置或目录不存在时回落 ~/.cosyee/collab-workspace（按需创建），建不了再回落用户主目录 */
  collabWorkspace(): string {
    const ws = this.data.collab?.workspace;
    if (ws) {
      try {
        if (fs.statSync(ws).isDirectory()) return ws;
      } catch { /* 不存在 */ }
    }
    const def = defaultCollabWorkspace();
    try {
      fs.mkdirSync(def, { recursive: true });
      return def;
    } catch {
      return os.homedir();
    }
  }

  /** 读取辅助模型统一设置（深拷贝） */
  getAuxiliaryConfig(): AuxiliaryModelsConfig {
    return copyAuxiliaryModelsConfig(this.data.auxiliary ?? DEFAULT_AUXILIARY_MODELS_CONFIG);
  }

  /** 保存辅助模型统一设置（清洗后落盘并返回深拷贝） */
  setAuxiliaryConfig(cfg: AuxiliaryModelsConfig): AuxiliaryModelsConfig {
    this.data.auxiliary = sanitizeAuxiliaryConfig(cfg) ?? copyAuxiliaryModelsConfig(DEFAULT_AUXILIARY_MODELS_CONFIG);
    this.save();
    return this.getAuxiliaryConfig();
  }

  /** 读取邮件设置（副本） */
  getMailSettings(): MailSettings {
    return copyMailSettings(this.data.mail ?? DEFAULT_MAIL_SETTINGS);
  }

  /** 更新邮件设置（支持部分字段补丁，校验后落盘） */
  setMailSettings(patch: import('@cosyee/shared').MailSettingsPatch): MailSettings {
    const cur = this.getMailSettings();
    const merged: Record<string, unknown> = { ...cur, ...patch };
    if (patch.ai !== undefined && isPlainObj(patch.ai)) {
      merged.ai = { ...cur.ai, ...patch.ai };
    }
    if (patch.digest !== undefined && isPlainObj(patch.digest)) {
      merged.digest = { ...cur.digest, ...patch.digest };
    }
    this.data.mail = sanitizeMailSettings(merged, cur);
    this.save();
    return this.getMailSettings();
  }

  getVaultSettings(): VaultSettings {
    return copyVaultSettings(this.data.vault ?? DEFAULT_VAULT_SETTINGS);
  }

  setVaultSettings(patch: VaultSettingsPatch & Partial<Pick<VaultSettings, 'autoLock'>>): VaultSettings {
    this.data.vault = sanitizeVaultSettings(patch, this.getVaultSettings());
    this.save();
    return this.getVaultSettings();
  }

  /** 读取语音设置（副本） */
  getSpeechSettings(): SpeechSettings {
    const cur = this.data.speech ?? DEFAULT_SPEECH_SETTINGS;
    return {
      ...cur,
      hotwords: [...cur.hotwords],
      pronunciation: cur.pronunciation.map((p) => ({ ...p })),
    };
  }

  /** 更新语音设置（局部补丁，校验后原子落盘） */
  setSpeechSettings(patch: Partial<SpeechSettings>): SpeechSettings {
    const next = sanitizeSpeechSettings(patch, this.getSpeechSettings());
    this.data.speech = next;
    this.save();
    return {
      ...next,
      hotwords: [...next.hotwords],
      pronunciation: next.pronunciation.map((p) => ({ ...p })),
    };
  }

  /** 读取委派禁用名单覆盖（副本） */
  getDelegateTuning(): DelegateTuning {
    return structuredClone(sanitizeDelegateTuning(this.data.delegateTuning));
  }

  /** 整体替换委派禁用名单覆盖（校验后原子落盘） */
  setDelegateTuning(t: unknown): DelegateTuning {
    const next = sanitizeDelegateTuning(t);
    this.data.delegateTuning = next;
    this.save();
    return structuredClone(next);
  }

  /**
   * 对比各委派后端现在装的 CLI 版本与上次探测时的版本，返回变了的。
   * 没记录过的后端把当前版本记为基线（不提醒）；version 为 null（未安装 / 读不到）的跳过。
   */
  delegateProbeStale(versions: Partial<Record<DelegateBackendId, string | null>>, now = Date.now()): DelegateProbeStale[] {
    const rec = (this.data.delegateProbe ??= {});
    const out: DelegateProbeStale[] = [];
    let changed = false;
    for (const id of DELEGATE_BACKEND_IDS) {
      const v = versions[id];
      if (!v) continue;
      const r = rec[id];
      if (!r) {
        rec[id] = { version: v, at: now };
        changed = true;
      } else if (r.version !== v) {
        out.push({ backend: id, from: r.version, to: v });
      }
    }
    if (changed) this.save();
    return out;
  }

  /** 探测完某个后端后记下当前版本 */
  recordDelegateProbe(backend: DelegateBackendId, version: string, now = Date.now()): DelegateProbeRecord {
    const r = { version, at: now };
    (this.data.delegateProbe ??= {})[backend] = r;
    this.save();
    return { ...r };
  }

  /** 读取各账号类型的默认委派账号（副本） */
  getDelegateDefaultAccounts(): Partial<Record<DelegateAccountGroup, string>> {
    return { ...this.data.delegateDefaultAccounts };
  }

  /** 设置或清除某账号类型的默认委派账号并落盘 */
  setDelegateDefaultAccount(group: DelegateAccountGroup, accountId: string | null): Partial<Record<DelegateAccountGroup, string>> {
    if (!accountId) {
      delete this.data.delegateDefaultAccounts[group];
    } else {
      this.data.delegateDefaultAccounts[group] = accountId;
    }
    this.save();
    return { ...this.data.delegateDefaultAccounts };
  }

  /** 账号被删除时，若它是该类型的默认委派账号则清掉（不自动落盘，随移除操作一起 save） */
  clearDelegateDefaultAccount(group: DelegateAccountGroup, accountId: string): boolean {
    if (this.data.delegateDefaultAccounts[group] !== accountId) return false;
    delete this.data.delegateDefaultAccounts[group];
    return true;
  }

  /**
   * 记下一次模型选择：全局默认的 model / effort（保留 defaults 的其它字段）；传 account 时同时记为该账号的最后一次模型配置。
   * /api/defaults 与新会话首条消息共用。
   */
  rememberEngineChoice(engine: 'agy' | 'pi' | 'codex', config: SessionConfig, account?: string) {
    const choices = this.data.engineConfigs ??= {};
    choices[engine + ':' + (account ?? '')] = { engine, model: config.model, effort: config.effort };
    this.save();
  }

  rememberModelChoice(config: Pick<SessionConfig, 'model' | 'effort'>, account?: string | null): void {
    const c = { model: config.model, effort: config.effort };
    this.data.defaults = { ...this.data.defaults, ...c };
    if (account) {
      this.data.accountConfigs ??= {};
      this.data.accountConfigs[account] = { ...c };
    }
    this.save();
  }

  /** 记住一次交接设置（key = 原会话交接前的账号 id） */
  setHandoffPref(account: string, pref: HandoffPref): void {
    this.data.handoffPrefs ??= {};
    this.data.handoffPrefs[account] = {
      organize: { ...pref.organize },
      target: { ...pref.target },
    };
    this.save();
  }

  /** 记住上次新会话底栏选的主代理类型；有变化才落盘 */
  setLastDraftEngine(engine: EngineId): void {
    if (!isEngineId(engine)) return;
    if (this.data.lastDraftEngine === engine) return;
    this.data.lastDraftEngine = engine;
    this.save();
  }

  /** 记住上次新会话选的账号（按主代理类型分别记忆；空 / 不合法 = 清掉，下次回落该类型默认账号）；有变化才落盘 */
  setLastDraftAccount(account: string | null | undefined, engine: EngineId = 'claude'): void {
    if (!isEngineId(engine)) return;
    const last = account && (account === 'default' || ACCOUNT_ID_RE.test(account)) ? account : undefined;
    const prevMapVal = this.data.lastDraftAccounts?.[engine];
    const prevLegacy = engine === 'claude' ? this.data.lastDraftAccount : undefined;
    if (prevMapVal === last && (engine !== 'claude' || prevLegacy === last)) return;
    if (last) {
      (this.data.lastDraftAccounts ??= {})[engine] = last;
    } else if (this.data.lastDraftAccounts) {
      delete this.data.lastDraftAccounts[engine];
      if (Object.keys(this.data.lastDraftAccounts).length === 0) delete this.data.lastDraftAccounts;
    }
    if (engine === 'claude') {
      if (last) this.data.lastDraftAccount = last;
      else delete this.data.lastDraftAccount;
    }
    this.save();
  }

  /** 账号是否被用户停用 */
  isAccountDisabled(family: AccountFamily, id: string): boolean {
    return !!this.data.disabledAccounts[family]?.includes(id);
  }

  /** 停用 / 启用账号并落盘；返回是否有变化 */
  setAccountDisabled(family: AccountFamily, id: string, on: boolean): boolean {
    const cur = this.data.disabledAccounts[family] ?? [];
    const has = cur.includes(id);
    if (on === has) return false;
    const next = on ? [...cur, id] : cur.filter((x) => x !== id);
    if (next.length) this.data.disabledAccounts[family] = next;
    else delete this.data.disabledAccounts[family];
    this.save();
    return true;
  }

  /** 账号是否在额度面板显示（名单未设置 = 全部显示） */
  isShownInQuota(family: AccountFamily, id: string): boolean {
    const list = this.data.quotaPanelAccounts;
    return !list || list.includes(`${family}:${id}`);
  }

  /** 设置账号在额度面板的显示并落盘；名单未设置时先用 allKeys（当前全部账号）初始化；返回是否有变化 */
  setShownInQuota(family: AccountFamily, id: string, shown: boolean, allKeys: string[]): boolean {
    const key = `${family}:${id}`;
    const init = this.data.quotaPanelAccounts === undefined;
    const cur = this.data.quotaPanelAccounts ?? [...new Set(allKeys)];
    const has = cur.includes(key);
    if (shown === has && !init) return false;
    this.data.quotaPanelAccounts = shown ? (has ? cur : [...cur, key]) : cur.filter((x) => x !== key);
    this.save();
    return true;
  }

  /** 账号被删除时清掉它的停用记录（不自动落盘，随移除操作一起 save） */
  clearAccountDisabled(family: AccountFamily, id: string): boolean {
    const cur = this.data.disabledAccounts[family];
    if (!cur?.includes(id)) return false;
    const next = cur.filter((x) => x !== id);
    if (next.length) this.data.disabledAccounts[family] = next;
    else delete this.data.disabledAccounts[family];
    return true;
  }

  /** 读取账号的委派同时运行上限（未设置返回默认值 DEFAULT_DELEGATE_MAX_RUNS） */
  getAccountMaxRuns(family: AccountFamily, id: string): number {
    return this.data.accountMaxRuns?.[`${family}:${id}`] ?? DEFAULT_DELEGATE_MAX_RUNS;
  }

  /** 读取账号的非默认委派同时运行上限（未设置 / 为默认时返回 undefined，供账号列表下发） */
  getAccountMaxRunsOverride(family: AccountFamily, id: string): number | undefined {
    return this.data.accountMaxRuns?.[`${family}:${id}`];
  }

  /** 设置账号的委派同时运行上限并落盘（null 或 DEFAULT_DELEGATE_MAX_RUNS 删键恢复默认）；返回是否有变化 */
  setAccountMaxRuns(family: AccountFamily, id: string, maxRuns: number | null): boolean {
    const key = `${family}:${id}`;
    const next = maxRuns === null || maxRuns === DEFAULT_DELEGATE_MAX_RUNS ? undefined : maxRuns;
    if (next !== undefined && (!Number.isInteger(next) || next < 1 || next > DELEGATE_MAX_RUNS_LIMIT)) return false;
    const cur = this.data.accountMaxRuns?.[key];
    if (cur === next) return false;
    if (next !== undefined) {
      (this.data.accountMaxRuns ??= {})[key] = next;
    } else if (this.data.accountMaxRuns) {
      delete this.data.accountMaxRuns[key];
      if (!Object.keys(this.data.accountMaxRuns).length) delete this.data.accountMaxRuns;
    }
    this.save();
    return true;
  }

  /** 账号被删除时清掉它的并发上限记录（不自动落盘，随移除操作一起 save） */
  clearAccountMaxRuns(family: AccountFamily, id: string): boolean {
    const key = `${family}:${id}`;
    if (!this.data.accountMaxRuns || !(key in this.data.accountMaxRuns)) return false;
    delete this.data.accountMaxRuns[key];
    if (!Object.keys(this.data.accountMaxRuns).length) delete this.data.accountMaxRuns;
    return true;
  }

  /** 读取被隐藏的本机默认账号身份（未隐藏返回 null） */
  getHiddenLocalAccount(family: 'claude' | 'codex'): string | null {
    return this.data.hiddenLocalAccounts?.[family] ?? null;
  }

  /** 设置或清除本机默认账号的隐藏标记（不自动落盘，由调用方按需 save） */
  setHiddenLocalAccount(family: 'claude' | 'codex', identity: string | null): boolean {
    const cur = this.data.hiddenLocalAccounts?.[family] ?? null;
    const next = identity?.trim().slice(0, 256) || null;
    if (cur === next) return false;
    if (next) {
      (this.data.hiddenLocalAccounts ??= {})[family] = next;
    } else if (this.data.hiddenLocalAccounts) {
      delete this.data.hiddenLocalAccounts[family];
      if (!Object.keys(this.data.hiddenLocalAccounts).length) delete this.data.hiddenLocalAccounts;
    }
    return true;
  }

  /** 修改后调用，异步原子落盘（不阻塞调用方）。 */
  save(): void {
    this.revision++;
    this.dirty = true;
    this.writing = this.writing.then(() => this.flush()).catch((error) => {
      this.lastSaveError = error instanceof Error ? error : new Error(String(error));
      console.error('状态保存失败', this.lastSaveError);
    });
  }

  /** 等待所有挂起的写入完成（退出前 / 测试用）。 */
  async idle(): Promise<void> {
    let pending: Promise<void>;
    do {
      pending = this.writing;
      await pending;
    } while (pending !== this.writing);
    if (this.lastSaveError) throw this.lastSaveError;
  }

  private async flush(): Promise<void> {
    if (!this.dirty) return;
    if (this.loadFailed) throw new Error('状态加载失败，禁止覆盖原文件');
    for (let attempt = 0; ; attempt++) {
      const revision = this.revision;
      try {
        await this.writeState();
        if (revision === this.revision) this.dirty = false;
        this.lastSaveError = null;
        return;
      } catch (error) {
        if (attempt >= 3 || revision !== this.revision) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt));
      }
    }
  }

  private async writeState(): Promise<void> {
    const output = { ...this.data, sessionConfigs: { ...this.data.sessionConfigs } } as PersistedState;
    for (const [sid, config] of Object.entries(this.data.unknownSessionConfigs ?? {})) {
      if (!(sid in output.sessionConfigs)) output.sessionConfigs[sid] = config as SessionConfig;
    }
    delete output.unknownSessionConfigs;
    const json = JSON.stringify(output, null, 2);
    const dir = path.dirname(this.file);
    await fs.promises.mkdir(dir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.${Date.now()}.${++this.tmpSeq}.tmp`;
    try {
      await fs.promises.writeFile(tmp, json, 'utf8');
    } catch (error) {
      await fs.promises.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
    // Windows 上目标被占用时 rename 偶发 EPERM/EBUSY，重试几次
    for (let i = 0; ; i++) {
      try {
        await fs.promises.rename(tmp, this.file);
        return;
      } catch (e) {
        if (i >= 5) {
          await fs.promises.rm(tmp, { force: true }).catch(() => {});
          throw e;
        }
        await new Promise((r) => setTimeout(r, 30 * (i + 1)));
      }
    }
  }
}

export class Workspaces {
  constructor(private readonly store: StateStore) {}

  list(): { current: string | null; list: Workspace[] } {
    const s = this.store.state;
    return { current: s.current, list: s.workspaces.map((w) => ({ ...w })) };
  }

  /** 加入列表（去重、路径规范化）并返回条目；不改 current。 */
  add(p: string): Workspace {
    const norm = normalizeDir(p);
    const s = this.store.state;
    const key = pathKey(norm);
    const hit = s.workspaces.find((w) => pathKey(w.path) === key);
    if (hit) return { ...hit };
    const w: Workspace = { path: norm, name: workspaceName(norm) };
    s.workspaces.push(w);
    this.store.save();
    return { ...w };
  }

  /** 设为当前；不在列表里则要求是现存目录并自动加入。 */
  setCurrent(p: string): void {
    const norm = normalizeDir(p);
    const s = this.store.state;
    const key = pathKey(norm);
    let hit = s.workspaces.find((w) => pathKey(w.path) === key);
    if (!hit) {
      let isDir = false;
      try {
        isDir = fs.statSync(norm).isDirectory();
      } catch { /* 不存在 */ }
      if (!isDir) throw new HttpError(400, `目录不存在: ${p}`);
      hit = this.add(norm);
    }
    s.current = hit.path;
    this.store.save();
  }

  /** 移到列表最前（持久化顺序）。不在列表里则 404。 */
  moveToTop(p: string): void {
    const s = this.store.state;
    const key = pathKey(p);
    const i = s.workspaces.findIndex((w) => pathKey(w.path) === key);
    if (i < 0) throw new HttpError(404, '工作空间不在列表里');
    if (i > 0) {
      const [w] = s.workspaces.splice(i, 1);
      s.workspaces.unshift(w!);
      this.store.save();
    }
  }

  /**
   * 仅从 Cosyee 的最近列表移除，绝不碰磁盘上的任何文件。
   * 移除的是当前工作空间时，current 切到原位置的下一个（没有则上一个），都没有则为 null。
   */
  remove(p: string): void {
    const s = this.store.state;
    const key = pathKey(p);
    const i = s.workspaces.findIndex((w) => pathKey(w.path) === key);
    if (i < 0) throw new HttpError(404, '工作空间不在列表里');
    const wasCurrent = s.current !== null && pathKey(s.current) === key;
    s.workspaces.splice(i, 1);
    if (wasCurrent) s.current = (s.workspaces[i] ?? s.workspaces[i - 1])?.path ?? null;
    this.store.save();
  }

  /** 列表里的工作空间（按路径比较），没有返回 null */
  find(p: string): Workspace | null {
    const key = pathKey(p);
    const w = this.store.state.workspaces.find((x) => pathKey(x.path) === key);
    return w ? { ...w } : null;
  }
}

/** 带状态码的错误，http 层据此返回非 2xx。 */
export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
