import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MARKS_FILE, MarksStore, markTitle, markUrl, placeholderTitle } from './marks.js';
import { BrowserManager, cdpHttpBase, cdpPages, liveTabs } from './manager.js';
import type { BrowserInstall } from './install.js';

const T1 = 'A'.repeat(32);
const T2 = 'B'.repeat(32);

describe('收藏夹和固定的标签页', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-marks-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('地址只收 http(s)，标题去掉控制字符', () => {
    expect(markUrl(' https://example.com ')).toBe('https://example.com/');
    expect(() => markUrl('javascript:alert(1)')).toThrow();
    expect(() => markUrl('file:///etc/passwd')).toThrow();
    expect(() => markUrl('')).toThrow();
    expect(markTitle('a\nb', 'u')).toBe('a b');
    expect(markTitle('', 'https://x/')).toBe('https://x/');
  });

  it('收藏写盘，同一个地址只更新标题，删除后不再联想', () => {
    const s = new MarksStore(dir);
    s.addBookmark('https://example.com/a', '示例 A');
    const m = s.addBookmark('https://example.com/a', '新标题');
    expect(m.bookmarks).toHaveLength(1);
    expect(m.bookmarks[0]!.title).toBe('新标题');
    // 重新读文件
    const s2 = new MarksStore(dir);
    expect(s2.get().bookmarks[0]!.url).toBe('https://example.com/a');
    expect(s2.search('example 新', 3)).toEqual([{ url: 'https://example.com/a', title: '新标题', bookmark: true }]);
    expect(s2.search('nomatch', 3)).toEqual([]);
    expect(s2.search('', 3)).toEqual([]);
    s2.removeBookmark(m.bookmarks[0]!.id);
    expect(s2.search('example', 3)).toEqual([]);
    if (process.platform !== 'win32') {
      expect((fs.statSync(path.join(dir, MARKS_FILE)).mode & 0o777).toString(8)).toBe('600');
    }
  });

  it('固定标签页：重复固定无效，跟着推流更新地址和标题，非 http 地址不记', () => {
    const s = new MarksStore(dir);
    const m = s.addPin(T1, 'https://a.com/', 'A');
    expect(s.addPin(T1, 'https://a.com/', 'A').pins).toHaveLength(1);
    expect(() => s.addPin('bad', 'https://a.com/', 'A')).toThrow();
    const id = m.pins[0]!.id;
    expect(s.track([{ targetId: T1, url: 'https://a.com/next', title: 'A2' }])).toBe(true);
    expect(s.track([{ targetId: T1, url: 'https://a.com/next', title: 'A2' }])).toBe(false);
    expect(s.track([{ targetId: T1, url: 'chrome://newtab/', title: '' }])).toBe(false);
    // 加载中的占位标题不覆盖已有标题
    expect(s.track([{ targetId: T1, url: 'https://a.com/next', title: 'a.com/next' }])).toBe(false);
    expect(s.track([{ targetId: T2, url: 'https://b.com/', title: 'B' }])).toBe(false);
    expect(s.pin(id)).toEqual({ id, url: 'https://a.com/next', title: 'A2', targetId: T1 });
    s.setPinTarget(id, T2);
    expect(new MarksStore(dir).pin(id).targetId).toBe(T2);
    s.removePin(id);
    expect(() => s.pin(id)).toThrow();
  });

  it('文件损坏或字段不对时当作空的，坏条目丢掉', () => {
    fs.writeFileSync(path.join(dir, MARKS_FILE), '{"bookmarks":[{"id":"x","url":"https://a"},{"id":"0123456789ab","url":"https://b/"}],"pins":"no"}');
    expect(new MarksStore(dir).get()).toEqual({ bookmarks: [{ id: '0123456789ab', url: 'https://b/', title: 'https://b/' }], pins: [] });
    fs.writeFileSync(path.join(dir, MARKS_FILE), 'not json');
    expect(new MarksStore(dir).get()).toEqual({ bookmarks: [], pins: [] });
  });

  it('地址栏联想：收藏排在历史前面', () => {
    const m = new BrowserManager({ install: { binPath: () => null } as unknown as BrowserInstall, dataDir: () => dir });
    m.addBookmark(undefined, 'https://example.com/docs', '文档');
    const items = m.history('example');
    expect(items[0]).toEqual({ url: 'https://example.com/docs', title: '文档', bookmark: true });
    expect(m.marks().bookmarks).toHaveLength(1);
    expect(fs.existsSync(path.join(dir, 'profile', MARKS_FILE))).toBe(true);
  });

  it('推流的标签页列表只留页面', () => {
    expect(
      liveTabs([
        { targetId: T1, url: 'https://a/', title: 'A', type: 'page', active: true },
        { targetId: T2, url: 'https://w/', title: '', type: 'service_worker' },
        { targetId: 'x', url: 'https://b/' },
      ]),
    ).toEqual([{ targetId: T1, url: 'https://a/', title: 'A', active: true }]);
    expect(liveTabs('no')).toEqual([]);
  });

  it('从 Chrome 的 DevTools 列表取标题', () => {
    expect(cdpHttpBase('ws://127.0.0.1:56666/devtools/browser/abc')).toBe('http://127.0.0.1:56666');
    expect(
      cdpPages([
        { id: T1, type: 'page', url: 'https://a/', title: 'A' },
        { id: T2, type: 'iframe', url: 'https://f/', title: 'F' },
        { id: 'x', type: 'page', url: 'https://b/', title: 'B' },
      ]),
    ).toEqual([{ targetId: T1, url: 'https://a/', title: 'A' }]);
    expect(cdpPages({})).toEqual([]);
    expect(placeholderTitle('iana.org/domains/reserved', 'https://www.iana.org/domains/reserved')).toBe(true);
    expect(placeholderTitle('example.com', 'https://example.com/')).toBe(true);
    expect(placeholderTitle('', 'https://example.com/')).toBe(true);
    expect(placeholderTitle('Example Domain', 'https://example.com/')).toBe(false);
  });
});
