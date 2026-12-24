// Claude CLI 无头委派后端：每次调用起一个 `claude -p --output-format stream-json --verbose` 子进程，
// 使用子代理账号的独立配置空间（CLAUDE_CONFIG_DIR 指向子代理空间，API / Kiro 环境变量仍从主代理账号目录读取，
// 登录凭据经 CLAUDE_SECURESTORAGE_CONFIG_DIR 与主代理账号共用），
// 禁用 Agent 工具防止递归委派，并把 stream-json 事件翻译成 ACP session/update 形状。
import { proxyPending, waitProxyReady, assertProxyReady } from '../proxy/runtime.js';
import { redactSecrets } from './jsonRpc.js';
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { scheduler } from '../scheduler/index.js';
import {
  ALIAS_ORDER,
  claudeModelDisplayName,
  contextWindowOf,
  EFFORTS,
  effortsFor,
  hasModelMapping,
  PRIMARY_MODELS,
  tunedDenyList,
  type ApiModelMap,
  type CachePoint,
  type CliModel,
  type DelegateEffort,
  type DelegateModel,
  type DelegateModelList,
  type Effort,
  type LedgerAccountKind,
  type SubagentAvailability,
} from '@cosyee/shared';
import { type ApiConfig, readApiConfig } from '../accounts/api-config.js';
import { isIsolatedDir } from '../accounts/isolated.js';
import { DEFAULT_ID } from '../accounts/index.js';
import { apiFlagEnv, claudeEnv, credStorageDirFor, findClaude, killTree, removePrivateSettings, spawnSpec, writePrivateSettings, watchProxyChild } from '../claude/bin.js';
import { delegateEnv, delegateMeta, isBackendDirect, PROXY_VARS } from '../proxy/env.js';
import { formatSpawnCmd, recordChild } from '../childRegistry.js';
import { captureClaudeGeneration, recordClaudeRateLimitEvent } from '../ledger/collect/claudeSnapshots.js';
import { type Json, LineSplitter, parseLine } from '../transcript.js';
import {
  BackendError,
  stripInheritedIdentity,
  taskIdentityEnv,
  type BackendCompactOptions,
  type BackendCompactResult,
  type BackendResult,
  type BackendRunOptions,
  type DelegateBackend,
} from './backend.js';
import { nativeCompactTokens } from './compact.js';
import { safePush } from './usage/index.js';
import { getDelegateTuning } from './tuning.js';
import { NATIVE_SUBAGENT_TOOLS } from './mcp.js';
import { browserCallerEnv } from '../browser/caller.js';
import { ClaudeUsageAdapter } from './usage/claudeUsage.js';

const isWin = process.platform === 'win32';
const STDERR_TAIL_BYTES = 4 * 1024;
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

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

