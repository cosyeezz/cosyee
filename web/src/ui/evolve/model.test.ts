import { describe, expect, it } from 'vitest';
import type { EvolveIssue } from '@cosyee/shared';
import { bugCommand, bugIssues, collapseDiff, diffLines, diffStat, EVOLVE_COMMAND, fmtMs, fmtRate, isIssueList, isStats, shortHash, taskText } from './model';

describe('diffLines', () => {
  it('行级增删，公共头尾保留', () => {
    const ops = diffLines('a\nb\nc\nd', 'a\nB\nc\nd\ne');
    expect(ops.map((o) => `${o.t}:${o.text}`)).toEqual(['same:a', 'del:b', 'add:B', 'same:c', 'same:d', 'add:e']);
    expect(diffStat(ops)).toEqual({ add: 2, del: 1 });
  });
  it('空文本', () => {
    expect(diffLines('', 'x').map((o) => o.t)).toEqual(['add']);
    expect(diffLines('x', '').map((o) => o.t)).toEqual(['del']);
    expect(diffLines('', '')).toEqual([]);
  });
  it('折叠未改动的远处行', () => {
    const before = Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n');
    const after = before.replace('l10', 'X');
    const rows = collapseDiff(diffLines(before, after), 2);
    expect(rows.filter((r) => r.t === 'gap')).toEqual([{ t: 'gap', n: 8 }, { t: 'gap', n: 7 }]);
  });
});

describe('响应校验', () => {
  it('不完整的响应不当成有效数据', () => {
    expect(isIssueList({})).toBe(false);
    expect(isIssueList({ issues: [], summary: { threshold: 3, targets: [], due: [], sourceMode: false } })).toBe(false);
    expect(isIssueList({ issues: [], summary: { enabled: true, threshold: 3, targets: [], due: [], sourceMode: false } })).toBe(true);
    expect(isStats({ byTool: [] })).toBe(false);
  });
});

describe('格式化', () => {
  it('耗时与错误率', () => {
    expect(fmtMs(850)).toBe('850 ms');
    expect(fmtMs(2500)).toBe('2.5 s');
    expect(fmtMs(undefined)).toBe('-');
    expect(fmtRate(1, 4)).toBe('25%');
    expect(fmtRate(0, 0)).toBe('-');
  });
});

describe('taskText', () => {
  it('包含标题、对象、建议和证据', () => {
    const issue: EvolveIssue = {
      id: 'i1', key: 'k', target: 'tool:bash', kind: 'slow_call', layer: 'code', severe: true, title: '构建命令超时',
      suggestion: '给 bash 加后台模式', count: 3, firstAt: 1, lastAt: 2, status: 'open',
      evidence: [{ at: 1, sessionId: 's1', calls: [{ tool: 'bash', summary: 'npm run build', status: 'ok', durationMs: 90_000 }] }],
    };
    const t = taskText(issue, 'bash 工具');
    expect(t).toContain('构建命令超时');
    expect(t).toContain('tool:bash');
    expect(t).toContain('严重问题');
    expect(t).toContain('给 bash 加后台模式');
    expect(t).toContain('npm run build');
    expect(t).toContain('编号：i1');
  });
});

describe('优化 / 解决 bug 的预填', () => {
  const base: EvolveIssue = {
    id: 'x', key: 'k', target: 'tool:bash', kind: 'stuck', layer: 'code', severe: false, title: 't',
    count: 1, firstAt: 1, lastAt: 1, status: 'open', evidence: [],
  };
  it('优化不带对象', () => {
    expect(EVOLVE_COMMAND).toBe('/cosyee:evolve');
  });
  it('只取未处理的源码层问题，严重的在前，其余按更新时间倒序', () => {
    const list = [
      { ...base, id: 'a', lastAt: 5 },
      { ...base, id: 'b', layer: 'text' as const, lastAt: 9 },
      { ...base, id: 'c', lastAt: 1, severe: true },
      { ...base, id: 'd', lastAt: 8 },
      { ...base, id: 'e', status: 'ignored' as const, lastAt: 9 },
    ];
    expect(bugIssues(list).map((i) => i.id)).toEqual(['c', 'd', 'a']);
  });
  it('第一行是 /cosyee:evolve bug，问题之间空一行', () => {
    const text = bugCommand([{ ...base, id: 'a', title: '甲' }, { ...base, id: 'b', title: '乙' }], () => '工具: bash');
    const parts = text.split('\n\n');
    expect(parts[0]).toBe('/cosyee:evolve bug');
    expect(parts).toHaveLength(3);
    expect(parts[1]).toContain('甲');
    expect(parts[1]).toContain('编号：a');
    expect(parts[2]).toContain('乙');
  });
  it('短哈希取 7 位', () => {
    expect(shortHash(' a3f9c21e8b04d7f6 ')).toBe('a3f9c21');
  });
});
