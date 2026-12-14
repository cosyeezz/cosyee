// 5 段标准 cron 解析与下一次触发时间计算（本地时区，支持 DST 与月末边界）。
// 格式：分(0-59) 时(0-23) 日(1-31) 月(1-12) 周(0-7, 0/7=周日)
// 支持：* , - / ；日与周同时受限时按 Vixie cron「或」语义。

export interface ParsedCron {
  /** 原始表达式（已 trim） */
  readonly expr: string;
  readonly minutes: readonly number[];
  readonly hours: readonly number[];
  readonly doms: readonly number[];
  readonly months: readonly number[];
  readonly dows: readonly number[];
  readonly domSet: ReadonlySet<number>;
  readonly dowSet: ReadonlySet<number>;
  /** 日字段是否为受限（非 `*`） */
  readonly domRestricted: boolean;
  /** 周字段是否为受限（非 `*`） */
  readonly dowRestricted: boolean;
}

interface FieldSpec {
  readonly label: string;
  readonly min: number;
  readonly max: number;
  readonly normalize?: (v: number) => number;
}

const MINUTE_SPEC: FieldSpec = { label: '分钟', min: 0, max: 59 };
const HOUR_SPEC: FieldSpec = { label: '小时', min: 0, max: 23 };
const DOM_SPEC: FieldSpec = { label: '日期', min: 1, max: 31 };
const MONTH_SPEC: FieldSpec = { label: '月份', min: 1, max: 12 };
const DOW_SPEC: FieldSpec = { label: '星期', min: 0, max: 7, normalize: (v) => (v === 7 ? 0 : v) };

const DIGITS_RE = /^\d+$/;

function parseIntStrict(raw: string, spec: FieldSpec, fieldRaw: string): number {
  if (!DIGITS_RE.test(raw)) {
    throw new Error(`cron ${spec.label}字段包含非法数字 "${raw}"（完整字段: "${fieldRaw}"）`);
  }
  const n = Number(raw);
  if (n < spec.min || n > spec.max) {
    throw new Error(
      `cron ${spec.label}字段数值 ${n} 超出范围 [${spec.min}, ${spec.max}]（完整字段: "${fieldRaw}"）`,
    );
  }
  return n;
}

function parseField(raw: string, spec: FieldSpec): number[] {
  const values = new Set<number>();
  const parts = raw.split(',');

  for (const part of parts) {
    if (!part) {
      throw new Error(`cron ${spec.label}字段包含空项（完整字段: "${raw}"）`);
    }

    const slashParts = part.split('/');
    if (slashParts.length > 2) {
      throw new Error(`cron ${spec.label}字段步长语法非法 "${part}"（完整字段: "${raw}"）`);
    }

    const base = slashParts[0]!;
    const hasStep = slashParts.length === 2;
    let step = 1;
    if (hasStep) {
      const stepRaw = slashParts[1]!;
      if (!DIGITS_RE.test(stepRaw)) {
        throw new Error(`cron ${spec.label}字段步长 "${stepRaw}" 必须是正整数（完整字段: "${raw}"）`);
      }
      step = Number(stepRaw);
      if (step <= 0) {
        throw new Error(`cron ${spec.label}字段步长必须大于 0（完整字段: "${raw}"）`);
      }
    }

    let start: number;
    let end: number;

    if (base === '*') {
      start = spec.min;
      end = spec.max;
    } else if (base.includes('-')) {
      const dashParts = base.split('-');
      if (dashParts.length !== 2 || !dashParts[0] || !dashParts[1]) {
        throw new Error(`cron ${spec.label}字段范围语法非法 "${base}"（完整字段: "${raw}"）`);
      }
      start = parseIntStrict(dashParts[0], spec, raw);
      end = parseIntStrict(dashParts[1], spec, raw);
      if (start > end) {
        throw new Error(`cron ${spec.label}字段范围起点 ${start} 大于终点 ${end}（完整字段: "${raw}"）`);
      }
    } else {
      start = parseIntStrict(base, spec, raw);
      end = hasStep ? spec.max : start;
    }

    for (let v = start; v <= end; v += step) {
      values.add(spec.normalize ? spec.normalize(v) : v);
    }
  }

  if (values.size === 0) {
    throw new Error(`cron ${spec.label}字段解析结果为空（完整字段: "${raw}"）`);
  }

  return Array.from(values).sort((a, b) => a - b);
}

/**
 * 解析 5 段标准 cron 表达式（分 时 日 月 周）。
 * 表达式不合法时抛出带中文说明的 Error。
 */
export function parseCron(expr: string): ParsedCron {
  if (typeof expr !== 'string') {
    throw new Error('cron 表达式必须是字符串');
  }
  const trimmed = expr.trim();
  if (!trimmed) {
    throw new Error('cron 表达式不能为空');
  }
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`cron 表达式必须包含 5 段（分 时 日 月 周），实际为 ${fields.length} 段: "${trimmed}"`);
  }

  const [minRaw, hourRaw, domRaw, monthRaw, dowRaw] = fields as [string, string, string, string, string];
  const minutes = parseField(minRaw, MINUTE_SPEC);
  const hours = parseField(hourRaw, HOUR_SPEC);
  const doms = parseField(domRaw, DOM_SPEC);
  const months = parseField(monthRaw, MONTH_SPEC);
  const dows = parseField(dowRaw, DOW_SPEC);

  return {
    expr: trimmed,
    minutes,
    hours,
    doms,
    months,
    dows,
    domSet: new Set(doms),
    dowSet: new Set(dows),
    domRestricted: domRaw !== '*',
    dowRestricted: dowRaw !== '*',
  };
}

function daysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate();
}

function firstGe(sorted: readonly number[], target: number): number | undefined {
  for (let i = 0; i < sorted.length; i++) {
    const v = sorted[i]!;
    if (v >= target) return v;
  }
  return undefined;
}

function matchesWallClock(
  d: Date,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): boolean {
  return (
    d.getFullYear() === year &&
    d.getMonth() === month - 1 &&
    d.getDate() === day &&
    d.getHours() === hour &&
    d.getMinutes() === minute
  );
}

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

/**
 * 计算严格晚于 `after`（毫秒时间戳）的下一次 cron 触发时间（本地时区，整分钟）。
 * - 处理月末与闰年（例如 2 月 29 日、31 日）。
 * - 处理夏令时（DST）：春跳不存在的本地时刻跳过；秋退重复的本地时刻按时间顺序取首个严格大于 `after` 的时刻。
 */
export function nextCronTime(expr: string | ParsedCron, after: number): number {
  if (!Number.isFinite(after)) {
    throw new Error(`after 时间戳非法: ${String(after)}`);
  }
  const parsed = typeof expr === 'string' ? parseCron(expr) : expr;

  const startMs = Math.floor(after / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const start = new Date(startMs);
  let year = start.getFullYear();
  let month = start.getMonth() + 1;
  let day = start.getDate();
  let hour = start.getHours();
  let minute = start.getMinutes();

  // 覆盖含非闰世纪年（如 2096 -> 2104 间隔 8 年）在内的所有合法日期组合
  const maxYear = year + 10;

  while (year <= maxYear) {
    const nextMonth = firstGe(parsed.months, month);
    if (nextMonth === undefined) {
      year++;
      month = parsed.months[0]!;
      day = 1;
      hour = 0;
      minute = 0;
      continue;
    }
    if (nextMonth > month) {
      month = nextMonth;
      day = 1;
      hour = 0;
      minute = 0;
    }

    const dim = daysInMonth(year, month);
    if (day > dim) {
      month++;
      day = 1;
      hour = 0;
      minute = 0;
      if (month > 12) {
        year++;
        month = 1;
      }
      continue;
    }

    const dow = new Date(year, month - 1, day).getDay();
    const domMatch = parsed.domSet.has(day);
    const dowMatch = parsed.dowSet.has(dow);
    const dayOk =
      parsed.domRestricted && parsed.dowRestricted
        ? domMatch || dowMatch
        : parsed.domRestricted
          ? domMatch
          : parsed.dowRestricted
            ? dowMatch
            : true;

    if (!dayOk) {
      day++;
      hour = 0;
      minute = 0;
      continue;
    }

    const nextHour = firstGe(parsed.hours, hour);
    if (nextHour === undefined) {
      day++;
      hour = 0;
      minute = 0;
      continue;
    }
    if (nextHour > hour) {
      hour = nextHour;
      minute = 0;
    }

    // 回拨前的重复小时里，较小的墙钟分钟也可能在未来。比较整小时的候选，
    // 避免先返回第二个 01:00 而漏掉第一个 01:31。
    const repeated = hour === start.getHours() && day === start.getDate() &&
      matchesWallClock(new Date(startMs + HOUR_MS), year, month, day, hour, start.getMinutes());
    const nextMinute = firstGe(parsed.minutes, repeated ? 0 : minute);
    if (nextMinute === undefined) {
      hour++;
      minute = 0;
      if (hour > 23) {
        day++;
        hour = 0;
      }
      continue;
    }
    minute = nextMinute;

    let earliest = Infinity;
    for (const m of repeated ? parsed.minutes : [minute]) {
      const ts = new Date(year, month - 1, day, hour, m).getTime();
      for (const instant of [ts - HOUR_MS, ts, ts + HOUR_MS]) {
        if (instant > after && instant < earliest &&
            matchesWallClock(new Date(instant), year, month, day, hour, m)) {
          earliest = instant;
        }
      }
    }
    if (earliest < Infinity) return earliest;
    if (repeated) minute = 59;

    // DST 春跳不存在的时刻或已过期时刻：推进 1 分钟继续搜索
    minute++;
    if (minute > 59) {
      minute = 0;
      hour++;
      if (hour > 23) {
        hour = 0;
        day++;
      }
    }
  }

  throw new Error(`找不到满足 cron 表达式 "${parsed.expr}" 的下一次触发时间`);
}

/**
 * 连续计算严格晚于 `after` 的接下来 `n` 次 cron 触发时间（本地时区）。
 */
export function nextCronTimes(expr: string | ParsedCron, after: number, n: number): number[] {
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`触发次数 n 必须是非负整数，实际为: ${String(n)}`);
  }
  const parsed = typeof expr === 'string' ? parseCron(expr) : expr;
  const out: number[] = [];
  let cur = after;
  for (let i = 0; i < n; i++) {
    cur = nextCronTime(parsed, cur);
    out.push(cur);
  }
  return out;
}
