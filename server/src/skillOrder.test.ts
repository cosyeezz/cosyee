import { describe, expect, it } from 'vitest';
import { compareSkills, isCosyeeSkill, skillBase, type SortableSkill } from '@cosyee/shared';

describe('skillOrder', () => {
  it('skillBase 去掉最后一个冒号前的插件前缀', () => {
    expect(skillBase('anthropic-skills:pdf')).toBe('pdf');
    expect(skillBase('cosyee:browser')).toBe('browser');
    expect(skillBase('a:b:c')).toBe('c');
    expect(skillBase('plain')).toBe('plain');
  });

  it('isCosyeeSkill 只认 cosyee: 前缀', () => {
    expect(isCosyeeSkill('cosyee:browser')).toBe(true);
    expect(isCosyeeSkill('cosyee:2fa')).toBe(true);
    expect(isCosyeeSkill('cosyee:skill-evolve')).toBe(true);
    expect(isCosyeeSkill('cosyee')).toBe(false);
    expect(isCosyeeSkill('other:cosyee')).toBe(false);
  });

  it('内置组整组在前，内置 off 也排在非内置 on 前面', () => {
    const list: SortableSkill[] = [
      { name: 'alpha', mode: 'on' },
      { name: 'cosyee:2fa', mode: 'off' },
      { name: 'cosyee:ship', mode: 'on' },
      { name: 'cosyee:skill-evolve', mode: 'user-invocable-only' },
      { name: 'beta', mode: 'user-invocable-only' },
      { name: 'cosyee:browser', mode: 'on' },
      { name: 'gamma', mode: 'off' },
    ];
    expect([...list].sort(compareSkills).map((s) => s.name)).toEqual([
      'cosyee:browser',
      'cosyee:ship',
      'cosyee:skill-evolve',
      'cosyee:2fa',
      'alpha',
      'beta',
      'gamma',
    ]);
  });

  it('同组同状态先按 skillBase 排序，再按全名消歧', () => {
    const list: SortableSkill[] = [
      { name: 'z-plugin:alpha', mode: 'on' },
      { name: 'a-plugin:zeta', mode: 'on' },
      { name: 'a-plugin:alpha', mode: 'on' },
      { name: 'alpha', mode: 'on' },
    ];
    expect([...list].sort(compareSkills).map((s) => s.name)).toEqual([
      'a-plugin:alpha',
      'alpha',
      'z-plugin:alpha',
      'a-plugin:zeta',
    ]);
  });
});
