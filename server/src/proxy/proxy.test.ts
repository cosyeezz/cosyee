import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import WebSocket from 'ws';
import { speechAgent } from '../speech/speechAgent.js';
import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent, ProxyAgent, fetch as undiciFetch, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { DEFAULT_DIRECT_CIDRS, DEFAULT_DIRECT_DOMAINS } from '@cosyee/shared';
import { createDirectMatcher, noProxyValue, parseCidr } from './match.js';
import { createRouteMatcher, ProxyGateway, type GatewayRoute } from './gateway.js';
import { connectViaUpstream, parseUpstream, type Upstream } from './upstream.js';
import { CosyeeDispatcher } from './dispatcher.js';
import { applyProxyEnv, childExtraEnv, gitSshCommand, resetProxyEnvForTest, withGatewayDomainEnv, withProxyChildEnv } from './env.js';
import { getProxyRuntime, resetProxyRuntimeForTest, setProxyRuntime, type ProxyRuntime } from './runtime.js';
import { chromeProxyArgs, cdpOverrides } from './chrome.js';
import { acceptLanguageFor, probeExit } from './exit.js';
import { mergeSettings, defaultProxySettings, normalizeSettings, ProxySettingsStore } from './settings.js';
import { FileSecretBackend, SubscriptionSecrets } from './kernel/secrets.js';
import { ProxyService } from './service.js';
import { cleanEnv } from '../cli/process.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

const listen = (srv: net.Server) => new Promise<number>((r) => srv.listen(0, '127.0.0.1', () => r((srv.address() as net.AddressInfo).port)));
const closeSrv = (srv: net.Server) => new Promise<void>((r) => srv.close(() => r()));

/** 极简 HTTP CONNECT 上游代理，记录收到的 CONNECT 目标 */
function fakeUpstream() {
  const seen: string[] = [];
  const srv = http.createServer((req, res) => {
    seen.push(`GET ${req.url}`);
    res.end('via-upstream');
  });
  srv.on('connect', (req, sock: net.Socket, head) => {
    seen.push(req.url ?? '');
    const [host, port] = (req.url ?? '').split(':');
    const up = net.connect(Number(port), host === 'example.test' ? '127.0.0.1' : host!, () => {
      sock.write('HTTP/1.1 200 OK\r\n\r\n');
      if (head.length) up.write(head);
      up.pipe(sock);
      sock.pipe(up);
    });
    up.on('error', () => sock.destroy());
  });
  return { srv, seen };
}

function origin(body = 'origin-ok') {
  const hits: string[] = [];
  const srv = http.createServer((req, res) => {
    hits.push(`${req.headers.host}${req.url}`);
    res.end(body);
  });
  return { srv, hits };
}

const rt = (over: Partial<ProxyRuntime> = {}): ProxyRuntime => ({
  mode: 'custom',
  gatewayPort: 18080,
  directCidrs: [...DEFAULT_DIRECT_CIDRS],
  directBackends: [],
  directDomains: [...DEFAULT_DIRECT_DOMAINS],
  browserLang: 'auto',
  exit: { ip: '1.2.3.4', country: 'US', timezone: 'America/Los_Angeles', acceptLanguage: 'en-US,en', source: 't', at: 1 },
  ...over,
});

describe('白名单匹配', () => {
  const m = createDirectMatcher(DEFAULT_DIRECT_CIDRS, [...DEFAULT_DIRECT_DOMAINS, 'corp.example']);
  it('显式映射单地址只匹配自身，网段仍按 IPv4 判定', () => {
    const host = '::ffff:192.0.2.1';
    for (const rule of [host, host + '/128']) {
      const matcher = createDirectMatcher([rule], []);
      expect(matcher.match(host)).toBe(true);
      expect(matcher.match('[::ffff:c000:201]')).toBe(true);
      expect(matcher.match('::ffff:192.0.2.2')).toBe(false);
      expect(matcher.match('192.0.2.1')).toBe(false);
    }
    expect(createDirectMatcher(['::/0'], []).match(host)).toBe(false);
    expect(createDirectMatcher(['192.0.2.0/24'], []).match(host)).toBe(true);
  });

  it('无效前缀不能放宽网关或 dispatcher 的直连范围', async () => {
    const invalid = ['', '10.0.0.1/', '10.0.0.1//', '10.0.0.1/0/1', '::/0/', '::/', '::/0x0', '::/+0', '::/0e0', '::/0.0', '::/ 0'];
    const valid = ['192.0.2.1', '2001:db8::1', '0.0.0.0/0', '::/0'];
    for (const c of invalid) {
      expect(parseCidr(c)).toBeNull();
      expect(() => mergeSettings(defaultProxySettings(), { directCidrs: [c] })).toThrow('CIDR');
    }
    expect(normalizeSettings({ directCidrs: [...invalid, ...valid] }).directCidrs).toEqual(valid);
    expect(mergeSettings(defaultProxySettings(), { directCidrs: valid }).directCidrs).toEqual(valid);
    const single = createDirectMatcher(valid.slice(0, 2), ['*.corp.test']);
    expect(single.match('192.0.2.1')).toBe(true);
    expect(single.match('192.0.2.2')).toBe(false);
    expect(single.match('2001:db8::1')).toBe(true);
    expect(single.match('2001:db8::2')).toBe(false);
    expect(single.match('api.corp.test')).toBe(true);
    const matcher = createDirectMatcher(valid.slice(2), []);
    expect(matcher.match('203.0.113.1')).toBe(true);
    expect(matcher.match('2001:db8::2')).toBe(true);
    const dispatcher = new CosyeeDispatcher(() => rt({ directCidrs: invalid }));
    try {
      expect(dispatcher.pick('https://203.0.113.1').via).toBe('gateway');
      expect(dispatcher.pick('https://[2001:db8::2]').via).toBe('gateway');
    } finally {
      await dispatcher.close();
    }
  });

  it('CIDR（v4 / v6 / 映射地址）', () => {
    for (const h of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.5', '100.100.1.1', '::1', '[fe80::1]', '::ffff:192.168.0.1', '169.254.1.1']) {
      expect(m.match(h), h).toBe(true);
    }
    for (const h of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '2001:db8::1', '160.79.104.10']) expect(m.match(h), h).toBe(false);
  });
  it('域名后缀', () => {
    for (const h of ['localhost', 'foo.local', 'my-pc.tail1234.ts.net', 'corp.example', 'a.corp.example', 'LOCALHOST.']) expect(m.match(h), h).toBe(true);
    for (const h of ['ts.net.evil.com', 'xcorp.example', 'api.anthropic.com', 'notlocal']) expect(m.match(h), h).toBe(false);
  });
  it('parseCidr 拒绝非法值', () => {
    expect(parseCidr('10.0.0.0/33')).toBeNull();
    expect(parseCidr('abc')).toBeNull();
    expect(parseCidr('fe80::/10')).not.toBeNull();
  });
  it('NO_PROXY 包含 CIDR 与域名', () => {
    const v = noProxyValue(['10.0.0.0/8'], ['.ts.net', 'localhost', 'example.org']);
    expect(v).not.toContain('example.org');
    expect(v.split(',')).toEqual(expect.arrayContaining(['10.0.0.0/8', 'ts.net', '.ts.net', 'localhost', '127.0.0.1']));
  });
});

describe('上游解析', () => {
  it('http / socks5 / 带认证', () => {
    expect(parseUpstream('http://127.0.0.1:7890')).toEqual({ kind: 'http', host: '127.0.0.1', port: 7890 });
    expect(parseUpstream('socks5://u:p%40@h:1080')).toEqual({ kind: 'socks5', host: 'h', port: 1080, user: 'u', pass: 'p@' });
    expect(parseUpstream('ftp://x:1')).toBeNull();
  });
  it('Proxy-Authorization 用户名', () => {
  });
});

