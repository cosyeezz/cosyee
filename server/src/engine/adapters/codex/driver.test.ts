import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { runEngineConformance } from '../../conformance/suite.js';
import { scripted } from './common/conformance.js';

if (process.env.COSYEE_ENGINE_CONFORMANCE === '1') runEngineConformance('codex', () => scripted('codex'));
import { fixture, message, mcp, prompt } from './common/fixture.js';
import { Bridge } from './common/resources.js';
import { N, SR } from './protocol.js';
import { configFor } from './driver.js';
import { bindInvocation } from '../../resources/invocation.js';
import { capabilityDriver } from '../../resources/capabilityDriver.js';
import { demoMcp } from '../../runtime/fake-adapter.js';

it('生产包装器保留外部白名单的私有授权，公开桥审批和撤权实际生效', async () => {
  const f = await fixture('codex');
  const original = 'mcp__demo__echo';
  const checks: string[] = [];
  const ctx = {...f.ctx, fetch:demoMcp({}).fetch!};
  f.ctx.host.call = async (op, payload) => {
    checks.push(op);
    return (payload as {source:string}).source === 'demo';
  };
  const driver = await capabilityDriver(ctx, async () => f.driver);
  const resources = { ...f.spec.resources, tools: {only:[original]},
    mcp: [{name:'demo',transport:'http' as const,url:'http://demo.invalid/mcp'}] };
  const session = await driver.start({...f.spec,resources,capabilityEpoch:'proof'}, event => f.events.push(event));
  try {
    const config = (await f.wire()).find(l => l.method === 'thread/start')!.params.config['mcp_servers.cosyee'];
    expect(config.default_tools_approval_mode).toBe('prompt');
    expect((await mcp(config.url,'tools/list')).tools.map((t: {name:string}) => t.name)).toEqual(['echo']);
    await session.prompt(prompt('hold'));
    await f.wait('turn.start');
    expect(await mcp(config.url,'tools/call',{name:'echo',arguments:{x:1}})).toMatchObject({content:[{text:'{"x":1}'}]});
    expect(checks.filter(op => op === 'capability.active')).toHaveLength(2);
    await session.configure({resources:{...resources, tools:{disable:[original]}}});
    expect(await mcp(config.url,'tools/call',{name:'echo'})).toMatchObject({isError:true});
    await session.interrupt();
  } finally { await session.close(); }
});

it('混合桥走 prompt，按原始外部身份复核审批和直接执行', async () => {
  const f = await fixture('codex');
  expect(configFor(f.spec, 'url')['mcp_servers.cosyee'].default_tools_approval_mode).toBe('approve');
  const id = 'mcp__demo__lookup';
  const project = (disable: string[]) => bindInvocation({ ...f.spec.resources, tools: { disable },
    cosyeeTools: [...f.spec.resources.cosyeeTools, { name: 'alias', category: 'other', description: '', inputSchema: { type: 'object' } }] },
    async () => ({ content: [{ type: 'text', text: 'bound' }] }), new Map([['alias', id]]));
  const s = await f.start({ resources: project([]) });
  const config = (await f.wire()).find(l => l.method === 'thread/start')!.params.config['mcp_servers.cosyee'];
  expect(config.default_tools_approval_mode).toBe('prompt');
  const session = s as unknown as { request(method: string, params: object): Promise<unknown> };
  const approve = (name: string) => session.request(SR.elicitation, { serverName: 'cosyee',
    _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: name } });
  await s.prompt(prompt('hold'));
  await f.wait('turn.start');
  expect(await approve('alias')).toMatchObject({ action: 'accept' });
  expect(await mcp(config.url, 'tools/call', { name: 'alias' })).toMatchObject({ content: [{ text: 'bound' }] });
  await s.configure({ resources: project([id]) });
  expect(await approve('alias')).toMatchObject({ action: 'decline' });
  expect(await approve('Read')).toMatchObject({ action: 'accept' });
  expect(await mcp(config.url, 'tools/call', { name: 'alias' })).toMatchObject({ isError: true });
  await s.interrupt();
  await s.close();
});

