import { describe, expect, it } from 'vitest';
import { CODEBUDDY_CNY_HINT, formatCodeBuddyCny, formatCodeBuddyCredits } from './format';

describe('CodeBuddy 积分展示', () => {
  it('积分按 ¥0.05 / 积分折人民币，不折美元', () => {
    expect(formatCodeBuddyCredits(1.25)).toBe('1.25 积分');
    expect(formatCodeBuddyCredits(0.001)).toBe('<0.01 积分');
    expect(formatCodeBuddyCredits(0)).toBe('0 积分');
    expect(formatCodeBuddyCny(1000)).toBe('≈ ¥50.00');
    expect(formatCodeBuddyCny(2.5)).toBe('≈ ¥0.13');
    expect(formatCodeBuddyCny(0.01)).toBe('≈ ¥<0.01');
    expect(CODEBUDDY_CNY_HINT).toContain('¥50 / 1000');
  });
});
