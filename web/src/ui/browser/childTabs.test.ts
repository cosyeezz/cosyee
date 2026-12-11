import { describe, expect, it } from 'vitest';
import { mergeServerTabs, parseServerTabs, type StreamTab } from './useBrowserStream';

const id = (n: number) => n.toString(16).toUpperCase().padStart(32, '0');
const main: StreamTab[] = [
  { targetId: id(1), url: 'https://a.com', title: 'A', active: true, favicon: 'https://a.com/favicon.ico', loading: true },
  { targetId: id(2), url: 'https://b.com', title: 'B', active: false },
];

describe('cosyee_tabs 标签页解析', () => {
  it('cosyee_tabs 消息解析归属、暂停态、AI 活跃态与非用户来源，非法项丢掉', () => {
    const s = parseServerTabs({
      type: 'cosyee_tabs',
      viewing: id(9),
      tabs: [
        {
          targetId: id(1),
          url: 'https://a.com',
          title: 'A',
          owner: { kind: 'user', caller: 'main', label: '用户' },
          paused: false,
          ai: false,
          active: false,
        },
        {
          targetId: id(9),
          url: 'https://c.com',
          title: 'C',
          owner: { kind: 'delegate', caller: 'job1', label: '调研子代理' },
          paused: true,
          ai: true,
          active: true,
        },
        { targetId: 'bad', url: 'x', title: 'x' },
      ],
    });
    expect(s.viewing).toBe(id(9));
    expect(s.tabs).toHaveLength(2);
    expect(s.tabs[0]?.child).toBeUndefined();
    expect(s.tabs[1]).toEqual({
      targetId: id(9),
      url: 'https://c.com',
      title: 'C',
      active: true,
      owner: { kind: 'delegate', caller: 'job1', label: '调研子代理' },
      paused: true,
      ai: true,
      child: { session: 'job1', caller: 'job1' },
    });
    expect(parseServerTabs({ type: 'cosyee_tabs', tabs: [] })).toEqual({ viewing: null, tabs: [] });
  });

  it('mergeServerTabs 合并推流里的 favicon/loading，全量列表为空时回退 main', () => {
    expect(mergeServerTabs(main, { viewing: null, tabs: [] })).toBe(main);
    const s = parseServerTabs({
      type: 'cosyee_tabs',
      viewing: id(9),
      tabs: [
        { targetId: id(1), url: 'https://a.com', title: 'A', owner: { kind: 'user', caller: 'main', label: '用户' }, paused: false, ai: false, active: false },
        { targetId: id(9), url: 'https://c.com', title: 'C', owner: { kind: 'delegate', caller: 'job1', label: '子代理' }, paused: false, ai: false, active: true },
      ],
    });
    const merged = mergeServerTabs(main, s);
    expect(merged.map((t) => t.targetId)).toEqual([id(1), id(9)]);
    expect(merged[0]?.favicon).toBe('https://a.com/favicon.ico');
    expect(merged[0]?.loading).toBe(true);
    expect(merged.filter((t) => t.active).map((t) => t.targetId)).toEqual([id(9)]);
  });
});
