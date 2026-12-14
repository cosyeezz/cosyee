// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  TOOLBOX_LAYOUT_KEY,
  TOOLBOX_STORAGE_KEY,
  TOOLBOX_TOOL_IDS,
  defaultToolboxLayout,
  normalizeToolboxLayout,
  placementOf,
  readSavedToolboxLayout,
} from './prefs';

describe('工具箱布局', () => {
  beforeEach(() => localStorage.clear());

  it('默认：桌面三项在顶栏，手机端全部收起', () => {
    expect(defaultToolboxLayout(false).topbar).toEqual(['vault', 'browser', 'speech']);
    expect(defaultToolboxLayout(true).topbar).toEqual([]);
    expect(defaultToolboxLayout(false).menu).toEqual([...TOOLBOX_TOOL_IDS]);
  });

  it('规整：去重、去未知 id、补齐缺失工具', () => {
    const n = normalizeToolboxLayout({ topbar: ['speech', 'speech', 'nope', 'twofa'], menu: ['android', 'x', 'twofa'] });
    expect(n.topbar).toEqual(['speech', 'vault']);
    expect(n.menu.slice(0, 2)).toEqual(['android', 'vault']);
    expect([...n.menu].sort()).toEqual([...TOOLBOX_TOOL_IDS].sort());
  });

  it('旧布尔存档按默认顺序迁移，缺字段取桌面默认', () => {
    localStorage.setItem(TOOLBOX_STORAGE_KEY, JSON.stringify({ twofa: false, browser: true, checkin: true, android: true }));
    const l = readSavedToolboxLayout()!;
    expect(l.topbar).toEqual(['browser', 'checkin', 'speech', 'android']);
    expect(placementOf(l).vault).toBe(false);
  });

  it('新存档优先于旧存档，保留顺序', () => {
    localStorage.setItem(TOOLBOX_STORAGE_KEY, JSON.stringify({ twofa: true, browser: true, checkin: true }));
    localStorage.setItem(TOOLBOX_LAYOUT_KEY, JSON.stringify({ topbar: ['android', 'twofa'], menu: [] }));
    expect(readSavedToolboxLayout()!.topbar).toEqual(['android', 'vault']);
  });

  it('坏存档返回 null', () => {
    localStorage.setItem(TOOLBOX_LAYOUT_KEY, '{oops');
    expect(readSavedToolboxLayout()).toBeNull();
  });

  it('按首次出现的位置合并顶栏和菜单中的保险箱入口', () => {
    const layout = normalizeToolboxLayout({
      topbar: ['twofa', 'browser', 'mail'],
      menu: ['files', 'login', 'browser', 'vault', 'twofa', 'mail'],
    });
    expect(layout.topbar).toEqual(['vault', 'browser']);
    expect(layout.menu.slice(0, 3)).toEqual(['files', 'vault', 'browser']);
    expect(layout.menu).toHaveLength(TOOLBOX_TOOL_IDS.length);
  });

  it.each(['vault', 'twofa', 'mail', 'login'])('旧布尔配置中 %s 开启时保留保险箱', (id) => {
    localStorage.setItem(TOOLBOX_STORAGE_KEY, JSON.stringify({ twofa: false, vault: false, [id]: true }));
    expect(readSavedToolboxLayout()?.topbar).toEqual(['vault', 'browser', 'speech']);
  });
});
