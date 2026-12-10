// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SessionActivity, SessionUsage, SubagentCost } from '@cosyee/shared';
import { api } from '../core/api';
import { clearActivitySummary, peekActivitySummary } from '../core/activitySummary';
import { useSessionActivitySync, useSessionCostsAndUsage } from './MainApp';
import { DecisionsSection } from '../ui/context/DecisionsSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement;

const sampleCosts: SubagentCost[] = [
  {
    toolUseId: 'tu-1',
    agentId: 'a1',
    requests: 1,
    cost: { input: 0.001, write: 0, read: 0, output: 0.002 },
    uncached: 0.003,
    unpriced: 0,
    points: [],
    models: ['claude-sonnet-4'],
  },
];
const sampleUsage: SessionUsage = {
  version: 'v1',
  totals: { input: 100, create: 20, read: 50, output: 30 },
  cost: 0.01,
  byModel: {},
  turns: [],
} as unknown as SessionUsage;

const sampleActivity = (version: string): SessionActivity => ({
  version,
  subagents: [],
  skills: [],
  mcp: [],
  toolCalls: { Bash: { main: 1, sub: 0 } },
  skillCalls: {},
});

const flush = async () => {
  for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
};

beforeEach(() => {
  vi.useFakeTimers();
  clearActivitySummary();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root?.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('useSessionCostsAndUsage: 首次打开与切换会话均只发一次请求', () => {
  it('首次打开未缓存会话：写入缓存后不自触发第二次 /subagent-costs 与 /usage', async () => {
    const costsSpy = vi.spyOn(api, 'subagentCosts').mockResolvedValue({ items: sampleCosts });
    const usageSpy = vi.spyOn(api, 'sessionUsage').mockResolvedValue(sampleUsage);

    let latest!: ReturnType<typeof useSessionCostsAndUsage>;
    function Harness(props: Parameters<typeof useSessionCostsAndUsage>[0]) {
      latest = useSessionCostsAndUsage(props);
      return null;
    }

    // 1. 历史加载中：未缓存会话等待 viewLoading 结束，不发请求
    act(() => root!.render(<Harness boot selKey="s1" cwd="F:\demo" running={false} viewLoading />));
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(costsSpy).toHaveBeenCalledTimes(0);
    expect(usageSpy).toHaveBeenCalledTimes(0);

    // 2. 历史加载完成：发一次请求
    act(() => root!.render(<Harness boot selKey="s1" cwd="F:\demo" running={false} viewLoading={false} />));
    await act(async () => { vi.advanceTimersByTime(600); });
    await flush();
    expect(costsSpy).toHaveBeenCalledTimes(1);
    expect(usageSpy).toHaveBeenCalledTimes(1);
    expect(latest.subCosts).toBe(sampleCosts);
    expect(latest.sessionUsage).toBe(sampleUsage);

    // 3. 写入缓存触发 re-render 后再推进时间：绝不再自触发第二次请求
    await act(async () => { vi.advanceTimersByTime(2000); });
    await flush();
    expect(costsSpy).toHaveBeenCalledTimes(1);
    expect(usageSpy).toHaveBeenCalledTimes(1);
  });

  it('切到已缓存会话：立即可见旧值且 viewLoading 翻转不重复发请求', async () => {
    const costsSpy = vi.spyOn(api, 'subagentCosts').mockResolvedValue({ items: sampleCosts });
    const usageSpy = vi.spyOn(api, 'sessionUsage').mockResolvedValue(sampleUsage);

    let latest!: ReturnType<typeof useSessionCostsAndUsage>;
    function Harness(props: Parameters<typeof useSessionCostsAndUsage>[0]) {
      latest = useSessionCostsAndUsage(props);
      return null;
    }

    // 先缓存 s1
    act(() => root!.render(<Harness boot selKey="s1" cwd="F:\demo" running={false} viewLoading={false} />));
    await act(async () => { vi.advanceTimersByTime(600); });
    await flush();
    expect(costsSpy).toHaveBeenCalledTimes(1);
    expect(usageSpy).toHaveBeenCalledTimes(1);

    // 切到 s2（loading 中）
    act(() => root!.render(<Harness boot selKey="s2" cwd="F:\demo" running={false} viewLoading />));
    expect(latest.subCosts).toBeNull();

    // 切回已缓存的 s1（此时 viewLoading 仍为 true）：立即有数，不需等历史加载完
    costsSpy.mockClear();
    usageSpy.mockClear();
    act(() => root!.render(<Harness boot selKey="s1" cwd="F:\demo" running={false} viewLoading />));
    expect(latest.subCosts).toBe(sampleCosts);
    expect(latest.sessionUsage).toBe(sampleUsage);

    // 30ms 后 viewLoading 变为 false，不应取消或重发
    await act(async () => { vi.advanceTimersByTime(30); });
    act(() => root!.render(<Harness boot selKey="s1" cwd="F:\demo" running={false} viewLoading={false} />));
    await act(async () => { vi.advanceTimersByTime(1000); });
    await flush();
    expect(costsSpy).toHaveBeenCalledTimes(1);
    expect(usageSpy).toHaveBeenCalledTimes(1);
  });
});

describe('useSessionActivitySync: 单次触发与轮开始不拉', () => {
  it('首次打开、写回缓存、轮开始均不重复拉取；轮结束与切回已缓存会话各只拉一次', async () => {
    const actSpy = vi.spyOn(api, 'sessionActivity').mockResolvedValue(sampleActivity('v1'));

    function Harness(props: Parameters<typeof useSessionActivitySync>[0]) {
      useSessionActivitySync(props);
      return null;
    }

    // 1. 首次打开 s1
    act(() => root!.render(
      <Harness boot selKey="s1" cwd="F:\demo" running={false} viewLoading={false} delegatesKey="" reconnectEpoch={0} />,
    ));
    await act(async () => { vi.advanceTimersByTime(600); });
    await flush();
    expect(actSpy).toHaveBeenCalledTimes(1);
    expect(peekActivitySummary('s1')?.version).toBe('v1');

    // 写回缓存后再推进时间：不自触发
    await act(async () => { vi.advanceTimersByTime(2000); });
    expect(actSpy).toHaveBeenCalledTimes(1);

    // 2. 轮开始（running false -> true）：不拉
    act(() => root!.render(
      <Harness boot selKey="s1" cwd="F:\demo" running viewLoading={false} delegatesKey="" reconnectEpoch={0} />,
    ));
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(actSpy).toHaveBeenCalledTimes(1);

    // 3. 轮结束（running true -> false）：拉一次
    actSpy.mockResolvedValueOnce(sampleActivity('v2'));
    act(() => root!.render(
      <Harness boot selKey="s1" cwd="F:\demo" running={false} viewLoading={false} delegatesKey="" reconnectEpoch={0} />,
    ));
    await act(async () => { vi.advanceTimersByTime(600); });
    await flush();
    expect(actSpy).toHaveBeenCalledTimes(2);
    expect(peekActivitySummary('s1')?.version).toBe('v2');

    // 4. 切走再切回已缓存 s1（viewLoading true -> false）：只拉一次
    act(() => root!.render(
      <Harness boot selKey="s2" cwd="F:\demo" running={false} viewLoading delegatesKey="" reconnectEpoch={0} />,
    ));
    actSpy.mockClear();
    actSpy.mockResolvedValueOnce(sampleActivity('v2'));
    act(() => root!.render(
      <Harness boot selKey="s1" cwd="F:\demo" running={false} viewLoading delegatesKey="" reconnectEpoch={0} />,
    ));
    await act(async () => { vi.advanceTimersByTime(20); });
    act(() => root!.render(
      <Harness boot selKey="s1" cwd="F:\demo" running={false} viewLoading={false} delegatesKey="" reconnectEpoch={0} />,
    ));
    await act(async () => { vi.advanceTimersByTime(1000); });
    await flush();
    expect(actSpy).toHaveBeenCalledTimes(1);
  });
});

describe('DecisionsSection: 单次拉取不自触发', () => {
  it('首次打开只请求一次 api.decisions，结果写入缓存后不再重复请求', async () => {
    const decSpy = vi.spyOn(api, 'decisions').mockResolvedValue({
      items: [{ n: 1, decision: '用 LRU', reason: '快', source: 'user', at: 1 }],
    });

    act(() => root!.render(<DecisionsSection sessionId="dec-s1" />));
    await flush();
    await act(async () => { vi.advanceTimersByTime(1000); });
    await flush();
    expect(decSpy).toHaveBeenCalledTimes(1);
  });
});
