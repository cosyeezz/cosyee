// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountList, AccountRow, AccountSnapshot, DelegateJobInfo, PriceTable, SessionSummary, StopInfo } from '@cosyee/shared';
import { api, socket } from '../core/api';
import { useSessionStream } from './useSessionStream';
import { accountStore, useAccountSnapshot } from '../core/accounts';
import { accountAvail, recommendAccount } from '../ui/header/accountAvail';
import { rowAccountText } from '../ui/sidebar/SessionRowMenu';
import { openSelect, pickSelect } from '../ui/kit/selectTestUtils';
import { notifyPiModelsSaved } from '../core/piModelVersions';
import { hasLiveConsumer, selectedAccount, useEngineAccountLists, useEngineData } from './useEngineData';
import { useSessionAccount, type UseSessionAccountArgs } from './useSessionAccount';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
let latestApi: ReturnType<typeof useSessionAccount> | null = null;

const emptyPricing: PriceTable = { source: 'builtin', fetchedAt: 0, models: [] };

const sampleAccounts = (ids: { id: string; name: string; active?: boolean }[]): AccountList => ({
  list: ids.map((x, i) => ({
    id: x.id,
    label: '',
    name: x.name,
    plan: 'Pro',
    loggedIn: true,
    active: x.active ?? i === 0,
    isDefault: x.id === 'default',
  })),
});

const sampleSession = (over: Partial<SessionSummary>): SessionSummary => ({
  phase: 'idle',
  id: 's1',
  cwd: 'F:\\demo',
  title: '测试会话',
  lastActiveAt: 1,
  dot: null,
  pinned: null,
  ...over,
});

const common = (id: string, label = id) => ({
  id, label, plan: null, active: false, isDefault: false, disabled: false, delegateDefault: false,
  place: 'host' as const, unifiedQuota: { family: 'claude' as const, windows: [], sampledAt: null, unavailableReason: 'no_data' as const },
  showInQuota: true, maxRuns: 12, displayGroupId: null,
  login: { status: 'loggedIn' as const, checkedAt: null, expiresAt: null, lastLoginAt: null },
});
const unavailable = { status: 'unavailable', checkedAt: null, fetchedAt: null, value: null } as const;
import { withMockQuota, type MockRow } from '../dev/accountSnapshotMock';

function snapshot(rows: MockRow[]): AccountSnapshot {
  rows = rows.map(withMockQuota);
  const state = { installed: true, duplicates: 0 };
  return {
    revision: 1, rows, removed: [], apiGroups: {}, displayGroups: [], delegateDefaults: {},
    families: {
      claude: state, agy: state, codex: state, dsh: state, pi: state,
      codebuddy: { ...state, localImport: { available: false, nickname: null, added: false } },
    },
  };
}

type HarnessProps = UseSessionAccountArgs & { fromSnapshot?: boolean };
function Harness({ fromSnapshot = false, ...props }: HarnessProps) {
  const engineAccounts = useEngineAccountLists(useAccountSnapshot(fromSnapshot));
  const res = useSessionAccount(fromSnapshot ? { ...props, engineAccounts, accounts: engineAccounts[props.engine ?? 'claude'] ?? null } : props);
  latestApi = res;
  return (
    <div>
      {res.headerMark && <span data-testid="header-mark">{res.headerMark.label}</span>}
      {res.dialog}
      {res.handoffDialog}
      {res.notice}
    </div>
  );
}

function render(props: HarnessProps) {
  if (!host) {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  }
  act(() => root!.render(<Harness {...props} />));
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
};

beforeEach(() => {
  latestApi = null;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (String(url).includes('by-account')) {
      return new Response(JSON.stringify({ segments: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }));
});

afterEach(() => {
  act(() => root?.unmount());
  accountStore.clear();
  host?.remove();
  root = host = null;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// 验证 Hook 传给模型选择器的展开回调；实际下拉交互另由换号、交接组件用例覆盖。
function openModelMenu(account: string, handoff = false) {
  const node = handoff ? latestApi!.handoffDialog : latestApi!.dialog;
  const { onNeedModels } = (node as { props: { onNeedModels: (account: string) => void } }).props;
  act(() => { onNeedModels(account); });
}

async function pickAccount(label: string) {
  const button = [...document.querySelectorAll<HTMLElement>('[role="radio"]')].find(b => b.textContent?.includes(label))!;
  await act(async () => button.click());
  await flush();
}

it('Agy 未展开不查，展开按账号去重，手动刷新才带 refresh 参数', async () => {
  const fetcher = vi.fn(async (url: string) => Response.json([{ id: 'agy', models: [
    { id: url.includes('refresh=1') ? 'new-high' : 'old-low', name: 'Model' },
  ] }]));
  vi.stubGlobal('fetch', fetcher);
  let data!: ReturnType<typeof useEngineData>;
  function Probe({ account }: { account: string }) {
    data = useEngineData('agy', account, '');
    return null;
  }
  root = createRoot(document.createElement('div'));
  await act(async () => root!.render(<Probe account="a1" />));
  expect(fetcher).not.toHaveBeenCalled();
  await act(async () => { await Promise.all([data.refresh(false), data.refresh(false)]); });
  await act(async () => data.refresh(false));
  expect(data.models?.[0]?.value).toBe('old-low');
  await act(async () => root!.render(<Probe account="a2" />));
  expect(data.models).toBeUndefined();
  expect(fetcher).toHaveBeenCalledTimes(1);
  await act(async () => data.refresh(false));
  await act(async () => data.refresh());
  expect(data.models?.[0]?.value).toBe('new-high');
  await act(async () => root!.render(<Probe account="a1" />));
  await act(async () => data.refresh(false));
  expect(data.models?.[0]?.value).toBe('old-low');
  expect(fetcher.mock.calls.map(([url]) => url.slice(url.indexOf('/api/')))).toEqual([
    '/api/engines?account=a1&engine=agy', '/api/engines?account=a2&engine=agy', '/api/engines?account=a2&engine=agy&refresh=1',
  ]);
});

it('Pi 首次展开与强刷并发时合并重复强刷，迟到的空表不覆盖新模型与动态档位', async () => {
  let data!: ReturnType<typeof useEngineData>;
  function Probe() {
    data = useEngineData('pi', 'custom', 'v');
    return null;
  }
  let finish!: (response: Response) => void;
  const fetcher = vi.fn().mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(Response.json([{ id: 'pi', models: [
      { id: 'p/b', name: 'B', efforts: ['off', 'custom'], defaultEffort: 'custom', isDefault: true,
        effortDescriptions: { off: '关闭', custom: '自定义' }, unsupportedEfforts: ['ultra'] },
      { id: 'p/a', name: 'A', efforts: [] },
    ] }]));
  vi.stubGlobal('fetch', fetcher);
  root = createRoot(document.createElement('div'));
  await act(async () => root!.render(<Probe />));
  expect(fetcher).not.toHaveBeenCalled();
  let first!: Promise<void>;
  act(() => { first = data.refresh(false); });
  expect(data.loading).toBe(true);
  await act(async () => { await Promise.all([data.refresh(), data.refresh()]); });
  const models = data.models;
  expect(models).toEqual([
    { value: 'p/b', displayName: 'B', efforts: ['none', 'custom'], defaultEffort: 'custom', isDefault: true,
      effortDescriptions: { none: '关闭', custom: '自定义' }, unsupportedEfforts: ['ultra'] },
    { value: 'p/a', displayName: 'A', efforts: [] },
  ]);
  await act(async () => {
    finish(Response.json([{ id: 'pi', models: [] }]));
    await first;
  });
  expect(data.models).toBe(models);
  expect(data.loading).toBe(false);
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    '/api/engines?account=custom&engine=pi', '/api/engines?account=custom&engine=pi&refresh=1',
  ]);
});

it('同 ID 换引擎或登录版本不沿用旧模型和能力，迟到列表不回写，无目标禁止刷新', async () => {
  let data!: ReturnType<typeof useEngineData>;
  let done!: (response: Response) => void;
  const old = new Promise<Response>(resolve => { done = resolve; });
  const fetcher = vi.fn().mockReturnValueOnce(old).mockResolvedValueOnce(Response.json([
    { id: 'agy', models: [{ id: 'wrong' }] },
    { id: 'pi', caps: { fork: true }, models: [{ id: 'new', name: 'New' }] },
  ]));
  vi.stubGlobal('fetch', fetcher);
  function Probe({ engine, version, account }: { engine: 'pi' | 'agy'; version: string; account: string | null }) {
    data = useEngineData(engine, account, version);
    return null;
  }
  root = createRoot(document.createElement('div'));
  await act(async () => root!.render(<Probe engine="agy" version="1" account="same" />));
  let first!: Promise<void>;
  act(() => { first = data.refresh(false); });
  expect(data.loading).toBe(true);
  await act(async () => root!.render(<Probe engine="pi" version="1" account="same" />));
  expect(fetcher).toHaveBeenCalledTimes(1);
  await act(async () => data.refresh(false));
  await act(async () => {
    done(Response.json([{ id: 'agy', models: [{ id: 'old' }] }]));
    await first;
  });
  expect(data.models?.[0]?.value).toBe('new');
  expect(data.caps?.fork).toBe(true);
  await act(async () => root!.render(<Probe engine="pi" version="2" account="same" />));
  expect(data.models).toBeUndefined();
  expect(data.caps).toBeUndefined();
  await act(async () => root!.render(<Probe engine="pi" version="2" account={null} />));
  await data.refresh();
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    '/api/engines?account=same&engine=agy', '/api/engines?account=same&engine=pi',
  ]);
});

