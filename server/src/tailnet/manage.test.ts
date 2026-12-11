import { describe, expect, it, vi } from 'vitest';
import type { TsStatus } from './cli.js';
import { ManageCallError, TailnetNodes, validHostname, type TailnetControllerStatus } from './nodes.js';

const status: TsStatus = {
  Version: '1.106.1',
  BackendState: 'Running',
  MagicDNSSuffix: 'tail1234.ts.net.',
  Self: { ID: 'nSelf', HostName: 'mac', DNSName: 'mac.tail1234.ts.net.', OS: 'macOS', TailscaleIPs: ['100.64.0.1', 'fd7a:115c:a1e0::1'] },
  Peer: {
    a: { ID: 'nWin', HostName: 'win', DNSName: 'win.tail1234.ts.net.', OS: 'windows', TailscaleIPs: ['100.64.0.2'], Online: true, LastSeen: '0001-01-01T00:00:00Z' },
    b: { ID: 'nPhone', HostName: 'phone', DNSName: 'phone.tail1234.ts.net.', OS: 'android', TailscaleIPs: ['100.64.0.3'], Online: true },
    c: { ID: 'nOld', HostName: 'old', DNSName: 'old.tail1234.ts.net.', OS: 'linux', TailscaleIPs: ['100.64.0.4'], Online: false, LastSeen: '2026-10-01T00:00:00Z' },
  },
};

const remote = { builtin: '1.106.1', cli: true, daemon: null, relayPort: null, os: 'windows' };

function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => handler(String(input), init)) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

