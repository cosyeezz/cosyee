// 宿主工具从启用清单到处理器的整条接线：参数透传、错误返回、技能目录边界，以及清单里每一项都有处理器。
import { mkdirSync, mkdtempSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { DecisionStore } from '../../claude/decisionStore.js';
import { VaultCardStore } from '../../vault/cards.js';
import { abortSessionSecretWaiters, resolveSecretRequest } from '../../vault/mcp.js';
import { BUILTIN_TYPES } from '../../vault/types.js';
import { fault, type CosyeeToolResult, type ResourceRequest } from '../contract.js';
import { createAppTools, type AppToolContext, type AppToolOptions } from './appTools.js';
import { createDecisionHost } from './decisions.js';
import { testResourceRequest } from '../testing/specFixture.js';
import { AGENT_HOST_TOOL_NAMES } from '../tools/registry.js';

const SID = 'synthetic';
type Init = AppToolContext['init'];
const ok = (text: string) => ({ content: [{ type: 'text' as const, text }] });
const failed = (text: string) => ({ ...ok(text), isError: true });
const textOf = (r: CosyeeToolResult) => r.content[0]?.type === 'text' ? r.content[0].text : '';

function fixture(engine: AppToolContext['engine'] = 'codex', init: Partial<Init> = {}, options?: AppToolOptions, context: Partial<AppToolContext> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'cosyee-handlers-'));
  const cwd = path.join(root, 'project'), dir = path.join(root, 'account');
  mkdirSync(cwd); mkdirSync(dir);
  const c: AppToolContext = { engine, accountId: 'a', onNativeId: vi.fn(), ...context, init: {
    sessionId: SID, cwd, isNew: true, account: { id: 'a', dir }, config: { model: 'test', effort: 'medium', permissionMode: 'auto' },
    hooks: { onEvent: vi.fn(), onSettings: vi.fn(), onStatus: vi.fn(), onTurnEnd: vi.fn(), onExit: vi.fn(), onDecisions: vi.fn() },
    decisionStore: new DecisionStore(root), peerPrompt: () => '', ...init,
  } as Init };
  const r: ResourceRequest = testResourceRequest({ type: engine, accountId: 'a', sessionId: SID, cwd, kind: 'chat', ephemeral: false, unattended: false });
  const tools = createAppTools(options);
  const off = tools.register(c);
  onTestFinished(() => { off(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  const call = (name: string, args: Record<string, unknown> = {}, toolUseId = 'tu-1', signal?: AbortSignal) =>
    tools.callTool({ sessionId: SID, name, args, toolUseId }, { signal });
  return { root, cwd, c, r, call, ...tools };
}

function skill(dir: string, body: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'SKILL.md'), '---\ndescription: 测试\n---\n' + body);
  return dir;
}

function delegates() {
  const callTool = vi.fn(async (..._args: unknown[]): Promise<unknown> => ok('ok'));
  return { callTool, delegateJobs: { callTool } as unknown as Init['delegateJobs'] };
}

function vaultFixture() {
  const dir = mkdtempSync(path.join(tmpdir(), 'cosyee-handlers-vault-'));
  const cards = new VaultCardStore(dir);
  const item = { id: 'v1', title: '登录', tags: ['work'], types: ['login'], note: '备注',
    params: { 'login.username': 'user', 'login.password': { has: true } },
    ui: { source: 'manual', pendingSecrets: ['login.password'] } };
  const listItems = vi.fn(() => [item]);
  const putItem = vi.fn((id: string) => ({ ...item, id }));
  onTestFinished(() => { abortSessionSecretWaiters(SID); cards.flush(); rmSync(dir, { recursive: true, force: true }); });
  const vaultDeps = { cards, currentTurnUserId: () => 'turn-1', vault: {
    listTypes: () => BUILTIN_TYPES, listItems, getItem: (id: string) => id === item.id ? item : null, putItem,
  } } as unknown as Init['vaultDeps'];
  return { cards, item, listItems, putItem, vaultDeps };
}

it('Skill 使用沙箱内的目录，项目外的软链接读不到', async () => {
  const f = fixture();
  const skills = path.join(f.cwd, '.agents', 'skills');
  const inside = skill(path.join(skills, 'inside'), '目录 ${CLAUDE_SKILL_DIR}');
  const outside = skill(path.join(f.root, 'outside'), 'secret');
  const link = path.join(skills, 'linked');
  symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    f.c.init.flagSettings = () => ({ skillOverrides: { inside: 'on', linked: 'on' } });
    const toGuest = (host: string) => '/shared/' + path.relative(f.root, host).replaceAll('\\', '/');
    await f.resources.resolve({ ...f.r, paths: { toGuest, toHost: () => null } });
    const reply = await f.call('Skill', { skill: 'inside' });
    expect(reply).toEqual(ok(`目录 ${toGuest(inside)}`));
    expect(textOf(reply)).not.toContain(f.root.replaceAll('\\', '/'));
    expect(await f.call('Skill', { skill: 'linked' })).toEqual(failed('技能不存在或未启用'));
  } finally {
    if (process.platform === 'win32') rmdirSync(link); else unlinkSync(link);
  }
});

