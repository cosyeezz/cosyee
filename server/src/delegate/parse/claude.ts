// Claude 委派共用的输出解析、模型映射、参数与上下文窗口计算。
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  ALIAS_ORDER,
  claudeModelDisplayName,
  contextWindowOf,
  EFFORTS,
  effortsFor,
  hasModelMapping,
  type ApiModelMap,
  type CachePoint,
  type CliModel,
  type DelegateEffort,
  type DelegateModel,
  type DelegateModelList,
  type Effort,
} from '@cosyee/shared';
import { type ApiConfig } from '../../accounts/api-config.js';
import { type Json } from '../../transcript.js';
import { type BackendRunOptions } from '../backend.js';
import { nativeCompactTokens } from '../compact.js';

const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

/** Claude 工具名 -> ACP tool_call.kind（edit 让 DelegateJobs 统计 files_changed） */
function claudeToolKind(name: string): string {
  if (EDIT_TOOLS.has(name)) return 'edit';
  if (name === 'Read') return 'read';
  if (name === 'Bash' || name === 'PowerShell') return 'execute';
  if (name === 'Glob' || name === 'Grep') return 'search';
  return 'other';
}

function toolLocations(name: string, input: Json): { path: string }[] | undefined {
  if (!EDIT_TOOLS.has(name)) return undefined;
  const p = typeof input.file_path === 'string' ? input.file_path : typeof input.notebook_path === 'string' ? input.notebook_path : '';
  return p.trim() ? [{ path: p.trim() }] : undefined;
}

/** 把 Claude tool_result 的 content（字符串或内容块数组）压成文本 */
function normalizeToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === 'string') parts.push(item);
      else if (item && typeof item === 'object' && item.type === 'text' && typeof item.text === 'string') parts.push(item.text);
    }
    return parts.join('\n');
  }
  if (content === undefined || content === null) return '';
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

export interface CompactBoundaryInfo {
  trigger?: string;
  before?: number;
  after?: number;
}

/** 识别主线程的 system/compact_boundary 事件（带 parent_tool_use_id 的子代理事件不算） */
export function parseCompactBoundary(msg: Json): CompactBoundaryInfo | null {
  if (!msg || typeof msg !== 'object') return null;
  if (msg.type !== 'system' || msg.subtype !== 'compact_boundary' || msg.parent_tool_use_id) return null;
  const meta = msg.compact_metadata && typeof msg.compact_metadata === 'object' ? (msg.compact_metadata as Json) : null;
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
  const trigger = typeof meta?.trigger === 'string' && meta.trigger ? meta.trigger : undefined;
  const before = num(meta?.pre_tokens);
  const after = num(meta?.post_tokens);
  return {
    ...(trigger ? { trigger } : {}),
    ...(before !== undefined ? { before } : {}),
    ...(after !== undefined ? { after } : {}),
  };
}

