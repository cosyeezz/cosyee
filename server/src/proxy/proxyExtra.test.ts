// 补充测试：SOCKS5 上游（含用户名密码认证）、直连登记的注销、内置 fetch 白名单不经网关、
// 出口探测三种响应格式与国家→语言映射、设置文件读写（剔除未知字段）。
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent, ProxyAgent, fetch as undiciFetch, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { DEFAULT_DIRECT_CIDRS, DEFAULT_DIRECT_DOMAINS } from '@cosyee/shared';
import { createDirectMatcher } from './match.js';
import { connectDirect } from './upstream.js';
import { ProxyGateway, type GatewayRoute } from './gateway.js';
import { CosyeeDispatcher } from './dispatcher.js';
import { acceptLanguageFor, probeExit } from './exit.js';
import { defaultProxySettings, ProxySettingsStore } from './settings.js';
import { resetProxyRuntimeForTest, type ProxyRuntime } from './runtime.js';

const listen = (srv: net.Server) => new Promise<number>((r) => srv.listen(0, '127.0.0.1', () => r((srv.address() as net.AddressInfo).port)));
const closeSrv = (srv: net.Server) => new Promise<void>((r) => srv.close(() => r()));
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

/** 最小 SOCKS5 服务器：要求用户名密码认证（RFC1929），只支持 CONNECT；域名 example.test 解析到 127.0.0.1 */
function fakeSocks5(user: string, pass: string) {
  const seen: string[] = [];
  const srv = net.createServer((c) => {
    let buf = Buffer.alloc(0);
    let stage: 'greet' | 'auth' | 'req' | 'done' = 'greet';
    c.on('data', (d) => {
      if (stage === 'done') return;
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (stage === 'greet') {
          if (buf.length < 2 || buf.length < 2 + buf[1]!) return;
          const methods = [...buf.subarray(2, 2 + buf[1]!)];
          buf = buf.subarray(2 + buf[1]!);
          if (!methods.includes(2)) {
            c.end(Buffer.from([5, 0xff]));
            return;
          }
          c.write(Buffer.from([5, 2]));
          stage = 'auth';
        } else if (stage === 'auth') {
          if (buf.length < 2) return;
          const ul = buf[1]!;
          if (buf.length < 3 + ul) return;
          const pl = buf[2 + ul]!;
          if (buf.length < 3 + ul + pl) return;
          const u = buf.subarray(2, 2 + ul).toString();
          const p = buf.subarray(3 + ul, 3 + ul + pl).toString();
          buf = buf.subarray(3 + ul + pl);
          if (u !== user || p !== pass) {
            c.end(Buffer.from([1, 1]));
            return;
          }
          c.write(Buffer.from([1, 0]));
          stage = 'req';
        } else {
          if (buf.length < 5) return;
          const atyp = buf[3]!;
          const alen = atyp === 1 ? 4 : atyp === 4 ? 16 : 1 + buf[4]!;
          if (buf.length < 4 + alen + 2) return;
          let host: string;
          if (atyp === 1) host = [...buf.subarray(4, 8)].join('.');
          else if (atyp === 3) host = buf.subarray(5, 5 + buf[4]!).toString();
          else host = '::1';
          const port = buf.readUInt16BE(4 + alen);
          const rest = buf.subarray(4 + alen + 2);
          stage = 'done';
          seen.push(`${atyp}:${host}:${port}`);
          const up = net.connect(port, host === 'example.test' ? '127.0.0.1' : host, () => {
            c.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
            if (rest.length) up.write(rest);
            up.pipe(c);
            c.pipe(up);
          });
          up.on('error', () => c.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0])));
          return;
        }
      }
    });
    c.on('error', () => {});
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

const absGet = (gwPort: number, url: string) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port: gwPort, path: url }, (res) => {
        let b = '';
        res.on('data', (d) => (b += d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }));
      })
      .on('error', reject);
  });

