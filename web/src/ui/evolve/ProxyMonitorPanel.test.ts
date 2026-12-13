import { describe, expect, it } from 'vitest';
import type { ProxyMonitorView } from '@cosyee/shared';
import { CHECK_TONE, isProxyMonitorView, isSelfCheckResult, monitorLine } from './ProxyMonitorPanel';

const view = (over: Partial<ProxyMonitorView> = {}): ProxyMonitorView => ({
  enabled: true, running: true, method: 'poll', platform: 'win32', intervalMs: 2000,
  lastScanAt: 1, scanMs: 38, trackedPids: 41, events: [], recentCount: 0, ...over,
});

describe('ProxyMonitorPanel helpers', () => {
  it('describes monitor state', () => {
    expect(monitorLine(view(), false)).toBe('开启应用代理后才监控');
    expect(monitorLine(view({ enabled: false }), true)).toBe('已关闭');
    expect(monitorLine(view({ error: '辅助进程启动失败' }), true)).toBe('辅助进程启动失败');
    expect(monitorLine(view({ running: false }), true)).toBe('未运行');
    expect(monitorLine(view(), true)).toBe('每 2 秒扫描 · 跟踪 41 个进程 · 单次 38 ms');
    expect(monitorLine(view({ intervalMs: 1500, scanMs: null }), true)).toBe('每 1.5 秒扫描 · 跟踪 41 个进程');
  });

  it('maps check status to tone', () => {
    expect(CHECK_TONE).toEqual({ pass: 'ok', fail: 'danger', warn: 'warn', skip: 'muted' });
  });

  it('guards response shapes', () => {
    expect(isProxyMonitorView(view())).toBe(true);
    expect(isProxyMonitorView({ enabled: true })).toBe(false);
    expect(isProxyMonitorView(null)).toBe(false);
    expect(isSelfCheckResult({ at: 1, durationMs: 2, ok: true, items: [] })).toBe(true);
    expect(isSelfCheckResult(null)).toBe(false);
  });
});
