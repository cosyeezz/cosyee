// Kiro CLI（kiro-cli acp，v3 引擎）委派后端用量适配器。
//
// 口径（3.7.1 实测，2026-11-29）：
// - Kiro 不报 token，只报 credits。每轮结束（在 session/prompt 返回之前）一条
//   session/update { sessionUpdate: 'session_info_update', _meta.kiro: { kind: 'turn_completion',
//   promptTurnSummaries: [{ unit: 'credit', usage: 0.0474 }], status: 'success' | 'aborted', turnId, executionId, requestIds } }。
//   被取消的轮 promptTurnSummaries 为空（不计费）。
// - 上下文：_meta.kiro.kind = 'context_usage'，usagePercentage（0–100），有时带 breakdown（各类 tokens / percent，percent 四舍五入到 0.1~0.5）。
//   窗口没有直接给：从 breakdown 里 tokens 较大的项按 tokens ÷ percent 推算，再贴到最近的常见窗口（实测约 1M）。
// - session/load 会回放历史里的旧 turn_completion：新引擎 ACP 驱动只在发出 prompt 后才转发，回放不会进来；
//   这里再按 turnId 去重兜底。
// - 点：id = `kirocli:${sessionId}:${turnId}`，token 字段全为 0，credits = 本轮合计，
//   contextTokens = 按 usagePercentage × 窗口估算的上下文占用（只给上下文展示，不计费）。
import type { CachePoint } from '@cosyee/shared';
import type { UsageAdapter } from './index.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/** 常见上下文窗口；推算值贴到对数距离最近的一个 */
const KNOWN_WINDOWS = [128_000, 200_000, 256_000, 400_000, 1_000_000, 2_000_000];
/** 推算不出时的默认窗口（3.7.1 实测 auto / Sonnet 4.5 约 1M） */
export const KIROCLI_DEFAULT_WINDOW = 1_000_000;

/** 从 context_usage 的 breakdown 推算窗口；推算不出返回 null */
export function kiroWindowFromBreakdown(breakdown: unknown): number | null {
  if (!isObj(breakdown)) return null;
  let best: { tokens: number; percent: number } | null = null;
  for (const v of Object.values(breakdown)) {
    if (!isObj(v)) continue;
    const tokens = num(v.tokens);
    const percent = num(v.percent);
    // 百分比只保留一位小数：token 太少的项误差太大
    if (tokens < 2_000 || percent < 0.2) continue;
    if (!best || tokens > best.tokens) best = { tokens, percent };
  }
  if (!best) return null;
  const est = best.tokens / (best.percent / 100);
  let pick = KNOWN_WINDOWS[0]!;
  for (const w of KNOWN_WINDOWS) if (Math.abs(Math.log(w / est)) < Math.abs(Math.log(pick / est))) pick = w;
  return pick;
}

/** turn_completion 里本轮消耗的 credits 合计；没有计费项返回 0 */
export function kiroTurnCredits(summaries: unknown): number {
  if (!Array.isArray(summaries)) return 0;
  let sum = 0;
  for (const s of summaries) {
    if (!isObj(s)) continue;
    const unit = typeof s.unit === 'string' ? s.unit.toLowerCase() : 'credit';
    if (unit !== 'credit' && unit !== 'credits') continue;
    sum += num(s.usage);
  }
  return sum;
}

/** 判断一条 session/update 是否为 Kiro 压缩完成事件（_meta.kiro.kind === 'summarization_completed'） */
export function isKiroSummarizationCompleted(raw: unknown): boolean {
  if (!isObj(raw) || raw.sessionUpdate !== 'session_info_update') return false;
  const meta = isObj(raw._meta) && isObj(raw._meta.kiro) ? raw._meta.kiro : null;
  return meta?.kind === 'summarization_completed';
}

