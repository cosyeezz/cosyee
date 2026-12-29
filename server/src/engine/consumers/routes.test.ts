import { afterEach, expect, it, vi } from 'vitest';
import { ENGINE_ROUTES as routes } from '@cosyee/shared';
import { createMockFixture } from '../testing/mock-engine.js';
import { engineRoute } from './routes.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function setup() {
  const f = createMockFixture();
  const { registry, type, cwd } = f;
  const sessions = { registry, updated: vi.fn() };
  cleanups.push(async () => { await f.dispose(); });
  const engine = await registry.get(type);
  const session = await engine.open({ cwd, sessionId: 'a/b %', kind: 'chat' });
  const main = { id: session.sessionId, session };
  const request = (path: string, method = 'GET', data?: unknown) =>
    engineRoute(sessions, method, new URL(path, 'http://local'), async () => data);
  return { f, registry, type, main, engine, request, sessions };
}

it('静态清单不取惰性注册中心，缺目录、指定账号及失效会话均不能回退', async () => {
  const inventory = vi.fn(async () => []);
  const registry = vi.fn((): never => { throw new Error('不应启动运行时'); });
  const scope = { get registry() { return registry(); }, defaultInventory: inventory };
  for (const kind of ['tools', 'skills', 'mcp'] as const) {
    const url = (query: string) => new URL(routes[kind]('claude') + query, 'http://local');
    const get = (q: string) => engineRoute(scope, 'GET', url(q));
    expect(await get('?cwd=%2Fworkspace')).toEqual({ status: 200, body: [] });
    expect(inventory).toHaveBeenCalledWith(kind, 'claude', '/workspace', undefined);
    for (const q of ['', '?cwd=%20', '?cwd=a&cwd=b', '?cwd=a&accountId=other']) {
      expect((await get(q))?.status).toBe(400);
    }
    expect((await engineRoute(scope, 'PUT', url('?cwd=a')))?.status).toBe(405);
  }
  expect(registry).not.toHaveBeenCalled();
  const { registry: live, type } = await setup();
  for (const id of ['', 'missing']) {
    const url = new URL(routes.tools(type) + '?cwd=a&sessionId=' + id, 'http://local');
    const result = await engineRoute({ registry: live, ownsChat: () => false, defaultInventory: inventory }, 'GET', url);
    expect(result?.status).toBe(id ? 404 : 400);
  }
  expect(inventory).toHaveBeenCalledTimes(3);
});

it('账号及账号引用只输出展示字段', async () => {
  const { engine, request, type } = await setup();
  const [account] = await engine.accounts();
  const extra = { ...account, token: 'secret', ref: { ...account.ref, password: 'secret' } };
  vi.spyOn(engine, 'accounts').mockResolvedValueOnce([extra]);
  expect((await request(routes.accounts(type)))?.body).toEqual([account]);
});

it('列举引擎、账号、按机器上的实际账号刷新模型，不暴露额度直读入口', async () => {
  const { registry, type, engine, request } = await setup();
  expect((await request(routes.engines))?.body).toEqual([await engine.describe()]);
  expect((await request(routes.accounts(type)))?.body).toEqual(await engine.accounts());
  const account = { machine: registry.machine, type, accountId: 'second' };
  const query = '?accountId=second&fresh=true&machine=' + registry.machine;
  const models = vi.spyOn(engine, 'models');
  expect((await request(routes.models(type) + query))?.status).toBe(200);
  expect(models).toHaveBeenCalledWith({ account, fresh: true });
  expect(await request(`${routes.engines}/${type}/quota${query}`)).toBeUndefined();
  expect((await request(routes.engines + '?machine=other'))?.status).toBe(503);
  expect((await request(routes.models(type) + '?accountId='))?.status).toBe(400);
  expect((await request(routes.models(type) + '?accountId=disabled'))?.status).toBe(409);
});