describe('网关', () => {
  let up: ReturnType<typeof fakeUpstream>;
  let org: ReturnType<typeof origin>;
  let upPort: number;
  let orgPort: number;
  let gw: ProxyGateway;
  let route: GatewayRoute;
  const matcher = createDirectMatcher(['127.0.0.0/8'], ['localhost']);

  beforeEach(async () => {
    up = fakeUpstream();
    org = origin();
    upPort = await listen(up.srv);
    orgPort = await listen(org.srv);
    route = { mode: 'custom', matcher, upstream: { kind: 'http', host: '127.0.0.1', port: upPort } };
    gw = new ProxyGateway({ route: () => route });
    await gw.listen(0);
  });
  afterEach(async () => {
    await gw.close();
    await closeSrv(up.srv);
    await closeSrv(org.srv);
  });

  const viaGateway = (url: string, auth?: string) => {
    const agent = new ProxyAgent({ uri: `http://${auth ? `${auth}@` : ''}127.0.0.1:${gw.port}` });
    return undiciFetch(url, { dispatcher: agent }).finally(() => void agent.close());
  };

  it.each(['CONNECT example.test:443', 'GET http://example.test/'])('%s 拦截返回 403，不登记直连', async request => {
    route.matcher = createRouteMatcher({ ...defaultProxySettings(), mode: 'system', blockDomains: ['example.test'] }, { match: () => false });
    const client = net.connect(gw.port!, '127.0.0.1');
    try {
      client.write(request + ' HTTP/1.1\r\nHost: example.test\r\nConnection: close\r\n\r\n');
      const [reply] = await once(client, 'data');
      expect(String(reply)).toMatch(/^HTTP\/1\.1 403/);
      expect(String(reply)).toContain('被分流规则拦截');
      expect(gw.directSockets()).toEqual([]);
      expect(up.seen).toEqual([]);
    } finally { client.destroy(); }
  });

  it('规则下载即使目标在直连列表也经上游', async () => {
    route.matcher = createDirectMatcher([], ['example.test']);
    const agent = new ProxyAgent({ uri: 'http://127.0.0.1:' + gw.port, headers: { 'x-upstream-only': '1' } });
    try {
      const res = await undiciFetch('http://example.test:' + orgPort, { dispatcher: agent });
      expect(await res.text()).toBe('origin-ok');
      expect(up.seen).toHaveLength(1);
    } finally { await agent.close(); }
  });

  it('CONNECT 等待握手时客户端断开，一秒内释放上游且不触达源站', async () => {
    const peers = new Set<net.Socket>();
    const handshake = deferred<void>();
    const slow = net.createServer(sock => {
      peers.add(sock);
      sock.on('error', () => sock.destroy());
      sock.once('data', () => handshake.resolve());
      const timer = setTimeout(() => sock.write('HTTP/1.1 200 Connection Established\r\n\r\n'), 2000);
      sock.once('close', () => {
        clearTimeout(timer);
        peers.delete(sock);
      });
    });
    route.upstream = { kind: 'http', host: '127.0.0.1', port: await listen(slow) };
    const client = net.connect(gw.port!, '127.0.0.1');
    try {
      client.write('CONNECT 127.0.0.1:' + orgPort + ' HTTP/1.1\r\nHost: test\r\nx-upstream-only: 1\r\n\r\n');
      await handshake.promise;
      client.destroy();
      await vi.waitFor(() => expect(peers.size).toBe(0), { timeout: 1000 });
      expect(await promisify(org.srv.getConnections.bind(org.srv))()).toBe(0);
      expect(org.hits).toEqual([]);
    } finally {
      client.destroy();
      for (const peer of peers) peer.destroy();
      await closeSrv(slow);
    }
  });

  it('非白名单 CONNECT 经上游转发', async () => {
    // example.test 由假上游解析为 127.0.0.1；用 https 以外的端口走 CONNECT：ProxyAgent 对 http 目标也用 CONNECT 隧道
    const r = await viaGateway(`http://example.test:${orgPort}/a`);
    expect(await r.text()).toBe('origin-ok');
    expect(up.seen).toContain(`example.test:${orgPort}`);
  });

  it('白名单直连并登记，不经上游', async () => {
    const r = await viaGateway(`http://127.0.0.1:${orgPort}/b`);
    expect(await r.text()).toBe('origin-ok');
    expect(up.seen).toHaveLength(0);
  });

  it('启用时关闭旧直连隧道，保留允许的连接，上游故障后目标没有收到回退请求', async () => {
    route = { mode: 'off', matcher, upstream: null };
    const client = net.connect(gw.port!, '127.0.0.1');
    try {
      client.write(`CONNECT 127.0.0.1:${orgPort} HTTP/1.1\r\nHost: x\r\n\r\n`);
      const [reply] = await once(client, 'data');
      expect(String(reply)).toContain('200 Connection Established');
      route = { mode: 'system', matcher, upstream: null };
      gw.revokeDisallowedDirect();
      expect(gw.directSockets()).toHaveLength(1);
      route.matcher = createDirectMatcher([], []);
      const closed = once(client, 'close');
      gw.revokeDisallowedDirect();
      await closed;
      expect(gw.directSockets()).toHaveLength(0);
      await expect(viaGateway(`http://127.0.0.1:${orgPort}/blocked`)).rejects.toThrow();
      expect(org.hits).toEqual([]);
    } finally {
      client.destroy();
    }
  });

  it('用户名 direct 仍经上游', async () => {
    const s2 = net.connect(gw.port!, '127.0.0.1');
    await new Promise((r) => s2.once('connect', r));
    s2.write(`CONNECT example.test:${orgPort} HTTP/1.1\r\nHost: x\r\nProxy-Authorization: Basic ${Buffer.from('direct:').toString('base64')}\r\n\r\n`);
    const head = await new Promise<string>((r) => s2.once('data', (d) => r(d.toString())));
    expect(head).toMatch(/^HTTP\/1\.1 200/);
    expect(up.seen).toHaveLength(1);
    expect(gw.directSockets()).toHaveLength(0);
    s2.destroy();
  });

  it('上游不可达：CONNECT 返回 502，HTTP absolute-form 返回 502', async () => {
    await closeSrv(up.srv);
    up.srv = http.createServer();
    await listen(up.srv);
    route = { ...route, upstream: { kind: 'http', host: '127.0.0.1', port: 1 } as Upstream };
    await expect(viaGateway(`https://example.test:${orgPort}/`)).rejects.toThrow();
    const res = await new Promise<http.IncomingMessage & { body: string }>((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: gw.port!, path: `http://example.test:${orgPort}/x`, method: 'GET' }, (r) => {
        let b = '';
        r.on('data', (d) => (b += d));
        r.on('end', () => resolve(Object.assign(r, { body: b })));
      });
      req.end();
    });
    expect(res.statusCode).toBe(502);
    expect(res.body).toContain('Cosyee 代理不可达');
  });

  it('没有上游时拒绝（fail-closed），off 模式全部直连', async () => {
    route = { mode: 'system', matcher, upstream: null, upstreamError: '没有读到系统 HTTP 代理' };
    const r = await new Promise<number>((resolve) => {
      http.get({ host: '127.0.0.1', port: gw.port!, path: `http://example.test:${orgPort}/x` }, (res) => resolve(res.statusCode ?? 0));
    });
    expect(r).toBe(502);
    route = { mode: 'off', matcher, upstream: null };
    const r2 = await viaGateway(`http://localhost:${orgPort}/y`);
    expect(await r2.text()).toBe('origin-ok');
    expect(up.seen).toHaveLength(0);
  });

  it('HTTP absolute-form 经上游隧道转发', async () => {
    const body = await new Promise<string>((resolve) => {
      http.get({ host: '127.0.0.1', port: gw.port!, path: `http://example.test:${orgPort}/abs` }, (res) => {
        let b = '';
        res.on('data', (d) => (b += d));
        res.on('end', () => resolve(b));
      });
    });
    expect(body).toBe('origin-ok');
    expect(up.seen).toContain(`example.test:${orgPort}`);
    expect(org.hits).toContain(`example.test:${orgPort}/abs`);
  });
});

