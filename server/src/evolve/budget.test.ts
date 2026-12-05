import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkBudget, countChars, countRules, estimateTokens, isSkillTokenFile, skillTokenOverLimits, skillTokenUsage } from './budget.js';
import { SKILL_DIR_BY_NAME, SKILL_TOKEN_BUDGETS } from './targets.js';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

describe('内置 skill token 上限', () => {
  const walk = (d: string, base = ''): string[] =>
    fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name), `${base}${e.name}/`) : [`${base}${e.name}`]));

  it('每个内置 skill 都有上限；出厂文件超限只是软上限（标记超限项，不算失败）', () => {
    for (const [name, dir] of Object.entries(SKILL_DIR_BY_NAME)) {
      const budget = SKILL_TOKEN_BUDGETS[name];
      expect(budget, `SKILL_TOKEN_BUDGETS.${name}`).toBeDefined();
      const root = path.join(SRC, dir, 'assets');
      const files: Record<string, string> = {};
      for (const rel of walk(root)) if (isSkillTokenFile(rel)) files[rel] = fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
      // 超限不再拒绝：返回的是超限项（如 browser 正文 2788 > 2690），每项都带实际值与上限且确实超限
      for (const o of skillTokenOverLimits(budget!, files)) {
        expect(o.item, name).toMatch(/^token:/);
        expect(o.actual, `${name} ${o.item}`).toBeGreaterThan(o.limit);
      }
    }
  });

  it('占位符按 60 字符计；token 超限返回超限项（软上限），变短也照样标记当前值', () => {
    expect(skillTokenUsage({ 'SKILL.md': '{{UI}}' }).body).toBe(15);
    expect(skillTokenUsage({ 'SKILL.md': '中', 'references/a.md': '中文', 'scripts/x.md': '中' })).toEqual({ body: 1, refs: { 'references/a.md': 2 }, refTotal: 2 });
    const budget = { body: 2, refEach: 2, refTotal: 3 };
    expect(skillTokenOverLimits(budget, { 'SKILL.md': '中中中' })).toEqual([{ item: 'token:正文', actual: 3, limit: 2 }]);
    expect(skillTokenOverLimits(budget, { 'SKILL.md': '中中' })).toEqual([]);
    expect(skillTokenOverLimits(budget, { 'references/a.md': '中中', 'references/b.md': '中中' })).toEqual([
      { item: 'token:reference 合计', actual: 4, limit: 3 },
    ]);
    expect(skillTokenOverLimits({ body: 9, refEach: 0, refTotal: 0 }, { 'references/a.md': '中' })).toHaveLength(2);
  });
});