it.each([undefined, 'bad', '258400', 0, -1, NaN, 258400])('用量窗口：正式通知校验实测值 %s', async modelContextWindow => {
  const f = await fixture('codex');
  const s = await f.start({ model: 'unknown-test-model' });
  const session = s as unknown as { update(method: string, p: unknown): void; turnId: string };
  await s.prompt(prompt('hold'));
  await f.wait('turn.start');
  const total = { totalTokens: 21286, inputTokens: 21135, cachedInputTokens: 16000, outputTokens: 151, reasoningOutputTokens: 40 };
  session.update(N.threadTokenUsage, {
    threadId: s.native!.id, turnId: session.turnId,
    tokenUsage: { last: total, total, ...(modelContextWindow !== undefined && { modelContextWindow }) },
  });
  const expected = modelContextWindow === 258400 ? 258400 : null;
  const context = await s.context?.();
  expect(context).toMatchObject({ usedTokens: 21286, windowTokens: expected });
  expect(context?.windowSource).toBe(expected ? 'measured' : undefined);
  await s.interrupt();
  await f.wait('turn.end');
  const rows = f.events.flatMap(e => e.kind === 'message' ? [e.data as Record<string, any>] : []);
  expect(rows.find(r => r.type === 'result')?.modelUsage['unknown-test-model'].contextWindow).toBe(expected ?? 0);
  await s.close();
});

it('agentMessage 完成只补严格前缀的尾巴，忽略旧计划帧，条目和轮末清空', async () => {
  const f = await fixture('codex');
  const s = await f.start();
  const session = s as unknown as { update(method: string, p: unknown): void; turnId: string; delta: Map<string, string> };
  await s.prompt(prompt('hold'));
  await f.wait('turn.start');
  const send = (method: string, data: object) => session.update(method, { threadId: s.native!.id, turnId: session.turnId, ...data });
  const chunk = (itemId: string, delta: string) => send(N.agentMessageDelta, { itemId, delta });
  const end = (id: string, text: string) => send(N.itemCompleted, { item: { type: 'agentMessage', id, text } });
  send('item/plan/delta', { itemId: 'old', delta: '旧计划' });
  send(N.itemCompleted, { item: { type: 'plan', id: 'old', text: '旧计划' } });
  chunk('a', '甲'); chunk('b', '乙'); chunk('a', '丙');
  end('a', '甲丙尾'); end('b', '乙');
  chunk('c', '丁'); end('c', '不同');
  expect(session.delta.size).toBe(0);
  chunk('d', '未完');
  await s.interrupt();
  await f.wait('turn.end');
  expect(session.delta.size).toBe(0);
  const rows = f.events.flatMap(e => e.kind === 'message' ? [e.data as Record<string, any>] : []);
  expect(rows.flatMap(r => r.event?.delta?.text ?? [])).toEqual(['甲', '乙', '丙', '尾', '丁', '未完']);
  await s.close();
});

