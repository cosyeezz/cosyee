// 基于 RuntimeRegistry 的通用委派后端：注册表里的每种引擎类型自动获得一个 DelegateBackend。
// 旧 DelegateJobs 任务层保持不变，只把旧的本地后端实现替换成这里创建的对象；跨机 remote 后端不在这里。
//
// 池化后端才需要的旧可选方法（prewarm / hold / forgetSession）在通用引擎上没有对应概念，直接省略，
// 调用方按可选方法处理；进程号通过会话 processInfo / options.processInfo（以及 Claude 的 delegateLaunch）统一上报给 onPid，
// 并经 processFor 提供给 DelegateJobs 做残留子进程检测（不含旧进程池的 browserCaller）。
import { hostPolicy } from '../adapters/declarations.js';
import { randomUUID } from 'node:crypto';
import { abortCodexDelegate } from '../adapters/codex/driver.js';
import { raceAbort, trackCleanup } from '../runtime/cancellation.js';
import { withOpenSignal } from '../runtime/openSignal.js';
import { piDelegateModel } from '../shared/piDelegateModel.js';
import type { MigrateOptions, MigrateResult } from '../../delegate/migrate/index.js';
import {
  DELEGATE_EFFORTS, EFFORTS, PRIMARY_MODELS, hasModelMapping, isDelegateBackendId,
  type CachePoint,
  type ConfigureSession,
  type DelegateEffort,
  type DelegateModel,
  type DelegateModelList,
  type EngineAccountInfo,
  type EngineCompaction,
  type EngineDescriptor,
  type EngineError,
  type EngineEvent,
  type EngineMessage,
  type EngineModel,
  type EngineSessionInfo,
  type EngineType,
  type EngineUsage,
  type ResourcePolicy,
  type SendResult,
  type SubagentAvailability,
  setupIssueOf,
} from '@cosyee/shared';
import { delegateLaunch, type DelegateLaunch } from '../adapters/claude/delegate.js';
import { withDirectScope, withoutDirectScope } from './directScope.js';
import {
  type ClaudeBackendOptions,
  cachedMappedDelegateModels,
  mappedDelegateModels,
  mapDefaultModel,
  kiroModelCheck,
  resolveClaudeDelegateParams,
  isAuthRetry,
  extractCompactUsage,
} from './claudeDelegateProtocol.js';
import { ClaudeUsageAdapter } from '../../delegate/usage/claudeUsage.js';
import { safePush } from '../../delegate/usage/index.js';
import { getDelegateTuning } from '../../delegate/tuning.js';
import { delegateResourcePolicy } from './delegatePolicy.js';
import { redactSecrets } from '../../delegate/jsonRpc.js';
import { captureClaudeGeneration, recordClaudeRateLimitEvent } from '../../ledger/collect/claudeSnapshots.js';
import { scheduler } from '../../scheduler/index.js';
import type { Json } from '../shared/jsonLines.js';
import {
  BackendError,
  type BackendCompactOptions,
  type BackendCompactResult,
  type BackendResult,
  type BackendRunOptions,
  type DelegateBackend,
} from '../../delegate/backend.js';
import { localDelegateMcpPolicy as syncedMcpPolicy } from '../../capabilities/delegateSource.js';
import { EngineFault, type EngineRegistry, type EngineSession } from '../contract.js';
import {
  appendReadOnlyNote, configure, openSession, READ_ONLY_PROMPT, restoreReadOnlyOnFailure,
  resumeSession, WRITABLE_RELEASE_PROMPT, type ReadOnlySendState,
} from '../consumers/session.js';
import { runTurn, type StopEvidence, type TurnResult } from '../consumers/turn.js';

// ───────────────────────── 后端目录 ─────────────────────────

export interface DelegateBackendDirectory {
  /** 等待初始刷新或正在进行中的刷新，再返回当前全部后端（包括已注销、available=false 的对象） */
  list(): Promise<GenericDelegateBackend[]>;
  /** 未命中时强制 refresh 后再查一次；引擎从未注册返回 null */
  get(type: EngineType): Promise<GenericDelegateBackend | null>;
  /** 同步读缓存，供旧 backendFor(id) 注入 */
  byId(type: EngineType): GenericDelegateBackend | null;
  /** 刷新 descriptor 与账号缓存；并发调用合并为一次，期间收到的监听变化会在本轮结束后补刷 */
  refresh(): Promise<void>;
  dispose(): void;
}

type ParentIdentity = { sessionId?: string; taskId?: string };

const parentOf = (o: { parentSessionId?: string; taskId?: string }): ParentIdentity | undefined =>
  o.parentSessionId || o.taskId
    ? { ...(o.parentSessionId ? { sessionId: o.parentSessionId } : {}), ...(o.taskId ? { taskId: o.taskId } : {}) }
    : undefined;

export interface DelegateProcessInfo {
  pid: number;
  activeSessions?: number;
  exclusive?: boolean;
  /** 见 EngineProcessInfo.sole */
  sole?(): boolean;
}

type NormalizedProcessInfo = { pid: number; activeSessions: number; exclusive: boolean; sole?(): boolean };
type ProcessAwareSession = EngineSession & { processInfo?(): DelegateProcessInfo | null | undefined };

const MAX_TRACKED_PROCESSES = 256;

function normalizeProcessInfo(info: DelegateProcessInfo | null | undefined): NormalizedProcessInfo | null {
  if (!info || !Number.isInteger(info.pid) || info.pid <= 0) return null;
  const activeSessions = typeof info.activeSessions === 'number' && Number.isFinite(info.activeSessions) && info.activeSessions >= 0
    ? Math.trunc(info.activeSessions)
    : 1;
  const exclusive = info.exclusive !== undefined ? info.exclusive : activeSessions <= 1;
  return { pid: info.pid, activeSessions, exclusive, ...(info.sole && { sole: info.sole }) };
}

function readProcessInfo(
  session: EngineSession | undefined,
  custom?: (session: EngineSession) => DelegateProcessInfo | null | undefined,
): NormalizedProcessInfo | null {
  if (!session) return null;
  try {
    const fromOption = normalizeProcessInfo(custom?.(session));
    if (fromOption) return fromOption;
  } catch { /* 查询进程号失败不影响执行 */ }
  try {
    return normalizeProcessInfo((session as ProcessAwareSession).processInfo?.());
  } catch {
    return null;
  }
}

export interface DelegateBackendsOptions {
  catalog?: {
    generation(backend: string, id: string): number | undefined;
    read(backend: string, id: string): DelegateModelList | null;
    load(backend: string, id: string, fresh: boolean, probe: () => Promise<DelegateModelList>): Promise<DelegateModelList>;
  };
  isVmKiro?(id: string): boolean;
  hostDirectory?(backend: string, id: string, cwd: string): string;
  claude?: Pick<ClaudeBackendOptions, 'apiConfigFor' | 'cliModelList' | 'accountLabel' | 'claudeGeneration' | 'subagentAccountId'> & {
    useAccount(id: string): { release(): void } | null;
  };
  /** 宿主可选注入的会话进程查询（缺省时读取 EngineSession.processInfo） */
  processInfo?(session: EngineSession): DelegateProcessInfo | null | undefined;
  /** 等待同一会话在途 close 完成的上限；默认与 DelegateJobs.prevRunWaitMs 一致。 */
  closeWaitMs?: number;
}

