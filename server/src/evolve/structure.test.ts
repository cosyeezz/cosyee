import { describe, expect, it } from 'vitest';
import type { EvolveSkillSpec } from '@cosyee/shared';
import { parseSpec, readSpec } from './spec.js';
import { analyzeSkill, skillDescription, splitSections } from './structure.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SKILL = ['---', 'name: x', 'description: 一句话说明', '---', '', '# 标题', '前言', '', '## 甲', 'aaaa', '```', '## 不是节', '```', '## 乙', 'bb 必须 这样', ''].join('\n');

describe('skill 结构度量', () => {
  it('description：单行、带引号、块标量、续行', () => {
    expect(skillDescription(SKILL)).toBe('一句话说明');
    expect(skillDescription('---\ndescription: "带 引号"\n---\n')).toBe('带 引号');
    expect(skillDescription('---\ndescription: >\n  第一行\n  第二行\nother: 1\n---\n')).toBe('第一行 第二行');
    expect(skillDescription('---\ndescription: 第一行\n  续行\n---\n')).toBe('第一行 续行');
    expect(skillDescription('没有 frontmatter')).toBe('');
  });

  it('按 ## 切分，忽略代码围栏内的 ##，前言单列', () => {
    const secs = splitSections(SKILL);
    expect(secs.map((s) => s.name)).toEqual(['（前言）', '甲', '乙']);
    expect(secs[1]!.text).toContain('## 不是节');
  });

  it('有 spec 用 spec 上限：每节、description、references、规则条数，超限项列入 overLimits', () => {
    const spec: EvolveSkillSpec = { type: 'specialist', descriptionMax: 3, skillMdMax: 10_000, sectionMax: 8, referenceMax: 5, conditionalRatio: 0.3, hardRuleMax: 0 };
    const st = analyzeSkill({ target: 'skill:user:x', files: { 'SKILL.md': SKILL, 'references/a.md': '123456', 'references/b.md': '12' }, spec });
    expect(st.hasSpec).toBe(true);
    expect(st).toMatchObject({ specType: 'specialist', conditionalRatio: 0.3 });
    expect(st.overLimits.map((o) => o.item)).toEqual(['description', '## 甲', '## 乙', 'references/a.md', '硬性规则条数']);
    expect(st.sections.find((s) => s.name === '乙')).toMatchObject({ limit: 8, over: true });
    expect(st.references.find((r) => r.file === 'references/b.md')).toMatchObject({ actual: 2, over: false });
  });

  it('没有 spec：SKILL.md 总字数与规则用出厂 ×1.15 / +3，其余项没有上限；自装 skill 没有出厂则不设限', () => {
    const factory = 'a'.repeat(100);
    const st = analyzeSkill({ target: 'skill:cosyee:x', files: { 'SKILL.md': 'a'.repeat(120) }, spec: null, factorySkillMd: factory });
    expect(st.hasSpec).toBe(false);
    expect(st.skillMd).toEqual({ actual: 120, limit: 115, over: true });
    expect(st.hardRules).toEqual({ actual: 0, limit: 3, over: false });
    expect(st.description.limit).toBeUndefined();
    expect(st.overLimits).toEqual([{ item: 'SKILL.md 字数', actual: 120, limit: 115 }]);
    expect(analyzeSkill({ target: 'skill:user:x', files: { 'SKILL.md': SKILL }, spec: null }).overLimits).toEqual([]);
  });

  it('token 软上限并入 overLimits', () => {
    const st = analyzeSkill({ target: 'skill:cosyee:x', files: { 'SKILL.md': '中中中' }, spec: null, tokenBudget: { body: 2, refEach: 0, refTotal: 0 } });
    expect(st.overLimits).toEqual([{ item: 'token:正文', actual: 3, limit: 2 }]);
  });
});

describe('spec.json 校验与分层读取', () => {
  const good = { type: 'catalog', descriptionMax: 300, skillMdMax: 4000, sectionMax: 800, referenceMax: 2000, conditionalRatio: 0.5, hardRuleMax: 12 };

  it('parseSpec：字段齐全、类型与范围正确才通过', () => {
    expect(parseSpec(good)).toEqual(good);
    expect(parseSpec([])).toMatch(/对象/);
    expect(parseSpec({ ...good, type: 'other' })).toMatch(/type/);
    expect(parseSpec({ ...good, sectionMax: 0 })).toMatch(/sectionMax/);
    expect(parseSpec({ ...good, hardRuleMax: 1.5 })).toMatch(/hardRuleMax/);
    expect(parseSpec({ ...good, conditionalRatio: 1.2 })).toMatch(/conditionalRatio/);
    expect(parseSpec({ ...good, extra: 1 })).toMatch(/未知字段 extra/);
    const { descriptionMax: _d, ...missing } = good;
    expect(parseSpec(missing)).toMatch(/descriptionMax/);
  });

  it('readSpec：用户层整文件覆盖出厂层，用户层不合法时退回出厂层', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-'));
    try {
      const factory = path.join(tmp, 'f');
      const user = path.join(tmp, 'u');
      const put = (root: string, spec: unknown) => {
        const d = path.join(root, 'skill__cosyee__hello');
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(d, 'spec.json'), typeof spec === 'string' ? spec : JSON.stringify(spec));
      };
      const logs: string[] = [];
      const log = (m: string) => logs.push(m);
      expect(readSpec('skill:cosyee:hello', { factoryDir: factory, userDir: user, log })).toBeNull();
      put(factory, good);
      expect(readSpec('skill:cosyee:hello', { factoryDir: factory, userDir: user, log })?.skillMdMax).toBe(4000);
      put(user, { ...good, skillMdMax: 100 });
      expect(readSpec('skill:cosyee:hello', { factoryDir: factory, userDir: user, log })?.skillMdMax).toBe(100);
      put(user, '{bad');
      expect(readSpec('skill:cosyee:hello', { factoryDir: factory, userDir: user, log })?.skillMdMax).toBe(4000);
      expect(logs.length).toBeGreaterThan(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
