import type { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { BODY_LIMIT, createHandler, type HttpDeps } from '../http.js';
import { HubApi } from './api.js';
import type { TaskStore } from './contract.js';

function fixture(hubApi?: HttpDeps['hubApi'], authToken = 'ui') {
  const handler = createHandler({
    port: () => 12345, authToken, agentToken: 'agent', hubApi,
  } as unknown as HttpDeps);
  return async (method: string, url: string, raw = '', headers: Record<string, string> = {}, remoteAddress = '127.0.0.1') => {
    const req = Object.assign(new PassThrough(), {
      method, url, socket: { remoteAddress },
      headers: { host: '127.0.0.1:12345', 'x-cosyee-token': 'ui', ...headers },
    });
    let status = 0, body: unknown;
    const res = { req, writeHead(code: number) { status = code; }, end(data: string) { body = JSON.parse(data); } };
    req.end(raw);
    await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    return { status, body };
  };
}

const action = JSON.stringify({ clientId: 'a', action: { type: 'deliver', key: '1:delivery:1', op: 'merge' } });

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

it('未装配或内部异常返回固定 503，不暴露异常原文', async () => {
  expect(await fixture()('GET', '/api/hub')).toEqual({ status: 503, body: { error: '管家服务不可用' } });
  const request = fixture({ handle() { throw Error('internal'); } });
  expect(await request('POST', '/api/hub/action', action)).toEqual({ status: 503, body: { error: '暂时无法核实，请用原操作号重试' } });
});
