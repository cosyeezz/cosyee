import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { runEngineConformance } from '../../conformance/suite.js';
import { scripted } from '../codex/common/conformance.js';

if (process.env.COSYEE_ENGINE_CONFORMANCE === '1') runEngineConformance('agy', () => scripted('agy'));
import { fixture, mcp, message, prompt } from '../codex/common/fixture.js';
import { natives } from '../codex/common/resources.js';
import { createAgyAdapter } from './index.js';
import { AgyUsageAdapter } from './usage.js';

it('原生工具锁定，无法隐藏时拒绝策略，桥只发布裁剪后的工具', async () => {
  const f = await fixture('agy');
  const base = f.spec.resources;
  await expect(f.start({ unattended: true })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  await expect(f.start({ resources: {
    ...base, tools: { unattended: true } as unknown as typeof base.tools,
  } })).rejects.toMatchObject({ code: 'UNSUPPORTED', message: expect.stringContaining('原生提问') });
  await expect(f.start({ resources: { ...base, tools: { only: ['mcp__cosyee__Read'] } } })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(f.processes.size).toBe(0);
  const s = await f.start({ resources: { ...base, tools: { disableCategories: ['edit'] } } });
  const url = (await f.wire()).find(l => l.method === 'session/new')!.params.mcpServers[0].url;
  expect((await mcp(url, 'tools/list')).tools.map((t: { name: string }) => t.name)).toEqual(['Read', 'ExitPlanMode']);
  const inv = await s.inventory();
  expect(inv.tools.find(t => t.id === 'ask_question')?.locked).toBeTruthy();
  expect(inv.tools.find(t => t.id === 'write_file')?.locked).toBeTruthy();
  expect(inv.tools.find(t => t.name === 'Read')).toMatchObject({ visible: true });
  await s.prompt(prompt('pretool {"name":"call_mcp_tool","args":{"ServerName":"cosyee","ToolName":"Write"}}'));
  expect((await f.wait('turn.end')).outcome).toBe('error');
  await s.close();
  expect(await readdir(path.join(f.spec.cwd, 'config', 'cosyee-main-hooks'))).toEqual([]);
});

it('委派仅放行白名单，重载保留提示并丢弃历史，空闲回收', async () => {
  const f = await fixture('agy');
  const s = await f.start({ kind: 'delegate' });
  await s.prompt(prompt('pretool {"name":"list_dir"}'));
  expect((await f.wait('turn.end')).outcome).toBe('error');
  await s.prompt(prompt('model-retry'));
  expect(await f.wait('turn.end', 2)).toMatchObject({ outcome: 'ok', text: 'recovered' });
  const log = await f.wire();
  const loads = log.filter(l => l.method === 'session/load');
  expect(loads).toHaveLength(1);
  expect(loads[0].params._meta.antigravity.systemPrompt.append).toContain('appended');
  expect(log.filter(l => l.method === 'session/prompt').every(l => l.registered)).toBe(true);
  expect(JSON.stringify(f.events)).not.toContain('discard replay');
  expect(JSON.stringify(f.events)).not.toContain('MODEL_PLACEHOLDER');
  await s.close();
  expect(f.processes.size).toBe(0);
});

it('并发 prompt 插话合并收尾，保留多份 usage，提问选项还原为常量', async () => {
  const f = await fixture('agy');
  const s = await f.start();
  await s.prompt(prompt('wait-model'));
  await s.steer!(message('steer'));
  expect(await f.wait('turn.end')).toMatchObject({ text: 'second', outcome: 'ok' });
  expect(await f.wait('usage')).toMatchObject({ turnId: 'wait-model', input: 34, output: 6, cacheRead: null });
  await s.prompt(prompt('ask'));
  const q = await f.wait('request');
  expect(q.kind).toBe('question');
  await s.reply(q.requestId, { kind: 'answer', answers: { 'Which?': 'First' } });
  expect((await f.wait('turn.end', 2)).text).toContain('"pick":"a"');
  expect(await s.fork!({ dropTurns: 0 })).toMatchObject({ id: 'forked' });
  await expect(s.fork!({ dropTurns: 1 })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
});

it('额度查询从在线同账号日志取端口，复用请求且不写入登录文件', async () => {
  const f = await fixture('agy');
  const { home } = f.spec.account;
  const log = path.join(home, 'log');
  await mkdir(log);
  await f.start();
  const pid = [...f.processes][0];
  await writeFile(path.join(log, 'acp-server-now-' + pid + '.log'), 'Language server listening on random port at 12345 for HTTP');
  const fetch = vi.fn(async () => Response.json({ response: { groups: [{ displayName: 'g', buckets: [
    { window: 'weekly', remainingFraction: 0.3 }, { window: 'session' },
  ] }] } }));
  Object.assign(f.ctx, { fetch });
  const read = () => f.driver.quota!(f.spec.account);
  const [q] = await Promise.all([read(), read()]);
  expect(q?.map(w => w.usedPercent)).toEqual([70, null]);
  expect(fetch).toHaveBeenCalledOnce();
  expect(await readdir(home)).toEqual(['log']);
  expect(f.processes.size).toBe(1);
});

it('压缩失败不写边界，成功后上下文取 usage_update，限额给出重试时间', async () => {
  const f = await fixture('agy');
  const s = await f.start();
  for (const [i, focus] of ['fail-error', 'fail-empty', 'fail-cancel', 'keep'].entries()) {
    await s.compact!({ focus });
    expect((await f.wait('turn.end', i + 1)).outcome).toBe(i === 3 ? 'ok' : i === 2 ? 'interrupted' : 'error');
  }
  expect(JSON.stringify(f.events).match(/compact_boundary/g)).toHaveLength(1);
  expect(await s.context!()).toMatchObject({ usedTokens: 20, windowTokens: 1000 });
  await s.prompt(prompt('quota'));
  const end = await f.wait('turn.end', 5);
  expect(end.error?.code).toBe('QUOTA_EXCEEDED');
  expect(end.error?.retryAt).toBeGreaterThan(Date.now());
});

it('原生工具已执行后不重放，取消长工具只发一次 end', async () => {
  const f = await fixture('agy');
  const s = await f.start();
  await s.prompt(prompt('model-tool'));
  expect((await f.wait('turn.end')).error?.code).toBe('MODEL_UNAVAILABLE');
  await s.prompt(prompt('long'));
  await f.wait('phase', 3);
  await s.interrupt();
  expect((await f.wait('turn.end', 2)).outcome).toBe('interrupted');
  expect((await f.wire()).filter(l => l.method === 'session/prompt')).toHaveLength(2);
});

it('跨轮首点重复值去重，分摊保持每项总数和请求编号', () => {
  const meter = new AgyUsageAdapter({ sessionId: 'session', prevTurnLastUsed: 40 });
  const report = (used: number) => meter.push({ sessionUpdate: 'usage_update', used });
  expect(report(40)).toEqual([]);
  const ids = [...report(50), ...report(70)].map(p => p.id);
  const points = meter.push({ type: 'prompt_response', usage: {
    inputTokens: 25, cachedReadTokens: 80, cachedWriteTokens: 5, outputTokens: 10, thoughtTokens: 3,
  } });
  expect(points.map(p => p.id)).toEqual(ids);
  expect(points.every(p => p.estimated && p.allocated)).toBe(true);
  expect(points.reduce((n, p) => n + p.read, 0)).toBe(80);
  expect(points.reduce((n, p) => n + meter.reasoningOf(p.id), 0)).toBe(3);
});

it('空闲时实质输出开启引擎自发回合，迟到用量不误开回合', async () => {
  const f = await fixture('agy');
  const s = await f.start();
  const session = s as unknown as { update(method: string, p: unknown): void };
  session.update('session/update', { sessionId: s.native!.id, update: {
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '后台结果' },
  } });
  expect(await f.wait('turn.start')).toMatchObject({ startedBy: 'engine', messageIds: [] });
  expect(await f.wait('turn.end')).toMatchObject({ text: '后台结果', outcome: 'ok' });
  session.update('session/update', { sessionId: s.native!.id, update: { sessionUpdate: 'usage_update', used: 9, size: 1000 } });
  await new Promise(resolve => setTimeout(resolve, 80));
  expect(f.events.filter(e => e.kind === 'turn.start')).toHaveLength(1);
  await s.close();
});

it('能力声明如实标记无法隐藏的原生工具', () => {
  const adapter = createAgyAdapter({
    machine: 'local',
    accounts: { list: () => ({ list: [] }), accountFor: () => null },
  });
  const caps = new Map(adapter.capabilities.map(c => [c.id, c]));
  expect(caps.get('tools')?.disabledReason).toContain('无法');
  expect(caps.get('mcp')?.disabledReason).toBeUndefined();
  expect(caps.get('skills')?.disabledReason).toBeUndefined();
  expect(caps.get('ask')?.disabledReason).toBeUndefined();
  expect(caps.get('plan')?.disabledReason).toBeUndefined();
  expect(caps.has('rewind')).toBe(false);
});

it('原生锁定只标核心与固定内置，宿主封禁项不标 locked', async () => {
  const f = await fixture('agy');
  const s = await f.start();
  const inv = await s.inventory();
  expect(inv.tools.find(t => t.id === 'ask_question')?.locked).toBeTruthy();
  expect(inv.tools.find(t => t.id === 'write_file')?.locked).toBeTruthy();
  expect(inv.tools.find(t => t.id === 'invoke_subagent')?.locked).toBeUndefined();
  expect(inv.tools.find(t => t.id === 'enter_plan_mode')?.locked).toBeUndefined();
  await s.close();
});

it('桥锁定工具不受禁用影响，only 仍拒绝未覆盖的宿主封禁原生项', async () => {
  const f = await fixture('agy');
  const base = f.spec.resources;
  const s = await f.start({ resources: { ...base, tools: {
    disable: ['mcp__cosyee__ExitPlanMode'], disableCategories: ['plan'],
  } } });
  const url = (await f.wire()).find(l => l.method === 'session/new')!.params.mcpServers[0].url;
  const names = (await mcp(url, 'tools/list')).tools.map((t: { name: string }) => t.name);
  expect(names).toContain('ExitPlanMode');
  expect(names).not.toContain('AskUserQuestion');
  await s.close();
  const blocked = ['invoke_subagent', 'define_subagent', 'manage_subagents', 'send_message', 'swarm', 'run_workflow',
    'enter_plan_mode', 'exit_plan_mode', 'submit_plan'];
  const only = Object.values(natives.agy).flat().filter(id => !blocked.includes(id));
  await expect(f.start({ resources: { ...base, tools: { only } } })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
});

it('外部 MCP 校验拒绝畸形配置和 Agy 逐工具策略', async () => {
  const f = await fixture('agy');
  const base = f.spec.resources;
  await expect(f.start({ resources: { ...base,
    mcp: [{ name: 'demo', transport: 'stdio', command: '   ' }] } })).rejects
    .toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('stdio 服务缺少命令') });
  await expect(f.start({ resources: { ...base,
    mcp: [{ name: 'demo', transport: 'stdio', command: 'run', args: [1 as unknown as string] }] } })).rejects
    .toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('字符串数组') });
  await expect(f.start({ resources: { ...base,
    mcp: [{ name: 'demo', transport: 'http', url: 'http://x', headers: { A: 1 as unknown as string } }] } })).rejects
    .toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('字符串键值') });
  await expect(f.start({ resources: { ...base, mcp: [{ name: 'demo', transport: 'http', url: 'http://x' }],
    tools: { disable: ['mcp__demo__tool'] } } })).rejects
    .toMatchObject({ code: 'UNSUPPORTED', message: expect.stringContaining('仅支持按服务移除') });
  await expect(f.start({ resources: { ...base, mcp: [{ name: 'demo', transport: 'http', url: 'http://x' }],
    tools: { disableCategories: ['other'] } } })).rejects
    .toMatchObject({ code: 'UNSUPPORTED', message: expect.stringContaining('仅支持按服务移除') });
  expect(f.processes.size).toBe(0);
  const ok = await f.start({ resources: { ...base, mcp: [{ name: 'demo', transport: 'http', url: 'http://x' }] } });
  const load = (await f.wire()).find(l => l.method === 'session/new')!;
  expect(load.params.mcpServers.find((m: { name: string }) => m.name === 'demo'))
    .toMatchObject({ type: 'http', url: 'http://x', headers: [] });
  await ok.close();
});

