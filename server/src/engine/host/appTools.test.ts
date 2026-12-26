import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createDecisionHost } from './decisions.js';
import { notesPrompt, PRECOMPACT_PROMPT } from '../../notes/index.js';
import { DecisionStore } from '../../claude/decisionStore.js';
import { VaultCardStore } from '../../vault/cards.js';
import { resolveSecretRequest } from '../../vault/mcp.js';
import type { HostServices, ResourceRequest } from '../contract.js';
import { testDriverStart, testResourceRequest } from '../testing/specFixture.js';
import { inventory, policy, sdkRequest } from '../adapters/claude/resources.js';
import { WORK_PROMPT } from '../../systemPrompt/assemble.js';
import { definitions } from './appResources.js';
import { createAppTools, type AppToolContext, type AppToolOptions } from './appTools.js';
import { createLocalDualRuntime } from './assemble.js';
import { CapabilityService } from '../../capabilities/service.js';
import { agentNames, type AgentAccess, type AgentPorts } from '../../delegate/toolSpecs.contract.js';

function fixture(engine: AppToolContext['engine'] = 'codex', options?: AppToolOptions) {
  const cwd = mkdtempSync(join(tmpdir(), 'cosyee-host-'));
  const dir = join(cwd, 'account');
  mkdirSync(dir);
  const sessionId = 'synthetic';
  const c: AppToolContext = { engine, accountId: 'a', onNativeId: vi.fn(), init: {
    sessionId, cwd, isNew: true, account: { id: 'a', dir }, config: { model: 'test', effort: 'medium', permissionMode: 'plan' },
    hooks: { onEvent: vi.fn(), onSettings: vi.fn(), onStatus: vi.fn(), onTurnEnd: vi.fn(), onExit: vi.fn(), onDecisions: vi.fn() },
    decisionStore: new DecisionStore(cwd), peerPrompt: () => 'synthetic-peer',
    sessionSend: vi.fn(async () => ({ ok: false as const, error: 'offline' })),
  } };
  const r: ResourceRequest = testResourceRequest({ type: engine, accountId: 'a', sessionId, cwd, kind: 'chat', ephemeral: false, unattended: false });
  const tools = createAppTools(options);
  const off = tools.register(c);
  const call = (name: string, args = {}, signal?: AbortSignal) => tools.callTool({ name, args, sessionId }, { signal });
  return { c, r, dir, off, call, ...tools };
}

it('does not rebind stale releases, cross accounts, or return another session API', async () => {
  const { c, r, off, register, resources, api } = fixture();
  expect(() => register(c)).toThrow();
  for (const patch of [{ type: 'claude' as const }, { accountId: 'b' }, { cwd: 'other' }, { sessionId: 'other' }]) {
    await expect(resources.resolve(testResourceRequest({ ...r, ...patch }))).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
  }
  off();
  const release = register(c);
  off();
  await resources.resolve(r);
  c.init.extraEnv = () => ({ COSYEE_SESSION_ID: 'other' });
  await expect(api(c.init.sessionId)).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
  c.init.extraEnv = () => ({ COSYEE_API_URL: 'http://127.0.0.1:0', COSYEE_AGENT_TOKEN: 'synthetic' });
  expect((await api(c.init.sessionId)).url).toBe('http://127.0.0.1:0');
  release();
  await expect(api(c.init.sessionId)).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
});

it.each(['codex', 'pi', 'agy', 'codebuddy', 'dsh'] as const)('uses live skill modes and advertises %s driver-owned cards only once', async engine => {
  const { c, r, resources, call, dir } = fixture(engine);
  const native = join(dir, 'skills', 'native-only');
  mkdirSync(native, { recursive: true });
  writeFileSync(join(native, 'SKILL.md'), 'not discoverable');
  const root = join(r.cwd, '.agents', 'skills', 'demo');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'SKILL.md'), '---\ndescription: test-only\n---\nfixture ${CLAUDE_SKILL_DIR}');
  let mode = 'on';
  c.init.flagSettings = () => ({ skillOverrides: { demo: mode, 'native-only': 'on' } });
  const resolved = await resources.resolve(r);
  expect(resolved.systemPrompt).toContain('synthetic-peer');
  const names = resolved.resources.cosyeeTools.map(t => t.name);
  for (const name of ['Skill', 'EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion']) {
    expect(names.filter(n => n === name)).toHaveLength(engine === 'agy' && name === 'AskUserQuestion' ? 0 : 1);
  }
  expect((await call('Skill', { skill: ' ' })).isError).toBe(true);
  expect((await call('Skill', { skill: 'native-only' })).isError).toBe(true);
  expect(await resources.skillContent!(r, 'native-only', 'user')).toBeNull();
  const base = root.replaceAll('\\', '/');
  expect(await call('Skill', { skill: 'demo' })).toMatchObject({ content: [{ text: `Base directory for this skill: ${base}\n\nfixture ${base}` }] });
  mode = 'user-invocable-only';
  expect((await call('Skill', { skill: 'demo' })).isError).toBe(true);
  expect(await resources.skillContent!(r, 'demo', 'user')).not.toBeNull();
  mode = 'off';
  expect(await resources.skillContent!(r, 'demo', 'user')).toBeNull();
  await expect(call('AskUserQuestion')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
});

