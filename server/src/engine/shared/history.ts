// 会话记录 jsonl 的纯函数：行解析、标题 / 活动时间提取、历史过滤。
// 规则来自 spike/FINDINGS2.md（B2）。这里不做 IO，方便单测。
import { parseLine, type Json } from './jsonLines.js';
import { AUTO_CONTINUE_TEXT, cachePointOf, pushCachePoint, splitSessionMsgs, stripHandoff, type CachePoint, type CompactMark, type SessionDetail } from '@cosyee/shared';
import { stripSkillBlock } from './skillMention.js';

export function branchTarget(e: Json, id: string) {
  if (e.attachment?.type === 'queued_command' && e.attachment.source_uuid === id) return '插话不能作为分支起点';
  return e.type === 'user' && e.uuid === id;
}

/** 去掉宿主附在用户消息里、只给模型看的部分（skill 正文、计划交接要求），还原用户原文 */
export function stripAdded(text: string): string {
  return stripHandoff(stripSkillBlock(text));
}

// ───────────── 标题 / 元数据扫描 ─────────────

export interface Scan {
  cwd?: string;
  /** 第一条真实用户消息 */
  firstPrompt?: string;
  /** 兜底：只有 <command-name> 类消息时用 */
  commandPrompt?: string;
  hasMessages: boolean;
  customTitle?: string;
  agentName?: string;
  /** 用户设置的标题：custom-title / agent-name 中按文件顺序最后出现的一条（SDK 改名只写 custom-title，不能被旧 agent-name 盖住） */
  userTitle?: string;
  aiTitle?: string;
  /** 最后一条带时间戳的消息（user/assistant/system/attachment）时间，毫秒 */
  lastTs?: number;
  /** 主线程最后一条 assistant 消息的模型（message.model，原始 id；<synthetic> 不算） */
  model?: string;
  /** 是否调用过 mcp__cosyee__session_send 工具或收到过会话间消息（⟦会话间消息｜） */
  talk?: boolean;
}

export function newScan(): Scan {
  return { hasMessages: false };
}

const SKIP_PREFIXES = [
  '<bash-', '<local-command-', '<task-notification', '<system-reminder', '<tick', '<teammate-message',
  '<cross-session-message', '<delegate-notification', '<cosyee-delegate-notification', '[Request interrupted',
];

export const TITLE_MAX = 200;
export const DETAIL_TEXT_MAX = 240;

function truncate(s: string, max = TITLE_MAX): string {
  const t = s.replace(/\s+/g, ' ').trim();
  const chars = Array.from(t);
  return chars.length > max ? chars.slice(0, max).join('') + '…' : t;
}

/** 清洗用户原始文本：排除空文本与系统注入前缀，将 <command-*> 还原为 /name args。 */
function cleanUserText(raw: string): { text: string; command: boolean } | null {
  const text = stripAdded(raw).trim();
  if (!text) return null;
  if (SKIP_PREFIXES.some((p) => text.startsWith(p))) return null;
  if (text.startsWith('<command-')) {
    const name = /<command-name>\s*([^<]*?)\s*<\/command-name>/.exec(text)?.[1];
    const args = /<command-args>\s*([\s\S]*?)\s*<\/command-args>/.exec(text)?.[1];
    const t = [name, args].filter(Boolean).join(' ').trim();
    return t ? { text: t, command: true } : null;
  }
  return { text, command: false };
}

/** 提取"用户真实输入"文本；不是真实输入返回 null。command 为 true 表示只是 <command-*> 类。 */
export function realUserText(e: Json): { text: string; command: boolean } | null {
  if (e.type !== 'user' || e.isMeta || e.isCompactSummary || e.isSidechain) return null;
  const c = e.message?.content;
  let text: string;
  if (typeof c === 'string') text = c;
  else if (Array.isArray(c)) {
    if (c.some((b: Json) => b && b.type === 'tool_result')) return null;
    text = c.filter((b: Json) => b && b.type === 'text' && typeof b.text === 'string').map((b: Json) => b.text).join('\n');
  } else return null;
  return cleanUserText(text);
}

const TS_TYPES = new Set(['user', 'assistant', 'system', 'attachment']);
const SESSION_SEND_TOOL = 'mcp__cosyee__session_send';

/** 判断单条 jsonl 记录是否包含会话间互动（调用 session_send 工具，或用户/排队消息含会话间消息来源行） */
export function hasTalkInEntry(e: Json): boolean {
  if (e.isSidechain) return false;
  const type = e.type;
  if (type === 'assistant') {
    const content = e.message?.content;
    if (!Array.isArray(content)) return false;
    for (const b of content) {
      if (b && typeof b === 'object' && b.type === 'tool_use' && b.name === SESSION_SEND_TOOL) return true;
    }
    return false;
  }
  if (type === 'user') {
    if (e.isMeta || e.isCompactSummary) return false;
    const c = e.message?.content;
    let text = '';
    if (typeof c === 'string') text = c;
    else if (Array.isArray(c)) {
      if (c.some((b: Json) => b && b.type === 'tool_result')) return false;
      text = c.filter((b: Json) => b && b.type === 'text' && typeof b.text === 'string').map((b: Json) => b.text).join('\n');
    } else return false;
    return text.includes('⟦会话间消息｜') && splitSessionMsgs(text).length > 0;
  }
  if (type === 'attachment') {
    const a = e.attachment;
    if (!a || a.type !== 'queued_command' || a.commandMode !== 'prompt') return false;
    const text =
      typeof a.prompt === 'string'
        ? a.prompt
        : Array.isArray(a.prompt)
          ? a.prompt.filter((b: Json) => b?.type === 'text' && typeof b.text === 'string').map((b: Json) => b.text).join('\n')
          : '';
    return text.includes('⟦会话间消息｜') && splitSessionMsgs(text).length > 0;
  }
  return false;
}