describe('CosyeeDispatcher', () => {
  afterEach(() => resetProxyRuntimeForTest());

  it('未生效全部直连；生效后白名单直连、其余经网关', () => {
    let cur = rt({ mode: 'off', gatewayPort: null });
    const d = new CosyeeDispatcher(() => cur, new Agent());
    expect(d.pick('https://api.anthropic.com').via).toBe('direct');
    cur = rt();
    expect(d.pick('https://api.anthropic.com').via).toBe('gateway');
    expect(d.pick('http://127.0.0.1:3000').via).toBe('direct');
    expect(d.pick('http://pc.tail1.ts.net').via).toBe('direct');
    expect(d.pick('http://192.168.1.2').via).toBe('direct');
    void d.close();
  });

  it('设为全局 dispatcher 后 Node 内置 fetch 经网关', async () => {
    const seen: string[] = [];
    const gwSrv = http.createServer((req, res) => {
      seen.push(req.url ?? '');
      res.end('from-gateway');
    });
    gwSrv.on('connect', (req, sock: net.Socket) => {
      seen.push(req.url ?? '');
      sock.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
    const port = await listen(gwSrv);
    const prev = getGlobalDispatcher();
    const direct = new Agent();
    const directDispatch = vi.spyOn(direct, 'dispatch').mockImplementation(() => {
      throw new Error('意外直连');
    });
    const d = new CosyeeDispatcher(() => rt({ gatewayPort: port }), direct);
    setGlobalDispatcher(d);
    try {
      // 内置 fetch（不是 undici 包的 fetch）
      await globalThis.fetch('http://not-whitelisted.example:81/p').catch(() => null);
      expect(seen.some((s) => s.includes('not-whitelisted.example'))).toBe(true);
      await expect(globalThis.fetch('https://api.github.com/')).rejects.toThrow();
      expect(seen).toContain('api.github.com:443');
      expect(directDispatch).not.toHaveBeenCalled();
    } finally {
      setGlobalDispatcher(prev);
      await d.close();
      await closeSrv(gwSrv);
    }
  });
});

describe('环境注入', () => {
  it('CodeBuddy 允许域名经网关直连并按 socket 登记，撤销后相同子进程环境不能再直达', async () => {
    const domains = [...DEFAULT_DIRECT_DOMAINS, 'allowed.test'];
    const route: GatewayRoute = { mode: 'kernel', matcher: createDirectMatcher([], domains), upstream: null };
    const gateway = new ProxyGateway({
      route: () => route,
      connectDirect: async (_host, port) => {
        const sock = net.connect(port, '127.0.0.1');
        await once(sock, 'connect');
        return sock;
      },
    });
    const seen: string[] = [];
    const target = http.createServer((req, res) => {
      const record = gateway.directSockets().find(s => s.localPort === req.socket.remotePort);
      seen.push(record?.host ?? 'unregistered');
      res.end('ok');
    });
    const port = await listen(target);
    await gateway.listen(0);
    try {
      const state = rt({ gatewayPort: gateway.port, directDomains: domains });
      const dispatcher = new CosyeeDispatcher(() => state);
      try {
        const url = 'http://service.allowed.test:' + port;
        expect(dispatcher.pick(url).via).toBe('gateway');
        expect(await (await undiciFetch(url, { dispatcher })).text()).toBe('ok');
        expect(seen.splice(0)).toEqual(['service.allowed.test']);
      } finally {
        await dispatcher.close();
      }
      const env = withGatewayDomainEnv(withProxyChildEnv({ ...process.env }, state), state);
      const run = (host: string) => promisify(execFile)(process.execPath, ['-e',
        'fetch(process.argv[1]).then(r=>r.text()).then(console.log).catch(()=>console.log("blocked"))',
        `http://${host}:${port}/`], { env, timeout: 5000, windowsHide: true }).then(r => r.stdout.trim());
      expect(await run('copilot.allowed.test')).toBe('ok');
      expect(await run('outside.test')).toBe('blocked');
      route.matcher = createDirectMatcher([], []);
      gateway.revokeDisallowedDirect();
      expect(await run('copilot.allowed.test')).toBe('blocked');
      expect(seen).toEqual(['copilot.allowed.test']);
      expect(withGatewayDomainEnv({}, { ...state, gatewayPort: null }).HTTPS_PROXY).toBe('http://127.0.0.1:1');
      expect(withGatewayDomainEnv({ NO_PROXY: '*' }, { ...state, mode: 'off' }).NO_PROXY).toBe('*');
    } finally {
      await gateway.close();
      await closeSrv(target);
    }
  });

  it('Node 子进程的内置 fetch 经过网关，拒绝及断开均不回落直连', async () => {
    const target = origin();
    const up = fakeUpstream();
    const url = `http://localhost:${await listen(target.srv)}/probe`;
    const route: GatewayRoute = {
      mode: 'custom', matcher: createDirectMatcher([], []),
      upstream: { kind: 'http', host: '127.0.0.1', port: await listen(up.srv) },
    };
    const gateway = new ProxyGateway({ route: () => route });
    await gateway.listen(0);
    const gatewayPort = gateway.port;
    const env = withProxyChildEnv({ ...process.env, NODE_USE_ENV_PROXY: '0' },
      rt({ gatewayPort, directDomains: [], directCidrs: [] }));
    const run = () => promisify(execFile)(process.execPath, ['-e',
      'fetch(process.argv[1]).then(async r => console.log(r.status, await r.text())).catch(() => console.log("failed"))',
      url], { env, timeout: 5000, windowsHide: true }).then(r => r.stdout.trim());
    try {
      expect(await run()).toBe('200 origin-ok');
      expect(up.seen).toEqual([new URL(url).host]);
      route.upstream = null;
      expect(await run()).toBe('failed');
      await gateway.close();
      expect(await run()).toBe('failed');
      expect(target.hits).toHaveLength(1);
    } finally {
      await gateway.close();
      await closeSrv(up.srv);
      await closeSrv(target.srv);
    }
  });

  const saved = { ...process.env };
  afterEach(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    resetProxyEnvForTest();
    resetProxyRuntimeForTest();
  });

  it('applyProxyEnv 写代理变量但不写 TZ；off 时恢复原值', () => {
    const tzBefore = process.env.TZ;
    process.env.HTTPS_PROXY = 'http://user-original:1';
    process.env.NODE_USE_ENV_PROXY = '0';
    applyProxyEnv(rt());
    expect(process.env.NODE_USE_ENV_PROXY).toBe('1');
    expect(process.env.HTTPS_PROXY).toBe('http://127.0.0.1:18080');
    expect(process.env.no_proxy).toContain('.ts.net');
    expect(process.env.TZ).toBe(tzBefore);
    applyProxyEnv(rt({ mode: 'off', gatewayPort: null }));
    expect(process.env.HTTPS_PROXY).toBe('http://user-original:1');
    expect(process.env.NODE_USE_ENV_PROXY).toBe('0');
    // Windows 的 process.env 不区分大小写
    if (process.platform !== 'win32') expect(process.env.https_proxy).toBeUndefined();
  });

  it('childExtraEnv：TZ、JAVA_TOOL_OPTIONS 追加、GIT_SSH_COMMAND 不覆盖用户值', () => {
    const e = childExtraEnv({ JAVA_TOOL_OPTIONS: '-Xmx1g -Dhttp.proxyHost=old' }, rt(), 'linux', { nc: () => true });
    expect(e.TZ).toBe('America/Los_Angeles');
    expect(e.JAVA_TOOL_OPTIONS).toMatch(/^-Xmx1g -Dhttp\.proxyHost=127\.0\.0\.1 /);
    expect(e.JAVA_TOOL_OPTIONS).not.toContain('old');
    expect(e.GIT_SSH_COMMAND).toContain('nc -X connect -x 127.0.0.1:18080');
    expect(childExtraEnv({ GIT_SSH_COMMAND: 'ssh -i k' }, rt(), 'linux', { nc: () => true }).GIT_SSH_COMMAND).toBeUndefined();
    expect(childExtraEnv({}, rt({ mode: 'off', gatewayPort: null }))).toEqual({});
  });

  it('gitSshCommand：Windows 找不到 connect.exe 时为 null', () => {
    expect(gitSshCommand(1, 'win32', () => null)).toBeNull();
    expect(gitSshCommand(1, 'win32', () => 'C:\\Git\\mingw64\\bin\\connect.exe')).toContain("'C:/Git/mingw64/bin/connect.exe' -H 127.0.0.1:1");
  });

  it('cleanEnv 在代理生效时叠加代理变量与 TZ，服务端 process.env.TZ 不变', () => {
    const tzBefore = process.env.TZ;
    setProxyRuntime(rt());
    const env = cleanEnv({ PATH: '/bin', CLAUDE_CODE_X: '1' });
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:18080');
    expect(env.TZ).toBe('America/Los_Angeles');
    expect(env.CLAUDE_CODE_X).toBeUndefined();
    expect(process.env.TZ).toBe(tzBefore);
    resetProxyRuntimeForTest();
    expect(cleanEnv({ PATH: '/bin' })).toEqual({ PATH: '/bin' });
  });

  it('withProxyChildEnv 替换大小写不同的旧代理变量', () => {
    const env = withProxyChildEnv({ Https_Proxy: 'http://old:1' }, rt(), 'linux');
    expect(env.Https_Proxy).toBeUndefined();
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:18080');
  });
});

describe('Chrome 参数与 CDP 覆盖', () => {
  it('生效时包含代理、WebRTC、QUIC、DNS 规则；未生效为空', () => {
    const a = chromeProxyArgs(rt({ directDomains: [...DEFAULT_DIRECT_DOMAINS, 'example.org'], directCidrs: ['10.0.0.0/8'] }));
    expect(a.join(' ')).not.toContain('example.org');
    expect(a.join(' ')).toContain('10.0.0.0/8');
    expect(a).toContain('--proxy-server=http://127.0.0.1:18080');
    expect(a).toContain('--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
    expect(a).toContain('--disable-quic');
    expect(a.find((x) => x.startsWith('--host-resolver-rules='))).toMatch(/MAP \* ~NOTFOUND , EXCLUDE localhost .*EXCLUDE \*\.ts\.net/);
    expect(chromeProxyArgs(rt({ mode: 'off', gatewayPort: null }))).toEqual([]);
  });
  it('auto 跟随出口', () => {
    expect(cdpOverrides(rt())).toEqual({ timezoneId: 'America/Los_Angeles', locale: 'en-US', acceptLanguage: 'en-US,en' });
  });
  it('代理关闭不下发语言', () => {
    expect(cdpOverrides(rt({ mode: 'off', browserLang: 'ja-JP' }))).toBeNull();
  });
  it('指定 ja-JP，出口未知也下发语言', () => {
    expect(cdpOverrides(rt({ browserLang: 'ja-JP', exit: null }))?.locale).toBe('ja-JP');
    expect(cdpOverrides(rt({ browserLang: 'ja-JP' }))).toEqual({ timezoneId: 'America/Los_Angeles', locale: 'ja-JP', acceptLanguage: 'ja-JP,ja,en' });
  });
});

describe('出口探测', () => {
  it('首个来源失败时换下一个', async () => {
    const calls: string[] = [];
    const info = await probeExit(async (url) => {
      calls.push(url);
      if (url.includes('ipinfo')) throw new Error('down');
      return { ok: true, status: 200, text: async () => JSON.stringify({ ip: '5.6.7.8', country_code: 'jp', timezone: 'Asia/Tokyo' }) };
    }, () => 42);
    expect(info).toEqual({ ip: '5.6.7.8', country: 'JP', timezone: 'Asia/Tokyo', acceptLanguage: 'ja-JP,ja,en', source: 'ipapi.co', at: 42 });
    expect(calls).toHaveLength(2);
    expect(acceptLanguageFor('ZZ')).toBe('en-US,en');
  });
});

describe('设置与服务', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-proxy-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    resetProxyRuntimeForTest();
  });

  it.each(['system', 'off'] as const)('构造后、启动前的全局代理分流：%s', async (mode) => {
    const store = new ProxySettingsStore(path.join(dir, 'settings.json'));
    store.save({ ...defaultProxySettings(), mode });
    const prev = getGlobalDispatcher();
    const svc = new ProxyService({ store, timers: false, readSystemProxy: async () => null });
    try {
      const dispatcher = getGlobalDispatcher() as CosyeeDispatcher;
      expect(dispatcher).toBeInstanceOf(CosyeeDispatcher);
      const pick = () => dispatcher.pick('https://api.github.com');
      if (mode === 'off') {
        expect(pick().via).toBe('direct');
        return;
      }
      expect(getProxyRuntime()).toMatchObject({ mode, gatewayPort: null, gatewayError: expect.stringContaining('启动中') });
      expect(pick).toThrow('已阻断外网');
      expect(process.env.HTTPS_PROXY).toBe('http://127.0.0.1:1');
      await svc.start();
      expect(getProxyRuntime().gatewayError).toBeUndefined();
      expect(pick().via).toBe('gateway');
      expect(process.env.HTTPS_PROXY).toBe(`http://127.0.0.1:${getProxyRuntime().gatewayPort}`);
    } finally {
      await svc.stop();
      setGlobalDispatcher(prev);
      resetProxyRuntimeForTest();
      applyProxyEnv();
      resetProxyEnvForTest();
    }
  });

  async function coldProxy(upstreamWaitMs = 10_000) {
    const store = new ProxySettingsStore(path.join(dir, 'settings.json'));
    store.save({ ...defaultProxySettings(), mode: 'kernel' });
    const svc = new ProxyService({
      store, timers: false, applyGlobals: false, upstreamWaitMs,
      probe204: async () => true, probeExit: async () => { throw new Error('offline'); },
    });
    await svc.start();
    const connect = async (target = 'example.test:443') => {
      const sock = net.connect(svc.status().gatewayPort!, '127.0.0.1');
      try {
        sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: x\r\n\r\n`);
        return String((await once(sock, 'data'))[0]);
      } finally {
        sock.destroy();
      }
    };
    return { svc, connect };
  }

  it('冷启动 upstream 为空，内核就绪后 CONNECT 成功', async () => {
    const { svc, connect } = await coldProxy();
    const upstream = http.createServer();
    upstream.on('connect', (_, sock) => sock.end('HTTP/1.1 200 OK\r\n\r\n'));
    const port = await listen(upstream);
    try {
      const route = svc.route();
      const wait = vi.spyOn(route, 'waitUpstream');
      const snapshot = vi.spyOn(svc, 'route').mockReturnValue(route);
      const requests = [connect(), connect()];
      await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(2));
      snapshot.mockRestore();
      vi.spyOn(svc.kernel, 'upstream').mockReturnValue({ upstream: { kind: 'http', host: '127.0.0.1', port } });
      vi.spyOn(svc.kernel, 'selectedReady').mockReturnValue(true);
      await svc.kernel.apply();
      await vi.waitFor(() => expect(svc.status().readiness.state).toBe('ready'));
      for (const response of await Promise.all(requests)) expect(response).toContain('200');
    } finally {
      await svc.stop();
      await closeSrv(upstream);
    }
  });

  it('冷启动本地入站 ECONNREFUSED 后重试 CONNECT', async () => {
    const { svc, connect } = await coldProxy();
    const upstream = http.createServer();
    upstream.on('connect', (_, sock) => sock.end('HTTP/1.1 200 OK\r\n\r\n'));
    const port = await listen(upstream);
    await closeSrv(upstream);
    try {
      vi.spyOn(svc.kernel, 'upstream').mockReturnValue({ upstream: { kind: 'http', host: '127.0.0.1', port } });
      await svc.kernel.apply();
      const route = svc.route();
      const wait = vi.spyOn(route, 'waitUpstream');
      vi.spyOn(svc, 'route').mockReturnValue(route);
      const response = connect();
      await vi.waitFor(() => expect(wait).toHaveBeenCalledWith(true));
      upstream.listen(port, '127.0.0.1');
      await once(upstream, 'listening');
      expect(await response).toContain('200');
    } finally {
      await svc.stop();
      await closeSrv(upstream);
    }
  });

  it('冷启动等待超时仍返回 502', async () => {
    const { svc, connect } = await coldProxy(150);
    try {
      expect(svc.route().waitUpstream).toBeDefined();
      expect(await connect()).toContain('502');
      expect(svc.route().waitUpstream).toBeUndefined();
    } finally {
      await svc.stop();
    }
  });

  it('冷启动直连规则不等待', async () => {
    const { svc, connect } = await coldProxy();
    const srv = net.createServer(sock => sock.end());
    try {
      expect(await connect(`127.0.0.1:${await listen(srv)}`)).toContain('200');
      expect(svc.route().waitUpstream).toBeDefined();
    } finally {
      await svc.stop();
      await closeSrv(srv);
    }
  });

  it('非冷启动期手动停内核后上游为空立即返回 502', async () => {
    const { svc, connect } = await coldProxy();
    try {
      await svc.kernel.stop();
      expect(svc.route().waitUpstream).toBeUndefined();
      expect(await connect()).toContain('502');
    } finally {
      await svc.stop();
    }
  });

  it('关闭代理时启动也会恢复已保存的委派直连后端', async () => {
    const store = new ProxySettingsStore(path.join(dir, 'settings.json'));
    store.save({ ...defaultProxySettings(), mode: 'off', directBackends: ['codebuddy'] });
    const svc = new ProxyService({ store, timers: false, applyGlobals: false });
    try {
      await svc.start();
      expect(getProxyRuntime()).toMatchObject({ mode: 'off', directBackends: ['codebuddy'] });
    } finally {
      await svc.stop();
    }
  });

  it('网关按退避重试，健康恢复后连续两次失败才降级', async () => {
    const store = new ProxySettingsStore(path.join(dir, 'settings.json'));
    let now = 0;
    let attempts = 0;
    const upstream = net.createServer(socket => socket.end());
    const port = await listen(upstream);
    await closeSrv(upstream);
    const broadcast = vi.fn();
    const svc = new ProxyService({
      store, timers: false, applyGlobals: false, now: () => now, broadcast,
      gateway: route => {
        if (++attempts <= 2) throw new Error('listen failed');
        return new ProxyGateway({ route });
      },
      probe204: async () => true,
      probeExit: async () => { throw Error('offline'); },
    });
    try {
      expect(svc.status().readiness.state).toBe('off');
      await svc.update({ mode: 'custom', customUrl: `http://127.0.0.1:${port}` });
      expect(svc.status().readiness.state).toBe('failed');
      for (now of [4999, 5000, 14999]) await svc['tick']();
      expect(attempts).toBe(2);
      now = 15000;
      await svc['tick']();
      expect(svc.status().readiness.state).toBe('connecting');
      now += 30000;
      await svc['tick']();
      expect(svc.status().readiness.state).toBe('failed');
      await new Promise<void>(resolve => upstream.listen(port, '127.0.0.1', resolve));
      await svc['tick']();
      expect(broadcast).toHaveBeenLastCalledWith({ t: 'proxy.state', readiness: { state: 'ready', since: now } });
      svc['settings'].mode = 'kernel';
      expect(svc['computeReadiness']().state).toBe('failed');
      svc['settings'].mode = 'custom';
      await closeSrv(upstream);
      await svc['tcpCheck']();
      expect(svc.status().readiness.state).toBe('ready');
      await svc['tcpCheck']();
      expect(svc.status().readiness.state).toBe('failed');
    } finally {
      if (upstream.listening) await closeSrv(upstream);
      await svc.stop();
    }
  });

  it('网关启动及更新失败时用户直连域名也阻断', async () => {
    const store = new ProxySettingsStore(path.join(dir, 'settings.json'));
    store.save({ ...defaultProxySettings(), mode: 'system' });
    const svc = new ProxyService({ store, timers: false, applyGlobals: false, gateway: () => { throw new Error('listen failed'); } });
    const d = new CosyeeDispatcher();
    try {
      await svc.start();
      expect(svc.status().gatewayError).toContain('listen failed');
      expect(() => d.pick('https://outside.test')).toThrow('listen failed');
      vi.useFakeTimers();
      try {
        const failed = expect(undiciFetch('https://outside.test', { dispatcher: d })).rejects.toThrow();
        await vi.advanceTimersByTimeAsync(30000);
        await failed;
      } finally {
        vi.useRealTimers();
      }
      const result = await svc.updateWithStatus({ directDomains: ['inside.test'] });
      expect(result.restartRequired).toBe(true);
      expect(result.status.health.reachable).toBe(false);
      expect(() => d.pick('https://inside.test')).toThrow('listen failed');
      expect((await svc.updateWithStatus({ directBackends: ['agy'] })).restartRequired).toBe(false);
      expect(() => d.pick('https://outside.test')).toThrow();
      expect((await svc.updateWithStatus({ browserLang: 'ja-JP' })).restartRequired).toBe(false);
    } finally {
      await svc.stop();
      await d.close();
    }
  });

  it('旧设置移除视频域名，保存后允许手动添加', () => {
    const file = path.join(dir, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ directDomains: ['inside.test', 'bilibili.com', 'douyin.com', 'xhscdn.com'], videoDomainsMigrated: true }));
    const store = new ProxySettingsStore(file);
    const settings = store.load();
    expect(settings.directDomains).toEqual(['inside.test']);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).presetDomainsRemoved).toBe(true);
    const dispatcher = new CosyeeDispatcher(() => rt({ directDomains: settings.directDomains }));
    expect(dispatcher.pick('https://www.bilibili.com').via).toBe('gateway');
    store.save(mergeSettings(settings, { directDomains: ['bilibili.com'] }));
    expect(store.load().directDomains).toEqual(['bilibili.com']);
    expect(dispatcher.pick('https://www.bilibili.com').via).toBe('gateway');
    void dispatcher.close();
    store.save(mergeSettings(settings, { directDomains: [] }));
    expect(store.load().directDomains).toEqual([]);
  });

  it('豆包 WS 通过 CONNECT，代理拒绝则握手失败', async () => {
    const server = http.createServer();
    const seen: string[] = [];
    server.on('connect', (req, socket) => {
      seen.push(req.url!);
      socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
    });
    setProxyRuntime({ mode: 'system', gatewayPort: await listen(server), directDomains: [] });
    try {
      const url = 'wss://speech.test/ws';
      const ws = new WebSocket(url, { agent: speechAgent(url), handshakeTimeout: 2000 });
      await expect(new Promise((resolve, reject) => ws.once('error', resolve).once('open', reject))).resolves.toBeInstanceOf(Error);
      expect(seen).toEqual(['speech.test:443']);
      setProxyRuntime({ directDomains: ['speech.test'] });
      expect(speechAgent(url)).toBeDefined();
    } finally {
      await closeSrv(server);
    }
  });

  it('委派直连读取兼容旧数据，更新严格校验', () => {
    expect(defaultProxySettings().directBackends).toEqual([]);
    expect(normalizeSettings({ directBackends: ['bad', 'agy', 'agy', 1] }).directBackends).toEqual(['agy']);
    for (const directBackends of [null, 'agy', ['bad'], [1]]) {
      expect(() => mergeSettings(defaultProxySettings(), { directBackends })).toThrow('directBackends');
    }
  });

  it('browserLang 迁移、缺省与校验', () => {
    const key = 'keep' + 'Chinese';
    expect(normalizeSettings({ [key]: true }).browserLang).toBe('zh-CN');
    const migrated = normalizeSettings({ [key]: false });
    expect(migrated.browserLang).toBe('auto');
    expect(migrated).not.toHaveProperty(key);
    expect(normalizeSettings({}).browserLang).toBe('zh-CN');
    expect(normalizeSettings({ [key]: false, browserLang: 'ja-JP' }).browserLang).toBe('ja-JP');
    expect(() => mergeSettings(migrated, { browserLang: 'bad' })).toThrow('browserLang 不合法');
  });

  it('mergeSettings 校验', () => {
    const d = defaultProxySettings();
    expect(() => mergeSettings(d, { mode: 'custom' })).toThrow('自定义模式需要填写上游代理地址');
    expect(() => mergeSettings(d, { customUrl: 'nope' })).toThrow();
    expect(() => mergeSettings(d, { directCidrs: ['1.2.3.4/40'] })).toThrow('不合法的 CIDR');
    expect(mergeSettings(d, { mode: 'custom', customUrl: 'socks5://127.0.0.1:1080', directDomains: ['*.corp.example'] })).toMatchObject({
      mode: 'custom',
      directDomains: ['.corp.example'],
    });
  });

  it('lastMode：开启时记下方式，关闭后保留，旧设置按当前方式补齐', () => {
    const d = defaultProxySettings();
    const on = mergeSettings(d, { mode: 'custom', customUrl: 'socks5://127.0.0.1:1080' });
    expect(on.lastMode).toBe('custom');
    const off = mergeSettings(on, { mode: 'off' });
    expect(off).toMatchObject({ mode: 'off', lastMode: 'custom' });
    expect(normalizeSettings(JSON.parse(JSON.stringify(off)))).toMatchObject({ mode: 'off', lastMode: 'custom' });
    expect(normalizeSettings({ mode: 'kernel' }).lastMode).toBe('kernel');
    expect(normalizeSettings({ mode: 'off', lastMode: 'bogus' })).not.toHaveProperty('lastMode');
  });

  it('切换上游时清掉旧的 HTTP 健康结论', async () => {
    const store = new ProxySettingsStore(path.join(dir, 'settings.json'));
    store.save({ ...defaultProxySettings(), mode: 'custom', customUrl: 'http://127.0.0.1:1' });
    let ok = true;
    const svc = new ProxyService({
      store, applyGlobals: false, timers: false,
      probe204: async () => ok, probeExit: async () => { throw new Error('x'); },
    });
    await svc.start();
    try {
      await svc.update({ customUrl: 'http://127.0.0.1:2' });
      await new Promise((r) => setTimeout(r, 20));
      expect(svc.status().health.httpOk).toBe(true);
      ok = false;
      await svc.update({ customUrl: 'http://127.0.0.1:3' });
      await new Promise((r) => setTimeout(r, 20));
      expect(svc.status().health.httpOk).toBe(false);
    } finally {
      await svc.stop();
    }
  });

  it.each(['custom', 'kernel'] as const)('%s 切上游回收 CONNECT、握手和 HTTP 流，保留合法直连', async mode => {
    const store = new ProxySettingsStore(path.join(dir, 'settings.json'));
    const svc = new ProxyService({
      store, timers: false, applyGlobals: false, probe204: async () => true, probeExit: async () => rt().exit!,
      secrets: new SubscriptionSecrets(new FileSecretBackend(path.join(dir, 'subs.json'))),
    });
    const echo = net.createServer(s => s.pipe(s));
    const peers = new Set<net.Socket>();
    const servers = ['A', 'B'].map(label => {
      const srv = http.createServer();
      srv.on('connect', (req, sock) => {
        sock.on('error', () => sock.destroy());
        sock.on('end', () => sock.destroy());
        if (req.url === 'hold.test:443') {
          sock.resume();
          return;
        }
        sock.write('HTTP/1.1 200 OK\r\n\r\n');
        if (req.url === 'stream.test:80') {
          sock.once('data', () => sock.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial'));
        } else sock.on('data', data => sock.write(label + data));
      });
      return srv;
    });
    for (const srv of [...servers, echo]) {
      srv.on('connection', (s: net.Socket) => {
        peers.add(s);
        s.once('close', () => peers.delete(s));
      });
    }
    const [a, b] = servers;
    const clients: net.Socket[] = [];
    const request = (line: string) => {
      const s = net.connect(svc.status().gatewayPort!, '127.0.0.1');
      clients.push(s);
      s.write(line + ' HTTP/1.1\r\nHost: x\r\n\r\n');
      return s;
    };
    // TCP 可能拆包，按完整响应头或预期负载读取。
    const read = async (s: net.Socket, marker = '\r\n\r\n') => {
      const signal = AbortSignal.timeout(8000);
      let data = '';
      while (!data.includes(marker)) {
        const chunk = s.read();
        if (chunk !== null) data += chunk.toString();
        else if (s.destroyed || s.readableEnded) throw new Error('连接提前关闭：' + data);
        else await once(s, 'readable', { signal });
      }
      return data;
    };
    const waitReady = (srv: net.Server) => vi.waitFor(() => {
      expect(srv.listening).toBe(true);
      expect(svc.route().upstream?.port).toBe((srv.address() as net.AddressInfo).port);
      expect(svc.status().readiness.state).toBe('ready');
    }, { timeout: 8000 });
    try {
      const echoPort = await listen(echo);
      await svc.start();
      if (mode === 'kernel') {
        vi.spyOn(svc.kernel.installs.xray, 'installed').mockReturnValue(true);
        const proc = svc.kernel.procs.xray;
        vi.spyOn(proc, 'ready', 'get').mockImplementation(() => servers.every(srv => srv.listening));
        vi.spyOn(proc, 'start').mockImplementation(async ({ ports }) => {
          await Promise.all(servers.map((srv, i) => {
            srv.listen(ports[i], '127.0.0.1');
            return once(srv, 'listening');
          }));
        });
        await svc.update({ mode });
        await svc.kernel.addSubscription({ content: ['a', 'b'].map(id =>
          `vless://11111111-2222-3333-4444-555555555555@${id}.test:443?security=tls&type=ws#${id}`).join('\n') });
      } else {
        await svc.update({ mode, customUrl: `http://127.0.0.1:${await listen(a)}` });
        await listen(b);
      }
      await waitReady(a);
      const direct = request(`CONNECT 127.0.0.1:${echoPort}`);
      expect(await read(direct)).toContain('200');
      const old = request('CONNECT example.test:443');
      expect(await read(old)).toContain('200');
      old.write('ping');
      expect(await read(old, 'Aping')).toBe('Aping');
      const stream = request('GET http://stream.test/');
      expect(await read(stream, 'partial')).toContain('partial');
      const handshake = once(a, 'connect', { signal: AbortSignal.timeout(8000) });
      const pending = request('CONNECT hold.test:443');
      const [, peer] = await handshake;
      if (mode === 'custom') await svc.update({ customUrl: `http://127.0.0.1:${(b.address() as net.AddressInfo).port}` });
      else await svc.kernel.select(svc.kernelView().nodes[1].id);
      expect(await read(pending)).toContain('502');
      // 读完响应后恢复流动，确保 FIN 能被消费。
      old.resume();
      stream.resume();
      await vi.waitFor(() => {
        expect(old.closed).toBe(true);
        expect(stream.closed).toBe(true);
        expect(peer.closed).toBe(true);
      }, { timeout: 8000 });
      await waitReady(b);
      direct.write('ping');
      expect(await read(direct, 'ping')).toBe('ping');
      const fresh = request('CONNECT example.test:443');
      expect(await read(fresh)).toContain('200');
      fresh.write('ping');
      expect(await read(fresh, 'Bping')).toBe('Bping');
      await svc.update({ mode: 'off' });
      expect(await read(request(`CONNECT 127.0.0.1:${echoPort}`))).toContain('200');
    } finally {
      for (const s of clients) s.destroy();
      for (const s of peers) s.destroy();
      await svc.stop();
      await Promise.all([...servers, echo].filter(srv => srv.listening).map(closeSrv));
    }
  }, 30_000);

  it.each([1, 2, 8])('%i 路首次启用只监听一次，停止释放随机端口', async n => {
    const upstream = net.createServer();
    const gateways: ProxyGateway[] = [];
    const svc = new ProxyService({
      store: new ProxySettingsStore(path.join(dir, 'settings.json')),
      timers: false, applyGlobals: false, probe204: async () => true, probeExit: async () => rt().exit!,
      gateway: route => {
        const gw = new ProxyGateway({ route });
        gateways.push(gw);
        return gw;
      },
    });
    try {
      const customUrl = 'http://127.0.0.1:' + await listen(upstream);
      await svc.start();
      await Promise.all(Array.from({ length: n }, () => svc.update({ mode: 'custom', customUrl })));
      expect(gateways).toHaveLength(1);
      const listener = gateways[0]!['server']!;
      expect(listener.listening).toBe(true);
      await svc.stop();
      expect(listener.listening).toBe(false);
    } finally {
      await svc.stop();
      await closeSrv(upstream);
    }
  });

  it('并发启用与语言更新只监听一次，off 回收唯一网关上的代理隧道', async () => {
    const store = new ProxySettingsStore(path.join(dir, 'settings.json'));
    const upstream = http.createServer();
    upstream.on('connect', (_, s) => {
      s.on('end', () => s.destroy());
      s.on('error', () => s.destroy());
      s.write('HTTP/1.1 200 OK\r\n\r\n');
      s.pipe(s);
    });
    const gateways: ProxyGateway[] = [];
    const svc = new ProxyService({
      store, timers: false, applyGlobals: false, probe204: async () => true, probeExit: async () => rt().exit!,
      gateway: route => {
        const gw = new ProxyGateway({ route });
        gateways.push(gw);
        return gw;
      },
    });
    let client: net.Socket | undefined;
    try {
      const customUrl = 'http://127.0.0.1:' + await listen(upstream);
      await svc.start();
      await Promise.all([svc.update({ mode: 'custom', customUrl }), svc.update({ browserLang: 'ja-JP' })]);
      expect(gateways).toHaveLength(1);
      const gw = gateways[0];
      expect(gw.port).toBe(svc.status().gatewayPort);
      client = await connectViaUpstream({ kind: 'http', host: '127.0.0.1', port: gw.port! }, 'example.test', 443);
      client.resume();
      await svc.update({ mode: 'off' });
      await vi.waitFor(() => {
        expect(client?.closed).toBe(true);
        expect(gw['sockets'].size).toBe(0);
        expect(gw['proxied'].size).toBe(0);
      }, { timeout: 5000 });
      expect(gw.running).toBe(true);
    } finally {
      client?.destroy();
      await svc.stop();
      await Promise.all(gateways.map(gw => gw.close()));
      await closeSrv(upstream);
    }
  });

  it.each([true, false])('系统代理重叠读取以最后发起者为准，旧读取先完成=%s', async olderFirst => {
    const store = new ProxySettingsStore(path.join(dir, 'settings.json'));
    store.save({ ...defaultProxySettings(), mode: 'system' });
    const servers = [0, 1, 2].map(() => net.createServer(s => s.end()));
    const [initial, a, b] = await Promise.all(servers.map(listen));
    const endpoint = (port: number) => 'http://127.0.0.1:' + port;
    const older = deferred<string>();
    const newer = deferred<string>();
    const readSystemProxy = vi.fn().mockResolvedValueOnce(endpoint(initial))
      .mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    const svc = new ProxyService({
      store, timers: false, applyGlobals: false, readSystemProxy,
      probe204: async () => true, probeExit: async () => rt().exit!,
    });
    try {
      await svc.start();
      const first = svc.update({ browserLang: 'ja-JP' });
      const second = svc.update({ browserLang: 'en-US' });
      await vi.waitFor(() => expect(readSystemProxy).toHaveBeenCalledTimes(3));
      if (olderFirst) {
        older.resolve(endpoint(a));
        await first;
        expect(svc.route().upstream?.port).toBe(initial);
      }
      newer.resolve(endpoint(b));
      await second;
      older.resolve(endpoint(a));
      await first;
      expect(svc.route().upstream?.port).toBe(b);
      expect(svc.status().health.reachable).toBe(true);
    } finally {
      older.resolve(endpoint(a));
      newer.resolve(endpoint(b));
      await svc.stop();
      await Promise.all(servers.map(closeSrv));
    }
  });

  it.each(['switch', 'off', 'direct'] as const)('在线 GET 拨号撤销 %s 返回 502，不重放', async kind => {
    const upstream = http.createServer();
    const fresh = fakeUpstream();
    const org = origin();
    const started = deferred<void>();
    const direct = vi.fn((_host: string, _port: number, _timeout?: number, signal?: AbortSignal) =>
      new Promise<net.Socket>((_, reject) => {
        signal!.addEventListener('abort', () => reject(new Error('直连取消')), { once: true });
        started.resolve();
      }));
    const data = vi.fn();
    upstream.on('connect', (_, s) => {
      s.on('data', data);
      s.on('end', () => s.destroy());
      started.resolve();
    });
    const svc = new ProxyService({
      store: new ProxySettingsStore(path.join(dir, 'settings.json')), timers: false, applyGlobals: false,
      probe204: async () => true, probeExit: async () => rt().exit!,
      gateway: route => new ProxyGateway({ route, connectDirect: direct }),
    });
    const clients: net.Socket[] = [];
    try {
      const target = 'example.test:' + await listen(org.srv);
      const customUrl = 'http://127.0.0.1:' + await listen(upstream);
      const next = 'http://127.0.0.1:' + await listen(fresh.srv);
      await svc.start();
      await svc.update({ mode: 'custom', customUrl, directDomains: kind === 'direct' ? ['example.test'] : [] });
      const get = (path: string) => {
        const client = net.connect(svc.status().gatewayPort!, '127.0.0.1');
        clients.push(client);
        let reply = '';
        client.on('data', chunk => { reply += chunk; });
        client.write('GET http://' + target + path + ' HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
        return () => reply;
      };
      const old = get('/old');
      await started.promise;
      if (kind === 'switch') await svc.update({ customUrl: next });
      else if (kind === 'off') await svc.update({ mode: 'off' });
      else await svc.update({ directDomains: [] });
      await vi.waitFor(() => expect(old()).toMatch(/^HTTP\/1\.1 502/), { timeout: 2000 });
      if (kind === 'switch') {
        const reply = get('/new');
        await vi.waitFor(() => expect(reply()).toContain('origin-ok'));
        expect(fresh.seen).toEqual([target]);
        expect(org.hits).toEqual([target + '/new']);
      }
      expect(data).not.toHaveBeenCalled();
      expect(direct).toHaveBeenCalledTimes(kind === 'direct' ? 1 : 0);
    } finally {
      for (const client of clients) client.destroy();
      await svc.stop();
      await Promise.all([upstream, fresh.srv, org.srv].map(closeSrv));
    }
  });

  it.each(['example.test', 'other.test'])('上游握手期间新增拦截 %s，转发前复核', async domain => {
    const upstream = http.createServer();
    const received = vi.fn();
    upstream.on('connect', (_, s) => {
      s.on('end', () => s.destroy());
      s.on('data', chunk => { received(chunk); s.write(chunk); });
    });
    const svc = new ProxyService({
      store: new ProxySettingsStore(path.join(dir, 'settings.json')), timers: false, applyGlobals: false,
      probe204: async () => true, probeExit: async () => rt().exit!,
    });
    const clients: net.Socket[] = [];
    const connect = () => {
      const client = net.connect(svc.status().gatewayPort!, '127.0.0.1');
      clients.push(client);
      let reply = '';
      client.on('data', chunk => { reply += chunk; });
      client.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test\r\n\r\nping');
      return () => reply;
    };
    try {
      await svc.start();
      await svc.update({ mode: 'custom', customUrl: 'http://127.0.0.1:' + await listen(upstream) });
      const handshake = once(upstream, 'connect');
      const old = connect();
      const [, peer] = await handshake;
      await svc.update({ blockDomains: [domain] });
      if (domain === 'example.test') {
        const fresh = connect();
        await vi.waitFor(() => expect(fresh()).toMatch(/^HTTP\/1\.1 403/));
      }
      peer.write('HTTP/1.1 200 OK\r\n\r\n');
      await vi.waitFor(() => expect(old()).toContain('\r\n\r\n'));
      if (domain === 'example.test') {
        expect(old()).toMatch(/^HTTP\/1\.1 403/);
        await vi.waitFor(() => expect(peer.closed).toBe(true));
        expect(received).not.toHaveBeenCalled();
      } else {
        expect(old()).toMatch(/^HTTP\/1\.1 200/);
        await vi.waitFor(() => expect(old()).toContain('ping'));
      }
    } finally {
      for (const client of clients) client.destroy();
      await svc.stop();
      await closeSrv(upstream);
    }
  });

  it.each(['exit', 'http'] as const)('握手中取消 %s 不再直连或转发，临时 socket 全部释放', async kind => {
    const store = new ProxySettingsStore(path.join(dir, 'settings.json'));
    const upstream = http.createServer();
    const peers = new Set<net.Socket>();
    const data = vi.fn();
    upstream.on('connection', s => {
      peers.add(s);
      s.on('error', () => s.destroy());
      s.once('close', () => peers.delete(s));
    });
    upstream.on('connect', (_, s) => {
      s.on('end', () => s.destroy());
      s.on('data', data);
    });
    const direct = vi.fn(async () => { throw new Error('禁止直连'); });
    let gw!: ProxyGateway;
    const svc = new ProxyService({
      store, timers: false, applyGlobals: false, probe204: async () => true,
      probeExit: kind === 'exit' ? undefined : async () => rt().exit!,
      gateway: route => gw = new ProxyGateway({ route, connectDirect: direct }),
    });
    let client: net.Socket | undefined;
    try {
      const customUrl = 'http://127.0.0.1:' + await listen(upstream);
      const handshake = once(upstream, 'connect');
      await svc.start();
      await svc.update({ mode: 'custom', customUrl });
      if (kind === 'http') {
        client = net.connect(gw.port!, '127.0.0.1');
        client.write('GET http://fixture.test/hold HTTP/1.1\r\nHost: fixture.test\r\n\r\n');
      }
      const [, peer] = await handshake;
      expect(gw['pendingProxy'].size).toBe(1);
      if (kind === 'exit') {
        const old = svc.refreshExit();
        await svc.update({ mode: 'off' });
        await old;
      } else {
        client!.destroy();
        await vi.waitFor(() => expect(gw['sockets'].size).toBe(0), { timeout: 5000 });
        if (!peer.destroyed) peer.write('HTTP/1.1 200 OK\r\n\r\n');
      }
      await vi.waitFor(() => {
        expect(gw['pendingProxy'].size).toBe(0);
        expect(gw['proxied'].size).toBe(0);
        expect(gw['sockets'].size).toBe(0);
        expect(peers.size).toBe(0);
      }, { timeout: 5000 });
      expect(data).not.toHaveBeenCalled();
      expect(direct).not.toHaveBeenCalled();
    } finally {
      client?.destroy();
      await svc.stop();
      for (const peer of peers) peer.destroy();
      await closeSrv(upstream);
    }
  });

  it('内核停止失败仍立即关闭旧隧道和网关，重启后忽略迟到的探测', async () => {
    const store = new ProxySettingsStore(path.join(dir, 'settings.json'));
    const upstream = http.createServer();
    upstream.on('connect', (_, s) => {
      s.on('error', () => s.destroy());
      s.on('end', () => s.destroy());
      s.write('HTTP/1.1 200 OK\r\n\r\n');
      s.pipe(s);
    });
    const port = await listen(upstream);
    store.save({ ...defaultProxySettings(), mode: 'custom', customUrl: `http://127.0.0.1:${port}` });
    const exit = deferred<NonNullable<ProxyRuntime['exit']>>();
    const httpCheck = deferred<boolean>();
    const shutdown = deferred<void>();
    const svc = new ProxyService({
      store, timers: false, applyGlobals: false,
      probeExit: vi.fn().mockReturnValueOnce(exit.promise).mockResolvedValue({ ...rt().exit!, ip: '192.0.2.8' }),
      probe204: vi.fn().mockReturnValueOnce(httpCheck.promise).mockResolvedValue(true),
    });
    let tunnel: net.Socket | undefined;
    try {
      await svc.start();
      const oldProbe = svc.refreshExit();
      const gateway = { kind: 'http' as const, host: '127.0.0.1', port: svc.status().gatewayPort! };
      tunnel = await connectViaUpstream(gateway, 'example.test', 443);
      tunnel.resume();
      vi.spyOn(svc.kernel.procs.xray, 'shutdown').mockReturnValueOnce(shutdown.promise);
      const error = new Error('内核停止超时');
      const stopped = expect(svc.stop()).rejects.toBe(error);
      await vi.waitFor(() => expect(tunnel?.closed).toBe(true), { timeout: 5000 });
      expect(svc.status()).toMatchObject({ gatewayRunning: false, gatewayPort: null, exit: null });
      expect(getProxyRuntime().gatewayPort).toBeNull();
      await expect(connectViaUpstream(gateway, 'example.test', 443)).rejects.toThrow();
      shutdown.reject(error);
      await stopped;
      await svc.start();
      await svc.refreshExit();
      exit.resolve(rt().exit!);
      httpCheck.reject(new Error('旧网关已关闭'));
      await oldProbe;
      expect(svc.status()).toMatchObject({ gatewayRunning: true, exit: { ip: '192.0.2.8' }, health: { httpOk: true } });
    } finally {
      shutdown.resolve();
      tunnel?.destroy();
      await svc.stop();
      await closeSrv(upstream);
    }
  });

  it('停机前发起的监听迟到完成时只关闭旧网关，不覆盖重启后的端口', async () => {
    const store = new ProxySettingsStore(path.join(dir, 'settings.json'));
    store.save({ ...defaultProxySettings(), mode: 'system' });
    const release = deferred<void>();
    const gateways: ProxyGateway[] = [];
    const svc = new ProxyService({
      store, timers: false, applyGlobals: false, readSystemProxy: async () => null,
      gateway: route => {
        const gw = new ProxyGateway({ route });
        gateways.push(gw);
        if (gateways.length === 1) {
          const listen = gw.listen.bind(gw);
          vi.spyOn(gw, 'listen').mockImplementation(async port => {
            await release.promise;
            return listen(port);
          });
        }
        return gw;
      },
    });
    const first = svc.start();
    try {
      await svc.stop();
      await svc.start();
      const port = svc.status().gatewayPort;
      expect(port).toBeGreaterThan(0);
      release.resolve();
      await first;
      expect(gateways[0].running).toBe(false);
      expect(gateways[1].port).toBe(port);
      expect(svc.status().gatewayPort).toBe(port);
    } finally {
      release.resolve();
      await first;
      await svc.stop();
      await Promise.all(gateways.map(gw => gw.close()));
    }
  });

  it('同实例仅显式 start 恢复内核，停机后的 apply 和通知不能重启网关', async () => {
    const { svc } = await coldProxy();
    const resume = vi.spyOn(svc.kernel, 'resume');
    const shutdown = vi.spyOn(svc.kernel.procs.xray, 'shutdown');
    try {
      await svc.kernel.apply();
      await svc.stop();
      shutdown.mockClear();
      await svc.kernel.apply();
      await svc['onKernelChange']();
      expect(resume).not.toHaveBeenCalled();
      expect(shutdown).not.toHaveBeenCalled();
      expect(svc.status().gatewayRunning).toBe(false);
      await svc.start();
      await svc.kernel.apply();
      expect(resume).toHaveBeenCalledTimes(1);
      expect(shutdown).toHaveBeenCalled();
      expect(svc.status().gatewayRunning).toBe(true);
    } finally {
      await svc.stop();
    }
  });

  it.each(['success', 'failure', 'afterB'] as const)('旧探测延迟 %s 不覆盖新出口或清除同代任务', async result => {
    const store = new ProxySettingsStore(path.join(dir, 'settings.json'));
    const upstream = net.createServer(s => s.end());
    const port = await listen(upstream);
    const url = (user: string) => `http://${user}:pw@127.0.0.1:${port}`;
    store.save({ ...defaultProxySettings(), mode: 'custom', customUrl: url('a') });
    const exitA = deferred<NonNullable<ProxyRuntime['exit']>>();
    const exitB = deferred<NonNullable<ProxyRuntime['exit']>>();
    const httpA = deferred<boolean>();
    const probeExit = vi.fn().mockReturnValueOnce(exitA.promise).mockReturnValue(exitB.promise);
    const probe204 = vi.fn().mockReturnValueOnce(httpA.promise).mockResolvedValue(false);
    const svc = new ProxyService({ store, timers: false, applyGlobals: false, probeExit, probe204 });
    try {
      await svc.start();
      const old = svc.refreshExit();
      await svc.update({ customUrl: url('b') });
      const current = svc.refreshExit();
      expect(current).not.toBe(old);
      expect(probeExit).toHaveBeenCalledTimes(2);
      if (result !== 'afterB') {
        if (result === 'success') exitA.resolve(rt().exit!);
        else exitA.reject(new Error('late'));
        await old;
        expect(svc.refreshExit()).toBe(current);
        expect(svc.status()).toMatchObject({ exit: null, health: { httpOk: false } });
      }
      exitB.resolve({ ...rt().exit!, ip: '192.0.2.2' });
      await current;
      if (result === 'afterB') {
        exitA.resolve(rt().exit!);
        await old;
      }
      httpA.resolve(false);
      await httpA.promise;
      expect(svc.status()).toMatchObject({ exit: { ip: '192.0.2.2' }, health: { httpOk: true } });
    } finally {
      await svc.stop();
      await closeSrv(upstream);
    }
  });

  it('custom 模式：启动网关、持久化端口、发布运行时；上游不可达时状态为不可达', async () => {
    const store = new ProxySettingsStore(path.join(dir, 'settings.json'));
    store.save({ ...defaultProxySettings(), mode: 'custom', customUrl: 'http://127.0.0.1:1' });
    const svc = new ProxyService({ store, applyGlobals: false, timers: false, probeExit: async () => { throw new Error('x'); } });
    await svc.start();
    try {
      const st = svc.status();
      expect(st.gatewayRunning).toBe(true);
      expect(st.gatewayPort).toBeGreaterThan(0);
      expect(store.load().gatewayPort).toBe(st.gatewayPort);
      expect(st.health.reachable).toBe(false);
      expect(svc.brief()).toMatchObject({ mode: 'custom', reachable: false });
      // 切到 off：网关仍在，状态清空
      await svc.update({ mode: 'off' });
      expect(svc.status()).toMatchObject({ mode: 'off', gatewayRunning: true, exit: null });
    } finally {
      await svc.stop();
    }
  });

  it('system 模式读不到系统代理时 fail-closed', async () => {
    const store = new ProxySettingsStore(path.join(dir, 'settings.json'));
    store.save({ ...defaultProxySettings(), mode: 'system' });
    const svc = new ProxyService({ store, applyGlobals: false, timers: false, readSystemProxy: async () => null, probeExit: async () => { throw new Error('x'); } });
    await svc.start();
    try {
      expect(svc.route().upstream).toBeNull();
      expect(svc.status().health.error).toContain('没有读到系统 HTTP 代理');
    } finally {
      await svc.stop();
    }
  });
});
