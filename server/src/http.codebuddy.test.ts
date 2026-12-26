// http.ts 里的 CodeBuddy 网关挂载（/codebuddy/*）与管理路由（/api/codebuddy/gateway*）：本机 / 内网门禁、Host 与浏览器来源检查。
// 网关本身用注入的假凭据与假上游，不发网络请求。
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Manager } from './claude/manager.js';
import { CodeBuddyGateway } from './codebuddy/gateway.js';
import { GatewayKeyStore } from './codebuddy/keys.js';
import { createHandler } from './http.js';
import { Pins } from './pins.js';
import { Previews } from './preview.js';
import { Sessions } from './sessions.js';
import { DotState } from './state.js';
import { Trash } from './trash.js';
import { StateStore, Workspaces } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';
import { testDual, testSessionStore } from './engine/testing/testDual.js';

const MAIN_KEY = 'main-key-for-a';
const stores = new TestStores();
let tmp: string;
let servers: http.Server[] = [];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-http-'));
});
afterEach(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
  servers = [];
  await stores.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface Opts {
  host?: string;
  /** 不传网关（旧测试的形态） */
  noGateway?: boolean;
}

async function start(opts: Opts = {}) {
  const store = stores.track(new StateStore(path.join(tmp, 'state.json')));
  const workspaces = new Workspaces(store);
  const dots = new DotState(store);
  const sessions = new Sessions(dots);
  const pins = new Pins(store);
  const trash = new Trash(store, dots, pins);
  const manager = new Manager({ sessionStore: testSessionStore(), dual: testDual(), dots, sessions, pins, subagents: { get: () => store.state.subagents, set: () => {} } });
  const keys = new GatewayKeyStore(() => path.join(tmp, 'gw'));
  const gateway = new CodeBuddyGateway({
    listAccounts: () => [{ id: 'a', dir: 'da' }],
    loggedIn: () => true,
    resolveMainKey: (k) => (k === MAIN_KEY ? 'a' : null),
    shareKey: keys,
    client: { stream: () => (async function* () {})() } as any,
    credential: async () => ({ kind: 'unavailable' }),
    catalog: async () => [],
    log: () => {},
  });
  let port = 0;
  const handler = createHandler({
    port: () => port,
    host: opts.host,
    tailnetDns: () => 'box.tail1234.ts.net',
    version: '0.0.0',
    webDist: null,
    workspaces,
    sessions,
    manager,
    account: { get: async () => null },
    usage: { get: async () => null },
    store,
    previews: new Previews(),
    pins,
    trash,
    pricing: { table: () => ({ source: 'builtin', fetchedAt: 0, models: [] }) },
    ...(opts.noGateway ? {} : { codebuddyGateway: () => gateway, codebuddyKeys: keys }),
  } as any);
  const srv = http.createServer((req, res) => void handler(req, res));
  servers.push(srv);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  port = (srv.address() as AddressInfo).port;
  /** 原生 http：能自定义 Host / 来源头（fetch 不让改 Host） */
  const call = (method: string, p: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; json: any; text: string }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
        let text = '';
        res.on('data', (d) => (text += d));
        res.on('end', () => {
          let json: any = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* 非 JSON */
          }
          resolve({ status: res.statusCode ?? 0, json, text });
        });
      });
      req.on('error', reject);
      req.end();
    });
  return { call, keys, port };
}

/** 模拟经 Tailscale 转发进来的请求：回环地址 + tailscale-user-login 头 → fromLocal 为 false */
const REMOTE = { 'tailscale-user-login': 'someone@example.com' };