/** 扫描若干行，累积进 into。标题类取最后一条；cwd / firstPrompt 取第一条。 */
export function scanLines(lines: string[], into: Scan = newScan()): Scan {
  for (const line of lines) {
    const e = parseLine(line);
    if (!e) continue;
    const type = e.type;
    if (type === 'custom-title') {
      if (typeof e.customTitle === 'string' && e.customTitle.trim()) into.userTitle = into.customTitle = e.customTitle;
    } else if (type === 'agent-name') {
      if (typeof e.agentName === 'string' && e.agentName.trim()) into.userTitle = into.agentName = e.agentName;
    } else if (type === 'ai-title') {
      if (typeof e.aiTitle === 'string' && e.aiTitle.trim()) into.aiTitle = e.aiTitle;
    }
    if (!into.cwd && typeof e.cwd === 'string' && e.cwd) into.cwd = e.cwd;
    if ((type === 'user' || type === 'assistant') && !e.isSidechain) into.hasMessages = true;
    if (!into.talk && hasTalkInEntry(e)) into.talk = true;
    if (type === 'assistant' && !e.isSidechain && typeof e.message?.model === 'string' && e.message.model && !e.message.model.startsWith('<')) {
      into.model = e.message.model;
    }
    if (TS_TYPES.has(type) && typeof e.timestamp === 'string') {
      const t = Date.parse(e.timestamp);
      if (Number.isFinite(t) && (into.lastTs === undefined || t > into.lastTs)) into.lastTs = t;
    }
    if (type === 'user' && (!into.firstPrompt || !into.commandPrompt)) {
      const r = realUserText(e);
      if (r) {
        if (!r.command && !into.firstPrompt) into.firstPrompt = r.text;
        if (r.command && !into.commandPrompt) into.commandPrompt = r.text;
      }
    }
  }
  return into;
}

/** 合并头部与尾部两次扫描：标题类以尾部（更新）为准，首条消息 / cwd 以头部为准。 */
export function mergeScans(head: Scan, tail: Scan): Scan {
  return {
    cwd: head.cwd ?? tail.cwd,
    firstPrompt: head.firstPrompt ?? tail.firstPrompt,
    commandPrompt: head.commandPrompt ?? tail.commandPrompt,
    hasMessages: head.hasMessages || tail.hasMessages,
    customTitle: tail.customTitle ?? head.customTitle,
    agentName: tail.agentName ?? head.agentName,
    userTitle: tail.userTitle ?? head.userTitle,
    aiTitle: tail.aiTitle ?? head.aiTitle,
    lastTs: tail.lastTs ?? head.lastTs,
    model: tail.model ?? head.model,
    ...(head.talk || tail.talk ? { talk: true } : {}),
  };
}

/** 标题优先级：用户设置（custom-title / agent-name 取最后一条）> ai-title（cc 自动生成，取最后一条）> 第一条真实用户消息 > 会话 id 前 8 位。 */
export function pickTitle(s: Scan, sessionId: string): string {
  const t = s.userTitle || s.customTitle || s.agentName || s.aiTitle || s.firstPrompt || s.commandPrompt;
  if (t) return truncate(t);
  return sessionId.slice(0, 8);
}

/** 上次活动时间：min(最后一条消息时间, mtime)；没有消息时间则取 mtime。 */
export function pickLastActive(lastTs: number | undefined, mtimeMs: number): number {
  return lastTs === undefined ? mtimeMs : Math.min(lastTs, mtimeMs);
}

// ───────────── 历史过滤 ─────────────

/** 保留的消息链类型；其余（attachment 里执行中送达的消息除外、api-request*、session-owner、queue-operation、prompt_snapshot 等）一律丢弃。 */
const KEEP_CHAIN = new Set(['user', 'assistant', 'system']);
const TITLE_TYPES = ['custom-title', 'agent-name', 'ai-title'];
/** 含这些子类型的 system 条目带环境信息，丢弃。 */
const DROP_SYSTEM_SUBTYPES = new Set(['session_context', 'prompt_snapshot']);
/**
 * 顶层白名单：仅保留前端 reducer / 分支回溯 / 子代理实际读取的字段。
 * 外壳字段（slug、requestRef、requestId、permissionDecision、promptId、requestedModel、advisorModel、
 * userType、version、gitBranch、entrypoint、sessionId、cwd、rendered、wireToolInputs 等）一律不下发。
 */
const ENTRY_KEEP = [
  'type', 'uuid', 'parentUuid', 'logicalParentUuid', 'timestamp',
  'sourceToolUseID', 'subtype', 'compactMetadata', 'compact_metadata', 'durationMs',
  'point', 'window', 'parent_tool_use_id',
] as const;
/** 仅在值为 true 时保留的布尔标记（省略 false 可省掉每条重复的 "isSidechain":false 等） */
const ENTRY_TRUE_FLAGS = ['isSidechain', 'isMeta', 'isCompactSummary', 'isApiErrorMessage'] as const;
/** message 对象里前端实际使用的字段；其余（stop_reason、stop_sequence、diagnostics、container 等）不下发 */
const MESSAGE_KEEP = ['id', 'role', 'model'] as const;
/**
 * toolUseResult 是工具结果的结构化副本，内容已在 message.content 的 tool_result 里；
 * 前端只用它识别子代理（agentId / 后台启动），所以只留这些摘要字段。
 */
const TOOL_RESULT_KEEP = [
  'status', 'agentId', 'agentType', 'isAsync', 'description', 'outputFile', 'totalDurationMs', 'totalTokens', 'totalToolUseCount',
];

/**
 * message.usage 里前端用到的字段（缓存命中率图、会话花费）；其余（server_tool_use、iterations 等）不下发。
 * cache_creation（5 分钟 / 1 小时写入明细，对象）、speed、inference_geo 原样保留，算花费要用。
 */
const USAGE_KEEP = [
  'input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens',
  'cache_creation', 'speed', 'inference_geo',
];

function slimUsage(u: Json): Json {
  const out: Json = {};
  for (const k of USAGE_KEEP) if (k in u) out[k] = u[k];
  return out;
}

/** 前端只有 MCP 面板会显示工具结果里的图片，其它工具（Read 等）只显示「[图片]」，图片数据不必下发 */
export const keepsImages = (toolName: string | undefined): boolean => !toolName || toolName.startsWith('mcp__');

const EVENT_NAME_LIMIT = 4096;

/** 实时事件流里的 tool_use id → 工具名索引（assistant 事件收集，user tool_result 查名字决定是否省略图片） */
export class EventNameIndex {
  private names = new Map<string, string>();

  observe(e: unknown): void {
    if (!e || typeof e !== 'object') return;
    const ev = e as Json;
    if (ev.type !== 'assistant' || !Array.isArray(ev.message?.content)) return;
    for (const c of ev.message.content as unknown[]) {
      const b = c as Json;
      if (!b || typeof b !== 'object' || b.type !== 'tool_use' || typeof b.id !== 'string' || !b.id || typeof b.name !== 'string') continue;
      this.names.delete(b.id);
      this.names.set(b.id, b.name);
      // 长会话只保留最近一批：过期 id 没有名字时按未知工具保留图片，不误删 MCP 截图
      if (this.names.size > EVENT_NAME_LIMIT) {
        const oldest = this.names.keys().next().value;
        if (oldest !== undefined) this.names.delete(oldest);
      }
    }
  }

  get(id: string): string | undefined {
    return this.names.get(id);
  }