it('ephemeral 在 tools 能力不可用时可运行且桥不暴露工具', async () => {
  const f = await fixture('agy');
  const s = await f.start({ ephemeral: true, kind: 'oneshot',
    resources: { ...f.spec.resources, tools: { only: [] } } });
  const load = (await f.wire()).find(l => l.method === 'session/new')!;
  expect(load.params.mcpServers.some((m: { name: string }) => m.name === 'cosyee')).toBe(false);
  await s.prompt(prompt('first'));
  expect(await f.wait('turn.end')).toMatchObject({ outcome: 'ok' });
  await s.close();
});

it('迟到的 prompt 响应归原回合，不影响新回合', async () => {
  const f = await fixture('agy');
  const s = await f.start();
  const rpc = (s as unknown as { rpc: { call: (...args: unknown[]) => Promise<unknown> } }).rpc;
  const original = rpc.call.bind(rpc);
  const settles: Array<(msg?: unknown, error?: unknown) => void> = [];
  rpc.call = (...args: unknown[]) => {
    if (args[0] === 'session/prompt') settles.push(args[3] as (msg?: unknown, error?: unknown) => void);
    return original(...args);
  };
  await s.prompt(prompt('first'));
  await f.wait('turn.end');
  expect(f.events.filter(e => e.kind === 'usage').at(-1)!.data).toMatchObject({ turnId: 'first', input: 17, output: 3 });
  await s.prompt(prompt('wait-model'));
  await f.wait('turn.start', 2);
  settles[0]!({ result: { stopReason: 'end_turn', usage: { inputTokens: 11, outputTokens: 2 } } });
  await expect.poll(() => f.events.filter(e => e.kind === 'usage' && e.data.turnId === 'first').length).toBeGreaterThanOrEqual(2);
  expect(f.events.filter(e => e.kind === 'usage' && e.data.turnId === 'first').at(-1)!.data)
    .toMatchObject({ turnId: 'first', input: 28, output: 5 });
  expect(f.events.filter(e => e.kind === 'usage' && e.data.turnId === 'wait-model')).toHaveLength(0);
  await s.steer!(message('steer'));
  await f.wait('turn.end', 2);
  await s.close();
});

it('空闲迟到 usage_update 归上一回合且不开自发回合', async () => {
  const f = await fixture('agy');
  const s = await f.start();
  await s.prompt(prompt('first'));
  await f.wait('turn.end');
  const before = f.events.filter(e => e.kind === 'usage').length;
  const session = s as unknown as { update(method: string, p: unknown): void };
  session.update('session/update', { sessionId: s.native!.id, update: {
    sessionUpdate: 'usage_update', used: 33, size: 1000,
  } });
  await expect.poll(() => f.events.filter(e => e.kind === 'usage').length).toBe(before + 1);
  expect(f.events.filter(e => e.kind === 'usage').at(-1)!.data).toMatchObject({ turnId: 'first', estimated: true });
  expect(f.events.filter(e => e.kind === 'turn.start')).toHaveLength(1);
  await s.close();
});
