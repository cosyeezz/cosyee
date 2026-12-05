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
// - 积分（2026-12 口径，实测只覆盖免费模型 hy4flash-free）：CodeBuddy 按积分计费，模型都不在美元价格表里。
//   实测免费模型的用量帧 _meta.usage 带 credit: 0 / original_credit: 0.22（原价，免费所以实收 0），顶层没有 cost；
//   按 CLI 源码（AcpUsagePublisher），有计费时 usage_update 带顶层 cost: { amount: 本次积分, currency: "" }，
//   WorkBuddy 桌面端也把 usage.credit / credits 当作 cost.amount。付费模型的 cost 具体落在哪一帧未实测，所以都兼容：
//   · 用量帧自带 cost.amount 或 _meta.usage.credit(s)（> 0 才记；original_credit 是原价不计）→ 记在该请求点的 credits；
//   · 只有 cost、没有 _meta.usage 的帧（生图/音频等工具、team 成员的积分）→ 并入「上一个请求点」重发（同 id 覆盖，
//     账本按 id 取 credits 较大值），不新增请求数；还没有请求点时才生成独立的零 token 点 `codebuddy:${sessionId}:credit:${key}`；
//   · 同一帧 key（messageId，缺则 requestId）重发是覆盖不是累加；没有任何 key 的帧只能累加。
//   credits 不折美元（costUsd 恒 0），展示层按 CODEBUDDY_CNY_PER_CREDIT 折人民币。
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
  | { sessionUpdate: 'usage_update'; used?: number; size?: number; cost?: { amount?: number; currency?: string }; _meta?: unknown }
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
  /** 已发出的点（积分晚到时并入后重发） */
  private readonly pointsById = new Map<string, CachePoint>();
  /** 点 id → (积分帧 key → 积分)；同 key 覆盖 */
  private readonly creditsById = new Map<string, Map<string, number>>();
  private lastPointId: string | null = null;
  private creditSeq = 0;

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
    const strOf = (...vs: unknown[]): string => {
      for (const v of vs) if (typeof v === 'string' && v) return v;
      return '';
    };
    const messageId = strOf(meta?.['codebuddy.ai/messageId']);
    const topCost = isObj(raw.cost) ? num(raw.cost.amount) : 0;
    // quota 不依赖 messageId：有就回调，空 / null 忽略
    if (this.onQuota && usage) {
      const q = parseCodeBuddyQuota(usage.quota);
      if (q) {
        try {
          this.onQuota(q);
        } catch { /* 记录出错不影响用量 */ }
      }
    }
    if (!usage || !messageId) {
      // 只有积分、没有请求用量的帧（工具 / team 成员）
      return topCost > 0 ? this.pushCreditOnly(topCost, strOf(meta?.['codebuddy.ai/messageId'], meta?.messageId, meta?.['codebuddy.ai/requestId'], meta?.requestId)) : [];
    }

    const prompt = num(usage.prompt_tokens);
    const ptd = isObj(usage.prompt_tokens_details) ? usage.prompt_tokens_details : {};
    const ctd = isObj(usage.completion_tokens_details) ? usage.completion_tokens_details : {};
    const read = Math.min(prompt, Math.max(num(ptd.cached_tokens), num(usage.prompt_cache_hit_tokens), num(usage.cache_read_input_tokens)));
    const create = Math.max(num(usage.prompt_cache_write_tokens), num(usage.cache_creation_input_tokens));
    const input = Math.max(0, prompt - read - create);
    const total = input + create + read;
    const credit = topCost || Math.max(num(usage.credit), num(usage.credits));
    if (total <= 0) return credit > 0 ? this.pushCreditOnly(credit, messageId) : [];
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
    if (credit > 0) this.setCredit(id, messageId, credit);
    const credits = this.creditsOf(id);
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
      ...(credits > 0 ? { credits } : {}),
    };
    this.pointsById.set(id, point);
    this.lastPointId = id;
    return [point];
  }

  private setCredit(id: string, key: string, amount: number): void {
    let m = this.creditsById.get(id);
    if (!m) this.creditsById.set(id, (m = new Map()));
    m.set(key, amount);
  }

  private creditsOf(id: string): number {
    let sum = 0;
    for (const v of this.creditsById.get(id)?.values() ?? []) sum += v;
    return Math.round(sum * 1e6) / 1e6;
  }

  /** 没有请求 token 的积分帧：并入已有请求点重发；没有可并入的点时生成独立零 token 点 */
  private pushCreditOnly(amount: number, key: string): CachePoint[] {
    const k = key || `seq${++this.creditSeq}`;
    // key 正好是某个已发请求点的 messageId：覆盖那个点自己的积分
    const own = key ? `codebuddy:${this.sessionId}:${key}` : '';
    const targetId = own && this.pointsById.has(own) ? own : this.lastPointId;
    if (targetId) {
      const old = this.pointsById.get(targetId)!;
      this.setCredit(targetId, k, amount);
      const point: CachePoint = { ...old, credits: this.creditsOf(targetId) };
      this.pointsById.set(targetId, point);
      return [point];
    }
    const id = `codebuddy:${this.sessionId}:credit:${k}`;
    this.setCredit(id, k, amount);
    const point: CachePoint = {
      id,
      turn: 0,
      input: 0,
      create: 0,
      read: 0,
      rate: 0,
      output: 0,
      at: Date.now(),
      credits: this.creditsOf(id),
      ...(this.model ? { model: this.model } : {}),
    };
    this.pointsById.set(id, point);
    return [point];
  }
}