/** 从 /compact 的 result 帧（modelUsage / model_usage / usage）提取用量点，参照 run 的 CachePoint 口径 */
export function extractCompactUsage(
  msg: Json,
  fallbackModel: string | undefined,
): Array<{ point: CachePoint; window: number | null }> {
  const posTok = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const tag = (typeof msg.uuid === 'string' && msg.uuid) || randomUUID();
  const at = Date.now();
  const out: Array<{ point: CachePoint; window: number | null }> = [];

  const muRaw = msg.modelUsage ?? msg.model_usage;
  if (muRaw && typeof muRaw === 'object' && !Array.isArray(muRaw)) {
    const entries = Object.entries(muRaw as Record<string, unknown>).filter(
      ([m, v]) => m && !m.startsWith('<') && v && typeof v === 'object' && !Array.isArray(v),
    );
    for (const [model, raw] of entries) {
      const u = raw as Record<string, unknown>;
      const input = posTok(u.inputTokens ?? u.input_tokens);
      const create = posTok(u.cacheCreationInputTokens ?? u.cache_creation_input_tokens);
      const read = posTok(u.cacheReadInputTokens ?? u.cache_read_input_tokens);
      const output = posTok(u.outputTokens ?? u.output_tokens);
      const total = input + create + read;
      if (total <= 0) continue;
      const winVal = posTok(u.contextWindow ?? u.context_window);
      const win = winVal > 0 ? winVal : contextWindowOf(model);
      const id = entries.length > 1 ? `compact-${tag}-${model}` : `compact-${tag}`;
      out.push({
        point: { id, turn: 0, input, create, read, rate: (read / total) * 100, output, model, at },
        window: win,
      });
    }
    if (out.length > 0) return out;
  }

  const u = msg.usage;
  if (u && typeof u === 'object' && !Array.isArray(u)) {
    const rec = u as Record<string, unknown>;
    const input = posTok(rec.input_tokens ?? rec.inputTokens);
    const create = posTok(rec.cache_creation_input_tokens ?? rec.cacheCreationInputTokens);
    const read = posTok(rec.cache_read_input_tokens ?? rec.cacheReadInputTokens);
    const output = posTok(rec.output_tokens ?? rec.outputTokens);
    const total = input + create + read;
    if (total > 0) {
      const model = fallbackModel && !fallbackModel.startsWith('<') ? fallbackModel : undefined;
      out.push({
        point: {
          id: `compact-${tag}`,
          turn: 0,
          input,
          create,
          read,
          rate: (read / total) * 100,
          output,
          ...(model ? { model } : {}),
          at,
        },
        window: contextWindowOf(model),
      });
    }
  }
  return out;
}

export interface TranslatedResult {
  stopReason: string;
  response: string;
  usage?: Json;
  isError: boolean;
  errorMessage?: string;
}

export interface TranslateStep {
  updates: Json[];
  sessionId?: string;
  model?: string;
  result?: TranslatedResult;
  compactBoundary?: CompactBoundaryInfo;
}

/**
 * 纯函数状态机：把 Claude CLI `stream-json` 单条事件翻译成 ACP `session/update` 形状，
 * 同时汇总最终文本、完成的工具调用数与 result 帧，便于单元测试。
 */
export class ClaudeStreamTranslator {
  sessionId: string | undefined;
  model: string | undefined;
  result: TranslatedResult | undefined;
  private allText = '';
  private afterToolText = '';
  private readonly completedTools = new Set<string>();
  private readonly streamedTextForMsg = new Set<string>();
  private readonly streamedThinkForMsg = new Set<string>();
  private currentMsgId = '';
  private seq = 0;
  /** 上一段文字所属的 API 消息 id：换了消息再出文字时补一个空行 */
  private lastTextMsg: string | null = null;

  /** 记一段回答文字；换了一条消息时先补空行分隔（返回要推给界面的文字） */
  private addText(mid: string, text: string): string {
    let out = text;
    if (this.lastTextMsg !== null && mid !== this.lastTextMsg && this.afterToolText && !/\n\s*$/.test(this.afterToolText)) {
      out = '\n\n' + text;
    }
    this.lastTextMsg = mid;
    this.allText += out;
    this.afterToolText += out;
    return out;
  }

  /** 到目前为止流出来的全部回答文字（判断「回答就是报错本身」用） */
  get seenText(): string {
    return this.allText;
  }

  get toolCalls(): number {
    return this.completedTools.size;
  }

  get finalText(): string {
    return this.afterToolText.trim() ? this.afterToolText : this.allText;
  }

  push(msg: Json): TranslateStep {
    const step: TranslateStep = { updates: [] };
    if (!msg || typeof msg !== 'object') return step;

    if (msg.type === 'system' && msg.subtype === 'init') {
      if (typeof msg.session_id === 'string' && msg.session_id) {
        this.sessionId = msg.session_id;
        step.sessionId = msg.session_id;
      }
      if (typeof msg.model === 'string' && msg.model) {
        this.model = msg.model;
        step.model = msg.model;
      }
      return step;
    }

    if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
      const cb = parseCompactBoundary(msg);
      if (cb) {
        if (typeof msg.session_id === 'string' && msg.session_id) {
          this.sessionId = msg.session_id;
          step.sessionId = msg.session_id;
        }
        step.compactBoundary = cb;
        step.updates.push({
          sessionUpdate: 'compact_boundary',
          ...(cb.trigger ? { trigger: cb.trigger } : {}),
          ...(cb.before !== undefined ? { before: cb.before } : {}),
          ...(cb.after !== undefined ? { after: cb.after } : {}),
        });
      }
      return step;
    }