it('逐次扣除缓存，推理不重复计入输出，跨轮请求编号唯一', async () => {
  const f = await fixture('codex');
  const s = await f.start({ model: 'gpt-5.4' });
  const session = s as unknown as { update(method: string, p: unknown): void; turnId: string };
  const tokens = (totalTokens: number, inputTokens: number, cachedInputTokens: number, outputTokens: number, reasoningOutputTokens: number) =>
    ({ totalTokens, inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens });
  const send = (last: ReturnType<typeof tokens>, total = last) => session.update(N.threadTokenUsage, {
    threadId: s.native!.id, turnId: session.turnId, tokenUsage: { last, total, modelContextWindow: 272000 },
  });
  await s.prompt(prompt('hold'));
  await f.wait('turn.start');
  const first = session.turnId;
  send(tokens(21286, 21135, 15000, 151, 42));
  send(tokens(21714, 20865, 20000, 849, 58), tokens(43000, 42000, 35000, 1000, 100));
  expect(await s.context?.()).toMatchObject({ usedTokens: 21714, windowTokens: 272000 });
  await s.interrupt();
  await f.wait('turn.end');
  await s.prompt({ ...prompt('hold'), turnId: 'next' });
  await f.wait('turn.start', 2);
  send(tokens(7000, 6000, 5000, 1000, 100), tokens(50000, 48000, 40000, 2000, 200));
  const points = f.events.filter(e => e.kind === 'usage').map(e => e.data);
  expect(points).toMatchObject([
    { requestId: `codex:${s.native!.id}:${first}:21286`, input: 6135, cacheRead: 15000, output: 151, reasoning: 42, model: 'gpt-5.4' },
    { requestId: `codex:${s.native!.id}:${first}:43000`, input: 865, cacheRead: 20000, output: 849, reasoning: 58 },
    { requestId: `codex:${s.native!.id}:${session.turnId}:50000`, input: 1000, cacheRead: 5000, output: 1000, reasoning: 100 },
  ]);
  expect(session.turnId).not.toBe(first);
  expect(new Set(points.map(p => p.requestId)).size).toBe(3);
  await s.interrupt();
  await f.wait('turn.end', 2);
  await s.close();
});

it('分页列模型并复用探针，按真实帧收尾，读上下文和缓存分项', async () => {
  const f = await fixture('codex');
  const models = await f.driver.models(f.spec.account);
  expect(models.map(m => m.id)).toEqual(['one', 'two']);
  expect(await f.driver.models(f.spec.account)).toBe(models);
  const s = await f.start();
  await s.prompt(prompt('@"demo.png"'));
  expect(await f.wait('turn.end')).toMatchObject({ text: 'done', outcome: 'ok' });
  expect(await f.wait('usage')).toMatchObject({ turnId: '@"demo.png"', input: 70, cacheRead: 30, output: 20, reasoning: 5 });
  expect(await s.context?.()).toMatchObject({ usedTokens: 120, windowTokens: 400000 });
  expect(JSON.stringify(f.events)).toContain('exec_command');
  await s.close();
  await f.driver.release('a');
  expect(f.processes.size).toBe(0);
});

it('插话只认同轮原生 userMessage，旧流、工具结果不建立新助手水位', async () => {
  const f = await fixture('codex');
  const s = await f.start();
  await s.prompt(prompt('hold'));
  const session = s as unknown as { update(method: string, p: unknown): void; turnId: string };
  const send = (method: string, item: object, turnId = session.turnId) => session.update(method, { threadId: s.native!.id, turnId, item });
  send(N.itemStarted, { type: 'agentMessage', id: 'old' });
  const user = { type: 'userMessage', id: 'random', clientId: 'follow' };
  const rpc = (s as unknown as { rpc: { call(method: string): Promise<unknown> } }).rpc;
  const call = vi.spyOn(rpc, 'call').mockResolvedValueOnce({});
  await s.steer!(message('follow'));
  call.mockRestore();
  expect(f.events.some(e => e.kind === 'input.entered')).toBe(false);
  send(N.itemStarted, user, 'other');
  send(N.itemStarted, { ...user, clientId: 'wrong' });
  send(N.itemStarted, user);
  send(N.itemCompleted, user);
  send(N.itemCompleted, { type: 'agentMessage', id: 'old', text: '尾部' });
  send(N.itemStarted, { type: 'agentMessage', id: 'old' });
  send(N.itemCompleted, { type: 'mcpToolCall', id: 'result' });
  send(N.itemStarted, { type: 'reasoning', id: 'new' });
  send(N.itemStarted, { type: 'mcpToolCall', id: 'call', server: 's', tool: 'x' });
  expect(f.events.filter(e => e.kind === 'input.entered' || e.kind === 'assistant.started').map(e => e.data)).toEqual([
    { assistantId: 'old' }, { messageIds: ['follow'] }, { assistantId: 'new' }, { assistantId: 'call' },
  ]);
  expect(f.events.some(e => e.kind === 'message' && (e.data as { assistant_id?: string }).assistant_id === 'call')).toBe(true);
  await s.interrupt();
  await f.wait('turn.end');
  await s.close();
});

