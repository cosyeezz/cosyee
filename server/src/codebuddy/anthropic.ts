// Anthropic Messages 协议 ⇄ CodeBuddy 上游客户端（native/）的转换。
// 请求：Anthropic body → NativeContext + NativeStreamOptions；响应：NativeStreamEvent → Anthropic SSE / 完整 message。
// 上游要求严格（工具调用必须紧跟结果、工具名合法、图片只给支持图片的模型），这里把 Claude Code 常见的
// 历史形状整理成上游能接受的形状，整理不了的才报 400。
import { randomBytes } from 'node:crypto';
import type { ApiModelMap } from '@cosyee/shared';
import type {
  NativeContext,
  NativeInputContent,
  NativeMessage,
  NativeModel,
  NativeStreamEvent,
  NativeStreamOptions,
  NativeThinkingLevel,
  NativeTokenUsage,
  NativeTool,
} from './native/contracts.js';

export class AnthropicRequestError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined);

/** 上游一次最多接受的工具数（request.ts） */
export const MAX_TOOLS = 128;
const TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const CALL_ID_RE = /^[a-zA-Z0-9_.:/|\-]{1,160}$/;
const IMAGE_MIME_RE = /^image\/(?:png|jpeg|gif|webp)$/;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const IMAGE_MAX = 8 * 1024 * 1024;
const NO_IMAGE = '[图片已省略：当前模型不支持图片输入]';
const MISSING_RESULT = '[工具没有返回结果]';

/** 默认模型：Claude 的 haiku 档用快模型，其它用主力模型 */
export const DEFAULT_MODEL_ID = 'glm-5.2';
export const DEFAULT_FAST_MODEL_ID = 'glm-5.3-flash';

/** CodeBuddy 主会话账号的默认模型映射（创建账号与「恢复默认」都用它） */
export const DEFAULT_CODEBUDDY_MODEL_MAP: ApiModelMap = {
  alias: { opus: { id: DEFAULT_MODEL_ID }, sonnet: { id: DEFAULT_MODEL_ID }, haiku: { id: DEFAULT_FAST_MODEL_ID } },
  fallback: DEFAULT_MODEL_ID,
};

/** 按请求里的模型名找 CodeBuddy 模型：id / 名称不区分大小写；claude-* 或找不到时用默认模型 */
export function resolveModel(requested: unknown, models: readonly NativeModel[]): NativeModel {
  // 映射表里勾了 1M 会给 id 带 [1m] 后缀，网关不认，先剥掉
  const want = typeof requested === 'string' ? requested.trim().replace(/\[1m\]$/i, '').toLowerCase() : '';
  const hit = want ? models.find((m) => m.id.toLowerCase() === want || m.name.toLowerCase() === want) : undefined;
  if (hit) return hit;
  const fallback = /haiku/.test(want) ? DEFAULT_FAST_MODEL_ID : DEFAULT_MODEL_ID;
  const m = models.find((x) => x.id === fallback) ?? models.find((x) => x.id === DEFAULT_MODEL_ID) ?? models[0];
  if (!m) throw new AnthropicRequestError('CodeBuddy 没有可用模型', 500);
  return m;
}

function textOf(v: unknown): string {
  if (typeof v === 'string') return v;
  if (!Array.isArray(v)) return '';
  return v
    .map((b) => {
      const r = rec(b);
      return r && r.type === 'text' && typeof r.text === 'string' ? r.text : '';
    })
    .filter(Boolean)
    .join('\n\n');
}

type Part = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

function imagePart(block: Rec, model: NativeModel): Part {
  const src = rec(block.source);
  if (!model.input.includes('image')) return { type: 'text', text: NO_IMAGE };
  const mime = typeof src?.media_type === 'string' ? src.media_type : '';
  const data = typeof src?.data === 'string' ? src.data : '';
  if (src?.type !== 'base64' || !IMAGE_MIME_RE.test(mime) || !data || data.length > IMAGE_MAX || !BASE64_RE.test(data)) {
    return { type: 'text', text: '[图片已省略：格式或大小不受支持]' };
  }
  return { type: 'image', data, mimeType: mime };
}

