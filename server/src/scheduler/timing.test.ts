import { describe, expect, it } from 'vitest';
import { atMostUntil, inWindow, jobSchedule, localDay, nextRegular, nextWindow, retryAt } from './timing.js';
import { baseSpec } from './fixtures.js';

// 本地时间构造，避免依赖运行机时区。2026-12-14 是周一。
const at = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m, 0, 0).getTime();

describe('inWindow', () => {
  it('同日窗口：左闭右开', () => {
    const w = { start: '09:00', end: '17:00' };
    expect(inWindow(w, at(14, 9, 0))).toBe(true);
    expect(inWindow(w, at(14, 16, 59))).toBe(true);
    expect(inWindow(w, at(14, 17, 0))).toBe(false);
    expect(inWindow(w, at(14, 8, 59))).toBe(false);
  });

  it('跨午夜窗口，星期归属于窗口开始那天', () => {
    const w = { start: '22:00', end: '06:00', days: [1] };
    expect(inWindow(w, at(14, 23, 0))).toBe(true);
    expect(inWindow(w, at(15, 5, 59))).toBe(true);
    expect(inWindow(w, at(15, 6, 0))).toBe(false);
    expect(inWindow(w, at(15, 23, 0))).toBe(false);
    expect(inWindow(w, at(14, 5, 0))).toBe(false);
  });

  it('days 过滤；start === end 视为全天', () => {
    expect(inWindow({ start: '00:00', end: '00:00', days: [1] }, at(14, 12))).toBe(true);
    expect(inWindow({ start: '00:00', end: '00:00', days: [2] }, at(14, 12))).toBe(false);
  });
});

describe('nextWindow', () => {
  it('返回下一个落入窗口的整分钟', () => {
    const w = { start: '09:00', end: '17:00' };
    expect(nextWindow(w, at(14, 8, 30) + 15_000)).toBe(at(14, 9, 0));
    expect(nextWindow(w, at(14, 18, 0))).toBe(at(15, 9, 0));
  });

  it('days 限制时跳到允许的星期', () => {
    expect(nextWindow({ start: '09:00', end: '10:00', days: [3] }, at(14, 12))).toBe(at(16, 9, 0));
  });
});

describe('nextRegular / jobSchedule / atMostUntil', () => {
  it('once 无后续；interval 加抖动范围；cron 取下一次', () => {
    const now = at(14, 12);
    expect(nextRegular(baseSpec({ trigger: { type: 'once', at: now + 1 } }), now)).toBeNull();
    const n = nextRegular(baseSpec({ trigger: { type: 'interval', everyMs: 60_000, jitterMs: 5000 } }), now)!;
    expect(n).toBeGreaterThanOrEqual(now + 60_000);
    expect(n).toBeLessThanOrEqual(now + 65_000);
    expect(nextRegular(baseSpec({ trigger: { type: 'cron', expr: '30 13 * * *' } }), now)).toBe(at(14, 13, 30));
  });

  it('jobSchedule 映射触发器', () => {
    expect(jobSchedule({ type: 'once', at: 5 })).toEqual({ kind: 'once', at: 5 });
    expect(jobSchedule({ type: 'cron', expr: '* * * * *' })).toEqual({ kind: 'cron', expr: '* * * * *' });
    expect(jobSchedule({ type: 'interval', everyMs: 1000, jitterMs: 2 })).toEqual({ kind: 'interval', everyMs: 1000, jitterMs: 2 });
  });

  it('atMostUntil 被 until 截断，null 保持', () => {
    expect(atMostUntil(baseSpec({ stop: { until: 100 } }), 500)).toBe(100);
    expect(atMostUntil(baseSpec({ stop: { until: 100 } }), 50)).toBe(50);
    expect(atMostUntil(baseSpec(), 500)).toBe(500);
    expect(atMostUntil(baseSpec(), null)).toBeNull();
  });
});

describe('退避与日期', () => {
  it('retryAt 指数退避，上限 30 分钟', () => {
    expect(retryAt(0, 1)).toBe(30_000);
    expect(retryAt(0, 2)).toBe(60_000);
    expect(retryAt(0, 3)).toBe(120_000);
    expect(retryAt(0, 20)).toBe(30 * 60_000);
  });

  it('localDay 按本地日期', () => {
    expect(localDay(at(14, 23, 59))).toBe('2026-12-14');
    expect(localDay(at(15, 0, 1))).toBe('2026-12-15');
  });
});
