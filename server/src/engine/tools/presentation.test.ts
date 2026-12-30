import { describe, expect, it } from 'vitest';
import type { ContextUsage, EngineToolSnapshot, EngineToolStatus } from '@cosyee/shared';
import { buildToolCatalog, engineToolLoad } from '../kit/catalog.js';
import { claudeSdk } from './hosted.js';
import { presentHostTools, presentSessionPolicy } from './presentation.js';

const prefix = 'mcp__cosyee__';
const entry = (name: string, patch: Partial<EngineToolStatus> = {}): EngineToolStatus => ({
  id: prefix + name, name, source: 'cosyee', category: 'other', permission: 'read', description: 'do not send',
  enabled: true, registered: true, mode: 'deferred', visible: false, ...patch,
});
const usage = () => ({ tools: ['read'], toolTokensKnown: true }) as ContextUsage;
const native: EngineToolSnapshot['driver'] = {
  registration: 'native', discovery: 'native', visibility: 'reported', update: 'active-set', callId: 'required',
};

it('marks only the profile differences without changing saved switches or inventing driver capability', () => {
  const state = usage(), id = prefix + 'record_decision';
  state.disabledTools = ['NotebookEdit', 'CronCreate', id];
  presentHostTools(state, { driver: claudeSdk, tools: [entry('record_decision')], running: [] });
  presentSessionPolicy(state, ['NotebookEdit', 'LSP']);
  expect(state.disabledTools).toEqual(['NotebookEdit', 'CronCreate', id]);
  expect(state.toolCatalog?.NotebookEdit?.sessionDisabled).toBeUndefined();
  expect(state.toolCatalog?.CronCreate).toEqual({ sessionDisabled: false });
  expect(state.toolCatalog?.LSP).toEqual({ sessionDisabled: true });
  expect(state.tools).toContain('LSP');
  expect(state.toolCatalog?.[id]).toMatchObject({ sessionDisabled: false, runtime: { enabled: true } });
});

it('only reports loaded state after native activation and transmits no private activity details', () => {
  const state = usage();
  const vault = entry('vault_get');
  const other = entry('vault_search', { visible: true });
  state.runningTools = ['vault_search'];
  const snap: EngineToolSnapshot = {
    driver: native, tools: [vault, other],
    running: [{ started: true, phase: 'running', toolId: other.id, callId: 'private', source: 'cosyee' }],
  };
  presentHostTools(state, snap);
  expect(state.tools).toEqual(['read', vault.id, other.id]);
  expect(state.toolLoad?.[vault.id]).toEqual({ load: 'deferred' });
  expect(state.toolLoad?.[other.id]).toEqual({ load: 'deferred', loaded: true });
  expect(state.toolCatalog?.[vault.id]).toMatchObject({ active: false, runtime: { registered: true, visible: false } });
  expect(state.runningTools).toEqual([other.id]);
  expect(state.toolTokensKnown).toBe(false);
  expect(JSON.stringify(state)).not.toMatch(/private|do not send/);
  other.visible = false;
  expect(state.toolCatalog?.[other.id]?.runtime?.visible).toBe(true);
});

it('does not infer SDK visibility from an inherited catalog or another session', () => {
  const a = usage(), b = usage();
  const tool = entry('delegate_agents', { registered: null, visible: null });
  const snap = { driver: claudeSdk, tools: [tool], running: [] };
  a.toolLoad = { [tool.id]: { load: 'resident', source: 'cache' } };
  b.toolLoad = { [tool.id]: { load: 'deferred', loaded: true, source: 'session' } };
  presentHostTools(a, snap);
  presentHostTools(b, snap);
  expect(a.toolLoad[tool.id]).toEqual({ load: 'unknown' });
  expect(b.toolLoad[tool.id]).toMatchObject({ load: 'deferred', loaded: true });
  expect(a.toolCatalog?.[tool.id]?.runtime).toMatchObject({ registered: null, visible: null });
});

