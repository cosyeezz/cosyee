import { describe, expect, it } from 'vitest';
import { orderTabs, pinLetter, tabLabel } from './BrowserTabs';
import { applyTitles, parseTabs } from './useBrowserStream';

const A = 'A'.repeat(32);
const B = 'B'.repeat(32);
const C = 'C'.repeat(32);

describe('内置浏览器页签栏', () => {
  it('推流的标签页只留页面', () => {
    expect(
      parseTabs([
        { targetId: A, url: 'https://a/', title: 'A', type: 'page', active: true },
        { targetId: B, url: 'https://w/', type: 'service_worker' },
        { targetId: 'bad' },
        null,
      ]),
    ).toEqual([{ targetId: A, url: 'https://a/', title: 'A', active: true }]);
  });

  it('固定的排在前面；对应的标签页没了就是空的', () => {
    const tabs = parseTabs([
      { targetId: A, url: 'https://a/', title: 'A' },
      { targetId: B, url: 'https://b/', title: 'B', active: true },
    ]);
    const pins = [
      { id: '000000000001', url: 'https://b/', title: 'B', targetId: B },
      { id: '000000000002', url: 'https://c/', title: 'C', targetId: C },
    ];
    const r = orderTabs(tabs, pins);
    expect(r.pinned.map((p) => p.tab?.targetId ?? null)).toEqual([B, null]);
    expect(r.rest.map((t) => t.targetId)).toEqual([A]);
  });

  it('标题和字母', () => {
    expect(tabLabel({ url: 'about:blank', title: 'about:blank' })).toBe('新标签页');
    expect(tabLabel({ url: 'https://x.com/a', title: '' })).toBe('x.com/a');
    expect(tabLabel({ url: 'https://x.com/', title: '标题' })).toBe('标题');
    expect(pinLetter('https://www.github.com/', 'GitHub')).toBe('G');
    expect(pinLetter('not a url', '文档')).toBe('文');
  });

  it('真标题按地址对上才用', () => {
    const A = 'A'.repeat(32);
    const B = 'B'.repeat(32);
    const list = parseTabs([
      { targetId: A, url: 'https://a.com/', title: 'a.com', active: true },
      { targetId: B, url: 'https://b.com/x', title: 'b.com/x' },
    ]);
    const titles = new Map([
      [A, { url: 'https://a.com/', title: 'A 站' }],
      [B, { url: 'https://b.com/old', title: '旧页面' }],
    ]);
    const out = applyTitles(list, titles);
    expect(out.map((t) => t.title)).toEqual(['A 站', 'b.com/x']);
    expect(applyTitles(out, titles)).toBe(out);
  });
});
