import { describe, expect, it } from 'vitest';
import { IDLE_COMPACT_DEFAULT, sanitizeIdleCompact, sanitizeIdleCompactTokens } from './idleCompact.ts';

describe('sanitizeIdleCompact', () => {
  it('缺省与非对象取默认值', () => {
    expect(sanitizeIdleCompact(undefined)).toEqual(IDLE_COMPACT_DEFAULT);
    expect(sanitizeIdleCompact('x')).toEqual(IDLE_COMPACT_DEFAULT);
  });
  it('合法值取整保留', () => {
    expect(sanitizeIdleCompact({ enabled: false, minTokens: 80000.4 })).toEqual({ enabled: false, minTokens: 80000 });
  });
  it('非法阈值回到默认，开关类型不对回到默认', () => {
    expect(sanitizeIdleCompact({ enabled: 'no', minTokens: 5 })).toEqual(IDLE_COMPACT_DEFAULT);
    expect(sanitizeIdleCompact({ minTokens: 2_000_000 }).minTokens).toBe(50_000);
  });
  it('阈值边界', () => {
    expect(sanitizeIdleCompactTokens(10_000)).toBe(10_000);
    expect(sanitizeIdleCompactTokens(9_999)).toBeNull();
    expect(sanitizeIdleCompactTokens(1_000_000)).toBe(1_000_000);
    expect(sanitizeIdleCompactTokens(NaN)).toBeNull();
  });
});
