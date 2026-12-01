import { describe, expect, it } from 'vitest';
import { checkBudget, countChars, countRules, estimateTokens } from './budget.js';

describe('提示词预算', () => {
  it('按码点计字数，空白也算', () => {
    expect(countChars('a 中\n😀')).toBe(5);
  });

  it('硬性规则按行计数，中英文都认，英文不区分大小写且按整词匹配', () => {
    const text = [
      '必须这样，不要那样，禁止别的',
      '不得、务必、一律、切勿',
      'You MUST do it and never stop',
      'Do not touch',
      "don't skip",
      'don’t guess',
      'Always check',
      'mustard is nevertheless fine',
      '普通说明',
    ].join('\n');
    expect(countRules(text)).toBe(7);
  });

  it('字数最多比出厂多 15%', () => {
    const factory = 'a'.repeat(100);
    expect(checkBudget({ factory, after: 'a'.repeat(115) })).toMatchObject({ ok: true, errors: [], chars: 115, limits: { chars: 115, rules: 3 } });
    const over = checkBudget({ factory, after: 'a'.repeat(116) });
    expect(over.ok).toBe(false);
    expect(over.errors).toHaveLength(1);
  });

  it('硬性规则最多比出厂多 3 条', () => {
    const factory = `must a\n${'x'.repeat(500)}`;
    const withRules = (n: number) => `${'must\n'.repeat(n)}`;
    expect(checkBudget({ factory, after: withRules(4) }).ok).toBe(true);
    expect(checkBudget({ factory, after: withRules(5) })).toMatchObject({ ok: false, rules: 5, limits: { rules: 4 } });
  });

  it('历史超限时允许不变长的改动和删减，不允许继续变长', () => {
    const factory = 'a'.repeat(100);
    const before = 'must\n'.repeat(40);
    expect(checkBudget({ factory, before, after: before }).ok).toBe(true);
    expect(checkBudget({ factory, before, after: 'must\n'.repeat(30) }).ok).toBe(true);
    expect(checkBudget({ factory, before, after: 'must\n'.repeat(41) }).errors).toHaveLength(2);
    // 原来没超限的维度不享受放行
    expect(checkBudget({ factory, before: 'a'.repeat(50), after: 'a'.repeat(116) }).ok).toBe(false);
  });

  it('估算 token：CJK 每字 1 个，其余 4 个字符 1 个', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('中文，abcdefgh')).toBe(5);
    expect(estimateTokens('abcde')).toBe(2);
  });
});
