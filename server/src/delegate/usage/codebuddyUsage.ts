// CodeBuddy Code ACP（codebuddy --acp）委派后端逐次请求用量适配器。
//
// 口径（2.187.0 实测，2026-11-28）：
// - session/update 的 usage_update 有三种：
//   1. 每轮开头 { used: 0, size }，跳过（size 记作窗口）；
//   2. 只带 _meta["codebuddy.ai/requestId"] / usageByCategory、没有 _meta.usage 的上下文估算帧，跳过；
//   3. 每次模型请求结束一条 _meta["codebuddy.ai/messageId"] + _meta.usage（OpenAI 形状）：
//      prompt_tokens（已含缓存命中）、completion_tokens（已含 reasoning）、
//      prompt_tokens_details.cached_tokens / prompt_cache_hit_tokens（缓存读）、completion_tokens_details.reasoning_tokens。
// - 映射：read = cached（取 prompt_tokens_details.cached_tokens 与 prompt_cache_hit_tokens 的较大者，不超过 prompt_tokens），
//   input = prompt_tokens - read，create = prompt_cache_write_tokens / cache_creation_input_tokens（实测恒 0），
//   output = completion_tokens，reasoning = reasoning_tokens（已含在 output 里，账本展示用）。
// - 窗口：usage_update.size（如 960000）。
// - tools 归属：实测该次请求产出的 tool_call 先于它的用量帧到达，所以「上一个用量点之后到本点之间」的 tool_call 归本点。
// - 同一 messageId 可能重复上报：沿用同一个点 id 重发（覆盖）。
// - _meta.usage.quota { model, percent, reset_at } 是该模型的额度使用百分比（CodeBuddy 没有主动查询额度的接口），
//   通过 onQuota 交给账号管理记为「最近一次观测」。
// - id 规则：`codebuddy:${sessionId}:${messageId}`。
import type { CachePoint } from '@cosyee/shared';
import type { UsageAdapter } from './index.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

export interface CodeBuddyQuota {
  /** 计费模型名（不一定等于 modelId，如 hy4flash-free → hy4-flash） */
  model: string;
  /** 已用百分比 0–100 */
  percent: number;
  /** 重置时间（毫秒时间戳）；未知为 null */
  resetAt: number | null;
}

/** 解析 _meta.usage.quota；不合法返回 null */
export function parseCodeBuddyQuota(v: unknown): CodeBuddyQuota | null {
  if (!isObj(v)) return null;
  const model = typeof v.model === 'string' ? v.model.trim().slice(0, 80) : '';
  const p = typeof v.percent === 'number' ? v.percent : typeof v.percent === 'string' ? Number(v.percent) : NaN;
  if (!model || !Number.isFinite(p)) return null;
  const r = typeof v.reset_at === 'number' ? v.reset_at : typeof v.reset_at === 'string' ? Number(v.reset_at) : NaN;
  // 秒级时间戳转毫秒
  const resetAt = Number.isFinite(r) && r > 0 ? (r < 1e12 ? r * 1000 : r) : null;
  return { model, percent: Math.max(0, Math.min(100, p)), resetAt };
}

export interface CodeBuddyUsageAdapterOptions {
  sessionId: string;
  model?: string | null;
  /** 观测到额度百分比时回调 */
  onQuota?: (q: CodeBuddyQuota) => void;
}

export type CodeBuddyUsageInput =
  | { sessionUpdate: 'usage_update'; used?: number; size?: number; _meta?: unknown }
  | { sessionUpdate: 'tool_call'; toolCallId?: string };

export class CodeBuddyUsageAdapter implements UsageAdapter {
  private readonly sessionId: string;
  private readonly model: string | null;
  private readonly onQuota?: (q: CodeBuddyQuota) => void;
  private ctxWindow: number | null = null;
  private readonly seenTools = new Set<string>();
  private pendingTools: string[] = [];
  private readonly toolsById = new Map<string, string[]>();
  private readonly reasoningById = new Map<string, number>();

  constructor(opts: CodeBuddyUsageAdapterOptions) {
    this.sessionId = opts.sessionId;
    this.model = opts.model && !opts.model.startsWith('<') ? opts.model : null;
    this.onQuota = opts.onQuota;
  }

  window(): number | null {
    return this.ctxWindow;
  }

  reasoningOf(id: string): number {
    return this.reasoningById.get(id) ?? 0;
  }

  push(raw: unknown): CachePoint[] {
    if (!isObj(raw)) return [];
    if (raw.sessionUpdate === 'tool_call') {
      const cid = typeof raw.toolCallId === 'string' ? raw.toolCallId : '';
      if (cid && !this.seenTools.has(cid)) {
        this.seenTools.add(cid);
        this.pendingTools.push(cid);
      }
      return [];
    }
    if (raw.sessionUpdate !== 'usage_update') return [];
    const size = num(raw.size);
    if (size) this.ctxWindow = size;
    const meta = isObj(raw._meta) ? raw._meta : null;
    const usage = meta && isObj(meta.usage) ? meta.usage : null;
    const messageId = meta && typeof meta['codebuddy.ai/messageId'] === 'string' ? (meta['codebuddy.ai/messageId'] as string) : '';
    if (!usage || !messageId) return [];

    if (this.onQuota) {
      const q = parseCodeBuddyQuota(usage.quota);
      if (q) {
        try {
          this.onQuota(q);
        } catch { /* 记录出错不影响用量 */ }
      }
    }

    const prompt = num(usage.prompt_tokens);
    const ptd = isObj(usage.prompt_tokens_details) ? usage.prompt_tokens_details : {};
    const ctd = isObj(usage.completion_tokens_details) ? usage.completion_tokens_details : {};
    const read = Math.min(prompt, Math.max(num(ptd.cached_tokens), num(usage.prompt_cache_hit_tokens), num(usage.cache_read_input_tokens)));
    const create = Math.max(num(usage.prompt_cache_write_tokens), num(usage.cache_creation_input_tokens));
    const input = Math.max(0, prompt - read - create);
    const total = input + create + read;
    if (total <= 0) return [];
    const output = num(usage.completion_tokens);
    const reasoning = Math.min(output || Infinity, Math.max(num(ctd.reasoning_tokens), num(usage.completion_thinking_tokens)));

    const id = `codebuddy:${this.sessionId}:${messageId}`;
    let tools = this.toolsById.get(id);
    if (this.pendingTools.length) {
      tools = [...(tools ?? []), ...this.pendingTools];
      this.pendingTools = [];
      this.toolsById.set(id, tools);
    }
    this.reasoningById.set(id, reasoning);
    const point: CachePoint = {
      id,
      turn: 0,
      input,
      create,
      read,
      rate: (read / total) * 100,
      output,
      at: Date.now(),
      ...(tools?.length ? { tools } : {}),
      ...(this.model ? { model: this.model } : {}),
    };
    return [point];
  }
}
