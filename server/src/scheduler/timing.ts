import type { ScheduleTaskSpec, ScheduleWindow } from '@cosyee/shared';
import { nextCronTime } from './cron.js';
import type { JobSchedule } from './types.js';

export function jobSchedule(trigger: ScheduleTaskSpec['trigger']): JobSchedule {
  switch (trigger.type) {
    case 'cron': return { kind: 'cron', expr: trigger.expr };
    case 'interval': return { kind: 'interval', everyMs: trigger.everyMs, jitterMs: trigger.jitterMs };
    case 'once': return { kind: 'once', at: trigger.at };
  }
}

export function nextRegular(spec: ScheduleTaskSpec, now: number): number | null {
  const { trigger } = spec;
  switch (trigger.type) {
    case 'once': return null;
    case 'cron': return nextCronTime(trigger.expr, now);
    case 'interval': return now + trigger.everyMs + Math.round(Math.random() * (trigger.jitterMs ?? 0));
  }
}

export function atMostUntil(spec: ScheduleTaskSpec, next: number | null): number | null {
  return next === null ? null : Math.min(next, spec.stop.until ?? Infinity);
}

const minutes = (s: string): number => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));

export function inWindow(window: ScheduleWindow, now: number): boolean {
  const date = new Date(now);
  const time = date.getHours() * 60 + date.getMinutes();
  const start = minutes(window.start);
  const end = minutes(window.end);
  const wrap = start > end;
  const day = (date.getDay() + (wrap && time < end ? 6 : 0)) % 7;
  return (!window.days || window.days.includes(day)) &&
    (start === end || (wrap ? time >= start || time < end : time >= start && time < end));
}

export function nextWindow(window: ScheduleWindow, now: number): number {
  // 扫描本地分钟，保留 DST 跳时和重复时刻的真实顺序。
  const start = Math.floor(now / 60_000) * 60_000 + 60_000;
  for (let i = 0; i < 8 * 24 * 60; i++) {
    const at = start + i * 60_000;
    if (inWindow(window, at)) return at;
  }
  return start + 7 * 24 * 60 * 60_000;
}

export function localDay(now: number): string {
  const d = new Date(now);
  return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
}

export function retryAt(now: number, failures: number): number {
  return now + Math.min(30 * 60_000, 30_000 * 2 ** (failures - 1));
}
