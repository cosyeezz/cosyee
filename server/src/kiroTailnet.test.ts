// kiro.rs 内网访问单测：/kiro 路径映射、请求头过滤、流式转发、专用客户端 Key 的创建 / 复用 / 失效重建 / 轮换。
// 上游用本机临时 HTTP 服务模拟，不启动真实 kiro.rs、不联网。
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { forwardHeaders, forwardToKiro, kiroUpstreamPath } from './kiro/forward.js';
import type { AdminResponse } from './kiro/proxy.js';
import { KiroTailnetKey, TAILNET_ACCESS_FILE, TAILNET_KEY_FILE } from './kiro/tailnet.js';

describe('kiroUpstreamPath', () => {
  it('只放行 /kiro/v1/* 与 /kiro/cc/v1/*', () => {
    expect(kiroUpstreamPath('/kiro/v1/messages')).toBe('/v1/messages');
    expect(kiroUpstreamPath('/kiro/v1/chat/completions')).toBe('/v1/chat/completions');
    expect(kiroUpstreamPath('/kiro/cc/v1/messages')).toBe('/cc/v1/messages');
    expect(kiroUpstreamPath('/kiro/v1')).toBe('/v1');
    expect(kiroUpstreamPath('/kiro')).toBeNull();
    expect(kiroUpstreamPath('/kiro/admin')).toBeNull();
    expect(kiroUpstreamPath('/kiro/api/admin/credentials')).toBeNull();
    expect(kiroUpstreamPath('/kiro/v1/../api/admin/x')).toBeNull();
    expect(kiroUpstreamPath('/kiro/v1x')).toBeNull();
    expect(kiroUpstreamPath('/kirov1/messages')).toBeNull();
  });
});

describe('forwardHeaders', () => {
  it('去掉本服务凭据、逐跳头与 tailscale 身份头，Host 改成上游', () => {
    const out = forwardHeaders({
      host: 'mac.tail1.ts.net',
      cookie: 'cosyee_token_7878=x',
      'x-cosyee-token': 't',
      connection: 'keep-alive',
      'tailscale-user-login': 'a@b',
      'x-forwarded-for': '100.64.0.2',
      'x-api-key': 'k',
      authorization: 'Bearer k',
      'content-type': 'application/json',
    }, 4321);
    expect(out).toEqual({ host: '127.0.0.1:4321', 'x-api-key': 'k', authorization: 'Bearer k', 'content-type': 'application/json' });
  });
});

describe('forwardToKiro', () => {
  let upstream: http.Server;
  let front: http.Server;
  let upPort = 0;
  let frontPort = 0;
  let seen: { method?: string; url?: string; headers?: http.IncomingHttpHeaders; body?: string } = {};
  let running = true;

  beforeEach(async () => {
    upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seen = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: 1\n\n');
        setTimeout(() => res.end('data: 2\n\n'), 20);
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    upPort = (upstream.address() as AddressInfo).port;
    front = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://x');
      const p = kiroUpstreamPath(u.pathname);
      if (!p) { res.writeHead(404); res.end(); return; }
      void forwardToKiro(req, res, running ? upPort : null, p + u.search);
    });
    await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
    frontPort = (front.address() as AddressInfo).port;
    running = true;
  });
  afterEach(async () => {
    await new Promise((r) => front.close(r));
    await new Promise((r) => upstream.close(r));
  });

  it('透传方法、路径、查询、请求体与流式响应', async () => {
    const res = await fetch(`http://127.0.0.1:${frontPort}/kiro/v1/messages?beta=true`, {
      method: 'POST',
      headers: { 'x-api-key': 'k1', 'content-type': 'application/json', cookie: 'a=b' },
      body: '{"model":"m"}',
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    expect(await res.text()).toBe('data: 1\n\ndata: 2\n\n');
    expect(seen.method).toBe('POST');
    expect(seen.url).toBe('/v1/messages?beta=true');
    expect(seen.body).toBe('{"model":"m"}');
    expect(seen.headers?.['x-api-key']).toBe('k1');
    expect(seen.headers?.cookie).toBeUndefined();
    expect(seen.headers?.host).toBe(`127.0.0.1:${upPort}`);
  });

  it('服务没在跑：503 JSON', async () => {
    running = false;
    const res = await fetch(`http://127.0.0.1:${frontPort}/kiro/v1/models`);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ type: 'error', error: { message: 'kiro.rs 服务未运行' } });
  });

  it('上游连不上：502 JSON', async () => {
    await new Promise((r) => upstream.close(r));
    upstream = http.createServer();
    const res = await fetch(`http://127.0.0.1:${frontPort}/kiro/v1/models`);
    expect(res.status).toBe(502);
  });
});

