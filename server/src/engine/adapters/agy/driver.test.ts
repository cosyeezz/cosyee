import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { fault } from '../../contract.js';
import { StartAttempt } from '../../runtime/startAttempt.js';
import { runEngineConformance } from '../../conformance/suite.js';
import { scripted } from '../codex/common/conformance.js';

if (process.env.COSYEE_ENGINE_CONFORMANCE === '1') runEngineConformance('agy', () => scripted('agy'));
import { fixture, mcp, message, prompt } from '../codex/common/fixture.js';
import { createAgyAdapter } from '../../host/codexFamily.js';
import { AgyUsage } from './usage.js';
import { bindInvocation } from '../../resources/invocation.js';
import { quota, responseError } from './protocol.js';

async function agentOf(f: Awaited<ReturnType<typeof fixture>>) {
  const first = (await f.wire())[0];
  const argv = first.argv as string[];
  const name = argv[argv.indexOf('--agent') + 1];
  const content = await readFile(path.join(f.spec.cwd, 'config', 'agents', name + '.md'), 'utf8');
  return { name, content, argv };
}

it('按策略生成并启动自定义 Agent 白名单，桥按策略裁剪，hook 仍兜底', async () => {
  const f = await fixture('agy');
  const base = f.spec.resources;
  const s = await f.start({ resources: { ...base, tools: { disableCategories: ['edit'] } } });
  const wire = await f.wire();
  const { name, content, argv } = await agentOf(f);
  expect(name).toMatch(/^policy-[0-9a-f]{16}$/);
  expect(content).toContain('excludeDefaultComponents: false');
  expect(content).toContain('tools: [ask_question, edit_file, manage_task, read_file, run_command, schedule, search_web, update_steps, write_file]');
  expect(argv).toContain('--log-file');
  const logFile = argv[argv.indexOf('--log-file') + 1];
  expect(logFile).toBe(path.join(f.spec.account.home, 'log', path.basename(logFile)));
  expect(path.basename(logFile)).toMatch(/^cosyee-acp-[0-9a-f-]+\.log$/);
  const url = wire.find(l => l.method === 'session/new')!.params.mcpServers[0].url;
  expect((await mcp(url, 'tools/list')).tools.map((t: { name: string }) => t.name)).toEqual(['Read']);
  const inv = await s.inventory();
  expect(inv.tools.find(t => t.id === 'ask_question')?.locked).toBeTruthy();
  expect(inv.tools.find(t => t.id === 'write_file')?.locked).toBeTruthy();
  expect(inv.tools.find(t => t.name === 'Read')).toMatchObject({ visible: true });
  await s.prompt(prompt('pretool {"name":"call_mcp_tool","args":{"ServerName":"cosyee","ToolName":"Write"}}'));
  expect((await f.wait('turn.end')).outcome).toBe('error');
  await s.close();
  expect(await readdir(path.join(f.spec.cwd, 'config', 'cosyee-main-hooks'))).toEqual([]);
});

it.each([false, true])('委派外部工具按原始 ID 过滤列表、hook 与直调，放行=%s', async allowed => {
  const id = 'mcp__demo__lookup';
  const options = { retryMs: [5], delegateAllow: [allowed ? id : 'alias'] };
  const f = await fixture('agy', {}, options);
  const invoke = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'bound' }] }));
  const resources = bindInvocation({ ...f.spec.resources, cosyeeTools: [...f.spec.resources.cosyeeTools,
    { name: 'alias', category: 'other', description: '', inputSchema: { type: 'object' } }] }, invoke, new Map([['alias', id]]));
  const s = await f.start({ kind: 'delegate', resources });
  const url = (await f.wire()).find(l => l.method === 'session/new')!.params.mcpServers[0].url;
  const names = (await mcp(url, 'tools/list')).tools.map((t: { name: string }) => t.name);
  expect(names).toContain('Read');
  expect(names.includes('alias')).toBe(allowed);
  await s.prompt(prompt('pretool {"name":"call_mcp_tool","args":{"ServerName":"cosyee","ToolName":"alias"}}'));
  expect((await f.wait('turn.end')).outcome).toBe(allowed ? 'ok' : 'error');
  await s.prompt(play('direct', [{ hold: true }]));
  await f.wait('turn.start', 2);
  const result = await mcp(url, 'tools/call', { name: 'alias' });
  expect(result).toMatchObject(allowed ? { content: [{ text: 'bound' }] } : { isError: true });
  expect(invoke).toHaveBeenCalledTimes(allowed ? 1 : 0);
  await s.interrupt();
  await s.close();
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
  expect(f.events.filter(e => e.kind === 'input.entered').map(e => e.data)).toEqual([{ messageIds: ['wait-model'] }]);
  const { assistantId } = await f.wait('assistant.started');
  expect(f.events.some(e => e.kind === 'message' && (e.data as { assistant_id?: string }).assistant_id === assistantId)).toBe(true);
  expect(await f.wait('usage')).toMatchObject({ turnId: 'wait-model', input: 34, output: 6, cacheRead: null });
  await s.prompt(prompt('ask'));
  const q = await f.wait('request');
  expect(q.kind).toBe('question');
  await s.reply(q.requestId, { kind: 'answer', answers: { 'Which?': 'First' } });
  expect((await f.wait('turn.end', 2)).text).toContain('"pick":"a"');
  expect(await s.fork!({ dropTurns: 0 })).toMatchObject({ id: 'forked' });
  await expect(s.fork!({ dropTurns: 1 })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
});

