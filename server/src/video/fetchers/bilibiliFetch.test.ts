import { describe, expect, it } from 'vitest';
import { conclusionOutline, pageIndex } from './bilibiliFetch.js';

describe('pageIndex', () => {
  it('读分 P 参数，非法时为 1', () => {
    expect(pageIndex('https://www.bilibili.com/video/BV1xx411c7mD?p=3')).toBe(3);
    expect(pageIndex('https://www.bilibili.com/video/BV1xx411c7mD')).toBe(1);
    expect(pageIndex('https://www.bilibili.com/video/BV1xx411c7mD?p=0')).toBe(1);
    expect(pageIndex('not a url')).toBe(1);
  });
});

describe('conclusionOutline', () => {
  it('官方 AI 总结提纲转成 index 的分段', () => {
    expect(conclusionOutline(null)).toBeUndefined();
    expect(conclusionOutline({ summary: 's', outline: [] })).toBeUndefined();
    expect(
      conclusionOutline({
        summary: 's',
        outline: [
          { title: '开场', timestamp: 0, items: [{ content: '介绍', timestamp: 3 }, { content: '目标', timestamp: 9 }] },
          { title: '结尾', timestamp: 120, items: [] },
        ],
      }),
    ).toEqual([
      { time: 0, title: '开场', summary: '介绍；目标' },
      { time: 120, title: '结尾' },
    ]);
  });
});