describe('网关：SOCKS5 上游', () => {
  let sx: ReturnType<typeof fakeSocks5>;
  let org: ReturnType<typeof origin>;
  let sxPort: number;
  let orgPort: number;
  let gw: ProxyGateway;
  let route: GatewayRoute;
  const matcher = createDirectMatcher(['127.0.0.0/8'], ['localhost']);

  beforeEach(async () => {
    sx = fakeSocks5('alice', 'p@ss');
    org = origin();
    sxPort = await listen(sx.srv);
    orgPort = await listen(org.srv);
    route = { mode: 'custom', matcher, upstream: { kind: 'socks5', host: '127.0.0.1', port: sxPort, user: 'alice', pass: 'p@ss' } };
    gw = new ProxyGateway({ route: () => route });
    await gw.listen(0);
  });
  afterEach(async () => {
    await gw.close();
    await closeSrv(sx.srv);
    await closeSrv(org.srv);
  });

  it('CONNECT 与 absolute-form 都经 SOCKS5（域名 ATYP=3 远端解析，带认证）', async () => {
    const agent = new ProxyAgent({ uri: `http://127.0.0.1:${gw.port}` });
    try {
      const r = await undiciFetch(`http://example.test:${orgPort}/c`, { dispatcher: agent });
      expect(await r.text()).toBe('origin-ok');
    } finally {
      await agent.close();
    }
    const r2 = await absGet(gw.port!, `http://example.test:${orgPort}/abs`);
    expect(r2).toEqual({ status: 200, body: 'origin-ok' });
    expect(sx.seen).toEqual([`3:example.test:${orgPort}`, `3:example.test:${orgPort}`]);
    expect(org.hits).toContain(`example.test:${orgPort}/abs`);
  });

  it('认证失败 → 502「Cosyee 代理不可达」，不回落直连', async () => {
    route = { ...route, upstream: { kind: 'socks5', host: '127.0.0.1', port: sxPort, user: 'alice', pass: 'wrong' } };
    const r = await absGet(gw.port!, `http://example.test:${orgPort}/x`);
    expect(r.status).toBe(502);
    expect(r.body).toContain('Cosyee 代理不可达');
    expect(org.hits).toHaveLength(0);
  });
});

describe('网关：合法直连登记', () => {
  it('CONNECT 拨号期间登记目标，完成后转为已连接的 socket', async () => {
    const org = origin();
    const port = await listen(org.srv);
    let started!: () => void;
    let resume!: () => void;
    const attempted = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const gw = new ProxyGateway({
      route: () => ({ mode: 'custom', matcher: createDirectMatcher(['127.0.0.0/8'], []), upstream: null }),
      connectDirect: async (host, port, timeout, signal, onAttempt) => {
        const sock = await connectDirect(host, port, timeout, signal, onAttempt);
        started();
        await gate;
        return sock;
      },
    });
    await gw.listen(0);
    const s = net.connect(gw.port!, '127.0.0.1');
    try {
      s.write(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
      await attempted;
      const target = { remoteAddress: '127.0.0.1', remotePort: port };
      expect(gw.pendingDirectTargets()).toEqual([target]);
      expect(gw.directSockets()).toEqual([]);
      resume();
      await new Promise(r => s.once('data', r));
      expect(gw.pendingDirectTargets()).toEqual([]);
      expect(gw.directSockets()).toMatchObject([target]);
    } finally {
      resume();
      s.destroy();
      await gw.close();
      await closeSrv(org.srv);
    }
  });

  it('白名单 CONNECT 登记 reason=whitelist，socket 关闭后注销', async () => {
    const org = origin();
    const orgPort = await listen(org.srv);
    const gw = new ProxyGateway({
      route: () => ({ mode: 'custom', matcher: createDirectMatcher(['127.0.0.0/8'], []), upstream: { kind: 'http', host: '127.0.0.1', port: 1 } }),
    });
    await gw.listen(0);
    try {
      const s = net.connect(gw.port!, '127.0.0.1');
      await new Promise((r) => s.once('connect', r));
      s.write(`CONNECT 127.0.0.1:${orgPort} HTTP/1.1\r\nHost: 127.0.0.1:${orgPort}\r\n\r\n`);
      const head = await new Promise<string>((r) => s.once('data', (d) => r(d.toString())));
      expect(head).toMatch(/^HTTP\/1\.1 200/);
      const list = gw.directSockets();
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ reason: 'whitelist', host: '127.0.0.1', remotePort: orgPort });
      s.destroy();
      for (let i = 0; i < 20 && gw.directSockets().length; i++) await tick();
      expect(gw.directSockets()).toHaveLength(0);
    } finally {
      await gw.close();
      await closeSrv(org.srv);
    }
  });
});