it('额度查询从在线同账号日志与 daemon 文件取端口和 CSRF token，每次读取新值且不写入登录文件', async () => {
  const f = await fixture('agy');
  const { home } = f.spec.account;
  const log = path.join(home, 'log');
  const daemon = path.join(home, 'daemon');
  await mkdir(log);
  await mkdir(daemon);
  const s = await f.start();
  const pid = [...f.processes][0];
  await writeFile(path.join(log, 'acp-server-now-' + pid + '.log'), 'Language server listening on random port at 12345 for HTTP');
  await writeFile(path.join(daemon, 'cli_12345.json'), JSON.stringify({
    pid, httpsPort: 12344, httpPort: 12345, lsVersion: '1.6.5', csrfToken: 'csrf-12345', subclientType: 1,
  }));
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    expect(new Headers(init?.headers).get('x-codeium-csrf-token')).toBe('csrf-12345');
    return Response.json({ response: { groups: [{ displayName: 'g', buckets: [
      { window: 'weekly', remainingFraction: 0.3 }, { window: 'session', status: 'rejected' },
    ] }] } });
  });
  Object.assign(f.ctx, { fetch });
  const read = () => f.driver.quota!(f.spec.account);
  expect(await read()).toMatchObject([{ usedPercent: 70 }, { usedPercent: null, rejected: true }]);
  fetch.mockImplementationOnce(async (_url: unknown, init?: RequestInit) => {
    expect(new Headers(init?.headers).get('x-codeium-csrf-token')).toBe('csrf-12345');
    return Response.json({ response: { groups: [{ displayName: 'g', buckets: [
      { window: 'weekly', remainingFraction: 0.2 },
    ] }] } });
  });
  expect((await read())?.map(w => w.usedPercent)).toEqual([80]);
  expect(fetch).toHaveBeenCalledTimes(2);

  // pid 或 httpPort 不匹配时不发起未鉴权请求
  const rpc = (s as unknown as { rpc: Parameters<typeof quota>[2] }).rpc;
  await writeFile(path.join(daemon, 'cli_12345.json'), JSON.stringify({
    pid: Number(pid) + 999, httpPort: 12345, csrfToken: 'csrf-stale',
  }));
  expect(await quota(f.ctx, f.spec.account, rpc)).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(2);

  expect((await readdir(home)).sort()).toEqual(['daemon', 'log']);
  expect(f.processes.size).toBe(1);
});

it('手动压缩走宿主摘要并换新原生会话，摘要回注下一轮', async () => {
  const f = await fixture('agy');
  const s = await f.start();
  const oldId = s.native!.id;
  await s.prompt(prompt('first'));
  await f.wait('turn.end');
  await s.compact!({});
  expect(await f.wait('turn.end', 2)).toMatchObject({ outcome: 'ok', compacted: true });
  expect(s.native!.id).not.toBe(oldId);
  expect(s.native!.extra).toMatchObject({
    agent: expect.stringMatching(/^policy-/), pendingSummary: '压缩摘要内容',
  });
  expect(await s.context!()).toMatchObject({ usedTokens: null, windowTokens: null });
  const compaction = f.events.filter(e => e.kind === 'compaction')
    .map(e => e.data as { phase: string; trigger?: string });
  expect(compaction.some(e => e.phase === 'done' && e.trigger === 'manual')).toBe(true);
  await s.prompt(prompt('after'));
  expect(await f.wait('turn.end', 3)).toMatchObject({ outcome: 'ok' });
  const prompts = (await f.wire()).filter(l => l.method === 'session/prompt');
  expect(prompts.some(l => JSON.stringify(l.params.prompt).includes('[COSYEE_COMPACT]'))).toBe(true);
  const injected = prompts.at(-1)!.params.prompt[0].text as string;
  expect(injected).toContain('<conversation_summary>');
  expect(injected).toContain('压缩摘要内容');
  expect(s.native!.extra).not.toHaveProperty('pendingSummary');
  await s.close();
});