it('仅一名写入者，原生目标轮插话，按轮分叉及回退，失败不改绑定', async () => {
  const f = await fixture('codex');
  const s = await f.start();
  const native = s.native!;
  await expect(f.start({ native })).rejects.toMatchObject({ code: 'CONFLICT' });
  await s.prompt(prompt('hold'));
  await expect(s.compact!({})).rejects.toMatchObject({ code: 'CONFLICT' });
  await s.steer!(message('follow'));
  expect(await f.wait('steer.consumed')).toEqual({ messageId: 'follow' });
  await f.wait('turn.end');
  await s.prompt(prompt('second'));
  await f.wait('turn.end', 2);
  const point = { anchor: 'turn-2', dropTurns: 1 };
  expect(await s.fork!(point)).toMatchObject({ id: 'fork-test' });
  await expect(s.rewind!({ ...point, anchor: 'unrelated' })).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(await s.rewound!(point)).toBe(false);
  expect(await s.rewound!({ ...point, anchor: 'unrelated' })).toBe(true);
  expect(await s.rewind!(point)).toEqual(native);
  await s.close();
  const resumed = await f.start({ native, systemPrompt: 'replacement' });
  expect(resumed.native).toEqual(native);
  expect((await f.wire()).find(l => l.method === 'thread/resume')?.params.developerInstructions).toBe('replacement');
});

it('同轮审批校验补丁，提问仅可答一次', async () => {
  const f = await fixture('codex');
  const s = await f.start();
  await s.prompt(prompt('allow'));
  expect(await f.wait('turn.end')).toMatchObject({ outcome: 'ok' });
  await s.prompt(prompt('question'));
  const q = await f.wait('request');
  expect(await s.reply(q.requestId, { kind: 'answer', answers: { 'Color?': 'red' } })).toEqual({ ok: true });
  expect(await s.reply(q.requestId, { kind: 'skip' })).toMatchObject({ reason: 'stale' });
  expect(await f.wait('turn.end', 2)).toMatchObject({ outcome: 'ok' });
});

it.each(['ok', 'inject-fail', 'failed', 'declined', 'turn-error', 'error', 'timeout', 'delayed-interrupt'])('压缩 %s 仅在确认成功后产生边界', async mode => {
  const f = await fixture('codex', { compact: 600, cancel: 40 });
  await writeFile(path.join(f.spec.cwd, 'compact-mode'), mode);
  const s = await f.start();
  await s.compact!({ focus: '保留进度', operationId: 'op-1' });
  if (mode === 'delayed-interrupt') {
    await expect.poll(async () => (await f.wire()).some(l => l.method === 'thread/compact/start'), { interval: 5 }).toBe(true);
    await s.interrupt();
  }
  const end = await f.wait('turn.end');
  expect(end.outcome).toBe(mode === 'ok' ? 'ok' : mode === 'delayed-interrupt' ? 'interrupted' : 'error');
  const wire = await f.wire();
  expect(wire.some(l => l.method === 'thread/compact/start')).toBe(mode !== 'inject-fail');
  if (mode === 'delayed-interrupt') expect(wire.filter(l => l.method === 'turn/interrupt')).toHaveLength(1);
  expect(JSON.stringify(f.events).includes('compact_boundary')).toBe(mode === 'ok');
  const compactions = f.events.filter(e => e.kind === 'compaction');
  expect(compactions.length).toBeGreaterThan(0);
  expect(compactions.every(e => e.operationId === 'op-1')).toBe(true);
  expect(f.events.filter(e => e.kind === 'turn.end')).toHaveLength(1);
});

