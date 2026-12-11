import { describe, expect, it } from 'vitest';
import type { BrowserTabOwner, BrowserTransferTarget } from '@cosyee/shared';
import { groupTabs, ownerShort, statusText, transferRows } from './tabGroups';
import type { StreamTab } from './useBrowserStream';

const t = (targetId: string, owner?: BrowserTabOwner, extra: Partial<StreamTab> = {}): StreamTab => ({
  targetId,
  url: 'https://e/',
  title: targetId,
  active: false,
  ...(owner ? { owner } : {}),
  ...extra,
});

const user = (targetId: string) => t(targetId);
const ses = (caller: string, label: string, sessionId = caller) => ({ kind: 'session' as const, caller, label, sessionId });
const del = (caller: string, label: string) => ({ kind: 'delegate' as const, caller, label });

describe('页签按归属分组', () => {
  it('顺序：固定 → 用户 → 本会话 → 其他代理，组内保持浏览器顺序', () => {
    const tabs = [
      t('o1', ses('s2', '别的会话')),
      t('u1'),
      t('m1', ses('s1', '本会话')),
      t('o2', ses('s2', '别的会话')),
      t('u2'),
    ];
    const { groups } = groupTabs(tabs, [], 's1');
    expect(groups.map((g) => g.key)).toEqual(['main', 's1', 's2']);
    expect(groups.map((g) => g.label)).toEqual(['', '本会话', '别的会话']);
    expect(groups[0]!.tabs.map((x) => x.targetId)).toEqual(['u1', 'u2']);
    expect(groups[2]!.tabs.map((x) => x.targetId)).toEqual(['o1', 'o2']);
    expect(groups[1]!.current).toBe(true);
  });

  it('固定只认用户页签；被固定的页签已归别人时固定位显示为待重开', () => {
    const tabs = [t('a', ses('s1', 'A')), t('b')];
    const pins = [{ id: 'p1', url: 'https://a/', title: 'A', targetId: 'a' }];
    const { pinned, groups } = groupTabs(tabs, pins, null);
    expect(pinned).toEqual([{ pin: pins[0], tab: null }]);
    expect(groups.map((g) => g.key)).toEqual(['main', 's1']);
  });

  it('组内有 AI 指令的页签时标记', () => {
    const tabs = [t('a', ses('s1', 'A'), { ai: true }), t('b', ses('s1', 'A'))];
    expect(groupTabs(tabs, [], null).groups[0]!.ai).toBe(true);
    expect(groupTabs([t('b', ses('s1', 'A'))], [], null).groups[0]!.ai).toBe(false);
  });

  it('归属短名超出长度省略，用户叫「你」', () => {
    expect(ownerShort(null)).toBe('你');
    expect(ownerShort(del('d', '很长很长很长很长的子代理名字'))).toBe('很长很长很长很长的…');
    expect(ownerShort(del('d', '短名'))).toBe('短名');
  });

  it('状态文案', () => {
    expect(statusText(null)).toBeNull();
    expect(statusText({ paused: true, tabOwner: null, ai: { active: false } })).toEqual({ tone: 'paused', text: '你在操作这个页签' });
    expect(statusText({ paused: true, tabOwner: del('d', '子代理'), ai: { active: true } })).toEqual({ tone: 'paused', text: '你在操作，子代理 已暂停' });
    expect(statusText({ paused: false, tabOwner: null, ai: { active: true } })).toEqual({ tone: 'busy', text: 'AI 正在操作' });
    expect(statusText({ paused: false, tabOwner: null, ai: { active: true, caller: 's1', label: '写报告' } })).toEqual({ tone: 'busy', text: '写报告 正在操作' });
  });

  it('移交目标：会话在前，子代理缩进跟随，排除自己与用户', () => {
    const targets: BrowserTransferTarget[] = [
      { kind: 'user', caller: 'main', label: '你' },
      { ...ses('s1', 'A'), caller: 's1' },
      { ...del('d1', '子任务'), parentCaller: 's1' },
      { ...ses('s2', 'B'), caller: 's2' },
      { ...del('d2', '孤儿') },
    ];
    expect(transferRows(targets, 's2').map((r) => [r.target.caller, r.indent])).toEqual([
      ['s1', false],
      ['d1', true],
      ['d2', false],
    ]);
  });
});
