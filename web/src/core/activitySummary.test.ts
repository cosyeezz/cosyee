import { beforeEach, describe, expect, it } from 'vitest';
import {
  ACTIVITY_CACHE_MAX,
  clearActivitySummary,
  hasActivitySummary,
  keepActivitySummaryFor,
  peekActivitySummary,
  setActiveActivitySession,
  setActivitySummary,
  type ActivitySummary,
} from './activitySummary';

function makeSummary(
  version: string,
  overrides: Partial<ActivitySummary> = {},
): ActivitySummary {
  return {
    version,
    subagents: [],
    skills: [],
    mcp: [],
    toolCalls: {},
    skillCalls: {},
    ...overrides,
  };
}

describe('activitySummary per-session LRU store', () => {
  beforeEach(() => {
    clearActivitySummary();
  });

  it('caches per session and preserves other sessions when switching via keepActivitySummaryFor', () => {
    const a = makeSummary('v1', { toolCalls: { Bash: { main: 2, sub: 0 } } });
    const b = makeSummary('v2', { toolCalls: { Read: { main: 5, sub: 1 } } });

    keepActivitySummaryFor('s1');
    setActivitySummary('s1', a);
    keepActivitySummaryFor('s2');
    setActivitySummary('s2', b);

    // 切回 s1 时两份缓存都还在，且引用不变
    keepActivitySummaryFor('s1');
    expect(hasActivitySummary('s1')).toBe(true);
    expect(hasActivitySummary('s2')).toBe(true);
    expect(peekActivitySummary('s1')).toBe(a);
    expect(peekActivitySummary('s2')).toBe(b);

    // 切到空（如新会话草稿）不清空已有缓存
    setActiveActivitySession(null);
    expect(peekActivitySummary('s1')).toBe(a);
    expect(peekActivitySummary('s2')).toBe(b);
  });

  it('evicts the least-recently-used session beyond ACTIVITY_CACHE_MAX (12)', () => {
    for (let i = 1; i <= ACTIVITY_CACHE_MAX; i++) {
      setActivitySummary(`s${i}`, makeSummary(`v${i}`));
    }
    expect(hasActivitySummary('s1')).toBe(true);
    expect(hasActivitySummary('s2')).toBe(true);

    // 访问 s1 刷新其 LRU 顺序，使 s2 成为最久未使用
    keepActivitySummaryFor('s1');

    // 写入第 13 条：应淘汰 s2，保留 s1 和 s13
    setActivitySummary('s13', makeSummary('v13'));
    expect(hasActivitySummary('s2')).toBe(false);
    expect(hasActivitySummary('s1')).toBe(true);
    expect(hasActivitySummary('s13')).toBe(true);
  });

  it('keeps the original object reference when incoming data has same version and delegate overlay', () => {
    const first = makeSummary('v1', {
      subagents: [
        { toolUseId: 't1', title: 'task 1', delegate: true, status: 'running', turn: 0 },
      ],
    });
    setActivitySummary('s1', first);

    // 内容等价的新对象：应保留 first 的引用
    const sameContent = makeSummary('v1', {
      subagents: [
        { toolUseId: 't1', title: 'task 1', delegate: true, status: 'running', turn: 0 },
      ],
    });
    setActivitySummary('s1', sameContent);
    expect(peekActivitySummary('s1')).toBe(first);

    // version 相同但委派实时状态变化：应更新为新引用
    const delegateDone = makeSummary('v1', {
      subagents: [
        { toolUseId: 't1', title: 'task 1', delegate: true, status: 'done', endedAt: 12345, turn: 0 },
      ],
    });
    setActivitySummary('s1', delegateDone);
    expect(peekActivitySummary('s1')).toBe(delegateDone);

    // version 变化：应更新为新引用
    const newerVersion = makeSummary('v2', {
      subagents: [
        { toolUseId: 't1', title: 'task 1', delegate: true, status: 'done', endedAt: 12345, turn: 0 },
      ],
    });
    setActivitySummary('s1', newerVersion);
    expect(peekActivitySummary('s1')).toBe(newerVersion);
  });

  it('同版本同一委派续接的新任务和更新的错误原因刷新缓存', () => {
    for (const [taskId, error] of [['t1', '超时'], ['t2', '超时'], ['t2', '实际原因']]) {
      const next = makeSummary('v1', { subagents: [{ toolUseId: 'a', title: '任务', delegate: true, taskId, status: 'error', error, turn: 0 }] });
      setActivitySummary('s1', next);
      expect(peekActivitySummary('s1')).toBe(next);
    }
  });

  it('falls back to structural comparison when version is empty', () => {
    const first = makeSummary('', { toolCalls: { Bash: { main: 1, sub: 0 } } });
    const same = makeSummary('', { toolCalls: { Bash: { main: 1, sub: 0 } } });
    const diff = makeSummary('', { toolCalls: { Bash: { main: 2, sub: 0 } } });

    setActivitySummary('s1', first);
    setActivitySummary('s1', same);
    expect(peekActivitySummary('s1')).toBe(first);

    setActivitySummary('s1', diff);
    expect(peekActivitySummary('s1')).toBe(diff);
  });

  it('removes a single session when set to null and clears all on clearActivitySummary', () => {
    setActivitySummary('s1', makeSummary('v1'));
    setActivitySummary('s2', makeSummary('v2'));

    setActivitySummary('s1', null);
    expect(hasActivitySummary('s1')).toBe(false);
    expect(hasActivitySummary('s2')).toBe(true);

    clearActivitySummary();
    expect(hasActivitySummary('s2')).toBe(false);
  });
});
