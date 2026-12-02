import { describe, expect, it, vi } from 'vitest';
import { fromLocal } from './http.js';
import { createTailnetIdentity, magicDnsShortName, servesPort, type TailscaleSelf } from './tailscaleHttps.js';

describe('magicDnsShortName', () => {
  it('取 MagicDNS 全名的第一段', () => {
    expect(magicDnsShortName('my-server.tail1234.ts.net.')).toBe('my-server');
    expect(magicDnsShortName('PC.tail1.ts.net')).toBe('pc');
    expect(magicDnsShortName('')).toBe('');
  });
});

describe('servesPort', () => {
  const dns = 'pc.tail1.ts.net';
  const cfg = (proxy: string) => ({ TCP: { '443': { HTTPS: true } }, Web: { [`${dns}:443`]: { Handlers: { '/': { Proxy: proxy } } } } });
  it('认得 tailscale serve 写入的几种反代写法', () => {
    expect(servesPort(cfg('http://127.0.0.1:7878'), dns, 7878)).toBe(true);
    expect(servesPort(cfg('http://localhost:7878'), dns, 7878)).toBe(true);
    expect(servesPort(cfg('127.0.0.1:7878'), dns, 7878)).toBe(true);
  });
  it('别的端口、别的路径、没有配置都不算', () => {
    expect(servesPort(cfg('http://127.0.0.1:17878'), dns, 7878)).toBe(false);
    expect(servesPort(cfg('http://127.0.0.1:8080'), dns, 7878)).toBe(false);
    expect(servesPort({}, dns, 7878)).toBe(false);
  });
});

describe('fromLocal：tailscale serve 反代来的请求按远程处理', () => {
  const req = (remoteAddress: string, headers: Record<string, string> = {}) =>
    ({ socket: { remoteAddress }, headers }) as unknown as import('node:http').IncomingMessage;
  it('本机直连算本机，tailnet 直连算远程', () => {
    expect(fromLocal(req('127.0.0.1'))).toBe(true);
    expect(fromLocal(req('::ffff:127.0.0.1'))).toBe(true);
    expect(fromLocal(req('100.106.9.14'))).toBe(false);
  });
  it('带 Tailscale-User-Login 或非回环 X-Forwarded-For 的回环连接算远程', () => {
    expect(fromLocal(req('127.0.0.1', { 'tailscale-user-login': 'a@b.c', 'x-forwarded-for': '100.1.2.3' }))).toBe(false);
    expect(fromLocal(req('127.0.0.1', { 'x-forwarded-for': '100.1.2.3' }))).toBe(false);
    expect(fromLocal(req('127.0.0.1', { 'x-forwarded-for': '127.0.0.1' }))).toBe(true);
  });
});

describe('createTailnetIdentity：运行时刷新 Tailscale 身份', () => {
  it('启动时未登录，之后登录补齐短名白名单、tailnetDns 和 httpsUrl，且不重复调 ensureHttps / 重复打日志', async () => {
    let current: TailscaleSelf | null = null;
    const setNames = vi.fn();
    const ensureHttps = vi.fn(async (_port: number, self: TailscaleSelf) => `https://${self.dns}`);
    const logs: string[] = [];

    const id = createTailnetIdentity({
      port: 7878,
      setNames,
      getSelf: async () => current,
      ensureHttps,
      log: (m) => logs.push(m),
    });

    // 首次：Tailscale 未登录
    await id.refresh();
    expect(id.tailnetDns).toBeNull();
    expect(id.httpsUrl).toBeNull();
    expect(setNames).not.toHaveBeenCalled();
    expect(ensureHttps).not.toHaveBeenCalled();
    expect(logs).toEqual([]);

    // 之后登录成功
    current = { dns: 'home-server.tail1.ts.net.', certDomains: ['home-server.tail1.ts.net'] };
    await id.refresh();
    expect(id.tailnetDns).toBe('home-server.tail1.ts.net');
    expect(id.httpsUrl).toBe('https://home-server.tail1.ts.net');
    expect(setNames).toHaveBeenCalledTimes(1);
    expect(setNames).toHaveBeenCalledWith(['home-server']);
    expect(ensureHttps).toHaveBeenCalledTimes(1);
    expect(logs).toEqual([
      'Cosyee（MagicDNS）: http://home-server:7878/',
      'Cosyee（HTTPS，可用语音输入）: https://home-server.tail1.ts.net/',
    ]);

    // 再次刷新：名字和 httpsUrl 都已拿到，不重复调 ensureHttps，不重复打日志
    await id.refresh();
    expect(setNames).toHaveBeenCalledTimes(1);
    expect(ensureHttps).toHaveBeenCalledTimes(1);
    expect(logs).toHaveLength(2);
  });

  it('机器改名时白名单与 tailnetDns 跟着换', async () => {
    let current: TailscaleSelf = { dns: 'home-server.tail1.ts.net', certDomains: ['home-server.tail1.ts.net'] };
    const setNames = vi.fn();
    const ensureHttps = vi.fn(async () => 'https://home-server.tail1.ts.net');
    const logs: string[] = [];

    const id = createTailnetIdentity({
      port: 7878,
      setNames,
      getSelf: async () => current,
      ensureHttps,
      log: (m) => logs.push(m),
    });

    await id.refresh();
    expect(setNames).toHaveBeenLastCalledWith(['home-server']);

    current = { dns: 'studio-box.tail1.ts.net', certDomains: ['studio-box.tail1.ts.net'] };
    await id.refresh();
    expect(setNames).toHaveBeenCalledTimes(2);
    expect(setNames).toHaveBeenLastCalledWith(['studio-box']);
    expect(id.tailnetDns).toBe('studio-box.tail1.ts.net');
    expect(logs).toContain('Cosyee（MagicDNS）: http://studio-box:7878/');
  });

  it('同一时间只跑一个 refresh，且出错吞掉不影响后续刷新', async () => {
    let release!: () => void;
    let calls = 0;
    const getSelf = vi.fn(async (): Promise<TailscaleSelf | null> => {
      calls++;
      if (calls === 1) {
        await new Promise<void>((r) => { release = r; });
        throw new Error('cli failed');
      }
      return { dns: 'recovered.tail1.ts.net', certDomains: [] };
    });
    const setNames = vi.fn();
    const ensureHttps = vi.fn(async () => null);

    const id = createTailnetIdentity({
      port: 7878,
      setNames,
      getSelf,
      ensureHttps,
      log: () => {},
    });

    const p1 = id.refresh();
    const p2 = id.refresh(); // 重入直接跳过
    release();
    await Promise.all([p1, p2]);
    expect(getSelf).toHaveBeenCalledTimes(1);
    expect(id.tailnetDns).toBeNull();

    // 异常后 inFlight 已复位，下一次可正常刷新
    await id.refresh();
    expect(getSelf).toHaveBeenCalledTimes(2);
    expect(setNames).toHaveBeenCalledWith(['recovered']);
    expect(id.tailnetDns).toBe('recovered.tail1.ts.net');
  });
});
