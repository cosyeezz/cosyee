// Pi（`pi --mode rpc`）委派后端逐次请求用量适配器。
//
// 口径：
// - 事件来源：每条助手消息结束（message_end，role = assistant）带这次模型请求的 usage，一次请求一条。
// - Pi 已把各家口径归一：usage.input = 未缓存输入，cacheRead = 读缓存，cacheWrite = 写缓存，output = 输出（含推理），
//   reasoning = 推理 token（部分提供方才有，已含在 output 里，只用于账本展示）。
//   input + read + create <= 0 时跳过（中断 / 出错前没发出请求）。
// - model 取消息里的 model（不带提供方前缀，价格表按它匹配）；窗口取 get_state 报的 contextWindow，没有时按 contextWindowOf(model) 推算。
// - tools 归属：这条助手消息里发起的工具调用（content 里的 toolCall.id，与 tool_execution_* 的 toolCallId 一致）。
// - id 规则：`pi:${sessionId}:${responseId || runKey:seq}`，同一会话跨续聊唯一。
import { type CachePoint, resolveContextWindow } from '@cosyee/shared';
import type { UsageAdapter } from './index.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

let runSeq = 0;

export interface PiUsageAdapterOptions {
  sessionId: string;
  model?: string | null;
  contextWindow?: number | null;
}

export class PiUsageAdapter implements UsageAdapter {
  private readonly sessionId: string;
  private readonly runKey: string;
  private model: string | null;
  private ctxWindow: number | null;
  private seq = 0;
  private readonly reasoningById = new Map<string, number>();
  private readonly seen = new Set<string>();

  constructor(o: PiUsageAdapterOptions) {
    this.sessionId = o.sessionId;
    this.runKey = `${Date.now().toString(36)}-${(++runSeq).toString(36)}`;
    this.model = o.model ?? null;
    this.ctxWindow = o.contextWindow && o.contextWindow > 0 ? o.contextWindow : null;
  }

  setModel(model: string | null | undefined, contextWindow?: number | null): void {
    if (model) this.model = model;
    if (contextWindow && contextWindow > 0) this.ctxWindow = contextWindow;
  }

  window(): number | null {
    return resolveContextWindow({ measured: this.ctxWindow, model: this.model }).tokens;
  }

  /** 指定用量点的推理 token（已含在 output 中） */
  reasoningOf(id: string): number {
    return this.reasoningById.get(id) ?? 0;
  }

  push(raw: unknown): CachePoint[] {
    if (!isObj(raw) || raw.type !== 'message_end') return [];
    const m = isObj(raw.message) ? raw.message : null;
    if (!m || m.role !== 'assistant' || !isObj(m.usage)) return [];
    const u = m.usage;
    const input = num(u.input);
    const read = num(u.cacheRead);
    const create = num(u.cacheWrite);
    const total = input + read + create;
    if (total <= 0) return [];
    const output = num(u.output);
    const reasoning = num(u.reasoning);
    const responseId = typeof m.responseId === 'string' && m.responseId ? m.responseId : null;
    const id = `pi:${this.sessionId}:${responseId ?? `${this.runKey}:${++this.seq}`}`;
    if (this.seen.has(id)) return [];
    this.seen.add(id);
    const model = typeof m.model === 'string' && m.model ? m.model : this.model;
    if (model) this.model = model;
    const tools = Array.isArray(m.content)
      ? m.content.filter((c): c is Obj => isObj(c) && c.type === 'toolCall' && typeof c.id === 'string' && !!c.id).map((c) => c.id as string)
      : [];
    this.reasoningById.set(id, reasoning);
    return [{
      id,
      turn: 0,
      input,
      create,
      read,
      rate: (read / total) * 100,
      output,
      at: Date.now(),
      ...(tools.length ? { tools } : {}),
      ...(model ? { model } : {}),
    }];
  }
}