export function createDelegateBackends(
  registry: EngineRegistry,
  options: DelegateBackendsOptions = {},
): DelegateBackendDirectory {
  const backends = new Map<EngineType, GenericDelegateBackend>();
  let disposed = false;
  let refreshing: Promise<void> | null = null;
  let pending = false;

  const doRefresh = async () => {
    let descriptors: EngineDescriptor[];
    try {
      descriptors = await registry.list(registry.machine);
    } catch {
      // 注册中心不可用或已销毁：保留旧对象但标为不可用
      for (const backend of backends.values()) backend.markGone();
      return;
    }
    if (disposed) return;
    const seen = new Set<EngineType>();
    for (const descriptor of descriptors) {
      seen.add(descriptor.type);
      let accounts: EngineAccountInfo[] | undefined;
      try {
        const engine = await registry.get(descriptor.type);
        accounts = await engine.accounts();
      } catch {
        // 取账号失败时保留上一次缓存，避免瞬时故障把账号状态清空
        accounts = undefined;
      }
      if (disposed) return;
      const existing = backends.get(descriptor.type);
      if (existing) existing.update(descriptor, accounts);
      else backends.set(descriptor.type, new GenericDelegateBackend(registry, descriptor, accounts ?? [], options));
    }
    for (const [type, backend] of backends) {
      if (!seen.has(type)) backend.markGone();
    }
  };

  const refresh = (): Promise<void> => {
    if (disposed) return Promise.resolve();
    if (refreshing) {
      pending = true;
      return refreshing;
    }
    refreshing = (async () => {
      try {
        do {
          pending = false;
          await doRefresh();
        } while (pending && !disposed);
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  };

  const unwatch = registry.watch((change) => {
    if (change.kind === 'engines') void refresh().catch(() => {});
  });
  const initial = refresh().catch(() => {});
  const waitSettled = async () => {
    await initial;
    if (refreshing) await refreshing;
  };

  return {
    async list() {
      await waitSettled();
      return [...backends.values()];
    },
    async get(type) {
      await waitSettled();
      const hit = backends.get(type);
      if (hit) return hit;
      await refresh();
      return backends.get(type) ?? null;
    },
    byId(type) {
      return backends.get(type) ?? null;
    },
    refresh,
    dispose() {
      if (disposed) return;
      disposed = true;
      unwatch();
    },
  };
}

export async function createDelegateBackend(
  registry: EngineRegistry,
  type: EngineType,
  options: { descriptor?: EngineDescriptor } & DelegateBackendsOptions = {},
): Promise<GenericDelegateBackend> {
  let descriptor = options.descriptor;
  if (!descriptor) {
    try {
      descriptor = (await registry.list(registry.machine)).find((d) => d.type === type);
    } catch {
      descriptor = undefined;
    }
  }
  if (!descriptor) {
    return new GenericDelegateBackend(registry, {
      type,
      label: type,
      icon: '',
      machine: registry.machine,
      contractVersion: 1,
      available: false,
      reason: '引擎未注册',
      capabilities: [],
    }, [], options);
  }
  let accounts: EngineAccountInfo[] = [];
  if (descriptor.available) {
    try {
      const engine = await registry.get(type);
      accounts = await engine.accounts();
    } catch {
      accounts = [];
    }
  }
  return new GenericDelegateBackend(registry, descriptor, accounts, options);
}

// ───────────────────────── 事件与用量翻译 ─────────────────────────

export interface TranslatedResult {
  stopReason: string;
  response: string;
  isError: boolean;
  errorMessage?: string;
}

export interface TranslateStep {
  updates: Json[];
  model?: string;
  result?: TranslatedResult;
}

const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
const NORMAL_STOP_REASONS = new Set([
  'end_turn', 'stop', 'stop_sequence', 'pause_turn', 'tool_use', 'completed', 'success',
]);

function normalizeStopReason(raw: string): string {
  return NORMAL_STOP_REASONS.has(raw) ? 'end_turn' : raw;
}

function toolKindOf(name: string): string {
  if (EDIT_TOOLS.has(name)) return 'edit';
  if (name === 'Read') return 'read';
  if (name === 'Bash' || name === 'Shell' || name === 'PowerShell') return 'execute';
  if (name === 'Glob' || name === 'Grep') return 'search';
  return 'other';
}

function toolLocations(name: string, input: Json): { path: string }[] | undefined {
  if (!EDIT_TOOLS.has(name)) return undefined;
  const raw = typeof input.file_path === 'string'
    ? input.file_path
    : typeof input.path === 'string'
      ? input.path
      : typeof input.notebook_path === 'string'
        ? input.notebook_path
        : '';
  const path = raw.trim();
  return path ? [{ path }] : undefined;
}

/** 把 tool_result 的 content（字符串或内容块数组）压成文本（与旧 Claude 后端一致） */
export function normalizeToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === 'string') parts.push(item);
      else if (item && typeof item === 'object' && item.type === 'text' && typeof item.text === 'string') {
        parts.push(item.text);
      }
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

function parseCompactBoundary(msg: Json): { trigger?: string; before?: number; after?: number } | null {
  if (!msg || typeof msg !== 'object') return null;
  if (msg.type !== 'system' || msg.subtype !== 'compact_boundary' || msg.parent_tool_use_id) return null;
  const meta = msg.compact_metadata && typeof msg.compact_metadata === 'object'
    ? msg.compact_metadata as Json
    : null;
  const num = (value: unknown): number | undefined =>
    (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined);
  const trigger = typeof meta?.trigger === 'string' && meta.trigger ? meta.trigger : undefined;
  const before = num(meta?.pre_tokens);
  const after = num(meta?.post_tokens);
  return {
    ...(trigger ? { trigger } : {}),
    ...(before !== undefined ? { before } : {}),
    ...(after !== undefined ? { after } : {}),
  };
}

/**
 * 纯函数状态机：把引擎 message 帧翻译成 ACP session/update 形状，并汇总最终文本、工具调用数与 result 帧。
 * 流式帧与随后到达的完整 assistant 帧按消息 id（没有 id 时按 pending 文本）去重。
 */
export class DelegateEventTranslator {
  model: string | undefined;
  result: TranslatedResult | undefined;
  private allText = '';
  private afterToolText = '';
  private readonly completedTools = new Set<string>();
  private readonly streamedTextForMsg = new Set<string>();
  private readonly streamedThinkForMsg = new Set<string>();
  private currentMsgId = '';
  private pendingText = '';
  private pendingThink = '';
  private seq = 0;
  private lastTextMsg: string | null = null;

  constructor(initialModel?: string) {
    this.model = initialModel;
  }

  get seenText(): string {
    return this.allText;
  }

  get toolCalls(): number {
    return this.completedTools.size;
  }

  get finalText(): string {
    return this.afterToolText.trim() ? this.afterToolText : this.allText;
  }

  private setModel(value: unknown, step: TranslateStep) {
    if (typeof value !== 'string' || !value || value === this.model) return;
    this.model = value;
    step.model = value;
  }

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

  push(msg: Json): TranslateStep {
    const step: TranslateStep = { updates: [] };
    if (!msg || typeof msg !== 'object') return step;

    if (msg.type === 'cosyee_user') return step;

    if (msg.type === 'system' && msg.subtype === 'init') {
      this.setModel(msg.model, step);
      return step;
    }

    if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
      const boundary = parseCompactBoundary(msg);
      if (boundary) {
        step.updates.push({
          sessionUpdate: 'compact_boundary',
          ...(boundary.trigger ? { trigger: boundary.trigger } : {}),
          ...(boundary.before !== undefined ? { before: boundary.before } : {}),
          ...(boundary.after !== undefined ? { after: boundary.after } : {}),
        });
      }
      return step;
    }

    if (msg.type === 'stream_event') {
      const ev = msg.event;
      if (ev?.type === 'message_start') {
        this.currentMsgId = typeof ev.message?.id === 'string' ? ev.message.id : '';
        this.pendingText = '';
        this.pendingThink = '';
        this.setModel(ev.message?.model, step);
        return step;
      }
      if (ev?.type === 'message_stop') {
        // 无 id 的完整 assistant 帧可能在 stop 之后才到，保留增量到消费或下一次 start。
        this.currentMsgId = '';
        return step;
      }
      const apiMsgId = (typeof msg.api_message_id === 'string' && msg.api_message_id) || this.currentMsgId;
      if (ev?.type === 'content_block_delta' && ev.delta && typeof ev.delta === 'object') {
        const delta = ev.delta as Json;
        if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
          if (apiMsgId) this.streamedTextForMsg.add(apiMsgId);
          else this.pendingText += delta.text;
          const text = this.addText(apiMsgId, delta.text);
          step.updates.push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
        } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
          if (apiMsgId) this.streamedThinkForMsg.add(apiMsgId);
          else this.pendingThink += delta.thinking;
          step.updates.push({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: delta.thinking } });
        }
      }
      return step;
    }

    if (msg.type === 'assistant') {
      const m = msg.message;
      const mid = typeof m?.id === 'string' ? m.id : '';
      this.setModel(m?.model, step);
      const blocks: Json[] = Array.isArray(m?.content) ? m.content : [];
      let sawText = false;
      let sawThink = false;
      for (const block of blocks) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
          const streamed = mid ? this.streamedThinkForMsg.has(mid) : this.pendingThink.includes(block.thinking);
          if (!streamed) {
            step.updates.push({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: block.thinking } });
          }
          sawThink = true;
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
          const streamed = mid ? this.streamedTextForMsg.has(mid) : this.pendingText.includes(block.text);
          if (!streamed) {
            const text = this.addText(mid, block.text);
            step.updates.push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
          }
          sawText = true;
        } else if (block.type === 'tool_use') {
          this.afterToolText = '';
          this.lastTextMsg = null;
          const toolCallId = typeof block.id === 'string' && block.id ? block.id : `c${this.seq++}`;
          const name = typeof block.name === 'string' && block.name ? block.name : 'tool';
          const input: Json = block.input && typeof block.input === 'object' && !Array.isArray(block.input)
            ? block.input as Json
            : {};
          const kind = toolKindOf(name);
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
      if (sawText) this.pendingText = '';
      if (sawThink) this.pendingThink = '';
      return step;
    }

    if (msg.type === 'user') {
      const blocks: Json[] = Array.isArray(msg.message?.content) ? msg.message.content : [];
      for (const block of blocks) {
        if (!block || typeof block !== 'object' || block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') {
          continue;
        }
        this.afterToolText = '';
        this.completedTools.add(block.tool_use_id);
        step.updates.push({
          sessionUpdate: 'tool_call_update',
          toolCallId: block.tool_use_id,
          status: block.is_error === true ? 'failed' : 'completed',
          rawOutput: normalizeToolResultContent(block.content),
        });
      }
      return step;
    }

    if (msg.type === 'result') {
      const subtype = typeof msg.subtype === 'string' ? msg.subtype : '';
      const isError = msg.is_error === true || (subtype !== '' && subtype !== 'success');
      const errFromList = Array.isArray(msg.errors)
        ? msg.errors.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).join('\n')
        : '';
      const text = typeof msg.result === 'string' ? msg.result : '';
      const rawStop = typeof msg.stop_reason === 'string' && msg.stop_reason ? msg.stop_reason : 'end_turn';
      const translated: TranslatedResult = {
        stopReason: normalizeStopReason(rawStop),
        response: text || this.finalText,
        isError,
        ...(isError ? { errorMessage: text || errFromList || `后端执行失败（${subtype || 'error'}）` } : {}),
      };
      this.result = translated;
      step.result = translated;
    }

    return step;
  }
}