it.each(['claude', 'codex', 'pi', 'agy'] as const)('%s 系统提示里的计划流程与旧引擎口径一致', async engine => {
  const { c, r, resources } = fixture(engine);
  const planned = async (mode: 'auto' | 'plan' | undefined, deny: string[] = [], patch = {}) => {
    c.config = () => ({ model: 'test', effort: 'medium', ...(mode && { permissionMode: mode }) }) as never;
    c.deny = () => deny;
    c.onPromptMode = vi.fn();
    const { systemPrompt } = await resources.resolve(testResourceRequest({ ...r, ...patch }));
    expect(c.onPromptMode).toHaveBeenLastCalledWith(mode);
    return systemPrompt!.includes(WORK_PROMPT.planFormat);
  };
  // Agy 只在计划模式里讲，其他引擎看进入计划的工具是否可用。
  expect(await planned('plan')).toBe(true);
  expect(await planned('auto')).toBe(engine !== 'agy');
  expect(await planned(undefined)).toBe(engine !== 'agy');
  expect(await planned('auto', ['EnterPlanMode'])).toBe(false);
  if (engine !== 'agy') expect(await planned('auto', [], { unattended: true })).toBe(false);
});

it.each(['claude', 'codex', 'pi', 'agy'] as const)('removes interactive definitions and rejects direct %s calls when unattended', async engine => {
  const { c, r, resources, call, off } = fixture(engine);
  c.intent = vi.fn(async () => ({ outcome: 'confirmed' as const }));
  const names = async (unattended: boolean) => (await resources.resolve(testResourceRequest({ ...r, unattended }))).resources.cosyeeTools.map(t => t.name);
  expect(await names(false)).toContain('confirm_intent');
  const hidden = await names(true);
  for (const name of ['EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion', 'confirm_intent']) expect(hidden).not.toContain(name);
  await expect(call('confirm_intent', { understanding: '不可弹窗' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(c.intent).not.toHaveBeenCalled();
  expect(await names(false)).toContain('confirm_intent');
  off();
});

it('临时会话的宿主工具清单为空', () => {
  const { c, r, off } = fixture();
  expect(definitions(c, r).map(t => t.name)).toContain('session_send');
  expect(definitions(c, testResourceRequest({ ...r, ephemeral: true }))).toEqual([]);
  off();
});

it.each(['oneshot', 'automation'] as const)('resolves %s without a main owner, MCP, skills, or inherited host tools', async kind => {
  const { resources } = createAppTools({ recall: vi.fn() });
  const cwd = mkdtempSync(join(tmpdir(), 'cosyee-worker-'));
  const skill = join(cwd, '.agents', 'skills', 'private');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), 'private');
  writeFileSync(join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { private: { command: 'private' } } }));
  for (const type of ['claude', 'codex', 'pi', 'agy', 'codebuddy', 'dsh', 'kirocli'] as const) {
    const req = { type, kind, cwd, accountId: 'test', ephemeral: kind === 'oneshot', unattended: true,
      policy: { tools: { disableCategories: ['edit' as const] } }, systemPrompt: 'trusted' };
    expect(await resources.resolve(testResourceRequest(req))).toMatchObject({ systemPrompt: 'trusted', mounts: [], resources: {
      tools: { unattended: true, disableCategories: ['edit'] }, skills: [], mcp: [], cosyeeTools: [] } });
    for (const patch of [{ unattended: false }, { accountId: '' }, { ephemeral: !req.ephemeral },
      { policy: { skills: { private: 'on' as const } } }]) {
      await expect(resources.resolve(testResourceRequest({ ...req, ...patch }))).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    }
  }
});

it('loads only trusted MCP servers; session cannot add one', async () => {
  const { r, resources, dir } = fixture('claude');
  const spec = { type: 'http', url: 'http://127.0.0.1:0' };
  writeFileSync(join(dir, '.claude.json'), JSON.stringify({ mcpServers: { local: spec } }));
  writeFileSync(join(r.cwd, '.mcp.json'), JSON.stringify({ mcpServers: { untrusted: spec } }));
  expect((await resources.resolve(r)).resources.mcp.map(s => s.name)).toEqual(['local']);
  await expect(resources.resolve(testResourceRequest({ ...r, policy: { mcp: { add: [{ name: 'bad', transport: 'http', url: spec.url }] } } })))
    .rejects.toMatchObject({ code: 'UNSUPPORTED' });
});