describe('TailnetNodes', () => {
  it('hostname 规则与客户端一致', () => {
    expect(validHostname('my-pc')).toBe(true);
    expect(validHostname('-x')).toBe(false);
    expect(validHostname('a_b')).toBe(false);
    expect(validHostname('a'.repeat(64))).toBe(false);
  });

  it('列表只探测在线的桌面节点，离线和手机不发请求', async () => {
    const fetch = fakeFetch((url) => {
      if (url.startsWith('http://100.64.0.2:7879/manage/v1/tailnet/status')) return Response.json(remote);
      throw new TypeError('fetch failed');
    });
    const nodes = new TailnetNodes({ readStatus: async () => status, fetch, localBase: 'http://127.0.0.1:1' });
    const o = await nodes.overview();
    expect(o.tailnet).toBe('tail1234.ts.net');
    expect(o.self?.ip).toBe('100.64.0.1');
    expect(o.peers.map((p) => p.name)).toEqual(['phone', 'win', 'old']);
    expect(o.peers.find((p) => p.name === 'win')?.cosyee).toEqual(remote);
    expect(o.peers.find((p) => p.name === 'win')?.lastSeen).toBeNull();
    const urls = fetch.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes('100.64.0.3') || u.includes('100.64.0.4'))).toBe(false);
    // 30 秒内命中缓存
    await nodes.overview();
    expect(fetch.mock.calls.length).toBe(urls.length);
  });

  it('远程操作只接受 tailnet 里的节点，经对方 7879 执行', async () => {
    const fetch = fakeFetch((url, init) => {
      expect(url).toBe('http://100.64.0.2:7879/manage/v1/tailnet/relay');
      expect(init?.headers).toEqual({ 'Content-Type': 'application/json' });
      expect(JSON.parse(String(init?.body))).toEqual({ enabled: true });
      return Response.json({ relayPort: 41642 });
    });
    const nodes = new TailnetNodes({ readStatus: async () => status, fetch });
    await expect(nodes.rename('8.8.8.8', 'x')).rejects.toThrow('tailnet 里没有这个节点');
    await expect(nodes.rename('100.64.0.2', 'bad name')).rejects.toThrow('名称只能用');
    const r = await nodes.relay('100.64.0.2', true);
    expect(r.relayPort).toBe(41642);
    expect(r.node.name).toBe('win');
  });

  it('对方连不上时报 unreachable，老版本 404 提示升级', async () => {
    const down = new TailnetNodes({ readStatus: async () => status, fetch: fakeFetch(() => { throw new TypeError('fetch failed'); }) });
    await expect(down.restart('100.64.0.2')).rejects.toMatchObject({ unreachable: true });
    const old = new TailnetNodes({ readStatus: async () => status, fetch: fakeFetch(() => Response.json({ error: '未找到' }, { status: 404 })) });
    const err = await old.restart('100.64.0.2').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ManageCallError);
    expect((err as ManageCallError).message).toContain('版本太旧');
  });

  it('Windows 绕开 TUN 优先用 7879，本机不可达才写开关并重绑', async () => {
    const fetch = fakeFetch((url, init) => {
      expect(url).toMatch(/\/manage\/v1\/tailnet\/bypass-tun$/);
      if (url.includes('127.0.0.1')) throw new TypeError('offline');
      expect(JSON.parse(String(init?.body))).toEqual({ enabled: false });
      return Response.json({ bypassTun: false });
    });
    const writeBypassTun = vi.fn();
    const rebind = vi.fn(async () => {});
    const nodes = new TailnetNodes({ readStatus: async () => status, fetch, platform: 'win32', writeBypassTun, rebind, readBypassTun: () => false });
    await expect(nodes.bypassTun('100.64.0.2', false)).resolves.toMatchObject({ bypassTun: false });
    expect(writeBypassTun).not.toHaveBeenCalled();
    await expect(nodes.bypassTun('self', true)).resolves.toMatchObject({ bypassTun: true });
    expect(writeBypassTun).toHaveBeenCalledWith(true);
    expect(rebind).toHaveBeenCalledTimes(1);
    await expect(nodes.bypassTun('100.64.0.3', false)).rejects.toThrow('仅支持 Windows');
  });

  it('并发请求只探测一次候选节点，命中 30 秒缓存', async () => {
    let now = 100;
    const fetch = fakeFetch(() => Response.json(remote));
    const nodes = new TailnetNodes({ fetch, now: () => now });
    const candidate = ['100.64.0.2'];
    expect(await Promise.all([nodes.probeReachable(candidate), nodes.probeReachable(candidate)]))
      .toEqual([new Set(candidate), new Set(candidate)]);
    await nodes.probeReachable(candidate);
    expect(fetch).toHaveBeenCalledTimes(1);
    now += 30_000;
    await nodes.probeReachable(candidate);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('读不到本机状态时返回 error 而不是抛错', async () => {
    const nodes = new TailnetNodes({
      readStatus: async () => { throw new Error('找不到 tailscale 命令行'); },
      fetch: fakeFetch(() => { throw new TypeError('fetch failed'); }),
    });
    const o = await nodes.overview();
    expect(o.error).toBe('找不到 tailscale 命令行');
    expect(o.controller).toBeNull();
  });

  it('从本机 7879 读取 controller/status 并附加到 overview', async () => {
    let t = 1_000;
    let ctl: TailnetControllerStatus = { state: 'starting', connectingSecs: 10, authUrl: 'https://login.tailscale.com/a/test1', error: null };
    const fetch = fakeFetch((url) => {
      if (url === 'http://127.0.0.1:7879/manage/v1/tailnet/controller/status') return Response.json(ctl);
      if (url.startsWith('http://100.64.0.2:7879/manage/v1/tailnet/status')) return Response.json(remote);
      throw new TypeError('fetch failed');
    });
    const nodes = new TailnetNodes({ readStatus: async () => status, fetch, now: () => t });

    const o1 = await nodes.overview();
    expect(o1.tailnet).toBe('tail1234.ts.net');
    expect(o1.self?.ip).toBe('100.64.0.1');
    expect(o1.controller).toEqual(ctl);

    // force=true 绕过短缓存，读取最新状态
    ctl = { state: 'running', connectingSecs: null, authUrl: null, error: null };
    const o2 = await nodes.overview(true);
    expect(o2.controller).toEqual(ctl);

    // 超过短 TTL 后自动刷新
    ctl = { state: 'needs_login', connectingSecs: null, authUrl: 'https://login.tailscale.com/a/test2', error: null };
    t += 3_000;
    const o3 = await nodes.overview(false);
    expect(o3.controller).toEqual(ctl);
  });

  it('7879 不可达或响应非法时 controller 为 null 且不影响原有字段', async () => {
    const down = new TailnetNodes({
      readStatus: async () => status,
      fetch: fakeFetch((url) => {
        if (url.includes('/tailnet/controller/status')) throw new TypeError('connect ECONNREFUSED');
        if (url.startsWith('http://100.64.0.2:7879/manage/v1/tailnet/status')) return Response.json(remote);
        throw new TypeError('fetch failed');
      }),
    });
    const o1 = await down.overview();
    expect(o1.controller).toBeNull();
    expect(o1.tailnet).toBe('tail1234.ts.net');
    expect(o1.peers.find((p) => p.name === 'win')?.cosyee).toEqual(remote);

    const bad = new TailnetNodes({
      readStatus: async () => status,
      fetch: fakeFetch((url) => {
        if (url.includes('/tailnet/controller/status')) return Response.json({ state: 'unknown_state' });
        throw new TypeError('fetch failed');
      }),
    });
    const o2 = await bad.overview();
    expect(o2.controller).toBeNull();
    expect(o2.self?.ip).toBe('100.64.0.1');
  });

  it('本机 tailscale status 失败时仍返回 7879 controller 状态', async () => {
    const ctl = { state: 'needs_login', connectingSecs: null, authUrl: 'https://login.tailscale.com/a/xyz', error: null };
    const nodes = new TailnetNodes({
      readStatus: async () => { throw new Error('tailscaled 未就绪'); },
      fetch: fakeFetch((url) => {
        if (url.endsWith('/manage/v1/tailnet/controller/status')) return Response.json(ctl);
        throw new TypeError('fetch failed');
      }),
    });
    const o = await nodes.overview();
    expect(o.error).toBe('tailscaled 未就绪');
    expect(o.controller).toEqual(ctl);
  });
});
