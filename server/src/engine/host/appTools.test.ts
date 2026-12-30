import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createDecisionHost } from './decisions.js';
import { notesPrompt, RECORD_NOTE_TOOL } from '../../notes/index.js';
import { ORGANIZE_DECISION_TOOL, RECORD_DECISION_TOOL } from '../../delegate/mcp.js';
import { DecisionStore } from '../../claude/decisionStore.js';
import { VaultCardStore } from '../../vault/cards.js';
import { resolveSecretRequest } from '../../vault/mcp.js';
import type { HostServices, ResourceRequest } from '../contract.js';
import { testDriverStart, testResourceRequest } from '../testing/specFixture.js';
import { inventory, policy, sdkRequest } from '../adapters/claude/resources.js';
import { defaultCosyeeTools } from '../resources/catalog.js';
import { definitions } from './appResources.js';
import { createAppTools, type AppToolContext, type AppToolOptions } from './appTools.js';
import { createLocalDualRuntime } from './assemble.js';
import { CapabilityService } from '../../capabilities/service.js';
import { AGENT_HOST_TOOL_NAMES, DELEGATE_HOST_TOOL_NAMES } from '../tools/registry.js';

function fixture(engine: AppToolContext['engine'] = 'codex', options?: AppToolOptions) {
  const cwd = mkdtempSync(join(tmpdir(), 'cosyee-host-'));
  const dir = join(cwd, 'account');
  mkdirSync(dir);
  const sessionId = 'synthetic';
  const c: AppToolContext = { engine, accountId: 'a', onNativeId: vi.fn(), init: {
    sessionId, cwd, isNew: true, account: { id: 'a', dir }, config: { model: 'test', effort: 'medium', permissionMode: 'auto' },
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
  for (const name of ['Skill', 'AskUserQuestion']) {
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

it.each(['claude', 'codex', 'pi', 'agy'] as const)('%s 不登记计划工具或注入计划指令', async engine => {
  const { r, resources, off } = fixture(engine);
  const result = await resources.resolve(r);
  expect(result.systemPrompt).not.toMatch(/EnterPlanMode|ExitPlanMode/);
  expect(result.resources.cosyeeTools.map(t => t.name).filter(name => /^(Enter|Exit)PlanMode$/.test(name))).toEqual([]);
  off();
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
  expect(send).not.toHaveBeenCalled();
  await expect(call('session_send')).rejects.toThrow('fixture failure');
  expect(send).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledWith('synthetic', {});
});

it.each(['claude', 'codex', 'pi'] as const)('%s 普通 deny 为空时，纪要能力偏好同步控制登记、推荐和私有位置', async engine => {
  const f = fixture(engine);
  const { init } = f.c;
  const { cwd, sessionId } = init;
  const store = init.decisionStore!;
  const service = new CapabilityService({ state: join(cwd, 'state') });
  try {
    f.c.deny = () => [];
    init.config.permissionMode = 'auto';
    init.decisions = createDecisionHost({ store });
    const session = service.open({
      current: () => ({ engine, account: 'a', session: sessionId, project: cwd, environment: 'local' }),
      allowed: () => true, active: () => true, native: () => [], home: f.dir, modes: () => ({}),
      status: () => f.inspect(sessionId),
    });
    init.capabilities = session;
    const name = 'record_decision';
    const prepare = vi.spyOn(store.notes, 'prepare');
    const initial = await f.resources.resolve(f.r);
    const path = store.filePath(sessionId).replaceAll('\\', '/');
    expect(initial.resources.cosyeeTools.some(t => t.name === name)).toBe(true);
    expect(initial.systemPrompt).toContain(path);
    expect(initial.systemPrompt).toContain('record_decision 直接追加');
    const { items, revision } = session.view();
    const id = items.find(item => item.name === name)!.id;
    expect(f.recordAllowed(f.c)).toBe(true);
    session.edit({ id, revision, mode: 'disabled' });
    expect(f.recordAllowed(f.c)).toBe(false);
    prepare.mockClear();
    const blocked = await f.resources.resolve(f.r);
    expect(session.toolMode(name)).toBe('disabled');
    expect(blocked.resources.cosyeeTools.some(t => t.name === name || t.name === 'organize_decision')).toBe(false);
    expect(blocked.systemPrompt).not.toMatch(/record_decision|【纪要】|【本会话纪要】/);
    expect(blocked.systemPrompt).not.toContain(path);
    expect(prepare).not.toHaveBeenCalled();
    // SDK 先核登记；Codex 先经过 CapabilitySession 的实时授权。
    const denied = f.call(name, { text: '不可写入' });
    if (engine === 'claude') await expect(denied).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    else await expect(denied).rejects.toThrow('工具未获授权');
    expect(store.list(sessionId)).toEqual([]);
    session.edit({ id, revision: session.currentRevision(), mode: 'resident' });
    const restored = await f.resources.resolve(f.r);
    expect(restored.resources.cosyeeTools.some(t => t.name === name)).toBe(true);
    expect(f.recordAllowed(f.c)).toBe(true);
    expect(restored.systemPrompt).toContain(path);
    expect(restored.systemPrompt).toContain('record_decision 直接追加');
    const organize = 'organize_decision';
    expect(restored.resources.cosyeeTools.some(t => t.name === organize)).toBe(true);
    if (engine === 'pi') {
      expect(session.toolMode(organize)).toBe('deferred');
      const found = await session.search({ query: '整理纪要' });
      expect(session.activations(found.hits)).toContain('mcp__cosyee__organize_decision');
    }
    const organizeId = session.view().items.find(item => item.name === organize)!.id;
    session.edit({ id: organizeId, revision: session.currentRevision(), mode: 'disabled' });
    await expect(f.call(organize, { action: 'read' })).rejects.toThrow();
    const appendOnly = await f.resources.resolve(f.r);
    expect(appendOnly.resources.cosyeeTools.some(t => t.name === organize)).toBe(false);
    expect(await f.call(name, { text: '字'.repeat(2001) })).toMatchObject({ content: [{ text: '已记录，继续' }] });
  } finally { f.off(); service.close(); }
});

it.each(['store', 'host'])('%s 追加的尾行不被当成标题吞掉，回执、广播和重开后列表一致', async branch => {
  const { c, r, resources, call, off } = fixture();
  const store = c.init.decisionStore!;
  const onChange = vi.fn();
  if (branch === 'host') c.init.decisions = createDecisionHost({ store, onChange });
  else c.init.hooks.onDecisions = onChange;
  try {
    await resources.resolve(r);
    const facts = ['用户选择 SQLite', '\\#123 已确认无需迁移', '暂缓发布：'];
    for (const text of ['- 用户选择 SQLite', '- #123 已确认无需迁移', '- 暂缓发布：']) {
      expect(await call('record_decision', { text })).toMatchObject({ content: [{ text: '已记录，继续' }] });
    }
    const items = new DecisionStore(c.init.cwd).list(c.init.sessionId);
    expect(items.map(item => item.text)).toEqual(facts);
    expect(onChange).toHaveBeenCalledTimes(3);
    expect(onChange.mock.calls[2]![branch === 'host' ? 1 : 0]).toEqual(facts.map(text => expect.objectContaining({ text })));
  } finally { off(); }
});

it.each(['store', 'host'])('%s 与 MCP 共用仅追加声明，拒绝覆盖、子代理和登记后撤权', async branch => {
  const { c, r, resources, call, callTool } = fixture();
  const store = c.init.decisionStore!;
  const onChange = vi.fn();
  if (branch === 'host') c.init.decisions = createDecisionHost({ store, onChange });
  else c.init.hooks.onDecisions = onChange;
  const resolved = await resources.resolve(r);
  const name = 'record_decision';
  const tool = resolved.resources.cosyeeTools.find(t => t.name === name)!;
  expect(tool).toMatchObject(RECORD_NOTE_TOOL);
  expect(defaultCosyeeTools(r).find(t => t.name === name)).toMatchObject(RECORD_NOTE_TOOL);
  expect(RECORD_DECISION_TOOL).toEqual({ ...RECORD_NOTE_TOOL, _meta: { 'anthropic/alwaysLoad': true } });
  expect(tool.inputSchema).toMatchObject({ required: ['text'], additionalProperties: false });
  expect(Object.keys(tool.inputSchema.properties as object)).toEqual(['text']);
  expect(tool.description).toContain('一句简短的自然语言');
  expect(tool.description).not.toContain('整理');
  expect(resolved.resources.cosyeeTools.some(t => t.name === 'organize_decision')).toBe(branch === 'host');
  expect(resolved.systemPrompt).not.toContain('直接编辑 notes.md');
  expect(await call(name, { text: '原决定\n改用新方案，取代原决定' })).toMatchObject({ isError: true });
  for (const text of ['原决定', '改用新方案，取代原决定']) {
    expect(await call(name, { text })).toMatchObject({ content: [{ text: '已记录，继续' }] });
  }
  for (const args of [{ all: '' }, { all: '覆盖', text: '新增' }, { text: '新增', other: true }]) {
    expect(await call(name, args)).toMatchObject({ isError: true, content: [{ text: '仅支持用 text 追加新记录，不支持替换旧内容。' }] });
  }
  const sessionId = c.init.sessionId;
  expect(await callTool({ name, sessionId, args: { text: '越权' }, subagent: true })).toMatchObject({ isError: true });
  await expect(call(name, { text: '冒用', sessionId: 'other' })).resolves.toMatchObject({ isError: true });
  let reads = 0;
  await expect(callTool({ name, args: { text: '换绑' }, get sessionId() { return ++reads === 1 ? sessionId : 'other'; } }))
    .rejects.toMatchObject({ code: 'SESSION_CLOSED' });
  expect(store.list('other')).toEqual([]);
  c.deny = () => ['mcp__cosyee__record_decision'];
  await expect(call(name, { text: '已撤权' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(store.list(sessionId).map(item => item.text)).toEqual(['原决定', '改用新方案，取代原决定']);
  expect(onChange).toHaveBeenCalledTimes(2);
});

it('主会话按需读取和整理纪要，每次调用复核追加和整理权限', async () => {
  const { c, r, resources, call, off } = fixture();
  const store = c.init.decisionStore!;
  c.init.decisions = createDecisionHost({ store });
  const name = 'organize_decision';
  try {
    const resolved = await resources.resolve(r);
    expect(resolved.resources.cosyeeTools.find(t => t.name === name)).toMatchObject(ORGANIZE_DECISION_TOOL);
    expect(defaultCosyeeTools(r).find(t => t.name === name)).toMatchObject(ORGANIZE_DECISION_TOOL);
    expect(ORGANIZE_DECISION_TOOL).not.toHaveProperty('_meta');
    expect(ORGANIZE_DECISION_TOOL.description).not.toMatch(/2000|编号|详情引用/);
    expect(resolved.systemPrompt).not.toContain(name);
    await call('record_decision', { text: '旧决定' });
    expect(await call(name, { action: 'read' })).toMatchObject({ content: [{ text: expect.stringContaining('旧决定') }] });
    expect(await call(name, { action: 'organize' })).toMatchObject({ isError: true });
    for (const denied of ['mcp_cosyee_organize_decision', 'record_decision']) {
      c.deny = () => [denied];
      await expect(call(name, { action: 'organize', text: '拒绝' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    }
    c.deny = () => [];
    expect(await call(name, { action: 'organize', text: '新决定' })).toMatchObject({ content: [{ text: '已整理，继续' }] });
    expect(store.list(c.init.sessionId)[0]?.text).toBe('新决定');
  } finally { off(); }
});

it('主会话使用实际纪要目录，无参申请压缩，拒绝旧参数且不登记', async () => {
  const { c, r, resources, call } = fixture();
  const store = c.init.decisionStore!;
  const onChange = vi.fn(), request = vi.fn();
  c.init.decisions = createDecisionHost({ store, onChange });
  c.requestCompaction = request;
  const resolved = await resources.resolve(r);
  const dir = join(r.cwd, '.cosyee', 'notes', 'synthetic');
  expect(resolved.systemPrompt).toContain(notesPrompt(dir).replace('record_decision', 'mcp__cosyee__record_decision'));
  expect(resolved.systemPrompt).not.toContain('record_decision(all');
  const path = join(dir, 'notes.md').replaceAll('\\', '/');
  expect(resolved.systemPrompt.endsWith(path)).toBe(true);
  expect(resolved.systemPrompt.split(path)).toHaveLength(2);
  const tool = resolved.resources.cosyeeTools.find(t => t.name === 'record_decision')!;
  expect(Object.keys(tool.inputSchema.properties as object)).toEqual(['text']);
  expect(await call('record_decision', { text: '主会话' })).toMatchObject({ content: [{ text: '已记录，继续' }] });
  expect((await call('record_decision', { all: '改写' })).isError).toBe(true);
  expect(onChange).toHaveBeenCalledOnce();
  const accepted = { content: [{ text: '压缩请求已受理，将在安全点压缩。请结束本轮。' }] };
  expect(await call('request_compaction')).toMatchObject(accepted);
  const schema = { type: 'object', properties: {}, additionalProperties: false };
  for (const tools of [resolved.resources.cosyeeTools, defaultCosyeeTools(r)]) {
    expect(tools.find(t => t.name === 'request_compaction')?.inputSchema).toEqual(schema);
  }
  expect(await call('request_compaction', { focus: '下一步' })).toMatchObject({ isError: true });
  expect(request.mock.calls).toEqual([[]]);
  request.mockReturnValueOnce('请先结束后台命令');
  expect(await call('request_compaction')).toMatchObject({ isError: true, content: [{ text: '请先结束后台命令' }] });
  expect(await call('request_compaction')).toMatchObject(accepted);
  expect((await resources.resolve(testResourceRequest({ ...r, ephemeral: true }))).systemPrompt).not.toContain('notes.md');
});

it('keeps decisions and compaction on the main thread and routes delegate calls', async () => {
  const { c, r, resources, call, callTool } = fixture();
  const request = vi.fn();
  c.init.decisions = createDecisionHost({ store: c.init.decisionStore!, onChange: () => c.init.hooks.onDecisions?.([]) });
  c.requestCompaction = request;
  const job = vi.fn(async () => ({ content: [] }));
  c.init.delegateJobs = { callTool: job } as unknown as typeof c.init.delegateJobs;
  await resources.resolve(r);
  for (const name of ['record_decision', 'organize_decision', 'request_compaction']) {
    expect((await callTool({ sessionId: 'synthetic', subagent: true, name, args: { text: 'ignore' } })).isError).toBe(true);
  }
  expect(request).not.toHaveBeenCalled();
  await call('record_decision', { text: 'offline decision' });
  expect(c.init.hooks.onDecisions).toHaveBeenCalledOnce();
  await call('request_compaction');
  expect(request.mock.calls).toEqual([[]]);
  await call('delegate_agents');
  expect(job).toHaveBeenCalledWith('delegate_agents', {}, expect.objectContaining({ cwd: c.init.cwd }), '', expect.any(AbortSignal));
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

it('checks live denial for a known SDK definition and never retries on a tool error', async () => {
  const activity = vi.fn();
  const f = fixture('claude', { activity });
  const { run, sessionId } = await sdk(f);
  f.c.deny = () => ['session_send'];
  expect(f.inspect(sessionId)?.tools.find(t => t.name === 'session_send')).toMatchObject({ enabled: false, mode: 'disabled' });
  expect(await run('session_send', {}, 'a')).toHaveProperty('error');
  expect(f.c.init.sessionSend).not.toHaveBeenCalled();
  f.c.deny = () => [];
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

it.each(['codex', 'claude'] as const)('blocks disabled hosted writes in %s before side effects', async engine => {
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
  f.c.deny = () => ['session_send', 'vault_save'];
  await rejectBoth();
  f.c.deny = () => [];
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

it('revokes active SDK calls on policy change before a driver refresh or restore', async () => {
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
  f.c.deny = () => ['session_send'];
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

it.each(['codex', 'pi'] as const)('isolates static agent names and enforces live permissions and disposal on the %s host', async engine => {
  const cwd = mkdtempSync(join(tmpdir(), 'cosyee-agent-host-'));
  const sessionId = 'S', accountId = 'A';
  let allowDelegate = true;
  let tools!: ReturnType<typeof createAppTools>;
  const runtime = createLocalDualRuntime({
    database: join(cwd, 'registry.sqlite'),
    accounts: { listAsync: vi.fn(), dirFor: vi.fn(), activeId: vi.fn(), subagentClaudeId: vi.fn(), sessionAccountState: vi.fn(), resolveApi: vi.fn() },
    codexAccounts: { list: vi.fn(), accountFor: vi.fn() },
    createAppTools: options => (tools = createAppTools(options)),
  });
  const caps = new CapabilityService({ state: join(cwd, 'state') });
  const session = caps.open({ current: () => ({ engine, account: accountId, session: sessionId, project: cwd, environment: 'local' }),
    allowed: (_, name) => allowDelegate || !name.includes('delegate'), active: () => true, native: () => [],
    home: cwd, modes: () => ({}), status: () => tools.inspect(sessionId) });
  const dispatchDelegate = vi.fn(async () => ({ content: [] }));
  const ctx: AppToolContext = { engine, accountId, onNativeId: vi.fn(), intent: vi.fn(), init: { sessionId, cwd, isNew: true,
    account: { id: accountId, dir: cwd }, config: { model: 'm', effort: 'medium', permissionMode: 'auto' },
    hooks: { onEvent: vi.fn(), onSettings: vi.fn(), onStatus: vi.fn(), onTurnEnd: vi.fn(), onExit: vi.fn() },
    delegateJobs: { callTool: dispatchDelegate } as unknown as NonNullable<AppToolContext['init']['delegateJobs']>,
    capabilities: session, sessionSend: vi.fn(async () => ({ ok: false as const, error: 'offline' })) } };
  const release = tools.register(ctx);
  const call = (name: string, args: Record<string, unknown> = {}, subagent = false) =>
    tools.callTool({ sessionId, name, args, subagent, toolUseId: 'use-' + name });
  try {
    const r = await tools.resources.resolve(testResourceRequest({ sessionId, cwd, accountId, type: engine, kind: 'chat', ephemeral: false, unattended: false }));
    const names = r.resources.cosyeeTools.map(t => t.name);
    expect(names).toEqual(expect.arrayContaining([...DELEGATE_HOST_TOOL_NAMES, 'session_send', 'confirm_intent']));
    for (const name of AGENT_HOST_TOOL_NAMES) {
      expect(names).not.toContain(name);
      await expect(call(name)).rejects.toThrow('工具未获授权');
    }
    const main = { sessionId, cwd, accountId, type: engine, kind: 'chat', ephemeral: false } as const;
    const quiet = await tools.resources.resolve(testResourceRequest({ ...main, unattended: true }));
    expect(quiet.resources.cosyeeTools.filter(t => AGENT_HOST_TOOL_NAMES.some(name => name === t.name))).toEqual([]);
    expect(quiet.resources.cosyeeTools.map(t => t.name)).not.toContain('confirm_intent');
    await expect(call('AgentList')).rejects.toThrow('工具未获授权');
    await tools.resources.resolve(testResourceRequest({ ...main, unattended: false }));
    expect((await call('confirm_intent', { understanding: 'test' }, true)).isError).toBe(true);
    expect(ctx.intent).not.toHaveBeenCalled();
    const legacy = { session_id: 'D', message: 'legacy', mode: 'queue' };
    await call('session_send', legacy);
    expect(ctx.init.sessionSend).toHaveBeenCalledWith(sessionId, legacy);
    ctx.deny = () => ['mcp__cosyee__session_send'];
    await expect(call('session_send', legacy)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    ctx.deny = () => [];
    allowDelegate = false;
    for (const name of DELEGATE_HOST_TOOL_NAMES) {
      await expect(call(name)).rejects.toThrow('工具未获授权');
    }
    expect(dispatchDelegate).not.toHaveBeenCalled();
    expect(ctx.init.sessionSend).toHaveBeenCalledTimes(1);
    release();
    await expect(call('session_send', legacy)).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    const unregister = tools.register(ctx);
    release();
    try { await tools.resources.resolve(testResourceRequest({ ...main, unattended: false })); }
    finally { unregister(); }
    await expect(call('session_send', legacy)).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
  } finally { release(); caps.close(); await runtime.dispose(); }
});