/** 把引擎 usage 事件转成账本用的 CachePoint；全为 null/0 且没有 amounts 时返回 null 跳过 */
export function cachePointFromUsage(usage: EngineUsage): CachePoint | null {
  const raw = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite];
  const input = usage.input ?? 0;
  const create = usage.cacheWrite ?? 0;
  const read = usage.cacheRead ?? 0;
  const output = usage.output ?? 0;
  const amounts = usage.amounts ?? [];
  const allNull = raw.every((v) => v === null || v === undefined);
  const allZero = input === 0 && create === 0 && read === 0 && output === 0;
  if ((allNull || allZero) && amounts.length === 0) return null;
  const total = input + create + read;
  const credits = amounts.find((a) => a.unit === 'credit')?.value;
  return {
    id: usage.requestId,
    turn: 0,
    input,
    create,
    read,
    rate: total > 0 ? (read / total) * 100 : 0,
    at: usage.at,
    ...(typeof usage.output === 'number' ? { output: usage.output } : {}),
    ...(usage.model ? { model: usage.model } : {}),
    ...(typeof usage.cacheWrite1h === 'number' ? { create1h: usage.cacheWrite1h } : {}),
    ...(usage.estimated ? { estimated: true } : {}),
    ...(typeof credits === 'number' ? { credits } : {}),
  };
}

// ───────────────────────── 失败映射 ─────────────────────────

export interface FailureInput {
  code?: string;
  message?: string;
  retryable?: boolean;
  retryAt?: number;
  detail?: Record<string, unknown>;
}

const FATAL_CODES = new Set(['MODEL_UNAVAILABLE', 'UNSUPPORTED', 'INVALID_ARGUMENT', 'CONFLICT', 'EGRESS_BLOCKED']);

function formatHms(ms: number): string {
  let total = Math.max(1, Math.ceil(ms / 1000));
  const d = Math.floor(total / 86_400);
  total -= d * 86_400;
  const h = Math.floor(total / 3_600);
  total -= h * 3_600;
  const m = Math.floor(total / 60);
  const s = total - m * 60;
  return `${d ? `${d}d` : ''}${h ? `${h}h` : ''}${m ? `${m}m` : ''}${s ? `${s}s` : ''}` || '1s';
}

/**
 * 保留原始错误文本并在后面追加 failure.ts 能识别的后缀：
 * aborted/CANCELLED_RE 锚定 → quota → rate_limit → auth → agy 特判 → fatal → transient → 兜底 fatal。
 * 注意 ENGINE_UNAVAILABLE 若原文含「未安装」「当前不可用」「ENOENT」会先命中 FATAL_RE（failure.ts 现有语义）。
 */
export function normalizeFailureMessage(
  backend: string,
  error: FailureInput,
  now = Date.now(),
  account?: { id?: string; label?: string; vmKiro?: boolean },
): string {
  const code = typeof error.code === 'string' ? error.code : '';
  const raw = typeof error.message === 'string' ? error.message.trim() : '';
  const retryAt = typeof error.retryAt === 'number' && Number.isFinite(error.retryAt) && error.retryAt > now
    ? error.retryAt
    : null;
  const seconds = retryAt !== null ? Math.max(1, Math.ceil((retryAt - now) / 1000)) : 0;
  const withSuffix = (suffix: string) => (raw ? `${raw} ${suffix}` : suffix);

  if (code === 'CANCELLED') return '已取消';
  // 缺配置时重试没有用，只说明原因。
  if (setupIssueOf(error)) return raw || '执行失败';

  if (code === 'QUOTA_EXCEEDED') {
    const suffix = hostPolicy(backend).quotaSuffix;
    if (suffix) return withSuffix(suffix(retryAt, now, formatHms));
    const reset = retryAt !== null ? ` try again in ${seconds} seconds` : '';
    return withSuffix(`quota exceeded${reset}`);
  }
  if (code === 'RATE_LIMITED' || code === 'CONCURRENCY_LIMITED') {
    const reset = retryAt !== null ? ` try again in ${seconds} seconds` : '';
    return withSuffix(`429 rate limit${reset}`);
  }
  if (code === 'AUTH_REQUIRED') {
    const name = account?.label || account?.id;
    if (name) {
      if (backend === 'kirocli') {
        if (account?.vmKiro) return `虚拟机 Kiro 账号「${name}」登录已失效，请在管理界面重新登录 authentication required`;
        const detail = raw && raw !== '登录已失效，请重新登录' ? raw : 'Kiro 拒绝了令牌，或连不上 Kiro 服务';
        return `Kiro 账号「${name}」的凭据不可用（${detail}）：请在左下角账号菜单「管理账号」里检查这个 Kiro 账号和 kiro.rs authentication required`;
      }
      if (backend === 'agy') {
        const msg = account?.id === 'default'
          ? 'Antigravity 未登录：请在系统终端运行 agy login 完成登录'
          : `Antigravity 账号「${name}」未登录：请在左下角账号菜单重新登录`;
        return `${msg} authentication required`;
      }
      if (backend === 'codebuddy') {
        return `CodeBuddy 账号「${name}」未登录：请在左下角账号菜单重新登录 authentication required`;
      }
      if (backend === 'dsh') {
        return `DeepSeek 账号「${name}」未登录或凭据已失效：请在左下角账号菜单重新登录 authentication required`;
      }
    }
    return withSuffix('authentication required');
  }
  if (code === 'ACCOUNT_UNAVAILABLE') return withSuffix('账号不可用');
  if (code === 'ACCOUNT_NOT_FOUND') return withSuffix('账号不存在');
  if (code === 'ENGINE_UNAVAILABLE') return withSuffix('503 service unavailable');
  if (code === 'TIMEOUT') return withSuffix('请求超时');
  if (code === 'TRANSPORT_LOST') return withSuffix('connection closed');
  if (FATAL_CODES.has(code) || code.startsWith('SESSION_')) return raw || '执行失败';
  if (error.retryable === true) return withSuffix('temporarily unavailable');
  return raw || '执行失败';
}

export interface BackendErrorOptions {
  sessionId?: string;
  accountId?: string;
  accountLabel?: string;
  isVmKiro?: (id: string) => boolean;
  replyIsError?: boolean;
  now?: number;
}

function engineErrorOf(error: unknown): FailureInput & { message: string } {
  if (error instanceof EngineFault) {
    const e = error.error;
    return { code: e.code, message: e.message, retryable: e.retryable, retryAt: e.retryAt, detail: e.detail };
  }
  if (error && typeof error === 'object') {
    const e = error as Partial<EngineError> & { message?: unknown };
    if (typeof e.message === 'string') {
      return {
        ...(typeof e.code === 'string' ? { code: e.code } : {}),
        message: e.message,
        ...(e.retryable === true ? { retryable: true } : {}),
        ...(typeof e.retryAt === 'number' ? { retryAt: e.retryAt } : {}),
        ...(e.detail ? { detail: e.detail } : {}),
      };
    }
  }
  return { message: error instanceof Error ? error.message : String(error) };
}

export function toBackendError(error: unknown, backend: string, options: BackendErrorOptions = {}): BackendError {
  if (error instanceof BackendError) {
    if (error.sessionId === options.sessionId && error.accountId === options.accountId) return error;
    return new BackendError(error.message, error.sessionId ?? options.sessionId, error.accountId ?? options.accountId, {
      replyIsError: error.replyIsError || options.replyIsError === true,
      setup: error.setup,
    });
  }
  const raw = engineErrorOf(error);
  const message = normalizeFailureMessage(backend, raw, options.now ?? Date.now(), {
    id: options.accountId,
    label: options.accountLabel,
    vmKiro: backend === 'kirocli' && raw.code === 'AUTH_REQUIRED' && !!options.accountId && options.isVmKiro?.(options.accountId),
  });
  return new BackendError(message, options.sessionId, options.accountId, {
    replyIsError: options.replyIsError === true, setup: setupIssueOf(raw)?.need,
  });
}

// ───────────────────────── 消息发送与停止 ─────────────────────────

export function sendDelegateMessage(
  session: EngineSession,
  text: string,
  mode: 'steer' | 'queue' = 'queue',
): Promise<SendResult> {
  const message: EngineMessage = {
    messageId: randomUUID(),
    content: [{ type: 'text', text }],
    mode,
  };
  return session.send(message);
}

export async function stopDelegateSession(
  session: EngineSession,
  activeRun?: Promise<BackendResult>,
): Promise<BackendResult | null> {
  await session.interrupt().catch(() => false);
  if (!activeRun) return null;
  try {
    return await activeRun;
  } catch {
    return null;
  }
}

function asDelegateEffort(value: string | null | undefined): DelegateEffort | null {
  return value && (DELEGATE_EFFORTS as readonly string[]).includes(value) ? value as DelegateEffort : null;
}

function delegateEfforts(efforts: readonly string[] | undefined): DelegateEffort[] {
  if (!efforts?.length) return [];
  const seen = new Set<DelegateEffort>();
  for (const e of efforts) {
    if ((DELEGATE_EFFORTS as readonly string[]).includes(e)) seen.add(e as DelegateEffort);
  }
  return [...seen].sort((a, b) => DELEGATE_EFFORTS.indexOf(a) - DELEGATE_EFFORTS.indexOf(b));
}

function normText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function errorMessageOf(error: unknown): string {
  if (error instanceof EngineFault) return error.error.message;
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }
  return String(error);
}