    if (msg.type === 'stream_event') {
      const ev = msg.event;
      if (ev?.type === 'message_start') {
        this.currentMsgId = typeof ev.message?.id === 'string' ? ev.message.id : '';
        if (!this.model && typeof ev.message?.model === 'string' && ev.message.model) {
          this.model = ev.message.model;
          step.model = ev.message.model;
        }
        return step;
      }
      if (ev?.type === 'message_stop') {
        this.currentMsgId = '';
        return step;
      }
      const apiMsgId = (typeof msg.api_message_id === 'string' && msg.api_message_id) || this.currentMsgId;
      if (ev?.type === 'content_block_delta' && ev.delta && typeof ev.delta === 'object') {
        const d = ev.delta as Json;
        if (d.type === 'text_delta' && typeof d.text === 'string' && d.text) {
          if (apiMsgId) this.streamedTextForMsg.add(apiMsgId);
          const t = this.addText(apiMsgId, d.text);
          step.updates.push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } });
        } else if (d.type === 'thinking_delta' && typeof d.thinking === 'string' && d.thinking) {
          if (apiMsgId) this.streamedThinkForMsg.add(apiMsgId);
          step.updates.push({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: d.thinking } });
        }
      }
      return step;
    }

    if (msg.type === 'assistant') {
      const m = msg.message;
      const mid = typeof m?.id === 'string' ? m.id : '';
      if (!this.model && typeof m?.model === 'string' && m.model) {
        this.model = m.model;
        step.model = m.model;
      }
      const blocks: Json[] = Array.isArray(m?.content) ? m.content : [];
      for (const b of blocks) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking) {
          if (!mid || !this.streamedThinkForMsg.has(mid)) {
            step.updates.push({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: b.thinking } });
          }
        } else if (b.type === 'text' && typeof b.text === 'string' && b.text) {
          if (!mid || !this.streamedTextForMsg.has(mid)) {
            const t = this.addText(mid, b.text);
            step.updates.push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } });
          }
        } else if (b.type === 'tool_use') {
          this.afterToolText = '';
          this.lastTextMsg = null;
          const toolCallId = typeof b.id === 'string' && b.id ? b.id : `c${this.seq++}`;
          const name = typeof b.name === 'string' && b.name ? b.name : 'tool';
          const input: Json = b.input && typeof b.input === 'object' && !Array.isArray(b.input) ? b.input : {};
          const kind = claudeToolKind(name);
          const locations = toolLocations(name, input);
          step.updates.push({
            sessionUpdate: 'tool_call',
            toolCallId,
            name,
            title: name,
            kind,
            status: 'in_progress',
            rawInput: input,
            ...(locations ? { locations } : {}),
          });
        }
      }
      return step;
    }

    if (msg.type === 'user') {
      const blocks: Json[] = Array.isArray(msg.message?.content) ? msg.message.content : [];
      for (const b of blocks) {
        if (!b || typeof b !== 'object' || b.type !== 'tool_result' || typeof b.tool_use_id !== 'string') continue;
        this.afterToolText = '';
        this.completedTools.add(b.tool_use_id);
        step.updates.push({
          sessionUpdate: 'tool_call_update',
          toolCallId: b.tool_use_id,
          status: b.is_error === true ? 'failed' : 'completed',
          rawOutput: normalizeToolResultContent(b.content),
        });
      }
      return step;
    }

    if (msg.type === 'result') {
      if (typeof msg.session_id === 'string' && msg.session_id) {
        this.sessionId = msg.session_id;
        step.sessionId = msg.session_id;
      }
      const subtype = typeof msg.subtype === 'string' ? msg.subtype : '';
      const isError = msg.is_error === true || (subtype !== '' && subtype !== 'success');
      const errFromList = Array.isArray(msg.errors)
        ? msg.errors.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).join('\n')
        : '';
      const text = typeof msg.result === 'string' ? msg.result : '';
      const usage = msg.usage && typeof msg.usage === 'object' ? (msg.usage as Json) : undefined;
      const rawStop = typeof msg.stop_reason === 'string' && msg.stop_reason ? msg.stop_reason : 'end_turn';
      const stopReason = NORMAL_STOPS.has(rawStop) ? 'end_turn' : rawStop;
      const translated: TranslatedResult = {
        stopReason,
        response: text || this.finalText,
        ...(usage ? { usage } : {}),
        isError,
        ...(isError ? { errorMessage: text || errFromList || `Claude 委派执行失败（${subtype || 'error'}）` } : {}),
      };
      this.result = translated;
      step.result = translated;
    }

    return step;
  }
}

