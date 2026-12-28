import { quotaRejected, resolveContextWindow, type ContextWindowSource, type EngineContextUsage, type EngineError, type EngineModel, type EngineUsage, type QuotaWindow } from '@cosyee/shared';
import type { Json } from './resources.js';

const number = (n: unknown) => typeof n === 'number' && Number.isFinite(n) ? n : null;

export function timestamp(value: unknown): number | undefined {
  const t = typeof value === 'string' ? Date.parse(value) : number(value);
  return t && Number.isFinite(t) ? t < 1e12 ? t * 1000 : t : undefined;
}

export function modelsFrom(init: Json): EngineModel[] {
  const seen = new Set<string>();
  const out: EngineModel[] = [];
  for (const model of init.models ?? []) {
    const id = model?.value;
    if (!id || typeof id !== 'string' || id === 'default' || seen.has(id)) continue;
    seen.add(id);
    const efforts = Array.isArray(model.supportedEffortLevels) ?
      model.supportedEffortLevels.filter((e: unknown) => typeof e === 'string') :
      model.supportsEffort ? ['low', 'medium', 'high', 'max'] : [];
    out.push({ id, label: model.displayName || id, efforts, defaultEffort: model.defaultEffort,
      contextWindow: number(model.contextWindow), images: model.supportsImages !== false, isDefault: !!model.isDefault });
  }
  if (out.length && !out.some(m => m.isDefault)) out[0].isDefault = true;
  return out;
}

export function quotaFrom(raw: Json): QuotaWindow[] | null {
  const limits = raw.rate_limits;
  if (!limits || raw.rate_limits_available === false) return null;
  const windows: QuotaWindow[] = [];
  if (limits.limits?.length) {
    for (const l of limits.limits) {
      if (typeof l.kind !== 'string') continue;
      const model = l.scope?.model;
      const scope = l.kind === 'weekly_scoped' ? model?.id ?? model?.display_name : undefined;
      windows.push({ id: l.kind + (scope ? ':' + scope : ''), ...(quotaRejected(l) && { rejected: true }),
        label: model?.display_name ?? model?.id ?? l.kind, usedPercent: number(l.percent),
        resetsAt: timestamp(l.resets_at) });
    }
  } else {
    for (const id of ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet']) {
      const l = limits[id];
      if (l) windows.push({ id, label: id, ...(quotaRejected(l) && { rejected: true }), usedPercent: number(l.utilization), resetsAt: timestamp(l.resets_at) });
    }
  }
  return windows.length ? windows : null;
}

export function contextFrom(raw: Json, estimated = false, windowSource?: ContextWindowSource): EngineContextUsage {
  const resolved = resolveContextWindow({ measured: raw.maxTokens });
  const windowTokens = resolved.tokens;
  const source = windowSource ?? (resolved.source !== 'unknown' ? resolved.source : undefined);
  const usedTokens = number(raw.totalTokens);
  const compactAt = number(raw.autoCompactThreshold);
  return { windowTokens, usedTokens, estimated, asOf: Date.now(),
    ...(compactAt !== null && { compactAt }),
    ...(source && source !== 'unknown' && { windowSource: source }),
    percent: number(raw.percentage) ?? (windowTokens && usedTokens != null ? usedTokens * 100 / windowTokens : null) };
}

export function usageFrom(frame: Json, compact: boolean): EngineUsage | null {
  const m = frame.message;
  const u = m?.usage;
  const requestId = frame.requestId ?? frame.request_id ?? m?.id ?? frame.uuid;
  if (!u || typeof requestId !== 'string') return null;
  return { requestId, at: Date.now(), model: m.model, toolUseId: frame.parent_tool_use_id ?? undefined,
    scope: frame.parent_tool_use_id ? 'subagent' : compact ? 'compaction' : 'main',
    input: number(u.input_tokens), output: number(u.output_tokens), cacheRead: number(u.cache_read_input_tokens),
    cacheWrite: number(u.cache_creation_input_tokens), cacheWrite1h: number(u.cache_creation?.ephemeral_1h_input_tokens),
    reasoning: number(u.reasoning_tokens),
    // 按内容块发出的帧只带开头的用量，stop_reason 为空；真正的终值随后由 message_delta 给出
    final: m.stop_reason != null };
}

// 错误原文可能含认证信息，仅返回固定文案。
export function failure(frame: Json, limit?: Json): EngineError {
  const detail = [frame.error, frame.result, frame.subtype, frame.errors].join(' ');
  if (/auth|401|invalid.api.key|not logged in/i.test(detail)) {
    return { code: 'AUTH_REQUIRED', message: 'Claude 账号需要重新登录', retryable: false };
  }
  if (/model.*(not|unavailable|invalid)|invalid.model/i.test(detail)) {
    return { code: 'MODEL_UNAVAILABLE', message: 'Claude 模型不可用', retryable: false };
  }
  if (limit?.status === 'rejected' || /quota|limit|429|credit balance/i.test(detail)) {
    const quota = limit?.status === 'rejected' || /quota|usage.limit|credit balance|hit your limit|weekly|session limit/i.test(detail);
    return { code: quota ? 'QUOTA_EXCEEDED' : 'RATE_LIMITED', message: quota ? 'Claude 额度已用尽' : 'Claude 请求受限',
      retryable: true, retryAt: timestamp(limit?.resetsAt ?? frame.retry_at) };
  }
  return { code: 'ENGINE_UNAVAILABLE', message: 'Claude 未能完成本轮请求', retryable: true };
}
