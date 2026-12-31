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
  accounts: sampleAccounts,
  routeFallbacks: {},
  disabledAgents: [],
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
  disabledAgents: [],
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
      subagents: mkState({ disabledAgents: ['Plan'] }),
      disabledTools: ['WebSearch'],
      disabledAgents: ['Plan'],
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
    const overlaid = h.get().overlayContext(mkUsage({ disabledTools: ['WebSearch'], disabledAgents: ['Plan'] }))!;
    expect(overlaid.disabledTools).toEqual(['Bash']);

    // 切回原值 → 从补丁中移除
    act(() => h.get().setTool('Bash', true));
    act(() => h.get().setTool('WebSearch', false));
    expect(h.get().dirty).toBe(false);
    expect(h.get().patch).toEqual({});

    // 智能体开关单份名单与切回
    act(() => h.get().setAgent('Explore', false));
    expect(h.get().dirty).toBe(true);
    expect(h.get().hasEnable).toBe(false);
    expect(h.get().overlayState?.disabledAgents).toEqual(['Plan', 'Explore']);
    act(() => h.get().setAgent('Plan', true));
    expect(h.get().overlayState?.disabledAgents).toEqual(['Explore']);
    act(() => h.get().setAgent('Explore', true));
    act(() => h.get().setAgent('Plan', false));
    expect(h.get().dirty).toBe(false);

    // 子代理路线修改与切回
    const delegateCfg = mkCfg({ delegate: { default: claudeRoute } });
    act(() => h.get().setSubagents(delegateCfg));
    expect(h.get().dirty).toBe(true);
    expect(h.get().hasEnable).toBe(false);
    expect(h.get().overlayState?.config.delegate.default).toEqual(claudeRoute);
    act(() => h.get().setSubagents(mkCfg()));
    expect(h.get().dirty).toBe(false);
  });

  it('五工具独立启停；启用 AgentStart 不解除AgentAppend 禁止项', () => {
    const base: ToolDraftBase = {
      subagents: mkState(),
      disabledTools: ['mcp__cosyee__AgentStart', 'AgentAppend'],
      disabledAgents: [],
    };
    const h = mountDraft(base);

    act(() => h.get().setTool('mcp__cosyee__AgentCancel', false));
    expect(h.get().patch).toEqual({ tools: { mcp__cosyee__AgentCancel: false } });

    act(() => h.get().setTool('mcp__cosyee__AgentStart', true));
    expect(h.get().dirty).toBe(true);
    const overlaid = h.get().overlayContext(mkUsage({ disabledTools: base.disabledTools }))!;
    expect(overlaid.disabledTools).toEqual(['mcp__cosyee__AgentAppend', 'mcp__cosyee__AgentCancel']);
  });

  it('cancel 清空草稿；commit 调用 api.applyToolProfile 并在成功后清空草稿并回调 onApplied', async () => {
    const onApplied = vi.fn();
    const base: ToolDraftBase = {
      subagents: mkState(),
      disabledTools: [],
      disabledAgents: [],
    };
    const serverState = mkState({ config: mkCfg({ delegate: { default: claudeRoute } }) });
    const spy = vi.spyOn(api, 'applyToolProfile').mockResolvedValueOnce({
      ok: true,
      state: serverState,
      disabledTools: ['Bash'],
      disabledAgents: ['Explore'],
    });

    const h = mountDraft(base, { sessionId: 's1', cwd: 'F:\\proj', onApplied });
    act(() => h.get().setTool('Bash', false));
    act(() => h.get().setAgent('Explore', false));
    expect(h.get().dirty).toBe(true);

    act(() => h.get().cancel());
    expect(h.get().dirty).toBe(false);

    act(() => h.get().setTool('Bash', false));
    act(() => h.get().setAgent('Explore', false));
    await act(async () => { await h.get().commit('live'); });

    expect(spy).toHaveBeenCalledWith(
      { tools: { Bash: false }, agents: { Explore: false } },
      'live',
      's1',
      'F:\\proj',
    );
    expect(h.get().dirty).toBe(false);
    expect(onApplied).toHaveBeenCalledWith(
      { state: serverState, disabledTools: ['Bash'], disabledAgents: ['Explore'] },
      'live',
    );
  });

  it('commit 失败时保留草稿并触发 onError；apply=session 支持传入空补丁 {}', async () => {
    const onError = vi.fn();
    const spy = vi.spyOn(api, 'applyToolProfile')
      .mockRejectedValueOnce(new Error('server down'))
      .mockResolvedValueOnce({ ok: true, state: mkState(), disabledTools: [], disabledAgents: [] });

    const h = mountDraft({ subagents: mkState(), disabledTools: [], disabledAgents: [] }, { sessionId: 's2', onError });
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

  it('overlayContext：原生子代理已全局关闭，有草稿时 Custom agents 始终不计入，并叠加停用名单', () => {
    const base: ToolDraftBase = {
      subagents: mkState(),
      disabledTools: [],
      disabledAgents: [],
    };
    const usage = mkUsage({
      usedTokens: 20000,
      totalTokens: 100000,
      percent: 20,
      autoCompactThreshold: 67000,
      untilAutocompact: 47000,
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
    expect(h.get().overlayContext(usage)).toBe(usage);

    // 1. 只改子代理路线：有草稿时也按无原生 Agent 工具重算
    act(() => h.get().setSubagents(mkCfg({ delegate: { default: claudeRoute } })));
    const corrected = h.get().overlayContext(usage)!;
    expect(corrected.usedTokens).toBe(19700);
    expect(corrected.percent).toBeCloseTo(19.7, 5);
    expect(corrected.untilAutocompact).toBe(67000 - 19700);
    expect(corrected.categories.find((c) => c.name === 'Custom agents')).toBeUndefined();
    expect(corrected.categories.find((c) => c.name === 'Free space')).toEqual({
      name: 'Free space',
      tokens: 80300,
      percent: expect.closeTo(80.3, 5),
    });

    // 2. 停用 AgentStart 工具：原生 Agent 工具仍关闭，Custom agents 不恢复
    act(() => h.get().setTool('mcp__cosyee__AgentStart', false));
    const toolOff = h.get().overlayContext(usage)!;
    expect(toolOff.usedTokens).toBe(19700);
    expect(toolOff.disabledTools).toEqual(['mcp__cosyee__AgentStart']);
    expect(toolOff.categories.find((c) => c.name === 'Custom agents')).toBeUndefined();

    // 3. 取消草稿后关闭单个代理 alpha：DisabledAgents 叠加进上下文，Custom agents 仍为 0
    act(() => h.get().cancel());
    act(() => h.get().setAgent('alpha', false));
    const partial = h.get().overlayContext(usage)!;
    expect(partial.disabledAgents).toEqual(['alpha']);
    expect(partial.usedTokens).toBe(19700);
    expect(partial.categories.find((c) => c.name === 'Custom agents')).toBeUndefined();
  });

  it('sameSubagentConfig 比较 hiddenAgents：undefined 与空数组等价、顺序无关、增删视为变更', () => {
    expect(sameSubagentConfig(mkCfg(), mkCfg({ hiddenAgents: [] }))).toBe(true);
    expect(sameSubagentConfig(mkCfg({ hiddenAgents: ['Explore', 'Plan'] }), mkCfg({ hiddenAgents: ['Plan', 'Explore'] }))).toBe(true);
    expect(sameSubagentConfig(mkCfg(), mkCfg({ hiddenAgents: ['Explore'] }))).toBe(false);
    expect(sameSubagentConfig(mkCfg({ hiddenAgents: ['Explore'] }), mkCfg({ hiddenAgents: ['Plan'] }))).toBe(false);
  });
});
