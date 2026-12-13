import { describe, expect, it } from 'vitest';
import type { ProxyMonitorView } from '@cosyee/shared';
import type { ProxyLeakEvent } from '@cosyee/shared';
import { CHECK_TONE, leakIdentity, isFakeIp, isProxyMonitorView, isSelfCheckResult, leakDirectTarget, monitorLine, optimizePrompt } from './ProxyMonitorPanel';

const ev = (over: Partial<ProxyLeakEvent> = {}): ProxyLeakEvent => ({
  id: 'e', pid: 1, name: 'x.exe', chain: ['node.exe', 'x.exe'], remote: '1.2.3.4', remotePort: 443, state: 'ESTABLISHED', firstAt: 1, lastAt: 2, count: 1, ...over,
});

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
    expect(t).toContain('ssh.exe（pid 9）→ 140.82.112.4:22（未识别到域名），3 次');
    expect(t).toContain('node.exe › ssh.exe');
    expect(t).toContain('[注意] ssh 走代理：找不到 connect.exe');
    expect(t).not.toContain('出口：ok');
    expect(t).toContain('直连列表');
  });

  it('优化提示词：带域名、fake-ip 说明与当前直连列表', () => {
    const t = optimizePrompt(
      [ev({ host: 'registry.npmjs.org', hostSource: 'dns-cache' }), ev({ id: 'f', remote: '198.18.0.12' })],
      null,
      { cidrs: ['10.9.0.0/16'], domains: ['douyin.com'] },
    )!;
    expect(t).toContain('→ registry.npmjs.org（1.2.3.4:443，域名取自系统 DNS 缓存）');
    expect(t).toContain('198.18.0.12:443（TUN fake-ip，真实目标未知）');
    expect(t).toContain('- 域名：douyin.com');
    expect(t).toContain('- 网段：10.9.0.0/16');
    expect(t).toContain('file:line');
  });

  it('有委派身份时优先切换后端，区分主会话和普通进程', () => {
    const delegate = ev({ kind: 'acp', backend: 'codebuddy', host: 'example.com' });
    expect(leakIdentity(delegate)).toBe('CodeBuddy 委派');
    expect(leakDirectTarget(delegate)).toEqual({ kind: 'backend', value: 'codebuddy' });
    expect(optimizePrompt([delegate], null)).toContain('backend=codebuddy, kind=acp');
    expect(leakIdentity(ev({ kind: 'claude-main' }))).toBe('Claude 主会话');
    expect(leakIdentity(ev())).toBe(ev().name);
  });

  it('域名优先于 IP，只有 IP 时添加单地址网段，跳过假 IP', () => {
    expect(leakDirectTarget(ev({ host: 'API.Example.com' }))).toEqual({ kind: 'domain', value: 'api.example.com' });
    expect(leakDirectTarget(ev())).toEqual({ kind: 'ip', value: '1.2.3.4/32' });
    expect(leakDirectTarget(ev({ remote: '2606:4700::1' }))).toEqual({ kind: 'ip', value: '2606:4700::1/128' });
    expect(leakDirectTarget(ev({ remote: '198.19.255.1' }))).toBeNull();
    expect(leakDirectTarget(ev({ remote: '198.18.0.1', host: 'a.com' }))).toEqual({ kind: 'domain', value: 'a.com' });
    expect(isFakeIp('198.18.0.1')).toBe(true);
    expect(isFakeIp('198.20.0.1')).toBe(false);
    expect(isFakeIp('8.198.18.1')).toBe(false);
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
