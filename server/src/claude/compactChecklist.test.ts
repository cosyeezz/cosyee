import { describe, expect, it } from 'vitest';
import { cleanCompactFocus, precompactChecklist } from './compactChecklist.js';

describe('precompactChecklist 与 cleanCompactFocus', () => {
  it('无纪要写「无」，有纪要按列表渲染；cleanCompactFocus 折叠空白与换行', () => {
    const empty = precompactChecklist([]);
    expect(empty).toContain('【压缩前清单】');
    expect(empty).toContain('当前纪要：无');
    expect(empty).toContain('用户的要求和选择');
    expect(empty).toContain('否决的方案及理由');
    expect(empty).toContain('拿到的 id');
    expect(empty).toContain('实测结论');
    expect(empty).toContain('仍未解决的问题');
    expect(empty).toContain('进度类（某步完成、某任务在跑）');
    expect(empty).toContain('已结束任务的中间状态');
    expect(empty).toContain('被后来决定取代的旧条目（合并为最新一条）');
    expect(empty).toContain('一条只讲一件事，脱离对话也能看懂');
    expect(empty).not.toContain('归档');

    const withItems = precompactChecklist([
      { text: '用 npm 不用 pnpm', at: 1 },
      { text: '文案统一叫纪要', at: 2 },
    ]);
    expect(withItems).toContain('当前纪要：\n- 用 npm 不用 pnpm\n- 文案统一叫纪要');

    expect(cleanCompactFocus('  keep   plan\n\tnext:\r\nstep B  ')).toBe('keep plan next: step B');
    expect(cleanCompactFocus('   \n\t  ')).toBe('');
  });
});
