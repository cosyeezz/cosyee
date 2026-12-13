import { describe, expect, it } from 'vitest';
import type { ProxyMonitorView } from '@cosyee/shared';
import { CHECK_TONE, isProxyMonitorView, isSelfCheckResult, monitorLine, optimizePrompt } from './ProxyMonitorPanel';

const view = (over: Partial<ProxyMonitorView> = {}): ProxyMonitorView => ({
  enabled: true, running: true, method: 'poll', platform: 'win32', intervalMs: 2000,
  lastScanAt: 1, scanMs: 38, trackedPids: 41, events: [], recentCount: 0, ...over,
});

describe('ProxyMonitorPanel helpers', () => {
  it('优化提示词：无事件无问题为 null；带直连事件与未通过的自检项', () => {
    expect(optimizePrompt([], null)).toBeNull();
    expect(optimizePrompt([], { at: 1, durationMs: 1, ok: true, items: [{ id: 'a', label: '出口', status: 'pass', detail: 'ok' }] })).toBeNull();
    const t = optimizePrompt(
      [{ id: 'e1', pid: 9, name: 'ssh.exe', chain: ['node.exe', 'ssh.exe'], remote: '140.82.112.4', remotePort: 22, state: 'ESTABLISHED', firstAt: 1, lastAt: 2, count: 3 }],
      { at: 1, durationMs: 1, ok: false, items: [{ id: 'b', label: 'ssh 走代理', status: 'warn', detail: '找不到 connect.exe' }, { id: 'c', label: '出口', status: 'pass', detail: 'ok' }] },
    )!;
    expect(t).toContain('ssh.exe（pid 9）→ 140.82.112.4:22，3 次');
    expect(t).toContain('node.exe › ssh.exe');
    expect(t).toContain('[注意] ssh 走代理：找不到 connect.exe');
    expect(t).not.toContain('出口：ok');
    expect(t).toContain('直连列表');
  });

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
