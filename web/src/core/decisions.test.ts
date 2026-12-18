// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Decision } from '@cosyee/shared';
import { api } from './api';
import {
  clearDecisions, decisionTitle, DECISIONS_CACHE_MAX, dropDecisions, ensureDecisions,
  hasDecisions, peekDecisionArchived, peekDecisions, refreshDecisions, setActiveDecisionSession,
  setDecisionArchived, setDecisions,
} from './decisions';

const d = (n: number, over: Partial<Decision> = {}): Decision => ({
  at: n, text: `结论 ${n}`, ...over,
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

    const changed = setDecisions('s', [d(1), d(2, { text: '改了' })]);
    expect(changed).not.toBe(a);
    expect(peekDecisions('s')).toBe(changed);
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

  it('归档计数可随列表写入、单独更新，省略参数时保留；未加载时暂存不建空缓存', () => {
    setDecisionArchived('s', 2);
    expect(peekDecisionArchived('s')).toBe(2);
    expect(hasDecisions('s')).toBe(false);

    const a = [d(1)];
    expect(setDecisions('s', a)).toBe(a);
    expect(hasDecisions('s')).toBe(true);
    expect(peekDecisionArchived('s')).toBe(2);

    // 列表变了但未传归档计数：保留旧值；显式传则覆盖
    setDecisions('s', [d(2)]);
    expect(peekDecisionArchived('s')).toBe(2);
    setDecisions('s', [d(2)], 5);
    expect(peekDecisionArchived('s')).toBe(5);

    setDecisionArchived('s', 3);
    expect(peekDecisionArchived('s')).toBe(3);
    setDecisions('s', [d(2)]);
    expect(peekDecisionArchived('s')).toBe(3);

    clearDecisions();
    expect(peekDecisionArchived('s')).toBe(0);
  });

  it('ensureDecisions 已有缓存不发请求，并发只请求一次', async () => {
    const spy = vi.spyOn(api, 'decisions').mockResolvedValue({ items: [d(1)] });
    const archiveSpy = vi.spyOn(api, 'decisionArchive').mockResolvedValue({ archivedCount: 2, versions: [] });
    setDecisions('cached', [d(9)]);
    await ensureDecisions('cached');
    expect(spy).not.toHaveBeenCalled();
    expect(archiveSpy).not.toHaveBeenCalled();

    await Promise.all([ensureDecisions('fresh'), ensureDecisions('fresh')]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(archiveSpy).toHaveBeenCalledTimes(1);
    expect(archiveSpy).toHaveBeenCalledWith('fresh');
    expect(peekDecisions('fresh')).toHaveLength(1);
    expect(peekDecisionArchived('fresh')).toBe(2);
    await ensureDecisions('fresh');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(archiveSpy).toHaveBeenCalledTimes(1);
  });

  it('refreshDecisions 强制更新纪要与归档计数；归档接口失败时仍写入纪要', async () => {
    vi.spyOn(api, 'decisions')
      .mockResolvedValueOnce({ items: [d(1)] })
      .mockResolvedValueOnce({ items: [d(1), d(2)] });
    vi.spyOn(api, 'decisionArchive')
      .mockResolvedValueOnce({ archivedCount: 0, versions: [] })
      .mockResolvedValueOnce({ archivedCount: 4, versions: [] });
    await refreshDecisions('r');
    expect(peekDecisionArchived('r')).toBe(0);
    await refreshDecisions('r');
    expect(peekDecisions('r')).toHaveLength(2);
    expect(peekDecisionArchived('r')).toBe(4);

    vi.spyOn(api, 'decisions').mockResolvedValue({ items: [d(3)] });
    vi.spyOn(api, 'decisionArchive').mockRejectedValue(new Error('boom'));
    await ensureDecisions('fail');
    expect(peekDecisions('fail')).toHaveLength(1);
    expect(peekDecisionArchived('fail')).toBe(0);
  });
});

describe('decisionTitle', () => {
  it('取第一句（到第一个 。！？. 或换行，最多 40 字）', () => {
    expect(decisionTitle('第一行\n第二行')).toBe('第一行');
    expect(decisionTitle('\n\n  有内容  \n后面')).toBe('有内容');
    expect(decisionTitle('用 SQLite。因为单机免运维。')).toBe('用 SQLite');
    expect(decisionTitle('Use SQLite. It is simple.')).toBe('Use SQLite');
    expect(decisionTitle('改 assemble.ts 第 26 行。后面补充')).toBe('改 assemble.ts 第 26 行');
    expect(decisionTitle('确定不用 pnpm？是的')).toBe('确定不用 pnpm？');
    expect(decisionTitle('a'.repeat(50))).toBe(`${'a'.repeat(40)}…`);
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
