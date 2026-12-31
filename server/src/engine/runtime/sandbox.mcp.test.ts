import { expect, it, vi } from 'vitest';
import type { McpServerSpec } from '@cosyee/shared';
import type { HostServices, Link } from '../contract.js';
import { testDriverStart } from '../testing/specFixture.js';
import { connectSandbox } from './sandbox.js';

it('VM 清单不携带 MCP，启动和热更新拒绝直接注入的凭据而不改变配置', async () => {
  const call = vi.fn(async (_method: string, _payload: unknown) => ({}));
  const subscribe = () => () => {};
  const link = { state: 'open', call, on: subscribe, onState: subscribe, handle: subscribe } as unknown as Link;
  const { driver } = await connectSandbox(link, {} as HostServices,
    { type: 'claude', machine: 'local', accountId: 'a' }, { kind: 'npm', package: 't', version: '1', bin: 't' },
    { acquire: async () => ({ release() {} }) });
  const remote = { name: 'web', transport: 'http' as const, url: 'https://example.invalid/mcp?version=1', headers: { accept: 'application/json, text/event-stream', 'Content-Type': 'application/json; charset=utf-8' } };
  const local = { name: 'tool', transport: 'stdio' as const, command: 'node', args: ['/mnt/project/tool.js', '--endpoint=https://example.invalid/?version=1'], env: { FILE: '/mnt/project/tool.js' } };
  const blocked: McpServerSpec[] = [
    ...['aUtHoRiZaTiOn', 'Proxy-Authorization', 'Cookie', 'X-Api-Key'].map(key => ({ ...remote, headers: { [key]: 'synthetic-only' } })),
    { ...remote, headers: { 'X-Workspace': 'synthetic-only' } },
    { ...remote, headers: { Accept: 'application/json; extra=synthetic-only' } },
    { ...remote, headers: { 'Content-Type': 'application/json\r\nX-Value: synthetic-only' } },
    { ...local, args: ['--token=synthetic-only'] },
    { ...local, args: ['--password', 'synthetic-only'] },
    { ...local, args: ['--endpoint', 'https://user:synthetic-only@example.invalid/mcp'] },
    { ...local, args: ['--endpoint=https://example.invalid/mcp?api_key=synthetic-only'] },
    { ...remote, url: 'https://user:synthetic-only@example.invalid/mcp' },
    { ...remote, url: remote.url + '&access%5Ftoken=synthetic-only' },
    { ...remote, transport: 'sse', url: remote.url + '&X-Amz-Signature=synthetic-only' },
    { ...local, env: { SERVICE_TOKEN: 'synthetic-only' } },
    { ...local, env: { DATABASE_URL: 'postgres://user:synthetic-only@example.invalid/db' } },
  ];
  const spec = testDriverStart('claude', { sessionId: 's', cwd: '/mnt/project', systemPrompt: '',
    account: { accountId: 'a', home: '/home/a', env: {} },
    resources: { revision: '1', tools: {}, skills: [], cosyeeTools: [], mcp: [remote, local] } });
  const original = { ...spec.resources, mcp: [...blocked, remote] };
  await driver.inventory(spec.account, { cwd: spec.cwd, resources: original });
  expect(call).toHaveBeenLastCalledWith('driver.inventory', { args: [spec.account, { cwd: spec.cwd, resources: { ...original, mcp: [] } }] });
  expect(original.mcp).toEqual([...blocked, remote]);
  const session = await driver.start(spec, () => {});
  expect(call).toHaveBeenLastCalledWith('driver.start', { id: expect.any(String), spec }, expect.anything());
  call.mockClear();
  for (const server of blocked) {
    const resources = { ...spec.resources, mcp: [remote, server] };
    await expect(driver.start({ ...spec, resources }, () => {})).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(session.configure({ resources })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  }
  expect(call).not.toHaveBeenCalled();
  await session.configure({ resources: spec.resources });
  expect(call).toHaveBeenCalledWith('session.configure', { id: expect.any(String), args: [{ resources: spec.resources }] });
  await session.close();
  await driver.dispose();
});
