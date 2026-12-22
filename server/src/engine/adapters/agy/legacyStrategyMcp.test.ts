import { expect, it, vi } from 'vitest';
import type { ToolPolicy } from '@cosyee/shared';
import { fault, type DriverContext } from '../../contract.js';
import { fixture, legacy } from './legacyStrategyFixture.js';

const docs = { name: 'docs', transport: 'http' as const, url: 'https://docs.invalid/mcp', headers: { 'X-Page': 'test' } };
const pipe = { name: 'pipe', transport: 'stdio' as const, command: 'memory-only' };
const all = ['read_file', 'mcp__docs__read', 'mcp__docs__write'];

function catalog(list?: (id: number) => Response) {
  const calls: { method: string; cursor?: string; session: string | null; version: string | null }[] = [];
  const closed = vi.fn();
  const fetch: DriverContext['fetch'] = async (url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    const headers = new Headers(init?.headers);
    const method = init?.method === 'DELETE' ? 'DELETE' : body.method;
    calls.push({ method, cursor: body.params?.cursor, session: headers.get('Mcp-Session-Id'),
      version: headers.get('MCP-Protocol-Version') });
    if (url !== docs.url || init?.redirect !== 'error' || headers.get('X-Page') !== 'test') throw Error('意外的 MCP 请求');
    const id = body.id;
    switch (method) {
      case 'initialize':
        return Response.json({ id, result: { protocolVersion: '2025-06-18' } }, { headers: { 'Mcp-Session-Id': 'memory' } });
      case 'notifications/initialized': return new Response(null, { status: 202 });
      case 'tools/list':
        if (list) return list(id);
        return Response.json({ id, result: body.params.cursor === 'page2'
          ? { tools: [{ name: 'write' }] } : { tools: [{ name: 'read' }], nextCursor: 'page2' } });
      case 'DELETE': return new Response(new ReadableStream({ cancel: closed }));
      default: throw Error('未知的 MCP 请求');
    }
  };
  return { calls, closed, fetch };
}

it('HTTP only 枚举两页后才整服保留，协商头不泄入工作会话，续接能整服移除', async () => {
  const http = catalog();
  const f = fixture(undefined, http.fetch);
  const resources = { ...f.spec.resources, mcp: [docs, pipe], tools: { only: all } };
  const s = await f.start({ resources });
  expect(http.calls.map(c => c.method)).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/list', 'DELETE']);
  expect(http.calls[0].session).toBeNull();
  expect(http.calls.slice(1).every(c => c.session === 'memory' && c.version === '2025-06-18')).toBe(true);
  expect(http.calls.filter(c => c.method === 'tools/list').map(c => c.cursor)).toEqual([undefined, 'page2']);
  expect(http.closed).toHaveBeenCalledOnce();
  expect(f.peers[0].params('session/new').mcpServers).toEqual([
    { name: 'docs', type: 'http', url: docs.url, headers: [{ name: 'X-Page', value: 'test' }] },
  ]);
  const native = s.native!;
  await s.close();
  await f.start({ native, resources: { ...resources, tools: { only: all, disableCategories: ['other'] } } });
  expect(f.peers[1].params('session/load').mcpServers).toEqual([]);
  expect(http.calls).toHaveLength(5);
});

const policies: [ToolPolicy, string[]][] = [
  [{}, ['docs', 'pipe']], [{ disableCategories: ['other'] }, []], [{ only: ['read_file'] }, []],
];
it.each(policies)('无需枚举的整服策略 %j 按服务名下发', async (tools, names) => {
  const http = catalog();
  const f = fixture(undefined, http.fetch);
  await f.start({ resources: { ...f.spec.resources, mcp: [docs, pipe], tools } });
  expect(f.peers[0].params('session/new').mcpServers.map((s: { name: string }) => s.name)).toEqual(names);
  expect(http.calls).toEqual([]);
});

it('第二页多出未选工具时拒绝，清理探测会话且不启动旧历史回放', async () => {
  const http = catalog();
  const f = fixture(undefined, http.fetch);
  const resources = { ...f.spec.resources, mcp: [docs], tools: { only: ['mcp__docs__read'] } };
  await expect(f.start({ resources, native: legacy })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(http.calls.map(c => c.method)).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/list', 'DELETE']);
  expect(http.calls.at(-1)).toMatchObject({ session: 'memory' });
  expect(http.closed).toHaveBeenCalledOnce();
  expect(f.peers).toEqual([]);
  expect(f.data('compaction')).toEqual([]);
});

const failures: [string, (id: number) => Response, string][] = [
  ['401', () => new Response('denied', { status: 401 }), 'UNSUPPORTED'],
  ['SSE 响应', () => new Response('data: {}', { headers: { 'Content-Type': 'text/event-stream' } }), 'UNSUPPORTED'],
  ['错响应 id', id => Response.json({ id: id + 1, result: { tools: [{ name: 'read' }] } }), 'UNSUPPORTED'],
  ['无工具', id => Response.json({ id, result: { tools: [] } }), 'UNSUPPORTED'],
  ['JSON 损坏', () => new Response('{', { headers: { 'Content-Type': 'application/json' } }), 'UNSUPPORTED'],
  ['断连', () => { throw Error('offline'); }, 'UNSUPPORTED'],
  ['出口受阻', () => { throw fault('EGRESS_BLOCKED', 'blocked'); }, 'EGRESS_BLOCKED'],
];
it.each(failures)('HTTP 枚举%s 时拒绝启动，仍用原会话头 DELETE', async (_, list, code) => {
  const responses: Response[] = [];
  const http = catalog(id => {
    const response = list(id);
    responses.push(response);
    return response;
  });
  const f = fixture(undefined, http.fetch);
  const resources = { ...f.spec.resources, mcp: [docs], tools: { only: all } };
  await expect(f.start({ resources })).rejects.toMatchObject({ code });
  expect(f.peers).toEqual([]);
  for (const response of responses) expect(response.bodyUsed).toBe(true);
  expect(http.calls.at(-1)).toMatchObject({ method: 'DELETE', session: 'memory' });
  expect(http.closed).toHaveBeenCalledOnce();
});

it('only 指向 stdio 或 SSE 时不尝试 HTTP 枚举，也不启动 ACP', async () => {
  const http = catalog();
  const f = fixture(undefined, http.fetch);
  for (const server of [pipe, { ...docs, transport: 'sse' as const }]) {
    const resources = { ...f.spec.resources, mcp: [server], tools: { only: ['mcp__' + server.name + '__read'] } };
    await expect(f.start({ resources })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  }
  expect(http.calls).toEqual([]);
  expect(f.peers).toEqual([]);
});

it('按工具名 disable 在冷目录、启动和在线配置三个入口均同步校验', async () => {
  const http = catalog();
  const f = fixture(undefined, http.fetch);
  const resources = { ...f.spec.resources, mcp: [docs], tools: { disable: ['mcp__docs__write'] } };
  await expect(f.driver.inventory(f.spec.account, { cwd: f.spec.cwd, resources })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  await expect(f.start({ resources })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(f.peers).toEqual([]);
  const s = await f.start();
  const fields = await s.configure({ resources });
  for (const field of [fields.tools, fields.mcp]) {
    expect(field).toMatchObject({ error: { code: 'UNSUPPORTED' } });
  }
  expect(http.calls).toEqual([]);
});