  clear(): void {
    this.names.clear();
  }
}

function isImageBlock(x: unknown): boolean {
  const b = x as Json | null;
  return !!b && b.type === 'image' && !!b.source;
}

/** 把图片块换成占位符；没有图片返回 null */
function omitImageBlocks(content: unknown[]): unknown[] | null {
  let changed = false;
  const out = content.map((x) => {
    if (!isImageBlock(x)) return x;
    changed = true;
    return { type: 'image', omitted: true };
  });
  return changed ? out : null;
}

function slimToolResult(r: unknown): Json | undefined {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return undefined;
  const src = r as Json;
  const slim: Json = {};
  for (const k of TOOL_RESULT_KEEP) if (k in src) slim[k] = src[k];
  return Object.keys(slim).length > 0 ? slim : undefined;
}

/** tool_result 里的图片块去掉 base64（保留 type: 'image'，前端据此显示「[图片]」）；没有改动时返回原数组 */
export function dropImages(content: unknown[], toolName: (id: string) => string | undefined): unknown[] {
  let changed = false;
  const out = content.map((c) => {
    const b = c as Json;
    if (!b || b.type !== 'tool_result' || !Array.isArray(b.content) || keepsImages(toolName(String(b.tool_use_id)))) return c;
    const next = omitImageBlocks(b.content);
    if (!next) return c;
    changed = true;
    return { ...b, content: next };
  });
  return changed ? out : content;
}

/**
 * 发送前裁剪实时事件里的工具结果图片：只处理 user 事件的 tool_result 块，不碰用户自己贴的顶层图片。
 * forceAll=true 省略全部图片；否则按工具名（未知保留）。不修改原对象，未改动时返回原引用。
 */
export function stripEventImages(
  e: unknown,
  names: Map<string, string> | { get(id: string): string | undefined },
  forceAll = false,
): unknown {
  if (!e || typeof e !== 'object') return e;
  const ev = e as Json;
  if (ev.type !== 'user') return e;
  const msg = ev.message;
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || !Array.isArray(msg.content)) return e;
  let changed = false;
  const content = (msg.content as unknown[]).map((c) => {
    const b = c as Json;
    if (!b || typeof b !== 'object' || b.type !== 'tool_result' || !Array.isArray(b.content)) return c;
    if (!forceAll && keepsImages(names.get(String(b.tool_use_id)))) return c;
    const next = omitImageBlocks(b.content);
    if (!next) return c;
    changed = true;
    return { ...b, content: next };
  });
  if (!changed) return e;
  return { ...ev, message: { ...msg, content } };
}

/** 用户消息的文字块去掉附加的 skill 正文；没有改动时返回原数组 */
function stripTextBlocks(content: unknown[]): unknown[] {
  let changed = false;
  const out = content.map((c) => {
    const b = c as Json;
    if (b?.type !== 'text' || typeof b.text !== 'string') return c;
    const text = stripAdded(b.text);
    if (text === b.text) return c;
    changed = true;
    return { ...b, text };
  });
  return changed ? out : content;
}

/**
 * 附件只留一种：执行中送达的消息（用户插话、委派完成通知）。CLI 把它们存成 queued_command 附件，没有 user 条目，
 * 丢掉的话插话会从历史里消失、后台委派也落定不了。只留文字与前端要用的字段；
 * 保留 uuid / parentUuid：它后面的条目接在它上面，前端按链判断 rewind 废弃的分支。
 */
function queuedPrompt(e: Json): Json | null {
  const a = e.attachment;
  if (!a || a.type !== 'queued_command' || a.commandMode !== 'prompt') return null;
  const text =
    typeof a.prompt === 'string'
      ? a.prompt
      : Array.isArray(a.prompt)
        ? a.prompt.filter((b: Json) => b?.type === 'text').map((b: Json) => String(b.text)).join('\n')
        : '';
  if (!text.trim()) return null;
  return {
    type: 'attachment',
    uuid: e.uuid,
    parentUuid: e.parentUuid,
    sessionId: e.sessionId,
    timestamp: e.timestamp,
    ...(e.isSidechain ? { isSidechain: true } : {}),
    attachment: { type: 'queued_command', commandMode: 'prompt', prompt: stripAdded(text), ...(typeof a.source_uuid === 'string' ? { source_uuid: a.source_uuid } : {}) },
  };
}

/** assistant 的 thinking 块剥掉加密签名 signature（前端不读，大会话可达数百 KB）；没有改动时返回原数组 */
function stripThinkingSignatures(content: unknown[]): unknown[] {
  let changed = false;
  const out = content.map((c) => {
    const b = c as Json;
    if (!b || b.type !== 'thinking' || !('signature' in b)) return c;
    changed = true;
    const { signature: _sig, ...rest } = b;
    return rest;
  });
  return changed ? out : content;
}

function slimMessage(raw: unknown, type: string, toolName: (id: string) => string | undefined): Json | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Json;
  const msg: Json = {};
  for (const k of MESSAGE_KEEP) if (k in src && src[k] !== undefined) msg[k] = src[k];
  if (type === 'assistant' && src.usage && typeof src.usage === 'object') {
    msg.usage = slimUsage(src.usage);
  }
  if ('content' in src) {
    const c = src.content;
    if (type === 'user') {
      msg.content = typeof c === 'string' ? stripAdded(c) : Array.isArray(c) ? stripTextBlocks(dropImages(c, toolName)) : c;
    } else if (type === 'assistant' && Array.isArray(c)) {
      msg.content = stripThinkingSignatures(c);
    } else {
      msg.content = c;
    }
  }
  return msg;
}

/**
 * 过滤一条原始条目；返回 null 表示丢弃。
 * toolName：tool_use id → 工具名（HistoryFilter 从前面的 assistant 条目里记下来），用于判断结果里的图片要不要保留。
 */
export function filterEntry(e: Json, toolName: (id: string) => string | undefined = () => undefined): Json | null {
  if (e.type === 'attachment') return queuedPrompt(e);
  if (!KEEP_CHAIN.has(e.type)) return null;
  if (e.type === 'system' && DROP_SYSTEM_SUBTYPES.has(e.subtype)) return null;
  const out: Json = {};
  for (const k of ENTRY_KEEP) if (k in e && e[k] !== undefined) out[k] = e[k];
  for (const k of ENTRY_TRUE_FLAGS) if (e[k] === true) out[k] = true;
  if ('toolUseResult' in e) {
    const slim = slimToolResult(e.toolUseResult);
    if (slim) out.toolUseResult = slim;
  }
  if ('message' in e) {
    const msg = slimMessage(e.message, e.type, toolName);
    if (msg) out.message = msg;
  }
  return out;
}