describe('/codebuddy 挂载门禁', () => {
  it('没有传网关时 404', async () => {
    const s = await start({ noGateway: true });
    expect((await s.call('GET', '/codebuddy/v1/models', { 'x-api-key': 'k' })).status).toBe(404);
    expect((await s.call('POST', '/api/codebuddy/gateway')).status).toBe(404);
  });

  it('本机请求放行（不要桌面令牌），key 仍然要验：无 key 401，共享 key / 主代理 key 200', async () => {
    const s = await start();
    expect((await s.call('GET', '/codebuddy/v1/models')).status).toBe(401);
    expect((await s.call('GET', '/codebuddy/v1/models', { 'x-api-key': 'nope' })).status).toBe(401);
    expect((await s.call('GET', '/codebuddy/v1/models', { 'x-api-key': s.keys.get() })).status).toBe(200);
    expect((await s.call('GET', '/codebuddy/v1/models', { authorization: `Bearer ${s.keys.get()}` })).status).toBe(200);
    expect((await s.call('GET', '/codebuddy/v1/models', { 'x-api-key': MAIN_KEY })).status).toBe(200);
  });

  it('子路径被剥掉前缀后交给网关；/codebuddy 本身与未知子路径是网关的 404', async () => {
    const s = await start();
    const key = { 'x-api-key': s.keys.get() };
    const r = await s.call('GET', '/codebuddy/v1/nope', key);
    expect(r.status).toBe(404);
    expect(r.json.error.type).toBe('not_found_error');
    expect((await s.call('GET', '/codebuddy', key)).status).toBe(404);
    // 前缀相似但不是 /codebuddy/ 的路径不走网关
    expect((await s.call('GET', '/codebuddyx/v1/models', key)).json?.type).not.toBe('model');
  });

  it('非本机请求：非 Tailscale 模式 404（哪怕开关打开）', async () => {
    const s = await start();
    s.keys.setEnabled(true);
    expect((await s.call('GET', '/codebuddy/v1/models', { ...REMOTE, 'x-api-key': s.keys.get() })).status).toBe(404);
  });

  it('非本机请求：Tailscale 模式但开关关着 404', async () => {
    const s = await start({ host: 'tailscale' });
    expect((await s.call('GET', '/codebuddy/v1/models', { ...REMOTE, 'x-api-key': s.keys.get() })).status).toBe(404);
  });

  it('非本机请求：x-forwarded-for 是外部地址同样算非本机', async () => {
    const s = await start();
    expect((await s.call('GET', '/codebuddy/v1/models', { 'x-forwarded-for': '100.64.0.9', 'x-api-key': s.keys.get() })).status).toBe(404);
  });

  it('非本机请求：Tailscale 模式 + 开关打开 → 放行（仍要 key）', async () => {
    const s = await start({ host: 'tailscale' });
    s.keys.setEnabled(true);
    const key = s.keys.get();
    expect((await s.call('GET', '/codebuddy/v1/models', REMOTE)).status).toBe(401);
    expect((await s.call('GET', '/codebuddy/v1/models', { ...REMOTE, 'x-api-key': key })).status).toBe(200);
  });

  it('Host 不允许 → 403（本机与非本机都检查）', async () => {
    const s = await start({ host: 'tailscale' });
    s.keys.setEnabled(true);
    const key = { 'x-api-key': s.keys.get() };
    expect((await s.call('GET', '/codebuddy/v1/models', { ...key, host: `evil.example.com:${s.port}` })).status).toBe(403);
    expect((await s.call('GET', '/codebuddy/v1/models', { ...key, host: '127.0.0.1:1' })).status).toBe(403);
    expect((await s.call('GET', '/codebuddy/v1/models', { ...REMOTE, ...key, host: `evil.example.com:${s.port}` })).status).toBe(403);
  });
});

