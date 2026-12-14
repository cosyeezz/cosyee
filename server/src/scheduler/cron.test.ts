import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { nextCronTime, nextCronTimes, parseCron } from './cron.js';

function localTs(year: number, month: number, day: number, hour = 0, minute = 0, second = 0, ms = 0): number {
  return new Date(year, month - 1, day, hour, minute, second, ms).getTime();
}

describe('cron: parseCron', () => {
  it('解析标准通配、单值、列表、范围、步长与周日 0/7 归一化', () => {
    const p1 = parseCron('* * * * *');
    expect(p1.minutes.length).toBe(60);
    expect(p1.hours.length).toBe(24);
    expect(p1.doms.length).toBe(31);
    expect(p1.months.length).toBe(12);
    expect(p1.dows).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(p1.domRestricted).toBe(false);
    expect(p1.dowRestricted).toBe(false);

    const p2 = parseCron('*/15 9-17/2 1,15 1,6,12 5-7');
    expect(p2.minutes).toEqual([0, 15, 30, 45]);
    expect(p2.hours).toEqual([9, 11, 13, 15, 17]);
    expect(p2.doms).toEqual([1, 15]);
    expect(p2.months).toEqual([1, 6, 12]);
    expect(p2.dows).toEqual([0, 5, 6]);
    expect(p2.domRestricted).toBe(true);
    expect(p2.dowRestricted).toBe(true);

    const p3 = parseCron('5/20 0 * * 7');
    expect(p3.minutes).toEqual([5, 25, 45]);
    expect(p3.dows).toEqual([0]);
  });

  it('非法表达式抛出带中文说明的错误', () => {
    const cases = [
      '',
      '   ',
      '* * * *',
      '* * * * * *',
      '60 * * * *',
      '* 24 * * *',
      '* * 0 * *',
      '* * 32 * *',
      '* * * 0 *',
      '* * * 13 *',
      '* * * * 8',
      '*/0 * * * *',
      '*/abc * * * *',
      '10-5 * * * *',
      '1,,2 * * * *',
      '*/2/3 * * * *',
      'abc * * * *',
    ];
    for (const expr of cases) {
      expect(() => parseCron(expr), `expr="${expr}"`).toThrow(/cron/);
    }
  });
});