it('授权周期变化清空模型缓存，旧周期的迟到响应不回写', async () => {
  let data!: ReturnType<typeof useEngineData>;
  let done!: (response: Response) => void;
  const old = new Promise<Response>(resolve => { done = resolve; });
  const fetcher = vi.fn().mockReturnValueOnce(old).mockResolvedValueOnce(Response.json([
    { id: 'agy', models: [{ id: 'new', name: 'New' }] },
  ]));
  vi.stubGlobal('fetch', fetcher);
  function Probe({ identity }: { identity: string }) {
    data = useEngineData('agy', 'a', 'v', identity);
    return null;
  }
  root = createRoot(document.createElement('div'));
  await act(async () => root!.render(<Probe identity="home:1" />));
  let first!: Promise<void>;
  act(() => { first = data.refresh(); });
  await act(async () => root!.render(<Probe identity="home:2" />));
  expect(data.models).toBeUndefined();
  await act(async () => {
    done(Response.json([{ id: 'agy', models: [{ id: 'old', name: 'Old' }] }]));
    await first;
  });
  expect(data.models).toBeUndefined();
  await act(async () => data.refresh());
  expect(data.models?.[0]?.value).toBe('new');
});

it.each(['agy', 'codex', 'pi'] as const)('%s 区分未加载、失败、空表，刷新失败保留缓存，切号后迟到的失败不污染当前状态', async engine => {
  let data!: ReturnType<typeof useEngineData>;
  function Probe({ id }: { id: string }) {
    data = useEngineData(engine, id, 'v');
    return null;
  }
  let reject!: () => void;
  const fetcher = vi.fn().mockRejectedValueOnce(new Error('mock'))
    .mockResolvedValueOnce(Response.json([{ id: engine, models: [] }]))
    .mockResolvedValueOnce(Response.json([{ id: engine, models: [{ id: 'm', name: 'Model' }] }]))
    .mockRejectedValueOnce(new Error('mock'))
    .mockImplementationOnce(() => new Promise<Response>((_, fail) => { reject = () => fail(new Error('late')); }))
    .mockResolvedValueOnce(Response.json([{ id: 'claude', models: [] }]));
  vi.stubGlobal('fetch', fetcher);
  root = createRoot(document.createElement('div'));
  await act(async () => root!.render(<Probe id="a" />));
  expect(data).toMatchObject({ models: undefined, error: false, loading: false });
  await act(async () => data.refresh(false));
  expect(data).toMatchObject({ models: undefined, error: true, loading: false });
  await act(async () => data.refresh(false));
  expect(data).toMatchObject({ models: [], error: false, loading: false });
  await act(async () => data.refresh());
  const cached = data.models;
  expect(cached?.[0]?.value).toBe('m');
  await act(async () => data.refresh());
  expect(data.error).toBe(true);
  expect(data.models).toBe(cached);
  await act(async () => root!.render(<Probe id="b" />));
  expect(data.error).toBe(false);
  let pending!: Promise<void>;
  act(() => { pending = data.refresh(false); });
  expect(data.loading).toBe(true);
  await act(async () => root!.render(<Probe id="c" />));
  await act(async () => { reject(); await pending; });
  expect(data).toMatchObject({ models: undefined, error: false, loading: false });
  await act(async () => data.refresh(false));
  expect(data.error).toBe(true);
  // 服务端缺少目标引擎也不回退到全量读取。
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    `/api/engines?account=a&engine=${engine}`, `/api/engines?account=a&engine=${engine}`,
    `/api/engines?account=a&engine=${engine}&refresh=1`, `/api/engines?account=a&engine=${engine}&refresh=1`,
    `/api/engines?account=b&engine=${engine}`, `/api/engines?account=c&engine=${engine}`,
  ]);
});