it('读写默认策略，三类资源有会话时忽略草稿账号和目录', async () => {
  const { type, main, request } = await setup();
  const policy = {
    tools: { disableCategories: ['edit'] }, skills: { review: 'user-invocable-only' },
    mcp: { add: [{ name: 'project', transport: 'stdio', command: 'demo' }], remove: ['example'] },
  };
  expect((await request(routes.policy(type), 'PUT', policy))?.body).toEqual(policy);
  expect((await request(routes.policy(type)))?.body).toEqual(policy);
  const scope = '?sessionId=' + encodeURIComponent(main.id) + '&accountId=disabled&cwd=wrong';
  expect((await request(routes.tools(type) + scope))?.body).toContainEqual(expect.objectContaining({
    category: 'edit', enabled: false,
  }));
  expect((await request(routes.skills(type) + scope))?.body).toContainEqual(expect.objectContaining({
    id: 'review', mode: 'user-invocable-only',
  }));
  expect((await request(routes.mcp(type) + scope))?.body).toMatchObject([{ name: 'project' }]);
  expect((await request(routes.mcp(type) + '?accountId=disabled'))?.status).toBe(409);
});

it('MCP 清单读取异常返回明确的服务不可用，不泄露驱动内部错误', async () => {
  const { engine, type, request } = await setup();
  vi.spyOn(engine, 'mcp').mockRejectedValueOnce(new Error('private'));
  const reply = await request(routes.mcp(type));
  expect(reply).toMatchObject({ status: 503, body: { error: { code: 'ENGINE_UNAVAILABLE', message: expect.stringContaining('MCP') } } });
  expect(JSON.stringify(reply)).not.toContain('private');
});

it('会话路径解码一次，配置的部分失败原样返回并同步主会话实际账号', async () => {
  const { main, request, sessions } = await setup();
  const path = routes.session(main.id);
  expect((await request(path))?.body).toMatchObject({
    info: { sessionId: main.id }, capabilities: expect.arrayContaining([expect.objectContaining({ id: 'plan' })]),
  });
  const result = await request(path, 'PATCH', {
    account: { ...(await main.session.info()).account, accountId: 'second' }, model: 'missing',
  });
  expect(result).toMatchObject({ status: 200, body: { fields: {
    account: { actual: 'second' }, model: { error: { code: 'MODEL_UNAVAILABLE' } },
  } } });
  const actual = await main.session.info();
  expect(actual.account.accountId).toBe('second');
  expect(sessions.updated).toHaveBeenCalledWith(actual, result?.body);
  expect((await request(routes.context(main.id)))?.body).toBeNull();
  const invoke = (cap: string, op: string, payload: unknown) => request(routes.invoke(main.id), 'POST', { cap, op, payload });
  expect((await invoke('plan', 'set', { on: true }))?.status).toBe(200);
  expect(main.session.state().settings.permissionMode).toBe('plan');
  expect((await invoke('plan', 'set', { on: 'false' }))?.status).toBe(400);
  expect((await invoke('other', 'remove', {}))?.status).toBe(422);
  expect((await invoke('compact', 'start', {}))?.status).toBe(422);
});

it('拒绝畸形参数、错误方法、绕过拓扑的修改，不透出普通异常', async () => {
  const { registry, type, main, request } = await setup();
  for (const data of [{ tools: { only: false } }, { skills: { id: 'hidden' } },
    { mcp: { add: [{ name: 'a', transport: 'http', url: 'file:///invalid' }] } }]) {
    expect((await request(routes.policy(type), 'PUT', data))?.status).toBe(400);
  }
  expect((await request(routes.session(main.id), 'PATCH', { egress: {} }))?.status).toBe(400);
  expect((await request(routes.session('missing')))?.status).toBe(404);
  expect((await request(routes.engines, 'PUT'))?.status).toBe(405);
  expect((await request('/api/engines/%/accounts'))?.status).toBe(400);
  expect(await request('/api/engine/topology')).toBeUndefined();
  vi.spyOn(registry, 'list').mockRejectedValueOnce(new Error('private'));
  expect(await request(routes.engines)).toEqual({ status: 500, body: {
    error: { code: 'INTERNAL', message: '引擎请求失败', retryable: false },
  } });
});

it('查询参数重复、PATCH 字段/账号校验与读取请求体失败都按契约返回', async () => {
  const { main, request, sessions, type, registry } = await setup();
  expect((await request(routes.accounts(type) + '?machine=' + registry.machine + '&machine=other'))?.status).toBe(400);
  expect((await request(routes.models(type) + '?fresh=true&fresh=false'))?.status).toBe(400);
  expect((await request(routes.models(type) + '?fresh=yes'))?.status).toBe(400);
  const path = routes.session(main.id);
  expect((await request(path, 'PATCH', { unknown: 1 }))?.status).toBe(400);
  expect((await request(path, 'PATCH', { model: '' }))?.status).toBe(400);
  expect((await request(path, 'PATCH', { account: { type: 'scripted' } }))?.status).toBe(400);
  expect((await request(path, 'POST', {}))?.status).toBe(405);
  expect((await request(path + '/extra'))).toBeUndefined();
  expect(await engineRoute(sessions, 'PUT', new URL(routes.policy(type), 'http://local'), async () => {
    throw new Error('坏请求体');
  }))
    .toMatchObject({ status: 400 });
});