const CLAUDE_EFFORTS = new Set<string>(EFFORTS.map((e) => e.id));
/** 当作正常结束的 API 停止原因（max_tokens / refusal 等保持原样，由上层标注提前结束） */
const NORMAL_STOPS = new Set(['end_turn', 'tool_use', 'pause_turn', 'stop_sequence']);
const asClaudeEffort = (e: string | null | undefined): Effort | null => (e && CLAUDE_EFFORTS.has(e) ? (e as Effort) : null);

/** CLI 因 401/403 发起的第 2 次及以后的重试（stream-json 的 system/api_retry 事件） */
export function isAuthRetry(msg: Json): boolean {
  if (msg?.type !== 'system' || msg.subtype !== 'api_retry') return false;
  const status = Number(msg.error_status);
  const attempt = Number(msg.attempt);
  return (status === 401 || status === 403) && Number.isFinite(attempt) && attempt >= 2;
}

/** 计算本次 Claude 委派新会话实际采用的模型与强度 */
export function resolveClaudeDelegateParams(o: Pick<BackendRunOptions, 'sessionId' | 'defaults' | 'effort'>): {
  model: string | null;
  effort: Effort | null;
} {
  if (o.sessionId) return { model: null, effort: null };
  const model = o.defaults?.model ?? o.defaults?.parentModel ?? null;
  const effort = asClaudeEffort(o.defaults?.effort) ?? asClaudeEffort(o.effort) ?? asClaudeEffort(o.defaults?.parentEffort) ?? null;
  return { model, effort };
}

/** Claude 委派子代理额外禁用的噪声工具（委派场景不会调用，保留 Bash / PowerShell / ToolSearch） */
export const CLAUDE_DELEGATE_DISALLOWED_TOOLS = [
  'Workflow',
  'ScheduleWakeup',
  'ReportFindings',
  'Skill',
  'CronCreate',
  'CronDelete',
  'CronList',
  'DesignSync',
  'EnterWorktree',
  'ExitWorktree',
  'McpTaskCheck',
  'PushNotification',
  'RemoteTrigger',
] as const;

/**
 * Claude CLI 原生自动压缩触发点 = min(模型窗口, CLAUDE_CODE_AUTO_COMPACT_WINDOW) − min(最大输出, 20k) − 13k（当前约 窗口 − 33k）。
 * 宿主按需压缩接管主路径后，原生自动压缩只作兜底（约窗口 90%，即 nativeCompactTokens(win)）：
 * - 已知模型窗口且 target + 33k < win（如 1M 模型：900k + 33k = 933k < 1M）→ 写 CLAUDE_CODE_AUTO_COMPACT_WINDOW = 933000；
 * - 模型窗口拿不到，或 target + 33k >= win（如 200k 模型：190k + 33k ≥ 200k）→ 不覆盖，沿用 CLI 默认
 *   （CLI 默认触发点 ≈ 窗口 − 33k，对 200k 是 83.5%、1M 是 96.7%，作为兜底可接受）。
 */