it('从 Claude 会话打开 Pi 换号框，按目标账号加载模型，空表不显示 Claude 选项', async () => {
  const session = sampleSession({ engine: 'pi', account: 'p1' });
  const fetcher = vi.fn(async (url: string) => {
    if (url === '/api/accounts/snapshot') return Response.json(snapshot([
      { ...common('c'), family: 'claude', name: 'Claude 一号', quota: unavailable },
      { ...common('p1', 'Pi 一号'), family: 'pi', provider: 'p', providerName: 'P', authType: 'oauth', active: true, quota: unavailable },
      { ...common('p2', 'Pi 二号'), family: 'pi', provider: 'p', providerName: 'P', authType: 'oauth', quota: unavailable },
    ]));
    if (url.includes('engines')) return Response.json([{ id: 'pi', models: [] }]);
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetcher);
  const loadModels = vi.fn();
  render({
    fromSnapshot: true, accounts: null,
    current: null, view: null, running: false, pricing: emptyPricing,
    findSession: () => session, loadModels,
  });
  await flush();
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/accounts/snapshot']);
  act(() => latestApi!.openDialog(session, null));
  await flush();
  const dlg = document.querySelector('[role="dialog"]')!;
  expect(dlg.textContent).toContain('Pi 二号');
  expect(dlg.textContent).not.toContain('Claude 一号');
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/accounts/snapshot']);
  expect(dlg.querySelector('[aria-label="模型"]')).not.toBeNull();
  openModelMenu('p1');
  openModelMenu('p1');
  await flush();
  expect(dlg.textContent).toContain('该账号暂无可用模型');
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/accounts/snapshot', '/api/engines?account=p1&engine=pi']);
  expect(loadModels).not.toHaveBeenCalled();
  act(() => notifyPiModelsSaved('p2'));
  openModelMenu('p1');
  await flush();
  expect(fetcher).toHaveBeenCalledTimes(2);
  act(() => notifyPiModelsSaved('p1'));
  expect(fetcher).toHaveBeenCalledTimes(2);
  openModelMenu('p1');
  await flush();
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/accounts/snapshot', '/api/engines?account=p1&engine=pi', '/api/engines?account=p1&engine=pi']);
});

describe('额度卡压缩模型', () => {
  const stop: StopInfo = { kind: 'rate_limit', state: 'waiting', attempts: 0, reason: 'limit', at: 1, retryAt: 60_000 };
  const props: UseSessionAccountArgs = {
    accounts: sampleAccounts([{ id: 'main', name: '当前' }, { id: 'other', name: '备用' }]),
    current: sampleSession({ account: 'main' }),
    view: { id: 's1', accountSwitch: null, stop },
    running: false, pricing: emptyPricing, findSession: () => undefined,
  };
  const choices = () => latestApi!.stopHandoff?.compactChoices;

  it('选择网络定位会话实际使用的账号', () => {
    const opened = vi.fn();
    window.addEventListener('cosyee:manage-open', opened, { once: true });
    render({ ...props, engine: 'codex', current: sampleSession({ engine: 'codex', account: 'other' }) });
    latestApi!.chooseNetwork();
    expect(opened.mock.calls[0][0].detail).toEqual({ initialTab: 'accounts', initialKind: 'codex', initialAccount: 'other' });
  });

  it('交接预览未返回或失败不执行；重试后按服务端的 B 执行，旧会话迟到不覆盖', async () => {
    let release!: (value: Response) => void;
    const pending = new Promise<Response>(resolve => { release = resolve; });
    const target = { account: 'other', model: 'sonnet' };
    vi.mocked(fetch).mockImplementation(async url => {
      if (String(url).endsWith('/s1/handoff-prefs')) return pending;
      if (String(url).endsWith('/s2/handoff-prefs')) return Response.json({ main: { target } });
      return Response.json({});
    });
    render(props);
    const run = () => latestApi!.stopHandoff!.onRunNow!();
    expect(latestApi!.stopHandoff!.handoffLoading).toBe(true);
    await act(async () => { await expect(run()).rejects.toThrow('还没读到'); });
    vi.spyOn(api, 'handoffPrefs').mockRejectedValueOnce(new Error('离线'));
    render({ ...props, current: sampleSession({ id: 's2', account: 'main' }), view: { ...props.view!, id: 's2' } });
    await flush();
    await expect(run()).rejects.toThrow('还没读到');
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith('/handoff'))).toBe(false);
    act(() => latestApi!.stopHandoff!.onRetryPrefs!());
    await flush();
    release(Response.json({ main: { target: { ...target, account: 'main' } } }));
    await flush();
    expect(latestApi!.stopHandoff!.summary).toContain('备用');
    await run();
    expect(fetch).toHaveBeenCalledWith('/api/sessions/s2/handoff', expect.objectContaining({ body: JSON.stringify({ target, reset: true }) }));
  });

  it.each(['取消', '强制停止并切换'])('换号等待条%s请求失败后可以重试', async action => {
    const fetcher = vi.fn(async (url: string) => url.includes('/account') ? Response.json({ error: '网络异常' }, { status: 409 }) : Response.json({}));
    vi.stubGlobal('fetch', fetcher);
    render({ ...props, current: sampleSession({ account: 'main', accountSwitching: { to: 'other', since: 1 } }) });
    const button = () => [...host!.querySelectorAll('button')].find(b => b.textContent?.trim() === action)!;
    await act(async () => button().click());
    expect(host!.textContent).toContain('网络异常');
    fetcher.mockResolvedValueOnce(Response.json({ ok: true, forced: true, cancelled: true }));
    await act(async () => button().click());
    expect(host!.textContent).not.toContain('网络异常');
    expect(fetcher.mock.calls.filter(([url]) => url.includes('/sessions/s1/account'))).toHaveLength(2);
  });

  it('设置读取失败不开默认框，重新打开可重试', async () => {
    const flash = vi.fn();
    render({ ...props, flash });
    vi.spyOn(api, 'handoffPrefs').mockRejectedValueOnce(new Error('离线'));
    act(() => latestApi!.stopHandoff!.onOpen());
    await flush();
    expect(latestApi!.handoffDialog).toBeNull();
    expect(flash).toHaveBeenCalledWith(expect.stringContaining('读取失败'));
    act(() => latestApi!.stopHandoff!.onOpen());
    await flush();
    expect(latestApi!.handoffDialog).not.toBeNull();
  });

  it('Pi 额度等待按同账号记忆交接，不借用同名 Claude 的模型，不预取', async () => {
    vi.spyOn(api, 'handoffPrefs').mockResolvedValue({ 'pi:main': { target: { account: 'main', model: 'p/saved', effort: 'none' } } });
    render({
      ...props, engine: 'pi', current: sampleSession({ engine: 'pi', account: 'main' }),
      config: { model: 'p/live', effort: 'custom' },
      engineConfigs: { 'pi:main': { model: 'p/saved', effort: 'none' } },
      accountConfigs: { main: { model: 'sonnet', effort: 'medium' } },
    });
    await flush();
    const handoff = vi.spyOn(api, 'handoffSession');
    await act(async () => { await latestApi!.stopHandoff!.onRunNow!(); });
    expect(handoff).toHaveBeenCalledWith('s1', {
      target: expect.objectContaining({ account: 'main', model: 'p/saved', effort: 'none' }),
    }, true);
    const calls = vi.mocked(fetch).mock.calls;
    expect(calls.some(([url]) => String(url).includes('/api/engines'))).toBe(false);
    const request = calls.find(([url]) => String(url).endsWith('/sessions/s1/handoff'));
    expect(JSON.parse(String(request?.[1]?.body))).toEqual({
      reset: true,
      target: expect.objectContaining({ account: 'main', model: 'p/saved', effort: 'none' }),
    });
  });

  it('Pi 同 ID 重登使弹窗与压缩缓存同步失效，旧登录迟到的空表不覆盖新模型', async () => {
    const pending: Array<(response: Response) => void> = [];
    const fetcher = vi.fn(async (url: string) => url.includes('/api/engines')
      ? new Promise<Response>(resolve => pending.push(resolve)) : Response.json({}));
    vi.stubGlobal('fetch', fetcher);
    const current = sampleSession({ engine: 'pi', account: 'main' });
    const show = (version: string) => render({
      ...props, current, engine: 'pi', accounts: { ...props.accounts!, modelKeys: new Map([['other', version]]) },
    });
    show('1');
    act(() => latestApi!.openDialog(current, 'other'));
    openModelMenu('other');
    show('2');
    openModelMenu('other');
    expect(pending).toHaveLength(2);
    pending[1](Response.json([{ id: 'pi', models: [{ id: 'p/new', name: 'New', efforts: ['custom'], defaultEffort: 'custom' }] }]));
    await flush();
    pending[0](Response.json([{ id: 'pi', models: [] }]));
    await flush();
    expect(choices()?.[0]?.target.model).toBe('p/new');
    show('2');
    expect(choices()?.[0]?.target.model).toBe('p/new');
    show('3');
    expect(choices()).toEqual([]);
    expect(pending).toHaveLength(2);
  });

  it('压缩期间的换号事件不提供普通换号操作，也不加载候选账号', async () => {
    const loadModels = vi.fn();
    const accountSwitch = { state: 'waiting' as const, to: 'other' };
    render({ ...props, loadModels, view: { id: 's1', accountSwitch, stop: { ...stop, state: 'compacting' } } });
    await flush();
    expect(latestApi!.notice).toBeNull();
    expect(latestApi!.stopHandoff).toBeNull();
    expect(loadModels).not.toHaveBeenCalled();
    render({ ...props, view: { id: 's1', accountSwitch, stop: null } });
    expect(latestApi!.notice).not.toBeNull();
  });

  it('额度等待不预取，同一目标只读一次，卡片消失后迟到的结果不写入缓存', async () => {
    const accounts = sampleAccounts(['main', 'a', 'b', 'c', 'd'].map(id => ({ id, name: id })));
    const pending: Array<() => void> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (!url.includes('/api/engines')) return Response.json({});
      await new Promise<void>(resolve => pending.push(resolve));
      return Response.json([{ id: 'pi', models: [{ id: 'm', name: 'Model' }] }]);
    }));
    const args = { ...props, accounts, engine: 'pi' as const, current: sampleSession({ engine: 'pi', account: 'main' }) };
    render(args);
    await flush();
    expect(pending).toHaveLength(0);
    const load = latestApi!.stopHandoff!.onNeedCompactModels!;
    act(() => { load('main'); load('a'); load('a'); });
    expect(pending).toHaveLength(1);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url).filter(url => String(url).startsWith('/api/engines')))
      .toEqual(['/api/engines?account=a&engine=pi']);
    expect(latestApi!.stopHandoff!.compactModelState).toMatchObject({ account: 'a', status: 'loading' });
    render({ ...args, view: { id: 's1', accountSwitch: null, stop: { ...stop, state: 'stopped' } } });
    await act(async () => pending.forEach(resolve => resolve()));
    expect(pending).toHaveLength(1);
    expect(choices()).toEqual([]);
    render(args);
    expect(choices()).toEqual([]);
    expect(latestApi!.stopHandoff!.compactModelState).toBeUndefined();
  });

  it('切换压缩账号后忽略旧响应，失败重试按记忆优先，切换不清其它账号的缓存', async () => {
    const accounts = sampleAccounts(['main', 'a', 'b'].map(id => ({ id, name: id })));
    let finish!: () => void;
    let attempts = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (!url.includes('/api/engines')) return Response.json({});
      if (url.includes('account=a')) await new Promise<void>(resolve => { finish = resolve; });
      else if (++attempts === 1) throw new Error('mock');
      return Response.json([{ id: 'codex', models: [{ id: 'x', name: 'X' }, { id: 'y', name: 'Y' }] }]);
    }));
    render({ ...props, accounts, engine: 'codex', current: sampleSession({ account: 'main', engine: 'codex' }),
      engineConfigs: { 'codex:b': { model: 'y', effort: 'medium' } } });
    const load = (id: string) => latestApi!.stopHandoff!.onNeedCompactModels!(id);
    act(() => { load('a'); load('b'); });
    await flush();
    expect(latestApi!.stopHandoff!.compactModelState).toMatchObject({ account: 'b', status: 'failed' });
    await act(async () => { finish(); });
    expect(choices()).toEqual([]);
    await act(async () => { load('b'); });
    expect(choices()?.map(c => c.target)).toEqual([{ account: 'b', model: 'y' }, { account: 'b', model: 'x' }]);
    act(() => { load('a'); load('b'); });
    await act(async () => { finish(); });
    expect(attempts).toBe(2);
    expect(choices()?.map(c => c.target.account)).toEqual(['b', 'b']);
  });

  it('Claude 目标加载失败允许重试，切换身份或引擎后旧回执不能写回', async () => {
    const guards: Array<() => boolean> = [];
    const resolve: Array<(ok: boolean) => void> = [];
    const loadModels = vi.fn((_id: string, accept?: () => boolean) => {
      guards.push(accept!);
      return new Promise<boolean>(done => resolve.push(done));
    });
    const args = { ...props, loadModels };
    render(args);
    const load = () => { latestApi!.stopHandoff!.onNeedCompactModels!('other'); };
    act(load);
    expect(guards[0]!()).toBe(true);
    await act(async () => resolve[0]!(false));
    expect(latestApi!.stopHandoff!.compactModelState?.status).toBe('failed');
    act(load);
    render({ ...args, accounts: null });
    render(args);
    expect(guards[1]!()).toBe(false);
    await act(async () => resolve[1]!(true));
    expect(latestApi!.stopHandoff!.compactModelState).toBeUndefined();
    act(load);
    render({ ...args, engine: 'pi', current: sampleSession({ engine: 'pi', account: 'main' }) });
    expect(guards[2]!()).toBe(false);
    await act(async () => resolve[2]!(true));
    expect(latestApi!.stopHandoff!.compactModelState).toBeUndefined();
    expect(choices()).toEqual([]);
  });

  it('同一在途模型请求的消费者守卫：任一失效或抛错不影响仍有效者', () => {
    const live = () => true;
    expect(hasLiveConsumer([() => false, live])).toBe(true);
    expect(hasLiveConsumer([() => { throw new Error('gone'); }, live])).toBe(true);
    expect(hasLiveConsumer([() => false, () => { throw new Error('gone'); }])).toBe(false);
  });

  it('授权周期变化清旧弹窗与交接状态，迟到的旧 prefs 不能回写新周期', async () => {
    let resolvePrefs!: (r: Response) => void;
    const pendingPrefs = new Promise<Response>(done => { resolvePrefs = done; });
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url.includes('/api/handoff-prefs')) return pendingPrefs;
      if (url.includes('by-account')) return Promise.resolve(Response.json({ segments: [] }));
      return Promise.resolve(Response.json({}));
    }));
    const accounts = sampleAccounts([{ id: 'main', name: '当前' }, { id: 'other', name: '备用' }]);
    const current = sampleSession({ account: 'main' });
    const args = { ...props, accounts, current, identity: 'home:1' };
    render(args);
    await flush();
    act(() => latestApi!.openDialog(current, 'other'));
    expect(latestApi!.dialog).not.toBeNull();
    act(() => latestApi!.onHandoff!());
    expect(latestApi!.handoffDialog).toBeNull();
    render({ ...args, identity: 'home:2' });
    expect(latestApi!.dialog).toBeNull();
    expect(latestApi!.handoffDialog).toBeNull();
    await act(async () => { resolvePrefs(Response.json({ claude: {} })); });
    await flush();
    expect(latestApi!.handoffDialog).toBeNull();
  });

  it('Claude 按当前会话账号排除，复用模型列表与映射名，并按动作保存或清除目标', async () => {
    const loadModels = vi.fn();
    const args = {
      ...props, loadModels, current: sampleSession({ account: 'other' }),
      view: { id: 's1', accountSwitch: null, stop: { ...stop, account: 'main' } },
    };
    render(args);
    await flush();
    expect(loadModels).not.toHaveBeenCalled();
    act(() => latestApi!.stopHandoff!.onOpen());
    await flush();
    expect(loadModels).not.toHaveBeenCalled();
    openModelMenu('main', true);
    expect(loadModels.mock.calls).toEqual([['main', expect.any(Function)]]);
    expect(loadModels.mock.calls[0]![1]()).toBe(true);
    expect(choices()).toEqual([]);
    render({ ...args, models: {
      other: { list: [{ value: 'opus', displayName: 'Opus' }], map: null },
      main: { list: null, map: {
        alias: { sonnet: { id: 'provider/default', label: '映射模型' } },
        extra: [{ id: 'provider/fast', label: '快速模型' }],
      } },
    } });
    const target = { account: 'main', model: 'sonnet' };
    expect(choices()).toEqual([
      { target, label: '当前 · 映射模型' },
      { target: { account: 'main', model: 'provider/fast' }, label: '当前 · 快速模型' },
    ]);
    await latestApi!.stopHandoff!.onResetAction('compact', target);
    await latestApi!.stopHandoff!.onResetAction('switch');
    const calls = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/api/sessions/s1/retry-action'));
    expect(calls.map(([, init]) => [init?.method, JSON.parse(String(init?.body))])).toEqual([
      ['POST', { action: 'compact', compact: target }], ['POST', { action: 'switch' }],
    ]);
  });

  it('Claude 只展示已有的其它账号模型，未登录、过期、停用或只剩当前账号时无选项', async () => {
    const accounts = sampleAccounts([
      { id: 'main', name: '当前' }, { id: 'other', name: '备用' }, { id: 'off', name: '停用' },
      { id: 'out', name: '未登录' }, { id: 'expired', name: '已过期' },
    ]);
    accounts.list[2]!.disabled = true;
    accounts.list[3]!.loggedIn = false;
    accounts.list[4]!.loginExpiresAt = 1;
    const loadModels = vi.fn();
    const src = { list: [{ value: 'sonnet', displayName: 'Sonnet', description: 'Sonnet 5 · 模型介绍' }], map: null };
    const models = Object.fromEntries(accounts.list.map(a => [a.id, src]));
    render({ ...props, accounts, current: sampleSession({}), models, loadModels });
    await flush();
    expect(loadModels).not.toHaveBeenCalled();
    expect(choices()).toEqual([{ target: { account: 'other', model: 'sonnet' }, label: '备用 · Sonnet 5' }]);
    render({ ...props, accounts: { ...accounts, list: accounts.list.filter(a => a.id !== 'other') }, models, loadModels });
    expect(choices()).toEqual([]);
  });

  it.each(['agy', 'codex', 'pi'] as const)('%s 额度等待不探测，手动展开按目标加载，空表不冒出 Claude 模型', async engine => {
    const fetcher = vi.fn(async (url: string) => {
      if (!url.includes('/api/engines')) return Response.json({});
      return Response.json([
        { id: 'claude', models: [{ id: 'opus', name: 'Opus' }] },
        { id: engine, models: url.includes('empty') ? [] : [{ id: 'vendor/m', name: '引擎模型' }] },
      ]);
    });
    vi.stubGlobal('fetch', fetcher);
    const accounts = sampleAccounts([
      { id: 'main', name: '当前' }, { id: 'other', name: '备用' }, { id: 'empty', name: '空表' },
    ]);
    const args = { ...props, accounts, engine, current: sampleSession({ account: 'main', engine }), loadModels: vi.fn() };
    const urls = () => fetcher.mock.calls.map(([url]) => url).filter(url => url.includes('/api/engines'));
    render({ ...args, view: { id: 's1', accountSwitch: null, stop: { ...stop, kind: 'transient' } } });
    await flush();
    expect(urls()).toEqual([]);
    render(args);
    await flush();
    expect(urls()).toEqual([]);
    expect(choices()).toEqual([]);
    expect(latestApi!.stopHandoff!.compactAccounts).toEqual([{ account: 'other', label: '备用' }, { account: 'empty', label: '空表' }]);
    act(() => latestApi!.openDialog(args.current, 'other'));
    await flush();
    expect(urls()).toEqual([]);
    openModelMenu('other');
    await flush();
    openModelMenu('other');
    expect(urls()).toEqual([`/api/engines?account=other&engine=${engine}`]);
    await pickAccount('空表');
    expect(urls()).toEqual([`/api/engines?account=other&engine=${engine}`]);
    openModelMenu('empty');
    await flush();
    await pickAccount('备用');
    expect(urls()).toEqual([`/api/engines?account=other&engine=${engine}`, `/api/engines?account=empty&engine=${engine}`]);
    await pickAccount('空表');
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('该账号暂无可用模型');
    const submit = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent === '仅切换')!;
    expect(submit.disabled).toBe(true);
    await pickAccount('备用');
    expect(args.loadModels).not.toHaveBeenCalled();
    await act(async () => { latestApi!.stopHandoff!.onNeedCompactModels!('empty'); });
    expect(latestApi!.stopHandoff!.compactModelState).toMatchObject({ account: 'empty', status: 'ready' });
    await act(async () => { latestApi!.stopHandoff!.onNeedCompactModels!('other'); });
    expect(urls()).toHaveLength(2);
    expect(choices()).toEqual([{ target: { account: 'other', model: 'vendor/m' }, label: '备用 · 引擎模型' }]);
    render({ ...args, view: { id: 's1', accountSwitch: null, stop: { ...stop, onReset: 'switch' } } });
    await flush();
    expect(urls()).toHaveLength(2);
  });
});

