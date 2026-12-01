// 北京时间（Asia/Shanghai，UTC+8，无夏令时）日期边界与调度时间计算。

export const CST_OFFSET_MS = 8 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;
export const HOUR_MS = 60 * 60 * 1000;
export const MINUTE_MS = 60 * 1000;

/** 每天自动签到随机开始窗口：北京时间 08:00–10:00 */
export const AUTO_WINDOW_START_HOUR = 8;
export const AUTO_WINDOW_END_HOUR = 10;

/** 服务启动时若已过当天开始时间：启动后随机 2–6 分钟开始 */
export const LATE_START_MIN_MS = 2 * MINUTE_MS;
export const LATE_START_MAX_MS = 6 * MINUTE_MS;

/** 账号间自动签到间隔：10 分钟 + 随机 0–5 分钟 */
export const ACCOUNT_INTERVAL_MIN_MS = 10 * MINUTE_MS;
export const ACCOUNT_INTERVAL_JITTER_MS = 5 * MINUTE_MS;

/** 自动签到单账号：查状态后、签到前的随机等待 2–5 秒 */
export const PRE_CLAIM_MIN_MS = 2_000;
export const PRE_CLAIM_MAX_MS = 5_000;

/** GET /api/checkin?refresh=1 顺序查询状态时两次之间的随机间隔 300–800ms */
export const REFRESH_GAP_MIN_MS = 300;
export const REFRESH_GAP_MAX_MS = 800;

function clampUnit(r: number): number {
  if (!Number.isFinite(r) || r <= 0) return 0;
  if (r >= 1) return 1 - Number.EPSILON;
  return r;
}

function randBetween(minMs: number, maxMs: number, rand: () => number): number {
  const span = Math.max(0, maxMs - minMs);
  return minMs + Math.floor(clampUnit(rand()) * span);
}

/** 北京时间 YYYY-MM-DD */
export function beijingDateKey(ts: number): string {
  const d = new Date(ts + CST_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 北京时间当天 00:00:00.000 对应的 UTC 时间戳（毫秒） */
export function beijingDayStartMs(ts: number): number {
  const shifted = ts + CST_OFFSET_MS;
  const mod = ((shifted % DAY_MS) + DAY_MS) % DAY_MS;
  return shifted - mod - CST_OFFSET_MS;
}

/** 北京时间周几索引：周一 = 0 .. 周日 = 6（对应 weekProgress[0..6]） */
export function beijingWeekdayIndex(ts: number): number {
  const d = new Date(ts + CST_OFFSET_MS);
  return (d.getUTCDay() + 6) % 7;
}

/** 北京时间所属自然周（周一为首日）的周一日期字符串 YYYY-MM-DD */
export function beijingWeekStartKey(ts: number): string {
  const idx = beijingWeekdayIndex(ts);
  const dayStart = beijingDayStartMs(ts);
  return beijingDateKey(dayStart - idx * DAY_MS);
}

/** 由 YYYY-MM-DD 解析出该北京自然周的周一日期字符串；非法返回 null */
export function beijingWeekStartKeyFromDate(dateKey: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return null;
  const utcMidday = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 4, 0, 0); // 北京 12:00
  if (!Number.isFinite(utcMidday)) return null;
  return beijingWeekStartKey(utcMidday);
}

/** 当天自动签到随机开始时间（北京时间 08:00–10:00） */
export function computeDayStartMs(dayStartMs: number, rand: () => number): number {
  const start = dayStartMs + AUTO_WINDOW_START_HOUR * HOUR_MS;
  const end = dayStartMs + AUTO_WINDOW_END_HOUR * HOUR_MS;
  return randBetween(start, end, rand);
}

/** 启动已过当天开始时间时的延迟启动时刻（now + 2–6 分钟） */
export function computeLateStartMs(now: number, rand: () => number): number {
  return now + randBetween(LATE_START_MIN_MS, LATE_START_MAX_MS, rand);
}

/** 两个自动签到账号之间的间隔（10 分钟 + 随机 0–5 分钟 = 10–15 分钟） */
export function computeAccountIntervalMs(rand: () => number): number {
  return ACCOUNT_INTERVAL_MIN_MS + Math.floor(clampUnit(rand()) * ACCOUNT_INTERVAL_JITTER_MS);
}

/** 自动签到单账号查状态后、签到前的随机等待（2–5 秒） */
export function computePreClaimDelayMs(rand: () => number): number {
  return randBetween(PRE_CLAIM_MIN_MS, PRE_CLAIM_MAX_MS, rand);
}

/** refresh=1 顺序查状态两次请求间的随机间隔（300–800ms） */
export function computeRefreshGapMs(rand: () => number): number {
  return randBetween(REFRESH_GAP_MIN_MS, REFRESH_GAP_MAX_MS, rand);
}

/** Fisher-Yates 原地乱序副本 */
export function shuffle<T>(items: readonly T[], rand: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(clampUnit(rand()) * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/**
 * 本周签到进度：上游 week_progress 实测常为全 false，按连续天数补齐本周内连续签到的日子。
 * 今日已签时 streak 含今天；未签时 streak 截至昨天。
 */
export function mergeWeekWithStreak(upstream: boolean[], streakDays: number, checkedToday: boolean, ts: number): boolean[] {
  const week = upstream.slice(0, 7);
  while (week.length < 7) week.push(false);
  const todayIdx = beijingWeekdayIndex(ts);
  if (checkedToday) week[todayIdx] = true;
  const streak = Math.max(0, Math.floor(streakDays || 0));
  const end = checkedToday ? todayIdx : todayIdx - 1;
  for (let i = end, n = 0; i >= 0 && n < streak; i--, n++) week[i] = true;
  return week;
}
