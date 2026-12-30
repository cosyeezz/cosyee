import { expect, it } from 'vitest';
import type { Json } from './codex/common/rpc.js';
import { fixture, prompt } from './codex/common/fixture.js';

const demo = { name: 'demo', transport: 'http' as const, url: 'http://example.invalid/mcp' };

it('Codex：外部服务只在活跃回合按宿主策略放行，不额外请求工具声明', async () => {
  const f = await fixture('codex');
  const session = await f.start({ resources: { ...f.spec.resources, mcp: [demo], tools: { disable: ['mcp__blocked__write'] } } });
  const inner = session as unknown as { request(method: string, p: Json): Promise<Json> };
  const ask = async (serverName: string) => (await inner.request('mcpServer/elicitation/request',
    { serverName, _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'write' } })).action;
  const config = (await f.wire()).find(l => l.method === 'thread/start')!.params.config;
  expect(config['mcp_servers.demo'].default_tools_approval_mode).toBe('prompt');
  const queries = async () => (await f.wire()).filter(l => l.method === 'mcpServerStatus/list').length;
  const initial = await queries();
  expect(await ask('demo')).toBe('decline');
  await session.prompt(prompt('hold'));
  expect(await ask('demo')).toBe('accept');
  expect(await ask('blocked')).toBe('decline');
  expect(await queries()).toBe(initial);
  await session.interrupt();
  await session.close();
});

it.each([{ kind: 'delegate' as const, unattended: true }, { unattended: true }])('Codex：%o 不改外部服务的询问方式', async extra => {
  const f = await fixture('codex');
  const session = await f.start({ ...extra, resources: { ...f.spec.resources, mcp: [demo] } });
  const config = (await f.wire()).find(l => l.method === 'thread/start')!.params.config;
  expect(config['mcp_servers.demo']).not.toHaveProperty('default_tools_approval_mode');
  await session.close();
});

it('Codex：显式可交互的委派按“有人能回答”处理，外部服务每次都问宿主', async () => {
  const f = await fixture('codex');
  const session = await f.start({ kind: 'delegate', unattended: false, resources: { ...f.spec.resources, mcp: [demo] } });
  const config = (await f.wire()).find(l => l.method === 'thread/start')!.params.config;
  expect(config['mcp_servers.demo'].default_tools_approval_mode).toBe('prompt');
  await session.close();
});