it('checks live restrictions before delivery and propagates failures without retries', async () => {
  const { c, r, resources, call } = fixture();
  const send = vi.fn(async () => { throw new Error('fixture failure'); });
  c.init.sessionSend = send;
  await resources.resolve(r);
  c.deny = () => ['mcp__cosyee__session_send'];
  await expect(call('session_send')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  c.deny = () => [];
  await expect(call('session_send', {}, AbortSignal.abort())).rejects.toMatchObject({ code: 'CANCELLED' });
  await expect(call('session_send')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(send).not.toHaveBeenCalled();
  c.init.config.permissionMode = 'auto';
  await expect(call('session_send')).rejects.toThrow('fixture failure');
  expect(send).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledWith('synthetic', {});
});

it('主会话使用实际纪要目录、只追加，首次请求就登记压缩，再次请求更新接力重点', async () => {
  const { c, r, resources, call } = fixture();
  const store = c.init.decisionStore!;
  const onChange = vi.fn(), request = vi.fn();
  c.init.decisions = createDecisionHost({ store, notesPrompts: true, onChange });
  c.requestCompaction = request;
  const resolved = await resources.resolve(r);
  const dir = join(r.cwd, '.cosyee', 'notes', 'synthetic');
  expect(resolved.systemPrompt).toContain(notesPrompt(dir).replace('record_decision', 'mcp__cosyee__record_decision'));
  expect(resolved.systemPrompt).not.toContain('record_decision(all');
  const tool = resolved.resources.cosyeeTools.find(t => t.name === 'record_decision')!;
  expect(Object.keys(tool.inputSchema.properties as object)).toEqual(['text']);
  expect(await call('record_decision', { text: '主会话' })).toMatchObject({ content: [{ text: '已记录，继续' }] });
  expect((await call('record_decision', { all: '改写' })).isError).toBe(true);
  expect(onChange).toHaveBeenCalledOnce();
  expect(await call('request_compaction')).toMatchObject({ content: [{ text: expect.stringContaining(PRECOMPACT_PROMPT) }] });
  expect(request.mock.calls).toEqual([['']]);
  await call('request_compaction', { focus: '  下一步  ' });
  expect(request.mock.calls).toEqual([[''], ['下一步']]);
  request.mockReturnValueOnce('请先结束后台命令');
  expect(await call('request_compaction')).toMatchObject({ isError: true, content: [{ text: '请先结束后台命令' }] });
  expect(await call('request_compaction')).toMatchObject({ content: [{ text: expect.stringContaining(PRECOMPACT_PROMPT) }] });
  expect((await resources.resolve(testResourceRequest({ ...r, ephemeral: true }))).systemPrompt).not.toContain('notes.md');
});

it('keeps decisions and compaction on the main thread and delegates read-only in plan mode', async () => {
  const { c, r, resources, call, callTool } = fixture();
  const request = vi.fn();
  c.init.decisions = createDecisionHost({ store: c.init.decisionStore!, notesPrompts: true, onChange: () => c.init.hooks.onDecisions?.([]) });
  c.requestCompaction = request;
  const job = vi.fn(async () => ({ content: [] }));
  c.init.delegateJobs = { callTool: job } as unknown as typeof c.init.delegateJobs;
  await resources.resolve(r);
  for (const name of ['record_decision', 'request_compaction']) {
    expect((await callTool({ sessionId: 'synthetic', subagent: true, name, args: { text: 'ignore' } })).isError).toBe(true);
  }
  expect(request).not.toHaveBeenCalled();
  await call('record_decision', { text: 'offline decision' });
  expect(c.init.hooks.onDecisions).toHaveBeenCalledOnce();
  await call('request_compaction', { focus: 'summary' });
  expect(request).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledWith('summary');
  await call('delegate_agents');
  expect(job).toHaveBeenCalledWith('delegate_agents', {}, expect.objectContaining({ readOnly: true }), '', expect.any(AbortSignal));
});

it.each(['codex', 'pi', 'agy'] as const)('gives parallel %s delegations distinct local controls when no native id is available', async engine => {
  const { c, r, resources, callTool, off } = fixture(engine);
  const handles: string[] = [];
  c.init.delegateJobs = {
    callTool: async (_name: string, _args: unknown, _ctx: unknown, handle: string) => {
      handles.push(handle);
      return { content: [] };
    },
  } as unknown as typeof c.init.delegateJobs;
  try {
    await resources.resolve(r);
    const dispatch = (toolUseId?: string) => callTool({ sessionId: 'synthetic', name: 'delegate', args: {}, toolUseId });
    await Promise.all([dispatch(), dispatch('')]);
    expect(handles).toHaveLength(2);
    expect(new Set(handles).size).toBe(2);
    for (const h of handles) expect(h).toMatch(/^host-delegate-[\da-f-]{36}$/);
    await dispatch('native-call');
    expect(handles[2]).toBe('native-call');
  } finally { off(); }
});

it.each(['confirmed', 'corrected', 'timeout', 'cancelled'] as const)('routes %s through the production intent handler', async outcome => {
  const { c, r, resources, callTool, off } = fixture('agy');
  const intent = vi.fn(async () => ({ outcome, text: '换工作区' }));
  c.intent = intent;
  await resources.resolve(r);
  const send = (understanding: string, subagent = false) => callTool({ sessionId: c.init.sessionId, toolUseId: 'use',
    name: 'confirm_intent', args: { understanding }, subagent });
  expect(await send('', true)).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('子代理') }] });
  expect(await send(' ')).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('不能为空') }] });
  expect(intent).not.toHaveBeenCalled();
  expect(await send('  需求  ')).toMatchObject({ content: [{ text: {
    confirmed: 'confirmed：用户确认，按以上理解执行。', corrected: 'corrected：用户纠正如下，按纠正执行：\n换工作区',
    timeout: 'timeout：倒计时结束用户未反馈，按以上理解执行。', cancelled: 'cancelled：本轮已中断。' }[outcome] }] });
  expect(intent.mock.calls).toEqual([['需求', 'use', expect.any(AbortSignal)]]);
  off();
});