describe('/api/codebuddy/gateway 管理路由', () => {
  const post = (s: Awaited<ReturnType<typeof start>>, p: string, headers: Record<string, string> = {}) => s.call('POST', p, headers);

  it('本机 POST 返回 key、本机地址与内网状态', async () => {
    const s = await start();
    const r = await post(s, '/api/codebuddy/gateway');
    expect(r.status).toBe(200);
    expect(r.json.apiKey).toBe(s.keys.get());
    expect(r.json.enabled).toBe(false);
    expect(r.json.localBaseUrl).toBe(`http://127.0.0.1:${s.port}/codebuddy`);
    expect(r.json.tailnet.available).toBe(false);
    expect(r.json.tailnet.reason).toContain('已关闭');
  });

  it('GET 与未知子路径 404', async () => {
    const s = await start();
    expect((await s.call('GET', '/api/codebuddy/gateway')).status).toBe(404);
    expect((await post(s, '/api/codebuddy/gateway/other')).status).toBe(404);
  });

  it('拒绝非本机请求', async () => {
    const s = await start({ host: 'tailscale' });
    for (const p of ['/api/codebuddy/gateway', '/api/codebuddy/gateway/rotate', '/api/codebuddy/gateway/enabled?enabled=1']) {
      const r = await post(s, p, REMOTE);
      expect(r.status).toBe(403);
      expect(r.text).not.toContain('cbk_');
    }
    expect(s.keys.enabled()).toBe(false);
  });

  it('拒绝带 Origin / Sec-Fetch-Site / Sec-Fetch-Mode 的浏览器请求，且不泄露 key', async () => {
    const s = await start();
    const own = `http://127.0.0.1:${s.port}`;
    const browserHeaders: Record<string, string>[] = [{ origin: own }, { 'sec-fetch-site': 'same-origin' }, { 'sec-fetch-mode': 'cors' }];
    for (const h of browserHeaders) {
      const r = await post(s, '/api/codebuddy/gateway', h);
      expect(r.status).toBe(403);
      expect(r.text).not.toContain('cbk_');
    }
    expect((await post(s, '/api/codebuddy/gateway/enabled?enabled=1', { 'sec-fetch-site': 'same-origin' })).status).toBe(403);
    expect(s.keys.enabled()).toBe(false);
  });

  it('/enabled：只接受 0 / 1，其它 400，且不改开关', async () => {
    const s = await start();
    for (const q of ['?enabled=2', '?enabled=', '?enabled=true', '']) {
      const r = await post(s, `/api/codebuddy/gateway/enabled${q}`);
      expect(r.status).toBe(400);
    }
    expect(s.keys.enabled()).toBe(false);
    expect((await post(s, '/api/codebuddy/gateway/enabled?enabled=1')).json.enabled).toBe(true);
    expect(s.keys.enabled()).toBe(true);
    expect((await post(s, '/api/codebuddy/gateway/enabled?enabled=0')).json.enabled).toBe(false);
    expect(s.keys.enabled()).toBe(false);
  });

  it('开关打开后内网地址：非 Tailscale 模式说明原因，Tailscale 模式给出 /codebuddy 地址', async () => {
    const plain = await start();
    const a = await post(plain, '/api/codebuddy/gateway/enabled?enabled=1');
    expect(a.json.tailnet.available).toBe(false);
    expect(a.json.tailnet.reason).toContain('Tailscale');
    const ts = await start({ host: 'tailscale' });
    const b = await post(ts, '/api/codebuddy/gateway/enabled?enabled=1');
    expect(b.json.tailnet).toEqual({ available: true, anthropicBaseUrl: `http://box.tail1234.ts.net:${ts.port}/codebuddy` });
  });

  it('rotate 返回新 key，旧共享 key 立即失效，新 key 可用', async () => {
    const s = await start();
    const old = (await post(s, '/api/codebuddy/gateway')).json.apiKey as string;
    expect((await s.call('GET', '/codebuddy/v1/models', { 'x-api-key': old })).status).toBe(200);
    const r = await post(s, '/api/codebuddy/gateway/rotate');
    expect(r.status).toBe(200);
    expect(r.json.apiKey).not.toBe(old);
    expect(r.json.apiKey).toMatch(/^cbk_/);
    expect((await s.call('GET', '/codebuddy/v1/models', { 'x-api-key': old })).status).toBe(401);
    expect((await s.call('GET', '/codebuddy/v1/models', { 'x-api-key': r.json.apiKey })).status).toBe(200);
    // 主代理内部 key 不受轮换影响
    expect((await s.call('GET', '/codebuddy/v1/models', { 'x-api-key': MAIN_KEY })).status).toBe(200);
    // 之后再取到的仍是新 key
    expect((await post(s, '/api/codebuddy/gateway')).json.apiKey).toBe(r.json.apiKey);
  });
});
