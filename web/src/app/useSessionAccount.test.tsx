// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountList, DelegateJobInfo, PriceTable, SessionSummary, StopInfo } from '@cosyee/shared';
import { api, socket } from '../core/api';
import { rowAccountText } from '../ui/sidebar/SessionRowMenu';
import { useSessionStream } from './useSessionStream';
import { useEngineAccountLists, useEngineData } from './useEngineData';
import { useSessionAccount, type UseSessionAccountArgs } from './useSessionAccount';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
let latestApi: ReturnType<typeof useSessionAccount> | null = null;

const emptyPricing: PriceTable = { source: 'builtin', fetchedAt: 0, models: [] };

const sampleAccounts = (ids: { id: string; name: string; active?: boolean }[]): AccountList => ({
  login: null,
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
  id: 's1',
  cwd: 'F:\\demo',
  title: '测试会话',
  lastActiveAt: 1,
  dot: null,
  pinned: null,
  ...over,
});

function Harness(props: UseSessionAccountArgs) {
  const res = useSessionAccount(props);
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

function render(props: UseSessionAccountArgs) {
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
  host?.remove();
  root = host = null;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('Agy 模型按账号加载，手动刷新才带 refresh 参数', async () => {
  const fetcher = vi.fn(async (url: string) => Response.json([{ id: 'agy', models: [
    { id: url.includes('refresh=1') ? 'new-high' : 'old-low', name: 'Model' },
  ] }]));
  vi.stubGlobal('fetch', fetcher);
  let data!: ReturnType<typeof useEngineData>;
  function Probe({ account }: { account: string }) {
    data = useEngineData('agy', account, 0);
    return null;
  }
  root = createRoot(document.createElement('div'));
  await act(async () => root!.render(<Probe account="a1" />));
  expect(data.models?.[0]?.value).toBe('old-low');
  await act(async () => root!.render(<Probe account="a2" />));
  await act(async () => data.refresh());
  expect(data.models?.[0]?.value).toBe('new-high');
  expect(fetcher.mock.calls.map(([url]) => url.slice(url.indexOf('/api/')))).toEqual([
    '/api/engines?account=a1', '/api/engines?account=a2', '/api/engines?account=a2&refresh=1',
  ]);
});

it('从 Claude 会话打开 Pi 换号框，按目标账号加载模型，空表不显示 Claude 选项', async () => {
  const session = sampleSession({ engine: 'pi', account: 'p1' });
  const fetcher = vi.fn(async (url: string) => {
    if (url.includes('pi-accounts')) return Response.json({ list: [
      { id: 'p1', label: 'Pi 一号', loggedIn: true, active: true },
      { id: 'p2', label: 'Pi 二号', loggedIn: true },
    ] });
    if (url.includes('engines')) return Response.json([{ id: 'pi', models: [] }]);
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetcher);
  const loadModels = vi.fn();
  render({
    accounts: sampleAccounts([{ id: 'c', name: 'Claude 一号' }]),
    current: null, view: null, running: false, pricing: emptyPricing,
    findSession: () => session, loadModels,
  });
  act(() => latestApi!.openDialog(session, null));
  await flush();
  const dlg = document.querySelector('[role="dialog"]')!;
  expect(dlg.textContent).toContain('Pi 二号');
  expect(dlg.textContent).not.toContain('Claude 一号');
  expect(dlg.textContent).toContain('该账号暂无可用模型');
  expect(fetcher.mock.calls.some(([url]) => url.includes('/api/engines?account=p1'))).toBe(true);
  expect(loadModels).not.toHaveBeenCalled();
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

  it('额度卡消失时停止加载排队中的账号，已返回的结果不再展示', async () => {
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
    expect(pending).toHaveLength(3);
    render({ ...args, view: { id: 's1', accountSwitch: null, stop: { ...stop, state: 'stopped' } } });
    await act(async () => pending.forEach(resolve => resolve()));
    expect(pending).toHaveLength(3);
    expect(choices()).toEqual([]);
  });

  it('Claude 按当前会话账号排除，复用模型列表与映射名，并按动作保存或清除目标', async () => {
    const loadModels = vi.fn();
    const args = {
      ...props, loadModels, current: sampleSession({ account: 'other' }),
      view: { id: 's1', accountSwitch: null, stop: { ...stop, account: 'main' } },
    };
    render(args);
    await flush();
    expect(loadModels).toHaveBeenCalledWith('main');
    expect(loadModels).not.toHaveBeenCalledWith('other');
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

  it('Claude 仅补读已登录的其它账号，未登录、过期、停用或只剩当前账号时无选项', async () => {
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
    // 当前账号仍为交接说明读一次，压缩候选只读备用账号。
    expect(loadModels.mock.calls).toEqual([['main'], ['other']]);
    expect(choices()).toEqual([{ target: { account: 'other', model: 'sonnet' }, label: '备用 · Sonnet 5' }]);
    render({ ...props, accounts: { ...accounts, list: accounts.list.filter(a => a.id !== 'other') }, models, loadModels });
    expect(choices()).toEqual([]);
  });

  it.each(['agy', 'codex', 'pi'] as const)('%s 仅在额度等待时按账号加载，使用同引擎展示名，空表不冒出 Claude 模型', async engine => {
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
    expect(urls()).toEqual(['/api/engines?account=other', '/api/engines?account=empty']);
    expect(args.loadModels).not.toHaveBeenCalled();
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

  it('停止提示条选「切换账号执行」后点立即执行：弹出切换账号框并默认选中建议账号', async () => {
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
    const cur = sampleSession({ id: 's1', account: 'default' });
    render({
      accounts,
      current: cur,
      view: { id: 's1', accountSwitch: null, stop },
      running: false,
      pricing: emptyPricing,
      findSession: () => cur,
    });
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

describe('交接前请求子代理收尾', () => {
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

  it('主轮启动时委派快照未到，先由服务端校验；收到空快照后才要求停止', async () => {
    const { emit } = await openStream('starting');
    expect(hint()).toContain('如有子代理在工作');
    expect(submit().disabled).toBe(false);
    act(() => emit({ t: 'delegates', sessionId: session.id, jobs: [] }));
    expect(hint()).toContain('会话正在执行');
    expect(submit().disabled).toBe(true);
  });

  it.each([
    [{ delegates: 2, awaited: 0, queued: 1 }, '排队消息'],
    [{ delegates: 2, awaited: 1, queued: 0 }, '其他后台任务'],
  ] as const)('重连后只按新订阅的等待明细阻止交接：%j', async (waiting, reason) => {
    const { emit, reconnect } = await openStream('running');
    const sessionId = session.id;
    act(() => {
      emit({ t: 'waiting', sessionId, waiting });
      emit({ t: 'delegates', sessionId, jobs: jobs('running', 'resuming') });
    });
    expect(hint()).toContain(reason);
    expect(submit().disabled).toBe(true);
    await act(async () => reconnect());
    act(() => {
      emit({ t: 'status', sessionId, status: 'running' });
      emit({ t: 'queue', sessionId, items: [] });
      emit({ t: 'delegates', sessionId, jobs: jobs('resuming', 'done') });
    });
    expect(hint()).toContain('将请 1 个子代理先收尾');
    expect(submit().disabled).toBe(false);
    act(() => emit({ t: 'waiting', sessionId, waiting }));
    expect(hint()).toContain(reason);
    expect(submit().disabled).toBe(true);
  });

  it.each([true, false])('Codex waiting 为空时按 running / resuming 快照交接，主轮执行中=%s', async (running) => {
    render({ ...base, running, view });
    await open();
    expect(hint()).toContain('将请 2 个子代理先收尾');
    expect(submit().disabled).toBe(false);
    await act(async () => submit().click());
    const requests = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/sessions/s1/handoff'));
    expect(requests).toHaveLength(1);
    expect(requests[0][1]?.method).toBe('POST');
    expect(JSON.parse(String(requests[0][1]?.body))).toMatchObject({
      organize: { account: 'a', model: 'astra', effort: 'persistent' },
      target: { account: 'a', engine: 'codex' },
    });
  });

  it('只等委派时允许提交，快照到达后优先于旧等待数；无委派的忙碌会话恢复禁用', async () => {
    const waiting = { delegates: 1, awaited: 0, queued: 0 };
    const stale = { ...view, delegatesKnown: false };
    render({ ...base, view: stale });
    await open();
    expect(hint()).toContain('如有子代理在工作');
    expect(submit().disabled).toBe(false);
    render({ ...base, running: false, view: stale });
    expect(hint()).toBeUndefined();
    render({ ...base, view: { ...stale, waiting } });
    expect(hint()).toContain('将请 1 个子代理先收尾');
    expect(submit().disabled).toBe(false);
    render({ ...base, view: { ...view, waiting, delegates: jobs('done', 'paused') } });
    expect(hint()).toContain('会话正在执行');
    expect(submit().disabled).toBe(true);
    render({ ...base, running: false, view: { ...view, delegates: [] } });
    expect(hint()).toBeUndefined();
    expect(submit().disabled).toBe(false);
  });

  it('Agy 的 awaited 与委派重复时只算一次，等额外任务时阻止交接', async () => {
    const current = sampleSession({ account: 'a', engine: 'agy' });
    const props = { ...base, engine: 'agy' as const, engineAccounts: { agy: accounts }, current, config: null };
    const waiting = { delegates: 2, awaited: 2, queued: 0 };
    render({ ...props, view: { ...view, waiting } });
    await open();
    expect(hint()).toContain('将请 2 个子代理先收尾');
    expect(submit().disabled).toBe(false);
    render({ ...props, view: { ...view, waiting: { ...waiting, awaited: 3 } } });
    expect(hint()).toContain('其他后台任务');
    expect(submit().disabled).toBe(true);
  });

  it('活跃委派不能绕过压缩、换号、其他后台工作、待处理消息或已开始的交接', async () => {
    const waiting = { delegates: 2, awaited: 0, queued: 0 };
    const compression = { phase: 'compact', origin: 'manual', startedAt: 1 } as const;
    const cases: [Partial<NonNullable<UseSessionAccountArgs['view']>>, string][] = [
      [{ compression }, '正在压缩'],
      [{ stop: { state: 'compacting', kind: 'rate_limit', reason: 'limit', attempts: 0, at: 1 } }, '正在压缩'],
      [{ accountSwitch: { state: 'waiting', to: 'b' } }, '正在切换账号'],
      [{ waiting: { ...waiting, awaited: 1 } }, '其他后台任务'],
      [{ waiting: { ...waiting, queued: 1 } }, '排队消息'],
      [{ queue: [{ id: 'q', text: '待处理', mode: 'later', at: 1 }] }, '排队消息'],
      [{ handoff: { state: 'wrapping', remaining: 0 } }, '正在交接'],
      [{ handoff: { state: 'preparing' } }, '正在交接'],
    ];
    render({ ...base, view });
    await open();
    for (const [patch, reason] of cases) {
      render({ ...base, view: { ...view, ...patch } });
      expect(hint()).toContain(reason);
      expect(submit().disabled).toBe(true);
    }
    render({ ...base, view: { ...view, compression: { ...compression, phase: 'done' }, handoff: { state: 'failed', error: '超时' } } });
    expect(host!.textContent).toContain('交接失败 · 超时');
    expect(submit().disabled).toBe(false);
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/handoff'))).toHaveLength(0);
  });

  it('取消使用原会话 DELETE，切换后旧进度不得串入，完成后只在点击时打开新会话', async () => {
    const selectSession = vi.fn();
    const props = { ...base, selectSession, view: { ...view, handoff: { state: 'wrapping' as const, remaining: 0 } } };
    render(props);
    expect(host!.textContent).toContain('等待主会话结束本轮');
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
    failed('等待主会话超时');
    act(() => host!.querySelector('button')!.click());
    failed('等待主会话超时');
    expect(host!.querySelector('.is-handoff')).toBeNull();
    failed('整理账号不可用');
    expect(host!.textContent).toContain('整理账号不可用');
  });

  it('停止提示条的设置只保存偏好，不触发收尾', async () => {
    const stop: StopInfo = { kind: 'rate_limit', reason: 'limit', state: 'waiting', attempts: 0, at: 1, account: 'a' };
    render({ ...base, view: { ...view, stop } });
    await flush();
    act(() => latestApi!.stopHandoff!.onOpen());
    await flush();
    const save = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent === '保存')!;
    expect(hint()).toBeUndefined();
    await act(async () => save.click());
    expect(fetch).toHaveBeenCalledWith('/api/handoff-prefs/a', expect.objectContaining({ method: 'PUT' }));
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith('/handoff'))).toBe(false);
  });

  it.each(['running', 'waiting'] as const)('侧栏其他会话状态点为 %s 时由服务端校验，不继承当前会话进度', async (dot) => {
    const flash = vi.fn();
    const selectSession = vi.fn();
    render({ ...base, flash, selectSession, view: { ...view, handoff: { state: 'wrapping', remaining: 2 } } });
    const other = { ...session, id: 'other', dot };
    act(() => latestApi!.rowAccountOf(other)!.onHandoff!(other));
    await flush();
    expect(submit().disabled).toBe(false);
    expect(hint()).toContain('如有子代理在工作，将先请它们收尾');
    expect(hint()).not.toContain('2 个子代理');
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: '正在压缩' }, { status: 409 }));
    await act(async () => submit().click());
    expect(fetch).toHaveBeenCalledWith('/api/sessions/other/handoff', expect.objectContaining({ method: 'POST' }));
    expect(document.querySelector('.cz-handoff__err')?.textContent).toContain('正在压缩');
    expect(submit().disabled).toBe(false);
    expect(flash).not.toHaveBeenCalled();
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ok: true, wrapping: 1 }, { status: 202 }));
    await act(async () => submit().click());
    expect(flash).toHaveBeenCalledWith('已请 1 个子代理收尾，可在原会话查看进度或取消交接');
    expect(selectSession).not.toHaveBeenCalled();
    expect(host!.textContent).toContain('还剩 2 个子代理待收尾');
  });
});

describe('侧栏按会话引擎解析账号', () => {
  const agy = sampleSession({ id: 'agy', engine: 'agy', account: 'shared' });
  const pool = sampleAccounts([{ id: 'shared', name: 'Agy Main' }, { id: 'other', name: 'Agy Backup' }]);
  function setup(target: AccountList | null, single = false) {
    const accounts = sampleAccounts([{ id: 'shared', name: 'Claude Main' }, ...(single ? [] : [{ id: 'gone', name: 'Claude Backup' }])]);
    render({
      accounts, engineAccounts: { claude: accounts, agy: target },
      current: sampleSession({ account: 'shared' }), view: null, running: false,
      pricing: emptyPricing, findSession: () => undefined,
    });
    return latestApi!.rowAccountOf(agy);
  }

  it('Claude 会话交给 Agy 时请求带目标引擎和账号', async () => {
    setup(sampleAccounts([{ id: 'other', name: 'Agy Backup' }]));
    const session = sampleSession({ engine: 'claude', account: 'shared' });
    act(() => latestApi!.rowAccountOf(session)!.onHandoff!(session));
    await flush();
    const click = async (text: string) => {
      const button = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
        .find(b => b.textContent?.trim() === text)!;
      await act(async () => button.click());
    };
    await click('Agy');
    await click('交给新会话');
    const request = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith('/sessions/s1/handoff'));
    expect(JSON.parse(String(request?.[1]?.body)).target).toMatchObject({ engine: 'agy', account: 'other' });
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

  it('单账号隐藏副标题和换号，悬浮卡与交接仍显示 Agy 名称', async () => {
    const menu = setup({ ...pool, list: pool.list.slice(0, 1) });
    expect(rowAccountText(agy, menu)).toBeNull();
    expect(menu?.onSwitch).toBeUndefined();
    expect(menu?.labelOf('shared')).toBe('Agy Main');
    act(() => menu!.onHandoff!(agy));
    await flush();
    expect(document.querySelector('.cz-handoff__from-name')?.textContent).toBe('Agy Main');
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

describe('选择执行账号额度', () => {
  const accounts = sampleAccounts([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]);
  const props = { accounts, current: null, view: null, running: false, pricing: emptyPricing, findSession: () => undefined };

  it.each(['agy', 'codex'] as const)('%s 草稿和计划按账号读取额度窗口', (engine) => {
    const windows = [{ key: 'week', label: '本周', percent: 40, severity: 'normal' as const, resetsAt: null }];
    const data = { ...accounts, quotas: { b: windows } };
    render({ ...props, engine, accounts: data, current: sampleSession({ engine, account: 'a' }) });
    expect(latestApi!.draftAccounts!.targets.map(t => t.quota)).toEqual([null, windows]);
    expect(latestApi!.planAccounts!.targets[0].quota).toEqual(windows);
  });

  it('Pi 草稿无额度信息时返回 null', () => {
    const data = { ...accounts, quotas: { a: null } };
    render({ ...props, engine: 'pi', accounts: data });
    expect(latestApi!.draftAccounts!.targets[0].quota).toBeNull();
  });

  it('Claude 草稿打开前额度待加载，打开后按账号读取 UsageInfo', async () => {
    const info = { at: 1, limits: [] };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ a: info })));
    render(props);
    expect(latestApi!.draftAccounts!.targets[0].quota).toBeUndefined();
    act(() => latestApi!.draftAccounts!.onOpen());
    await flush();
    expect(latestApi!.draftAccounts!.targets.map(t => t.quota)).toEqual([info, null]);
  });
});

it('当前引擎与侧栏共用请求，置顶账号加载失败不影响其他引擎，版本变化时刷新', async () => {
  const fetcher = vi.fn(async (url: string) => {
    if (url.includes('agy-accounts')) return Response.json({ list: [{ id: 'a', email: 'Agy', active: true }] });
    return new Response(null, { status: 500 });
  });
  vi.stubGlobal('fetch', fetcher);
  function Lists({ version }: { version: number }) {
    const { engineAccounts } = useEngineAccountLists('agy', version, null,
      [sampleSession({ engine: 'agy' })],
      [sampleSession({ config: { engine: 'pi', model: '', effort: 'medium' } })]);
    return <span>{engineAccounts.agy?.list[0].name}/{String(engineAccounts.pi)}</span>;
  }
  host = document.createElement('div');
  root = createRoot(host);
  for (const version of [1, 2]) {
    act(() => root!.render(<Lists version={version} />));
    await flush();
    expect(host.textContent).toBe('Agy/null');
    expect(fetcher).toHaveBeenCalledTimes(version * 2);
    expect(fetcher.mock.calls.filter(([url]) => url.includes('agy-accounts'))).toHaveLength(version);
    expect(fetcher.mock.calls.filter(([url]) => url.includes('pi-accounts'))).toHaveLength(version);
  }
});
