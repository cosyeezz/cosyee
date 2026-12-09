import { describe, expect, it } from 'vitest';
import type { RemoteSessionStats } from '@cosyee/shared';
import { fmtKbps, fmtMs, fmtPct, skippedCause, statsRows, statsSummary } from './sessionStats';

const base: RemoteSessionStats = {
  id: 'RDP-Tcp 0',
  clientIp: '100.1.1.1',
  resolution: '3840x2160',
  fps: 59.6,
  inputFps: 60,
  skipped: { client: 0, network: 0, server: 0 },
  encodeMs: 3.24,
  frameQuality: 90,
  rttMs: 18,
  bandwidthKbps: 45_000,
  lossPct: 0,
  sentKbps: 900,
  transport: 'udp',
  quality: 'good',
  at: 1,
};

describe('远程桌面会话指标格式', () => {
  it('单位换算', () => {
    expect(fmtKbps(800)).toBe('800 Kbps');
    expect(fmtKbps(45_000)).toBe('45 Mbps');
    expect(fmtKbps(2_500_000)).toBe('2.5 Gbps');
    expect(fmtKbps(null)).toBe('—');
    expect(fmtMs(3.24)).toBe('3.2 ms');
    expect(fmtMs(186.4)).toBe('186 ms');
    expect(fmtPct(0.05)).toBe('<0.1%');
    expect(fmtPct(0)).toBe('0%');
  });

  it('徽标短文案：帧率 · 延迟；静止时只显示延迟', () => {
    expect(statsSummary(base)).toBe('60 fps · 18 ms');
    expect(statsSummary({ ...base, quality: 'idle', fps: 0 })).toBe('静止 · 18 ms');
    expect(statsSummary({ ...base, rttMs: null })).toBe('60 fps');
  });

  it('跳帧原因取最多的一方', () => {
    expect(skippedCause(base)).toBeNull();
    expect(skippedCause({ ...base, skipped: { client: 1, network: 12, server: 3 } })).toBe('网络跟不上');
  });

  it('详情行：帧率、延迟（带传输方式）在前，跳帧最后占满一行', () => {
    const rows = statsRows({ ...base, skipped: { client: 0, network: 5, server: 0 } });
    expect(rows[0]![0]).toBe('帧率');
    expect(rows[1]).toEqual(['延迟 · UDP', '18 ms']);
    const last = rows[rows.length - 1]!;
    expect(last[0]).toBe('跳帧');
    expect(last[2]).toBe(true);
  });
});