it('Skill 拒绝空名、错误类型、不存在的技能和技能包里的子技能', async () => {
  const f = fixture();
  const plugin = path.join(f.root, 'plugin');
  skill(path.join(plugin, 'skills', 'offices'), 'parent');
  skill(path.join(plugin, 'packs', 'offices', 'xlsx'), 'pack');
  f.c.init.pluginDir = () => plugin;
  f.c.init.flagSettings = () => ({ skillOverrides: { 'cosyee:offices': 'on' } });
  await f.resources.resolve(f.r);
  for (const args of [{}, { skill: '' }, { skill: '  ' }, { skill: 42 }, { skill: 'missing' }, { skill: 'offices:xlsx' }, { skill: 'cosyee:offices:xlsx' }]) {
    expect(await f.call('Skill', args)).toEqual(failed('技能不存在或未启用'));
  }
  expect(textOf(await f.call('Skill', { skill: 'cosyee:offices' }))).toContain('parent');
});

it.each(['claude', 'codex', 'pi', 'agy'] as const)('%s 的五个委派工具原样透传参数、结果和错误', async engine => {
  const { callTool, delegateJobs } = delegates();
  const f = fixture(engine, { delegateJobs });
  await f.resources.resolve(f.r);
  for (const [name, args, reply] of [
    ['AgentStart', { description: '调研', prompt: '看代码', type: 'research' }, JSON.stringify({ session_id: 'dlg_c1', task_id: 'task_1', status: 'accepted' })],
    ['AgentAppend', { session_id: 'dlg_c1', message: '继续', mode: 'queue', task_id: 't1' }, '已追加'],
    ['AgentCancel', { session_id: 'dlg_c1', task_id: 't1' }, '已停止'],
    ['AgentResult', { result_id: 'r1', offset: 10 }, '结果正文'],
    ['AgentList', {}, '可用智能体'],
  ] as const) {
    const ac = new AbortController();
    callTool.mockImplementationOnce(async (...a) => {
      ac.abort();
      expect((a[4] as AbortSignal).aborted).toBe(true);
      return ok(reply);
    });
    await f.call(name, args, 'tu-' + name, ac.signal).catch(() => {});
    expect(callTool).toHaveBeenLastCalledWith(name, args, expect.objectContaining({ cwd: f.cwd }), 'tu-' + name, expect.any(AbortSignal));
    callTool.mockResolvedValueOnce(ok(reply));
    expect(await f.call(name, args, 'ok-' + name)).toEqual(ok(reply));
    callTool.mockResolvedValueOnce(failed('错误-' + name));
    expect(await f.call(name, args, 'bad-' + name)).toEqual(failed('错误-' + name));
  }
});