export interface HistoryRange {
  /** 本页第一条条目在原 jsonl 里的 1-based 行号（空页为 0） */
  startLine: number;
  /** 本页最后一条条目在原 jsonl 里的 1-based 行号（空页为 0） */
  endLine: number;
  /** 本页第一轮在全量活跃分支里的 0-based 轮次下标 */
  startTurn: number;
  /** 本页最后一轮之后（开区间）的 0-based 轮次下标 */
  endTurn: number;
  /** 全量活跃分支条目总数 */
  totalEntries: number;
  /** 全量活跃分支轮次总数 */
  totalTurns: number;
}

export interface HistoryPageMeta {
  cache?: CachePoint[];
  compactions?: CompactMark[];
}

export interface HistoryPage {
  entries: Json[];
  hasMore: boolean;
  range: HistoryRange;
  meta?: HistoryPageMeta;
}

interface IndexedEntry {
  line: number;
  entry: Json;
}

export interface ParsedHistory {
  active: IndexedEntry[];
  /** 每个开轮条目在 active 里的下标（严格递增，与前端 fromHistory 的 turns 一一对应） */
  turnOpeners: number[];
  /** 真实用户提问开轮条目在 active 里的下标（排除本地命令 /compact、/model 等与压缩续接 AUTO_CONTINUE_TEXT） */
  realTurnOpeners: number[];
  totalTurns: number;
  meta: HistoryPageMeta;
}

export interface HistorySliceOptions {
  /** 按真实用户提问轮次分页：正整数 N 取 before 之前最近 N 轮，'all' 取 before 之前全部 */
  turns?: number | 'all';
  /** 旧版按条目行数分页（未传 turns 时生效，保留兼容） */
  limit?: number;
  /** 1-based 原 jsonl 行号游标，只返回 line < before 的条目 */
  before?: number;
}

const INTERRUPT_PREFIX = '[Request interrupted by user';
const MAX_COMPACT_MARKS = 100;
const NOISE_USER_RE = /^\s*<(?:bash-[\w-]+|local-command-[\w-]+|task-notification|system-reminder|tick|teammate-message|cross-session-message|(?:cosyee-)?delegate-notification|command-[\w-]+)[\s>]/;
const CMD_NAME_RE = /<command-name>\s*([^<]*?)\s*<\/command-name>/;
const CMD_ARGS_RE = /<command-args>([\s\S]*?)<\/command-args>/;
/** 与前端 web/src/core/reducer/util.ts LOCAL_COMMANDS 一致：本地命令轮不是真实用户提问 */
const LOCAL_COMMANDS = new Set([
  'add-dir', 'agents', 'bashes', 'clear', 'compact', 'config', 'context', 'cost', 'doctor',
  'exit', 'export', 'fast', 'feedback', 'help', 'hooks', 'ide', 'install-github-app', 'login',
  'logout', 'mcp', 'memory', 'migrate-installer', 'model', 'output-style', 'permissions', 'plan',
  'plugin', 'plugins', 'privacy-settings', 'quit', 'release-notes', 'reload-plugins', 'resume',
  'rewind', 'sandbox', 'status', 'statusline', 'terminal-setup', 'todos', 'upgrade', 'usage', 'vim',
]);

function isLocalCommandText(text: string): boolean {
  const m = /^\/(\S+)/.exec(text.trim());
  return m !== null && LOCAL_COMMANDS.has(m[1]!.toLowerCase());
}

/** 还原与前端 history.ts realUserText 一致的展示文本（<command-name> 还原成 /name args） */
function normalizePromptText(text: string): string | null {
  const cmd = CMD_NAME_RE.exec(text);
  if (cmd && cmd[1]) {
    const args = CMD_ARGS_RE.exec(text)?.[1]?.trim();
    return args ? `${cmd[1]} ${args}` : cmd[1];
  }
  if (!text.trim() || NOISE_USER_RE.test(text)) return null;
  return text;
}

function entryUserText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const b of content) {
    if (!b || typeof b !== 'object') continue;
    const o = b as Json;
    if (o.type === 'tool_result') return null;
    if (o.type === 'text' && typeof o.text === 'string') parts.push(o.text);
  }
  return parts.join('\n');
}

function isRealPromptText(text: string): boolean {
  const cmd = CMD_NAME_RE.exec(text);
  if (cmd && cmd[1]) return true;
  if (!text.trim() || NOISE_USER_RE.test(text)) return false;
  return true;
}

/** 与前端 history.ts isUserPrompt 一致：用于 activeBranch 判断 rewind 分支起点 */
function isBranchUserPrompt(e: Json): boolean {
  if (e.type !== 'user' || e.isMeta === true || e.isCompactSummary === true) return false;
  const text = entryUserText(e.message?.content);
  if (text === null || text.startsWith(INTERRUPT_PREFIX)) return false;
  return isRealPromptText(text);
}

/** 与前端 history.ts openTurn 条件一致：真实用户消息或执行中用户插话（不含委派完成通知） */
function isTurnOpenerEntry(e: Json): boolean {
  if (e.isSidechain === true) return false;
  if (isBranchUserPrompt(e)) return true;
  if (e.type === 'attachment') {
    const a = e.attachment;
    if (!a || typeof a !== 'object' || a.type !== 'queued_command' || a.commandMode !== 'prompt') return false;
    const prompt = typeof a.prompt === 'string' ? a.prompt : entryUserText(a.prompt);
    if (!prompt || prompt.includes('delegate-notification')) return false;
    return isRealPromptText(prompt);
  }
  return false;
}

/**
 * 判断一条已确认的开轮条目是否属于「真实用户提问」（用于按轮分页边界）：
 * 排除压缩后自动续接（AUTO_CONTINUE_TEXT）与本地命令（/compact、/model 等），
 * 使这些附属轮自动归并到前一条真实用户提问所在轮里，避免首屏落到空白或半截续接上。
 */
function isRealUserOpenerEntry(e: Json): boolean {
  let rawText: string | null = null;
  if (e.type === 'user') {
    rawText = entryUserText(e.message?.content);
  } else if (e.type === 'attachment') {
    const a = e.attachment;
    if (a && typeof a === 'object') {
      rawText = typeof a.prompt === 'string' ? a.prompt : entryUserText(a.prompt);
    }
  }
  if (rawText === null) return false;
  const norm = normalizePromptText(rawText);
  if (norm === null) return false;
  if (norm.trim() === AUTO_CONTINUE_TEXT) return false;
  if (isLocalCommandText(norm)) return false;
  return true;
}