function compactResultOf(compaction: EngineCompaction): BackendCompactResult {
  const before = typeof compaction.beforeTokens === 'number' ? compaction.beforeTokens : undefined;
  const after = typeof compaction.afterTokens === 'number' ? compaction.afterTokens : undefined;
  const tokens = {
    ...(before !== undefined ? { before } : {}),
    ...(after !== undefined ? { after, ...(compaction.afterEstimated ? { afterEstimated: true } : {}) } : {}),
  };
  if (compaction.phase === 'done') return { ok: true, ...tokens };
  return { ok: false, detail: compaction.error?.message || '上下文压缩失败', ...tokens };
}

// ───────────────────────── 通用委派后端 ─────────────────────────

/** 与 DelegateJobs.prevRunWaitMs 默认值一致（server/src/delegate/jobs.ts:1079）。 */
export const CLOSE_WAIT_MS = 30_000;

function runWatchdog(initial: ReturnType<typeof hostPolicy>['watchdog'], session: EngineSession, sid: string, expire: (reason: string) => void) {
  const id = `delegate.engine.watchdog:${randomUUID()}`;
  const tools = new Set<string>();
  const pi = initial === 'quiet';
  let progress = initial === 'progress';
  let paused = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = 0;
  function clear() { clearTimeout(timer); timer = undefined; }
  function arm() {
    const tool = tools.size > 0;
    const ms = tool ? 30 * 60_000 : pi ? 15 * 60_000 : progress ? 600_000 : 120_000;
    if (timer && delay === ms && timer.refresh) { timer.refresh(); return; }
    clear();
    delay = ms;
    timer = setTimeout(() => {
      timer = undefined;
      // 发送尚未返回时，runTurn 还没有订阅事件。
      const state = session.state();
      if (state.compaction?.phase === 'running' || state.requests.some(r => !r.stale)) return arm();
      const desc = tool ? '有工具调用一直没结束，30 分钟内' : progress ? '10 分钟内' : '120s 内';
      expire(pi && !tool ? 'Pi 超过 15 分钟没有输出，已停止'
        : `委派任务无响应（${desc}没有任何输出），请先核对当前任务状态再决定是否续接`);
    }, ms);
    timer.unref?.();
  }
  scheduler.observe({ id, owner: `session:${sid}`, title: '引擎委派运行看门狗', group: 'delegate',
    note: '首包、输出与工具停滞超时，停服排空时继续生效' });
  arm();
  return {
    activity() { if (!paused) arm(); },
    update(u: Json) {
      if (u.sessionUpdate === 'compact_boundary') return;
      progress = true;
      if (u.sessionUpdate === 'tool_call') tools.add(u.toolCallId);
      if (u.sessionUpdate === 'tool_call_update') tools.delete(u.toolCallId);
    },
    event(e: EngineEvent) {
      if (e.kind === 'turn.end') return clear();
      if (e.kind === 'snapshot' && e.data.state.phaseToolUseId) {
        tools.add(e.data.state.phaseToolUseId);
        progress = true;
      }
      if (e.kind === 'request' || e.kind === 'request.closed' || e.kind === 'compaction' || e.kind === 'snapshot') {
        const state = session.state();
        paused = state.compaction?.phase === 'running' || state.requests.some(r => !r.stale);
        if (paused) return clear();
        return arm();
      }
      if (e.kind === 'message') {
        const msg = e.data as Json;
        if (msg?.type === 'tool_progress' && msg.tool_use_id) { tools.add(msg.tool_use_id); progress = true; }
      }
      if (!paused && (progress || pi)) arm();
    },
    dispose() { clear(); scheduler.unobserve(id); },
  };
}

export class GenericDelegateBackend implements DelegateBackend {
  private generation = 0;
  private descriptor: EngineDescriptor;
  private host: ReturnType<typeof hostPolicy>;

  private requireAvailable(generation = this.generation) {
    if (!this.available() || generation !== this.generation) throw new BackendError('委派引擎已注销或账号已变更');
    return generation;
  }
  hostDirectory(cwd: string, id: string): string {
    return this.options.hostDirectory?.(this.id, id, cwd) ?? cwd;
  }
  private readonly accounts = new Map<string, EngineAccountInfo>();
  private accountLabel(id?: string): string | undefined {
    return id ? this.accounts.get(id)?.label || undefined : undefined;
  }
  private readonly modelCache = new Map<string, DelegateModelList>();
  private readonly busy = new Map<string, string | undefined>(); // sessionId → 已知的 accountId
  private readonly closing = new Map<string, Promise<void>>(); // sessionId → 在途 close
  private readonly closeWaitMs: number;
  private readonly active = new Map<string, EngineSession>();
  private readonly activeRuns = new Map<string, Promise<BackendResult>>();
  private readonly lastProcess = new Map<string, NormalizedProcessInfo>();

  private recordProcess(sessionId: string, info: NormalizedProcessInfo) {
    // Codex 使用常驻共享进程池，禁止缓存租约快照，以免进入关闭或归还后误回放旧独占状态。
    if (this.host.cancel === 'pool') return;
    this.lastProcess.delete(sessionId);
    this.lastProcess.set(sessionId, info);
    if (this.lastProcess.size > MAX_TRACKED_PROCESSES) {
      const oldest = this.lastProcess.keys().next().value;
      if (oldest !== undefined) this.lastProcess.delete(oldest);
    }
  }

  /**
   * 查询会话的底层进程信息（供 DelegateJobs 残留子进程检测判断独占性；不登记旧进程池的 browserCaller）。
   * Codex 为常驻共享进程池：仅实时持有且未进入关闭的租约可返回，查不到当前租约、进入关闭或已归还一律不回放旧独占快照。
   */
  processFor(sessionId: string): NormalizedProcessInfo | null {
    if (this.host.cancel === 'pool') {
      if (this.closing.has(sessionId)) return null;
      const session = this.active.get(sessionId);
      if (!session) return null;
      return readProcessInfo(session, this.options.processInfo);
    }
    const live = readProcessInfo(this.active.get(sessionId), this.options.processInfo);
    if (live) {
      this.recordProcess(sessionId, live);
      return live;
    }
    return this.lastProcess.get(sessionId) ?? null;
  }

  constructor(
    private readonly registry: EngineRegistry,
    descriptor: EngineDescriptor,
    accounts: readonly EngineAccountInfo[] = [],
    private readonly options: DelegateBackendsOptions = {},
  ) {
    this.descriptor = descriptor;
    this.host = hostPolicy(descriptor.type);
    this.closeWaitMs = options.closeWaitMs ?? CLOSE_WAIT_MS;
    for (const account of accounts) this.accounts.set(account.ref.accountId, account);
  }

  get id(): string {
    return this.descriptor.type;
  }

  get label(): string {
    return this.descriptor.label;
  }

  update(descriptor: EngineDescriptor, accounts?: readonly EngineAccountInfo[]) {
    this.generation++;
    this.modelCache.clear();
    this.descriptor = descriptor;
    this.host = hostPolicy(descriptor.type);
    if (!accounts) return;
    this.accounts.clear();
    for (const account of accounts) this.accounts.set(account.ref.accountId, account);
  }

  markGone() {
    this.generation++;
    this.descriptor = {
      ...this.descriptor,
      available: false,
      reason: this.descriptor.reason ?? '引擎已注销',
    };
    this.accounts.clear();
    this.modelCache.clear();
  }

  available(): boolean {
    return this.descriptor.available;
  }

  availability(): SubagentAvailability {
    if (this.descriptor.available) return { ok: true };
    return { ok: false, ...(this.descriptor.reason ? { reason: this.descriptor.reason } : {}) };
  }

  accountAvailability(accountId: string): SubagentAvailability {
    if (!this.descriptor.available) return this.availability();
    const account = this.accounts.get(accountId);
    if (!account) return { ok: false, reason: '账号不存在' };
    if (account.state === 'disabled' || account.state === 'auth-required') {
      return { ok: false, reason: account.state === 'disabled' ? '账号已停用' : '账号未登录' };
    }
    return { ok: true };
  }

  private defaultAccountId(): string | undefined {
    if (this.host.spawn === 'sdk' && this.options.claude?.subagentAccountId) return this.options.claude.subagentAccountId();
    const list = [...this.accounts.values()];
    return (list.find((a) => a.isDefault) ?? list.find((a) => a.state === 'ready') ?? list[0])?.ref.accountId;
  }

  async models(o: { cwd: string; refresh?: boolean; accountId?: string; startVm?: boolean }): Promise<DelegateModelList> {
    const targetId = o.accountId ?? this.defaultAccountId();
    if (targetId && this.options.catalog) {
      return this.options.catalog.load(this.id, targetId, !!o.refresh, () => this.probeModels({ ...o, accountId: targetId }));
    }
    return this.probeModels(o);
  }