describe('useSessionAccount: accountMissing 自动弹框与拦截重开', () => {
  it('打开 accountMissing 会话自动弹出一次切换框；关闭后不重复弹；切走再切回可再弹；单账号也显示 headerMark', async () => {
    const accounts = sampleAccounts([{ id: 'w1', name: 'Work1', active: true }]);
    const missing = sampleSession({ id: 's-miss', account: 'removed01', accountMissing: true });
    const normal = sampleSession({ id: 's-ok', account: 'w1' });
    const baseArgs: Omit<UseSessionAccountArgs, 'current'> = {
      accounts,
      view: null,
      running: false,
      pricing: emptyPricing,
      findSession: (id) => (id === missing.id ? missing : id === normal.id ? normal : undefined),
    };

    render({ ...baseArgs, current: missing });
    await flush();

    // 自动弹出切换框，原账号显示「已移除的账号」
    const dlg = document.querySelector('[role="dialog"]');
    expect(dlg).not.toBeNull();
    expect(dlg!.textContent).toContain('已移除的账号');
    // 单账号但 accountMissing 时标题栏标记仍显示
    expect(host!.querySelector('[data-testid="header-mark"]')?.textContent).toBe('已移除的账号');

    // 用户关闭不选
    const cancelBtn = [...dlg!.querySelectorAll('button')].find((b) => b.textContent?.trim() === '取消')!;
    act(() => { cancelBtn.click(); });
    await flush();
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // 同会话再次渲染不会重复自动弹出
    render({ ...baseArgs, current: { ...missing } });
    await flush();
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // 发送拦截调用 openDialog 可重新弹出
    act(() => { latestApi!.openDialog(missing, null); });
    await flush();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    // 关闭后切到普通会话，再切回 accountMissing 会话，会重新自动弹一次
    const cancelBtn2 = [...document.querySelector('[role="dialog"]')!.querySelectorAll('button')].find((b) => b.textContent?.trim() === '取消')!;
    act(() => { cancelBtn2.click(); });
    await flush();
    render({ ...baseArgs, current: normal });
    await flush();
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    render({ ...baseArgs, current: missing });
    await flush();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it.each(['claude', 'codex', 'pi'] as const)('%s 停止提示条和切换账号框都使用服务端建议账号', async engine => {
    const accounts = sampleAccounts([
      { id: 'default', name: 'Main', active: true },
      { id: 'b1', name: 'Backup' },
    ]);
    const stop: StopInfo = {
      kind: 'rate_limit',
      reason: 'limit',
      attempts: 0,
      state: 'waiting',
      retryAt: Date.now() + 600_000,
      at: Date.now(),
      account: 'default',
      suggest: { account: 'b1', remainPct: 80 },
      onReset: 'switch',
    };
    const cur = sampleSession({ id: 's1', account: 'default', engine });
    const props = {
      accounts, engine,
      current: cur,
      view: { id: 's1', accountSwitch: null, stop },
      running: false,
      pricing: emptyPricing,
      findSession: () => cur,
    };
    const windows = [{ key: 'week', label: '本周', percent: 20, severity: 'normal' as const, resetsAt: null, adviceUntil: Date.now() + 60000 }];
    render(props);
    await flush();
    expect(latestApi!.stopHandoff?.switchSummary).not.toContain('Backup');
    render({ ...props, accounts: { ...accounts, quotas: { b1: windows } } });
    await flush();
    expect(latestApi!.stopHandoff?.onSwitchNow).toBeTruthy();
    expect(latestApi!.stopHandoff?.switchSummary).toContain('Backup');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    act(() => { latestApi!.stopHandoff!.onSwitchNow!(); });
    await flush();
    const dlg = document.querySelector('[role="dialog"]');
    expect(dlg).not.toBeNull();
    expect(dlg!.textContent).toContain('切换执行账号');
    // 建议账号排在最前且已选中，框里能直接点「立即执行」换号重跑
    const picked = dlg!.querySelector('.cz-swacct__opt.is-selected');
    expect(picked?.textContent).toContain('Backup');
    expect([...dlg!.querySelectorAll('button')].some((b) => b.textContent === '立即执行')).toBe(true);
  });

  it('隐藏后的 default 被绑定时也显示「已移除的账号」而非「默认账号」', async () => {
    const accounts = sampleAccounts([{ id: 'w1', name: 'Work1', active: true }]);
    const missingDef = sampleSession({ id: 's-def', account: 'default', accountMissing: true });
    render({
      accounts,
      current: missingDef,
      view: null,
      running: false,
      pricing: emptyPricing,
      findSession: () => missingDef,
    });
    await flush();
    const dlg = document.querySelector('[role="dialog"]');
    expect(dlg).not.toBeNull();
    expect(dlg!.textContent).toContain('已移除的账号');
    expect(host!.querySelector('[data-testid="header-mark"]')?.textContent).toBe('已移除的账号');
  });
});

describe('交接只等待主会话安全点', () => {
  const accounts = sampleAccounts([{ id: 'a', name: 'Main' }]);
  const session = sampleSession({ account: 'a', engine: 'codex' });
  const base = {
    accounts, engine: 'codex', engineAccounts: { codex: accounts }, current: session, running: true,
    pricing: emptyPricing, findSession: () => undefined,
    config: { engine: 'codex', model: 'astra', effort: 'persistent' },
  } satisfies Omit<UseSessionAccountArgs, 'view'>;
  const jobs = (...states: DelegateJobInfo['state'][]): DelegateJobInfo[] => states.map((state, i) => ({
    toolUseId: 'tool' + i, conversationId: 'c' + i, description: '任务', background: i !== 0,
    state, startedAt: 1, pending: 0, tail: '',
  }));
  const view = { id: session.id, stop: null, waiting: null, delegatesKnown: true, delegates: jobs('running', 'resuming', 'done', 'paused', 'error', 'stopped') };
  const open = async () => {
    act(() => latestApi!.onHandoff!());
    await flush();
  };
  it.each([['attention', true], ['error', false]] as const)('其他会话换号按停止事实显示立即执行，不推断 %s 点', async (dot, actionableStop) => {
    const other = { ...session, id: 'other', dot, actionableStop, running: false };
    const pool = sampleAccounts([{ id: 'a', name: 'Main' }, { id: 'b', name: 'Backup' }]);
    render({ ...base, accounts: pool, engineAccounts: { codex: pool }, view, findSession: id => id === other.id ? other : undefined });
    act(() => latestApi!.rowAccountOf(other)!.onSwitch!(other));
    await flush();
    const dialog = document.querySelector('[role="dialog"]')!;
    expect([...dialog.querySelectorAll('button')].some(b => b.textContent === '立即执行')).toBe(actionableStop);
  });
  const hint = () => document.querySelector('.cz-handoff__running')?.textContent;
  const submit = () => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
    .find(b => b.textContent === '交给新会话')!;

  async function openStream(status: 'starting' | 'running') {
    const on = vi.spyOn(socket, 'on');
    const onReconnect = vi.spyOn(socket, 'onReconnect');
    vi.spyOn(api, 'history').mockResolvedValue({ entries: [] });
    vi.spyOn(api, 'browserCards').mockResolvedValue({ cards: [] });
    vi.spyOn(api, 'context').mockResolvedValue(null);
    function Stream() {
      const { view } = useSessionStream(session.id, session.cwd, false);
      return <Harness {...base} view={view} running={view?.status === 'running' || view?.status === 'starting'} />;
    }
    root = createRoot(document.createElement('div'));
    await act(async () => root!.render(<Stream />));
    const emit = on.mock.calls[0]![0];
    act(() => emit({ t: 'status', sessionId: session.id, status }));
    await open();
    return { emit, reconnect: onReconnect.mock.calls[0]![0] };
  }

  it('主轮启动时委派快照未到或为空都可交接', async () => {
    const { emit } = await openStream('starting');
    expect(hint()).toContain('主会话到达安全点后自动交接');
    expect(submit().disabled).toBe(false);
    act(() => emit({ t: 'delegates', sessionId: session.id, jobs: [] }));
    expect(hint()).toContain('主会话到达安全点后自动交接');
    expect(submit().disabled).toBe(false);
  });

  it.each([
    { delegates: 2, awaited: 0, queued: 1 },
    { delegates: 2, awaited: 1, queued: 0 },
  ] as const)('重连前后均不提示委派人数，排队和后台任务不阻止交接：%j', async (waiting) => {
    const { emit, reconnect } = await openStream('running');
    const sessionId = session.id;
    act(() => {
      emit({ t: 'waiting', sessionId, waiting });
      emit({ t: 'delegates', sessionId, jobs: jobs('running', 'resuming') });
    });
    expect(hint()).toContain('主会话到达安全点后自动交接');
    expect(submit().disabled).toBe(false);
    await act(async () => reconnect());
    expect(hint()).not.toContain('2 个子代理');
    act(() => {
      emit({ t: 'status', sessionId, status: 'running' });
      emit({ t: 'queue', sessionId, items: [] });
      emit({ t: 'delegates', sessionId, jobs: jobs('resuming', 'done') });
    });
    expect(hint()).toContain('主会话到达安全点后自动交接');
    expect(submit().disabled).toBe(false);
    act(() => emit({ t: 'waiting', sessionId, waiting }));
    expect(hint()).toContain('主会话到达安全点后自动交接');
    expect(submit().disabled).toBe(false);
  });

  it('暂停委派和旧快照中的剩余人数都不改变交接提示', async () => {
    const snapshot = { ...view, delegates: jobs('paused', 'done', 'error', 'stopped') };
    render({ ...base, view: snapshot });
    await open();
    expect(hint()).toContain('主会话到达安全点后自动交接');
    render({ ...base, view: { ...snapshot, handoff: { state: 'wrapping', remaining: 2 } } });
    expect(hint()).toContain('主会话到达安全点后自动交接');
  });

  it.each([true, false])('Codex waiting 为空时按 running / resuming / paused 快照交接，主轮执行中=%s', async (running) => {
    render({ ...base, running, view });
    await open();
    expect(!!hint()).toBe(running);
    expect(submit().disabled).toBe(false);
    await act(async () => submit().click());
    const requests = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/sessions/s1/handoff'));
    expect(requests).toHaveLength(1);
    expect(requests[0][1]?.method).toBe('POST');
    expect(JSON.parse(String(requests[0][1]?.body))).toEqual({
      target: expect.objectContaining({ account: 'a', engine: 'codex' }),
    });
  });

  it('委派快照和旧等待数不影响提交；无委派的忙碌会话仍可交接', async () => {
    const waiting = { delegates: 1, awaited: 0, queued: 0 };
    const stale = { ...view, delegatesKnown: false };
    render({ ...base, view: stale });
    await open();
    expect(hint()).toContain('主会话到达安全点后自动交接');
    expect(submit().disabled).toBe(false);
    render({ ...base, running: false, view: stale });
    expect(hint()).toBeUndefined();
    render({ ...base, view: { ...stale, waiting } });
    expect(hint()).toContain('主会话到达安全点后自动交接');
    expect(submit().disabled).toBe(false);
    render({ ...base, view: { ...view, waiting, delegates: jobs('done', 'error', 'stopped') } });
    expect(hint()).toContain('主会话到达安全点后自动交接');
    expect(submit().disabled).toBe(false);
    render({ ...base, running: false, view: { ...view, delegates: [] } });
    expect(hint()).toBeUndefined();
    expect(submit().disabled).toBe(false);
  });

  it('Agy 的 awaited 与委派均不影响安全点提示，额外任务不阻止交接', async () => {
    const fetcher = vi.fn(async (url: string) => url.includes('/api/engines')
      ? Response.json([{ id: 'agy', models: [{ id: 'm', name: 'Model' }] }])
      : Response.json({}));
    vi.stubGlobal('fetch', fetcher);
    const current = sampleSession({ account: 'a', engine: 'agy' });
    const props = { ...base, engine: 'agy' as const, engineAccounts: { agy: accounts }, current, config: null };
    const waiting = { delegates: 3, awaited: 3, queued: 0 };
    render({ ...props, view: { ...view, waiting } });
    await open();
    expect(hint()).toContain('主会话到达安全点后自动交接');
    // 没有可沿用的模型时仍需先选到有效模型。
    expect(submit().disabled).toBe(true);
    const urls = () => fetcher.mock.calls.map(([url]) => url).filter(url => url.includes('/api/engines'));
    expect(urls()).toEqual([]);
    openModelMenu('a', true);
    await flush();
    expect(urls()).toEqual(['/api/engines?account=a&engine=agy']);
    expect(submit().disabled).toBe(false);
    render({ ...props, view: { ...view, waiting: { ...waiting, awaited: 4 } } });
    expect(hint()).toContain('主会话到达安全点后自动交接');
    expect(submit().disabled).toBe(false);
  });

  it('压缩、换号、其他后台工作、待处理消息或已开始的交接不阻止提交', async () => {
    const waiting = { delegates: 2, awaited: 0, queued: 0 };
    const compression = { phase: 'compact', origin: 'manual', startedAt: 1 } as const;
    const cases: Partial<NonNullable<UseSessionAccountArgs['view']>>[] = [
      { compression },
      { stop: { state: 'compacting', kind: 'rate_limit', reason: 'limit', attempts: 0, at: 1 } },
      { accountSwitch: { state: 'waiting', to: 'b' } },
      { waiting: { ...waiting, awaited: 1 } },
      { waiting: { ...waiting, queued: 1 } },
      { queue: [{ id: 'q', text: '待处理', mode: 'later', at: 1 }] },
      { handoff: { state: 'wrapping', remaining: 0 } },
      { handoff: { state: 'preparing' } },
    ];
    render({ ...base, view });
    await open();
    for (const patch of cases) {
      render({ ...base, view: { ...view, ...patch } });
      if (patch.handoff?.state === 'wrapping') expect(hint()).toContain('主会话到达安全点后自动交接');
      if (patch.handoff?.state === 'preparing') expect(hint()).toBeUndefined();
      expect(submit().disabled).toBe(false);
    }
    await act(async () => submit().click());
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/handoff'))).toHaveLength(1);
  });

  it('取消使用原会话 DELETE，切换后旧进度不得串入，完成后只在点击时打开新会话', async () => {
    const selectSession = vi.fn();
    const props = { ...base, selectSession, view: { ...view, handoff: { state: 'wrapping' as const, remaining: 0 } } };
    render(props);
    expect(host!.textContent).toContain('等待主会话到达安全点');
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ok: true, cancelled: true }));
    await act(async () => host!.querySelector('button')!.click());
    expect(fetch).toHaveBeenCalledWith('/api/sessions/s1/handoff', expect.objectContaining({ method: 'DELETE' }));
    expect(host!.textContent).toContain('取消中');
    render({ ...props, current: { ...session, id: 's2' } });
    expect(host!.querySelector('.is-handoff')).toBeNull();
    expect(latestApi!.transferring).toBe(false);
    render({ ...props, view: { ...view, handoff: { state: 'done', newSessionId: 'next' } } });
    expect(selectSession).not.toHaveBeenCalled();
    act(() => host!.querySelector('button')!.click());
    expect(selectSession).toHaveBeenCalledWith('next', session.cwd);
  });

  it('重连补发同一结果不重开已关闭的提示，补发新的交接结果时重新显示', () => {
    const failed = (error: string) => render({ ...base, view: { ...view, handoff: { state: 'failed', error } } });
    failed('投递失败');
    act(() => host!.querySelector('button')!.click());
    expect(fetch).toHaveBeenCalledWith('/api/sessions/s1/handoff?dismiss=1', expect.objectContaining({ method: 'DELETE' }));
    failed('投递失败');
    expect(host!.querySelector('.is-handoff')).toBeNull();
    failed('目标账号不可用');
    expect(host!.textContent).toContain('目标账号不可用');
  });

  it('知道了立即隐藏，服务端清理失败可再点', async () => {
    vi.spyOn(api, 'dismissHandoff').mockRejectedValueOnce(new Error('网络错误'));
    render({ ...base, view: { ...view, handoff: { state: 'failed', error: '投递失败' } } });
    act(() => host!.querySelector('button')!.click());
    expect(host!.querySelector('.is-handoff')).toBeNull();
    await flush();
    expect(host!.textContent).toContain('网络错误');
    expect(host!.textContent).toContain('知道了');
  });

  it('停止提示条的设置只保存偏好，不发起交接', async () => {
    const stop: StopInfo = { kind: 'rate_limit', reason: 'limit', state: 'waiting', attempts: 0, at: 1, account: 'a' };
    render({ ...base, view: { ...view, stop } });
    await flush();
    act(() => latestApi!.stopHandoff!.onOpen());
    await flush();
    const save = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent === '保存')!;
    expect(hint()).toBeUndefined();
    await act(async () => save.click());
    const saveRequest = vi.mocked(fetch).mock.calls.find(([url, init]) => url === '/api/handoff-prefs/a' && init?.method === 'PUT');
    expect(JSON.parse(String(saveRequest?.[1]?.body))).toEqual({
      engine: 'codex', target: expect.objectContaining({ account: 'a', engine: 'codex' }),
    });
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith('/handoff'))).toBe(false);
  });

  it.each([
    ['attention', 0, '等待主会话到达安全点'],
    ['running', 0, '等待主会话到达安全点'],
    ['waiting', 1, '等待主会话到达安全点'],
  ] as const)('侧栏其他会话状态点为 %s 时由服务端校验，不继承当前会话进度', async (dot, wrapping, message) => {
    const flash = vi.fn();
    const selectSession = vi.fn();
    const other = { ...session, id: 'other', dot, running: true };
    render({ ...base, flash, selectSession, findSession: id => id === other.id ? other : undefined,
      view: { ...view, handoff: { state: 'wrapping', remaining: 2 } } });
    act(() => latestApi!.rowAccountOf(other)!.onHandoff!(other));
    await flush();
    expect(submit().disabled).toBe(false);
    expect(hint()).toContain('主会话到达安全点后自动交接');
    expect(hint()).not.toContain('2 个子代理');
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: '账号不可用' }, { status: 409 }));
    await act(async () => submit().click());
    expect(fetch).toHaveBeenCalledWith('/api/sessions/other/handoff', expect.objectContaining({ method: 'POST' }));
    expect(document.querySelector('.cz-handoff__err')?.textContent).toContain('账号不可用');
    expect(submit().disabled).toBe(false);
    expect(flash).not.toHaveBeenCalled();
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ok: true, wrapping }, { status: 202 }));
    await act(async () => submit().click());
    expect(flash).toHaveBeenCalledWith(`${message}，可在原会话查看进度或取消交接`);
    expect(selectSession).not.toHaveBeenCalled();
    expect(host!.textContent).toContain('等待主会话到达安全点');
  });
});

