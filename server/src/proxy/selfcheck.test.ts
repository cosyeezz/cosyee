import { expect, it, vi } from 'vitest';
import type { ProxyMonitorView, ProxyStatus } from '@cosyee/shared';
import { exposed, selfCheck } from './selfcheck.js';

const ip = '1.2.3.4';
const status = { mode: 'system', gatewayPort: 1234, exit: { ip } } as ProxyStatus;
const deps = {
  gateway: async () => ip,
  child: async () => ({ method: 'curl', ip }),
  mail: () => [],
  claude: async () => [],
  ssh: () => 'ssh',
  monitor: () => ({ recentCount: 0, events: [] } as unknown as ProxyMonitorView),
};

it('关闭时不发探测，浏览器未运行时跳过两项', async () => {
  const gateway = vi.fn(deps.gateway);
  const off = await selfCheck({ ...status, mode: 'off' }, { ...deps, gateway });
  expect(off.items.map(i => i.status)).toEqual(['skip']);
  expect(gateway).not.toHaveBeenCalled();
  const result = await selfCheck(status, deps);
  expect(result.ok).toBe(true);
  expect(result.items.filter(i => i.status === 'skip').map(i => i.id)).toEqual(['chrome-exit', 'webrtc']);
});

it('各项独立，出口不一致和泄露失败，用户例外只警告', async () => {
  const result = await selfCheck({ ...status, chromeNeedsRestart: true }, {
    ...deps, ws: 'mock', ssh: () => null, mail: () => ['test'], claude: async () => ['HTTP_PROXY'],
    child: async () => ({ method: 'node', ip: '8.8.8.8' }),
    browser: async () => ({ chrome: { status: 'rejected', reason: new Error() },
      rtc: { status: 'fulfilled', value: [{ type: 'srflx', address: '8.8.8.8' }] } }),
    monitor: () => ({ recentCount: 1, events: [{ name: 'curl', remote: ip, remotePort: 80 }] } as ProxyMonitorView),
  });
  expect(result.ok).toBe(false);
  expect(result.items.map(i => i.status)).toEqual(['pass', 'fail', 'fail', 'fail', 'warn', 'warn', 'fail', 'warn', 'warn']);
  expect(result.items[1].detail).toContain('node');
  expect(result.items[6].detail).toContain('curl');
});

it('WebRTC 排除私网、mDNS 和一致的反射地址', () => {
  const hosts = ['192.168.1.1', 'fd00::1', 'x.local', '8.8.8.8'].map(address => ({ type: 'host', address }));
  expect(exposed([...hosts, { type: 'srflx', address: ip }], ip)).toEqual([hosts[3]]);
});

it('共用一个后台页，出口一致且只有设置警告时自检通过', async () => {
  const browser = vi.fn(async () => ({
    chrome: { status: 'fulfilled' as const, value: ip },
    rtc: { status: 'fulfilled' as const, value: [{ type: 'srflx', address: ip }] },
  }));
  const result = await selfCheck(status, { ...deps, ws: 'mock', browser, mail: () => ['account'] });
  expect(result.ok).toBe(true);
  expect(browser).toHaveBeenCalledTimes(1);
  expect(result.items.filter(i => i.status !== 'pass').map(i => i.id)).toEqual(['mail-exceptions']);
});

it('探测挂起时限时返回，其他项仍能完成', async () => {
  vi.useFakeTimers();
  try {
    const pending = selfCheck(status, { ...deps, gateway: () => new Promise<string>(() => {}) });
    await vi.advanceTimersByTimeAsync(25000);
    const result = await pending;
    expect(result.durationMs).toBeLessThanOrEqual(25000);
    expect(result.items[0].status).toBe('fail');
    expect(result.items[1].status).toBe('pass');
  } finally { vi.useRealTimers(); }
});
