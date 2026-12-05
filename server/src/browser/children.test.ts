import { describe, expect, it } from 'vitest';
import { classifyOwned, pagesOf, shownChildTabs, tabsOfSession, targetInfosOf, type RawTab, type TargetInfo } from './children.js';

const id = (n: number) => n.toString(16).toUpperCase().padStart(32, '0');
const MAIN = id(1);
const A = id(2);
const B = id(3);
const POP = id(4);
const POP2 = id(5);
const tab = (targetId: string, active: boolean, url = 'data:x'): RawTab => ({ targetId, url, title: '', active });
const info = (targetId: string, openerId?: string): TargetInfo => ({ targetId, url: 'u', title: 't', ...(openerId ? { openerId } : {}) });

describe('子代理标签页归属', () => {
  it('子会话里是活动页、主会话没有的 = 它绑定的标签页；每个子会话的列表里都有整个浏览器的页，别人的不算', () => {
    const lists = new Map([
      ['s-a', [tab(MAIN, false), tab(A, true), tab(B, false)]],
      ['s-b', [tab(MAIN, false), tab(A, false), tab(B, true)]],
    ]);
    const owned = classifyOwned(new Map(), new Set([MAIN]), lists, [info(MAIN), info(A), info(B)]);
    expect(owned.get(A)).toBe('s-a');
    expect(owned.get(B)).toBe('s-b');
    expect(owned.has(MAIN)).toBe(false);
  });

  it('被主会话接管的 pin 页（主会话 tab list 里也有）仍归子会话；主会话已确认在用的页（mainKeep）不算', () => {
    const lists = new Map([['s-a', [tab(MAIN, false), tab(A, true)]]]);
    const targets = [info(MAIN), info(A)];
    expect(classifyOwned(new Map(), new Set([MAIN, A]), lists, targets, new Set([MAIN])).get(A)).toBe('s-a');
    const lists2 = new Map([['s-a', [tab(MAIN, true)]]]);
    expect(classifyOwned(new Map(), new Set([MAIN]), lists2, [info(MAIN)], new Set([MAIN])).has(MAIN)).toBe(false);
  });

  it('弹窗（主会话会接管成活动页）沿 openerId 归到打开它的子代理，弹窗里再弹窗也是', () => {
    const lists = new Map([['s-a', [tab(MAIN, false), tab(A, true), tab(POP, false)]]]);
    const targets = [info(MAIN), info(A), info(POP, A), info(POP2, POP)];
    const owned = classifyOwned(new Map(), new Set([MAIN, POP, POP2]), lists, targets);
    expect([...owned.entries()].sort()).toEqual([[A, 's-a'], [POP, 's-a'], [POP2, 's-a']].sort());
    // 用户自己（主会话）开的页没有 opener，不归子代理
    expect(classifyOwned(new Map(), new Set([MAIN, POP]), lists, [info(MAIN), info(A), info(POP)]).has(POP)).toBe(false);
  });

  it('归属是粘性的（子会话后来切走也不丢），标签页没了或子会话没了就清掉', () => {
    const prev = new Map([[A, 's-a'], [POP, 's-a']]);
    const lists = new Map([['s-a', [tab(MAIN, false), tab(POP, true)]]]);
    const owned = classifyOwned(prev, new Set([MAIN]), lists, [info(MAIN), info(A), info(POP)]);
    expect(owned.get(A)).toBe('s-a');
    expect(classifyOwned(prev, new Set([MAIN]), lists, [info(MAIN), info(POP)]).has(A)).toBe(false);
    expect(classifyOwned(prev, new Set([MAIN]), new Map(), [info(MAIN), info(A)]).size).toBe(0);
  });

  it('面板上每个子会话只显示一个标签（它绑定的活动页），带来源调用方和 CDP 里的真标题', () => {
    const lists = new Map([['cosyee-c-job1', [tab(A, true), tab(POP, false)]]]);
    const owned = new Map([[A, 'cosyee-c-job1'], [POP, 'cosyee-c-job1']]);
    const shown = shownChildTabs(owned, lists, [{ targetId: A, url: 'https://e.com/', title: '真标题' }], (s) => s.replace('cosyee-c-', ''));
    expect(shown).toEqual([{ targetId: A, url: 'https://e.com/', title: '真标题', active: false, session: 'cosyee-c-job1', caller: 'job1' }]);
    expect(tabsOfSession(owned, 'cosyee-c-job1').sort()).toEqual([A, POP].sort());
    expect(tabsOfSession(owned, 'other')).toEqual([]);
  });

  it('pagesOf / targetInfosOf 只留页面并校验 targetId', () => {
    expect(pagesOf([{ type: 'page', targetId: A, url: 'u', title: 't', active: true }, { type: 'service_worker', targetId: B }, { type: 'page', targetId: 'bad' }, null])).toEqual([
      { targetId: A, url: 'u', title: 't', active: true },
    ]);
    expect(targetInfosOf([{ type: 'page', targetId: POP, url: 'u', title: 't', openerId: A }, { type: 'iframe', targetId: B }])).toEqual([{ targetId: POP, url: 'u', title: 't', openerId: A }]);
  });
});