describe('侧栏按会话引擎解析账号', () => {
  const agy = sampleSession({ id: 'agy', engine: 'agy', account: 'shared' });
  const pool = sampleAccounts([{ id: 'shared', name: 'Agy Main' }, { id: 'other', name: 'Agy Backup' }]);
  function setup(target: AccountList | null, single = false, engineConfigs?: UseSessionAccountArgs['engineConfigs']) {
    const accounts = sampleAccounts([{ id: 'shared', name: 'Claude Main' }, ...(single ? [] : [{ id: 'gone', name: 'Claude Backup' }])]);
    render({
      accounts, engineConfigs, engineAccounts: { claude: accounts, agy: target },
      current: sampleSession({ account: 'shared' }), view: null, running: false,
      pricing: emptyPricing, findSession: id => id === agy.id ? agy : undefined,
    });
    return latestApi!.rowAccountOf(agy);
  }

  it.each(['展开', '默认', '空表'])('Claude 会话交给 Agy：%s，按目标引擎和账号提交或提示', async mode => {
    const fetcher = vi.fn(async (url: string, _init?: RequestInit) => Response.json(url.includes('/api/engines')
      ? [{ id: 'agy', models: mode === '空表' ? [] : [{ id: 'm', name: 'Model' }, { id: 'alt', name: 'Alt' }] }] : {}));
    vi.stubGlobal('fetch', fetcher);
    setup(sampleAccounts([{ id: 'other', name: 'Agy Backup' }]), false,
      mode === '默认' ? { 'agy:': { model: 'm', effort: 'medium' } } : undefined);
    const session = sampleSession({ engine: 'claude', account: 'shared' });
    act(() => latestApi!.rowAccountOf(session)!.onHandoff!(session));
    await flush();
    const click = async (text: string) => {
      const button = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
        .find(b => b.textContent?.trim() === text)!;
      await act(async () => button.click());
    };
    await pickSelect(document.querySelector<HTMLElement>('[aria-label="会话引擎"]')!, 'agy');
    const submit = () => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent?.trim() === '交给新会话')!;
    const urls = () => fetcher.mock.calls.map(([url]) => url).filter(url => url.includes('/api/engines'));
    expect(urls()).toEqual([]);
    if (mode !== '默认') {
      expect(submit().disabled).toBe(true);
      const trigger = document.querySelector<HTMLElement>('[aria-label="新会话用模型"]')!;
      await openSelect(trigger);
      await flush();
      expect(urls()).toEqual(['/api/engines?account=other&engine=agy']);
      if (mode === '空表') {
        expect(document.body.textContent).toContain('该账号暂无可用模型');
        expect(submit().disabled).toBe(true);
        await click('交给新会话');
        expect(fetcher.mock.calls.some(([url]) => url.endsWith('/sessions/s1/handoff'))).toBe(false);
        return;
      }
      await pickSelect(trigger, 'alt');
    }
    expect(submit().disabled).toBe(false);
    await click('交给新会话');
    expect(urls()).toEqual(mode === '默认' ? [] : ['/api/engines?account=other&engine=agy']);
    const request = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith('/sessions/s1/handoff'));
    expect(JSON.parse(String(request?.[1]?.body))).toEqual({
      target: expect.objectContaining({ engine: 'agy', account: 'other', model: mode === '默认' ? 'm' : 'alt' }),
    });
  });

  it.each([false, true])('Claude 单账号=%s 时 Agy 多账号可换号且同 ID 不串名', async (single) => {
    const menu = setup(pool, single);
    expect(rowAccountText(agy, menu)).toBe('Agy Main');
    expect(rowAccountText({ ...agy, accountSwitching: { to: 'other', since: 1 } }, menu)).toBe('切换中 → Agy Backup');
    act(() => menu!.onSwitch!(agy));
    await flush();
    expect(document.querySelector('.cz-swacct__from')?.textContent).toBe('Agy Main');
    expect(document.body.textContent).toContain('Agy Backup');
    expect(document.body.textContent).not.toContain('已移除的账号');
  });

  it('单账号隐藏副标题和换号，交接只读显示会话标题，目标仍显示 Agy 账号名', async () => {
    const menu = setup({ ...pool, list: pool.list.slice(0, 1) });
    expect(rowAccountText(agy, menu)).toBeNull();
    expect(menu?.onSwitch).toBeUndefined();
    expect(menu?.labelOf('shared')).toBe('Agy Main');
    act(() => menu!.onHandoff!(agy));
    await flush();
    expect(document.querySelector('.cz-handoff__from-name')?.textContent).toBe(agy.title);
    expect(document.querySelector('[aria-label="新会话用账号"]')?.textContent).toContain('Agy Main');
    expect(document.body.textContent).not.toContain('已移除的账号');
  });

  it('列表未就绪不显示行账号，换号框等待加载时显示原 ID', () => {
    expect(setup(null)).toBeUndefined();
    act(() => latestApi!.openDialog(agy, null));
    expect(document.querySelector('.cz-swacct__from')?.textContent).toBe('shared');
    expect(document.body.textContent).not.toContain('已移除的账号');
  });

  it('原账号已移除且只剩一个未停用账号仍可切换', () => {
    setup({ ...pool, list: [pool.list[0], { ...pool.list[1], disabled: true }] });
    const missing = { ...agy, account: 'gone', accountMissing: true };
    const menu = latestApi!.rowAccountOf(missing);
    expect(rowAccountText(missing, menu)).toBe('已移除的账号');
    expect(menu?.onSwitch).toBeDefined();
  });
});

