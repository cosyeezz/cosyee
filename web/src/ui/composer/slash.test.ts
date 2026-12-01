import { describe, expect, it } from 'vitest';
import { filterSlash, matchSlash, rewriteEvolve, withLocalCommands } from './slash';

describe('matchSlash', () => {
  it('行首 / 空白后的 /', () => {
    expect(matchSlash('/')).toEqual({ start: 0, query: '' });
    expect(matchSlash('/com')).toEqual({ start: 0, query: 'com' });
    expect(matchSlash('看看 /re')).toEqual({ start: 3, query: 're' });
    expect(matchSlash('a\n/x')).toEqual({ start: 2, query: 'x' });
  });
  it('路径、URL、已有空白不触发', () => {
    expect(matchSlash('a/b')).toBeNull();
    expect(matchSlash('http://x')).toBeNull();
    expect(matchSlash('/compact ')).toBeNull();
    expect(matchSlash('/a/b')).toBeNull();
    expect(matchSlash('hello')).toBeNull();
  });
});

describe('filterSlash', () => {
  it('分组、过滤、前缀优先', () => {
    const r = filterSlash(['compact', 'clear', 'context'], ['code-review', 'frontend-design'], 'c');
    expect(r.map((i) => `${i.group}:${i.name}`)).toEqual(['command:compact', 'command:clear', 'command:context', 'skill:code-review']);
    expect(filterSlash(['review'], ['pr-review'], 'rev').map((i) => i.name)).toEqual(['review', 'pr-review']);
    expect(filterSlash(['xreview', 'review'], [], 'rev').map((i) => i.name)).toEqual(['review', 'xreview']);
  });
  it('空查询列出全部；去掉前导 /', () => {
    expect(filterSlash(['/help'], [], '').map((i) => i.name)).toEqual(['help']);
  });
});

describe('/evolve', () => {
  it('斜杠菜单带说明；后端已有同名命令时不重复加', () => {
    expect(withLocalCommands(['compact'])).toEqual(['compact', 'evolve']);
    expect(withLocalCommands(['/evolve'])).toEqual(['/evolve']);
    expect(filterSlash(withLocalCommands([]), [], 'evo')).toEqual([
      { name: 'evolve', group: 'command', description: '发起内置能力自我优化' },
    ]);
  });
  it('发出前改写成内置 skill，只认开头的完整命令', () => {
    expect(rewriteEvolve('/evolve')).toBe('/cosyee:evolve');
    expect(rewriteEvolve('  /evolve agent:research')).toBe('/cosyee:evolve agent:research');
    expect(rewriteEvolve(`/evolve${String.fromCharCode(10)}补充说明`)).toBe(`/cosyee:evolve${String.fromCharCode(10)}补充说明`);
    expect(rewriteEvolve('/evolver')).toBe('/evolver');
    expect(rewriteEvolve('先看看 /evolve')).toBe('先看看 /evolve');
    expect(rewriteEvolve('/cosyee:evolve x')).toBe('/cosyee:evolve x');
  });
});