/** 从 Kiro context_usage 事件估算上下文占用（百分比、窗口与估算 token 数） */
export function kiroContextUsageFromUpdate(
  raw: unknown,
  fallbackWindow = KIROCLI_DEFAULT_WINDOW,
): { percent: number; window: number; tokens: number } | null {
  if (!isObj(raw) || raw.sessionUpdate !== 'session_info_update') return null;
  const meta = isObj(raw._meta) && isObj(raw._meta.kiro) ? raw._meta.kiro : null;
  if (!meta || meta.kind !== 'context_usage') return null;
  const p = typeof meta.usagePercentage === 'number' && Number.isFinite(meta.usagePercentage) ? meta.usagePercentage : null;
  if (p === null) return null;
  const percent = Math.max(0, Math.min(100, p));
  const w = kiroWindowFromBreakdown(meta.breakdown) ?? (fallbackWindow > 0 ? fallbackWindow : KIROCLI_DEFAULT_WINDOW);
  return { percent, window: w, tokens: Math.round((percent / 100) * w) };
}

export interface KiroCliUsageAdapterOptions {
  sessionId: string;
  model?: string | null;
  /** 之前已知的窗口（同账号同模型上一轮推算出来的） */
  window?: number | null;
  /** 推算出窗口时回调（和默认值相同也回调：调用方要区分实测值和默认值），供下次复用 */
  onWindow?: (w: number) => void;
  /** 收到 summarization_completed 事件时回调（不影响 credits 用量口径） */
  onSummarizationCompleted?: (meta: Record<string, unknown>) => void;
}

export class KiroCliUsageAdapter implements UsageAdapter {
  private readonly sessionId: string;
  private readonly model: string | null;
  private readonly onWindow?: (w: number) => void;
  private readonly onSummarizationCompleted?: (meta: Record<string, unknown>) => void;
  private ctxWindow: number;
  private reportedWindow: number | null = null;
  private ctxPercent: number | null = null;
  private readonly seenTurns = new Set<string>();
  private readonly seenTools = new Set<string>();
  private pendingTools: string[] = [];

  constructor(opts: KiroCliUsageAdapterOptions) {
    this.sessionId = opts.sessionId;
    this.model = opts.model || null;
    this.ctxWindow = opts.window && opts.window > 0 ? opts.window : KIROCLI_DEFAULT_WINDOW;
    this.onWindow = opts.onWindow;
    this.onSummarizationCompleted = opts.onSummarizationCompleted;
  }

  window(): number | null {
    return this.ctxWindow;
  }

  wants(t: string): boolean {
    return t === 'session_info_update';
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
    if (raw.sessionUpdate !== 'session_info_update') return [];
    const meta = isObj(raw._meta) && isObj(raw._meta.kiro) ? raw._meta.kiro : null;
    if (!meta) return [];
    if (meta.kind === 'context_usage') {
      const w = kiroWindowFromBreakdown(meta.breakdown);
      if (w) {
        this.ctxWindow = w;
        if (w !== this.reportedWindow) {
          this.reportedWindow = w;
          try {
            this.onWindow?.(w);
          } catch { /* ignore */ }
        }
      }
      const p = typeof meta.usagePercentage === 'number' && Number.isFinite(meta.usagePercentage) ? meta.usagePercentage : null;
      if (p !== null) this.ctxPercent = Math.max(0, Math.min(100, p));
      return [];
    }
    if (meta.kind === 'summarization_completed') {
      try {
        this.onSummarizationCompleted?.(meta);
      } catch { /* ignore */ }
      return [];
    }
    if (meta.kind !== 'turn_completion') return [];
    const turnId =
      typeof meta.turnId === 'string' && meta.turnId ? meta.turnId : typeof meta.executionId === 'string' ? meta.executionId : '';
    if (!turnId || this.seenTurns.has(turnId)) return [];
    this.seenTurns.add(turnId);
    const credits = kiroTurnCredits(meta.promptTurnSummaries);
    const tools = this.pendingTools;
    this.pendingTools = [];
    if (credits <= 0) return [];
    const contextTokens = this.ctxPercent !== null ? Math.round((this.ctxPercent / 100) * this.ctxWindow) : undefined;
    const point: CachePoint = {
      id: `kirocli:${this.sessionId}:${turnId}`,
      turn: 0,
      input: 0,
      create: 0,
      read: 0,
      rate: 0,
      output: 0,
      credits: Math.round(credits * 1e6) / 1e6,
      at: Date.now(),
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      ...(tools.length ? { tools } : {}),
      ...(this.model ? { model: this.model } : {}),
    };
    return [point];
  }
}