it('压缩失败或取消不换会话，限额给出重试时间', async () => {
  const f = await fixture('agy');
  const s = await f.start();
  const oldId = s.native!.id;
  for (const [i, focus] of ['compact-fail-error', 'compact-fail-empty', 'compact-fail-cancel'].entries()) {
    await s.compact!({ focus });
    expect((await f.wait('turn.end', i + 1)).outcome).toBe(i === 2 ? 'interrupted' : 'error');
    expect(s.native!.id).toBe(oldId);
  }
  expect(JSON.stringify(f.events).match(/compact_boundary/g) ?? []).toHaveLength(0);
  await s.prompt(prompt('first'));
  await f.wait('turn.end', 4);
  expect(await s.context!()).toMatchObject({ usedTokens: 20, windowTokens: 1000 });
  await s.prompt(prompt('quota'));
  const end = await f.wait('turn.end', 5);
  expect(end.error?.code).toBe('QUOTA_EXCEEDED');
  expect(end.error?.retryAt).toBeGreaterThan(Date.now());
  await s.close();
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
  const meter = new AgyUsage({ sessionId: 'session', prevTurnLastUsed: 40 });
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

it('能力声明 tools 可用且不再声明 disabledReason，unattended 放开', () => {
  const adapter = createAgyAdapter({
    machine: 'local',
    accounts: { list: () => ({ list: [] }), accountFor: () => null },
  });
  const caps = new Map(adapter.capabilities.map(c => [c.id, c]));
  expect(caps.get('tools')).toBeTruthy();
  expect(caps.get('tools')?.disabledReason).toBeUndefined();
  expect(caps.get('mcp')?.disabledReason).toBeUndefined();
  expect(caps.get('skills')?.disabledReason).toBeUndefined();
  expect(caps.get('ask')?.disabledReason).toBeUndefined();
  expect(caps.has('plan')).toBe(false);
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

it('桥锁定工具不受禁用影响，only 只保留白名单内工具且跳过宿主封禁项', async () => {
  const f = await fixture('agy');
  const base = f.spec.resources;
  const s = await f.start({ resources: { ...base, tools: {
    disable: ['mcp__cosyee__ExitPlanMode'],
  } } });
  const url = (await f.wire()).find(l => l.method === 'session/new')!.params.mcpServers[0].url;
  const names = (await mcp(url, 'tools/list')).tools.map((t: { name: string }) => t.name);
  expect(names).not.toContain('ExitPlanMode');
  expect(names).not.toContain('AskUserQuestion');
  await s.close();
  const s2 = await f.start({ resources: { ...base, tools: {
    only: ['read_file', 'search_web', 'send_message', 'invoke_subagent'],
  } } });
  const lines = await f.wire();
  const argv = lines.filter(l => Array.isArray(l.argv)).at(-1)!.argv as string[];
  const name = argv[argv.indexOf('--agent') + 1];
  const content = await readFile(path.join(f.spec.cwd, 'config', 'agents', name + '.md'), 'utf8');
  expect(content).toContain('tools: [read_file, search_web]');
  expect(content).not.toContain('send_message');
  expect(content).not.toContain('invoke_subagent');
  await s2.close();
});

it('外部 MCP 校验拒绝畸形与按名策略，整服移除与保留正确下发', async () => {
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
    tools: { only: ['read_file', 'mcp__demo__tool'] } } })).rejects
    .toMatchObject({ code: 'UNSUPPORTED', message: expect.stringContaining('仅支持按服务移除') });
  expect(f.processes.size).toBe(0);
  const removed = await f.start({ resources: { ...base, mcp: [{ name: 'demo', transport: 'http', url: 'http://x' }],
    tools: { only: ['read_file'] } } });
  const removedWire = await f.wire();
  const removedLoad = removedWire.filter(l => l.method === 'session/new').at(-1)!;
  expect(removedLoad.params.mcpServers.some((m: { name: string }) => m.name === 'demo')).toBe(false);
  await removed.close();
  const otherRemoved = await f.start({ resources: { ...base, mcp: [{ name: 'demo', transport: 'http', url: 'http://x' }],
    tools: { disableCategories: ['other'] } } });
  const otherWire = await f.wire();
  const otherLoad = otherWire.filter(l => l.method === 'session/new').at(-1)!;
  expect(otherLoad.params.mcpServers.some((m: { name: string }) => m.name === 'demo')).toBe(false);
  await otherRemoved.close();
  const ok = await f.start({ resources: { ...base, mcp: [{ name: 'demo', transport: 'http', url: 'http://x' }] } });
  const load = (await f.wire()).filter(l => l.method === 'session/new').at(-1)!;
  expect(load.params.mcpServers.find((m: { name: string }) => m.name === 'demo'))
    .toMatchObject({ type: 'http', url: 'http://x', headers: [] });
  await ok.close();
});

