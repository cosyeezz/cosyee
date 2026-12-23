import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { DriverContext, HostServices } from '../../contract.js';
import { fixture, mcp, prompt, tools } from './common/fixture.js';
import { SHAPE_TOOL } from './common/resources.js';
import type { Json } from './common/rpc.js';

const own = { key: 'flags:post_tool_use:0:0', source: 'sessionFlags', currentHash: 'sha256:own', isManaged: false };
const user = { key: 'user:post_tool_use:0:0', source: 'user', currentHash: 'sha256:user', isManaged: false };
const recall = { name: 'tool_result_search', category: 'read' as const, inputSchema: { type: 'object' }, description: '' };
const big = 'line\n'.repeat(2000);
const short = (text = 'SHORT') => ({ content: [{ type: 'text' as const, text }] });
type ToolResult = NonNullable<HostServices['toolResult']>;

async function setup(o: { version?: string; actual?: string; hooks?: Json[] | null; host?: ToolResult | null; recall?: boolean } = {}) {
  const f = await fixture('codex');
  const toolResult = vi.fn<ToolResult>(o.host ?? (async () => short()));
  const ctx = f.ctx as { cli: DriverContext['cli']; host: HostServices };
  ctx.cli = { ...f.ctx.cli!, version: 'version' in o ? o.version : '0.179.0' };
  if (o.host !== null) ctx.host.toolResult = toolResult;
  if (o.hooks !== null) await writeFile(path.join(f.spec.cwd, 'hooks.json'), JSON.stringify(o.hooks ?? [own, user]));
  const resources = { ...f.spec.resources, cosyeeTools: o.recall === false ? tools : [...tools, recall] };
  const env: Record<string, string> = o.actual ? { COSYEE_FAKE_CODEX_HANDSHAKE: o.actual } : {};
  const account = { ...f.spec.account, env };
  const session = await f.start({ resources, account });
  const config: Json = (await f.wire()).find(l => l.method === 'thread/start')!.params.config;
  /** 跑一条命令或外部工具，返回钩子应答和界面看到的帧 */
  const run = async (call: Json, item: Json) => {
    await writeFile(path.join(f.spec.cwd, 'hook-call.json'), JSON.stringify({ call, item }));
    await session.prompt(prompt('big'));
    await f.wait('turn.end');
    const reply = (await f.wire()).find(l => l.method === 'hook')!.params;
    return { reply: JSON.parse(reply.content[0].text), shown: JSON.stringify(f.events) };
  };
  return { f, session, config, toolResult, run };
}
const command = (exitCode = 0) => ({ type: 'commandExecution', id: 'c1', command: 'build', status: exitCode ? 'failed' : 'completed',
  exitCode, aggregatedOutput: big });

it('命令结果换成截短版，退出码一并交给宿主，界面仍是原文', async () => {
  const t = await setup();
  const { reply, shown } = await t.run({ name: 'Bash', output: big, id: 'c1' }, command(3));
  expect(reply).toEqual({ decision: 'block', reason: 'SHORT' });
  expect(t.toolResult.mock.calls[0][0]).toEqual({ sessionId: 'session', turnId: 'big', toolUseId: 'c1', toolName: 'Bash',
    exitCode: 3, isError: true, content: [{ type: 'text', text: big }] });
  expect(shown).toContain(JSON.stringify(big).slice(1, -1));
  expect(shown).not.toContain('SHORT');
});

it('外部 MCP：纯文字和结构化结果截短，含图片时不动', async () => {
  const item = { type: 'mcpToolCall', id: 'm1', server: 'docs', tool: 'read', status: 'completed', arguments: {}, result: { content: [] } };
  const text = await setup();
  expect((await text.run({ name: 'mcp__docs__read', output: { content: [{ type: 'text', text: big }] }, id: 'm1' }, item)).reply)
    .toMatchObject({ reason: 'SHORT' });
  const structured = await setup();
  const data = { rows: big };
  await structured.run({ name: 'mcp__docs__read', output: { content: [], structuredContent: data }, id: 'm1' }, item);
  expect(structured.toolResult.mock.calls[0][0].content).toEqual([{ type: 'text', text: JSON.stringify(data) }]);
  const image = await setup();
  const output = { content: [{ type: 'text', text: big }, { type: 'image', data: 'AA', mimeType: 'image/png' }] };
  expect((await image.run({ name: 'mcp__docs__read', output, id: 'm1' }, item)).reply).toEqual({});
  expect(image.toolResult).not.toHaveBeenCalled();
});

it.each<[string, ToolResult]>([
  ['不替换', async () => null],
  ['抛错', async () => { throw Error('broken'); }],
])('宿主%s时用原结果', async (_name, host) => {
  const t = await setup({ host });
  expect((await t.run({ name: 'Bash', output: big, id: 'c1' }, command())).reply).toEqual({});
});

it('只信任自己的钩子，其他钩子关掉；钩子工具标为模型不可见且不进清单', async () => {
  const t = await setup();
  expect(t.config['hooks.state']).toEqual({ [own.key]: { trusted_hash: own.currentHash }, [user.key]: { enabled: false } });
  expect(t.config).not.toHaveProperty(['features.hooks']);
  const listed = (await mcp(t.config['mcp_servers.cosyee'].url, 'tools/list')).tools.find((v: Json) => v.name === SHAPE_TOOL);
  expect(listed._meta).toEqual({ ui: { visibility: ['app'] } });
  expect(JSON.stringify(await t.session.inventory!())).not.toContain(SHAPE_TOOL);
});

it.each<[string, Parameters<typeof setup>[0]]>([
  ['没有回查工具', { recall: false }],
  ['宿主不支持截短', { host: null }],
  ['查不到钩子清单', { hooks: null }],
  ['清单里没有自己的钩子', { hooks: [user] }],
  ['有管理员下发的钩子', { hooks: [own, { ...user, isManaged: true }] }],
])('%s：本线程关闭钩子', async (_name, o) => {
  const { config } = await setup(o);
  expect(config['features.hooks']).toBe(false);
  expect(config).not.toHaveProperty(['hooks.state']);
  expect(JSON.stringify(await mcp(config['mcp_servers.cosyee'].url, 'tools/list'))).not.toContain(SHAPE_TOOL);
});

it.each([['0.178.9', undefined], [undefined, '0.178.9'], [undefined, '0.162.0']])(
  '探测版本 %s、实际版本 %s：不启用钩子，也不查清单', async (version, actual) => {
  const { f, config } = await setup({ version, actual });
  expect(Object.keys(config).filter(k => k.includes('hooks'))).toEqual([]);
  expect((await f.wire()).map(l => l.method)).not.toContain('hooks/list');
});

it('探测不到版本但握手确认支持：重开后的进程照常启用钩子', async () => {
  const t = await setup({ version: undefined, actual: '0.179.0' });
  expect((await t.f.wire()).filter(l => l.method === 'initialize').length).toBe(2);
  expect((await t.run({ name: 'Bash', output: big, id: 'c1' }, command())).reply).toEqual({ decision: 'block', reason: 'SHORT' });
});