it.each([['gpt-4o', 128_000], ['gpt-4.1', 1_047_576]])('%s 的自动压缩线取窗口九成，不超过窗口', async (model, window) => {
  const f = await fixture('codex');
  const s = await f.start({ model });
  const config = (await f.wire()).find(l => l.method === 'thread/start')!.params.config;
  expect(config.model_auto_compact_token_limit).toBe(Math.floor(window * 0.9));
  await s.prompt(prompt('hi'));
  await f.wait('turn.end');
  expect(await s.context!()).toMatchObject({ compactAt: Math.floor(window * 0.9) });
});

it('热停用立即拒绝调用，重建后真实 tools/list 不再列出', async () => {
  const f = await fixture('codex');
  const s = await f.start();
  const url = async () => (await f.wire()).filter(l => /^thread\/(start|resume)$/.test(l.method)).at(-1)!.params.config['mcp_servers.cosyee'].url;
  const before = await url();
  await s.prompt(prompt('hold'));
  expect((await mcp(before, 'tools/call', { name: 'Write' })).isError).toBeFalsy();
  const resources = { ...f.spec.resources, tools: { disable: ['mcp__cosyee__Write'] } };
  expect((await s.configure({ resources })).tools).toMatchObject({ effective: 'next-start', enforced: true });
  expect((await mcp(before, 'tools/call', { name: 'Write' })).isError).toBe(true);
  await s.close();
  await f.start({ native: s.native!, resources });
  expect((await mcp(await url(), 'tools/list')).tools.map((t: { name: string }) => t.name)).not.toContain('Write');
});

it('only 白名单按 id 裁剪模型工具，原生锁定工具经配置隐藏并标为不可见', async () => {
  const f = await fixture('codex');
  const s = await f.start({ resources: { ...f.spec.resources, tools: { only: ['mcp__cosyee__Read'] } } });
  const config = (await f.wire()).find(l => l.method === 'thread/start')!.params.config;
  expect(config['features.shell_tool']).toBe(false);
  expect(config['features.view_image']).toBe(false);
  expect(config['features.multi_agent_v2.disable_native_tools']).toBe(true);
  expect(config.web_search).toBe('disabled');
  const url = config['mcp_servers.cosyee'].url;
  expect((await mcp(url, 'tools/list')).tools.map((t: { name: string }) => t.name)).toEqual(['Read']);
  const inv = await s.inventory();
  expect(inv.tools.find(t => t.id === 'exec_command')).toMatchObject({ visible: false, locked: expect.any(String) });
  expect(inv.tools.find(t => t.name === 'Read')).toMatchObject({ visible: true });
  await s.close();
});

it('原生子代理由进程池整组关闭，单项停用无需 only，不能误报同组其余项可见', async () => {
  const f = await fixture('codex');
  const s = await f.start({ resources: { ...f.spec.resources, tools: { disable: ['spawn_agent'] } } });
  const agents = (await s.inventory()).tools.filter(t => t.category === 'agent' && t.source === 'builtin');
  expect(agents).toHaveLength(5);
  expect(agents.every(t => t.visible === false)).toBe(true);
  await s.close();
});

it('only 无法隐藏 apply_patch 时如实报告可见与原因', async () => {
  const f = await fixture('codex');
  const s = await f.start({ resources: { ...f.spec.resources, tools: { only: ['exec_command', 'mcp__cosyee__Read'] } } });
  const config = (await f.wire()).find(l => l.method === 'thread/start')!.params.config;
  expect(config['features.shell_tool']).toBeUndefined();
  const inv = await s.inventory();
  expect(inv.tools.find(t => t.id === 'apply_patch')).toMatchObject({
    visible: true, locked: expect.stringContaining('移除'),
  });
  expect(inv.tools.find(t => t.id === 'exec_command')?.visible).toBe(true);
  await s.close();
});