it('ephemeral 仅运行空白名单且桥不暴露工具', async () => {
  const f = await fixture('agy');
  const s = await f.start({ ephemeral: true, kind: 'oneshot',
    resources: { ...f.spec.resources, tools: { only: [] } } });
  const load = (await f.wire()).find(l => l.method === 'session/new')!;
  expect(load.params.mcpServers.some((m: { name: string }) => m.name === 'cosyee')).toBe(false);
  await s.prompt(prompt('usage-10'));
  expect(await f.wait('turn.end')).toMatchObject({ outcome: 'ok' });
  // 纯文本会话即使模型硬要调用原生工具，工具前钩子也会拒绝（放行时假命令行会正常收尾）
  await s.prompt(prompt('first'));
  expect(await f.wait('turn.end', 2)).toMatchObject({ outcome: 'error' });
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

it('日志出现 Agent 回退告警时报错终止，不带着默认工具继续', async () => {
  const f = await fixture('agy');
  await expect(f.start({
    account: { ...f.spec.account, env: { FAKE_AGY_FALLBACK: '1' } },
  })).rejects.toMatchObject({ code: 'UNSUPPORTED', message: expect.stringContaining('falling back to default') });
  await expect.poll(() => f.processes.size).toBe(0);
  expect(await readdir(path.join(f.spec.account.home, 'log'))).toEqual([]);
});

it('空回合加日志 unknown component 时报错', async () => {
  const f = await fixture('agy');
  const s = await f.start();
  await s.prompt(prompt('unknown-component'));
  const end = await f.wait('turn.end');
  expect(end).toMatchObject({ outcome: 'error', error: { code: 'UNSUPPORTED' } });
  expect(end.error?.message).toContain('unknown component');
  await s.close();
  expect(f.processes.size).toBe(0);
});

it('elicitation 映射 q1/q1_other，取消返回 cancel，无人值守不带 elicitation', async () => {
  const f = await fixture('agy');
  const s = await f.start();
  const init = (await f.wire()).find(l => l.method === 'initialize')!;
  expect(init.params.clientCapabilities.elicitation.form).toBe(true);

  await s.prompt(prompt('ask-form'));
  const q = await f.wait('request');
  if (q.kind !== 'question') throw Error('expected question');
  expect(q.questions).toHaveLength(1);
  expect(q.questions[0].question).toBe('Which option should the probe choose?');
  expect(q.questions[0].options.map(o => o.label)).toEqual(['Alpha option', 'Beta option']);
  await s.reply(q.requestId, { kind: 'answer', answers: { 'Which option should the probe choose?': 'Beta option' } });
  expect((await f.wait('turn.end')).text).toContain('"q1":"2"');

  await s.prompt(prompt('ask-form'));
  const q2 = await f.wait('request', 2);
  if (q2.kind !== 'question') throw Error('expected question');
  await s.reply(q2.requestId, { kind: 'answer', answers: { 'Which option should the probe choose?': '自定义答案' } });
  const free = (await f.wait('turn.end', 2)).text;
  expect(free).toContain('"q1_other":"自定义答案"');
  expect(free).not.toContain('"q1":');

  await s.prompt(prompt('ask-form'));
  const q3 = await f.wait('request', 3);
  await s.reply(q3.requestId, { kind: 'skip' });
  expect((await f.wait('turn.end', 3)).text).toContain('"action":"cancel"');
  await s.close();

  const u = await f.start({ unattended: true });
  const lines = await f.wire();
  const lastInit = lines.filter(l => l.method === 'initialize').at(-1)!;
  expect(lastInit.params.clientCapabilities.elicitation).toBeUndefined();
  const argv = lines.filter(l => Array.isArray(l.argv)).at(-1)!.argv as string[];
  const name = argv[argv.indexOf('--agent') + 1];
  const content = await readFile(path.join(f.spec.cwd, 'config', 'agents', name + '.md'), 'utf8');
  expect(content).not.toContain('ask_question');
  await u.close();
});

it('elicitation 多题部分作答、选项加补充文本，自由文本不写进 q1', async () => {
  const f = await fixture('agy');
  const s = await f.start();
  await s.prompt(prompt('ask-form'));
  const combinedReq = await f.wait('request');
  if (combinedReq.kind !== 'question') throw Error('expected question');
  await s.reply(combinedReq.requestId, {
    kind: 'answer', answers: { 'Which option should the probe choose?': 'Beta option, 补充DEF' },
  });
  expect(JSON.parse((await f.wait('turn.end')).text!)).toEqual({
    action: 'accept', content: { q1: '2', q1_other: '补充DEF' },
  });

  await s.prompt(prompt('ask-form-2'));
  const twoReq = await f.wait('request', 2);
  if (twoReq.kind !== 'question') throw Error('expected question');
  expect(twoReq.questions.map(q => q.question))
    .toEqual(['Which option should the probe choose?', 'Which second option should the probe choose?']);
  expect(twoReq.questions[1]?.options.map(o => o.label)).toEqual(['Gamma option', 'Delta option']);
  await s.reply(twoReq.requestId, {
    kind: 'answer', answers: { 'Which option should the probe choose?': 'Alpha option' },
  });
  const partial = JSON.parse((await f.wait('turn.end', 2)).text!);
  expect(partial).toEqual({ action: 'accept', content: { q1: '1' } });

  await s.prompt(prompt('ask-form-2'));
  const bothReq = await f.wait('request', 3);
  if (bothReq.kind !== 'question') throw Error('expected question');
  await s.reply(bothReq.requestId, {
    kind: 'answer', answers: {
      'Which option should the probe choose?': 'Beta option',
      'Which second option should the probe choose?': 'Delta option',
    },
  });
  expect(JSON.parse((await f.wait('turn.end', 3)).text!)).toEqual({
    action: 'accept', content: { q1: '2', q2: '2' },
  });

  await s.prompt(prompt('ask-form-2'));
  const freeReq = await f.wait('request', 4);
  if (freeReq.kind !== 'question') throw Error('expected question');
  await s.reply(freeReq.requestId, {
    kind: 'answer', answers: { 'Which option should the probe choose?': '自由文本XYZ' },
  });
  const free = JSON.parse((await f.wait('turn.end', 4)).text!) as { content: Record<string, string> };
  expect(free).toEqual({ action: 'accept', content: { q1_other: '自由文本XYZ' } });
  expect(free.content).not.toHaveProperty('q1');
  await s.close();
});

it('恢复时策略一致复用旧会话，不一致或缺少记录时宿主压缩并换新会话', async () => {
  const f = await fixture('agy');
  const s1 = await f.start();
  await s1.prompt(prompt('first'));
  await f.wait('turn.end');
  const old = { ...s1.native! };
  const oldAgent = old.extra!.agent as string;
  await s1.close();

  const s2 = await f.start({ native: { ...old, extra: { agent: oldAgent } } });
  expect(s2.native!.id).toBe(old.id);
  expect(s2.native!.extra).toMatchObject({ agent: oldAgent });
  await s2.prompt(prompt('second'));
  expect(await f.wait('turn.end', 2)).toMatchObject({ outcome: 'ok' });
  expect(f.events.filter(e => e.kind === 'compaction')).toHaveLength(0);
  await s2.close();

  const wireBefore = (await f.wire()).length;
  const mismatch = await f.start({
    native: { ...old, extra: { agent: 'cosyee-legacy' } },
    resources: { ...f.spec.resources, tools: { only: ['read_file'] } },
  });
  expect(mismatch.native!.id).not.toBe(old.id);
  expect(mismatch.native!.extra).toMatchObject({ pendingSummary: '压缩摘要内容' });
  const newAgent = mismatch.native!.extra!.agent as string;
  expect(newAgent).not.toBe(oldAgent);
  const file = path.join(f.spec.cwd, 'config', 'agents', newAgent + '.md');
  expect(await readFile(file, 'utf8')).toContain('tools: [read_file]');
  const phases = f.events.filter(e => e.kind === 'compaction')
    .map(e => (e.data as { phase: string }).phase);
  expect(phases).toEqual(['running', 'running', 'done']);
  const added = (await f.wire()).slice(wireBefore);
  expect(added.some(l => l.method === 'session/load' && l.params.sessionId === old.id)).toBe(true);
  expect(added.some(l => l.method === 'session/prompt' && l.params.sessionId === old.id)).toBe(false);
  expect(added.some(l => l.method === 'session/prompt' && JSON.stringify(l.params.prompt).includes('[COSYEE_COMPACT]'))).toBe(true);
  await mismatch.prompt(prompt('continue'));
  expect(await f.wait('turn.end', 3)).toMatchObject({ outcome: 'ok' });
  const lastPrompt = (await f.wire()).filter(l => l.method === 'session/prompt').at(-1)!.params.prompt[0].text as string;
  expect(lastPrompt).toContain('<conversation_summary>');
  expect(lastPrompt).toContain('压缩摘要内容');
  expect(mismatch.native!.extra).not.toHaveProperty('pendingSummary');
  await mismatch.close();

  const legacy = await f.start({ native: { kind: 'session', id: old.id } });
  expect(legacy.native!.id).not.toBe(old.id);
  await legacy.close();
});

it('AGY_CLI_AUTO_COMPACT_OVERRIDE 仅在配置阈值时传入', async () => {
  const dflt = await fixture('agy');
  const s1 = await dflt.start();
  expect((await dflt.wire())[0].autoCompact).toBeNull();
  await s1.close();
  const percent = await fixture('agy', {}, { autoCompactThreshold: 80 });
  const s2 = await percent.start();
  expect((await percent.wire())[0].autoCompact).toBe('80%');
  await s2.close();
  const bytes = await fixture('agy', {}, { autoCompactThreshold: '800K' });
  const s3 = await bytes.start();
  expect((await bytes.wire())[0].autoCompact).toBe('800K');
  await s3.close();
});

it('观测 agy 自带自动压缩：同一原生会话 used 回落一半以上发自动压缩事件', async () => {
  const f = await fixture('agy');
  const s = await f.start();
  const compactions = () => f.events.filter(e => e.kind === 'compaction');
  await s.prompt(prompt('usage-200'));
  expect(await f.wait('turn.end')).toMatchObject({ outcome: 'ok' });
  await s.prompt(prompt('usage-190'));
  expect(await f.wait('turn.end', 2)).toMatchObject({ outcome: 'ok' });
  expect(compactions()).toHaveLength(0);
  await s.prompt(prompt('usage-80'));
  expect(await f.wait('turn.end', 3)).toMatchObject({ outcome: 'ok' });
  expect(compactions()).toHaveLength(1);
  expect(compactions()[0]!.data).toMatchObject({
    phase: 'done', trigger: 'auto', beforeTokens: 190, afterTokens: 80,
  });
  await s.close();
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
const play = (id: string, steps: unknown[]) => ({ turnId: id, messages: [message('play ' + JSON.stringify(steps))] });
const recall = { name: 'tool_result_search', category: 'read', inputSchema: { type: 'object' }, description: 'search' };
const withRecall = (f: Fixture) => ({ resources: { ...f.spec.resources, cosyeeTools: [recall] } });
const post = (id: string, name: string, result: unknown, extra: object = {}) => ({ hook: { hookEventName: 'PostToolUse',
  toolCall: { id, name, args: {} }, result, ...extra } });
const replies = async (f: Fixture) => (await f.wire()).filter(l => 'hookReply' in l).map(l => l.hookReply);
const cumulative = (used: number, inputTokens: number, outputTokens: number) => ({ update: 'usage_update', used, size: 1000,
  _meta: { antigravity: { turnUsage: { inputTokens, outputTokens, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0 } } } });

it('大结果换成截短版：保留退出码说明，搜索提醒接在后面，宿主出错用原结果', async () => {
  const f = await fixture('agy');
  const seen: unknown[] = [];
  let broken = false;
  f.ctx.host.toolResult = async (output) => {
    if (broken) throw Error('store failed');
    seen.push({ ...output, content: undefined });
    return { content: [{ type: 'text', text: 'SHORT' }] };
  };
  const s = await f.start(withRecall(f));
  const big = 'x'.repeat(5000);
  await s.prompt(play('one', [
    post('c', 'run_command', 'Command exited with code 3.\n\nCommand output:\n' + big),
    post('r1', 'read_file', big), post('r2', 'read_file', 'small'), post('r3', 'read_file', big), post('r4', 'read_file', big, { error: 'bad' }),
  ]));
  await f.wait('turn.end');
  expect(await replies(f)).toEqual([
    { overwriteResult: 'Command exited with code 3.\n\nCommand output:\nSHORT' },
    { overwriteResult: 'SHORT' }, {},
    { overwriteResult: 'SHORT\n请检查已有搜索结果是否足够，避免重复检索。' }, {},
  ]);
  expect(seen[0]).toMatchObject({ sessionId: 'session', turnId: 'one', toolUseId: 'c', toolName: 'run_command', exitCode: 3, isError: true });
  broken = true;
  await s.prompt(play('two', [post('w', 'write_file', 'ok'), post('r', 'read_file', big)]));
  await f.wait('turn.end', 2);
  expect((await replies(f)).slice(5)).toEqual([{}, {}]);
  await s.close();
});

it('会话没有回查工具时不截短', async () => {
  const f = await fixture('agy');
  let calls = 0;
  f.ctx.host.toolResult = async () => { calls++; return { content: [{ type: 'text', text: 'SHORT' }] }; };
  const s = await f.start();
  await s.prompt(play('one', [post('r', 'read_file', 'x'.repeat(5000))]));
  await f.wait('turn.end');
  expect(await replies(f)).toEqual([{}]);
  expect(calls).toBe(0);
  await s.close();
});

it('后台命令列出并随完成帧结束；取消整轮报停止，关闭后不留任务', async () => {
  const f = await fixture('agy');
  const s = await f.start();
  const call = (id: string, stepIdx: number) => [
    { hook: { hookEventName: 'PreToolUse', stepIdx, toolCall: { id, name: 'run_command', args: {} } } },
    { update: 'tool_call', toolCallId: id, name: 'run_command', status: 'in_progress', rawInput: { CommandLine: 'run ' + id, toolSummary: '用途' } },
    { log: stepIdx },
  ];
  await s.prompt(play('one', [...call('a', 2), { wait: 700 },
    { update: 'tool_call_update', toolCallId: 'a', status: 'completed', rawOutput: { output: 'done', exit_code: 1 } }]));
  await f.wait('turn.end');
  expect((await f.wait('background')).tasks).toMatchObject([{ taskId: s.native!.id + '/task-2', toolUseId: 'a', command: 'run a',
    description: '用途', state: 'running', outputPath: path.join(f.spec.account.home, 'brain', s.native!.id, '.system_generated', 'tasks', 'task-2.log') }]);
  expect((await f.wait('background', 2)).tasks).toMatchObject([{ toolUseId: 'a', state: 'failed' }]);

  await s.prompt(play('two', [...call('b', 5), { hold: true }]));
  expect((await f.wait('background', 3)).tasks).toMatchObject([{ toolUseId: 'b', state: 'running' }]);
  await s.interrupt();
  expect(await f.wait('turn.end', 2)).toMatchObject({ outcome: 'interrupted' });
  expect((await f.wait('background', 4)).tasks).toMatchObject([{ toolUseId: 'b', state: 'stopped' }]);

  await s.prompt(play('three', [...call('c', 8), { hold: true }]));
  await f.wait('background', 5);
  await s.close();
  expect(f.events.filter(e => e.kind === 'background').at(-1)!.data.tasks.filter(t => t.state === 'running')).toEqual([]);
});

it('有后台命令时拒绝手动压缩、委派会话不空闲回收；命令结束后恢复', async () => {
  const options = { idleMs: 300, autoCompactThreshold: undefined };
  const f = await fixture('agy', {}, options);
  const s = await f.start({ kind: 'delegate' });
  await s.prompt(play('one', [
    { hook: { hookEventName: 'PreToolUse', stepIdx: 2, toolCall: { id: 'a', name: 'run_command', args: {} } } },
    { update: 'tool_call', toolCallId: 'a', name: 'run_command', status: 'in_progress', rawInput: { CommandLine: 'run a' } },
    { log: 2 }, { error: 'boom' }]));
  // 命令没结束时正常回合不会收尾，只有回合出错才会留下还在跑的后台命令
  expect(await f.wait('turn.end')).toMatchObject({ outcome: 'error' });
  const id = s.native!.id;
  await expect(s.compact!({})).rejects.toMatchObject({ code: 'CONFLICT' });
  expect((await f.wait('background')).tasks).toMatchObject([{ toolUseId: 'a', state: 'running' }]);
  await new Promise(resolve => setTimeout(resolve, 1000));
  expect(f.events.filter(e => e.kind === 'exit')).toEqual([]);
  expect(s.native!.id).toBe(id);

  await s.prompt(play('two', [{ update: 'tool_call_update', toolCallId: 'a', status: 'completed', rawOutput: { output: 'done', exit_code: 0 } }]));
  await f.wait('turn.end', 2);
  expect((await f.wait('background', 2)).tasks).toMatchObject([{ toolUseId: 'a', state: 'done' }]);
  await s.compact!({});
  expect(await f.wait('turn.end', 3)).toMatchObject({ outcome: 'ok', compacted: true });
  expect(s.native!.id).not.toBe(id);
  await f.wait('exit');
});

it('带累计用量的帧给出逐次精确终值，旧帧的估算点不标终值', async () => {
  const f = await fixture('agy');
  const s = await f.start();
  await s.prompt(play('one', [cumulative(105, 100, 5), { update: 'tool_call', toolCallId: 't', name: 'read_file', status: 'completed' },
    cumulative(160, 250, 15), { usage: { inputTokens: 250, outputTokens: 15, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0 } }]));
  await f.wait('turn.end');
  const usage = () => f.events.filter(e => e.kind === 'usage').map(e => e.data);
  expect(usage().map(u => [u.turnId, u.input, u.output, u.estimated, u.final])).toEqual([['one', 100, 5, undefined, true], ['one', 150, 10, undefined, true]]);
  expect(new Set(usage().map(u => u.requestId)).size).toBe(2);
  await s.prompt(play('two', [{ update: 'usage_update', used: 70, size: 1000 }]));
  await f.wait('turn.end', 2);
  expect(usage().at(-1)).toMatchObject({ turnId: 'two', estimated: true });
  expect(usage().at(-1)).not.toHaveProperty('final');
  await s.close();
});

it('占用突然减半先等下一次请求：恢复则不报压缩，保持或回合结束才报', async () => {
  const f = await fixture('agy');
  const s = await f.start();
  const done = () => f.events.filter(e => e.kind === 'compaction').map(e => [e.data.beforeTokens, e.data.phase === 'done' ? e.data.afterTokens : null]);
  const context = () => f.events.filter(e => e.kind === 'context').at(-1)!.data;
  await s.prompt(play('one', [cumulative(800, 795, 5), cumulative(50, 840, 10), cumulative(820, 1655, 15)]));
  await f.wait('turn.end');
  expect(done()).toEqual([]);
  expect(context()).toMatchObject({ usedTokens: 820 });
  await s.prompt(play('two', [cumulative(50, 45, 5), cumulative(200, 240, 10), cumulative(210, 445, 15)]));
  await f.wait('turn.end', 2);
  expect(done()).toEqual([[820, 200]]);
  await s.prompt(play('three', [cumulative(90, 85, 5)]));
  await f.wait('turn.end', 3);
  expect(done()).toEqual([[820, 200], [210, 90]]);
  expect(context()).toMatchObject({ usedTokens: 90, windowTokens: 1000 });
  await s.close();
});

it('同轮原生压缩后忽略基线、峰值和摘要回放，新请求仍能再次压缩', async () => {
  const f = await fixture('agy');
  const s = await f.start();
  const sample = (used: number, size = 1000) => ({ update: 'usage_update', used, size });
  await s.prompt(play('one', [sample(800), sample(850), cumulative(50, 45, 5), cumulative(200, 240, 10),
    { update: 'tool_call', toolCallId: 'r', name: 'read_file', status: 'completed' },
    sample(850), sample(800), sample(50), sample(0), sample(810), sample(210), sample(810), sample(800)]));
  expect(await f.wait('turn.end')).toMatchObject({ outcome: 'ok' });
  const contexts = () => f.events.filter(e => e.kind === 'context').map(e => e.data.usedTokens);
  expect(contexts()).toEqual([800, 850, 200, 810, 210]);
  const done = () => f.events.filter(e => e.kind === 'compaction').map(e => e.data.beforeTokens);
  expect(done()).toEqual([850, 810]);
  expect(await sent(f)).toHaveLength(1);
  await s.prompt(play('two', [sample(810), sample(100, 2000)]));
  await f.wait('turn.end', 2);
  expect(contexts().slice(-2)).toEqual([810, 100]);
  expect(done()).toEqual([850, 810]);
  await s.close();
});

it('命令行没有开放 auto 模式时改用 default', async () => {
  const f = await fixture('agy');
  const s = await f.start();
  const inner = s as unknown as { applyInfo(info: unknown): void; sync(force: boolean): Promise<void> };
  const mode = async () => (await f.wire()).filter(l => l.method === 'session/set_mode').at(-1)!.params.modeId;
  expect(await mode()).toBe('auto');
  inner.applyInfo({ modes: { availableModes: [{ id: 'default' }] } });
  await inner.sync(true);
  expect(await mode()).toBe('default');
  inner.applyInfo({ modes: { availableModes: [{ id: 'default' }, { id: 'auto' }] } });
  await inner.sync(true);
  expect(await mode()).toBe('auto');
  await s.close();
});

const sent = async (f: Awaited<ReturnType<typeof fixture>>) => (await f.wire()).filter(l => l.method === 'session/prompt')
  .map(l => l.params.prompt.map((p: { text: string }) => p.text));

it('已经输出过思考就不重发；正文只是引用了同样的报错时按正常回复处理', async () => {
  const f = await fixture('agy');
  const s = await f.start();
  await s.prompt(prompt('model-quote'));
  expect(await f.wait('turn.end')).toMatchObject({ outcome: 'ok', text: expect.stringContaining('日志说明') });
  expect(await sent(f)).toHaveLength(1);
  await s.prompt(prompt('model-thought'));
  expect(await f.wait('turn.end', 2)).toMatchObject({ outcome: 'error', error: { code: 'MODEL_UNAVAILABLE' } });
  await new Promise(done => setTimeout(done, 50));
  expect(await sent(f)).toHaveLength(2);
});

it('重试次数用完仍未就绪时报错，不再发送', async () => {
  const f = await fixture('agy');
  const s = await f.start({ account: { ...f.spec.account, env: { MODEL_FAILURES: '9' } } });
  await s.prompt(prompt('model-retry'));
  expect(await f.wait('turn.end')).toMatchObject({ outcome: 'error', error: { code: 'MODEL_UNAVAILABLE', retryable: true } });
  await new Promise(done => setTimeout(done, 50));
  expect(await sent(f)).toHaveLength(3);
});

it.each(['停止', '关闭'])('等待重试时%s，立即结束且不再发送', async how => {
  const f = await fixture('agy', {}, { retryMs: [200] });
  const s = await f.start();
  await s.prompt(prompt('model-retry'));
  await f.wait('notice');
  if (how === '停止') {
    await s.interrupt();
    expect(await f.wait('turn.end')).toMatchObject({ outcome: 'interrupted' });
  } else await s.close();
  await new Promise(done => setTimeout(done, 300));
  expect(await sent(f)).toHaveLength(1);
  expect(f.events.filter(e => e.kind === 'turn.end').length).toBeLessThanOrEqual(1);
});

it('等待重试时插话不单独发送，和原消息一起重发', async () => {
  const f = await fixture('agy', {}, { retryMs: [100] });
  const s = await f.start({ account: { ...f.spec.account, env: { MODEL_FAILURES: '1' } } });
  await s.prompt(prompt('model-retry'));
  await f.wait('notice');
  await s.steer!(message('follow'));
  expect(await f.wait('steer.consumed')).toEqual({ messageId: 'follow' });
  expect(await sent(f)).toEqual([['model-retry']]);
  expect(await f.wait('turn.end')).toMatchObject({ outcome: 'ok', text: 'recovered' });
  expect(await sent(f)).toEqual([['model-retry'], ['model-retry', 'follow']]);
});

it.each([['quota', 3 * 3600], ['quota-no-reset', undefined]])('额度提示分两段到达也能认出（%s）', async (text, seconds) => {
  const f = await fixture('agy');
  const s = await f.start();
  const from = Date.now();
  await s.prompt(prompt(text));
  const { outcome, error } = await f.wait('turn.end');
  expect({ outcome, code: error?.code }).toEqual({ outcome: 'error', code: 'QUOTA_EXCEEDED' });
  expect(f.events.some(e => e.kind === 'assistant.started')).toBe(false);
  const frames = f.events.filter(e => e.kind === 'message').map(e => e.data as { type: string; isSynthetic?: boolean });
  expect(frames.some(frame => frame.type === 'assistant' && !frame.isSynthetic)).toBe(false);
  if (seconds === undefined) expect(error?.retryAt).toBeUndefined();
  else {
    expect(error!.retryAt! - from).toBeGreaterThanOrEqual(seconds * 1000);
    expect(error!.retryAt! - from).toBeLessThan(seconds * 1000 + 10_000);
  }
  expect(await sent(f)).toHaveLength(1);
});

it('额度恢复时长按时分秒合计', () => {
  const from = Date.now();
  const left = responseError('⚠ Individual quota reached. Resets in 2h46m50s.')!.error.retryAt! - from;
  expect(Math.round(left / 1000)).toBe(2 * 3600 + 46 * 60 + 50);
});

it('启动阶段 sync RPC 返回错误时不发 exit 事件，保留真实脱敏错误并清理进程与日志', async () => {
  const f = await fixture('agy');
  const origSpawn = f.ctx.spawn;
  // 模拟真实 stop/日志清理晚于子进程 exited 回调收尾的竞态窗口
  f.ctx.spawn = (command, args, o) => {
    const proc = origSpawn(command, args, o);
    return {
      ...proc,
      async stop(opts) {
        await proc.stop(opts);
        await new Promise(resolve => setTimeout(resolve, 50));
      },
    };
  };
  const attempt = new StartAttempt();
  const raw = 'Thinking level "low" is not offered for model "Gemini 3.1 Pro" sk-secret-123 https://api.example.test user@example.test /home/secret';
  const err = await attempt.run(
    emit => f.driver.start({
      ...f.spec,
      account: { ...f.spec.account, env: { FAKE_AGY_REJECT_CONFIG: raw } },
    }, emit),
    event => {
      f.events.push(event);
      if (event.kind === 'exit') attempt.cancel(fault('ENGINE_UNAVAILABLE', '引擎启动时退出'));
    },
  ).then(() => null, e => e);
  expect(err).toMatchObject({ code: 'MODEL_UNAVAILABLE', message: '当前模型不可用' });
  expect(err.message).not.toMatch(/sk-secret|api\.example|user@example|\/home\/secret|Thinking level/);
  expect(f.events.filter(e => e.kind === 'exit')).toEqual([]);
  await expect.poll(() => f.processes.size).toBe(0);
  expect(await readdir(path.join(f.spec.account.home, 'log'))).toEqual([]);
  expect(await readdir(path.join(f.spec.cwd, 'config', 'cosyee-main-hooks'))).toEqual([]);
});

it('启动阶段 sync 期间进程自行崩溃时仍报退出错误并清理日志', async () => {
  const f = await fixture('agy');
  const attempt = new StartAttempt();
  const err = await attempt.run(
    emit => f.driver.start({
      ...f.spec,
      account: { ...f.spec.account, env: { FAKE_AGY_REJECT_CONFIG: 'crash' } },
    }, emit),
    event => {
      f.events.push(event);
      if (event.kind === 'exit') attempt.cancel(fault('ENGINE_UNAVAILABLE', '引擎启动时退出'));
    },
  ).then(() => null, e => e);
  expect(err).toMatchObject({ code: 'ENGINE_UNAVAILABLE', message: expect.stringMatching(/引擎启动时退出|引擎进程已退出/) });
  await expect.poll(() => f.processes.size).toBe(0);
  expect(await readdir(path.join(f.spec.account.home, 'log'))).toEqual([]);
  expect(await readdir(path.join(f.spec.cwd, 'config', 'cosyee-main-hooks'))).toEqual([]);
});
