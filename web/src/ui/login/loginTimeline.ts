import type { KeepLoginCheckRecord, KeepLoginItem, KeepLoginStatus } from '@cosyee/shared';

export function when(time?: number) {
  return time ? new Date(time).toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }) : '尚未检查';
}

export function recentTime(time: number | undefined, now: number) {
  if (!time) return '尚未检查';
  const date = new Date(time);
  if (date.toDateString() !== new Date(now).toDateString()) return when(time);
  return '今天 ' + date.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
}

interface Period {
  first: number;
  last: number;
  end?: KeepLoginStatus;
  manual?: boolean;
}

/** 只合并连续的已登录证据。不把未核验的间隔、下次调度时间或当前时间计入时长。 */
export function confirmedPeriods(history: readonly KeepLoginCheckRecord[] = []): Period[] {
  const periods: Period[] = [];
  let open: Period | undefined;
  for (const event of [...history].sort((a, b) => a.at - b.at)) {
    if (event.status === 'in') {
      if (open) open.last = event.at;
      else {
        open = { first: event.at, last: event.at, manual: event.manual };
        periods.push(open);
      }
    } else if (open) {
      open.end = event.status;
      open = undefined;
    }
  }
  return periods.reverse();
}

export function duration(ms: number) {
  const mins = Math.floor(ms / 60000);
  const hours = Math.floor(mins / 60);
  const days = Math.floor(hours / 24);
  if (days) return days + ' 天' + (hours % 24 ? ' ' + hours % 24 + ' 小时' : '');
  if (hours) return hours + ' 小时' + (mins % 60 ? ' ' + mins % 60 + ' 分钟' : '');
  return mins ? mins + ' 分钟' : '不足 1 分钟';
}

export function holdingTime(item: KeepLoginItem) {
  if (item.status !== 'in' || item.conflict || !item.profile || !item.logicalId) return '—';
  const latest = confirmedPeriods(item.history)[0];
  if (!latest || latest.end || latest.first === latest.last) return '暂无时长';
  return '至少 ' + duration(latest.last - latest.first);
}
