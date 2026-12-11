// 闲置预压缩设置（全局）：会话停下约 50 分钟、提示缓存即将过期时，上下文超过阈值就请模型判断是否预先压缩。

export interface IdleCompactSettings {
  enabled: boolean;
  /** 上下文用量（token）达到该值才触发 */
  minTokens: number;
}

export const IDLE_COMPACT_MIN_TOKENS_MIN = 10_000;
export const IDLE_COMPACT_MIN_TOKENS_MAX = 1_000_000;
/** 看门狗消息的固定开头（历史回放时据此识别，渲染成分隔线而非用户气泡） */
export const IDLE_CHECK_PREFIX = '【缓存即将过期】';
/** 压缩前清单消息的固定开头（历史回放时据此识别，不渲染成用户气泡） */
export const COMPACT_CHECK_PREFIX = '【压缩前清单】';
export const IDLE_COMPACT_DEFAULT: IdleCompactSettings = { enabled: true, minTokens: 50_000 };

/** 合法的阈值取整返回，否则 null */
export function sanitizeIdleCompactTokens(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  const n = Math.round(v);
  return n >= IDLE_COMPACT_MIN_TOKENS_MIN && n <= IDLE_COMPACT_MIN_TOKENS_MAX ? n : null;
}

/** 规整任意输入为完整设置；缺省或非法的字段取默认值 */
export function sanitizeIdleCompact(v: unknown): IdleCompactSettings {
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  return {
    enabled: typeof o.enabled === 'boolean' ? o.enabled : IDLE_COMPACT_DEFAULT.enabled,
    minTokens: sanitizeIdleCompactTokens(o.minTokens) ?? IDLE_COMPACT_DEFAULT.minTokens,
  };
}
