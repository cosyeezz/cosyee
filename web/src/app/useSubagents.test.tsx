// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DEFAULT_SUBAGENTS, type SubagentAccountOption, type SubagentConfig, type SubagentRoute, type SubagentState } from '@cosyee/shared';
import { api } from '../core/api';
import { isSubagentState, overlaySubagentState, useSubagents } from './useSubagents';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement;

const sampleAccounts: SubagentAccountOption[] = [
  { backend: 'claude', id: 'default', label: 'cosyeey', group: 'claude' },
  { backend: 'agy', id: 'agy-1', label: 'alex@example.com', group: 'agy' },
];

const claudeRoute: SubagentRoute = { backend: 'claude', group: 'claude', model: null, effort: null };
const agyRoute: SubagentRoute = { backend: 'agy', group: 'agy', model: 'neon', effort: 'high' };

const mkCfg = (def: SubagentRoute | null = null): SubagentConfig => ({
  ...DEFAULT_SUBAGENTS,
  delegate: { default: def },
});

const mkState = (over: Partial<SubagentState> = {}): SubagentState => ({
  config: mkCfg(),
  accounts: sampleAccounts,
  routeFallbacks: {},
  ...over,
});

const flush = async () => {
  for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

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

function mountHook(flash = vi.fn(), initialCwd?: string | null, initialSessionId?: string | null) {
  let current!: ReturnType<typeof useSubagents>;
  function Harness({ cwd, sessionId }: { cwd?: string | null; sessionId?: string | null }) {
    current = useSubagents(flash, cwd, sessionId);
    return null;
  }
  act(() => root!.render(<Harness cwd={initialCwd} sessionId={initialSessionId} />));
  return {
    get: () => current,
    flash,
    setCwd: (nextCwd?: string | null, nextSessionId?: string | null) =>
      act(() => root!.render(<Harness cwd={nextCwd} sessionId={nextSessionId} />)),
  };
}

describe('isSubagentState', () => {
  it('校验合法与非预期结构', () => {
    expect(isSubagentState(mkState())).toBe(true);
    expect(isSubagentState(mkState({ config: mkCfg(claudeRoute) }))).toBe(true);
    expect(isSubagentState(null)).toBe(false);
    expect(isSubagentState({})).toBe(false);
    expect(isSubagentState({ config: { mode: 'native' }, accounts: [], routeFallbacks: {} })).toBe(false);
    expect(isSubagentState({ config: DEFAULT_SUBAGENTS, accounts: [], routeFallbacks: null })).toBe(false);
    expect(isSubagentState({ config: DEFAULT_SUBAGENTS, accounts: 'not-array', routeFallbacks: {} })).toBe(false);
  });
});

describe('useSubagents', () => {
  it('初始加载中为 null；加载失败或返回非预期结构保持 null 不崩溃', async () => {
    vi.spyOn(api, 'subagents').mockResolvedValueOnce({ unexpected: true } as unknown as SubagentState);
    const h = mountHook();
    expect(h.get().subagents).toBeNull();
    await flush();
    expect(h.get().subagents).toBeNull();

    vi.spyOn(api, 'subagents').mockRejectedValueOnce(new Error('offline'));
    act(() => h.get().refreshSubagents());
    await flush();
    expect(h.get().subagents).toBeNull();
  });

  it('快速连续切换（竞态）：先发请求慢、后发请求快，旧响应不覆盖新状态', async () => {
    vi.spyOn(api, 'subagents').mockResolvedValueOnce(mkState());
    const slowFirst = deferred<{ ok: true; state: SubagentState }>();
    const fastSecond = deferred<{ ok: true; state: SubagentState }>();
    vi.spyOn(api, 'saveSubagents')
      .mockReturnValueOnce(slowFirst.promise)
      .mockReturnValueOnce(fastSecond.promise);

    const h = mountHook();
    await flush();
    expect(h.get().subagents?.config.delegate.default).toBeNull();

    const cfg1 = mkCfg(claudeRoute);
    const cfg2 = mkCfg(agyRoute);
    act(() => h.get().changeSubagents(cfg1));
    expect(h.get().subagents?.config.delegate.default).toEqual(claudeRoute);
    act(() => h.get().changeSubagents(cfg2));
    expect(h.get().subagents?.config.delegate.default).toEqual(agyRoute);

    // 后发的先返回
    fastSecond.resolve({ ok: true, state: mkState({ config: cfg2 }) });
    await flush();
    expect(h.get().subagents?.config.delegate.default).toEqual(agyRoute);

    // 先发的后返回，必须被忽略
    slowFirst.resolve({ ok: true, state: mkState({ config: cfg1 }) });
    await flush();
    expect(h.get().subagents?.config.delegate.default).toEqual(agyRoute);
  });

  it('保存失败时提示并回滚；若回滚请求也失败（断网），退回上一次服务端确认状态', async () => {
    vi.spyOn(api, 'subagents')
      .mockResolvedValueOnce(mkState())
      .mockRejectedValueOnce(new Error('network down'));
    vi.spyOn(api, 'saveSubagents').mockRejectedValueOnce(new Error('save failed'));

    const h = mountHook();
    await flush();
    act(() => h.get().changeSubagents(mkCfg(claudeRoute)));
    expect(h.get().subagents?.config.delegate.default).toEqual(claudeRoute);
    await flush();

    expect(h.flash).toHaveBeenCalledWith('保存子代理设置失败：save failed');
    expect(h.get().subagents?.config.delegate.default).toBeNull();
  });

  it('先发请求失败不打扰也不回滚后续已发出的新切换请求', async () => {
    vi.spyOn(api, 'subagents').mockResolvedValueOnce(mkState());
    const failFirst = deferred<{ ok: true; state: SubagentState }>();
    const okSecond = deferred<{ ok: true; state: SubagentState }>();
    vi.spyOn(api, 'saveSubagents')
      .mockReturnValueOnce(failFirst.promise)
      .mockReturnValueOnce(okSecond.promise);

    const h = mountHook();
    await flush();

    const cfg1 = mkCfg(claudeRoute);
    const cfg2 = mkCfg(agyRoute);
    act(() => h.get().changeSubagents(cfg1));
    act(() => h.get().changeSubagents(cfg2));

    failFirst.reject(new Error('old error'));
    await flush();
    expect(h.flash).not.toHaveBeenCalled();
    expect(h.get().subagents?.config.delegate.default).toEqual(agyRoute);

    okSecond.resolve({ ok: true, state: mkState({ config: cfg2 }) });
    await flush();
    expect(h.get().subagents?.config.delegate.default).toEqual(agyRoute);
  });

  it('重连刷新可恢复账号可用状态，且旧版按模式分组的 disabledAgents 只保留 delegate 名单；组件卸载后异步响应不触发报错', async () => {
    const initial = mkState({
      config: mkCfg(agyRoute),
      accounts: [],
      disabledAgents: { native: ['native-only'], delegate: ['Plan'] } as unknown as string[],
    });
    (initial.config as unknown as Record<string, unknown>).mode = 'native';
    (initial.config as unknown as Record<string, unknown>).native = { model: 'sonnet', effort: 'high' };
    (initial as unknown as Record<string, unknown>).effective = 'native';
    (initial as unknown as Record<string, unknown>).fallbackReason = '旧字段';
    const pending = deferred<SubagentState>();
    vi.spyOn(api, 'subagents')
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(mkState({ config: mkCfg(agyRoute) }))
      .mockReturnValueOnce(pending.promise);

    const h = mountHook();
    await flush();
    expect(h.get().subagents?.accounts).toEqual([]);
    expect(h.get().subagents?.disabledAgents).toEqual(['Plan']);
    expect('mode' in h.get().subagents!.config).toBe(false);
    expect('native' in h.get().subagents!.config).toBe(false);
    expect('effective' in h.get().subagents!).toBe(false);
    expect('fallbackReason' in h.get().subagents!).toBe(false);

    act(() => h.get().refreshSubagents());
    await flush();
    expect(h.get().subagents?.accounts).toEqual(sampleAccounts);

    act(() => h.get().refreshSubagents());
    act(() => root!.unmount());
    pending.resolve(mkState());
    await flush();
  });

  it('带 cwd 请求并在切换工作区时重新拉取；保存设置也带 cwd', async () => {
    const getSpy = vi.spyOn(api, 'subagents').mockResolvedValue(mkState());
    const nextCfg = mkCfg(claudeRoute);
    const saveSpy = vi.spyOn(api, 'saveSubagents').mockResolvedValue({ ok: true, state: mkState({ config: nextCfg }) });

    const h = mountHook(vi.fn(), 'F:\\proj-a');
    await flush();
    expect(getSpy).toHaveBeenLastCalledWith('F:\\proj-a');

    act(() => h.get().changeSubagents(nextCfg));
    await flush();
    expect(saveSpy).toHaveBeenLastCalledWith(nextCfg, 'F:\\proj-a');

    h.setCwd('F:\\proj-b');
    await flush();
    expect(getSpy).toHaveBeenLastCalledWith('F:\\proj-b');
  });

  it('开关代理类型：乐观更新单份 disabledAgents，成功后刷新；失败时提示并回滚', async () => {
    const initial = mkState({ disabledAgents: ['Explore'] });
    const afterOff = mkState({ disabledAgents: ['Explore', 'Plan'] });
    const getSpy = vi.spyOn(api, 'subagents')
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(afterOff)
      .mockRejectedValueOnce(new Error('offline'));
    const setSpy = vi.spyOn(api, 'setAgent')
      .mockResolvedValueOnce({ ok: true, disabledAgents: ['Explore', 'Plan'] })
      .mockRejectedValueOnce(new Error('denied'));

    const h = mountHook(vi.fn(), 'F:\\proj-a');
    await flush();
    expect(h.get().subagents?.disabledAgents).toEqual(['Explore']);

    let p1!: Promise<boolean>;
    act(() => { p1 = h.get().toggleAgent('Plan', false); });
    expect(h.get().subagents?.disabledAgents).toEqual(['Explore', 'Plan']);
    await flush();
    expect(await p1).toBe(true);
    expect(setSpy).toHaveBeenCalledWith('Plan', false);
    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(h.get().subagents?.disabledAgents).toEqual(['Explore', 'Plan']);

    let p2!: Promise<boolean>;
    act(() => { p2 = h.get().toggleAgent('Explore', true); });
    expect(h.get().subagents?.disabledAgents).toEqual(['Plan']);
    await flush();
    expect(await p2).toBe(false);
    expect(h.flash).toHaveBeenCalledWith('开启智能体失败：denied');
    expect(h.get().subagents?.disabledAgents).toEqual(['Explore', 'Plan']);
  });

  it('有未完成的保存请求时，外部广播触发的 refreshSubagents 不发请求、不覆盖乐观更新、不废掉在途保存', async () => {
    const nextCfg = mkCfg(claudeRoute);
    const agyCfg = mkCfg(agyRoute);
    const getSpy = vi.spyOn(api, 'subagents')
      .mockResolvedValueOnce(mkState())
      .mockResolvedValueOnce(mkState({ config: agyCfg }));
    const pendingSave = deferred<{ ok: true; state: SubagentState }>();
    vi.spyOn(api, 'saveSubagents').mockReturnValueOnce(pendingSave.promise);

    const h = mountHook(vi.fn(), 'F:\\proj-a');
    await flush();
    expect(getSpy).toHaveBeenCalledTimes(1);

    act(() => h.get().changeSubagents(nextCfg));
    expect(h.get().subagents?.config.delegate.default).toEqual(claudeRoute);

    act(() => h.get().refreshSubagents());
    await flush();
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(h.get().subagents?.config.delegate.default).toEqual(claudeRoute);

    pendingSave.resolve({ ok: true, state: mkState({ config: nextCfg }) });
    await flush();
    expect(h.get().subagents?.config.delegate.default).toEqual(claudeRoute);

    act(() => h.get().refreshSubagents());
    await flush();
    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(h.get().subagents?.config.delegate.default).toEqual(agyRoute);
  });

  it('传 sessionId 时带给 api.subagents，且支持 applySubagentState 直接写入服务端状态', async () => {
    const getSpy = vi.spyOn(api, 'subagents').mockResolvedValue(mkState({ sessionStale: true }));
    const h = mountHook(vi.fn(), 'F:\\proj-a', 'sess-1');
    await flush();
    expect(getSpy).toHaveBeenLastCalledWith('F:\\proj-a', 'sess-1');
    expect(h.get().subagents?.sessionStale).toBe(true);

    const fresh = mkState({ config: mkCfg(claudeRoute), sessionStale: false });
    act(() => h.get().applySubagentState(fresh));
    expect(h.get().subagents).toEqual(fresh);
  });

  it('overlaySubagentState 纯函数叠加配置与单份 disabledAgents（旧对象只取 delegate）', () => {
    const base = mkState({ disabledAgents: ['Plan'] });
    const nextCfg = mkCfg(claudeRoute);
    const ok = overlaySubagentState(base, nextCfg, { disabledAgents: ['Explore'] });
    expect(ok.config).toEqual(nextCfg);
    expect(ok.disabledAgents).toEqual(['Explore']);
    expect('effective' in ok).toBe(false);
    expect('fallbackReason' in ok).toBe(false);

    const legacy = overlaySubagentState(base, nextCfg, {
      disabledAgents: { native: ['Explore'], delegate: ['Plan'] },
    });
    expect(legacy.disabledAgents).toEqual(['Plan']);
  });

  it('routeStatus：老服务端不给时叠加后仍没有该字段；给了只沿用账号 / 模型没改过的路线', () => {
    const old = mkState();
    expect(isSubagentState(old)).toBe(true);
    expect('routeStatus' in overlaySubagentState(old, old.config)).toBe(false);

    const cfg = mkCfg(claudeRoute);
    cfg.delegate.agents = { Explore: agyRoute, Plan: claudeRoute };
    const base = mkState({
      config: cfg,
      routeStatus: {
        default: { ok: false, reason: 'x' },
        'agent:Explore': { ok: true, mcp: false },
        'agent:Plan': { ok: true },
      },
    });

    // 只改强度：全部保留
    const effortOnly = overlaySubagentState(base, {
      ...cfg,
      delegate: { ...cfg.delegate, default: { ...claudeRoute, effort: 'low' } },
    });
    expect(effortOnly.routeStatus).toEqual(base.routeStatus);

    // 默认路线换账号、Plan 删掉单独路线：这两条丢掉
    const changed = overlaySubagentState(base, {
      ...cfg,
      delegate: { default: agyRoute, agents: { Explore: agyRoute } },
    });
    expect(changed.routeStatus).toEqual({ 'agent:Explore': { ok: true, mcp: false } });
  });
});