  private async probeModels(o: { cwd: string; refresh?: boolean; accountId?: string; startVm?: boolean }): Promise<DelegateModelList> {
    const generation = this.requireAvailable();
    const targetId = o.accountId ?? this.defaultAccountId();
    const hooks = this.options.claude;
    if (this.host.spawn === 'sdk' && hooks && targetId) {
      const cli = await hooks.cliModelList?.(targetId, !!o.refresh).catch(() => null);
      if (this.options.catalog && !cli?.length) throw new Error('未能获取 Claude 模型，已保留原目录');
      this.requireAvailable(generation);
      const cfg = hooks.apiConfigFor?.(targetId);
      if (cfg?.models && hasModelMapping(cfg.models)) {
        const def = cfg.kiro && !cfg.models.fallback ? mapDefaultModel(cfg.models) : null;
        return { models: mappedDelegateModels(cfg.models, cli), current: def ? { model: def, effort: null } : null, at: Date.now() };
      }
      const efforts = EFFORTS.map(e => e.id).filter((e): e is DelegateEffort => e !== 'default');
      if (this.options.catalog && cli?.length) {
        return { models: cli.map(m => ({ value: m.value, displayName: m.displayName, resolvedModel: m.resolvedModel,
          efforts: m.efforts ? delegateEfforts(m.efforts) : [...efforts], defaultEffort: asDelegateEffort(m.defaultEffort ?? undefined),
          effortDescriptions: m.effortDescriptions, unsupportedEfforts: m.unsupportedEfforts })), current: null, at: Date.now() };
      }
      return { models: PRIMARY_MODELS.map(m => ({ value: m.id, displayName: m.label, efforts: [...efforts] })), current: null, at: Date.now() };
    }
    try {
      const engine = await this.registry.get(this.id);
      this.requireAvailable(generation);
      const account = o.accountId
        ? { machine: this.registry.machine, type: this.id, accountId: o.accountId }
        : undefined;
      const raw = await engine.models({
        ...(account ? { account } : {}),
        fresh: o.refresh === true,
        ...(o.startVm ? { startVm: true } : {}),
      });
      this.requireAvailable(generation);
      const models: DelegateModel[] = raw.map((model: EngineModel) => {
        const defaultEffort = asDelegateEffort(model.defaultEffort);
        const unsupportedEfforts = model.unsupportedEfforts ? delegateEfforts(model.unsupportedEfforts) : undefined;
        const effortDescriptions = model.effortDescriptions
          ? Object.fromEntries(Object.entries(model.effortDescriptions)
              .filter(([, v]) => typeof v === 'string' && v.length > 0))
          : undefined;
        return {
          value: model.id,
          displayName: model.label || model.id,
          ...(model.contextWindow != null ? { contextWindow: model.contextWindow } : {}),
          ...(model.images != null ? { images: model.images } : {}),
          efforts: delegateEfforts(model.efforts),
          ...(defaultEffort ? { defaultEffort } : {}),
          ...(effortDescriptions && Object.keys(effortDescriptions).length ? { effortDescriptions } : {}),
          ...(unsupportedEfforts?.length ? { unsupportedEfforts } : {}),
          ...(model.isDefault ? { isDefault: true } : {}),
        };
      });
      const def = raw.find((model) => model.isDefault) ?? raw[0];
      const current = def ? { model: def.id, effort: asDelegateEffort(def.defaultEffort) } : null;
      const list: DelegateModelList = { models, current, at: Date.now() };
      this.modelCache.set(targetId ?? '', structuredClone(list));
      return list;
    } catch (error) {
      throw toBackendError(error, this.id, { accountId: targetId, accountLabel: this.accountLabel(targetId), isVmKiro: this.options.isVmKiro });
    }
  }

  cachedModels(accountId?: string): DelegateModelList | null {
    const key = accountId ?? this.defaultAccountId() ?? '';
    if (this.options.catalog && key) return this.options.catalog.read(this.id, key);
    if (this.host.spawn === 'sdk' && this.options.claude) {
      try {
        const cfg = this.options.claude.apiConfigFor?.(key);
        return cachedMappedDelegateModels(cfg?.models, !!cfg?.kiro);
      } catch { return null; }
    }
    const cached = this.modelCache.get(key);
    return cached ? structuredClone(cached) : null;
  }

  private resume(o: { sessionId: string; accountId?: string }) {
    return resumeSession(this.registry, o.sessionId, { type: this.id, accountId: o.accountId }, 'delegate');
  }

  private withDirect<T>(fn: () => T): T {
    return isDelegateBackendId(this.id) ? withDirectScope({ origin: 'delegate', backend: this.id }, fn) : fn();
  }

  migrate(o: MigrateOptions): Promise<MigrateResult> {
    // 换号会用新账号拉起进程，Claude 须带上委派身份和账号占用。
    return this.withDirect(() => this.host.spawn === 'sdk' ? delegateLaunch.run(this.claudeScope(o, o.toAccountId), () => this.migrateSession(o))
      : this.migrateSession(o));
  }

  private async migrateSession(o: MigrateOptions): Promise<MigrateResult> {
    const { sessionId, fromAccountId, toAccountId } = o;
    if (this.busy.has(sessionId)) return { ok: false, reason: '委派会话正在执行' };
    this.busy.set(sessionId, fromAccountId);
    let session: EngineSession | undefined;
    let releaseSource: (() => void) | undefined;
    try {
      const generation = this.requireAvailable();
      await this.closing.get(sessionId);
      this.requireAvailable(generation);
      const binding = await this.resume(o);
      const { info } = binding;
      if (info.cwd !== o.cwd || ![fromAccountId, toAccountId].includes(info.account.accountId)) {
        return { ok: false, reason: '委派会话绑定已变化' };
      }
      session = binding.session;
      if (o.parentSessionId) releaseSource = session.overrideLaunchParent?.(o.parentSessionId);
      this.requireAvailable(generation);
      const scope = this.host.spawn === 'sdk' ? delegateLaunch.getStore() : undefined;
      if (scope) scope.model = info.model;
      if (info.account.accountId !== toAccountId) await configure(session, { account: { ...info.account, accountId: toAccountId } });
      return { ok: true, sessionId };
    } catch (error) {
      return { ok: false, reason: errorMessageOf(error) };
    } finally {
      releaseSource?.();
      await session?.close().catch(() => {});
      this.busy.delete(sessionId);
    }
  }

  private compactSupport(): { ok: boolean; reason?: string } {
    const cap = this.descriptor.capabilities.find((item) => item.id === 'compact');
    if (cap && !cap.disabledReason) return { ok: true };
    return { ok: false, reason: cap?.disabledReason ?? `${this.label} 不支持宿主压缩` };
  }

  private trackClosing(sessionId: string, close: Promise<void>, releaseOnDispose?: EngineSession) {
    this.closing.set(sessionId, close);
    trackCleanup(this.registry, close, releaseOnDispose);
    void close.finally(() => {
      if (this.closing.get(sessionId) === close) this.closing.delete(sessionId);
    });
  }