describe('绑定失效与显式重绑', () => {
  const pool = sampleAccounts([{ id: 'new', name: '新账号' }, { id: 'old', name: '旧账号' }]);
  pool.list[1].disabled = true;

  it('绑定缺失、停用或标记 missing 不回退到 active，也不在无目标时查引擎', async () => {
    expect(selectedAccount(pool)?.id).toBe('new');
    expect(selectedAccount(pool, 'old')).toBeUndefined();
    expect(selectedAccount(pool, 'absent')).toBeUndefined();
    expect(selectedAccount(pool, 'new', true)).toBeUndefined();
    expect(selectedAccount({ ...pool, unknownLogin: new Set(['new']) }, 'new')).toBeUndefined();
    expect(selectedAccount({ ...pool, list: [{ ...pool.list[0]!, loginExpiresAt: 1 }] }, 'new')).toBeUndefined();
    function Probe() {
      useEngineData('agy', null, '');
      return null;
    }
    root = createRoot(document.createElement('div'));
    await act(async () => root!.render(<Probe />));
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['agy', 'codex', 'pi'] as const)('%s 原绑定停用后只剩一个账号，明确确认后才改绑', async engine => {
    const current = sampleSession({ engine, account: 'old' });
    const fetcher = vi.fn(async (url: string, _init: RequestInit) => {
      if (url === `/api/engines?account=new&engine=${engine}`) return Response.json([{ id: engine, models: [{ id: 'm', name: 'M' }] }]);
      if (url === '/api/sessions/s1/account') return Response.json({ ok: true });
      return Response.json({ segments: [] });
    });
    vi.stubGlobal('fetch', fetcher);
    render({ accounts: pool, engine, current, view: null, running: false, pricing: emptyPricing, findSession: () => current });
    await flush();
    expect(latestApi!.rowAccountOf(current)?.onSwitch).toBeDefined();
    expect(latestApi!.headerMark?.label).toBe('旧账号');
    const writes = () => fetcher.mock.calls.filter(([, init]) => init.method === 'POST');
    expect(writes()).toHaveLength(0);
    const button = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent === '仅切换')!;
    expect(button.disabled).toBe(false);
    const reads = () => fetcher.mock.calls.filter(([url]) => url.startsWith('/api/engines'));
    expect(reads()).toHaveLength(0);
    await pickAccount('新账号');
    expect(reads()).toHaveLength(0);
    openModelMenu('new');
    await flush();
    expect(reads().map(([url]) => url)).toEqual([`/api/engines?account=new&engine=${engine}`]);
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    expect(writes()).toHaveLength(1);
    expect(writes()[0][0]).toBe('/api/sessions/s1/account');
    expect(JSON.parse(String(writes()[0][1].body))).toMatchObject({ account: 'new', model: 'm' });
  });

  it('同 id 按族区分；未知不是退出，也不作为可执行候选', async () => {
    const row = common('same');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(snapshot([
      { ...row, family: 'claude', name: 'Claude', quota: unavailable },
      { ...row, family: 'pi', login: { ...row.login, status: 'unknown' }, provider: 'p', providerName: 'P', authType: 'oauth', quota: unavailable },
    ]))));
    render({ fromSnapshot: true, engine: 'pi', accounts: null, current: null, view: null, running: false, pricing: emptyPricing, findSession: () => undefined });
    await flush();
    expect(latestApi!.draftAccounts!.targets[0]).toMatchObject({ id: 'same', disabled: true, note: '登录状态未知' });
  });
});