describe('cron: nextCronTime & nextCronTimes', () => {
  it('返回严格晚于 after 的整分钟时刻', () => {
    const base = localTs(2026, 6, 10, 12, 30, 0, 0);
    expect(nextCronTime('30 12 * * *', base)).toBe(localTs(2026, 6, 11, 12, 30, 0, 0));

    const midMin = localTs(2026, 6, 10, 12, 29, 45, 500);
    expect(nextCronTime('30 12 * * *', midMin)).toBe(localTs(2026, 6, 10, 12, 30, 0, 0));

    const afterSec = localTs(2026, 6, 10, 12, 30, 1, 0);
    expect(nextCronTime('* * * * *', afterSec)).toBe(localTs(2026, 6, 10, 12, 31, 0, 0));
  });

  it('跨年、月末 31 日与闰年 2 月 29 日边界正确', () => {
    // 跨年
    const nye = localTs(2026, 12, 31, 23, 59, 0, 0);
    expect(nextCronTime('0 0 1 1 *', nye)).toBe(localTs(2027, 1, 1, 0, 0, 0, 0));

    // 每月 31 日跳过小月
    const jan31 = localTs(2026, 1, 31, 0, 0, 0, 0);
    const list31 = nextCronTimes('0 0 31 * *', jan31, 4);
    expect(list31).toEqual([
      localTs(2026, 3, 31, 0, 0),
      localTs(2026, 5, 31, 0, 0),
      localTs(2026, 7, 31, 0, 0),
      localTs(2026, 8, 31, 0, 0),
    ]);

    // 闰年 2 月 29 日
    const feb2025 = localTs(2025, 2, 1, 0, 0);
    expect(nextCronTime('0 0 29 2 *', feb2025)).toBe(localTs(2028, 2, 29, 0, 0));
  });

  it('不可能存在的日期组合（如 2 月 31 日）抛错而非死循环', () => {
    expect(() => nextCronTime('0 0 31 2 *', localTs(2026, 1, 1, 0, 0))).toThrow(/找不到满足 cron 表达式/);
  });

  it('日与周同时受限时按 Vixie cron「或」语义匹配', () => {
    // 2026-06-01 是周一；2026-06-15 也是周一，改用 2026-07：
    // 2026-07-01 周三，2026-07-06 周一，2026-07-10 周五，2026-07-13 周一
    // 表达式：每月 10 日 或 每周一 的 09:00
    const start = localTs(2026, 7, 1, 0, 0);
    const times = nextCronTimes('0 9 10 * 1', start, 3);
    expect(times).toEqual([
      localTs(2026, 7, 6, 9, 0), // 周一
      localTs(2026, 7, 10, 9, 0), // 10 日（周五）
      localTs(2026, 7, 13, 9, 0), // 周一
    ]);
  });

  it('仅周字段受限时周 0 与周 7 均只匹配周日', () => {
    const start = localTs(2026, 7, 1, 0, 0); // 周三
    const t0 = nextCronTime('0 8 * * 0', start);
    const t7 = nextCronTime('0 8 * * 7', start);
    expect(t0).toBe(localTs(2026, 7, 5, 8, 0));
    expect(t7).toBe(t0);
    expect(new Date(t0).getDay()).toBe(0);
  });

  it('nextCronTimes 支持 n=0 并校验非法 n', () => {
    const start = localTs(2026, 7, 1, 0, 0);
    expect(nextCronTimes('* * * * *', start, 0)).toEqual([]);
    expect(() => nextCronTimes('* * * * *', start, -1)).toThrow();
    expect(() => nextCronTimes('* * * * *', start, 1.5)).toThrow();
  });

  it('本地时区存在夏令时（DST）切换时正确处理春跳与秋退', () => {
    // 扫描 2026 年每天 00:00 的时区偏移，定位本地时区的春跳（偏移减小）与秋退（偏移增大）
    let springDay: Date | null = null;
    let fallDay: Date | null = null;
    for (let dayOfYear = 1; dayOfYear < 365; dayOfYear++) {
      const d0 = new Date(2026, 0, dayOfYear, 0, 0, 0, 0);
      const d1 = new Date(2026, 0, dayOfYear + 1, 0, 0, 0, 0);
      const diff = d1.getTimezoneOffset() - d0.getTimezoneOffset();
      if (diff < 0 && !springDay) springDay = d0;
      if (diff > 0 && !fallDay) fallDay = d0;
    }

    if (springDay) {
      // 找到春跳当天不存在的小时（例如 02:00 跳到 03:00）
      const y = springDay.getFullYear();
      const m = springDay.getMonth() + 1;
      const d = springDay.getDate();
      let missingHour = -1;
      for (let h = 0; h < 24; h++) {
        const probe = new Date(y, m - 1, d, h, 30, 0, 0);
        if (probe.getHours() !== h) {
          missingHour = h;
          break;
        }
      }
      if (missingHour >= 0) {
        const beforeGap = localTs(y, m, d, 0, 0);
        const next = nextCronTime(`30 ${missingHour} * * *`, beforeGap);
        const nd = new Date(next);
        // 不存在的春跳时刻被跳过，顺延到次日同一墙钟时刻
        expect(nd.getDate()).not.toBe(d);
        expect(nd.getHours()).toBe(missingHour);
        expect(nd.getMinutes()).toBe(30);
      }
    }

    if (fallDay) {
      // 找到秋退当天重复的小时（例如 01:00 出现两次）
      const y = fallDay.getFullYear();
      const m = fallDay.getMonth() + 1;
      const d = fallDay.getDate();
      const dayStart = new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
      // 逐分钟 cron 在秋退跨越时严格单调递增，且不卡死
      const seq = nextCronTimes('* * * * *', dayStart, 180);
      for (let i = 1; i < seq.length; i++) {
        expect(seq[i]! - seq[i - 1]!).toBe(60_000);
      }
    }
  });
});

it('C04 洛杉矶回拨按实际时间依次命中重复小时', () => {
  const output = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { nextCronTime } from '${new URL('./cron.ts', import.meta.url).href}';
    const after = Date.parse('2026-11-01T08:30:00Z');
    console.log(JSON.stringify(['30 1 * * *', '*/30 * * * *', '* * * * *']
      .map(expr => nextCronTime(expr, after))));
  `], { env: { ...process.env, TZ: 'America/Los_Angeles' }, encoding: 'utf8' });
  expect(JSON.parse(output)).toEqual([
    Date.parse('2026-11-01T09:30:00Z'),
    Date.parse('2026-11-01T09:00:00Z'),
    Date.parse('2026-11-01T08:31:00Z'),
  ]);
});
