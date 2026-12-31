import type { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { BODY_LIMIT, createHandler, type HttpDeps } from '../http.js';
import { HubApi } from './api.js';
import { createLocalHubSession } from './localSession.js';
import type { TaskStore } from './contract.js';

function fixture(hubApi?: HttpDeps['hubApi'], authToken = 'ui', hubDisabled = false, hubFrontApi?: HttpDeps['hubFrontApi'], host = '127.0.0.1', hubLocalSession?: HttpDeps['hubLocalSession'], hubProject?: HttpDeps['hubProject']) {
  const handler = createHandler({
    port: () => 12345, host, authToken, agentToken: 'agent', hubApi, hubDisabled, hubFrontApi, hubLocalSession, hubProject,
  } as unknown as HttpDeps);
  return async (method: string, url: string, raw = '', headers: Record<string, string> = {}, remoteAddress = '127.0.0.1') => {
    const req = Object.assign(new PassThrough(), {
      method, url, socket: { remoteAddress },
      headers: { host: '127.0.0.1:12345', 'x-cosyee-token': 'ui', ...headers },
    });
    let status = 0, body: unknown;
    let setCookie: string | undefined;
    const res = { req, setHeader(name: string, value: string) { if (name === 'Set-Cookie') setCookie = value; }, writeHead(code: number) { status = code; }, end(data: string) { body = JSON.parse(data); } };
    req.end(raw);
    await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    return { status, body, ...(setCookie && { setCookie }) };
  };
}

const action = JSON.stringify({ clientId: 'a', action: { type: 'deliver', key: '1:delivery:1', op: 'merge' } });

it('桌面项目写入绑定最近展示的项目，切换、冷开、读取正文期间换项目均拒绝旧确认', async () => {
  const make = () => ({ handle: vi.fn(() => ({ status: 200, body: { revision: 1 } })) });
  const a = make(), b = make(), front = make();
  let active: typeof a | undefined = a;
  const resolve = vi.fn(() => active);
  const start = () => fixture(undefined, '', false, front, '127.0.0.1', createLocalHubSession(), resolve);
  let request = start();
  const get = async () => {
    const result = await request('GET', '/api/hub', '', { 'sec-fetch-site': 'same-origin' });
    return { cookie: result.setCookie!.split(';')[0], origin: 'http://127.0.0.1:12345',
      'x-cosyee-hub-scope': (result.body as { scope: string }).scope };
  };
  const post = (headers: Record<string, string>) => request('POST', '/api/hub/action', action, headers);
  const first = await get();
  expect(first['x-cosyee-hub-scope']).toBeTruthy();
  expect((await post({ cookie: first.cookie, origin: first.origin })).status).toBe(409);
  expect((await post(first)).body).toMatchObject({ scope: first['x-cosyee-hub-scope'] });
  active = b;
  expect((await post(first)).status).toBe(409);
  expect(b.handle).not.toHaveBeenCalled();
  const second = await get();
  expect((await post(first)).status).toBe(409);
  resolve.mockReturnValueOnce(b).mockReturnValueOnce(a);
  expect((await post(second)).status).toBe(409);
  expect(b.handle).toHaveBeenCalledTimes(1);
  active = a;
  const third = await get();
  expect(third['x-cosyee-hub-scope']).not.toBe(first['x-cosyee-hub-scope']);
  request = start();
  const fresh = await get();
  expect((await post({ ...third, cookie: fresh.cookie })).status).toBe(409);
  active = undefined;
  expect((await request('POST', '/api/hub/send', '{}', fresh)).status).toBe(409);
  expect(front.handle).not.toHaveBeenCalled();
});

it('经受保护入口读快照、发送、操作；请求体不能指定身份', async () => {
  const snapshot = { revision: 0, items: [], flow: [], workspaces: [] };
  const request = fixture(new HubApi({
    store: { replay: () => undefined, get: () => undefined } as unknown as TaskStore,
    transition: () => { throw Error(); }, workspaceAllowed: () => false,
    readSnapshot: () => snapshot, now: () => 1, notify: () => {},
    routeAuto: () => { snapshot.revision++; },
  }));
  expect(await request('GET', '/api/hub')).toEqual({ status: 200, body: snapshot });
  const send = { clientId: 's', text: '问题', target: { kind: 'auto' } };
  expect((await request('POST', '/api/hub/send', JSON.stringify({ ...send, role: 'user' }))).status).toBe(400);
  expect(await request('POST', '/api/hub/send', JSON.stringify(send))).toEqual({ status: 200, body: { ...snapshot, revision: 1 } });
  expect((await request('POST', '/api/hub/action', action)).status).toBe(409);
});

it('非本机、未认证、携带任意代理头及跨域请求不能读取或代用户授权', async () => {
  const api = { handle: vi.fn() };
  const request = fixture(api);
  const headers: Record<string, string>[] = [
    { 'x-cosyee-token': '' }, { 'x-cosyee-agent-token': 'agent' }, { 'x-cosyee-agent-token': 'invalid' },
    { 'x-forwarded-for': '192.0.2.1' }, { origin: 'https://invalid.example' }, { host: 'invalid.example' },
  ];
  for (const h of headers) expect((await request('POST', '/api/hub/action', action, h)).status).toBe(403);
  expect((await request('GET', '/api/hub', '', {}, '192.0.2.1')).status).toBe(403);
  expect((await fixture(api, '')('POST', '/api/hub/action', action)).status).toBe(403);
  expect(api.handle).not.toHaveBeenCalled();
});

it('独立前台沿用普通界面权限，支持本机、远程直连和 Tailscale HTTPS，不开放任务操作', async () => {
  const api = { handle: vi.fn(() => ({ status: 200, body: {} })) };
  const request = fixture(undefined, '', false, api, 'tailscale');
  const send = JSON.stringify({ clientId: 's', text: '问题', target: { kind: 'auto' } });
  const ui = { 'x-cosyee-token': '' };
  const proxy = { ...ui, host: 'pc.example.ts.net', origin: 'https://pc.example.ts.net',
    'tailscale-user-login': 'remote', 'x-forwarded-for': '100.64.0.8' };
  const direct = { ...ui, host: 'pc.example.ts.net:12345', origin: 'http://pc.example.ts.net:12345' };
  for (const headers of [ui, direct, proxy]) {
    const ip = headers === direct ? '100.64.0.8' : '127.0.0.1';
    expect((await request('GET', '/api/hub', '', headers, ip)).status).toBe(200);
    expect((await request('POST', '/api/hub/send', send, headers, ip)).status).toBe(200);
    expect((await request('POST', '/api/hub/action', action, headers, ip)).status).toBe(403);
  }
  for (const headers of [{ ...proxy, origin: 'https://invalid.example' }, { ...proxy, host: 'invalid.example' },
    { ...proxy, 'x-cosyee-agent-token': 'agent' }, { ...proxy, 'x-cosyee-agent-token': 'invalid' }]) {
    expect((await request('POST', '/api/hub/send', send, headers)).status).toBe(403);
  }
  const secured = fixture(undefined, 'ui', false, api, 'tailscale');
  expect((await secured('GET', '/api/hub', '', proxy)).status).toBe(403);
  const loggedIn = { ...proxy, 'x-cosyee-token': 'ui' };
  expect((await secured('POST', '/api/hub/send', send, loggedIn)).status).toBe(200);
  expect((await fixture(api, 'ui', false, api, 'tailscale')('GET', '/api/hub', '', loggedIn)).status).toBe(403);
  expect(api.handle).toHaveBeenCalledTimes(7);
});

it('无全局令牌的桌面只给本机同源界面任务权限，未认证请求仅可访问独立问答', async () => {
  const tasks = { handle: vi.fn(() => ({ status: 200, body: { tasks: true } })) };
  const front = { handle: vi.fn(() => ({ status: 200, body: { front: true } })) };
  const request = fixture(tasks, '', false, front, 'tailscale', createLocalHubSession());
  const ui = { 'x-cosyee-token': '', 'sec-fetch-site': 'same-origin' };
  const first = await request('GET', '/api/hub', '', ui);
  expect(first.body).toEqual({ tasks: true });
  const cookie = first.setCookie!.split(';')[0]!;
  const write = { ...ui, cookie, origin: 'http://127.0.0.1:12345' };
  for (const path of ['send', 'action']) {
    expect((await request('POST', `/api/hub/${path}`, '{}', write)).body).toEqual({ tasks: true });
  }
  for (const headers of [{ ...write, cookie: '' }, { ...ui, cookie }, { ...write, origin: 'http://localhost:12345' },
    { ...write, 'sec-fetch-site': 'cross-site' }, { ...write, 'x-forwarded-for': '127.0.0.1' },
    { ...write, 'x-cosyee-agent-token': 'bad' }, { ...write, 'x-cosyee-agent-token': 'agent' }]) {
    expect((await request('POST', '/api/hub/action', action, headers)).status).toBe(403);
  }
  const proxy = { ...ui, host: 'pc.example.ts.net', origin: 'https://pc.example.ts.net', 'tailscale-user-login': 'remote' };
  for (const headers of [{ 'x-cosyee-token': '' }, proxy, ui]) {
    const ip = headers === ui ? '100.64.0.8' : '127.0.0.1';
    expect(await request('GET', '/api/hub', '', headers, ip)).toEqual({ status: 200, body: { front: true } });
    expect((await request('POST', '/api/hub/send', '{"text":"问题"}', headers, ip)).body).toEqual({ front: true });
    expect((await request('POST', '/api/hub/action', action, headers, ip)).status).toBe(403);
  }
  expect(tasks.handle).toHaveBeenCalledTimes(3);
  expect(front.handle).toHaveBeenCalledTimes(6);
});

it('只允许契约中的路径、方法和限长 JSON 对象', async () => {
  const api = { handle: vi.fn() };
  const request = fixture(api);
  for (const path of ['submit', 'send/', 'action/more', 'extra/../action']) {
    expect((await request('POST', `/api/hub/${path}`, action)).status).toBe(404);
  }
  expect((await request('POST', '/api/hub')).status).toBe(405);
  expect((await request('GET', '/api/hub/action')).status).toBe(405);
  for (const raw of ['{', '[]', 'null']) expect((await request('POST', '/api/hub/send', raw)).status).toBe(400);
  expect((await request('POST', '/api/hub/action', ' '.repeat(BODY_LIMIT + 1))).status).toBe(413);
  expect(api.handle).not.toHaveBeenCalled();
});

it('仅在明确未配置宿主时标识停用，仍保留路径和方法检查', async () => {
  const request = fixture(undefined, 'ui', true);
  expect(await request('GET', '/api/hub')).toEqual({ status: 503, body: { error: '当前服务未启用管家', code: 'HUB_DISABLED' } });
  expect((await request('GET', '/api/hub/send')).status).toBe(405);
  expect((await request('GET', '/api/hub/unknown')).status).toBe(404);
});

it('未装配或内部异常返回固定 503，不暴露异常原文', async () => {
  expect(await fixture()('GET', '/api/hub')).toEqual({ status: 503, body: { error: '管家服务不可用' } });
  const request = fixture({ handle() { throw Error('internal'); } });
  expect(await request('POST', '/api/hub/action', action)).toEqual({ status: 503, body: { error: '暂时无法核实，请用原操作号重试' } });
});