function formatCompactBoundaryNotice(cb: CompactBoundaryInfo): string {
  const kind = cb.trigger === 'manual' ? '上下文压缩完成' : '触发了 Claude 原生自动压缩';
  if (cb.before !== undefined && cb.after !== undefined) return `${kind}（${cb.before} → ${cb.after} tokens）`;
  if (cb.before !== undefined) return `${kind}（压缩前 ${cb.before} tokens）`;
  return kind;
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

/** 构造无头 claude 委派子进程的命令行参数（不含可执行文件；prompt 经 stdin 写入） */
export function buildClaudeDelegateArgs(
  o: Pick<BackendRunOptions, 'sessionId' | 'systemPrompt' | 'defaults' | 'effort' | 'tools' | 'disallowedTools'>,
  claudePath: string,
  settingsFile?: string | null,
  opts?: { allowSlashCommands?: boolean },
): string[] {
  const disallowed: string[] = [...NATIVE_SUBAGENT_TOOLS];
  for (const t of tunedDenyList(CLAUDE_DELEGATE_DISALLOWED_TOOLS, 'claude', getDelegateTuning())) if (!disallowed.includes(t)) disallowed.push(t);
  if (o.disallowedTools?.length) {
    for (const t of o.disallowedTools) {
      const name = t.trim();
      if (name && !disallowed.includes(name)) disallowed.push(name);
    }
  }
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    ...(opts?.allowSlashCommands ? [] : ['--disable-slash-commands']),
    // 只读项目级设置与 CLAUDE.md（project / local），不读用户级 CLAUDE.md、hooks、插件、输出风格；--settings 文件照常生效
    '--setting-sources', 'project,local',
    // 禁止递归委派、原生子代理 / Agent Teams 与委派不会调用的噪声工具（以及智能体 frontmatter 禁用的工具）；子进程也不注册 cosyee MCP
    '--disallowedTools', disallowed.join(','),
  ];
  // --tools 只管内置工具：MCP 工具名（mcp__*）不传，带规则的写法（如 Bash(git:*)）取工具名；
  // frontmatter 写了 tools: 但为空时视为没写，免得把内置工具全部关掉
  const rawTools = (o.tools ?? []).map((t) => t.trim()).filter(Boolean);
  if (rawTools.length && !rawTools.includes('*')) {
    const allowed = [...new Set(rawTools.filter((t) => !t.startsWith('mcp__')).map((t) => t.replace(/\(.*$/, '').trim()).filter(Boolean))];
    args.push('--tools', allowed.join(','));
  }
  // 子代理一律不做工具权限拦截：只读（计划模式 / Explore / Plan）只靠提示词约束
  args.push('--allow-dangerously-skip-permissions', '--permission-mode', 'bypassPermissions');
  const { model, effort } = resolveClaudeDelegateParams(o);
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (o.systemPrompt) {
    // 续聊也要带：--resume 不会沿用上次进程的追加提示词；Windows 下 .cmd/.bat 经 cmd.exe 转发，换行会截断命令行
    const sp = isWin && /\.(cmd|bat)$/i.test(claudePath) ? o.systemPrompt.replace(/[\r\n]+/g, ' ') : o.systemPrompt;
    args.push('--append-system-prompt', sp);
  }
  if (settingsFile) args.push('--settings', settingsFile);
  if (o.sessionId) args.push('--resume', o.sessionId);
  return args;
}

/** 构造 /compact 进程的命令行参数：复用 buildClaudeDelegateArgs，仅去掉 --disable-slash-commands */
export function buildClaudeCompactArgs(sessionId: string, claudePath: string, settingsFile?: string | null): string[] {
  return buildClaudeDelegateArgs({ sessionId }, claudePath, settingsFile, { allowSlashCommands: true });
}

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

const DEFAULT_EXIT_GRACE_MS = 5000;

export class ClaudeBackend implements DelegateBackend {
  readonly id = 'claude';
  readonly label = 'Claude';
  private readonly fixedPath: string | null | undefined;
  private readonly resolveFn: () => string | null;
  private readonly subagentAccountIdFn?: () => string;
  private readonly isLoggedInFn?: () => boolean;
  private readonly isAccountLoggedInFn?: (accountId: string) => boolean | null;
  private readonly prepareAccountFn?: ClaudeBackendOptions['prepareAccount'];
  private readonly finishAccountFn?: ClaudeBackendOptions['finishAccount'];
  private readonly resolveAccountFn?: ClaudeBackendOptions['resolveAccount'];
  private readonly apiConfigForFn?: ClaudeBackendOptions['apiConfigFor'];
  private readonly claudeGeneration?: ClaudeBackendOptions['claudeGeneration'];
  private readonly cliModelListFn?: ClaudeBackendOptions['cliModelList'];
  private readonly accountLabelFn?: ClaudeBackendOptions['accountLabel'];
  private readonly spawnFn: typeof nodeSpawn;
  private readonly killFn: (pid: number) => void;
  private readonly exitGraceMs: number;
  private readonly idleOutputMs: number;
  private readonly toolIdleMs: number;
  /** 按账号 id 统计当前运行中的无头 Claude 子代理进程数 */
  private readonly activeByAccount = new Map<string, number>();
  private readonly activeAborters = new Map<string, Set<() => void>>();

  constructor(opts: ClaudeBackendOptions = {}) {
    this.fixedPath = opts.claudePath;
    this.resolveFn = opts.resolve ?? findClaude;
    this.subagentAccountIdFn = opts.subagentAccountId;
    this.isLoggedInFn = opts.isLoggedIn;
    this.isAccountLoggedInFn = opts.isAccountLoggedIn;
    this.prepareAccountFn = opts.prepareAccount;
    this.finishAccountFn = opts.finishAccount;
    this.resolveAccountFn = opts.resolveAccount;
    this.apiConfigForFn = opts.apiConfigFor;
    this.claudeGeneration = opts.claudeGeneration;
    this.cliModelListFn = opts.cliModelList;
    this.accountLabelFn = opts.accountLabel;
    this.spawnFn = opts.spawn ?? nodeSpawn;
    this.killFn = opts.kill ?? killTree;
    this.exitGraceMs = opts.exitGraceMs ?? DEFAULT_EXIT_GRACE_MS;
    this.idleOutputMs = opts.idleOutputMs ?? 10 * 60_000;
    this.toolIdleMs = opts.toolIdleMs ?? 30 * 60_000;
  }

  private getPath(): string | null {
    if (this.fixedPath !== undefined) return this.fixedPath;
    return this.resolveFn();
  }

  private pickAccount(
    o: Pick<BackendRunOptions, 'sessionId' | 'accountId' | 'routeAccountId' | 'account'>,
  ): SubagentAccountContext {
    const isResume = !!(o.sessionId && o.accountId);
    const targetId = isResume ? o.accountId! : (o.routeAccountId ?? this.subagentAccountIdFn?.() ?? o.account?.id ?? DEFAULT_ID);
    const rejectIsolated = (ctx: SubagentAccountContext): SubagentAccountContext => {
      if (isIsolatedDir(ctx.dir, 'claude') || isIsolatedDir(ctx.mainDir, 'claude')) {
        throw new BackendError('这个账号只能在虚拟机里使用', o.sessionId, ctx.id);
      }
      return ctx;
    };

    if (this.prepareAccountFn) {
      let prepared: SubagentAccountContext | null;
      try {
        prepared = this.prepareAccountFn(targetId);
      } catch (e) {
        throw new BackendError(errMsg(e), o.sessionId, targetId);
      }
      if (!prepared) {
        throw new BackendError(
          isResume ? '创建这个委派会话的账号已移除，请新建委派' : '子代理账号不存在，请在子代理设置里重新选择',
          o.sessionId,
          targetId,
        );
      }
      return rejectIsolated(prepared);
    }

    if (isResume) {
      if (o.account && o.account.id === targetId) return rejectIsolated({ id: o.account.id, dir: o.account.dir, mainDir: o.account.dir });
      if (this.resolveAccountFn) {
        const found = this.resolveAccountFn(targetId);
        if (!found) throw new BackendError('创建这个委派会话的账号已移除，请新建委派', o.sessionId, targetId);
        return rejectIsolated({ id: found.id, dir: found.dir, mainDir: found.dir });
      }
      if (targetId === DEFAULT_ID) return { id: DEFAULT_ID, dir: null, mainDir: null };
      throw new BackendError('创建这个委派会话的账号已移除，请新建委派', o.sessionId, targetId);
    }
    if (o.routeAccountId !== undefined && o.routeAccountId !== o.account?.id) {
      const found = this.resolveAccountFn?.(o.routeAccountId) ?? (o.routeAccountId === DEFAULT_ID ? { id: DEFAULT_ID, dir: null } : null);
      if (!found) throw new BackendError('子代理账号不存在，请在子代理设置里重新选择', undefined, o.routeAccountId);
      return rejectIsolated({ id: found.id, dir: found.dir, mainDir: found.dir });
    }
    const base = o.account ?? { id: DEFAULT_ID, dir: null };
    return rejectIsolated({ id: base.id, dir: base.dir, mainDir: base.dir });
  }

  accountAvailability(accountId: string): SubagentAvailability {
    if (this.getPath() === null) return { ok: false, reason: '未安装 Claude CLI' };
    const logged = this.isAccountLoggedInFn?.(accountId);
    if (logged === null) return { ok: false, reason: 'Claude 账号已移除' };
    if (logged === false) return { ok: false, reason: 'Claude 账号未登录' };
    return { ok: true };
  }

  availability(): SubagentAvailability {
    if (this.getPath() === null) return { ok: false, reason: '未安装 Claude CLI' };
    if (this.isLoggedInFn && !this.isLoggedInFn()) return { ok: false, reason: 'Claude 子代理账号未登录' };
    return { ok: true };
  }

  available(): boolean {
    return this.availability().ok;
  }

  /** 当前运行中的 Claude 委派子进程数（传 accountId 时仅统计该账号，不传返回总数） */
  runningCount(accountId?: string): number {
    if (accountId !== undefined) return this.activeByAccount.get(accountId) ?? 0;
    let total = 0;
    for (const n of this.activeByAccount.values()) total += n;
    return total;
  }

  /** 强制中断指定账号正在执行的 Claude 委派任务（移除账号 force 时用） */
  stopAccount(accountId: string): void {
    const set = this.activeAborters.get(accountId);
    if (!set) return;
    for (const abort of [...set]) {
      try {
        abort();
      } catch { /* ignore */ }
    }
  }

  /** Claude 每次任务单独启动，忙进程随任务退出，不会复用到下一轮。 */
  retireAll(): void {
    for (const id of this.activeAborters.keys()) {
      if (!this.runningCount(id)) this.stopAccount(id);
    }
  }

  private addAborter(accountId: string, fn: () => void): void {
    let set = this.activeAborters.get(accountId);
    if (!set) {
      set = new Set();
      this.activeAborters.set(accountId, set);
    }
    set.add(fn);
  }

  private removeAborter(accountId: string, fn: () => void): void {
    const set = this.activeAborters.get(accountId);
    if (!set) return;
    set.delete(fn);
    if (set.size === 0) this.activeAborters.delete(accountId);
  }

  /**
   * 委派可选的模型。配了模型映射的 API / Kiro 账号只列映射里的模型（别名显示实际模型名，没配的别名不列，
   * extra 用实际 id）；没配映射的账号（订阅、直通 API）仍是标准的四个别名。
   */
  async models(o: { cwd?: string; refresh?: boolean; accountId?: string } = {}): Promise<DelegateModelList> {
    const accountId = o.accountId ?? this.subagentAccountIdFn?.() ?? DEFAULT_ID;
    if (this.apiConfigForFn) {
      // 先取 CLI 模型表：Kiro 账号刷新时会重新拉映射并写回配置，之后再读映射
      let list: readonly CliModel[] | null = null;
      try {
        list = (await this.cliModelListFn?.(accountId, !!o.refresh)) ?? null;
      } catch { /* 拿不到列表时强度按全部档位 */ }
      let cfg: ApiConfig | null = null;
      try {
        cfg = this.apiConfigForFn(accountId);
      } catch { /* 读不到配置按订阅账号处理 */ }
      if (cfg?.models && hasModelMapping(cfg.models)) {
        const def = cfg.kiro && !cfg.models.fallback ? mapDefaultModel(cfg.models) : null;
        return {
          models: mappedDelegateModels(cfg.models, list),
          current: def ? { model: def, effort: null } : null,
          at: Date.now(),
        };
      }
    }
    const allEfforts = EFFORTS.map((e) => e.id).filter((e): e is DelegateEffort => e !== 'default');
    return {
      models: PRIMARY_MODELS.map((m) => ({ value: m.id, displayName: m.label, efforts: [...allEfforts] })),
      current: null,
      at: Date.now(),
    };
  }

  /** 配了模型映射的 API / Kiro 账号返回映射里的模型列表；无映射（订阅 / 直通 API）返回 null 表示不限 */
  cachedModels(accountId?: string): DelegateModelList | null {
    if (!this.apiConfigForFn) return null;
    const id = accountId ?? this.subagentAccountIdFn?.() ?? DEFAULT_ID;
    let cfg: ApiConfig | null = null;
    try {
      cfg = this.apiConfigForFn(id);
    } catch {
      return null;
    }
    return cachedMappedDelegateModels(cfg?.models, !!cfg?.kiro);
  }

  private runtimeApiConfig(account: SubagentAccountContext, sessionId?: string): ApiConfig | null {
    try {
      return this.apiConfigForFn ? this.apiConfigForFn(account.id) : readApiConfig(account.mainDir);
    } catch {
      try {
        this.finishAccountFn?.(account.id);
      } catch { /* ignore */ }
      throw new BackendError('Claude 账号配置不可用', sessionId, account.id);
    }
  }

  private prepareRuntime(
    account: SubagentAccountContext,
    opts: {
      model?: string | null;
      apiCfg: ApiConfig | null;
      parentSessionId?: string;
      taskId?: string;
    },
  ): { env: NodeJS.ProcessEnv; settingsFile: string } {
    // 子代理空间与主代理共用凭据存储（同一份令牌、同一把刷新锁），不再各持一份 refresh token 互相踢掉
    const sharedCred = account.dir !== account.mainDir ? credStorageDirFor(account.mainDir) : undefined;
    const env = stripInheritedIdentity(claudeEnv(account.dir, account.mainDir, sharedCred));
    Object.assign(env, taskIdentityEnv(opts), browserCallerEnv(opts.taskId));
    const direct = isBackendDirect('claude');
    delegateEnv(env, 'claude');
    const apiEnv = apiFlagEnv(account.mainDir, !direct);
    // 原生自动压缩仅作兜底（约窗口 90%，窗口未知时不覆盖用 CLI 默认）。走 flag settings 而不是进程环境变量：
    // claudeEnv 会剥掉 CLAUDE_CODE_*，且用户 settings.json 的 env 会盖过进程环境变量，所以每次都写 settings 文件
    const compactWindow = claudeNativeCompactWindow(opts.model, opts.apiCfg?.models);
    const settingsEnv: Record<string, string> = {
      ...(compactWindow !== null ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(compactWindow) } : {}),
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      ...apiEnv,
      ...(direct ? Object.fromEntries(PROXY_VARS.flatMap(key => [[key, ''], [key.toLowerCase(), '']])) : {}),
    };
    const settingsFile = writePrivateSettings(`delegate-${randomUUID()}`, {
      ...(Object.keys(settingsEnv).length ? { env: settingsEnv } : {}),
      autoCompactEnabled: true,
      // 子代理不用用户的自动记忆与输出风格（local 设置里可能带用户选的风格，这里强制默认）
      autoMemoryEnabled: false,
      outputStyle: 'default',
    });
    return { env, settingsFile };
  }

  async run(o: BackendRunOptions): Promise<BackendResult> {
    if (proxyPending()) await waitProxyReady({ signal: o.signal });
    if (o.signal.aborted) throw new Error('已取消');
    const claudePath = this.getPath();
    if (!claudePath) throw new Error('未安装 Claude CLI');

    const account = this.pickAccount(o);
    const isCurrentQuota = captureClaudeGeneration(account.id, this.claudeGeneration);
    const apiCfg = this.runtimeApiConfig(account, o.sessionId);
    const accountKind: LedgerAccountKind = apiCfg?.kiro ? 'kiro' : apiCfg ? 'api' : 'subscription';
    const accountName = () => {
      try {
        return this.accountLabelFn?.(account.id) || account.id;
      } catch {
        return account.id;
      }
    };
    // Kiro 账号：映射就是该账号能用的全部模型，没有的模型请求 kiro.rs 只会回 401（CLI 还会重试 10 次近 3 分钟），
    // 所以启动前先校验，不支持就立即失败（委派会换默认重跑）；没指定模型时传账号默认模型，不让 CLI 落到 Opus 全名
    if (apiCfg?.kiro && !o.sessionId) {
      const check = kiroModelCheck(apiCfg.models, o.defaults);
      if (check.error) {
        try {
          this.finishAccountFn?.(account.id);
        } catch { /* ignore */ }
        const avail = check.available.length ? `（可用：${check.available.join('、')}）` : '';
        throw new BackendError(`Kiro 账号 ${accountName()} 没有 ${check.error} 模型${avail}`, undefined, account.id, { replyIsError: true });
      }
      if (check.model) o = { ...o, defaults: { ...(o.defaults ?? { model: null, effort: null }), model: check.model } };
    }
    let env: NodeJS.ProcessEnv;
    let settingsFile: string | null = null;
    let chosenEffort: Effort | null;
    let spec: ReturnType<typeof spawnSpec>;
    try {
      const resolved = resolveClaudeDelegateParams(o);
      chosenEffort = resolved.effort;
      ({ env, settingsFile } = this.prepareRuntime(account, {
        model: resolved.model ?? o.resume?.model ?? null,
        apiCfg,
        parentSessionId: o.parentSessionId,
        taskId: o.taskId,
      }));
      const args = buildClaudeDelegateArgs(o, claudePath, settingsFile);
      spec = spawnSpec(claudePath, args);
    } catch (e) {
      removePrivateSettings(settingsFile);
      throw e;
    }

    return new Promise<BackendResult>((resolve, reject) => {
      let settled = false;
      let aborted = false;
      let finishedAccount = false;
      let activeTracked = false;
      let stderrTail = '';
      let reportedSession: string | undefined;
      let reportedModel = false;
      let exitGraceTimer: ReturnType<typeof setTimeout> | null = null;
      let resultGraceTimer: ReturnType<typeof setTimeout> | null = null;
      const runKey = o.taskId ?? o.sessionId ?? randomUUID();
      let idleJob: string | null = null;
      let idleDeadline = 0;
      let idleWithTools = false;
      const runningTools = new Set<string>();
      let proc: ReturnType<typeof nodeSpawn> | null = null;
      const translator = new ClaudeStreamTranslator();
      const usage = o.onUsage ? new ClaudeUsageAdapter() : null;
      const splitter = new LineSplitter();

      const decActiveOnce = () => {
        if (!activeTracked) return;
        activeTracked = false;
        this.removeAborter(account.id, onAbort);
        const n = (this.activeByAccount.get(account.id) ?? 0) - 1;
        if (n > 0) this.activeByAccount.set(account.id, n);
        else this.activeByAccount.delete(account.id);
      };

      const finishAccountOnce = () => {
        if (finishedAccount) return;
        finishedAccount = true;
        try {
          this.finishAccountFn?.(account.id);
        } catch { /* 回写失败不阻断结果返回 */ }
      };

      const onAbort = () => {
        aborted = true;
        if (proc?.pid) {
          try {
            this.killFn(proc.pid);
          } catch { /* ignore */ }
        }
        done(() => reject(new Error('已取消')));
      };

      const cleanup = () => {
        decActiveOnce();
        o.signal.removeEventListener('abort', onAbort);
        if (exitGraceTimer) {
          clearTimeout(exitGraceTimer);
          exitGraceTimer = null;
        }
        if (resultGraceTimer) {
          clearTimeout(resultGraceTimer);
          resultGraceTimer = null;
        }
        if (idleJob) {
          scheduler.unregister(idleJob);
          idleJob = null;
        }
        removePrivateSettings(settingsFile);
        settingsFile = null;
      };
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };

      const settleFromExit = (code: number | null, sig: NodeJS.Signals | null, whyOverride?: string) => {
        finishAccountOnce();
        for (const line of splitter.flush()) consumeLine(line);
        if (aborted) return done(() => reject(new Error('已取消')));
        const sid = translator.sessionId ?? o.sessionId ?? '';
        const res = translator.result;
        if (res) {
          if (res.isError) {
            const errText = res.errorMessage ?? 'Claude 委派执行失败';
            // 没调过工具、流出来的文字就是这条报错（如模型名不对时 CLI 以 assistant 文本回一句 API Error）：不算真正开始
            const seen = translator.seenText.trim();
            // 比较时忽略空白差异：多条消息之间补的空行不该让「回答就是报错」认不出来
            const norm = (x: string) => x.replace(/\s+/g, ' ').trim();
            const replyIsError = translator.toolCalls === 0 && (!seen || norm(seen) === norm(errText));
            return done(() => reject(new BackendError(errText, sid || undefined, account.id, { replyIsError })));
          }
          return done(() =>
            resolve({
              stopReason: res.stopReason,
              response: res.response,
              sessionId: sid,
              accountId: account.id,
              toolCalls: translator.toolCalls,
              ...(res.usage ? { usage: res.usage } : {}),
            }),
          );
        }
        if (code === 0 && translator.finalText) {
          return done(() =>
            resolve({
              stopReason: 'end_turn',
              response: translator.finalText,
              sessionId: sid,
              accountId: account.id,
              toolCalls: translator.toolCalls,
            }),
          );
        }
        // 报错会给主代理和界面看：先把 Key / Token 之类遮掉
        const tail = redactSecrets(stderrTail.trim());
        const why = whyOverride ?? (sig ? `被信号 ${sig} 终止` : `退出码 ${code}`);
        done(() =>
          reject(
            new BackendError(
              `Claude 委派进程异常退出（${why}）${tail ? `\n${tail}` : ''}`,
              sid || undefined,
              account.id,
            ),
          ),
        );
      };

      /** 有输出就重新计时：长时间没有任何输出（API 重试也会有 system 事件）就杀掉进程按无响应结束 */
      const armIdle = () => {
        if (settled) return;
        idleWithTools = runningTools.size > 0;
        const ms = idleWithTools ? Math.max(this.toolIdleMs, this.idleOutputMs) : this.idleOutputMs;
        const delayMs = Math.max(1, ms);
        idleDeadline = Date.now() + delayMs;
        if (idleJob) {
          scheduler.reschedule(idleJob, { kind: 'delay', delayMs });
          return;
        }
        idleJob = scheduler.upsertKeyed({
          id: 'delegate.claude.run.watchdog',
          owner: `delegate:${runKey}`,
          title: 'Claude 委派运行看门狗',
          group: 'delegate',
          lane: 'memory',
          cost: 'low',
          critical: true,
          schedule: { kind: 'delay', delayMs },
          run: (ctx) => {
            if (settled || ctx.now() < idleDeadline) return;
            if (proc?.pid) {
              try {
                this.killFn(proc.pid);
              } catch { /* ignore */ }
            }
            finishAccountOnce();
            const ms = idleWithTools ? Math.max(this.toolIdleMs, this.idleOutputMs) : this.idleOutputMs;
            const span = ms >= 60_000 ? `${Math.round(ms / 60_000)} 分钟内` : `${Math.max(1, Math.round(ms / 1000))}s 内`;
            const sid = translator.sessionId ?? o.sessionId;
            done(() =>
              reject(
                new BackendError(`委派任务无响应（${idleWithTools ? '有工具调用一直没结束，' : ''}${span}没有任何输出），可以用 conversation_id 重试`, sid || undefined, account.id),
              ),
            );
          },
        }, `${runKey}:${randomUUID()}`);
      };

      const armResultGrace = (reason: string) => {
        if (settled || resultGraceTimer) return;
        resultGraceTimer = setTimeout(() => {
          resultGraceTimer = null;
          if (settled) return;
          if (proc?.pid) {
            try {
              this.killFn(proc.pid);
            } catch { /* ignore */ }
          }
          settleFromExit(null, null, reason);
        }, this.exitGraceMs);
        resultGraceTimer.unref?.();
      };

      try {
        assertProxyReady();
        proc = this.spawnFn(spec.command, spec.args, {
          cwd: o.cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          windowsVerbatimArguments: spec.verbatim,
        });
      } catch (e) {
        cleanup();
        reject(new BackendError(`无法启动 Claude 委派进程: ${errMsg(e)}`, o.sessionId, account.id));
        return;
      }

      if (!isBackendDirect('claude')) watchProxyChild(proc);
      activeTracked = true;
      this.activeByAccount.set(account.id, (this.activeByAccount.get(account.id) ?? 0) + 1);
      this.addAborter(account.id, onAbort);
      if (proc.pid) {
        recordChild(proc.pid, 'claude-delegate', formatSpawnCmd(spec.command, spec.args), delegateMeta('claude'));
        try {
          o.onPid?.(proc.pid);
        } catch { /* 回调出错不影响执行 */ }
      }
      o.signal.addEventListener('abort', onAbort, { once: true });

      const consumeLine = (line: string) => {
        if (settled) return;
        const msg = parseLine(line);
        if (!msg) return;
        if (msg.type === 'rate_limit_event') {
          recordClaudeRateLimitEvent(msg, account.id, accountKind, Date.now(), isCurrentQuota);
        }
        if (apiCfg && isAuthRetry(msg)) {
          // API / Kiro 账号是静态 Key：401/403 重试不会变好，CLI 却对 401 一律退避重试 10 次（约 170 秒）。
          // 容忍一次偶发，第二次仍被拒就杀进程直接失败。订阅账号不走这里（CLI 的 401 重试会刷新 OAuth 令牌）
          if (proc?.pid) {
            try {
              this.killFn(proc.pid);
            } catch { /* ignore */ }
          }
          finishAccountOnce();
          const seen = translator.seenText.trim();
          const sid = translator.sessionId ?? o.sessionId;
          const status = Number(msg.error_status);
          const model = translator.model ?? resolveClaudeDelegateParams(o).model;
          const why = apiCfg.kiro
            ? `Kiro 账号 ${accountName()} 的请求被 kiro.rs 拒绝（${status}）：登录已失效、额度已用完，或该账号用不了${model ? `模型 ${model}` : '所选模型'}`
            : `API 账号 ${accountName()} 认证失败（${status}）：API Key 无效 / 已过期，或该 Key 用不了${model ? `模型 ${model}` : '所选模型'}`;
          done(() => reject(new BackendError(why, sid || undefined, account.id, { replyIsError: translator.toolCalls === 0 && !seen })));
          return;
        }
        const step = translator.push(msg);
        if (step.sessionId && step.sessionId !== reportedSession) {
          reportedSession = step.sessionId;
          try {
            o.onSession?.(step.sessionId, account.id);
          } catch { /* 回调出错不影响执行 */ }
        }
        if (step.model && !reportedModel) {
          reportedModel = true;
          try {
            o.onModel?.({ model: step.model, effort: chosenEffort });
          } catch { /* 展示出错不影响执行 */ }
        }
        for (const u of step.updates) {
          if (u.sessionUpdate === 'tool_call' && typeof u.toolCallId === 'string') runningTools.add(u.toolCallId);
          else if (u.sessionUpdate === 'tool_call_update' && typeof u.toolCallId === 'string') runningTools.delete(u.toolCallId);
          try {
            o.onUpdate?.(u);
          } catch { /* 展示出错不影响执行 */ }
        }
        if (step.compactBoundary) {
          try {
            o.onWarn?.(formatCompactBoundaryNotice(step.compactBoundary));
          } catch { /* 告警回调出错不影响执行 */ }
        }
        if (usage) {
          for (const pt of safePush(usage, msg)) {
            try {
              o.onUsage?.(pt, usage.window());
            } catch { /* 展示出错不影响执行 */ }
          }
        }
        if (step.result) armResultGrace('输出结束后进程未退出');
      };

      proc.stdout?.on('data', (d: Buffer | string) => {
        for (const line of splitter.push(d)) consumeLine(line);
        armIdle();
      });
      proc.stdout?.on('end', () => {
        for (const line of splitter.flush()) consumeLine(line);
        armResultGrace('stdout 结束后进程未退出');
      });
      proc.stderr?.on('data', (d: Buffer | string) => {
        stderrTail = (stderrTail + d.toString()).slice(-STDERR_TAIL_BYTES);
      });
      proc.stdin?.on('error', () => { /* 进程提前退出时的 EPIPE 由 close 处理 */ });
      proc.on('error', (err) => {
        done(() => reject(new BackendError(`无法启动 Claude 委派进程: ${err.message}`, translator.sessionId ?? o.sessionId, account.id)));
      });
      proc.on('exit', (code, sig) => {
        if (settled || exitGraceTimer) return;
        exitGraceTimer = setTimeout(() => {
          exitGraceTimer = null;
          if (settled) return;
          proc?.stdout?.destroy();
          proc?.stderr?.destroy();
          settleFromExit(code, sig);
        }, Math.min(this.exitGraceMs, 1000));
        exitGraceTimer.unref?.();
      });
      proc.on('close', (code, sig) => {
        settleFromExit(code, sig);
      });

      armIdle();
      // 通过 stdin 传入 prompt，避开 Windows 命令行长度与换行限制
      try {
        proc.stdin?.end(o.prompt);
      } catch { /* 由 close 处理 */ }
    });
  }

  /**
   * 宿主按需压缩：起一次性 `claude -p --resume <sessionId>` 进程（不带 --disable-slash-commands），
   * stdin 直接写入 `/compact [instructions]`；只认主线程的 `system/compact_boundary` 事件。
   */
  async compact(o: BackendCompactOptions): Promise<BackendCompactResult> {
    if (proxyPending()) await waitProxyReady({ signal: o.signal });
    if (o.signal.aborted) throw new Error('已取消');
    const claudePath = this.getPath();
    if (!claudePath) return { ok: false, detail: '未安装 Claude CLI' };

    let account: SubagentAccountContext;
    try {
      account = this.pickAccount({ sessionId: o.sessionId, accountId: o.accountId });
    } catch (e) {
      return { ok: false, detail: errMsg(e) };
    }
    const isCurrentQuota = captureClaudeGeneration(account.id, this.claudeGeneration);
    let apiCfg: ApiConfig | null;
    try {
      apiCfg = this.runtimeApiConfig(account, o.sessionId);
    } catch {
      return { ok: false, detail: 'Claude 账号配置不可用' };
    }
    const accountKind: LedgerAccountKind = apiCfg?.kiro ? 'kiro' : apiCfg ? 'api' : 'subscription';
    const accountName = () => {
      try {
        return this.accountLabelFn?.(account.id) || account.id;
      } catch {
        return account.id;
      }
    };

    let env: NodeJS.ProcessEnv;
    let settingsFile: string | null = null;
    let spec: ReturnType<typeof spawnSpec>;
    try {
      // compact 不传 --model，只用生效的默认模型估算原生压缩窗口。
      const map = apiCfg?.models;
      const model = map?.fallback || (apiCfg?.kiro && map ? mapDefaultModel(map) : null);
      ({ env, settingsFile } = this.prepareRuntime(account, { apiCfg, model }));
      const args = buildClaudeCompactArgs(o.sessionId, claudePath, settingsFile);
      spec = spawnSpec(claudePath, args);
    } catch (e) {
      removePrivateSettings(settingsFile);
      try {
        this.finishAccountFn?.(account.id);
      } catch { /* ignore */ }
      return { ok: false, detail: errMsg(e) };
    }

    const inst = o.instructions?.trim();
    const compactPrompt = inst ? `/compact ${inst}` : '/compact';

    return new Promise<BackendCompactResult>((resolve, reject) => {
      let settled = false;
      let aborted = false;
      let finishedAccount = false;
      let activeTracked = false;
      let stderrTail = '';
      let currentModel: string | undefined;
      let boundary: CompactBoundaryInfo | null = null;
      let gotResult = false;
      let resultError: string | undefined;
      let resultText = '';
      let exitGraceTimer: ReturnType<typeof setTimeout> | null = null;
      let resultGraceTimer: ReturnType<typeof setTimeout> | null = null;
      const runKey = o.sessionId;
      let idleJob: string | null = null;
      let idleDeadline = 0;
      let proc: ReturnType<typeof nodeSpawn> | null = null;
      const splitter = new LineSplitter();

      const decActiveOnce = () => {
        if (!activeTracked) return;
        activeTracked = false;
        this.removeAborter(account.id, onAbort);
        const n = (this.activeByAccount.get(account.id) ?? 0) - 1;
        if (n > 0) this.activeByAccount.set(account.id, n);
        else this.activeByAccount.delete(account.id);
      };

      const finishAccountOnce = () => {
        if (finishedAccount) return;
        finishedAccount = true;
        try {
          this.finishAccountFn?.(account.id);
        } catch { /* 回写失败不阻断结果返回 */ }
      };

      const onAbort = () => {
        aborted = true;
        if (proc?.pid) {
          try {
            this.killFn(proc.pid);
          } catch { /* ignore */ }
        }
        finishAccountOnce();
        done(() => reject(new Error('已取消')));
      };

      const cleanup = () => {
        decActiveOnce();
        o.signal.removeEventListener('abort', onAbort);
        if (exitGraceTimer) {
          clearTimeout(exitGraceTimer);
          exitGraceTimer = null;
        }
        if (resultGraceTimer) {
          clearTimeout(resultGraceTimer);
          resultGraceTimer = null;
        }
        if (idleJob) {
          scheduler.unregister(idleJob);
          idleJob = null;
        }
        removePrivateSettings(settingsFile);
        settingsFile = null;
      };

      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };

      const settleFromExit = (code: number | null, sig: NodeJS.Signals | null, whyOverride?: string) => {
        finishAccountOnce();
        for (const line of splitter.flush()) consumeLine(line);
        if (aborted) return done(() => reject(new Error('已取消')));

        const tail = redactSecrets(stderrTail.trim());
        // 仅在收到 result 且无报错、进程滞留被宽限杀掉时允许 code === null
        const exitOk = code === 0 || (code === null && !sig && !!whyOverride && gotResult && !resultError);
        if (!exitOk) {
          const why = whyOverride ?? (sig ? `被信号 ${sig} 终止` : `退出码 ${code}`);
          return done(() =>
            resolve({
              ok: false,
              detail: `Claude 压缩进程异常退出（${why}）${tail ? `\n${tail}` : ''}`,
            }),
          );
        }
        if (resultError) {
          return done(() => resolve({ ok: false, detail: resultError }));
        }
        if (!boundary) {
          return done(() =>
            resolve({
              ok: false,
              detail: resultText || tail || '未收到 compact_boundary 事件',
            }),
          );
        }
        return done(() =>
          resolve({
            ok: true,
            ...(boundary!.before !== undefined ? { before: boundary!.before } : {}),
            ...(boundary!.after !== undefined ? { after: boundary!.after } : {}),
          }),
        );
      };

      const armIdle = () => {
        if (settled) return;
        const ms = this.idleOutputMs;
        const delayMs = Math.max(1, ms);
        idleDeadline = Date.now() + delayMs;
        if (idleJob) {
          scheduler.reschedule(idleJob, { kind: 'delay', delayMs });
          return;
        }
        idleJob = scheduler.upsertKeyed({
          id: 'delegate.claude.compact.watchdog',
          owner: `session:${runKey}`,
          title: 'Claude 委派压缩看门狗',
          group: 'delegate',
          lane: 'memory',
          cost: 'low',
          critical: true,
          schedule: { kind: 'delay', delayMs },
          run: (ctx) => {
            if (settled || ctx.now() < idleDeadline) return;
            if (proc?.pid) {
              try {
                this.killFn(proc.pid);
              } catch { /* ignore */ }
            }
            finishAccountOnce();
            const span = ms >= 60_000 ? `${Math.round(ms / 60_000)} 分钟内` : `${Math.max(1, Math.round(ms / 1000))}s 内`;
            done(() => resolve({ ok: false, detail: `Claude 压缩无响应（${span}没有任何输出）` }));
          },
        }, `${runKey}:${randomUUID()}`);
      };

      const armResultGrace = (reason: string) => {
        if (settled || resultGraceTimer) return;
        resultGraceTimer = setTimeout(() => {
          resultGraceTimer = null;
          if (settled) return;
          if (proc?.pid) {
            try {
              this.killFn(proc.pid);
            } catch { /* ignore */ }
          }
          settleFromExit(null, null, reason);
        }, this.exitGraceMs);
        resultGraceTimer.unref?.();
      };

      const consumeLine = (line: string) => {
        if (settled) return;
        const msg = parseLine(line);
        if (!msg) return;
        if (msg.type === 'rate_limit_event') {
          recordClaudeRateLimitEvent(msg, account.id, accountKind, Date.now(), isCurrentQuota);
        }
        if (apiCfg && isAuthRetry(msg)) {
          if (proc?.pid) {
            try {
              this.killFn(proc.pid);
            } catch { /* ignore */ }
          }
          finishAccountOnce();
          const status = Number(msg.error_status);
          const why = apiCfg.kiro
            ? `Kiro 账号 ${accountName()} 的压缩请求被 kiro.rs 拒绝（${status}）`
            : `API 账号 ${accountName()} 压缩认证失败（${status}）`;
          done(() => resolve({ ok: false, detail: why }));
          return;
        }
        if (msg.type === 'system' && msg.subtype === 'init') {
          if (typeof msg.model === 'string' && msg.model) currentModel = msg.model;
          return;
        }
        if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
          const cb = parseCompactBoundary(msg);
          if (cb) {
            boundary = cb;
            try {
              o.onUpdate?.({
                sessionUpdate: 'compact_boundary',
                ...(cb.trigger ? { trigger: cb.trigger } : {}),
                ...(cb.before !== undefined ? { before: cb.before } : {}),
                ...(cb.after !== undefined ? { after: cb.after } : {}),
              });
            } catch { /* 展示出错不影响执行 */ }
          }
          return;
        }
        if (msg.type === 'result') {
          gotResult = true;
          const subtype = typeof msg.subtype === 'string' ? msg.subtype : '';
          const isError = msg.is_error === true || (subtype !== '' && subtype !== 'success');
          const text = typeof msg.result === 'string' ? msg.result.trim() : '';
          if (text) resultText = text;
          if (isError) {
            const errFromList = Array.isArray(msg.errors)
              ? msg.errors.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).join('\n')
              : '';
            resultError = text || errFromList || `Claude 压缩失败（${subtype || 'error'}）`;
          }
          if (o.onUsage) {
            for (const { point, window: win } of extractCompactUsage(msg, currentModel)) {
              try {
                o.onUsage(point, win);
              } catch { /* 上报出错不影响执行 */ }
            }
          }
          armResultGrace('输出结束后进程未退出');
        }
      };

      try {
        assertProxyReady();
        proc = this.spawnFn(spec.command, spec.args, {
          cwd: o.cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          windowsVerbatimArguments: spec.verbatim,
        });
      } catch (e) {
        finishAccountOnce();
        cleanup();
        resolve({ ok: false, detail: `无法启动 Claude 压缩进程: ${errMsg(e)}` });
        return;
      }

      if (!isBackendDirect('claude')) watchProxyChild(proc);
      activeTracked = true;
      this.activeByAccount.set(account.id, (this.activeByAccount.get(account.id) ?? 0) + 1);
      this.addAborter(account.id, onAbort);
      if (proc.pid) {
        recordChild(proc.pid, 'claude-delegate', formatSpawnCmd(spec.command, spec.args), delegateMeta('claude'));
      }
      o.signal.addEventListener('abort', onAbort, { once: true });

      proc.stdout?.on('data', (d: Buffer | string) => {
        for (const line of splitter.push(d)) consumeLine(line);
        armIdle();
      });
      proc.stdout?.on('end', () => {
        for (const line of splitter.flush()) consumeLine(line);
        armResultGrace('stdout 结束后进程未退出');
      });
      proc.stderr?.on('data', (d: Buffer | string) => {
        stderrTail = (stderrTail + d.toString()).slice(-STDERR_TAIL_BYTES);
      });
      proc.stdin?.on('error', () => { /* 进程提前退出时的 EPIPE 由 close 处理 */ });
      proc.on('error', (err) => {
        finishAccountOnce();
        done(() => resolve({ ok: false, detail: `无法启动 Claude 压缩进程: ${err.message}` }));
      });
      proc.on('exit', (code, sig) => {
        if (settled || exitGraceTimer) return;
        exitGraceTimer = setTimeout(() => {
          exitGraceTimer = null;
          if (settled) return;
          proc?.stdout?.destroy();
          proc?.stderr?.destroy();
          settleFromExit(code, sig);
        }, Math.min(this.exitGraceMs, 1000));
        exitGraceTimer.unref?.();
      });
      proc.on('close', (code, sig) => {
        settleFromExit(code, sig);
      });

      armIdle();
      try {
        proc.stdin?.end(compactPrompt);
      } catch { /* 由 close 处理 */ }
    });
  }
}
