// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Decision } from '@cosyee/shared';
import { api } from './api';
import {
  applyDecisionResult, clearDecisions, decisionTitle, DECISIONS_CACHE_MAX, dropDecisions, ensureDecisions,
  hasDecisions, liveDecisions, peekDecisions, setActiveDecisionSession, setDecisions,
} from './decisions';

const d = (n: number, over: Partial<Decision> = {}): Decision => ({
  n, at: n, decision: `结论 ${n}`, reason: '', source: 'model', ...over,
});

afterEach(() => {
  clearDecisions();
  vi.restoreAllMocks();
});

describe('core/decisions 缓存', () => {
  it('内容不变不换引用，变了才换', () => {
    const a = [d(1), d(2)];
    expect(setDecisions('s', a)).toBe(a);
    expect(setDecisions('s', [d(1), d(2)])).toBe(a);
    expect(peekDecisions('s')).toBe(a);

    const changed = setDecisions('s', [d(1), d(2, { decision: '改了' })]);
    expect(changed).not.toBe(a);
    expect(peekDecisions('s')).toBe(changed);
  });

  it('applyDecisionResult 与 setDecisions 走同一条写入', () => {
    const items = [d(1), d(2)];
    applyDecisionResult('s', items);
    expect(peekDecisions('s')).toBe(items);
  });

  it('按会话隔离，LRU 最多 12 条', () => {
    for (let i = 0; i < DECISIONS_CACHE_MAX + 3; i++) setDecisions(`s${i}`, [d(i)]);
    let kept = 0;
    for (let i = 0; i < DECISIONS_CACHE_MAX + 3; i++) if (hasDecisions(`s${i}`)) kept++;
    expect(kept).toBe(DECISIONS_CACHE_MAX);
    expect(hasDecisions(`s${DECISIONS_CACHE_MAX + 2}`)).toBe(true);
    expect(hasDecisions('s0')).toBe(false);
  });

  it('活动会话不会被 LRU 挤掉', () => {
    setDecisions('active', [d(1)]);
    setActiveDecisionSession('active');
    for (let i = 0; i < DECISIONS_CACHE_MAX + 3; i++) setDecisions(`x${i}`, [d(i)]);
    expect(hasDecisions('active')).toBe(true);
  });

  it('dropDecisions 清掉单个会话，clearDecisions 清空全部', () => {
    setDecisions('a', [d(1)]);
    setDecisions('b', [d(2)]);
    dropDecisions('a');
    expect(hasDecisions('a')).toBe(false);
    expect(hasDecisions('b')).toBe(true);
    clearDecisions();
    expect(hasDecisions('b')).toBe(false);
  });

  it('ensureDecisions 已有缓存不发请求，并发只请求一次', async () => {
    const spy = vi.spyOn(api, 'decisions').mockResolvedValue({ items: [d(1)] });
    setDecisions('cached', [d(9)]);
    await ensureDecisions('cached');
    expect(spy).not.toHaveBeenCalled();

    await Promise.all([ensureDecisions('fresh'), ensureDecisions('fresh')]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(peekDecisions('fresh')).toHaveLength(1);
    await ensureDecisions('fresh');
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('liveDecisions / decisionTitle', () => {
  it('过滤掉被 replaces 指到的编号', () => {
    const items = [d(1), d(2, { replaces: 1 }), d(3)];
    expect(liveDecisions(items).map((x) => x.n)).toEqual([2, 3]);
  });

  it('取结论的第一行非空文字', () => {
    expect(decisionTitle('第一行\n第二行')).toBe('第一行');
    expect(decisionTitle('\n\n  有内容  \n后面')).toBe('有内容');
    expect(decisionTitle('')).toBe('');
  });

  it('胶囊标题去掉 Markdown 语法', () => {
    expect(decisionTitle('## 数据层统一走 **store**\n正文')).toBe('数据层统一走 store');
    expect(decisionTitle('- [x] 用 `core/decisions` 缓存')).toBe('用 core/decisions 缓存');
    expect(decisionTitle('> 见 [规范](https://x.y/z)')).toBe('见 规范');
    expect(decisionTitle('1. 第一条')).toBe('第一条');
    expect(decisionTitle('```ts\ncode')).toBe('code');
  });
});