it('仅接入会话发送时只允许独立启动和普通追加', async () => {
  const sessionSend = vi.fn(async () => ({ ok: false as const, error: 'offline' }));
  const f = fixture('codex', { sessionSend });
  const { cosyeeTools } = (await f.resources.resolve(f.r)).resources;
  expect(cosyeeTools.map(t => t.name).filter(name => AGENT_HOST_TOOL_NAMES.some(n => n === name)).sort())
    .toEqual(['AgentAppend', 'AgentStart']);
  const target = { cwd: f.cwd, account_id: 'a' };
  await f.call('AgentStart', { ...target, mode: 'independent', description: '调研', prompt: '看代码' });
  expect(sessionSend).toHaveBeenCalledWith(SID, { ...target, message: '看代码' });
  const append = { session_id: 'other', message: '继续' };
  await f.call('AgentAppend', append);
  expect(sessionSend).toHaveBeenLastCalledWith(SID, append);
  const start = { description: '调研', prompt: '看代码', type: 'research' };
  for (const args of [start, { ...start, mode: 'delegate' }]) {
    await expect(f.call('AgentStart', args)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  }
  expect(sessionSend).toHaveBeenCalledTimes(2);
});

it('隐私库查找、读取和补填：参数、错误文字与返回内容', async () => {
  const v = vaultFixture();
  const f = fixture('codex', { vaultDeps: v.vaultDeps });
  await f.resources.resolve(f.r);

  expect(JSON.parse(textOf(await f.call('vault_search', { q: '登录' })))).toEqual([
    { id: 'v1', title: '登录', tags: ['work'], types: ['login'], excerpt: '备注' }]);
  expect(v.listItems).toHaveBeenCalledWith({ q: '登录', type: undefined });
  expect(await f.call('vault_search', { q: 123 })).toEqual(failed('备忘录参数格式错误。'));

  expect(JSON.parse(textOf(await f.call('vault_get', { id: 'v1' })))).toEqual({
    title: '登录', tags: ['work'], types: ['login'], note: '备注', params: v.item.params });
  expect(await f.call('vault_get', { id: 'missing' })).toEqual(failed('条目不存在。'));

  expect(await f.call('vault_request_secret', { id: 'v1', keys: ['login.username'] })).toEqual(failed('只能请求该条目的敏感参数键。'));
  const pending = f.call('vault_request_secret', { id: 'v1', keys: ['login.password'] });
  const waiting = () => v.cards.list(SID).find(c => c.kind === 'secret' && c.state === 'pending');
  await vi.waitFor(() => expect(waiting()).toBeTruthy());
  expect(waiting()).toMatchObject({ itemId: 'v1', keys: ['login.password'], turnUserId: 'turn-1' });
  expect(await resolveSecretRequest(waiting()!.id, { 'login.password': 'pw-value' })).toEqual({ ok: true });
  const done = await pending;
  expect(JSON.parse(textOf(done))).toEqual({ ok: true });
  expect(JSON.stringify(done)).not.toContain('pw-value');
  expect(v.putItem).toHaveBeenLastCalledWith('v1', {}, { secrets: { 'login.password': 'pw-value' } });
});

it('没有接入隐私库和委派服务时不提供对应工具，直接调用也被拒绝', async () => {
  const f = fixture();
  const names = (await f.resources.resolve(f.r)).resources.cosyeeTools.map(t => t.name);
  for (const name of [...AGENT_HOST_TOOL_NAMES, 'vault_search', 'vault_get', 'vault_save', 'vault_request_secret']) {
    expect(names).not.toContain(name);
    await expect(f.call(name)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  }
});

// 这三个由各引擎适配器自己处理成公开请求，不经过宿主处理器
const driverOwned = ['AskUserQuestion'];

it.each(['claude', 'codex', 'pi', 'agy'] as const)('%s 清单里的每个工具都有处理器', async engine => {
  const v = vaultFixture();
  const f = fixture(engine, { ...delegates(), vaultDeps: v.vaultDeps,
    sessionSend: async () => ({ ok: false, error: '测试' }),
    decisions: createDecisionHost({ store: new DecisionStore(mkTemp()) }) as Init['decisions'] },
  { recall: async () => ok('回查') }, { requestCompaction: vi.fn() });
  const names = (await f.resources.resolve(f.r)).resources.cosyeeTools.map(t => t.name);
  for (const name of [...AGENT_HOST_TOOL_NAMES,
    'record_decision', 'organize_decision', 'request_compaction', 'vault_save', 'vault_search', 'vault_get', 'vault_request_secret',
    'tool_result_search', ...(engine === 'claude' ? [] : ['Skill'])]) {
    expect(names).toContain(name);
  }
  for (const name of names) {
    const args = name === 'AgentAppend' ? { session_id: 'other', message: '继续' } : {};
    const outcome = await f.call(name, args, 'each-' + name).then(() => 'handled', (e: Error) => e.message);
    if (driverOwned.includes(name)) expect(outcome, name).toBe('未提供此宿主工具');
    else expect(outcome, `缺少 ${name} 的处理器`).not.toMatch(/未提供此宿主工具|工具未启用/);
  }
});

function mkTemp() {
  const dir = mkdtempSync(path.join(tmpdir(), 'cosyee-handlers-notes-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

it('处理器意外出错时日志只记工具名和原因，正常拒绝和取消不记', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  const { callTool, delegateJobs } = delegates();
  const f = fixture('codex', { delegateJobs });
  await f.resources.resolve(f.r);
  callTool.mockRejectedValueOnce(new Error('连接断开'));
  const args = { type: 'research', description: '调研', prompt: '私密内容' };
  await expect(f.call('AgentStart', args)).rejects.toThrow('连接断开');
  expect(warn.mock.calls).toEqual([['[engine] 宿主工具执行出错', 'AgentStart', '连接断开']]);

  callTool.mockRejectedValueOnce(fault('UNSUPPORTED', '不支持'));
  await expect(f.call('AgentStart', args)).rejects.toThrow('不支持');
  const ac = new AbortController();
  callTool.mockImplementationOnce(async () => { ac.abort(); throw new Error('aborted'); });
  await expect(f.call('AgentStart', args, 'tu', ac.signal)).rejects.toThrow();
  expect(warn).toHaveBeenCalledTimes(1);
});