it('does not report a withheld tool as loaded', () => {
  const state = usage();
  const missing = entry('vault_get', { registered: false, mode: 'disabled', enabled: false });
  const off = entry('record_decision', { mode: 'disabled', enabled: false });
  state.disabledTools = [off.id];
  presentHostTools(state, { driver: native, tools: [off, missing], running: [], withheld: [missing.id] });
  expect(state.disabledTools).toEqual([off.id]);
  expect(state.toolLoad?.[missing.id]).toEqual({ load: 'unknown' });
  expect(state.toolCatalog?.[missing.id]?.runtime?.withheld).toBe(true);
  expect(state.toolCatalog?.[off.id]?.runtime).toMatchObject({ enabled: false, registered: true, visible: false });
});

it('normalizes only hosted aliases and keeps a single running indicator across protocol shapes', () => {
  const state = usage();
  const tool = entry('vault_search', { registered: null, visible: null });
  const other = 'mcp__another__vault_search';
  state.tools = ['vault_search', tool.id, 'read', other, 'mcp_cosyee_vault_search'];
  state.runningTools = ['vault_search', other];
  state.toolCatalog = { vault_search: { source: 'mcp:cosyee', description: 'short label', active: true } };
  state.toolLoad = { vault_search: { load: 'deferred', source: 'session' } };
  const running = [{ started: true, phase: 'running' as const, callId: 'one', toolId: tool.id, source: tool.source }];
  presentHostTools(state, { driver: claudeSdk, tools: [tool], running });
  expect(state.tools).toEqual([tool.id, 'read', other]);
  expect(state.runningTools).toEqual([tool.id, other]);
  expect(state.toolCatalog[tool.id]?.description).toBe('short label');
  expect(state.toolCatalog[tool.id]?.active).toBeUndefined();
  expect(state.toolCatalog.vault_search).toBeUndefined();
  expect(state.toolLoad[tool.id]?.source).toBe('session');
  expect(state.toolLoad.vault_search).toBeUndefined();
});

it('preserves the saved off switch and normalizes only the managed names in an old response', () => {
  const state = usage(), off = entry('record_decision', { mode: 'disabled', enabled: false });
  state.disabledTools = ['record_decision', off.id, 'mcp__other__record_decision'];
  state.runningTools = ['record_decision', off.id];
  state.toolTokens = [{ name: off.id, tokens: 55, estimated: true }];
  presentHostTools(state, { driver: native, tools: [off], running: [] });
  expect(state.disabledTools).toEqual([off.id, 'mcp__other__record_decision']);
  expect(state.runningTools).toEqual([off.id]);
  expect(state.tools).not.toContain(off.id);
  expect(state.toolTokensKnown).toBe(false);
});

describe('引擎加载策略', () => {
  const aux = 'mcp__cosyee__delegate_agents';
  it('旧进程和保存的开关不能重新发布已退役工具', () => {
    const names = ['EnterPlanMode', 'mcp__cosyee__ExitPlanMode', 'exit_plan_mode'];
    expect(engineToolLoad('pi', names)).toEqual({});
    const catalog = buildToolCatalog({ engine: 'claude', tools: [names[0]], disabledTools: [names[1]], bootTools: [names[2]] });
    for (const id of names) expect(catalog).not.toHaveProperty(id);
  });
  it('Agy 区分常驻核心、按需桥和未收录工具', () => {
    expect(engineToolLoad('agy', ['Skill', aux, 'WebFetch'])).toEqual({
      Skill: { load: 'resident' }, [aux]: { load: 'deferred' }, WebFetch: { load: 'unknown' },
    });
  });
  it('Pi 根据搜索入口和当前激活集区分加载、待发现和兼容回退', () => {
    const classify = (active: string[]) => engineToolLoad('pi', [aux], { active })[aux];
    expect(classify(['tool_search'])).toEqual({ load: 'deferred' });
    expect(classify(['tool_search', aux])).toEqual({ load: 'deferred', loaded: true });
    expect(classify(['read', aux])).toEqual({ load: 'resident' });
  });
  it('Codex 缺少模型策略时不继承 CC 静态表', () => {
    expect(engineToolLoad('codex', ['Skill']).Skill?.load).toBe('unknown');
    expect(engineToolLoad('codex', ['Skill'], { codexMcp: 'deferred' }).Skill).toEqual({ load: 'deferred' });
  });
});