describe('CosyeeDispatcher：内置 fetch 白名单不经网关', () => {
  afterEach(() => resetProxyRuntimeForTest());

  it('127.0.0.1 目标直连本地服务，假网关收不到请求', async () => {
    const gwSeen: string[] = [];
    const gwSrv = http.createServer((req, res) => {
      gwSeen.push(req.url ?? '');
      res.end('from-gateway');
    });
    gwSrv.on('connect', (req, sock: net.Socket) => {
      gwSeen.push(req.url ?? '');
      sock.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
    const gwPort = await listen(gwSrv);
    const org = origin('local-ok');
    const orgPort = await listen(org.srv);
    const rt: ProxyRuntime = {
      mode: 'custom', gatewayPort: gwPort, directCidrs: [...DEFAULT_DIRECT_CIDRS], directBackends: [],
      directDomains: [...DEFAULT_DIRECT_DOMAINS],
      browserLang: 'auto', exit: null,
    };
    const prev = getGlobalDispatcher();
    const d = new CosyeeDispatcher(() => rt, new Agent());
    setGlobalDispatcher(d);
    try {
      const r = await globalThis.fetch(`http://127.0.0.1:${orgPort}/local`);
      expect(await r.text()).toBe('local-ok');
      expect(gwSeen).toHaveLength(0);
      expect(org.hits).toEqual([`127.0.0.1:${orgPort}/local`]);
    } finally {
      setGlobalDispatcher(prev);
      await d.close();
      await closeSrv(gwSrv);
      await closeSrv(org.srv);
    }
  });
});

describe('出口探测：三种格式与语言映射', () => {
  const ok = (body: string) => ({ ok: true, status: 200, text: async () => body });

  it('ipinfo.io 格式', async () => {
    const info = await probeExit(async () => ok(JSON.stringify({ ip: '9.9.9.9', country: 'us', timezone: 'America/New_York' })), () => 1);
    expect(info).toMatchObject({ ip: '9.9.9.9', country: 'US', timezone: 'America/New_York', acceptLanguage: 'en-US,en', source: 'ipinfo.io' });
  });

  it('1.1.1.1 trace 格式（无时区为空串）', async () => {
    const trace = 'fl=1\nh=1.1.1.1\nip=203.0.113.7\nts=1\nloc=GB\ncolo=LHR\n';
    const info = await probeExit(async (url) => {
      if (!url.includes('cdn-cgi/trace')) return { ok: false, status: 429, text: async () => '' };
      return ok(trace);
    }, () => 2);
    expect(info).toEqual({ ip: '203.0.113.7', country: 'GB', timezone: '', acceptLanguage: acceptLanguageFor('GB'), source: '1.1.1.1', at: 2 });
  });

  it('全部失败时抛错', async () => {
    await expect(probeExit(async () => { throw new Error('offline'); })).rejects.toThrow('offline');
  });

  it('国家 → Accept-Language', () => {
    expect(acceptLanguageFor('CN')).toBe('zh-CN,zh');
    expect(acceptLanguageFor('gb')).toMatch(/^en-GB,en/);
    expect(acceptLanguageFor('TW')).toMatch(/^zh-TW,zh/);
    expect(acceptLanguageFor('HK')).toMatch(/^zh-HK,zh/);
    expect(acceptLanguageFor('KR')).toMatch(/^ko-KR,ko/);
    expect(acceptLanguageFor('DE')).toMatch(/^de-DE,de/);
    expect(acceptLanguageFor('')).toBe('en-US,en');
  });
});

describe('设置文件', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-proxy-set-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('缺省值、读写往返、剔除未知字段、损坏文件回落缺省', () => {
    const file = path.join(dir, 'proxy', 'settings.json');
    const store = new ProxySettingsStore(file);
    const d = store.load();
    expect(d).toEqual(defaultProxySettings());
    expect(d).toMatchObject({ mode: 'off', browserLang: 'zh-CN', monitor: { enabled: true, intervalMs: 2000, etw: false }, kernel: { selected: null, subscriptions: [] } });

    store.save({ ...d, mode: 'custom', customUrl: 'socks5h://u:p@127.0.0.1:1080', gatewayPort: 23456 });
    expect(store.load()).toMatchObject({ mode: 'custom', customUrl: 'socks5h://u:p@127.0.0.1:1080', gatewayPort: 23456 });
    expect(fs.readdirSync(path.dirname(file))).toEqual(['settings.json']); // 原子写不留临时文件

    fs.writeFileSync(file, JSON.stringify({ ...store.load(), bogus: 1 }));
    expect('bogus' in store.load()).toBe(false);

    fs.writeFileSync(file, '{not json');
    expect(store.load()).toEqual(defaultProxySettings());
  });
});
