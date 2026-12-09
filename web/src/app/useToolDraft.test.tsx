// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  DEFAULT_SUBAGENTS,
  type ContextUsage,
  type SubagentAccountOption,
  type SubagentConfig,
  type SubagentRoute,
  type SubagentState,
} from '@cosyee/shared';
import { api } from '../core/api';
import { sameSubagentConfig, useToolDraft, type ToolDraftBase, type ToolDraftOptions } from './useToolDraft';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement;

const sampleAccounts: SubagentAccountOption[] = [
  { backend: 'claude', id: 'default', label: 'cosyeey', group: 'claude' },
  { backend: 'agy', id: 'agy-1', label: 'alex@example.com', group: 'agy' },
];
const claudeRoute: SubagentRoute = { backend: 'claude', group: 'claude', model: null, effort: null };

const mkCfg = (over: Partial<SubagentConfig> = {}): SubagentConfig => ({
  ...DEFAULT_SUBAGENTS,
  ...over,
});

const mkState = (over: Partial<SubagentState> = {}): SubagentState => ({
  config: mkCfg(),
  effective: 'native',
  accounts: sampleAccounts,
  routeFallbacks: {},
  disabledAgents: { native: [], delegate: [] },
  ...over,
});

const mkUsage = (over: Partial<ContextUsage> = {}): ContextUsage => ({
  usedTokens: 10000,
  totalTokens: 200000,
  percent: 5,
  categories: [],
  deferred: [],
  mcpTools: [],
  agents: [],
  skills: [],
  mcpServers: [],
  disabledTools: [],
  disabledAgents: { native: [], delegate: [] },
  untilAutocompact: 150000,
  at: 1,
  ...over,
});

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root?.unmount());
  host.remove();
  vi.restoreAllMocks();
});

function mountDraft(initialBase: ToolDraftBase, initialOpts: ToolDraftOptions = {}) {
  let current!: ReturnType<typeof useToolDraft>;
  function Harness({ base, opts }: { base: ToolDraftBase; opts: ToolDraftOptions }) {
    current = useToolDraft(base, opts);
    return null;
  }
  act(() => root!.render(<Harness base={initialBase} opts={initialOpts} />));
  return {
    get: () => current,
    rerender: (nextBase: ToolDraftBase, nextOpts: ToolDraftOptions = initialOpts) =>
      act(() => root!.render(<Harness base={nextBase} opts={nextOpts} />)),
  };
}