  private async waitClosing(
    pending: Promise<void>,
    signal: AbortSignal,
  ): Promise<'done' | 'timeout' | 'aborted'> {
    if (signal.aborted) return 'aborted';
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await new Promise<'done' | 'timeout' | 'aborted'>((resolve) => {
        let settled = false;
        const finish = (result: 'done' | 'timeout' | 'aborted') => {
          if (settled) return;
          settled = true;
          resolve(result);
        };
        timer = setTimeout(() => finish('timeout'), this.closeWaitMs);
        timer.unref?.();
        onAbort = () => finish('aborted');
        signal.addEventListener('abort', onAbort, { once: true });
        void pending.then(() => finish('done'));
      });
    } finally {
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * 对空闲会话做一次按需压缩：恢复会话，调引擎 compact.start 并在事件流里等 compaction 终态。
   * 超时 / 失败返回 ok:false，不抛错；用户取消时抛 BackendError('已取消')。
   */
  async compact(o: BackendCompactOptions): Promise<BackendCompactResult> {
    return this.withDirect(async () => {
      if (this.host.spawn !== 'sdk') return this.compactSession(o);
      const scope = this.claudeScope(o, o.accountId);
      const result = await delegateLaunch.run(scope, () => this.compactSession(o));
      if (!result.ok) result.detail = (scope.error ?? result.detail ?? '压缩失败') + (scope.diagnostic ?? '');
      return result;
    });
  }

  private async compactSession(o: BackendCompactOptions): Promise<BackendCompactResult> {
    if (o.signal.aborted) throw new BackendError('已取消', o.sessionId || undefined, o.accountId || undefined);
    if (!this.available()) return { ok: false, detail: '委派引擎已注销' };
    const generation = this.generation;
    const support = this.compactSupport();
    if (!support.ok) return { ok: false, detail: support.reason };
    if (this.busy.has(o.sessionId)) return { ok: false, detail: '会话正在执行中，无法压缩' };

    let binding: Awaited<ReturnType<typeof resumeSession>> | undefined;
    let releaseSource: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let stopped = false;
    const onOuterAbort = () => {
      stopped = true;
      ac.abort();
    };
    const ac = new AbortController();
    o.signal.addEventListener('abort', onOuterAbort, { once: true });
    try {
      // 压缩与 run 互斥：避免压缩收尾关闭会话时打断随后排队启动的 run。
      this.busy.set(o.sessionId, o.accountId);
      const pendingClose = this.closing.get(o.sessionId);
      if (pendingClose) {
        const wait = await this.waitClosing(pendingClose, o.signal);
        if (wait === 'aborted') {
          throw new BackendError('已取消', o.sessionId || undefined, o.accountId || undefined);
        }
        if (wait === 'timeout') return { ok: false, detail: '等待会话关闭超时，无法压缩' };
      }
      try {
        this.requireAvailable(generation);
        binding = await this.resume(o);
      } catch (error) {
        if (o.signal.aborted || stopped) {
          throw new BackendError('已取消', o.sessionId || undefined, o.accountId || undefined);
        }
        return { ok: false, detail: errorMessageOf(error) };
      }
      this.requireAvailable(generation);
      const { session, info } = binding;
      if (o.parentSessionId) releaseSource = session.overrideLaunchParent?.(o.parentSessionId);
      const sid = info.sessionId;
      const aid = info.account.accountId;
      if (info.cwd !== o.cwd) return { ok: false, detail: '委派续接目录不一致' };
      if (o.signal.aborted || stopped) throw new BackendError('已取消', sid, aid);

      const translator = new DelegateEventTranslator(info.model);
      let contextWindow: number | null = null;
      const iter = session.events({ epoch: info.epoch, seq: info.lastSeq }, { signal: ac.signal })[Symbol.asyncIterator]();
      let invokeFailed = false;
      let invokeFinished = false;
      let invokeError: unknown;
      timer = setTimeout(() => {
        timedOut = true;
        ac.abort();
      }, this.host.compactTimeoutMs);
      const scope = this.host.spawn === 'sdk' ? delegateLaunch.getStore() : undefined;
      if (scope) scope.activity = () => { if (!timedOut) timer?.refresh(); };
      timer.unref?.();
      const invP = session.invoke('compact', 'start', {
        ...(o.instructions?.trim() ? { focus: o.instructions.trim() } : {}),
      }).then(
        () => { invokeFinished = true; },
        (error: unknown) => {
          invokeFinished = true;
          invokeFailed = true;
          invokeError = error;
          ac.abort();
        },
      );

      const handleEvent = (event: EngineEvent): BackendCompactResult | null => {
        if (o.signal.aborted || stopped) throw new BackendError('已取消', sid, aid);
        switch (event.kind) {
          case 'message': {
            for (const update of translator.push(event.data as Json).updates) o.onUpdate?.(update);
            return null;
          }
          case 'usage': {
            const point = cachePointFromUsage(event.data);
            if (point && !scope?.rawUsage) o.onUsage?.(point, contextWindow);
            return null;
          }
          case 'context':
            contextWindow = event.data.windowTokens ?? null;
            return null;
          case 'notice':
            if (event.data.level === 'warn') o.onWarn?.(event.data.message);
            return null;
          case 'snapshot': {
            contextWindow = event.data.state.context?.windowTokens ?? contextWindow;
            const compaction = event.data.state.compaction;
            return compaction && compaction.phase !== 'running' ? compactResultOf(compaction) : null;
          }
          case 'compaction': {
            if (event.data.phase === 'running') return null;
            if (event.data.phase === 'done') {
              o.onUpdate?.({
                sessionUpdate: 'compact_boundary',
                ...(event.data.trigger ? { trigger: event.data.trigger } : {}),
                ...(typeof event.data.beforeTokens === 'number' ? { before: event.data.beforeTokens } : {}),
                ...(typeof event.data.afterTokens === 'number' ? { after: event.data.afterTokens, ...(event.data.afterEstimated ? { afterEstimated: true } : {}) } : {}),
              });
            }
            return compactResultOf(event.data);
          }
          case 'closed':
            return { ok: false, detail: event.data.error?.message ?? '会话已关闭，压缩未完成' };
          default:
            return null;
        }
      };

      try {
        while (true) {
          const nextP = iter.next();
          let next: IteratorResult<EngineEvent>;
          if (!invokeFinished) {
            const first = await Promise.race([
              nextP.then((value) => ({ source: 'event' as const, value })),
              invP.then(() => ({ source: 'invoke' as const })),
            ]);
            if (first.source === 'invoke') {
              if (invokeFailed) {
                if (o.signal.aborted || stopped) throw new BackendError('已取消', sid, aid);
                return { ok: false, detail: errorMessageOf(invokeError) };
              }
              next = await nextP;
            } else {
              next = first.value;
            }
          } else {
            if (invokeFailed) {
              if (o.signal.aborted || stopped) throw new BackendError('已取消', sid, aid);
              return { ok: false, detail: errorMessageOf(invokeError) };
            }
            next = await nextP;
          }
          if (timedOut) return { ok: false, detail: '上下文压缩超时' };
          if (next.done) {
            if (o.signal.aborted || stopped) throw new BackendError('已取消', sid, aid);
            if (invokeFailed) return { ok: false, detail: errorMessageOf(invokeError) };
            return { ok: false, detail: '会话事件流已结束，压缩未完成' };
          }
          const result = handleEvent(next.value);
          if (result) return result;
        }
      } catch (error) {
        if (o.signal.aborted || stopped || (error instanceof BackendError && error.message === '已取消')) {
          throw new BackendError('已取消', sid, aid);
        }
        if (timedOut) return { ok: false, detail: '上下文压缩超时' };
        if (invokeFailed) return { ok: false, detail: errorMessageOf(invokeError) };
        if (error instanceof BackendError) throw error;
        return { ok: false, detail: errorMessageOf(error) };
      } finally {
        ac.abort();
        await iter.return?.().catch(() => {});
      }
    } catch (error) {
      if (error instanceof BackendError) throw error;
      if (o.signal.aborted || stopped) {
        throw new BackendError('已取消', binding?.info.sessionId, binding?.info.account.accountId);
      }
      return { ok: false, detail: errorMessageOf(error) };
    } finally {
      clearTimeout(timer);
      o.signal.removeEventListener('abort', onOuterAbort);
      releaseSource?.();
      try {
        if (binding) {
          // 取消或超时时驱动可能仍卡在 compact，不能让串行队列里的关闭拖住返回。
          if (stopped || o.signal.aborted || timedOut) {
            const closeP = binding.session.close().catch(() => {});
            this.trackClosing(o.sessionId, closeP);
          } else {
            await binding.session.close().catch(() => {});
          }
        }
      } finally {
        this.busy.delete(o.sessionId);
      }
    }
  }

  private resourcesFor(o: BackendRunOptions, reuse = false): ResourcePolicy | undefined {
    return delegateResourcePolicy({
      type: this.id,
      tools: o.tools,
      disallowedTools: o.disallowedTools,
      readOnly: !!(o.readOnly || o.agentReadOnly),
      mcpPolicy: syncedMcpPolicy(o.mcpServers),
      tuning: getDelegateTuning(),
      reuse,
    });
  }

  private readonly workers = new Map<DelegateLaunch, Set<() => void>>();
  runningCount(id?: string) {
    let count = 0;
    for (const [scope, stops] of this.workers) if (!id || scope.accountId === id) count += stops.size;
    return count;
  }
  stopAccount(id: string) {
    for (const [scope, stops] of this.workers) if (scope.accountId === id) for (const stop of stops) stop();
  }
  retireAll() { /* 委派进程不入池，活动任务不因配置刷新被打断。 */ }

  private claudeScope(o: BackendRunOptions | BackendCompactOptions | MigrateOptions, accountId: string): DelegateLaunch {
    const hooks = this.options.claude;
    const usage = new ClaudeUsageAdapter();
    // 启动前记下账号代次，启动途中重新登录时，旧进程的限流事件不算到新登录上。
    const current = captureClaudeGeneration(accountId, hooks?.claudeGeneration);
    const scope: DelegateLaunch = { accountId, parentSessionId: o.parentSessionId, taskId: o.taskId, sessionId: o.sessionId };
    if (hooks) {
      scope.acquire = () => hooks.useAccount(accountId);
      scope.models = async () => {
        const list = await this.models({ accountId, cwd: o.cwd, startVm: true });
        // 命令行接受的写法多于菜单（完整名、[1m]、第三方名），所选模型和强度由它自己校验。
        const id = scope.model ?? '';
        return [{ id, label: id, efforts: EFFORTS.map(e => e.id).filter(e => e !== 'default'), isDefault: true },
          ...list.models.filter(m => m.value !== id).map(m => ({ id: m.value, label: m.displayName, efforts: m.efforts ?? [] }))];
      };
    }
    scope.started = (proc, spec) => {
      const stops = this.workers.get(scope) ?? new Set<() => void>();
      const stop = () => { void proc.stop().catch(() => {}); };
      stops.add(stop);
      this.workers.set(scope, stops);
      scope.rawUsage = true;
      let tail = '';
      const output = () => scope.activity?.();
      const stderr = (chunk: Buffer) => { tail = (tail + chunk.toString()).slice(-4096); };
      proc.child.stderr?.on('data', stderr);
      proc.child.stdout?.on('data', output);
      void proc.exited.then(({ code, signal }) => {
        proc.child.stderr?.off('data', stderr);
        proc.child.stdout?.off('data', output);
        stops.delete(stop);
        if (!stops.size) this.workers.delete(scope);
        scope.diagnostic = `（退出码 ${code ?? signal ?? '未知'}）` + (tail ? `：${redactSecrets(tail.trim())}` : '');
      }, () => {});
      try {
        if ('prompt' in o && proc.pid) {
          if (scope.sessionId) this.recordProcess(scope.sessionId, { pid: proc.pid, activeSessions: 1, exclusive: true });
          withoutDirectScope(() => o.onPid?.(proc.pid!));
        }
      } catch { /* 记录不影响执行 */ }
      const cfg = hooks?.apiConfigFor?.(accountId);
      return msg => {
        if (msg.type === 'rate_limit_event') recordClaudeRateLimitEvent(msg, accountId, cfg?.kiro ? 'kiro' : cfg ? 'api' : 'subscription', Date.now(), current);
        if (cfg && isAuthRetry(msg)) {
          const name = hooks?.accountLabel?.(accountId) || accountId;
          const model = spec.model ? `模型 ${spec.model}` : '所选模型';
          scope.error = cfg.kiro ? `Kiro 账号 ${name} 的请求被 kiro.rs 拒绝（${Number(msg.error_status)}）：登录已失效、额度已用完，或该账号用不了${model}`
            : `API 账号 ${name} 认证失败（${Number(msg.error_status)}）：API Key 无效 / 已过期，或该 Key 用不了${model}`;
          stop();
        }
        if (!('signal' in o) || !o.onUsage || o.signal.aborted) return;
        try {
          if ('prompt' in o) for (const pt of safePush(usage, msg)) o.onUsage(pt, usage.window());
          else if (msg.type === 'result') for (const { point, window } of extractCompactUsage(msg, spec.model)) o.onUsage(point, window);
        } catch { /* 展示失败不打断进程 */ }
      };
    };
    return scope;
  }

  /** 该会话正有一轮在跑（含等待关闭） */
  isBusy(sessionId: string) { return this.busy.has(sessionId); }

  async run(o: BackendRunOptions): Promise<BackendResult> {
    return this.withDirect(async () => {
      if (this.host.spawn !== 'sdk') return this.runSession(o);
      if (o.signal.aborted) throw new BackendError('已取消');
      const id = o.accountId ?? o.routeAccountId ?? o.account?.id ?? this.defaultAccountId() ?? 'default';
      const scope = this.claudeScope(o, id);
      const hooks = this.options.claude;
      const cfg = hooks?.apiConfigFor?.(id);
      if (!o.sessionId && cfg?.kiro) {
        const check = kiroModelCheck(cfg.models, o.defaults);
        const avail = check.available.length ? `（可用：${check.available.join('、')}）` : '';
        if (check.error) throw new BackendError(`Kiro 账号 ${hooks?.accountLabel?.(id) || id} 没有 ${check.error} 模型${avail}`, undefined, id, { replyIsError: true });
        if (check.model) o = { ...o, defaults: { effort: null, ...o.defaults, model: check.model } };
      }
      const { model, effort } = resolveClaudeDelegateParams(o);
      scope.model = (o.sessionId ? o.resume?.model : model) ?? undefined;
      try {
        return await delegateLaunch.run(scope, () => this.runSession(o.sessionId ? o : { ...o, routeAccountId: id, defaults: { model, effort } }));
      } catch (e) {
        if (!(e instanceof BackendError) || o.signal.aborted || (!scope.error && !scope.diagnostic)) throw e;
        throw new BackendError((scope.error ?? e.message) + (scope.diagnostic ?? ''), e.sessionId, id, { replyIsError: e.replyIsError });
      }
    });
  }

  private async runSession(o: BackendRunOptions): Promise<BackendResult> {
    if (o.signal.aborted) throw new BackendError('已取消');
    const generation = this.requireAvailable();
    // 续接在首次 await 前占用，冲突方不能进 finally 关闭正在运行的会话。
    if (o.sessionId && this.busy.has(o.sessionId)) {
      throw toBackendError({ code: 'CONFLICT', message: '该子会话正在执行中', retryable: false },
        this.id, { sessionId: o.sessionId, accountId: this.busy.get(o.sessionId) ?? o.accountId });
    }
    let stopped = false;
    const ac = new AbortController();
    let timeout: BackendError | undefined;
    let watchdog: ReturnType<typeof runWatchdog> | undefined;
    const fastCancel = () => this.host.cancel === 'fast' && Boolean(activeId) && stopped && !timeout;
    const onAbort = () => {
      stopped = true;
      watchdog?.dispose();
      if (this.host.cancel === 'pool' && !timeout) {
        abortCodexDelegate((session as { live?: unknown } | undefined)?.live);
      }
      ac.abort();
    };
    o.signal.addEventListener('abort', onAbort, { once: true });
    let session: EngineSession | undefined;
    let releaseSource: (() => void) | undefined;
    let info: EngineSessionInfo | undefined;
    let activeId: string | undefined;
    const nextReadOnly = !!(o.readOnly || o.agentReadOnly);
    let wasReadOnly = false;
    let prevReadOnly: boolean | undefined;
    let readOnlyChanged = false;
    let turnStarted = false;
    let sendState: ReadOnlySendState = 'not-sent';
    let stopEvidence: StopEvidence | undefined;
    let turnMessageId: string | undefined;
    let restoring: Promise<unknown> | undefined;
    const cancelled = () => new BackendError('已取消', info?.sessionId ?? o.sessionId, info?.account.accountId ?? o.accountId);
    const opening = (work: ReturnType<typeof openSession>) => raceAbort(work, o.signal, cancelled, () => {
      // 续接在绑定到达前就要挡住下一次续接；新建先按注册中心登记，拿到编号再登记关闭。
      const late = work.then(({ session: bound }) => {
        const close = bound.close().catch(() => {});
        if (!o.sessionId) this.trackClosing(bound.sessionId, close);
        return close;
      }).catch(() => {});
      if (o.sessionId) this.trackClosing(o.sessionId, late);
      else trackCleanup(this.registry, late);
    });
    try {
      if (o.sessionId) {
        this.busy.set(o.sessionId, o.accountId);
        const pendingClose = this.closing.get(o.sessionId);
        if (pendingClose) {
          const wait = await this.waitClosing(pendingClose, o.signal);
          if (wait === 'aborted') throw new BackendError('已取消', o.sessionId, o.accountId);
          if (wait === 'timeout') {
            throw toBackendError({ code: 'CONFLICT', message: '等待会话关闭超时，无法继续该会话', retryable: false },
              this.id, { sessionId: o.sessionId, accountId: this.busy.get(o.sessionId) ?? o.accountId });
          }
        }
        this.requireAvailable(generation);
        const binding = await opening(this.resume({ ...o, sessionId: o.sessionId }));
        session = binding.session;
        if (o.parentSessionId) releaseSource = session.overrideLaunchParent?.(o.parentSessionId);
        info = binding.info;
        this.requireAvailable(generation);
        if (info.cwd !== o.cwd) {
          throw new BackendError('委派续接目录不一致', info.sessionId, info.account.accountId);
        }
        if (!info.parent?.sessionId && !o.parentSessionId && o.taskId && info.parent?.taskId !== o.taskId && session.syncParent) {
          const saved = await raceAbort(session.syncParent({ taskId: o.taskId }, { taskId: o.taskId }), o.signal, cancelled);
          if (saved) info = await raceAbort(session.info(), o.signal, cancelled);
        }
        const scope = this.host.spawn === 'sdk' ? delegateLaunch.getStore() : undefined;
        if (scope) scope.model ??= info.model;
        wasReadOnly = info.resources?.readOnly === true;
        prevReadOnly = info.resources?.readOnly;
        const resources = this.resourcesFor(o, true);
        const patch: ConfigureSession = {};
        if (resources) patch.resources = resources;
        if (o.systemPrompt !== undefined) patch.systemPrompt = o.systemPrompt;
        if (o.resume?.model) {
          patch.model = o.resume.model;
          if (this.id === 'pi') {
            // configure 在目录不可用时允许暂存选择；委派必须先确认绑定账号的完整 ID。
            const engine = await this.registry.get(this.id, info.account.machine);
            if (o.signal.aborted) throw cancelled();
            const models = await raceAbort(engine.models({ account: info.account, startVm: true }), o.signal, cancelled);
            this.requireAvailable(generation);
            patch.model = piDelegateModel(models, patch.model).id;
          }
        }
        if (o.resume?.effort) patch.effort = o.resume.effort;
        // 先记下再配置，配置写入标记后报错也能还原。
        readOnlyChanged = (prevReadOnly === true) !== nextReadOnly;
        if (Object.keys(patch).length) {
          await raceAbort(configure(session, patch), o.signal, cancelled);
          info = await raceAbort(session.info(), o.signal, cancelled);
        }
      } else {
        const resources = this.resourcesFor(o, false);
        const binding = await opening(withOpenSignal(o.signal, () => openSession(this.registry, {
          type: this.id,
          accountId: o.routeAccountId,
          cwd: o.cwd,
          model: o.defaults?.model ?? undefined,
          effort: (o.defaults?.effort ?? o.effort) ?? undefined,
          systemPrompt: o.systemPrompt,
          resources,
          parent: parentOf(o),
        }, 'delegate')));
        session = binding.session;
        info = binding.info;
        readOnlyChanged = nextReadOnly;
      }

      const sid = info.sessionId;
      const aid = info.account.accountId;
      this.requireAvailable(generation);
      const scope = this.host.spawn === 'sdk' ? delegateLaunch.getStore() : undefined;
      if (scope) { scope.sessionId = sid; scope.activity = () => watchdog?.activity(); }
      activeId = sid;
      this.busy.set(sid, aid);
      this.lastProcess.delete(sid);
      let reportedPid: number | undefined;
      const syncProcess = () => {
        const proc = readProcessInfo(session, this.options.processInfo);
        if (!proc) return;
        this.recordProcess(sid, proc);
        if (proc.pid !== reportedPid) {
          reportedPid = proc.pid;
          try { withoutDirectScope(() => o.onPid?.(proc.pid)); } catch { /* 记录不影响执行 */ }
        }
      };
      if (stopped || o.signal.aborted) throw new BackendError('已取消', sid, aid);
      if (!stopped) withoutDirectScope(() => o.onSession?.(sid, aid));
      syncProcess();
      let model = info.model;
      const effort = info.effort ?? null;
      if (!stopped && model) withoutDirectScope(() => o.onModel?.({ model, effort }));

      const translator = new DelegateEventTranslator(model);
      let contextWindow: number | null = null;
      // 只记本次尝试的事件类别，不带正文、工具参数或历史任务计数。
      let lastOutput: string | undefined;
      const emitUpdate = (update: Json) => {
        if (update.sessionUpdate === 'agent_message_chunk') lastOutput = '文本';
        else if (update.sessionUpdate === 'agent_thought_chunk') lastOutput = '思考';
        else if (update.sessionUpdate === 'tool_call') lastOutput = '工具调用';
        else if (update.sessionUpdate === 'tool_call_update') lastOutput = '工具更新';
        watchdog?.update(update);
        if (!stopped) withoutDirectScope(() => o.onUpdate?.(update));
      };
      const handleEvent = (event: EngineEvent) => {
        if (stopped) return;
        switch (event.kind) {
          case 'message': {
            const step = translator.push(event.data as Json);
            for (const update of step.updates) emitUpdate(update);
            if (step.model && step.model !== model) {
              model = step.model;
              if (!stopped) withoutDirectScope(() => o.onModel?.({ model }));
            }
            break;
          }
          case 'usage': {
            const point = cachePointFromUsage(event.data);
            if (!point || scope?.rawUsage) break;
            const reasoning = event.data.reasoning;
            o.onUsage?.(point, contextWindow, typeof reasoning === 'number' ? { reasoning } : undefined);
            break;
          }
          case 'context':
            contextWindow = event.data.windowTokens ?? null;
            break;
          case 'settings': {
            const data = event.data;
            const next = typeof data.model === 'string' && data.model ? data.model : model;
            if (next && (data.model !== undefined || data.effort !== undefined)) {
              model = next;
              if (!stopped) withoutDirectScope(() => o.onModel?.({ model: next, effort: data.effort ?? null }));
            }
            break;
          }
          case 'notice':
            if (event.data.level === 'warn') o.onWarn?.(event.data.message);
            break;
          case 'compaction':
            if (event.data.phase === 'done') {
              emitUpdate({
                sessionUpdate: 'compact_boundary',
                ...(event.data.trigger ? { trigger: event.data.trigger } : {}),
                ...(typeof event.data.beforeTokens === 'number' ? { before: event.data.beforeTokens } : {}),
                ...(typeof event.data.afterTokens === 'number' ? { after: event.data.afterTokens, ...(event.data.afterEstimated ? { afterEstimated: true } : {}) } : {}),
              });
            }
            break;
          default:
            break;
        }
      };

      this.requireAvailable(generation);
      if (stopped) throw new BackendError('已取消', sid, aid);
      this.active.set(sid, session);
      const expired = new Promise<never>((_, reject) => {
        watchdog = runWatchdog(this.host.watchdog, session!, sid, reason => {
          const stage = lastOutput ? `最近输出：${lastOutput}` : turnStarted ? '已观察到开轮，未收到输出'
            : sendState === 'sent' ? '发送已受理，未观察到开轮' : '发送尚未确认';
          timeout = new BackendError(`${reason}（本次尝试：${stage}）`, sid, aid);
          stopped = true;
          reject(timeout);
          ac.abort();
        });
      });
      // send 或中断自身也可能挂起，不能让它们阻塞任务层收到超时。
      const turnText = o.readOnly && !o.agentReadOnly
        ? appendReadOnlyNote(o.prompt, READ_ONLY_PROMPT)
        : wasReadOnly && !nextReadOnly
          ? appendReadOnlyNote(o.prompt, WRITABLE_RELEASE_PROMPT)
          : o.prompt;
      turnMessageId = o.messageId ?? randomUUID();
      const turnPromise = raceAbort(Promise.race([expired, (async (): Promise<BackendResult> => {
        const turn = await runTurn({ session: session!, info: info! }, {
          messageId: turnMessageId!,
          content: [{ type: 'text', text: turnText }],
          mode: 'queue',
        }, {
          signal: ac.signal,
          fastCancel,
          onSendState: (state) => { sendState = state; },
          onStopEvidence: (evidence) => {
            stopEvidence = evidence;
            if (!timeout) o.onStopEvidence?.(evidence);
          },
          onEvent: (event) => {
            if (event.kind === 'turn.start') turnStarted = true;
            syncProcess();
            if (!stopped) handleEvent(event);
            if (!stopped) watchdog?.event(event);
          },
        });
        syncProcess();
        return this.turnResult(o, turn, translator, sid, aid, () => stopped);
      })()]), o.signal, cancelled);
      this.activeRuns.set(sid, turnPromise);
      let result: BackendResult;
      try {
        result = await turnPromise;
      } finally {
        if (this.activeRuns.get(sid) === turnPromise) this.activeRuns.delete(sid);
        if (this.active.get(sid) === session) this.active.delete(sid);
      }
      return result;
    } catch (error) {
      restoring = restoreReadOnlyOnFailure({
        session, prevReadOnly, nextReadOnly, readOnlyChanged, turnStarted,
        messageId: turnMessageId, sendState, stopEvidence, aborted: ac.signal.aborted || stopped, error,
      });
      // 还原排在挂起的 send 后面，要等 finally 里关闭会话才能执行；看门狗超时不能在这里等它。
      if (!timeout && !stopped) await restoring;
      if (error instanceof BackendError) throw error;
      const sid = info?.sessionId ?? o.sessionId;
      const aid = info?.account.accountId ?? o.accountId ?? o.routeAccountId;
      if (o.signal.aborted || stopped) throw new BackendError('已取消', sid, aid);
      throw toBackendError(error, this.id, { sessionId: sid, accountId: aid, accountLabel: this.accountLabel(aid), isVmKiro: this.options.isVmKiro });
    } finally {
      watchdog?.dispose();
      o.signal.removeEventListener('abort', onAbort);
      releaseSource?.();
      if (activeId) {
        if (session && this.active.get(activeId) === session) this.active.delete(activeId);
        this.activeRuns.delete(activeId);
      }
      try {
        if (session) {
          if (activeId && this.host.cancel !== 'pool') {
            const finalProc = readProcessInfo(session, this.options.processInfo);
            if (finalProc) this.recordProcess(activeId, finalProc);
          }
          // 还原算在关闭过程里：下一次续接等它写完，旧标记不会盖掉新任务的。
          const closing = Promise.allSettled([
            restoring,
            session!.close(fastCancel() ? { fastCancel: true } : undefined),
          ]).then(() => {});
          if (timeout || stopped) {
            // Codex 未确认 turn/start 时 close 排在 RPC 后。仅主动取消的原句柄在停服时加速关闭。
            this.trackClosing(activeId ?? session.sessionId, closing,
              !timeout && o.signal.aborted && this.host.cancel === 'pool' && turnMessageId && !turnStarted ? session : undefined);
          } else await closing;
        }
      } finally {
        const busyId = activeId ?? o.sessionId;
        if (busyId) this.busy.delete(busyId);
      }
    }
  }

  private turnResult(
    o: BackendRunOptions,
    turn: TurnResult,
    translator: DelegateEventTranslator,
    sid: string,
    aid: string,
    isStopped: () => boolean,
  ): BackendResult {
    const response = turn.text || translator.result?.response || translator.finalText;
    const toolCalls = translator.toolCalls;
    if (turn.outcome === 'interrupted') {
      if (o.signal.aborted || isStopped()) throw new BackendError('已取消', sid, aid);
      return { stopReason: 'cancelled', response, sessionId: sid, accountId: aid, toolCalls };
    }
    if (turn.outcome === 'error') {
      if (o.signal.aborted || isStopped()) throw new BackendError('已取消', sid, aid);
      const original = turn.error?.message ?? '';
      const error = toBackendError(turn.error, this.id, { sessionId: sid, accountId: aid, accountLabel: this.accountLabel(aid), isVmKiro: this.options.isVmKiro });
      const seen = translator.seenText;
      const replyIsError = toolCalls === 0 && (
        !seen.trim()
        || normText(seen) === normText(error.message)
        || (original !== '' && normText(seen) === normText(original))
      );
      throw new BackendError(error.message, error.sessionId ?? sid, error.accountId ?? aid, { replyIsError });
    }
    if (translator.result?.isError) {
      const message = translator.result.errorMessage || translator.result.response || '后端执行失败';
      const seen = translator.seenText;
      const replyIsError = toolCalls === 0 && (!seen.trim() || normText(seen) === normText(message));
      throw new BackendError(message, sid, aid, { replyIsError });
    }
    const rawStop = turn.rawReason ?? translator.result?.stopReason ?? 'end_turn';
    return {
      stopReason: normalizeStopReason(rawStop),
      response,
      sessionId: sid,
      accountId: aid,
      toolCalls,
    };
  }

  async steer(sessionId: string, text: string): Promise<SendResult> {
    this.requireAvailable();
    const session = this.active.get(sessionId);
    if (!session) throw new BackendError('会话未在运行', sessionId);
    return sendDelegateMessage(session, text, 'steer');
  }

  async queue(sessionId: string, text: string): Promise<SendResult> {
    this.requireAvailable();
    const session = this.active.get(sessionId);
    if (!session) throw new BackendError('会话未在运行', sessionId);
    return sendDelegateMessage(session, text, 'queue');
  }

  async stop(sessionId: string): Promise<BackendResult | null> {
    const session = this.active.get(sessionId);
    if (!session) return null;
    const activeRun = this.activeRuns.get(sessionId);
    return stopDelegateSession(session, activeRun);
  }
}
