import http from 'node:http';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import type { DelegateCtx, DelegateJobs } from '../../delegate/jobs.js';
import { createHandler, type HttpDeps } from '../../http.js';
import type { Json } from '../../transcript.js';
import { delegateContext } from './delegateContext.js';
import type { EngineCore } from './core.js';
import { registerEngineMcp, type EngineMcpOptions } from './mcpBridge.js';

it('HTTP 桥握手、按会话动态过滤、调用转发和重签', async () => {
  let port = 0;
  const handler = createHandler({ port: () => port, authToken: 'desktop', webDist: null } as HttpDeps);
  const server = http.createServer((req, res) => void handler(req, res));
  const callTool = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
  const profile = { disabledTools: ['Skill'], disabledAgents: ['research'] };
  const opts: EngineMcpOptions = {
    jobs: { callTool } as unknown as DelegateJobs,
    ctx: () => ({ agents: { configDir: '', cwd: '', disabled: [] } } as unknown as DelegateCtx),
    profile: () => profile,
    host: { openCard: vi.fn(), enterPlanMode: vi.fn() },
    exposureEngine: 'agy', immediate: true, intentTools: true,
  };
  const first = registerEngineMcp('test-session', opts);
  let second: typeof first | undefined;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    port = (server.address() as { port: number }).port;
    const base = 'http://127.0.0.1:' + port;
    const post = (method: string, params = {}, token = first.token) =>
      fetch(base + '/mcp/engine/' + token, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: method.startsWith('notifications/') ? undefined : 7, method, params }),
      });
    const rpc = async (method: string, params = {}) => (await post(method, params)).json() as Promise<Json>;
    for (const suffix of ['', '/mcp/engine/' + first.token]) {
      expect((await fetch(base + '/.well-known/oauth-protected-resource' + suffix)).status).toBe(404);
    }
    expect((await post('initialize', {}, 'bad')).status).toBe(401);
    expect(await rpc('server/discover')).toMatchObject({ id: 7, error: { code: -32601 } });
    expect(await rpc('initialize', { protocolVersion: '2025-03-26' })).toMatchObject({
      id: 7, result: { protocolVersion: '2025-03-26', serverInfo: { name: 'cosyee' } },
    });
    expect((await post('notifications/initialized')).status).toBe(202);
    const list = async (): Promise<Json[]> => (await rpc('tools/list')).result.tools;
    const tools = await list();
    const name = 'mcp__cosyee__delegate';
    expect(tools.find(t => t.name === name)?._meta?.['antigravity/alwaysLoad']).toBe(true);
    expect(tools.find(t => t.name === 'mcp__cosyee__delegate_agents')?._meta?.['antigravity/alwaysLoad']).toBeUndefined();
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining([name, 'AskUserQuestion', 'ExitPlanMode']));
    expect(tools.some((t) => t.name === 'Skill')).toBe(false);
    const description = (items: Json[]) => items.find((t) => t.name === name)!.inputSchema.properties.agent.description;
    expect(description(tools)).not.toContain('- research:');
    const params = { name, arguments: { agent: 'research', task: 'test' } };
    expect((await rpc('tools/call', params)).error).toMatchObject({ code: -32602, message: expect.stringContaining('Report the blocker') });
    profile.disabledAgents = ['verify'];
    expect(description(await list())).toContain('- research:');
    expect((await rpc('tools/call', params)).result.content[0].text).toBe('ok');
    expect(callTool).toHaveBeenCalledWith('delegate', params.arguments,
      expect.objectContaining({ agents: expect.objectContaining({ disabled: ['verify'] }) }), '', expect.any(AbortSignal));
    first.delegateStart('call-1');
    await rpc('tools/call', params);
    expect(callTool).toHaveBeenLastCalledWith('delegate', params.arguments, expect.anything(), 'call-1', expect.any(AbortSignal));
    profile.disabledTools = [name];
    // 读写分离：tools/list 始终保持启动期 bootProfile 快照不变，tools/call 按实时 liveProfile 拦截并返回标准 MCP isError
    expect((await list()).some((t) => t.name === name)).toBe(true);
    expect(await rpc('tools/call', params)).toMatchObject({
      result: { isError: true, content: [{ type: 'text', text: 'Tool "delegate" is disabled.' }] },
    });
    expect(callTool).toHaveBeenCalledTimes(2);
    // 验证 in-flight runningTools 与 onToolStart 追踪
    let releaseCall!: () => void;
    callTool.mockImplementationOnce(() => new Promise((resolve) => {
      releaseCall = () => resolve({ content: [{ type: 'text', text: 'slow-ok' }] });
    }));
    profile.disabledTools = [];
    const started: string[] = [];
    const ended: string[] = [];
    second = registerEngineMcp('test-session', {
      ...opts,
      naming: 'bare',
      bootProfile: { disabledTools: ['record_decision'], disabledAgents: [] },
      onToolStart: (toolName) => {
        started.push(toolName);
        return () => ended.push(toolName);
      },
    });
    const bare = await (await post('tools/list', {}, second.token)).json() as Json;
    expect(bare.result.tools.map((t: Json) => t.name)).toEqual(expect.arrayContaining(['delegate', 'ExitPlanMode']));
    expect(bare.result.tools.some((t: Json) => t.name === 'record_decision')).toBe(false);
    const double = { ...params, name: 'mcp_cosyee_' + name };
    const invoke = async () => (await post('tools/call', double, second!.token)).json() as Promise<Json>;
    const inflightReq = invoke();
    await vi.waitFor(() => expect(second!.runningTools()).toEqual(['mcp__cosyee__delegate']));
    expect(started).toEqual(['mcp__cosyee__delegate']);
    releaseCall();
    expect((await inflightReq).result.content[0].text).toBe('slow-ok');
    expect(second.runningTools()).toEqual([]);
    expect(ended).toEqual(['mcp__cosyee__delegate']);
    profile.disabledTools = ['mcp_cosyee_delegate'];
    expect(await invoke()).toMatchObject({
      result: { isError: true, content: [{ type: 'text', text: 'Tool "delegate" is disabled.' }] },
    });
    first.dispose();
    expect((await post('initialize')).status).toBe(401);
    expect((await post('initialize', {}, second.token)).status).toBe(200);
  } finally {
    first.dispose();
    second?.dispose();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('无可用委派路线时返回具体原因与占位后端，不误选其它可用后端', async () => {
  const config = { model: 'm', effort: 'low' } as const;
  const engine = { config } as unknown as EngineCore;
  const init = {
    sessionId: 's', cwd: '/work', config, hooks: {}, isNew: true,
    delegateBackends: { agy: { id: 'agy', available: () => true } },
    subagents: () => ({ delegate: { default: null } }),
    disabledAgents: () => [],
  } as never;
  const ctx = delegateContext(init, engine);
  expect(ctx.backend.id).toBe('unavailable');
  expect(ctx.backend.available()).toBe(false);
  expect(ctx.backend.availability?.()).toEqual({ ok: false, reason: '还没有选择委派账号' });
  expect(ctx.route?.('research')).toBeNull();
  expect(ctx.routeUnavailableReason?.('research')).toContain('还没有选择默认委派账号');
  await expect(ctx.backend.run({} as never)).rejects.toThrow('No delegate backend is available: 还没有选择委派账号');
});