/**
 * 服务端 rewind 活跃分支裁剪（与前端 web/src/core/reducer/history.ts activeBranch 规则完全一致）。
 * 在分页切页前基于全量条目计算，避免半截历史误判或丢链。
 */
export function filterActiveBranch<T extends { entry: Json }>(items: T[]): T[] {
  interface Node {
    parent: string | null;
    logical: string | null;
    prompt: boolean;
  }
  const nodes = new Map<string, Node>();
  let leaf: string | null = null;
  for (const item of items) {
    const raw = item.entry;
    if (raw.isSidechain === true) continue;
    const id = typeof raw.uuid === 'string' ? raw.uuid : '';
    if (!id) continue;
    nodes.set(id, {
      parent: typeof raw.parentUuid === 'string' && raw.parentUuid ? raw.parentUuid : null,
      logical: typeof raw.logicalParentUuid === 'string' && raw.logicalParentUuid ? raw.logicalParentUuid : null,
      prompt: isBranchUserPrompt(raw),
    });
    leaf = id;
  }
  if (!leaf) return items;

  const up = (n: Node): string | null | undefined => {
    if (n.parent && nodes.has(n.parent)) return n.parent;
    if (n.logical && nodes.has(n.logical)) return n.logical;
    return n.parent ? undefined : null;
  };

  const chain = new Set<string>();
  for (let cur: string | null = leaf; cur; ) {
    if (chain.has(cur)) return items;
    chain.add(cur);
    const next = up(nodes.get(cur)!);
    if (next === undefined) return items;
    cur = next;
  }
  if (chain.size === nodes.size) return items;

  const dead = new Map<string, boolean>();
  const isDead = (id: string): boolean => {
    const known = dead.get(id);
    if (known !== undefined) return known;
    const path: string[] = [];
    let cur: string | null = id;
    let verdict = false;
    while (cur) {
      const hit = dead.get(cur);
      if (hit !== undefined) {
        verdict = hit;
        break;
      }
      if (chain.has(cur)) {
        verdict = false;
        break;
      }
      path.push(cur);
      const node = nodes.get(cur)!;
      const next = up(node);
      if (next === undefined || next === null || path.length > nodes.size) {
        verdict = node.prompt;
        break;
      }
      if (chain.has(next)) {
        verdict = node.prompt;
        break;
      }
      cur = next;
    }
    for (const p of path) dead.set(p, verdict);
    return verdict;
  };

  return items.filter((item) => {
    const raw = item.entry;
    if (raw.isSidechain === true) return true;
    const id = typeof raw.uuid === 'string' ? raw.uuid : '';
    return !id || !isDead(id);
  });
}

const optNonNegNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

function compactMarkOfEntry(raw: Json, turn: number, after: string | null, at: number): CompactMark | null {
  const id = typeof raw.uuid === 'string' ? raw.uuid : '';
  const md = raw.compactMetadata && typeof raw.compactMetadata === 'object'
    ? (raw.compactMetadata as Json)
    : raw.compact_metadata && typeof raw.compact_metadata === 'object'
      ? (raw.compact_metadata as Json)
      : null;
  if (!id || !md) return null;
  const pre = optNonNegNum(md.preTokens ?? md.pre_tokens);
  if (pre === null) return null;
  return {
    id,
    turn,
    trigger: md.trigger === 'manual' ? 'manual' : 'auto',
    pre,
    post: optNonNegNum(md.postTokens ?? md.post_tokens),
    durationMs: optNonNegNum(md.durationMs ?? md.duration_ms),
    after,
    at,
  };
}

/** 从活跃分支计算每个轮次起点与全量 meta（cache / compactions），供分页接口直接切页与首屏返回 */
function analyzeActive(active: IndexedEntry[]): ParsedHistory {
  const turnOpeners: number[] = [];
  const realTurnOpeners: number[] = [];
  const cache: CachePoint[] = [];
  const compactions: CompactMark[] = [];
  let hasCur = false;
  let lastTs = 0;

  for (let i = 0; i < active.length; i++) {
    const raw = active[i]!.entry;
    if (raw.isSidechain === true) continue;
    const parsedTs = typeof raw.timestamp === 'string' ? Date.parse(raw.timestamp) : NaN;
    const at = Number.isFinite(parsedTs) ? parsedTs : lastTs;
    lastTs = at;

    if (isTurnOpenerEntry(raw)) {
      turnOpeners.push(i);
      if (isRealUserOpenerEntry(raw)) realTurnOpeners.push(i);
      hasCur = true;
      continue;
    }
    if (raw.type === 'assistant') {
      if (raw.isApiErrorMessage === true || !hasCur) continue;
      const p = cachePointOf(raw.message, turnOpeners.length - 1, at);
      if (p) pushCachePoint(cache, p);
    } else if (raw.type === 'system') {
      if (raw.subtype === 'compact_boundary') {
        const turnIdx = hasCur ? turnOpeners.length - 1 : Math.max(0, turnOpeners.length - 1);
        const after = cache.length ? cache[cache.length - 1]!.id : null;
        const m = compactMarkOfEntry(raw, turnIdx, after, at);
        if (m && !compactions.some((x) => x.id === m.id)) {
          compactions.push(m);
          if (compactions.length > MAX_COMPACT_MARKS) compactions.splice(0, compactions.length - MAX_COMPACT_MARKS);
        }
      }
    }
  }

  const meta: HistoryPageMeta = {};
  if (cache.length) meta.cache = cache;
  if (compactions.length) meta.compactions = compactions;
  return { active, turnOpeners, realTurnOpeners, totalTurns: turnOpeners.length, meta };
}

// 从目标所在的真实提问轮补到当前页，保证 prepend 后没有轮次空洞。
export function locateHistoryTurns(parsed: ParsedHistory, target: string, before?: number) {
  const { active, realTurnOpeners } = parsed;
  const index = active.findIndex(({ entry, line }) =>
    (before === undefined || line < before) && (
      entry.uuid === target || entry.message?.id === target || entry.attachment?.source_uuid === target ||
      (Array.isArray(entry.message?.content) && entry.message.content.some((block: Json) =>
        block?.type === 'tool_use' && block.id === target))
    ));
  if (index < 0) return;
  let turns = 1;
  for (const opener of realTurnOpeners) {
    if (before !== undefined && active[opener]!.line >= before) break;
    if (opener > index) turns++;
  }
  return turns;
}

/**
 * 切出一页历史：
 * - turns='all'：返回 before 之前全部条目（startIdx=0，hasMore=false）；
 * - turns=N：返回 before 之前最近 N 个完整真实用户提问轮（若末尾是本地命令/续接轮则自动向前并入上一条真实用户提问）；
 * - 否则按旧版 limit + before 切页并对齐到 turnOpeners（保留兼容）。
 */
