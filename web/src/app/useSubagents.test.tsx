// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DEFAULT_SUBAGENTS, makeSubagentAccountPatch, type SubagentAccountOption, type SubagentAccountPatch, type SubagentConfig, type SubagentMode, type SubagentRoute, type SubagentState } from '@cosyee/shared';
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

const version = (accountOptionsRevision: number) => mkState('native', { accountOptionsRevision });
const rename = (baseRevision: number, label: string): SubagentAccountPatch => ({
  baseRevision, revision: baseRevision + 1, removals: [], upserts: [{ index: 0, account: { ...sampleAccounts[0], label } }],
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
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Options = Parameters<typeof useSubagents>[3];
function mountHook(flash = vi.fn(), initialCwd?: string | null, initialSessionId?: string | null, initialOpts?: Options) {
  let current!: ReturnType<typeof useSubagents>;
  function Harness({ cwd, sessionId, opts }: { cwd?: string | null; sessionId?: string | null; opts?: Options }) {
    current = useSubagents(flash, cwd, sessionId, opts);
    return null;
  }
  const setCwd = (cwd?: string | null, sessionId?: string | null, opts?: Options) =>
    act(() => root!.render(<Harness cwd={cwd} sessionId={sessionId} opts={opts} />));
  setCwd(initialCwd, initialSessionId, initialOpts);
  return { get: () => current, flash, setCwd };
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

  it('停用、改名和仅路线变化连续应用，重复及过旧帧不改引用，不额外 GET', async () => {
    const initial = mkState('delegate', {
      accountOptionsRevision: 0, defaultAccounts: { claude: 'default' }, routeStatus: { default: { ok: true } },
      agents: [{ name: 'Plan', description: '计划', source: 'builtin' }], sessionStale: true,
    });
    const get = vi.spyOn(api, 'subagents').mockResolvedValue(initial);
    const h = mountHook();
    await flush();
    const first = rename(0, '新名称');
    act(() => h.get().receiveAccountPatch(first));
    const renamed = h.get().subagents!;
    expect(renamed.accounts[0].label).toBe('新名称');
    expect(renamed.accounts[1]).toBe(initial.accounts[1]);
    expect(renamed.routeStatus).toBe(initial.routeStatus);
    const disabled = makeSubagentAccountPatch(renamed, {
      accounts: [initial.accounts[1]], effective: 'native', fallbackReason: '默认账号未登录', routeFallbacks: {},
    }, 1)!;
    act(() => h.get().receiveAccountPatch(disabled));
    const after = h.get().subagents!;
    expect(after.accounts).toHaveLength(1);
    expect(after.accounts[0]).toBe(initial.accounts[1]);
    expect(after).not.toHaveProperty('routeStatus');
    expect(after).not.toHaveProperty('defaultAccounts');
    expect(after.fallbackReason).toBe('默认账号未登录');
    const routes = makeSubagentAccountPatch(after, {
      accounts: after.accounts, effective: 'delegate', defaultAccounts: { agy: 'agy-1' }, routeFallbacks: {},
    }, 2)!;
    act(() => h.get().receiveAccountPatch(routes));
    const last = h.get().subagents!;
    expect(last.accounts).toBe(after.accounts);
    expect(last.config).toBe(initial.config);
    expect(last.agents).toBe(initial.agents);
    expect(last.sessionStale).toBe(true);
    expect(last.defaultAccounts).toEqual({ agy: 'agy-1' });
    expect(last).not.toHaveProperty('fallbackReason');
    expect(last.accountOptionsRevision).toBe(3);
    act(() => { h.get().receiveAccountPatch(routes); h.get().receiveAccountPatch(first); });
    expect(h.get().subagents).toBe(last);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('首读在途按响应版本跳过已覆盖前缀，再连续追新，不重复 GET', async () => {
    const initial = deferred<SubagentState>();
    const get = vi.spyOn(api, 'subagents').mockReturnValue(initial.promise);
    const h = mountHook();
    act(() => {
      h.get().receiveAccountPatch(rename(0, '已过期'));
      h.get().receiveAccountPatch(rename(1, '第二版'));
      h.get().receiveAccountPatch(rename(2, '第三版'));
    });
    expect(h.get().subagents).toBeNull();
    initial.resolve(version(1));
    await flush();
    expect(h.get().subagents?.accountOptionsRevision).toBe(3);
    expect(h.get().subagents?.accounts[0].label).toBe('第三版');
    expect(get).toHaveBeenCalledTimes(1);
  });

  it.each(['缺口', '坏帧', '旧服务'])('%s合并修复，修复在途重复帧不循环，后续帧接新基线', async kind => {
    const repair = deferred<SubagentState>();
    const get = vi.spyOn(api, 'subagents').mockResolvedValueOnce(kind === '旧服务' ? mkState() : version(1))
      .mockReturnValueOnce(repair.promise);
    const h = mountHook();
    await flush();
    const patch = rename(kind === '缺口' ? 4 : 1, '不应写入');
    if (kind === '坏帧') Reflect.set(patch.upserts[0].account, 'config', {});
    act(() => { h.get().receiveAccountPatch(patch); h.get().receiveAccountPatch(patch); });
    expect(get).toHaveBeenCalledTimes(2);
    repair.resolve(version(5));
    await flush();
    expect(h.get().subagents?.accounts).toBe(sampleAccounts);
    act(() => h.get().receiveAccountPatch(rename(5, '恢复后')));
    expect(h.get().subagents?.accounts[0].label).toBe('恢复后');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('首读遇缺口，补读只到缺口基线时仍追上触发修复的帧及后续合法帧', async () => {
    const initial = deferred<SubagentState>();
    const repair = deferred<SubagentState>();
    const get = vi.spyOn(api, 'subagents').mockReturnValueOnce(initial.promise).mockReturnValueOnce(repair.promise);
    const h = mountHook();
    act(() => h.get().receiveAccountPatch(rename(3, '触发补读')));
    initial.resolve(version(1));
    await flush();
    expect(get).toHaveBeenCalledTimes(2);
    const bad = rename(4, '坏帧');
    Reflect.set(bad, 'config', {});
    act(() => { h.get().receiveAccountPatch(bad); h.get().receiveAccountPatch(rename(4, '连续帧')); });
    repair.resolve(version(3));
    await flush();
    expect(h.get().subagents?.accounts[0].label).toBe('连续帧');
    expect(h.get().subagents?.accountOptionsRevision).toBe(5);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('首读缓冲溢出只补一次，修复在途新帧不丢', async () => {
    const initial = deferred<SubagentState>();
    const repair = deferred<SubagentState>();
    const get = vi.spyOn(api, 'subagents').mockReturnValueOnce(initial.promise).mockReturnValueOnce(repair.promise);
    const h = mountHook();
    act(() => { for (let i = 0; i < 129; i++) h.get().receiveAccountPatch(rename(i, `选项${i}`)); });
    expect(get).toHaveBeenCalledTimes(1);
    initial.resolve(version(0));
    await flush();
    act(() => h.get().receiveAccountPatch(rename(129, '最后一帧')));
    repair.resolve(version(129));
    await flush();
    expect(h.get().subagents?.accounts[0].label).toBe('最后一帧');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('乐观保存期间缓存账号帧，旧回执只确认配置；外部工具回执也不能回退选项', async () => {
    const get = vi.spyOn(api, 'subagents').mockResolvedValue(version(0));
    const save = deferred<{ ok: true; state: SubagentState }>();
    vi.spyOn(api, 'saveSubagents').mockReturnValue(save.promise);
    const h = mountHook();
    await flush();
    const config = mkCfg('delegate');
    act(() => {
      h.get().changeSubagents(config);
      h.get().receiveAccountPatch(rename(0, '改名'));
      h.get().refreshSubagents();
    });
    expect(h.get().subagents?.config).toBe(config);
    expect(h.get().subagents?.accounts).toBe(sampleAccounts);
    save.resolve({ ok: true, state: { ...version(0), config, effective: 'delegate' } });
    await flush();
    const saved = h.get().subagents!;
    expect(saved.config).toBe(config);
    expect(saved.accounts[0].label).toBe('改名');
    act(() => h.get().applySubagentState({ ...version(0), fallbackReason: '默认账号未登录' }));
    expect(h.get().subagents?.config.mode).toBe('native');
    expect(h.get().subagents?.accounts).toBe(saved.accounts);
    expect(h.get().subagents?.accountOptionsRevision).toBe(1);
    expect(h.get().subagents).not.toHaveProperty('fallbackReason');
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('保存和回滚读取都失败时，撤销配置但保留期间收到的选项', async () => {
    const get = vi.spyOn(api, 'subagents').mockResolvedValueOnce(version(0)).mockRejectedValueOnce(new Error('mock'));
    vi.spyOn(api, 'saveSubagents').mockRejectedValue(new Error('mock'));
    const h = mountHook();
    await flush();
    act(() => { h.get().changeSubagents(mkCfg('delegate')); h.get().receiveAccountPatch(rename(0, '已确认')); });
    await flush();
    expect(h.get().subagents?.config.mode).toBe('native');
    expect(h.get().subagents?.accounts[0].label).toBe('已确认');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('切工作区、同目录新授权和卸载隔离在途请求、旧回执、缓存和队列', async () => {
    const old = deferred<SubagentState>();
    const get = vi.spyOn(api, 'subagents').mockReturnValueOnce(old.promise).mockResolvedValueOnce(version(7)).mockResolvedValue(version(0));
    const h = mountHook(vi.fn(), 'a', 's', { identity: 'one' });
    const first = h.get();
    act(() => first.receiveAccountPatch(rename(0, '过期')));
    h.setCwd('b', 's', { identity: 'one' });
    await flush();
    const other = h.get();
    h.setCwd('b', 's', { identity: 'two' });
    expect(h.get().subagents).toBeNull();
    old.resolve(version(9));
    await flush();
    act(() => {
      first.receiveAccountPatch(rename(0, '错误'));
      other.applySubagentState(version(12));
      other.refreshSubagents();
    });
    expect(h.get().subagents?.accountOptionsRevision).toBe(0);
    expect(h.get().subagents?.accounts).toBe(sampleAccounts);
    const last = h.get();
    act(() => root!.unmount());
    root = null;
    last.receiveAccountPatch(rename(4, '卸载后'));
    last.reconnectSubagents();
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('授权同步失效后，即使 React 还未提交停用，也不补读、不回滚请求', async () => {
    const authLostRef = { current: false };
    const get = vi.spyOn(api, 'subagents').mockResolvedValue(version(2));
    const save = deferred<{ ok: true; state: SubagentState }>();
    vi.spyOn(api, 'saveSubagents').mockReturnValue(save.promise);
    const h = mountHook(vi.fn(), 'a', 's', { authLostRef });
    await flush();
    act(() => h.get().changeSubagents(mkCfg('delegate')));
    authLostRef.current = true;
    save.reject(new Error('mock'));
    await flush();
    act(() => { h.get().reconnectSubagents(); h.get().refreshSubagents(); h.get().receiveAccountPatch(rename(5, '旧帧')); });
    expect(get).toHaveBeenCalledTimes(1);
    expect(h.flash).not.toHaveBeenCalled();
  });

  it('已授权后停用立即清空，不接受旧请求；同身份再启用不复用旧版本', async () => {
    const pending = deferred<SubagentState>();
    const get = vi.spyOn(api, 'subagents').mockResolvedValueOnce(version(8)).mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(version(0));
    const h = mountHook(vi.fn(), 'a', 's');
    await flush();
    const old = h.get();
    act(() => { old.refreshSubagents(); old.receiveAccountPatch(rename(8, '旧版本')); });
    h.setCwd('a', 's', { enabled: false });
    expect(h.get().subagents).toBeNull();
    pending.resolve(version(9));
    await flush();
    act(() => { old.reconnectSubagents(); old.applySubagentState(version(10)); });
    expect(h.get().subagents).toBeNull();
    expect(get).toHaveBeenCalledTimes(2);
    h.setCwd('a', 's');
    expect(h.get().subagents).toBeNull();
    await flush();
    expect(h.get().subagents?.accountOptionsRevision).toBe(0);
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('停用或等待空闲时不提前读取；重启重建低版本，旧保存和旧提交不污染新连接', async () => {
    vi.useFakeTimers();
    const get = vi.spyOn(api, 'subagents').mockResolvedValueOnce(version(8)).mockResolvedValue(version(0));
    const save = deferred<{ ok: true; state: SubagentState }>();
    vi.spyOn(api, 'saveSubagents').mockReturnValue(save.promise);
    const h = mountHook(vi.fn(), 'a', 's', { enabled: false });
    act(() => { h.get().receiveAccountPatch(rename(0, '不应生效')); h.get().refreshSubagents(); h.get().reconnectSubagents(); });
    h.setCwd('a', 's', { defer: true });
    act(() => h.get().receiveAccountPatch(rename(8, '启动')));
    expect(get).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    const previous = h.get();
    expect(previous.subagents?.accountOptionsRevision).toBe(9);
    act(() => {
      previous.changeSubagents(mkCfg('delegate'));
      previous.receiveAccountPatch(rename(9, '重启前'));
      previous.reconnectSubagents();
      h.get().receiveAccountPatch(rename(0, '重启后'));
    });
    save.resolve({ ok: true, state: version(10) });
    await flush();
    act(() => previous.applySubagentState(version(11)));
    expect(h.get().subagents?.accountOptionsRevision).toBe(1);
    expect(h.get().subagents?.accounts[0].label).toBe('重启后');
    expect(h.get().subagents?.config.mode).toBe('native');
    expect(get).toHaveBeenCalledTimes(2);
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