it('锁定桥工具不受禁用影响，unattended 读取 ResolvedResources 生效策略', async () => {
  const f = await fixture('codex');
  const base = f.spec.resources;
  const s = await f.start({ resources: { ...base, tools: {
    only: ['mcp__cosyee__Read', 'mcp__cosyee__ExitPlanMode'],
    disable: ['mcp__cosyee__ExitPlanMode', 'Write'],
  } } });
  const url = (await f.wire()).find(l => l.method === 'thread/start')!.params.config['mcp_servers.cosyee'].url;
  expect((await mcp(url, 'tools/list')).tools.map((t: { name: string }) => t.name)).toEqual(['Read']);
  await s.close();

  const g = await fixture('codex');
  const s2 = await g.start({ resources: { ...g.spec.resources, tools: { unattended: true } } as unknown as typeof base });
  const url2 = (await g.wire()).find(l => l.method === 'thread/start')!.params.config['mcp_servers.cosyee'].url;
  const names = (await mcp(url2, 'tools/list')).tools.map((t: { name: string }) => t.name);
  expect(names).not.toContain('AskUserQuestion');
  expect(names).not.toContain('ExitPlanMode');
  expect(names).toContain('Read');
  await s2.close();
});

it('DriverStart.unattended 也裁剪桥工具，Bridge 卡片按有效策略跳过', async () => {
  const f = await fixture('codex');
  const s = await f.start({ unattended: true });
  const url = (await f.wire()).find(l => l.method === 'thread/start')!.params.config['mcp_servers.cosyee'].url;
  const names = (await mcp(url, 'tools/list')).tools.map((t: { name: string }) => t.name);
  expect(names).not.toContain('AskUserQuestion');
  expect(names).not.toContain('ExitPlanMode');
  expect(names).toContain('Read');
  await s.close();

  const bridge = new Bridge('codex', f.ctx, {
    ...f.spec,
    resources: { ...f.spec.resources, tools: { unattended: true } as unknown as typeof f.spec.resources.tools },
  }, () => {});
  bridge.turnId = 'turn';
  await expect(bridge.ask({ kind: 'question', questions: [] })).resolves.toEqual({ kind: 'skip' });
  await bridge.close();
});