export function sliceHistoryPage(parsed: ParsedHistory, opts: HistorySliceOptions): HistoryPage {
  const { active, turnOpeners, realTurnOpeners, totalTurns, meta } = parsed;
  const before = opts.before;

  // 找所有 line < before 的条目区间 [0, endIdx)
  let endIdx = active.length;
  if (before !== undefined) {
    // active.line 严格递增，二分找第一个 line >= before
    let lo = 0;
    let hi = active.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (active[mid]!.line < before) lo = mid + 1;
      else hi = mid;
    }
    endIdx = lo;
  }

  let startIdx = 0;
  if (opts.turns === 'all') {
    startIdx = 0;
  } else if (opts.turns !== undefined) {
    const turns = Math.max(1, Math.floor(opts.turns));
    if (endIdx === 0) {
      startIdx = 0;
    } else {
      // 二分找 realTurnOpeners 中严格小于 endIdx 的个数 k
      let lo = 0;
      let hi = realTurnOpeners.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (realTurnOpeners[mid]! < endIdx) lo = mid + 1;
        else hi = mid;
      }
      startIdx = lo <= turns ? 0 : realTurnOpeners[lo - turns]!;
    }
  } else {
    const limit = Math.max(1, Math.floor(opts.limit ?? 120));
    startIdx = Math.max(0, endIdx - limit);
    // 对齐到开轮条目，避免某轮被拦腰截断导致前端 fromHistory 丢弃半截 assistant/tool_result：
    // 若向前回退会让本页超过 limit 且区间 (startIdx, endIdx) 内还有更近的完整开轮点，则向前收拢到该开轮点，
    // 既保证绝不切碎一轮，又把单页体积控在 limit 以内；若落进最后一轮内则向前回退以保证至少返回完整一轮。
    if (startIdx > 0 && startIdx < endIdx && turnOpeners.length > 0) {
      let lo = 0;
      let hi = turnOpeners.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (turnOpeners[mid]! <= startIdx) lo = mid + 1;
        else hi = mid;
      }
      const prevOpener = lo > 0 ? turnOpeners[lo - 1]! : 0;
      const nextOpener = lo < turnOpeners.length ? turnOpeners[lo]! : endIdx;
      if (prevOpener === startIdx) {
        startIdx = prevOpener;
      } else if (endIdx - prevOpener > limit && nextOpener < endIdx) {
        startIdx = nextOpener;
      } else {
        startIdx = prevOpener;
      }
    }
  }

  const countOpenersBefore = (idx: number): number => {
    let lo = 0;
    let hi = turnOpeners.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (turnOpeners[mid]! < idx) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  const slice = active.slice(startIdx, endIdx);
  const startTurn = countOpenersBefore(startIdx);
  const endTurn = countOpenersBefore(endIdx);
  const range: HistoryRange = {
    startLine: slice.length ? slice[0]!.line : 0,
    endLine: slice.length ? slice[slice.length - 1]!.line : 0,
    startTurn,
    endTurn,
    totalEntries: active.length,
    totalTurns,
  };

  const page: HistoryPage = {
    entries: slice.map((x) => x.entry),
    hasMore: startIdx > 0,
    range,
  };
  if (before === undefined && (meta.cache?.length || meta.compactions?.length)) {
    page.meta = meta;
  }
  return page;
}

/** 粗略估算已过滤 JSON 条目占用的内存字节数（用于历史解析缓存的字节上限 LRU）。 */
function estimateJsonBytes(v: unknown): number {
  if (v === null || v === undefined) return 8;
  switch (typeof v) {
    case 'string':
      return v.length * 2 + 16;
    case 'number':
    case 'boolean':
      return 8;
    case 'object': {
      if (Array.isArray(v)) {
        let sum = 32;
        for (let i = 0; i < v.length; i++) sum += estimateJsonBytes(v[i]);
        return sum;
      }
      let sum = 64;
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        sum += k.length * 2 + 16 + estimateJsonBytes(val);
      }
      return sum;
    }
    default:
      return 8;
  }
}

/** 累积器：逐行喂入，得到过滤后的条目（标题类只保留每种最后一条，放在末尾）。 */
export class HistoryFilter {
  private entries: IndexedEntry[] = [];
  private titles = new Map<string, Json>();
  /** tool_use id → 工具名 */
  private tools = new Map<string, string>();
  private toolName = (id: string): string | undefined => this.tools.get(id);
  private lineSeq = 0;
  private _estimatedBytes = 0;

  /** 估算当前累积条目占用的内存字节数（供缓存 LRU 计费） */
  get estimatedBytes(): number {
    return this._estimatedBytes;
  }