describe('KiroTailnetKey', () => {
  let dir: string;
  let keys: Map<number, string>;
  let nextId: number;
  let calls: string[];

  const proxy = {
    request: async (method: string, pathname: string): Promise<AdminResponse> => {
      calls.push(`${method} ${pathname}`);
      if (method === 'GET' && pathname === '/client-keys') {
        return { status: 200, ok: true, json: { keys: [...keys.keys()].map((id) => ({ id, key: 'sk-***' })) } };
      }
      if (method === 'POST' && pathname === '/client-keys') {
        const id = nextId++;
        keys.set(id, `sk-new-${id}`);
        return { status: 200, ok: true, json: { id, key: keys.get(id) } };
      }
      const m = /^\/client-keys\/(\d+)\/rotate$/.exec(pathname);
      if (method === 'POST' && m) {
        const id = Number(m[1]);
        if (!keys.has(id)) return { status: 404, ok: false, json: null };
        keys.set(id, `sk-rot-${id}`);
        return { status: 200, ok: true, json: { id, key: keys.get(id) } };
      }
      return { status: 404, ok: false, json: null };
    },
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-tailnet-'));
    keys = new Map([[0, 'system']]);
    nextId = 5;
    calls = [];
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('首次创建并落盘（0600），之后复用', async () => {
    const k = new KiroTailnetKey(proxy, () => dir);
    expect(await k.get()).toBe('sk-new-5');
    expect(await k.get()).toBe('sk-new-5');
    expect(calls.filter((c) => c === 'POST /client-keys')).toHaveLength(1);
    const file = path.join(dir, TAILNET_KEY_FILE);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ id: 5, key: 'sk-new-5' });
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('并发 get 只建一把', async () => {
    const k = new KiroTailnetKey(proxy, () => dir);
    const [a, b] = await Promise.all([k.get(), k.get()]);
    expect(a).toBe(b);
    expect(calls.filter((c) => c === 'POST /client-keys')).toHaveLength(1);
  });

  it('服务里已经没有这把 Key：重新创建', async () => {
    const k = new KiroTailnetKey(proxy, () => dir);
    await k.get();
    keys.delete(5);
    expect(await k.get()).toBe('sk-new-6');
  });

  it('轮换：同一 id 换新明文；id 不存在时新建', async () => {
    const k = new KiroTailnetKey(proxy, () => dir);
    await k.get();
    expect(await k.rotate()).toBe('sk-rot-5');
    expect(await k.get()).toBe('sk-rot-5');
    keys.delete(5);
    expect(await k.rotate()).toBe('sk-new-6');
  });

  it('内网访问开关：默认开，关掉后落盘且不影响已有 Key', async () => {
    const k = new KiroTailnetKey(proxy, () => dir);
    expect(k.enabled()).toBe(true);
    await k.get();
    k.setEnabled(false);
    expect(k.enabled()).toBe(false);
    expect(new KiroTailnetKey(proxy, () => dir).enabled()).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(dir, TAILNET_KEY_FILE), 'utf8'))).toEqual({ id: 5, key: 'sk-new-5' });
    k.setEnabled(true);
    expect(k.enabled()).toBe(true);
    fs.writeFileSync(path.join(dir, TAILNET_ACCESS_FILE), 'not json');
    expect(k.enabled()).toBe(true);
  });
});