it('invoke 校验各能力载荷并调用白名单操作', async () => {
  const { main, request } = await setup();
  const invoke = (cap: string, op: string, payload: unknown) =>
    request(routes.invoke(main.id), 'POST', { cap, op, payload });
  expect((await invoke('plan', 'set', { on: false }))?.status).toBe(200);
  expect((await invoke('plan', 'set', {}))?.status).toBe(400);
  expect((await invoke('background', 'stop', {}))?.status).toBe(400);
  expect((await invoke('background', 'stop', { taskId: 'missing' }))?.body).toEqual({ ok: false });
  expect((await invoke('plan', 'unknown', {}))?.status).toBe(422);
  expect((await request(routes.invoke(main.id), 'GET'))?.status).toBe(405);
  expect((await request(routes.context(main.id)))?.status).toBe(200);
  expect((await request(routes.context(main.id) + '?machine=other'))?.status).toBe(503);
});

it('invoke 透传 rewind/fork/compact/subagents 白名单载荷并拒绝非法字段', async () => {
  const { main, request } = await setup();
  const invoke = (cap: string, op: string, payload: unknown) =>
    request(routes.invoke(main.id), 'POST', { cap, op, payload });
  const spy = vi.spyOn(main.session, 'invoke');
  const next = (value: unknown) =>
    (spy as unknown as { mockResolvedValueOnce(v: unknown): void }).mockResolvedValueOnce(value);

  next({ prefill: [{ type: 'text', text: '旧消息' }] });
  expect(await invoke('rewind', 'apply', { messageId: 'm1' })).toEqual({
    status: 200, body: { prefill: [{ type: 'text', text: '旧消息' }] },
  });
  expect(spy).toHaveBeenLastCalledWith('rewind', 'apply', { messageId: 'm1' });

  next({ sessionId: 'fork-1' });
  expect(await invoke('fork', 'create', { messageId: 'm1', title: '分叉' })).toEqual({
    status: 200, body: { sessionId: 'fork-1' },
  });
  expect(spy).toHaveBeenLastCalledWith('fork', 'create', { messageId: 'm1', title: '分叉' });

  next({});
  expect(await invoke('compact', 'start', { focus: '整理上下文' })).toEqual({ status: 200, body: {} });
  expect(spy).toHaveBeenLastCalledWith('compact', 'start', { focus: '整理上下文' });

  const page = { version: 'v1', entries: [], hasMore: false };
  next(page);
  expect(await invoke('subagents', 'history', {
    toolUseId: 'tool-1', query: { turns: 'all', limit: 10, before: 4, locate: 'u1', since: 'v0' },
  })).toEqual({ status: 200, body: page });
  expect(spy).toHaveBeenLastCalledWith('subagents', 'history', {
    toolUseId: 'tool-1', query: { turns: 'all', limit: 10, before: 4, locate: 'u1', since: 'v0' },
  });

  for (const [cap, op, payload] of [
    ['rewind', 'apply', {}],
    ['rewind', 'apply', { messageId: '' }],
    ['rewind', 'apply', { messageId: 1 }],
    ['fork', 'create', { messageId: 1 }],
    ['fork', 'create', { title: 1 }],
    ['compact', 'start', { focus: 1 }],
    ['subagents', 'history', {}],
    ['subagents', 'history', { toolUseId: '' }],
    ['subagents', 'history', { toolUseId: 't', query: { turns: -1 } }],
    ['subagents', 'history', { toolUseId: 't', query: { limit: 1.5 } }],
    ['subagents', 'history', { toolUseId: 't', query: { locate: '' } }],
    ['subagents', 'history', { toolUseId: 't', query: { unknown: 1 } }],
  ] as const) {
    expect((await invoke(cap, op, payload))?.status, `${cap}.${op} ${JSON.stringify(payload)}`).toBe(400);
  }
});
