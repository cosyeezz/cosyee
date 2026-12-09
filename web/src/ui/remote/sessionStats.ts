// 远程桌面会话实时指标的展示格式（服务器下拉徽标与悬停详情；标题栏胶囊 titlebar.js 用同样的规则各写一份）。
import type { RemoteQuality, RemoteSessionStats } from '@cosyee/shared';
import type { StatusDotTone } from '../kit/StatusDot';

export const QUALITY_LABEL: Record<RemoteQuality, string> = { good: '好', fair: '一般', poor: '差', idle: '画面静止' };
export const QUALITY_TONE: Record<RemoteQuality, StatusDotTone> = { good: 'ok', fair: 'warn', poor: 'danger', idle: 'muted' };

const num = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v);

export function fmtFps(v: number | null): string {
  return num(v) ? `${Math.round(v)} fps` : '—';
}

export function fmtMs(v: number | null): string {
  if (!num(v)) return '—';
  return v < 10 ? `${Math.round(v * 10) / 10} ms` : `${Math.round(v)} ms`;
}

/** Kbps → 「12.3 Mbps」/「800 Kbps」 */
export function fmtKbps(v: number | null): string {
  if (!num(v)) return '—';
  if (v >= 1000_000) return `${Math.round(v / 100_000) / 10} Gbps`;
  if (v >= 1000) return `${Math.round(v / 100) / 10} Mbps`;
  return `${Math.round(v)} Kbps`;
}

export function fmtPct(v: number | null): string {
  if (!num(v)) return '—';
  return v > 0 && v < 0.1 ? '<0.1%' : `${Math.round(v * 10) / 10}%`;
}

/** 徽标短文案：「60 fps · 3 ms」；画面静止时只显示延迟 */
export function statsSummary(s: RemoteSessionStats): string {
  const rtt = num(s.rttMs) ? fmtMs(s.rttMs) : null;
  if (s.quality === 'idle' || !num(s.fps)) return rtt ? `静止 · ${rtt}` : '静止';
  return rtt ? `${fmtFps(s.fps)} · ${rtt}` : fmtFps(s.fps);
}

export function skippedTotal(s: RemoteSessionStats): number | null {
  const v = [s.skipped.client, s.skipped.network, s.skipped.server].filter(num);
  return v.length ? v.reduce((a, b) => a + b, 0) : null;
}

/** 跳帧最多的一方：client / network / server */
export function skippedCause(s: RemoteSessionStats): string | null {
  const parts: Array<[string, number | null]> = [
    ['客户端', s.skipped.client],
    ['网络', s.skipped.network],
    ['被控端', s.skipped.server],
  ];
  const top = parts.filter((p): p is [string, number] => num(p[1]) && p[1] >= 0.5).sort((a, b) => b[1] - a[1])[0];
  return top ? `${top[0]}跟不上` : null;
}

/** 悬停详情的各行：[名称, 值, 是否占满整行]；帧率、延迟在最前（放大显示），跳帧带原因放最后占满一行 */
export function statsRows(s: RemoteSessionStats): Array<[string, string, boolean?]> {
  const skip = skippedTotal(s);
  const cause = skippedCause(s);
  const rows: Array<[string, string, boolean?]> = [
    ['帧率', s.quality === 'idle' ? '画面静止' : fmtFps(s.fps)],
    [s.transport ? `延迟 · ${s.transport.toUpperCase()}` : '延迟', fmtMs(s.rttMs)],
    ['带宽', fmtKbps(s.bandwidthKbps)],
    ['发送', fmtKbps(s.sentKbps)],
    ['丢包', fmtPct(s.lossPct)],
    ['画质', num(s.frameQuality) ? `${Math.round(s.frameQuality)}` : '—'],
    ['编码', fmtMs(s.encodeMs)],
  ];
  if (s.resolution) rows.push(['分辨率', s.resolution.replace('x', '×')]);
  rows.push(['跳帧', num(skip) ? `${Math.round(skip)} 帧/秒${cause ? `，${cause}` : ''}` : '—', true]);
  return rows;
}