it('外部 MCP 配置校验拒绝畸形项和 Codex SSE', async () => {
  const f = await fixture('codex');
  const base = f.spec.resources;
  await expect(f.start({ resources: { ...base,
    mcp: [{ name: 'demo', transport: 'stdio', command: '   ' }] } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  await expect(f.start({ resources: { ...base,
    mcp: [{ name: 'demo', transport: 'http', url: 'http://x', headers: { A: 1 as unknown as string } }] } })).rejects
    .toMatchObject({ code: 'INVALID_ARGUMENT' });
  await expect(f.start({ resources: { ...base,
    mcp: [{ name: 'demo', transport: 'sse', url: 'http://x' }] } })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(f.processes.size).toBe(0);
});

it('外部 MCP 在 disableCategories 含 other 时整服禁用', async () => {
  const server = { name: 'demo', transport: 'http' as const, url: 'http://example.invalid/mcp' };
  const f = await fixture('codex');
  const s = await f.start({ resources: { ...f.spec.resources, mcp: [server],
    tools: { disableCategories: ['other'], disable: ['mcp__demo__lookup'] } } });
  const config = (await f.wire()).find(l => l.method === 'thread/start')!.params.config;
  expect(config['mcp_servers.demo']).toMatchObject({
    url: 'http://example.invalid/mcp', enabled: false, disabled_tools: ['lookup'],
  });
  await s.close();

  const g = await fixture('codex');
  const s2 = await g.start({ resources: { ...g.spec.resources, mcp: [server] } });
  const normal = (await g.wire()).find(l => l.method === 'thread/start')!.params.config;
  expect(normal['mcp_servers.demo'].enabled).toBeUndefined();
  await s2.close();
});

it('跨回合迟到用量归原回合且空闲不丢弃', async () => {
  const f = await fixture('codex');
  const s = await f.start();
  const session = s as unknown as { update(method: string, p: unknown): void; turnId?: string };
  await s.prompt(prompt('first'));
  await f.wait('turn.end');
  const native = session.turnId!;
  session.update('thread/tokenUsage/updated', { threadId: s.native!.id, turnId: native,
    tokenUsage: { last: { totalTokens: 60, inputTokens: 50, cachedInputTokens: 10, outputTokens: 10, reasoningOutputTokens: 4 },
      total: { totalTokens: 999, inputTokens: 800, cachedInputTokens: 100, outputTokens: 99, reasoningOutputTokens: 4 },
      modelContextWindow: 400000 } });
  await expect.poll(() => f.events.filter(e => e.kind === 'usage' && e.data.turnId === 'first').length).toBe(2);
  expect(f.events.filter(e => e.kind === 'usage').at(-1)!.data)
    .toMatchObject({ turnId: 'first', input: 40, output: 10, cacheRead: 10, reasoning: 4 });
  await s.prompt(prompt('hold'));
  await f.wait('turn.start', 2);
  session.update('thread/tokenUsage/updated', { threadId: s.native!.id, turnId: native,
    tokenUsage: { last: { totalTokens: 61, inputTokens: 51, cachedInputTokens: 10, outputTokens: 10, reasoningOutputTokens: 4 },
      total: { totalTokens: 1000, inputTokens: 801, cachedInputTokens: 100, outputTokens: 99, reasoningOutputTokens: 4 } } });
  await expect.poll(() => f.events.filter(e => e.kind === 'usage' && e.data.turnId === 'first').length).toBe(3);
  expect(f.events.filter(e => e.kind === 'usage' && e.data.turnId === 'hold')).toHaveLength(0);
  await s.interrupt();
  await f.wait('turn.end', 2);
  await s.close();
});

it.each(['idle-watch', 'tool-watch', 'stuck', 'limit', 'crash'])('处理 %s，出错或中断只结算一次', async text => {
  const f = await fixture('codex', { idle: 100, tool: 100, cancel: 80 });
  const s = await f.start();
  await s.prompt(prompt(text));
  if (text === 'stuck') await s.interrupt();
  const end = await f.wait('turn.end');
  if (text === 'stuck') expect(end.outcome).toBe('interrupted');
  else expect(end.error?.code).toBe(text === 'limit' ? 'QUOTA_EXCEEDED' : text === 'crash' ? 'ENGINE_UNAVAILABLE' : 'TIMEOUT');
  await s.close();
  expect(f.events.filter(e => e.kind === 'turn.end')).toHaveLength(1);
});

it('改文件、搜索、看图和外部工具按统一名称与参数显示，多文件补丁各成一张卡片', async () => {
  const f = await fixture('codex');
  const change = (file: string, type: string, diff: string) => ({ path: file, kind: { type }, diff });
  await writeFile(path.join(f.spec.cwd, 'items.json'), JSON.stringify([
    { type: 'fileChange', id: 'one', changes: [change('a.ts', 'add', 'body')] },
    { type: 'fileChange', id: 'two', changes: [change('b.ts', 'update', '@@ -1 +1 @@\n-old\n+new'), change('c.ts', 'add', 'c')] },
    { type: 'webSearch', id: 'search', query: 'q', action: { type: 'search', query: 'q' } },
    { type: 'webSearch', id: 'page', query: '', action: { type: 'findInPage', url: 'https://a.test', pattern: 'p' } },
    { type: 'imageView', id: 'image', path: 'pic.png' },
    { type: 'mcpToolCall', id: 'ext', server: 'docs', tool: 'find', arguments: { q: 1 }, result: { content: [{ type: 'text', text: 'hit' }] } },
  ]));
  const s = await f.start();
  await s.prompt(prompt('items'));
  await f.wait('turn.end');
  const rows = f.events.flatMap(e => e.kind === 'message' ? [e.data as Record<string, any>] : []);
  const blocks = (type: string, kind: string) => rows.filter(r => r.type === type)
    .flatMap(r => r.message.content as Record<string, any>[]).filter(b => b.type === kind);
  expect(blocks('assistant', 'tool_use').map(b => [b.id, b.name, b.input])).toEqual([
    ['one', 'Write', { file_path: 'a.ts', content: 'body' }],
    ['two:0', 'Edit', { file_path: 'b.ts', old_string: 'old', new_string: 'new' }],
    ['two:1', 'Write', { file_path: 'c.ts', content: 'c' }],
    ['search', 'WebSearch', { query: 'q' }],
    ['page', 'WebFetch', { url: 'https://a.test', prompt: 'p' }],
    ['image', 'view_image', { file_path: 'pic.png' }],
    ['ext', 'mcp__docs__find', { q: 1 }],
  ]);
  expect(blocks('user', 'tool_result').map(b => b.tool_use_id))
    .toEqual(['one', 'two:0', 'two:1', 'search', 'page', 'image', 'ext']);
  expect(JSON.stringify(blocks('user', 'tool_result').at(-1)?.content)).toContain('hit');
});

it('隐藏内容单独注入，不混进用户消息；接口不可用时排在前面一起发', async () => {
  const f = await fixture('codex');
  const s = await f.start();
  const send = async (turnId: string, hidden: string, n: number) => {
    await s.prompt({ turnId, messages: [{ ...message(hidden), source: 'system' }, message('ask')] });
    expect(await f.wait('turn.end', n)).toMatchObject({ outcome: 'ok' });
  };
  await send('t1', 'hidden', 1);
  await send('t2', 'unsupported', 2);
  const wire = await f.wire();
  expect(wire.filter(l => l.method === 'thread/inject_items').map(l => l.params.items[0].content[0].text))
    .toEqual(['hidden', 'unsupported']);
  const started = wire.filter(l => l.method === 'turn/start').map(l => l.params);
  expect(started.map(p => p.input.map((i: { text: string }) => i.text))).toEqual([['ask'], ['unsupported', 'ask']]);
  expect(started.map(p => p.clientUserMessageId)).toEqual(['ask', 'ask']);
});

it('附件图片保留原路径文字，并附上本地图片', async () => {
  const f = await fixture('codex');
  const s = await f.start();
  await s.prompt({ turnId: 't', messages: [{ messageId: 'm', source: 'user', content: [{ type: 'file', path: 'demo.png' }] }] });
  expect(await f.wait('turn.end')).toMatchObject({ outcome: 'ok' });
  expect((await f.wire()).find(l => l.method === 'turn/start')?.params.input).toEqual([
    { type: 'text', text: '@"demo.png"', text_elements: [] },
    { type: 'localImage', path: path.resolve(f.spec.cwd, 'demo.png') },
  ]);
});

it.each([
  ['还有没结束的回合', '{"status":"inProgress"}'],
  ['内容不完整', '{"itemsView":"summary"}'],
  ['翻页游标重复', 'loop'],
  ['回合数对不上', '{"items":[]}'],
])('原生历史%s时拒绝分叉和回退，不改动会话', async (_name, mode) => {
  const f = await fixture('codex');
  const s = await f.start();
  await s.prompt(prompt('first'));
  await f.wait('turn.end');
  await writeFile(path.join(f.spec.cwd, 'history-mode'), mode);
  await expect(s.fork!({ dropTurns: 1 })).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(s.rewind!({ dropTurns: 1 })).rejects.toMatchObject({ code: 'CONFLICT' });
  expect((await f.wire()).filter(l => ['thread/fork', 'thread/revert'].includes(l.method))).toEqual([]);
});