const CLAUDE_COMPACT_BUFFER = 33_000;

export function claudeNativeCompactWindow(model: string | null | undefined, apiMap?: ApiModelMap): number | null {
  let effective = model?.trim() || null;
  if (effective && apiMap?.alias && !/\[1m\]$/i.test(effective)) {
    const bare = stripContextSuffix(effective).toLowerCase() as keyof NonNullable<ApiModelMap['alias']>;
    const mapped = apiMap.alias[bare]?.id;
    if (mapped) effective = mapped;
  }
  const win = contextWindowOf(effective ?? undefined);
  if (win === null) return null;
  const windowSetting = nativeCompactTokens(win) + CLAUDE_COMPACT_BUFFER;
  return windowSetting < win ? windowSetting : null;
}

/**
 * 配了映射的 API / Kiro 账号能用的模型（委派菜单用）：先按 ALIAS_ORDER 列配过的别名
 * （value 仍是别名，由 CLI 按 ANTHROPIC_DEFAULT_*_MODEL 换成实际模型；显示名用映射 label → 实际模型的标准名），
 * 再列 extra（value 是实际 id，直接当 --model；跳过与别名或别名目标重复的）。
 * 强度沿用 effortsFor：CLI 列表没拉到 / 不在列表里 = 全部 5 档，列表里没有强度 = 不支持（空数组）。
 */
export function mappedDelegateModels(map: ApiModelMap, list: readonly CliModel[] | null | undefined): DelegateModel[] {
  const asDelegateEfforts = (efforts: Effort[] | null): DelegateEffort[] =>
    (efforts ?? []).filter((e): e is DelegateEffort => e !== 'default');
  const out: DelegateModel[] = [];
  const seen = new Set<string>();
  for (const a of ALIAS_ORDER) {
    const t = map.alias?.[a];
    if (!t?.id) continue;
    out.push({ value: a, displayName: t.label?.trim() || claudeModelDisplayName(t.id), efforts: asDelegateEfforts(effortsFor(a, list)) });
    seen.add(a).add(t.id);
  }
  for (const e of map.extra ?? []) {
    if (!e.id || seen.has(e.id)) continue;
    seen.add(e.id);
    out.push({ value: e.id, displayName: e.label?.trim() || e.id, efforts: asDelegateEfforts(effortsFor(e.id, list)) });
  }
  return out;
}

const stripContextSuffix = (m: string) => m.trim().replace(/\[[^\]]*\]$/, '');

/** 模型名在映射里能不能用：配过的别名、别名的实际模型、extra 条目（忽略 [1m] 这类后缀） */
export function mapSupportsModel(map: ApiModelMap, model: string): boolean {
  const m = stripContextSuffix(model);
  if (!m) return false;
  for (const a of ALIAS_ORDER) {
    const t = map.alias?.[a];
    if (t?.id && (m === a || m === stripContextSuffix(t.id))) return true;
  }
  return !!map.extra?.some((e) => e.id && stripContextSuffix(e.id) === m);
}

/** 不传 --model 时 Kiro 账号的默认模型：sonnet → opus → fable → haiku → 第一个 extra；映射为空返回 null */
export function mapDefaultModel(map: ApiModelMap): string | null {
  for (const a of ['sonnet', 'opus', 'fable', 'haiku'] as const) if (map.alias?.[a]?.id) return a;
  return map.extra?.find((e) => e.id)?.id ?? null;
}

/** 仅从已解析的映射推导委派模型，不读取账号或 CLI。 */
export function cachedMappedDelegateModels(map: ApiConfig['models'], kiro: boolean): DelegateModelList | null {
  if (!map || !hasModelMapping(map)) return null;
  const def = kiro && !map.fallback ? mapDefaultModel(map) : null;
  return {
    models: mappedDelegateModels(map, null),
    current: def ? { model: def, effort: null } : null,
    at: 0,
  };
}