it('rejects prototype keys and unregistered tools before any session delivery', async () => {
  const { c, r, resources, call } = fixture('pi');
  await resources.resolve(r);
  for (const name of ['constructor', '__proto__', 'toString', 'missing']) {
    await expect(call(name)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  }
  expect(c.init.sessionSend).not.toHaveBeenCalled();
});

it('aborts one intent without touching another and closes remaining waits on release', async () => {
  const { c, r, resources, call, off } = fixture();
  const pending = new Set<string>();
  c.intent = (value, _, signal) => new Promise(resolve => {
    pending.add(value);
    signal.addEventListener('abort', () => { pending.delete(value); resolve({ outcome: 'cancelled' }); }, { once: true });
  });
  await resources.resolve(r);
  const stop = new AbortController();
  const a = call('confirm_intent', { understanding: 'one' }, stop.signal);
  const b = call('confirm_intent', { understanding: 'two' });
  stop.abort();
  await expect(a).rejects.toMatchObject({ code: 'CANCELLED' });
  expect([...pending]).toEqual(['two']);
  off();
  await expect(b).rejects.toMatchObject({ code: 'CANCELLED' });
  expect(pending.size).toBe(0);
});

it('cancels exactly the secret card created by this call even for identical items', async () => {
  const { c, r, resources, call } = fixture();
  const cards = new VaultCardStore(r.cwd);
  c.init.vaultDeps = { cards, currentTurnUserId: () => undefined, vault: {
    getItem: () => ({ id: 'item', title: 'demo', tags: [], types: ['test'] }),
    listTypes: () => [{ key: 'test', params: [{ key: 'field', kind: 'secret' }] }],
  } } as unknown as typeof c.init.vaultDeps;
  await resources.resolve(r);
  const stop = new AbortController();
  const data = { id: 'item', keys: ['test.field'] };
  const first = call('vault_request_secret', data, stop.signal);
  const second = call('vault_request_secret', data);
  stop.abort();
  await expect(first).rejects.toMatchObject({ code: 'CANCELLED' });
  const list = cards.list('synthetic');
  expect(list.map(v => v.state)).toEqual(['cancelled', 'pending']);
  await resolveSecretRequest(list[1].id, null);
  await second;
  cards.flush();
});

async function sdk(f: ReturnType<typeof fixture>) {
  const { r, c, dir } = f;
  const host: HostServices = { callTool: f.callTool, api: f.api, call: vi.fn() };
  const { resources, systemPrompt } = await f.resources.resolve(r);
  const sessionId = c.init.sessionId;
  const current = policy(testDriverStart('claude', { sessionId, cwd: r.cwd, kind: 'chat', ephemeral: false, unattended: false,
    account: { accountId: 'a', home: dir, env: {} }, resources, systemPrompt }));
  const run = (name: string, args: Record<string, unknown>, toolUseId?: string, subagent?: boolean, signal?: AbortSignal) =>
    sdkRequest(host, { id: 'rpc', method: 'tools/call', params: { name, arguments: args } }, current,
      { sessionId, toolUseId, subagent }, signal ?? new AbortController().signal);
  const list = () => sdkRequest(host, { id: 'rpc', method: 'tools/list' }, current, { sessionId }, new AbortController().signal);
  return { current, sessionId, list, run };
}

it('registers through the existing Claude SDK list, keeps discovery unknown and correlates each call once', async () => {
  const activity = vi.fn();
  const f = fixture('claude', { activity });
  f.c.init.delegateJobs = { callTool: vi.fn(async () => ({ content: [] })) } as unknown as typeof f.c.init.delegateJobs;
  const { current, list, run, sessionId } = await sdk(f);
  expect(current.servers.cosyee).toEqual({ type: 'sdk', name: 'cosyee' });
  expect(await list()).toMatchObject({ result: { tools: current.defs } });
  expect(current.defs.filter(t => t.name === 'delegate_agents')).toHaveLength(1);
  const state = f.inspect(sessionId)!;
  expect(state.tools.find(t => t.name === 'delegate_agents')).toMatchObject({
    mode: 'deferred', registered: null, visible: null, permission: 'read',
  });
  expect(state.tools.find(t => t.name === 'record_decision')).toMatchObject({ mode: 'resident', permission: 'control' });
  expect(await run('record_decision', { text: 'private note' }, 'use1')).toMatchObject({ result: { content: expect.any(Array) } });
  expect(f.c.init.hooks.onDecisions).toHaveBeenCalledOnce();
  expect(f.c.init.hooks.onEvent).not.toHaveBeenCalled();
  expect(activity.mock.calls.map(([id, e]) => [id, e.callId, e.toolId, e.phase])).toEqual([
    [sessionId, 'use1', 'mcp__cosyee__record_decision', 'running'],
    [sessionId, 'use1', 'mcp__cosyee__record_decision', 'success'],
  ]);
  expect(JSON.stringify(activity.mock.calls)).not.toContain('private note');
  expect(f.inspect(sessionId)?.running).toEqual([]);
  expect(await run('record_decision', { text: 'not accepted' }, 'use2', true)).toHaveProperty('error');
  expect(f.c.init.hooks.onDecisions).toHaveBeenCalledOnce();
  expect(activity.mock.calls.at(-1)?.[1]).toMatchObject({ phase: 'denied', started: false });
  f.off();
});

it('checks plan mode even for a known SDK definition and never retries on a tool error', async () => {
  const activity = vi.fn();
  const f = fixture('claude', { activity });
  let plan = true;
  f.c.config = () => ({ ...f.c.init.config, permissionMode: plan ? 'plan' : 'auto' });
  const { run, sessionId } = await sdk(f);
  expect(f.inspect(sessionId)?.tools.find(t => t.name === 'session_send')).toMatchObject({ enabled: false, mode: 'disabled' });
  expect(await run('session_send', {}, 'a')).toHaveProperty('error');
  expect(f.c.init.sessionSend).not.toHaveBeenCalled();
  plan = false;
  expect(await run('session_send', {}, 'b')).toMatchObject({ result: { isError: true } });
  expect(f.c.init.sessionSend).toHaveBeenCalledOnce();
  expect(activity.mock.calls.map(([, e]) => e.phase)).toEqual(['denied', 'running', 'error']);
  expect(await run('session_send', {}, 'c', false, AbortSignal.abort())).toHaveProperty('error');
  expect(f.c.init.sessionSend).toHaveBeenCalledOnce();
  expect(activity.mock.calls.at(-1)?.[1]).toMatchObject({ phase: 'cancelled', started: false });
  f.off();
});

it('keeps boot list stable but rejects disabled calls, stale registrations and aliases', async () => {
  const f = fixture('claude');
  const { run, list, current } = await sdk(f);
  const before = await list();
  const id = 'mcp__cosyee__record_decision';
  f.c.deny = () => ['mcp_cosyee_record_decision'];
  const seen = inventory({ mcpTools: [id] }, { mcpServers: [
    { name: 'cosyee', status: 'connected', tools: [{ name: 'record_decision' }] },
  ] }, current);
  expect((await f.resources.tools(f.r, seen)).find(t => t.id === id)).toMatchObject({
    enabled: false, registered: true, visible: true, inactive: true, mode: 'disabled',
  });
  expect(await list()).toEqual(before);
  expect(await run('record_decision', { text: 'x' })).toHaveProperty('error');
  await expect(f.call(id, { text: 'x' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(f.c.init.hooks.onDecisions).not.toHaveBeenCalled();
  f.c.deny = () => [];
  expect(await run('record_decision', { text: 'y' })).toHaveProperty('result');
  expect(f.c.init.hooks.onDecisions).toHaveBeenCalledOnce();
  f.off();
  expect(await run('record_decision', { text: 'z' })).toHaveProperty('error');
});

it('does not re-authorize a cancelled SDK operation on profile restore or duplicate its in-flight id', async () => {
  const activity = vi.fn();
  const f = fixture('claude', { activity });
  let finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  const send = vi.fn(async () => { await wait; return { ok: false as const, error: 'late data' }; });
  f.c.init.sessionSend = send;
  f.c.init.config.permissionMode = 'auto';
  const { run, sessionId } = await sdk(f);
  const pending = run('session_send', {}, 'pending');
  expect(f.inspect(sessionId)?.running).toMatchObject([{ toolUseId: 'pending', toolId: 'mcp__cosyee__session_send' }]);
  await f.resources.resolve(f.r);
  expect(await run('session_send', {}, 'pending')).toHaveProperty('error');
  await f.resources.resolve(testResourceRequest({ ...f.r, policy: { tools: { disable: ['session_send'] } } }));
  await f.resources.resolve(f.r);
  finish();
  const res = await pending;
  expect(res).toHaveProperty('error');
  expect(JSON.stringify(res)).not.toContain('late data');
  expect(send).toHaveBeenCalledOnce();
  expect(activity.mock.calls.map(([, e]) => e.phase)).toEqual(['running', 'denied']);
  f.off();
});

it('re-resolves the SDK policy without mutating it on a read and keeps other sessions independent', async () => {
  const f = fixture('claude');
  const { run } = await sdk(f);
  const id = 'mcp__cosyee__record_decision';
  const other = fixture('claude');
  other.off();
  other.c.init.sessionId = 'other';
  other.r.sessionId = 'other';
  const release = f.register(other.c);
  await f.resources.resolve(other.r);
  await f.resources.tools({ ...f.r, policy: { mcp: { remove: ['cosyee'] } } }, null);
  expect(await run('record_decision', { text: 'a' })).toHaveProperty('result');
  for (const p of [{ tools: { only: ['session_send'] } }, { mcp: { remove: ['cosyee'] } }]) {
    const res = await f.resources.resolve(testResourceRequest({ ...f.r, policy: p }));
    expect(res.resources.cosyeeTools.some(t => t.name === 'record_decision')).toBe(false);
    expect(await run('record_decision', { text: 'b' })).toHaveProperty('error');
    expect(f.inspect('other')!.tools.find(t => t.id === id)?.enabled).toBe(true);
  }
  expect(f.c.init.hooks.onDecisions).toHaveBeenCalledOnce();
  release();
  f.off();
});

it.each(['codex', 'claude'] as const)('blocks both hosted writes in %s plan mode before side effects', async engine => {
  const f = fixture(engine);
  const putItem = vi.fn((_id: string, data: { f: { title: string } }) =>
    ({ id: 'test', title: data.f.title, tags: [], types: ['note'], note: '' }));
  f.c.init.vaultDeps = { currentTurnUserId: () => undefined, cards: { add: vi.fn() }, vault: {
    getItem: () => null, listTypes: () => [{ key: 'note', params: [] }], putItem,
  } } as unknown as typeof f.c.init.vaultDeps;
  const rejectBoth = async () => {
    await expect(f.call('session_send')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(f.call('vault_save', { title: 'synthetic' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(putItem).not.toHaveBeenCalled();
    expect(f.c.init.sessionSend).not.toHaveBeenCalled();
  };
  await f.resources.resolve(f.r);
  await rejectBoth();
  f.c.config = () => ({ ...f.c.init.config, permissionMode: 'auto' });
  await f.resources.resolve(testResourceRequest({ ...f.r, permissionMode: 'plan' }));
  await rejectBoth();
  await f.resources.resolve(f.r);
  await f.call('vault_save', { title: 'synthetic' });
  expect(putItem).toHaveBeenCalledOnce();
  await f.call('session_send');
  expect(f.c.init.sessionSend).toHaveBeenCalledOnce();
  f.off();
});

it('does not replace an active policy after a failed or superseded resource refresh', async () => {
  const f = fixture('claude');
  const { run } = await sdk(f);
  const denied = { ...f.r, policy: { tools: { disable: ['record_decision'] } } };
  const earlier = f.resources.resolve(f.r);
  const latest = f.resources.resolve(denied);
  const outcome = await Promise.allSettled([earlier, latest]);
  expect(outcome[0]).toMatchObject({ status: 'rejected', reason: { code: 'CONFLICT' } });
  expect(outcome[1].status).toBe('fulfilled');
  await expect(f.resources.resolve(testResourceRequest({ ...f.r, accountId: 'wrong' }))).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
  expect(await run('record_decision', { text: 'not accepted' })).toHaveProperty('error');
  await f.resources.resolve(f.r);
  expect(await run('record_decision', { text: 'accepted' })).toHaveProperty('result');
  expect(f.c.init.hooks.onDecisions).toHaveBeenCalledOnce();
  f.off();
});

it.each(['policy', 'mode'] as const)('revokes active SDK calls on %s change before a driver refresh or restore', async source => {
  const activity = vi.fn();
  const f = fixture('claude', { activity });
  let finish!: () => void;
  const end = new Promise<void>(resolve => { finish = resolve; });
  const deliver = vi.fn(async () => { await end; return { ok: false as const, error: 'late data' }; });
  f.c.init.sessionSend = deliver;
  f.c.init.config.permissionMode = 'auto';
  const { run, sessionId } = await sdk(f);
  const result = run('session_send', {}, 'held');
  expect(deliver).toHaveBeenCalledOnce();
  if (source === 'policy') f.c.deny = () => ['session_send'];
  else f.c.init.config.permissionMode = 'plan';
  f.refreshPermissions(sessionId, f.c);
  f.c.deny = () => [];
  f.c.init.config.permissionMode = 'auto';
  f.refreshPermissions(sessionId, f.c);
  finish();
  const response = await result;
  expect(response).toHaveProperty('error');
  expect(JSON.stringify(response)).not.toContain('late data');
  expect(deliver).toHaveBeenCalledOnce();
  expect(activity.mock.calls.map(([, e]) => e.phase)).toEqual(['running', 'denied']);
  expect(await run('session_send', {}, 'next')).toHaveProperty('result');
  expect(deliver).toHaveBeenCalledTimes(2);
  f.off();
});

it('ignores late permission changes belonging to a replaced registration', async () => {
  const f = fixture('claude');
  f.c.init.config.permissionMode = 'auto';
  const { run, sessionId } = await sdk(f);
  const pending = run('session_send', {}, 'current');
  f.c.deny = () => ['session_send'];
  f.refreshPermissions(sessionId, { ...f.c });
  f.c.deny = () => [];
  expect(await pending).toHaveProperty('result');
  f.off();
  expect(() => f.refreshPermissions(sessionId, f.c)).not.toThrow();
});

it.each([true,false])('maps resident skill roots into a Codex VM, in project %s', async inProject => {
  const {r,c,dir,resources,off} = fixture();
  const pluginDir = inProject ? join(dir,'fixture-plugin') : mkdtempSync(join(tmpdir(),'cosyee-vm-plugin-'));
  const skill = join(pluginDir,'skills','sample');
  mkdirSync(skill,{recursive:true});
  writeFileSync(join(skill,'SKILL.md'),'---\nname: sample\ndescription: sample\n---\nfixture');
  c.init.pluginDir = () => pluginDir;
  c.init.flagSettings = () => ({skillOverrides:{'cosyee:sample':'on'}});
  const paths = { toGuest:(p:string) => '/mnt/x/' + p.replaceAll('\\','/').slice(3), toHost:()=>null };
  const req = {...r, paths};
  try {
    const result = await resources.resolve(testResourceRequest(req));
    expect(result.resources.skills).toContainEqual(expect.objectContaining({dir:paths.toGuest(skill)}));
    expect(result.mounts).toEqual(inProject ? [] : [{host:skill,guest:paths.toGuest(skill),mode:'ro'}]);
  } finally { off(); }
});

it.each(['codex', 'pi'] as const)('does not import Claude account or project MCP for %s', async engine => {
  const { r, resources, dir } = fixture(engine);
  const spec = { type: 'http', url: 'http://127.0.0.1:0' };
  writeFileSync(join(dir, '.claude.json'), JSON.stringify({
    mcpServers: { privateAccount: spec },
    projects: { [r.cwd]: { enabledMcpjsonServers: ['project'] } },
  }));
  writeFileSync(join(r.cwd, '.mcp.json'), JSON.stringify({ mcpServers: { project: spec } }));
  expect((await resources.resolve(r)).resources.mcp).toEqual([]);
});

it.each(['codex', 'pi'] as const)('binds five agent tools through %s host with live revocation and disposal', async engine => {
  const cwd = mkdtempSync(join(tmpdir(), 'cosyee-agent-host-'));
  const sessionId = 'S', accountId = 'A';
  const scope = { sessionId, accountId, role: 'main', projectId: 'P', revision: 'v1' };
  const access: AgentAccess = { ...scope, cwd, local: 'local', subagent: false, plan: false, enabled: agentNames,
    defaultType: 'verify', routes: [{ type: 'verify', detail: 'mock', machine: 'local', engine, model: 'm', effort: 'medium',
      account: 'A', quota: null, active: 0, capacity: 2, modes: ['delegate'], skills: [] }] };
  let allowed = true, plan = false, nativeSafe = true;
  const start = vi.fn(async () => ({ sessionId: 'D', taskId: 'T', attemptId: 'A1' }));
  const ports: AgentPorts = {
    current: () => access, authorize: () => allowed, start,
    target: () => ({ sessionId: 'D', relation: 'delegate', version: 'T', running: true }),
    append: async () => ({ messageId: 'M' }), cancel: async () => true,
    read: async resultId => ({ resultId, terminal: true, text: 'fixture' }),
  };
  let lifetime: AbortSignal | undefined;
  let tools!: ReturnType<typeof createAppTools>;
  const runtime = createLocalDualRuntime({
    database: join(cwd, 'registry.sqlite'),
    accounts: { listAsync: vi.fn(), dirFor: vi.fn(), activeId: vi.fn(), subagentClaudeId: vi.fn(), sessionAccountState: vi.fn(), resolveApi: vi.fn() },
    codexAccounts: { list: vi.fn(), accountFor: vi.fn() },
    createAppTools: options => (tools = createAppTools(options)),
    agentTools: (_, signal) => { lifetime = signal; return { scope, ports, permitLegacy: () => allowed, nativeAgentsDisabled: () => nativeSafe }; },
  });
  let currentHost = tools;
  const caps = new CapabilityService({ state: join(cwd, 'state') });
  const session = caps.open({ current: () => ({ engine, account: accountId, session: sessionId, project: cwd, environment: 'local' }),
    allowed: () => true, active: () => true, native: () => [], home: cwd, modes: () => ({}), plan: () => plan, status: () => currentHost.inspect(sessionId) });
  const dispatchLegacy = vi.fn(async () => ({ content: [] }));
  const ctx: AppToolContext = { engine, accountId, onNativeId: vi.fn(), init: { sessionId, cwd, isNew: true,
    account: { id: accountId, dir: cwd }, config: { model: 'm', effort: 'medium', permissionMode: 'auto' },
    hooks: { onEvent: vi.fn(), onSettings: vi.fn(), onStatus: vi.fn(), onTurnEnd: vi.fn(), onExit: vi.fn() },
    delegateJobs: { callTool: dispatchLegacy } as unknown as NonNullable<AppToolContext['init']['delegateJobs']>,
    capabilities: session, sessionSend: vi.fn(async () => ({ ok: false as const, error: 'offline' })) } };
  const bad = vi.fn(() => { throw Error('broken binding'); });
  const broken = createAppTools({ agentTools: (_, s) => { lifetime = s; return bad(); } });
  expect(() => broken.register(ctx)).toThrow(/broken binding/);
  expect(lifetime?.aborted).toBe(true);
  const invalid = createAppTools({ agentTools: () => ({ scope: { ...scope, accountId: 'other' }, ports, permitLegacy: () => false, nativeAgentsDisabled: () => true }) });
  expect(() => invalid.register(ctx)).toThrow();
  const untouched = broken.register({ ...ctx, engine: 'claude' });
  untouched();
  expect(bad).toHaveBeenCalledTimes(1);
  const defaults = createAppTools({});
  currentHost = defaults;
  const off = defaults.register(ctx);
  try {
    const idle = await defaults.resources.resolve(testResourceRequest({ sessionId, cwd, accountId, type: engine, kind: 'chat', ephemeral: false, unattended: false }));
    expect(idle.resources.cosyeeTools.some(t => agentNames.some(name => name === t.name))).toBe(false);
    await expect(defaults.callTool({ sessionId, name: 'AgentStart', args: {}, toolUseId: 'no-binding' })).rejects.toBeDefined();
  } finally { off(); currentHost = tools; }
  nativeSafe = false;
  expect(() => tools.register(ctx)).toThrow(/isolation/);
  expect(lifetime?.aborted).toBe(true);
  nativeSafe = true;
  const release = tools.register(ctx);
  const call = (name: string, args: Record<string, unknown> = {}, subagent = false) =>
    tools.callTool({ sessionId, name, args, subagent, toolUseId: 'use-' + name });
  try {
    const r = await tools.resources.resolve(testResourceRequest({ sessionId, cwd, accountId, type: engine, kind: 'chat', ephemeral: false, unattended: false }));
    expect(r.resources.cosyeeTools.map(t => t.name)).toEqual(expect.arrayContaining([...agentNames, 'session_send']));
    const input = { description: 'test', message: 'task' };
    const main = { sessionId, cwd, accountId, type: engine, kind: 'chat', ephemeral: false } as const;
    const quiet = await tools.resources.resolve(testResourceRequest({ ...main, unattended: true }));
    expect(quiet.resources.cosyeeTools.filter(t => agentNames.some(name => name === t.name))).toEqual([]);
    await expect(call('AgentList')).rejects.toThrow('工具未获授权');
    await tools.resources.resolve(testResourceRequest({ ...main, unattended: false }));
    for (const [name, args] of [['AgentList', {}], ['AgentStart', input], ['AgentAppend', { sessionId: 'D', message: 'more' }],
      ['AgentCancel', { sessionId: 'D' }], ['AgentResult', { resultId: 'R' }]] as const)
      expect((await call(name, args)).isError, name).not.toBe(true);
    const read = ports.read;
    ports.read = async (...args) => { const page = await read(...args); allowed = false; return page; };
    const denied = await call('AgentResult', { resultId: 'late' });
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied)).not.toContain('fixture');
    ports.read = read;
    allowed = true;
    const legacy = { session_id: 'D', message: 'legacy', mode: 'queue' };
    await call('session_send', legacy);
    expect(ctx.init.sessionSend).toHaveBeenCalledWith(sessionId, legacy);
    nativeSafe = false;
    await expect(call('AgentStart', input)).rejects.toBeDefined();
    await expect(call('session_send', legacy)).rejects.toBeDefined();
    nativeSafe = true;
    access.cwd = cwd + '-other';
    await expect(call('AgentList')).rejects.toBeDefined();
    access.cwd = cwd;
    ctx.deny = () => ['mcp__cosyee__AgentStart'];
    await expect(call('AgentStart', input)).rejects.toBeDefined();
    ctx.deny = () => [];
    allowed = false;
    await expect(call('session_send', legacy)).rejects.toBeDefined();
    expect(ctx.init.sessionSend).toHaveBeenCalledTimes(1);
    for (const name of ['delegate', 'delegate_send', 'delegate_stop', 'delegate_result', 'delegate_agents']) {
      await expect(call(name)).rejects.toBeDefined();
    }
    expect(dispatchLegacy).not.toHaveBeenCalled();
    expect((await call('AgentStart', input)).isError).toBe(true);
    allowed = true;
    await expect(call('AgentStart', input, true)).rejects.toBeDefined();
    access.revision = 'v2';
    await expect(call('AgentList')).rejects.toBeDefined();
    access.revision = 'v1';
    plan = true;
    ctx.init.config.permissionMode = 'plan';
    await expect(call('AgentStart', input)).rejects.toBeDefined();
    expect(start).toHaveBeenCalledTimes(1);
    release();
    expect(lifetime?.aborted).toBe(true);
    await expect(call('AgentList')).rejects.toBeDefined();
    const unregister = tools.register(ctx);
    release();
    expect(lifetime?.aborted).toBe(false);
    unregister();
    expect(lifetime?.aborted).toBe(true);
  } finally { release(); caps.close(); await runtime.dispose(); }
});