  push(line: string, lineNo?: number): void {
    const ln = lineNo ?? ++this.lineSeq;
    if (lineNo !== undefined && lineNo > this.lineSeq) this.lineSeq = lineNo;
    // 元数据行以 {"type":" 开头，可以不解析就判断类型，省掉大行的 JSON.parse
    const m = /^\{"type":"([A-Za-z0-9_-]+)"/.exec(line);
    if (m && !KEEP_CHAIN.has(m[1]!) && !TITLE_TYPES.includes(m[1]!) && !(m[1] === 'attachment' && line.includes('"queued_command"'))) return;
    const e = parseLine(line);
    if (!e) return;
    if (TITLE_TYPES.includes(e.type)) {
      const keep: Json = { type: e.type, sessionId: e.sessionId };
      if (e.type === 'custom-title') keep.customTitle = e.customTitle;
      else if (e.type === 'agent-name') keep.agentName = e.agentName;
      else keep.aiTitle = e.aiTitle;
      this.titles.set(e.type, keep);
      return;
    }
    if (e.type === 'assistant' && Array.isArray(e.message?.content)) {
      for (const c of e.message.content) if (c?.type === 'tool_use' && typeof c.id === 'string') this.tools.set(c.id, String(c.name));
    }
    const f = filterEntry(e, this.toolName);
    if (f) {
      this.entries.push({ line: ln, entry: f });
      this._estimatedBytes += estimateJsonBytes(f) + 32;
    }
  }

  result(): Json[] {
    return [...this.entries.map((x) => x.entry), ...TITLE_TYPES.map((t) => this.titles.get(t)).filter((x): x is Json => !!x)];
  }

  /** 分页用：基于全量执行活跃分支裁剪并计算全量 meta（cache / compactions） */
  parsed(): ParsedHistory {
    const active = filterActiveBranch(this.entries.filter((x) => x.entry.isSidechain !== true));
    return analyzeActive(active);
  }

  /**
   * 增量解析专用：文件末尾没有换行符的未提交行（可能是半行，也可能是无尾换行的完整 JSON）。
   * 不修改内部状态（由下次追加时从上次换行偏移重读），只在本次返回值里临时纳入有效行。
   */
  parsedWithTrailingLine(trailingLine: string | null, nextLineNo: number): ParsedHistory {
    if (!trailingLine) return this.parsed();
    const m = /^\{"type":"([A-Za-z0-9_-]+)"/.exec(trailingLine);
    if (m && !KEEP_CHAIN.has(m[1]!) && !TITLE_TYPES.includes(m[1]!) && !(m[1] === 'attachment' && trailingLine.includes('"queued_command"'))) {
      return this.parsed();
    }
    const e = parseLine(trailingLine);
    if (!e || TITLE_TYPES.includes(e.type)) return this.parsed();
    let toolName = this.toolName;
    if (e.type === 'assistant' && Array.isArray(e.message?.content)) {
      const extra = new Map<string, string>();
      for (const c of e.message.content) if (c?.type === 'tool_use' && typeof c.id === 'string') extra.set(c.id, String(c.name));
      if (extra.size > 0) toolName = (id: string) => extra.get(id) ?? this.tools.get(id);
    }
    const f = filterEntry(e, toolName);
    if (!f || f.isSidechain === true) return this.parsed();
    const base = this.entries.filter((x) => x.entry.isSidechain !== true);
    base.push({ line: nextLineNo, entry: f });
    const active = filterActiveBranch(base);
    return analyzeActive(active);
  }
}

/** 过滤一批行（测试 / 小文件用）。 */
export function filterHistory(lines: string[]): Json[] {
  const f = new HistoryFilter();
  for (const l of lines) f.push(l);
  return f.result();
}

/** 过滤并按活跃分支切页（测试用）。 */
export function filterHistoryPage(lines: string[], opts: HistorySliceOptions): HistoryPage {
  const f = new HistoryFilter();
  for (let i = 0; i < lines.length; i++) f.push(lines[i]!, i + 1);
  return sliceHistoryPage(f.parsed(), opts);
}

// ───────────── 会话悬浮详情统计 ─────────────

interface DetailOptions { fullReply?: boolean; replyTo?: string; continuations?: string[] }
interface DetailNode {
  opensTurn?: boolean;
  uuid: string | null;
  parent: string | null;
  logical: string | null;
  /** 是否是真实用户输入（含执行中插话），用于 rewind 分支起点判定 */
  prompt: boolean;
  /** user/assistant/system 的时间戳（毫秒） */
  ts: number | null;
  /** 单行截断后的用户消息文本 */
  userPrompt: string | null;
  /** 单行截断后的最后一段非空 assistant 文本（非 synthetic / 非 API 错误） */
  replyText: string | null;
  /** fullReply=true 时保留的本条 assistant 完整文字回复（不压行、不截断） */
  replyFull?: string;
  /** 本条 assistant 发起的 tool_use id 列表 */
  toolIds?: string[];
  /** 没有 id 的 tool_use 个数（兜底） */
  anonTools?: number;
  /** 非 < 开头的 assistant 模型 id */
  model: string | null;
  /** 本条记录的 gitBranch：undefined=未带/空，null=detached HEAD，string=分支名 */
  branch?: string | null;
  /** 本条非 synthetic assistant 的上下文 token（input + cache_creation + cache_read） */
  contextTokens?: number;
  /** 是否是 system/compact_boundary（清空之前的 contextTokens） */
  compactBoundary?: boolean;
}

const posNum = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/** 提取执行中用户插话（queued_command 附件、commandMode prompt，排除系统通知）。 */
function queuedUserText(e: Json): string | null {
  const a = e.attachment;
  if (!a || a.type !== 'queued_command' || a.commandMode !== 'prompt') return null;
  const raw =
    typeof a.prompt === 'string'
      ? a.prompt
      : Array.isArray(a.prompt)
        ? a.prompt.filter((b: Json) => b && b.type === 'text' && typeof b.text === 'string').map((b: Json) => b.text).join('\n')
        : '';
  return cleanUserText(raw)?.text ?? null;
}

/**
 * 轻量级会话详情累积器：逐行喂入 jsonl，每个节点只留回溯与统计所需的最小字段，不保留整行 JSON。
 * result() 按与前端 history.ts 相同的规则剔除 rewind 废弃分支后汇总成 SessionDetail。
 */
export class DetailScan {
  private entries: DetailNode[] = [];

  constructor(private readonly opts: DetailOptions = {}) {}

  push(line: string): void {
    // 元数据行以 {"type":" 开头，直接跳过省掉大行的 JSON.parse；保留链回溯可能用到的 attachment
    const m = /^\{"type":"([A-Za-z0-9_-]+)"/.exec(line);
    if (m && !KEEP_CHAIN.has(m[1]!) && !(m[1] === 'attachment' && (line.includes('"queued_command"') || line.includes('"uuid"')))) return;
    const e = parseLine(line);
    if (!e || e.isSidechain === true) return;

    const type = e.type;
    const isChainType = KEEP_CHAIN.has(type);
    const isAtt = type === 'attachment';
    if (!isChainType && !isAtt) return;

    const uuid = typeof e.uuid === 'string' && e.uuid ? e.uuid : null;
    const parent = typeof e.parentUuid === 'string' && e.parentUuid ? e.parentUuid : null;
    const logical = typeof e.logicalParentUuid === 'string' && e.logicalParentUuid ? e.logicalParentUuid : null;

    let userPrompt: string | null = null;
    let replyText: string | null = null;
    let replyFull: string | undefined;
    let toolIds: string[] | undefined;
    let anonTools = 0;
    let model: string | null = null;
    let contextTokens: number | undefined;
    let compactBoundary = false;

    if (type === 'user') {
      const r = realUserText(e);
      if (r) userPrompt = truncate(r.text, DETAIL_TEXT_MAX);
    } else if (isAtt) {
      const q = queuedUserText(e);
      if (q) userPrompt = truncate(q, DETAIL_TEXT_MAX);
      // 普通非插话 attachment 若不带 uuid（不参与链回溯），也不带有效信息，可直接忽略
      else if (!uuid) return;
    } else if (type === 'assistant') {
      const msg = e.message;
      const rawModel = typeof msg?.model === 'string' ? msg.model : '';
      const isSynthetic = rawModel.startsWith('<');
      if (rawModel && !isSynthetic) model = rawModel;
      if (Array.isArray(msg?.content)) {
        const fullParts: string[] = [];
        for (const b of msg.content) {
          if (!b || typeof b !== 'object') continue;
          if (b.type === 'tool_use') {
            if (typeof b.id === 'string' && b.id) (toolIds ??= []).push(b.id);
            else anonTools++;
          } else if (b.type === 'text' && typeof b.text === 'string' && !isSynthetic && e.isApiErrorMessage !== true) {
            if (b.text.trim()) {
              replyText = truncate(b.text, DETAIL_TEXT_MAX);
              if (this.opts.fullReply) fullParts.push(b.text);
            }
          }
        }
        if (fullParts.length > 0) replyFull = fullParts.join('\n\n');
      }
      if (!isSynthetic && msg?.usage && typeof msg.usage === 'object') {
        const u = msg.usage as Json;
        const total = posNum(u.input_tokens) + posNum(u.cache_creation_input_tokens) + posNum(u.cache_read_input_tokens);
        if (total > 0) contextTokens = total;
      }
    } else if (type === 'system' && e.subtype === 'compact_boundary') {
      compactBoundary = true;
    }

    let ts: number | null = null;
    if (isChainType && typeof e.timestamp === 'string') {
      const parsed = Date.parse(e.timestamp);
      if (Number.isFinite(parsed)) ts = parsed;
    }

    const node: DetailNode = {
      uuid,
      parent,
      logical,
      prompt: userPrompt !== null,
      ts,
      userPrompt,
      replyText,
      ...(replyFull !== undefined ? { replyFull } : {}),
      model,
    };
    // 回传边界不按展示文本过滤：纯图片、与系统提示同文的普通输入也开轮。
    if (this.opts.replyTo && type === 'user' && !e.isMeta && !e.isCompactSummary && e.steer !== true &&
        e.mode !== 'next' && e.origin !== 'continue' && e.meta?.origin !== 'continue') {
      const blocks = e.message?.content;
      const toolResult = Array.isArray(blocks) && blocks.length > 0 && blocks.every(b => b?.type === 'tool_result');
      node.opensTurn = !toolResult && (!uuid || !this.opts.continuations?.includes(uuid));
    }
    if (toolIds) node.toolIds = toolIds;
    if (anonTools > 0) node.anonTools = anonTools;
    if (typeof e.gitBranch === 'string' && e.gitBranch) {
      node.branch = e.gitBranch === 'HEAD' ? null : e.gitBranch;
    }
    if (contextTokens !== undefined) node.contextTokens = contextTokens;
    if (compactBoundary) node.compactBoundary = true;

    this.entries.push(node);
  }

  /** 按 uuid / parentUuid 过滤掉被 rewind 废弃的分支（口径与 web/src/core/reducer/history.ts activeBranch 一致）。 */
  private activeEntries(): DetailNode[] {
    const nodes = new Map<string, DetailNode>();
    let leaf: string | null = null;
    for (const n of this.entries) {
      if (!n.uuid) continue;
      nodes.set(n.uuid, n);
      leaf = n.uuid;
    }
    if (!leaf) return this.entries;

    const up = (n: DetailNode): string | null | undefined => {
      if (n.parent && nodes.has(n.parent)) return n.parent;
      if (n.logical && nodes.has(n.logical)) return n.logical;
      return n.parent ? undefined : null;
    };

    const chain = new Set<string>();
    for (let cur: string | null = leaf; cur; ) {
      if (chain.has(cur)) return this.entries; // 环：保守保留全部
      chain.add(cur);
      const next = up(nodes.get(cur)!);
      if (next === undefined) return this.entries; // 链断：保守保留全部
      cur = next;
    }
    if (chain.size === nodes.size) return this.entries;

    const dead = new Map<string, boolean>();
    const isDead = (id: string): boolean => {
      const known = dead.get(id);
      if (known !== undefined) return known;
      const path: string[] = [];
      let cur: string | null = id;
      let verdict = false;
      while (cur) {
        const hit = dead.get(cur);
        if (hit !== undefined) {
          verdict = hit;
          break;
        }
        if (chain.has(cur)) {
          verdict = false;
          break;
        }
        path.push(cur);
        const node = nodes.get(cur)!;
        const next = up(node);
        if (next === undefined || next === null || path.length > nodes.size) {
          verdict = node.prompt; // 分支起点（根或父节点缺失）：是用户输入才算废弃支
          break;
        }
        if (chain.has(next)) {
          verdict = node.prompt; // 从链上分叉出去的第一个节点
          break;
        }
        cur = next;
      }
      for (const p of path) dead.set(p, verdict);
      return verdict;
    };

    return this.entries.filter((n) => !n.uuid || !isDead(n.uuid));
  }

  result(): SessionDetail {
    let createdAt: number | null = null;
    let lastMessageAt: number | null = null;
    let userMessages = 0;
    let firstPrompt: string | null = null;
    let lastPrompt: string | null = null;
    let lastReply: string | null = null;
    let lastReplyFull: string | null = null;
    let model: string | null = null;
    let branch: string | null = null;
    let contextTokens: number | null = null;
    const seenTools = new Set<string>();
    let anonTools = 0;

    let inTurn = !this.opts.replyTo;
    for (const n of this.activeEntries()) {
      if (n.opensTurn) inTurn = n.uuid === this.opts.replyTo;
      if (n.ts !== null) {
        if (createdAt === null || n.ts < createdAt) createdAt = n.ts;
        if (lastMessageAt === null || n.ts > lastMessageAt) lastMessageAt = n.ts;
      }
      if (n.userPrompt !== null) {
        userMessages++;
        if (firstPrompt === null) firstPrompt = n.userPrompt;
        else lastPrompt = n.userPrompt;
      }
      if (n.toolIds) {
        for (const id of n.toolIds) seenTools.add(id);
      }
      if (n.anonTools) anonTools += n.anonTools;
      if (inTurn && n.replyText !== null) lastReply = n.replyText;
      if (inTurn && n.replyFull !== undefined) lastReplyFull = n.replyFull;
      if (n.model !== null) model = n.model;
      if (n.branch !== undefined) branch = n.branch;
      if (n.compactBoundary) contextTokens = null;
      else if (n.contextTokens !== undefined) contextTokens = n.contextTokens;
    }

    return {
      createdAt,
      lastMessageAt,
      userMessages,
      toolCalls: seenTools.size + anonTools,
      firstPrompt,
      lastPrompt,
      lastReply,
      ...(this.opts.fullReply ? { lastReplyFull } : {}),
      model,
      branch,
      contextTokens,
    };
  }
}

/** 统计一批行的会话详情（测试 / 小文件用）。 */
export function scanDetail(lines: string[], opts?: DetailOptions): SessionDetail {
  const s = new DetailScan(opts);
  for (const l of lines) s.push(l);
  return s.result();
}
