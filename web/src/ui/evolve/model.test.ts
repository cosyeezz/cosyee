import { describe, expect, it } from 'vitest';
import type { EvolveIssue } from '@cosyee/shared';
import { collapseDiff, diffLines, diffStat, fmtMs, fmtRate, isIssueList, isStats, taskText } from './model';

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
  });
});
