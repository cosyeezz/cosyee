// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DEFAULT_SUBAGENTS, type SubagentAccountOption, type SubagentConfig, type SubagentMode, type SubagentRoute, type SubagentState } from '@cosyee/shared';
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

const mkCfg = (mode: SubagentMode = 'native', def: SubagentRoute | null = mode === 'delegate' ? claudeRoute : null): SubagentConfig => ({
  ...DEFAULT_SUBAGENTS,
  mode,
  delegate: { default: def },
});

const mkState = (mode: SubagentMode = 'native', over: Partial<SubagentState> = {}): SubagentState => ({
  config: mkCfg(mode),
  effective: mode,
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
    expect(isSubagentState(mkState('delegate'))).toBe(true);
    expect(isSubagentState(mkState('native'))).toBe(true);
    expect(isSubagentState(null)).toBe(false);
    expect(isSubagentState({})).toBe(false);
    expect(isSubagentState({ config: DEFAULT_SUBAGENTS, effective: 'bad', accounts: [], routeFallbacks: {} })).toBe(false);
    expect(isSubagentState({ config: { mode: 'native' }, effective: 'native', accounts: [], routeFallbacks: {} })).toBe(false);
    expect(isSubagentState({ config: DEFAULT_SUBAGENTS, effective: 'native', accounts: 'not-array', routeFallbacks: {} })).toBe(false);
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
    vi.spyOn(api, 'subagents').mockResolvedValueOnce(mkState('native'));
    const slowFirst = deferred<{ ok: true; state: SubagentState }>();
    const fastSecond = deferred<{ ok: true; state: SubagentState }>();
    vi.spyOn(api, 'saveSubagents')
      .mockReturnValueOnce(slowFirst.promise)
      .mockReturnValueOnce(fastSecond.promise);

    const h = mountHook();
    await flush();
    expect(h.get().subagents?.config.mode).toBe('native');

    const cfg1 = mkCfg('delegate', claudeRoute);
    const cfg2 = mkCfg('delegate', agyRoute);
    act(() => h.get().changeSubagents(cfg1));
    expect(h.get().subagents?.config.delegate.default).toEqual(claudeRoute);
    act(() => h.get().changeSubagents(cfg2));
    expect(h.get().subagents?.config.delegate.default).toEqual(agyRoute);

    // 后发的先返回
    fastSecond.resolve({ ok: true, state: mkState('delegate', { config: cfg2 }) });
    await flush();
    expect(h.get().subagents?.config.delegate.default).toEqual(agyRoute);

    // 先发的后返回，必须被忽略
    slowFirst.resolve({ ok: true, state: mkState('delegate', { config: cfg1 }) });
    await flush();
    expect(h.get().subagents?.config.delegate.default).toEqual(agyRoute);
  });

  it('保存失败时提示并回滚；若回滚请求也失败（断网），退回上一次服务端确认状态', async () => {
    vi.spyOn(api, 'subagents')
      .mockResolvedValueOnce(mkState('native'))
      .mockRejectedValueOnce(new Error('network down'));
    vi.spyOn(api, 'saveSubagents').mockRejectedValueOnce(new Error('save failed'));

    const h = mountHook();
    await flush();
    act(() => h.get().changeSubagents(mkCfg('delegate', claudeRoute)));
    expect(h.get().subagents?.config.mode).toBe('delegate');
    await flush();

    expect(h.flash).toHaveBeenCalledWith('保存子代理设置失败：save failed');
    expect(h.get().subagents?.config.mode).toBe('native');
  });

  it('先发请求失败不打扰也不回滚后续已发出的新切换请求', async () => {
    vi.spyOn(api, 'subagents').mockResolvedValueOnce(mkState('native'));
    const failFirst = deferred<{ ok: true; state: SubagentState }>();
    const okSecond = deferred<{ ok: true; state: SubagentState }>();
    vi.spyOn(api, 'saveSubagents')
      .mockReturnValueOnce(failFirst.promise)
      .mockReturnValueOnce(okSecond.promise);

    const h = mountHook();
    await flush();

    const cfg1 = mkCfg('delegate', claudeRoute);
    const cfg2 = mkCfg('delegate', agyRoute);
    act(() => h.get().changeSubagents(cfg1));
    act(() => h.get().changeSubagents(cfg2));

    failFirst.reject(new Error('old error'));
    await flush();
    expect(h.flash).not.toHaveBeenCalled();
    expect(h.get().subagents?.config.delegate.default).toEqual(agyRoute);

    okSecond.resolve({ ok: true, state: mkState('delegate', { config: cfg2 }) });
    await flush();
    expect(h.get().subagents?.config.delegate.default).toEqual(agyRoute);
  });

  it('重连刷新可从退回原生恢复到可用状态；组件卸载后异步响应不触发报错', async () => {
    const initial = mkState('delegate', {
      config: mkCfg('delegate', agyRoute),
      effective: 'native',
      accounts: [],
      fallbackReason: '默认账号未登录',
    });
    const pending = deferred<SubagentState>();
    vi.spyOn(api, 'subagents')
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(mkState('delegate', { config: mkCfg('delegate', agyRoute) }))
      .mockReturnValueOnce(pending.promise);

    const h = mountHook();
    await flush();
    expect(h.get().subagents?.effective).toBe('native');

    act(() => h.get().refreshSubagents());
    await flush();
    expect(h.get().subagents?.effective).toBe('delegate');

    act(() => h.get().refreshSubagents());
    act(() => root!.unmount());
    pending.resolve(mkState('native'));
    await flush();
  });

  it('带 cwd 请求并在切换工作区时重新拉取；保存设置也带 cwd', async () => {
    const getSpy = vi.spyOn(api, 'subagents').mockResolvedValue(mkState('native'));
    const nextCfg = mkCfg('delegate', claudeRoute);
    const saveSpy = vi.spyOn(api, 'saveSubagents').mockResolvedValue({ ok: true, state: mkState('delegate', { config: nextCfg }) });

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

  it('开关代理类型：按模式乐观更新 disabledAgents，成功后刷新；失败时提示并回滚', async () => {
    const initial = mkState('native', { disabledAgents: { native: ['Plan'], delegate: ['Explore'] } });
    const afterOff = mkState('native', { disabledAgents: { native: ['Plan', 'Explore'], delegate: ['Explore'] } });
    const getSpy = vi.spyOn(api, 'subagents')
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(afterOff)
      .mockRejectedValueOnce(new Error('offline'));
    const setSpy = vi.spyOn(api, 'setAgent')
      .mockResolvedValueOnce({ ok: true, disabledAgents: { native: ['Plan', 'Explore'], delegate: ['Explore'] } })
      .mockRejectedValueOnce(new Error('denied'));

    const h = mountHook(vi.fn(), 'F:\\proj-a');
    await flush();
    expect(h.get().subagents?.disabledAgents).toEqual({ native: ['Plan'], delegate: ['Explore'] });

    let p1!: Promise<boolean>;
    act(() => { p1 = h.get().toggleAgent('native', 'Explore', false); });
    expect(h.get().subagents?.disabledAgents).toEqual({ native: ['Plan', 'Explore'], delegate: ['Explore'] });
    await flush();
    expect(await p1).toBe(true);
    expect(setSpy).toHaveBeenCalledWith('native', 'Explore', false);
    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(h.get().subagents?.disabledAgents).toEqual({ native: ['Plan', 'Explore'], delegate: ['Explore'] });

    let p2!: Promise<boolean>;
    act(() => { p2 = h.get().toggleAgent('native', 'Plan', true); });
    expect(h.get().subagents?.disabledAgents).toEqual({ native: ['Explore'], delegate: ['Explore'] });
    await flush();
    expect(await p2).toBe(false);
    expect(h.flash).toHaveBeenCalledWith('开启智能体失败：denied');
    expect(h.get().subagents?.disabledAgents).toEqual({ native: ['Plan', 'Explore'], delegate: ['Explore'] });
  });

  it('有未完成的保存请求时，外部广播触发的 refreshSubagents 不发请求、不覆盖乐观更新、不废掉在途保存', async () => {
    const nextCfg = mkCfg('delegate', claudeRoute);
    const agyCfg = mkCfg('delegate', agyRoute);
    const getSpy = vi.spyOn(api, 'subagents')
      .mockResolvedValueOnce(mkState('native'))
      .mockResolvedValueOnce(mkState('delegate', { config: agyCfg }));
    const pendingSave = deferred<{ ok: true; state: SubagentState }>();
    vi.spyOn(api, 'saveSubagents').mockReturnValueOnce(pendingSave.promise);

    const h = mountHook(vi.fn(), 'F:\\proj-a');
    await flush();
    expect(getSpy).toHaveBeenCalledTimes(1);

    act(() => h.get().changeSubagents(nextCfg));
    expect(h.get().subagents?.config.mode).toBe('delegate');

    act(() => h.get().refreshSubagents());
    await flush();
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(h.get().subagents?.config.delegate.default).toEqual(claudeRoute);

    pendingSave.resolve({ ok: true, state: mkState('delegate', { config: nextCfg }) });
    await flush();
    expect(h.get().subagents?.config.delegate.default).toEqual(claudeRoute);

    act(() => h.get().refreshSubagents());
    await flush();
    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(h.get().subagents?.config.delegate.default).toEqual(agyRoute);
  });

  it('传 sessionId 时带给 api.subagents，且支持 applySubagentState 直接写入服务端状态', async () => {
    const getSpy = vi.spyOn(api, 'subagents').mockResolvedValue(mkState('native', { sessionStale: true }));
    const h = mountHook(vi.fn(), 'F:\\proj-a', 'sess-1');
    await flush();
    expect(getSpy).toHaveBeenLastCalledWith('F:\\proj-a', 'sess-1');
    expect(h.get().subagents?.sessionStale).toBe(true);

    const fresh = mkState('delegate', { config: mkCfg('delegate', claudeRoute), sessionStale: false });
    act(() => h.get().applySubagentState(fresh));
    expect(h.get().subagents).toEqual(fresh);
  });

  it('overlaySubagentState 纯函数正确计算 delegate 停用退回与 disabledAgents 叠加', () => {
    const base = mkState('native', { disabledAgents: { native: ['Plan'], delegate: [] } });
    const nextCfg = mkCfg('delegate', claudeRoute);
    const ok = overlaySubagentState(base, nextCfg, {
      delegateDisabled: false,
      disabledAgents: { native: ['Explore'], delegate: ['Plan'] },
    });
    expect(ok.effective).toBe('delegate');
    expect(ok.disabledAgents).toEqual({ native: ['Explore'], delegate: ['Plan'] });

    const blocked = overlaySubagentState(base, nextCfg, { delegateDisabled: true });
    expect(blocked.effective).toBe('native');
    expect(blocked.fallbackReason).toBe('委派工具已在工具面板停用');
  });

  it('routeStatus：老服务端不给时叠加后仍没有该字段；给了只沿用账号 / 模型没改过的路线', () => {
    const old = mkState('delegate');
    expect(isSubagentState(old)).toBe(true);
    expect('routeStatus' in overlaySubagentState(old, old.config)).toBe(false);

    const cfg = mkCfg('delegate', claudeRoute);
    cfg.delegate.agents = { Explore: agyRoute, Plan: claudeRoute };
    const base = mkState('delegate', {
      config: cfg,
      routeStatus: {
        default: { ok: false, reason: 'x' },
        'agent:Explore': { ok: true, mcp: false },
        'agent:Plan': { ok: true },
      },
    });

    // 只改强度 / 模式：全部保留
    const effortOnly = overlaySubagentState(base, {
      ...cfg,
      mode: 'native',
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