describe('选择执行账号额度', () => {
  const accounts = sampleAccounts([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]);
  const props = { accounts, current: null, view: null, running: false, pricing: emptyPricing, findSession: () => undefined };

  it.each(['agy', 'codex'] as const)('%s 草稿按账号读取额度窗口', (engine) => {
    const windows = [{ key: 'week', label: '本周', percent: 40, severity: 'normal' as const, resetsAt: null }];
    const data = { ...accounts, quotas: { b: windows } };
    render({ ...props, engine, accounts: data, current: sampleSession({ engine, account: 'a' }) });
    expect(latestApi!.draftAccounts!.targets.map(t => t.quota)).toEqual([null, windows]);
  });

  it('Pi 草稿无额度信息时返回 null', () => {
    const data = { ...accounts, quotas: { a: null } };
    render({ ...props, engine: 'pi', accounts: data });
    expect(latestApi!.draftAccounts!.targets[0].quota).toBeNull();
  });

  it('Kiro 只有有效的 ok 月度窗口参与选号：零用量可推荐，超额用尽，非法或失效样本未知', () => {
    function kiro(id: string, used: number, limit: number, status: 'ok' | 'failed' | 'expired' | 'resetPending' = 'ok'): MockRow {
      const info = { subscription: null, used, limit, resetsAt: status === 'resetPending' ? 98 : 100 };
      return { ...common(id), family: 'claude', name: id,
        quota: { status, value: { kind: 'kiro', info }, fetchedAt: 1, checkedAt: 1 } };
    }
    const data = snapshot([
      kiro('negative', -1, 10), kiro('nan', NaN, 10), kiro('infinite', Infinity, 10),
      kiro('zero-limit', 0, 0), kiro('negative-limit', 0, -1), kiro('nan-limit', 1, NaN), kiro('infinite-limit', 1, Infinity),
      kiro('failed', 0, 10, 'failed'), kiro('expired', 0, 10, 'expired'), kiro('pending', 0, 10, 'resetPending'),
      { ...common('missing'), family: 'claude', name: 'missing', quota: unavailable },
      kiro('over', 12, 10), kiro('zero', 0, 10),
    ]);
    function Probe() {
      const engineAccounts = useEngineAccountLists(data);
      latestApi = useSessionAccount({ ...props, engineAccounts, accounts: engineAccounts.claude ?? null });
      return null;
    }
    root = createRoot(document.createElement('div'));
    act(() => root!.render(<Probe />));
    const targets = latestApi!.draftAccounts!.targets;
    expect(targets).toHaveLength(data.rows.length);
    for (const target of targets) {
      if (target.id === 'zero') {
        expect(accountAvail(target, 99)).toMatchObject({ state: 'ok', remain: 100 });
        expect(accountAvail(target, 100).state).toBe('unknown');
      } else if (target.id === 'over') {
        expect(accountAvail(target, 99)).toMatchObject({ state: 'out', remain: 0, until: 100 });
      } else {
        // resetPending 只排除到点的窗口，账号本身仍带着额度。
        if (target.id !== 'pending') expect(target.quota, target.id).toBeNull();
        expect(accountAvail(target, 99).state).toBe('unknown');
      }
    }
    expect(recommendAccount(targets, null, 99)).toBe('zero');
    expect(recommendAccount(targets, 'zero', 99)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('Claude 草稿随快照按账号读取 UsageInfo，打开不强刷，过期样本不参与选择', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(2);
    const info = { at: 1, limits: [{ kind: 'session' as const, percent: 42, severity: 'normal' as const, resetsAt: null }] };
    const sample = { value: { kind: 'claude' as const, info }, fetchedAt: 1, checkedAt: 1 };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(snapshot([
      { ...common('a'), family: 'claude', name: 'A', quota: { ...sample, status: 'ok' } },
      { ...common('b'), family: 'claude', name: 'B', quota: { ...sample, status: 'expired' } },
    ]))));
    render({ ...props, fromSnapshot: true });
    expect(latestApi!.draftAccountsLoading).toBe(true);
    expect(latestApi!.draftAccounts).toBeUndefined();
    await flush();
    act(() => latestApi!.draftAccounts!.onOpen());
    await flush();
    expect(latestApi!.draftAccounts!.targets.map(t => t.quota)).toEqual([[expect.objectContaining({ percent: 42 })], null]);
    clock.mockReturnValue(1 + 15 * 60_000);
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(latestApi!.draftAccounts!.targets.map(t => t.quota)).toEqual([null, null]);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual(['/api/accounts/snapshot']);
  });
});

it('当前引擎与侧栏共用快照，置顶引擎无账号不影响其他引擎，增量就地刷新', async () => {
  const agy = { ...common('a', ''), family: 'agy' as const, email: 'Agy', active: true, quota: unavailable };
  const fetcher = vi.fn(async () => Response.json(snapshot([agy])));
  vi.stubGlobal('fetch', fetcher);
  function Lists() {
    const lists = useEngineAccountLists(useAccountSnapshot());
    return <span>{lists.agy?.list[0]?.name}/{String(lists.pi?.list[0] ?? null)}</span>;
  }
  host = document.createElement('div');
  root = createRoot(host);
  act(() => root!.render(<><Lists /><Lists /></>));
  await flush();
  expect(host.textContent).toBe('Agy/nullAgy/null');
  act(() => accountStore.apply({ baseRevision: 1, revision: 2, upserts: [{ ...agy, label: '新名' }], removals: [] }));
  expect(host.textContent).toBe('新名/null新名/null');
  expect(fetcher).toHaveBeenCalledTimes(1);
});