/**
 * Kiro 账号新会话的模型预检：映射来自 kiro.rs /v1/models，是该账号能用的全部模型。
 * - 路线明确选的模型（defaults.model）不在映射里 → 返回 error（spawn 前就失败，交给委派的换默认重跑）
 * - 跟随主会话的模型（parentModel）不在映射里 → 换成账号默认模型（这不是用户给这个账号选的）
 * - 没有模型且映射没配兜底 → 用账号默认模型（CLI 自己的默认是 Opus 全名，Kiro 账号多半没有）
 * 返回 model = 要传给 --model 的值（null = 不改）。普通 API 账号没配的别名是直通，不在这里校验。
 */
export function kiroModelCheck(
  map: ApiModelMap | undefined,
  defaults: BackendRunOptions['defaults'],
): { model: string | null; error?: string; available: string[] } {
  if (!map || !hasModelMapping(map)) return { model: null, available: [] };
  const available = mappedDelegateModels(map, null).map((m) => m.value);
  const fallback = map.fallback ? null : mapDefaultModel(map);
  const explicit = defaults?.model?.trim();
  if (explicit) {
    return mapSupportsModel(map, explicit) ? { model: null, available } : { model: null, error: explicit, available };
  }
  const parent = defaults?.parentModel?.trim();
  if (parent && mapSupportsModel(map, parent)) return { model: null, available };
  return { model: fallback, available };
}

export interface SubagentAccountContext {
  id: string;
  /** 传给 CLAUDE_CONFIG_DIR 的目录（子代理配置空间；未启用子代理空间时可为 null） */
  dir: string | null;
  /** 主代理账号目录（API / Kiro 环境变量的读取来源；默认账号为 null） */
  mainDir: string | null;
}

export interface ClaudeBackendOptions {
  claudeGeneration?: (accountId: string) => number | undefined;
  /** 固定 claude 路径（null = 不可用）；不传则调用 findClaude() */
  claudePath?: string | null;
  resolve?: () => string | null;
  /** 新会话选用的子代理账号 id；不传则退回 o.account?.id 或 DEFAULT_ID */
  subagentAccountId?: () => string;
  /** 当前选中的 Claude 子代理账号是否已登录（便宜的本地检查，不启进程不联网）；不传默认为 true */
  isLoggedIn?: () => boolean;
  /** 指定账号是否已登录（便宜的本地检查）：true / false；null = 账号不存在；不传 = 视为已登录 */
  isAccountLoggedIn?: (accountId: string) => boolean | null;
  /** 启动子代理进程前准备其配置空间（建共享链接、同步 .claude.json、主→子同步凭据）；账号不存在返回 null */
  prepareAccount?: (accountId: string) => SubagentAccountContext | null;
  /** 子代理进程退出后回写凭据（子→主，较新者胜） */
  finishAccount?: (accountId: string) => void;
  /** 账号的 API / Kiro 配置（模型映射来源）；不传 = 只认 prepareAccount 返回的 mainDir（列模型时视为订阅账号） */
  apiConfigFor?: (accountId: string) => ApiConfig | null;
  /** 账号的 CLI 模型表（/api/models 那份；决定强度档位）；refresh=true 时 Kiro 账号会先重新拉映射。拿不到返回 null */
  cliModelList?: (accountId: string, refresh: boolean) => Promise<readonly CliModel[] | null>;
  /** 账号显示名（报错文案用） */
  accountLabel?: (accountId: string) => string | null;
  /** 兼容旧调用：续接时按 accountId 找回账号目录；不传则只认主会话账号与默认账号 */
  resolveAccount?: (accountId: string) => { id: string; dir: string | null } | null;
  /** 测试用：替换 spawn / kill */
  spawn?: typeof nodeSpawn;
  kill?: (pid: number) => void;
  /** 收到 result / stdout 结束 / exit 后等待进程完全 close 的宽限时间（毫秒），默认 5000 */
  exitGraceMs?: number;
  /** 多久没有任何输出（且没有工具在跑）算卡死，默认 10 分钟 */
  idleOutputMs?: number;
  /** 有工具在跑时多久没有任何输出算卡死，默认 30 分钟 */
  toolIdleMs?: number;
}
