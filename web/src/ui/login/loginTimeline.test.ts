import { describe, expect, it } from 'vitest';
import type { KeepLoginCheckRecord, KeepLoginItem, KeepLoginStatus } from '@cosyee/shared';
import { confirmedPeriods, duration, holdingTime } from './loginTimeline';

const hour = 3600000;
const entry = (offset: number, status: KeepLoginStatus = 'in'): KeepLoginCheckRecord => ({
  at: offset * hour, status, reason: 'sample', ruleSource: 'builtin', ruleVersion: '1',
});
const item = { status: 'in', logicalId: 'l', profile: 'p', confirmedAt: 9 * hour } as KeepLoginItem;

describe('仅基于核验记录统计保持时间', () => {
  it('只有一个确认点时不使用当前时刻补出时长', () => {
    expect(holdingTime(item)).toBe('暂无时长');
    expect(holdingTime({ ...item, history: [entry(1)] })).toBe('暂无时长');
    expect(holdingTime({ ...item, status: 'out' })).toBe('—');
  });
  it.each(['out', 'unknown', 'error', 'mismatch'] as const)('%s 后不跨段合并，兼容乱序', status => {
    const history = [entry(4), entry(2), entry(3, status), entry(1), entry(9)];
    const snapshot = history.slice();
    expect(confirmedPeriods(history)).toMatchObject([
      { first: 4 * hour, last: 9 * hour },
      { first: hour, last: 2 * hour, end: status },
    ]);
    expect(holdingTime({ ...item, history })).toBe('至少 5 小时');
    expect(holdingTime({ ...item, history, conflict: true })).toBe('—');
    expect(history).toEqual(snapshot);
  });
  it('保留短时段和跨日的单位', () => {
    expect(duration(59000)).toBe('不足 1 分钟');
    expect(duration(6 * hour + 60000)).toBe('6 小时 1 分钟');
    expect(duration(55 * hour)).toBe('2 天 7 小时');
  });
});