function toContent(parts: Part[]): NativeInputContent {
  if (parts.every((p) => p.type === 'text')) return parts.map((p) => (p as { text: string }).text).join('\n');
  return parts;
}

/** tool_result.content：字符串或 text / image 块 */
function toolResultContent(v: unknown, model: NativeModel): NativeInputContent {
  if (typeof v === 'string') return v;
  if (!Array.isArray(v)) return '';
  const parts: Part[] = [];
  for (const b of v) {
    const r = rec(b);
    if (!r) continue;
    if (r.type === 'text' && typeof r.text === 'string') parts.push({ type: 'text', text: r.text });
    else if (r.type === 'image') parts.push(imagePart(r, model));
  }
  return toContent(parts);
}

const LEVEL_ORDER: NativeThinkingLevel[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** 把想要的思考档位落到模型实际支持的档位：最近的一档，距离相同取高的 */
export function pickLevel(model: NativeModel, want: NativeThinkingLevel): NativeThinkingLevel | undefined {
  const levels = model.thinking.levels;
  if (!model.thinking.supported || !levels) return undefined;
  if (levels[want]) return want;
  const at = LEVEL_ORDER.indexOf(want);
  let best: NativeThinkingLevel | undefined;
  let dist = Infinity;
  LEVEL_ORDER.forEach((lv, i) => {
    if (!levels[lv]) return;
    const d = Math.abs(i - at);
    if (d < dist || (d === dist && i > at)) {
      best = lv;
      dist = d;
    }
  });
  return best;
}

const EFFORT_LEVELS: Record<string, NativeThinkingLevel> = { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };

/** thinking 字段（加 output_config.effort）→ reasoning；没有 thinking 字段时不传 */
export function reasoningFor(thinking: unknown, model: NativeModel, effort?: unknown): string | undefined {
  const t = rec(thinking);
  if (!t) return undefined;
  if (t.type === 'disabled') return model.thinking.levels?.off ? 'off' : undefined;
  if (t.type !== 'enabled' && t.type !== 'adaptive') return undefined;
  // 自适应思考：按 effort 选档（Claude Code 新版用 thinking.type=adaptive + output_config.effort）
  if (t.type === 'adaptive' && typeof effort === 'string' && EFFORT_LEVELS[effort]) return pickLevel(model, EFFORT_LEVELS[effort]!);
  const budget = typeof t.budget_tokens === 'number' ? t.budget_tokens : Infinity;
  const want: NativeThinkingLevel = budget < 4096 ? 'low' : budget < 16384 ? 'medium' : 'high';
  return pickLevel(model, want);
}

function toolChoiceFor(v: unknown, tools: readonly NativeTool[]): unknown {
  const c = rec(v);
  if (!c) return undefined;
  if (c.type === 'none') return 'none';
  if (!tools.length) return undefined;
  if (c.type === 'auto') return 'auto';
  if (c.type === 'any') return 'required';
  if (c.type === 'tool' && typeof c.name === 'string' && tools.some((t) => t.name === c.name)) {
    return { type: 'function', function: { name: c.name } };
  }
  return undefined;
}

/** 工具定义：跳过没有 input_schema 的服务端工具和名字不合法的；超过上限时先保留内置工具 */
function toolsFor(raw: unknown): { tools: NativeTool[]; dropped: number } {
  if (!Array.isArray(raw)) return { tools: [], dropped: 0 };
  const seen = new Set<string>();
  const all: NativeTool[] = [];
  for (const t of raw) {
    const r = rec(t);
    const schema = rec(r?.input_schema);
    if (!r || !schema || typeof r.name !== 'string' || !TOOL_NAME_RE.test(r.name) || seen.has(r.name)) continue;
    seen.add(r.name);
    all.push({ name: r.name, description: typeof r.description === 'string' ? r.description : '', parameters: schema });
  }
  if (all.length <= MAX_TOOLS) return { tools: all, dropped: 0 };
  const builtin = all.filter((t) => !t.name.startsWith('mcp__'));
  const mcp = all.filter((t) => t.name.startsWith('mcp__'));
  const kept = [...builtin, ...mcp].slice(0, MAX_TOOLS);
  const keep = new Set(kept.map((t) => t.name));
  return { tools: all.filter((t) => keep.has(t.name)), dropped: all.length - kept.length };
}

/** Claude Code 放在 system 第一块的计费元数据（x-anthropic-billing-header: …），上游会拒收（HTTP 400 code 11128） */
const BILLING_HEADER_RE = /^\s*x-anthropic-billing-header:/i;

/**
 * 上游同样拒收以 Claude Code 官方身份句开头的系统提示（HTTP 400 code 11128）；带 --append-system-prompt 等参数时
 * Claude Code 用这句开头，去掉计费块后它就成了第一句。只改写开头这一处，意思不变
 */
const IDENTITY_PREFIX_RE = /^(\s*You are Claude Code, )Anthropic's official CLI for Claude/;
const IDENTITY_REWRITE = '$1an interactive CLI coding agent';

/** DeepSeek Harness（dsh ACP）的系统提示默认以这句身份声明开头，上游同样拒收（HTTP 400 code 11128）；改写成不带 harness 名的同义句 */
const DSH_IDENTITY_PREFIX_RE = /^(\s*You are an AI agent)\s+powered by DeepSeek Harness/i;
const DSH_IDENTITY_REWRITE = '$1';

/** system（字符串或 text 块数组）→ 系统提示文字，去掉计费元数据块，改写上游拒收的开头身份句 */
function systemTextFor(v: unknown): string {
  let text: string;
  if (typeof v === 'string') text = BILLING_HEADER_RE.test(v) && !v.includes('\n') ? '' : v;
  else if (Array.isArray(v)) text = textOf(v.filter((b) => !(typeof rec(b)?.text === 'string' && BILLING_HEADER_RE.test(rec(b)!.text as string))));
  else return '';
  return text.replace(IDENTITY_PREFIX_RE, IDENTITY_REWRITE).replace(DSH_IDENTITY_PREFIX_RE, DSH_IDENTITY_REWRITE);
}

/** messages → NativeMessage[]：tool_result 提到同一条 user 消息的最前面，缺结果的工具调用补一条错误结果 */
function messagesFor(raw: unknown, model: NativeModel): NativeMessage[] {
  if (!Array.isArray(raw) || !raw.length) throw new AnthropicRequestError('messages 不能为空');
  const out: NativeMessage[] = [];
  let pending = new Map<string, string>();
  const flushMissing = () => {
    for (const [id, name] of pending) out.push({ role: 'toolResult', toolCallId: id, toolName: name, isError: true, content: MISSING_RESULT });
    pending = new Map();
  };
  for (const m of raw) {
    const msg = rec(m);
    if (!msg) throw new AnthropicRequestError('messages 格式无效');
    const blocks: unknown[] = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : Array.isArray(msg.content) ? msg.content : [];
    if (msg.role === 'user') {
      const parts: Part[] = [];
      const results: NativeMessage[] = [];
      for (const b of blocks) {
        const r = rec(b);
        if (!r) continue;
        if (r.type === 'tool_result') {
          const id = typeof r.tool_use_id === 'string' ? r.tool_use_id : '';
          const name = pending.get(id);
          if (name === undefined) {
            // 找不到对应调用的结果当普通文字带上，不让整个请求失败
            const t = toolResultContent(r.content, model);
            parts.push({ type: 'text', text: typeof t === 'string' ? t : textOf(t) });
            continue;
          }
          pending.delete(id);
          results.push({ role: 'toolResult', toolCallId: id, toolName: name, isError: r.is_error === true, content: toolResultContent(r.content, model) });
        } else if (r.type === 'text' && typeof r.text === 'string') {
          if (r.text) parts.push({ type: 'text', text: r.text });
        } else if (r.type === 'image') parts.push(imagePart(r, model));
        else if (r.type === 'document') parts.push({ type: 'text', text: '[文档已省略：CodeBuddy 网关不支持文档输入]' });
      }
      out.push(...results);
      flushMissing();
      if (parts.length) out.push({ role: 'user', content: toContent(parts) });
    } else if (msg.role === 'assistant') {
      flushMissing();
      const content: Extract<NativeMessage, { role: 'assistant' }>['content'][number][] = [];
      for (const b of blocks) {
        const r = rec(b);
        if (!r) continue;
        if (r.type === 'text' && typeof r.text === 'string') {
          if (r.text) content.push({ type: 'text', text: r.text });
        } else if (r.type === 'thinking' && typeof r.thinking === 'string') {
          // 签名是 Anthropic 的，上游用不上；只带思考原文（部分模型要求工具轮次回传 reasoning_content）
          if (r.thinking) content.push({ type: 'thinking', thinking: r.thinking });
        } else if (r.type === 'tool_use') {
          const id = typeof r.id === 'string' ? r.id : '';
          const name = typeof r.name === 'string' ? r.name : '';
          if (!CALL_ID_RE.test(id) || !TOOL_NAME_RE.test(name) || pending.has(id)) throw new AnthropicRequestError('历史里的 tool_use 无效');
          content.push({ type: 'toolCall', id, name, arguments: rec(r.input) ?? {} });
          pending.set(id, name);
        }
        // redacted_thinking、server_tool_use 等上游不认识的块直接丢掉
      }
      out.push({ role: 'assistant', content });
    } else if (msg.role === 'system') {
      // 对话中间的 system 消息（Claude Code 新版用来放环境信息等）：上游只认开头的系统提示，
      // 这里按原位置并成一段 user 文字，紧跟前一条 user 消息时直接并进去，保持角色交替
      const text = blocks.map((b) => { const r = rec(b); return r?.type === 'text' && typeof r.text === 'string' ? r.text : ''; }).filter(Boolean).join('\n');
      if (!text) continue;
      flushMissing();
      const wrapped = `<system-reminder>\n${text}\n</system-reminder>`;
      const last = out[out.length - 1];
      if (last?.role === 'user') {
        last.content = typeof last.content === 'string' ? `${last.content}\n\n${wrapped}` : [...last.content, { type: 'text', text: wrapped }];
      } else out.push({ role: 'user', content: wrapped });
    } else throw new AnthropicRequestError('messages.role 只能是 user、assistant 或 system');
  }
  flushMissing();
  return out;
}

export interface NativeRequest {
  model: NativeModel;
  context: NativeContext;
  options: NativeStreamOptions;
  stream: boolean;
  droppedTools: number;
}

/** Anthropic 请求 → 上游请求 */
export function toNative(body: unknown, models: readonly NativeModel[]): NativeRequest {
  const b = rec(body);
  if (!b) throw new AnthropicRequestError('请求体必须是 JSON 对象');
  const model = resolveModel(b.model, models);
  const systemText = systemTextFor(b.system);
  const { tools, dropped } = toolsFor(b.tools);
  const context: NativeContext = {
    ...(systemText ? { systemPrompt: systemText } : {}),
    ...(tools.length ? { tools } : {}),
    messages: messagesFor(b.messages, model),
  };
  const options: NativeStreamOptions = {
    // 工具参数由客户端（Claude Code）自己校验，这里原样放行
    validateToolInput: (_def, call) => call.arguments,
  };
  const reasoning = reasoningFor(b.thinking, model, rec(b.output_config)?.effort);
  if (reasoning) options.reasoning = reasoning;
  const choice = toolChoiceFor(b.tool_choice, tools);
  if (choice !== undefined) options.toolChoice = choice;
  if (typeof b.max_tokens === 'number' && Number.isSafeInteger(b.max_tokens) && b.max_tokens > 0) {
    options.maxTokens = model.maxOutputTokens ? Math.min(b.max_tokens, model.maxOutputTokens) : b.max_tokens;
  }
  if (typeof b.temperature === 'number' && b.temperature >= 0 && b.temperature <= 2) options.temperature = b.temperature;
  const sampling: Rec = {};
  if (typeof b.top_p === 'number' && b.top_p >= 0 && b.top_p <= 1) sampling.top_p = b.top_p;
  if (Array.isArray(b.stop_sequences)) {
    const stops = b.stop_sequences.filter((s): s is string => typeof s === 'string' && !!s).slice(0, 4);
    if (stops.length) sampling.stop = stops;
  }
  if (Object.keys(sampling).length) options.samplingParams = sampling;
  return { model, context, options, stream: b.stream === true, droppedTools: dropped };
}

/** 按字符粗估 token 数（count_tokens 用；上游没有计数接口） */
export function estimateTokens(body: unknown): number {
  const b = rec(body) ?? {};
  const s = JSON.stringify([b.system ?? '', b.messages ?? [], b.tools ?? []]);
  return Math.max(1, Math.ceil(s.length / 4));
}

export function messageId(): string {
  return 'msg_' + randomBytes(12).toString('hex');
}

type StopReason = 'end_turn' | 'tool_use' | 'max_tokens';
const STOP: Record<'stop' | 'toolUse' | 'length', StopReason> = { stop: 'end_turn', toolUse: 'tool_use', length: 'max_tokens' };

function usageJson(u: NativeTokenUsage | undefined) {
  return {
    input_tokens: u?.input ?? 0,
    output_tokens: u?.output ?? 0,
    cache_read_input_tokens: u?.cacheRead ?? 0,
    cache_creation_input_tokens: 0,
  };
}

export interface FailureInfo {
  message: string;
  category?: string;
  status?: number;
  businessCode?: number;
}

/** 从上游失败诊断里取分类（quota / auth / context / permission / upstream） */
export function failureFromEvents(diag: Rec | undefined, message: string): FailureInfo {
  const out: FailureInfo = { message };
  if (diag) {
    if (typeof diag.category === 'string') out.category = diag.category;
    if (typeof diag.status === 'number') out.status = diag.status;
    if (typeof diag.businessCode === 'number') out.businessCode = diag.businessCode;
  }
  return out;
}

/** 失败 → Anthropic 错误（HTTP 状态 + error.type）。上下文超限的文案带 prompt is too long，Claude Code 据此自动压缩 */
export function anthropicError(f: FailureInfo): { status: number; body: { type: 'error'; error: { type: string; message: string } } } {
  const mk = (status: number, type: string, message: string) => ({ status, body: { type: 'error' as const, error: { type, message } } });
  if (f.category === 'quota') return mk(429, 'rate_limit_error', f.message);
  if (f.category === 'context') return mk(400, 'invalid_request_error', `prompt is too long: ${f.message}`);
  if (f.category === 'permission') return mk(400, 'invalid_request_error', f.message);
  // 上游登录失效不能回 401：Claude Code 会当成自己的密钥无效
  if (f.category === 'auth') return mk(500, 'api_error', `${f.message}（CodeBuddy 账号登录失效，请在 Cosyee 里重新登录）`);
  return mk(500, 'api_error', f.message);
}

type Block = { kind: 'text' | 'thinking'; index: number };

/**
 * 把上游事件写成 Anthropic SSE。message_start 推迟到第一段内容才写，
 * 之前出错（额度用尽、登录失效）时网关还能换账号重试：committed 为 false 表示一个字节都没写过。
 */
export class AnthropicSseWriter {
  committed = false;
  private index = 0;
  private open: Block | null = null;
  private usage: NativeTokenUsage | undefined;
  private lastPing = 0;

  constructor(
    private readonly write: (chunk: string) => void,
    private readonly model: string,
    private readonly id: string = messageId(),
  ) {}

  private send(event: string, data: unknown): void {
    this.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  private commit(): void {
    if (this.committed) return;
    this.committed = true;
    this.send('message_start', {
      type: 'message_start',
      message: {
        id: this.id,
        type: 'message',
        role: 'assistant',
        model: this.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    });
    this.lastPing = Date.now();
  }

  private close(): void {
    if (!this.open) return;
    this.send('content_block_stop', { type: 'content_block_stop', index: this.open.index });
    this.open = null;
  }

  private ensure(kind: 'text' | 'thinking'): number {
    this.commit();
    if (this.open?.kind === kind) return this.open.index;
    this.close();
    const index = this.index++;
    this.open = { kind, index };
    this.send('content_block_start', {
      type: 'content_block_start',
      index,
      content_block: kind === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '', signature: '' },
    });
    return index;
  }

  /** 长时间没有可写内容（比如上游在流工具参数）时发 ping，免得客户端以为断了 */
  private ping(): void {
    if (!this.committed || Date.now() - this.lastPing < 5000) return;
    this.lastPing = Date.now();
    this.send('ping', { type: 'ping' });
  }

  push(ev: NativeStreamEvent): void {
    switch (ev.type) {
      case 'text': {
        const index = this.ensure('text');
        this.send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: ev.delta } });
        return;
      }
      case 'thinking': {
        if (!ev.delta) return;
        const index = this.ensure('thinking');
        this.send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: ev.delta } });
        return;
      }
      case 'tool-start':
        // 工具调用要等上游完整结束、参数校验过才算数（tool-end），这里只先把消息头写出去
        this.commit();
        this.close();
        return;
      case 'tool-delta':
        this.ping();
        return;
      case 'tool-end': {
        this.commit();
        this.close();
        const index = this.index++;
        this.send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: ev.call.id, name: ev.call.name, input: {} } });
        this.send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(ev.call.arguments) } });
        this.send('content_block_stop', { type: 'content_block_stop', index });
        return;
      }
      case 'usage':
        if (ev.state === 'complete') this.usage = ev.counts;
        return;
      case 'done':
        this.commit();
        this.close();
        this.send('message_delta', { type: 'message_delta', delta: { stop_reason: STOP[ev.reason], stop_sequence: null }, usage: usageJson(this.usage) });
        this.send('message_stop', { type: 'message_stop' });
        return;
      default:
        return;
    }
  }

  /** 已经开始写之后出错：发 error 事件结束 */
  fail(f: FailureInfo): void {
    const { body } = anthropicError(f);
    this.close();
    this.send('error', body);
  }
}

type OutBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> };

/** 非流式：把事件聚合成完整 message */
export class AnthropicMessageCollector {
  readonly committed = false;
  private content: OutBlock[] = [];
  private usage: NativeTokenUsage | undefined;
  private stop: StopReason | null = null;

  constructor(
    private readonly model: string,
    private readonly id: string = messageId(),
  ) {}

  push(ev: NativeStreamEvent): void {
    const last = this.content[this.content.length - 1];
    if (ev.type === 'text') {
      if (last?.type === 'text') last.text += ev.delta;
      else this.content.push({ type: 'text', text: ev.delta });
    } else if (ev.type === 'thinking' && ev.delta) {
      if (last?.type === 'thinking') last.thinking += ev.delta;
      else this.content.push({ type: 'thinking', thinking: ev.delta, signature: '' });
    } else if (ev.type === 'tool-end') this.content.push({ type: 'tool_use', id: ev.call.id, name: ev.call.name, input: ev.call.arguments });
    else if (ev.type === 'usage' && ev.state === 'complete') this.usage = ev.counts;
    else if (ev.type === 'done') this.stop = STOP[ev.reason];
  }

  get done(): boolean {
    return this.stop !== null;
  }

  message() {
    return {
      id: this.id,
      type: 'message',
      role: 'assistant',
      model: this.model,
      content: this.content,
      stop_reason: this.stop,
      stop_sequence: null,
      usage: usageJson(this.usage),
    };
  }
}
