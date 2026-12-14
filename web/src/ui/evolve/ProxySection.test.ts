import { describe, expect, it } from 'vitest';
import type { ProxyStatus } from '@cosyee/shared';
import { classifyDirectEntry, LANG_OPTIONS, proxyBadge } from './ProxySection';
import { proxyDown } from '../app/ProxyBanner';

const st = (mode: ProxyStatus['mode'], reachable: boolean | null): ProxyStatus => ({
  mode, gatewayRunning: true, gatewayPort: 17890, portChanged: false,
  health: { upstream: 'http://127.0.0.1:7890', reachable, tcpCheckedAt: null, httpCheckedAt: null, httpOk: null },
  exit: null, chromeNeedsRestart: false, directSockets: 0,
  readiness: { state: mode === 'off' ? 'off' : reachable ? 'ready' : 'connecting', since: 0 },
});

describe('classifyDirectEntry', () => {
  it('单个 IP 补前缀长度，网段原样，其余当域名', () => {
    expect(classifyDirectEntry(' 1.2.3.4 ')).toEqual({ kind: 'cidr', value: '1.2.3.4/32' });
    expect(classifyDirectEntry('fd00::1')).toEqual({ kind: 'cidr', value: 'fd00::1/128' });
    expect(classifyDirectEntry('10.1.0.0/16')).toEqual({ kind: 'cidr', value: '10.1.0.0/16' });
    expect(classifyDirectEntry('Corp.Example.com')).toEqual({ kind: 'domain', value: 'corp.example.com' });
    expect(classifyDirectEntry('   ')).toBeNull();
  });
});

describe('代理状态', () => {
  it('徽标与不可达横幅', () => {
    expect(proxyBadge(null).text).toBe('未启用');
    expect(proxyBadge(st('off', null)).text).toBe('未启用');
    expect(proxyBadge(st('custom', true)).variant).toBe('ok');
    expect(proxyBadge(st('system', false)).variant).toBe('danger');
    expect(proxyBadge(st('system', null)).text).toBe('检测中');
    const blocked = { ...st('system', null), gatewayError: 'listen failed' };
    expect(proxyDown(blocked)).toBe(true);
    expect(proxyBadge(blocked).variant).toBe('danger');
    expect(proxyDown(st('system', false))).toBe(true);
    expect(proxyDown(st('off', false))).toBe(false);
    expect(proxyDown(st('custom', null))).toBe(false);
  });
});

describe('浏览器语言选项', () => {
  it('23 项，自动在首位、默认简体中文在列，带中文名', () => {
    expect(LANG_OPTIONS).toHaveLength(23);
    expect(LANG_OPTIONS[0]).toEqual({ value: 'auto', label: '跟随出口地区' });
    expect(LANG_OPTIONS.find((o) => o.value === 'ja-JP')?.label).toBe('日本語 · 日语');
    expect(new Set(LANG_OPTIONS.map((o) => o.value)).size).toBe(23);
  });
});
