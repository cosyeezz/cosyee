import { describe, expect, it } from 'vitest';
import { mergeChildTabs, parseChildren, type StreamTab } from './useBrowserStream';

const id = (n: number) => n.toString(16).toUpperCase().padStart(32, '0');
const main: StreamTab[] = [
  { targetId: id(1), url: 'https://a.com', title: 'A', active: true },
  { targetId: id(2), url: 'https://b.com', title: 'B', active: false },
];

describe('子代理标签页', () => {
  it('cosyee_children 消息解析成带来源的标签页，非法项丢掉', () => {
    const c = parseChildren({
      type: 'cosyee_children',
      viewing: 'cosyee-c-job1',
      tabs: [
        { targetId: id(9), url: 'https://c.com', title: 'C', active: true, session: 'cosyee-c-job1', caller: 'job1' },
        { targetId: 'bad', session: 's' },
        { targetId: id(8), url: 'u', title: '', active: false },
      ],
      main: [{ targetId: id(1), url: 'https://a.com', title: 'A', active: false }],
    });
    expect(c.viewing).toBe('cosyee-c-job1');
    expect(c.tabs).toEqual([{ targetId: id(9), url: 'https://c.com', title: 'C', active: true, child: { session: 'cosyee-c-job1', caller: 'job1' } }]);
    expect(c.main).toHaveLength(1);
    expect(parseChildren({ type: 'cosyee_children', tabs: [] })).toEqual({ viewing: null, tabs: [], main: null });
  });

  it('没有子代理标签：原样返回；看主会话：子代理标签排在后面；看子会话：主会话的标签都不是活动页', () => {
    expect(mergeChildTabs(main, { viewing: null, tabs: [], main: null })).toBe(main);
    const child: StreamTab = { targetId: id(9), url: 'u', title: 'C', active: false, child: { session: 's', caller: 'j' } };
    const a = mergeChildTabs(main, { viewing: null, tabs: [child], main: null });
    expect(a.map((t) => t.targetId)).toEqual([id(1), id(2), id(9)]);
    expect(a.find((t) => t.active)?.targetId).toBe(id(1));
    const b = mergeChildTabs(main, { viewing: 's', tabs: [{ ...child, active: true }], main: null });
    expect(b.filter((t) => t.active).map((t) => t.targetId)).toEqual([id(9)]);
  });
});