describe('useToolDraft', () => {
  it('补丁式暂存工具、智能体、子代理修改；切回原值自动清除脏状态', () => {
    const base: ToolDraftBase = {
      subagents: mkState({ disabledAgents: { native: ['Plan'], delegate: [] } }),
      disabledTools: ['WebSearch'],
      disabledAgents: { native: ['Plan'], delegate: [] },
    };
    const h = mountDraft(base);
    expect(h.get().dirty).toBe(false);
    expect(h.get().patch).toEqual({});

    // 停用 Bash、重新启用 WebSearch
    act(() => h.get().setTool('Bash', false));
    act(() => h.get().setTool('WebSearch', true));
    expect(h.get().dirty).toBe(true);
    expect(h.get().hasEnable).toBe(true);
    expect(h.get().patch).toEqual({ tools: { Bash: false, WebSearch: true } });

    // overlayContext 叠加补丁
    const overlaid = h.get().overlayContext(mkUsage({ disabledTools: ['WebSearch'], disabledAgents: { native: ['Plan'], delegate: [] } }))!;
    expect(overlaid.disabledTools).toEqual(['Bash']);

    // 切回原值 → 从补丁中移除
    act(() => h.get().setTool('Bash', true));
    act(() => h.get().setTool('WebSearch', false));
    expect(h.get().dirty).toBe(false);
    expect(h.get().patch).toEqual({});

    // 智能体开关按模式分开与切回：关闭 native 的 Explore 不影响 delegate
    act(() => h.get().setAgent('native', 'Explore', false));
    expect(h.get().dirty).toBe(true);
    expect(h.get().hasEnable).toBe(false);
    expect(h.get().overlayState?.disabledAgents).toEqual({ native: ['Plan', 'Explore'], delegate: [] });
    act(() => h.get().setAgent('delegate', 'Plan', false));
    expect(h.get().overlayState?.disabledAgents).toEqual({ native: ['Plan', 'Explore'], delegate: ['Plan'] });
    act(() => h.get().setAgent('native', 'Explore', true));
    act(() => h.get().setAgent('delegate', 'Plan', true));
    expect(h.get().dirty).toBe(false);

    // 子代理切换与切回
    const delegateCfg = mkCfg({ mode: 'delegate', delegate: { default: claudeRoute } });
    act(() => h.get().setSubagents(delegateCfg));
    expect(h.get().dirty).toBe(true);
    expect(h.get().hasEnable).toBe(true);
    expect(h.get().overlayState?.effective).toBe('delegate');
    act(() => h.get().setSubagents(mkCfg()));
    expect(h.get().dirty).toBe(false);
  });

  it('委派辅助工具不能单独停用；启用 delegate 时顺手清掉残留辅助工具停用项', () => {
    const base: ToolDraftBase = {
      subagents: mkState(),
      disabledTools: ['mcp__cosyee__delegate', 'mcp__cosyee__delegate_send'],
      disabledAgents: { native: [], delegate: [] },
    };
    const h = mountDraft(base);

    act(() => h.get().setTool('mcp__cosyee__delegate_stop', false));
    expect(h.get().dirty).toBe(false);
    expect(h.get().patch).toEqual({});

    act(() => h.get().setTool('mcp__cosyee__delegate', true));
    expect(h.get().dirty).toBe(true);
    const overlaid = h.get().overlayContext(mkUsage({ disabledTools: base.disabledTools }))!;
    expect(overlaid.disabledTools).toEqual([]);
  });

  it('cancel 清空草稿；commit 调用 api.applyToolProfile 并在成功后清空草稿并回调 onApplied', async () => {
    const onApplied = vi.fn();
    const base: ToolDraftBase = {
      subagents: mkState(),
      disabledTools: [],
      disabledAgents: { native: [], delegate: [] },
    };
    const serverState = mkState({ config: mkCfg({ mode: 'delegate', delegate: { default: claudeRoute } }), effective: 'delegate' });
    const spy = vi.spyOn(api, 'applyToolProfile').mockResolvedValueOnce({
      ok: true,
      state: serverState,
      disabledTools: ['Bash'],
      disabledAgents: { native: ['Explore'], delegate: [] },
    });

    const h = mountDraft(base, { sessionId: 's1', cwd: 'F:\\proj', onApplied });
    act(() => h.get().setTool('Bash', false));
    act(() => h.get().setAgent('native', 'Explore', false));
    expect(h.get().dirty).toBe(true);

    act(() => h.get().cancel());
    expect(h.get().dirty).toBe(false);

    act(() => h.get().setTool('Bash', false));
    act(() => h.get().setAgent('native', 'Explore', false));
    await act(async () => { await h.get().commit('live'); });

    expect(spy).toHaveBeenCalledWith(
      { tools: { Bash: false }, agents: { native: { Explore: false } } },
      'live',
      's1',
      'F:\\proj',
    );
    expect(h.get().dirty).toBe(false);
    expect(onApplied).toHaveBeenCalledWith(
      { state: serverState, disabledTools: ['Bash'], disabledAgents: { native: ['Explore'], delegate: [] } },
      'live',
    );
  });

  it('commit 失败时保留草稿并触发 onError；apply=session 支持传入空补丁 {}', async () => {
    const onError = vi.fn();
    const spy = vi.spyOn(api, 'applyToolProfile')
      .mockRejectedValueOnce(new Error('server down'))
      .mockResolvedValueOnce({ ok: true, state: mkState(), disabledTools: [], disabledAgents: { native: [], delegate: [] } });

    const h = mountDraft({ subagents: mkState(), disabledTools: [], disabledAgents: { native: [], delegate: [] } }, { sessionId: 's2', onError });
    act(() => h.get().setTool('Bash', false));

    let caught: unknown;
    await act(async () => {
      try {
        await h.get().commit('new');
      } catch (e) {
        caught = e;
      }
    });
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe('server down');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(h.get().dirty).toBe(true);

    // 横幅「应用到本会话」用空补丁 {}，不清空已有草稿
    await act(async () => { await h.get().commit('session', {}); });
    expect(spy).toHaveBeenLastCalledWith({}, 'session', 's2', undefined);
    expect(h.get().dirty).toBe(true);
  });

  it('overlayContext：只切模式或切换代理开关时立即修正 Custom agents、usedTokens、percent、untilAutocompact', () => {
    const base: ToolDraftBase = {
      subagents: mkState(),
      disabledTools: [],
      disabledAgents: { native: [], delegate: [] },
    };
    const usage = mkUsage({
      usedTokens: 20000,
      totalTokens: 100000,
      percent: 20,
      autoCompactThreshold: 67000,
      untilAutocompact: 47000,
      nativeAgents: true,
      categories: [
        { name: 'System tools', tokens: 10000, percent: 10 },
        { name: 'Custom agents', tokens: 300, percent: 0.3 },
        { name: 'Messages', tokens: 9700, percent: 9.7 },
        { name: 'Free space', tokens: 80000, percent: 80 },
      ],
      agents: [
        { name: 'alpha', tokens: 120 },
        { name: 'beta', tokens: 180 },
      ],
    });
    const h = mountDraft(base);

    // 1. 只切换子代理模式（native -> delegate）：即使没有 tools/agents 补丁也要重算
    act(() => h.get().setSubagents(mkCfg({ mode: 'delegate', delegate: { default: claudeRoute } })));
    const delegated = h.get().overlayContext(usage)!;
    expect(delegated.usedTokens).toBe(19700);
    expect(delegated.percent).toBeCloseTo(19.7, 5);
    expect(delegated.untilAutocompact).toBe(67000 - 19700);
    expect(delegated.categories.find((c) => c.name === 'Custom agents')).toBeUndefined();
    expect(delegated.categories.find((c) => c.name === 'Free space')).toEqual({
      name: 'Free space',
      tokens: 80300,
      percent: expect.closeTo(80.3, 5),
    });

    // 2. 在委派模式下停用 delegate 工具 → effective 退回 native，恢复 Custom agents
    act(() => h.get().setTool('mcp__cosyee__delegate', false));
    const fallbackNative = h.get().overlayContext(delegated)!;
    expect(fallbackNative.usedTokens).toBe(20000);
    expect(fallbackNative.categories.find((c) => c.name === 'Custom agents')?.tokens).toBe(300);

    // 3. 切回原生模式并关闭单个代理 alpha (120)
    act(() => h.get().cancel());
    act(() => h.get().setAgent('native', 'alpha', false));
    const partial = h.get().overlayContext(usage)!;
    expect(partial.usedTokens).toBe(19880);
    expect(partial.percent).toBeCloseTo(19.88, 5);
    expect(partial.untilAutocompact).toBe(67000 - 19880);
    expect(partial.categories.find((c) => c.name === 'Custom agents')).toEqual({
      name: 'Custom agents',
      tokens: 180,
      percent: expect.closeTo(0.18, 5),
    });
    expect(partial.categories.find((c) => c.name === 'Free space')).toEqual({
      name: 'Free space',
      tokens: 80120,
      percent: expect.closeTo(80.12, 5),
    });
  });

  it('sameSubagentConfig 比较 delegate.maxRuns 与 delegate.agentMaxRuns', () => {
    const baseCfg = mkCfg({ mode: 'delegate', delegate: { default: claudeRoute } });
    expect(sameSubagentConfig(baseCfg, mkCfg({ mode: 'delegate', delegate: { default: claudeRoute, maxRuns: 4 } }))).toBe(false);
    expect(sameSubagentConfig(
      mkCfg({ mode: 'delegate', delegate: { default: claudeRoute, maxRuns: 4 } }),
      mkCfg({ mode: 'delegate', delegate: { default: claudeRoute, maxRuns: 4 } }),
    )).toBe(true);
    expect(sameSubagentConfig(baseCfg, mkCfg({ mode: 'delegate', delegate: { default: claudeRoute, agentMaxRuns: { Explore: 2 } } }))).toBe(false);
    expect(sameSubagentConfig(
      mkCfg({ mode: 'delegate', delegate: { default: claudeRoute, agentMaxRuns: { Explore: 2 } } }),
      mkCfg({ mode: 'delegate', delegate: { default: claudeRoute, agentMaxRuns: { Explore: 4 } } }),
    )).toBe(false);
    expect(sameSubagentConfig(
      mkCfg({ mode: 'delegate', delegate: { default: claudeRoute, agentMaxRuns: { Explore: 2 } } }),
      mkCfg({ mode: 'delegate', delegate: { default: claudeRoute, agentMaxRuns: { Explore: 2 } } }),
    )).toBe(true);
  });
});
