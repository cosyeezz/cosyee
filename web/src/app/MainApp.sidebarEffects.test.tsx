// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountSnapshot, ServerMsg, SessionActivity, SessionSummary, SessionUsage, SubagentCost, UsageInfo } from '@cosyee/shared';
import { api, ApiError, socket } from '../core/api';
import { readLastSession, saveLastSession, type LastSession } from '../core/lastSession';
import { AppShell, type AppShellProps } from '../ui/layout/AppShell';
import type { ContextPanelProps } from '../ui/context/ContextPanel';
import * as call from '../core/speech/call';
import { setNewDraftId } from '../core/newDraftId';
import * as draft from '../ui/composer/DraftAccountPicker';
import * as draftEngine from '../ui/composer/DraftEnginePicker';
import * as proxy from '../ui/app/ProxyLeakNotice';
import { notifyPiModelsSaved } from '../core/piModelVersions';
import { accountStore } from '../core/accounts';
import type { SidebarProps } from '../ui/sidebar/Sidebar';
import * as workspaceMenu from '../ui/sidebar/WorkspaceMenu';
import { hasOpenLayer } from '../ui/sidebar/useDismiss';
import { withMockQuota, type MockRow as AccountRow } from '../dev/accountSnapshotMock';
import { engineApi } from '../engine/client';
import * as data from './useEngineData';
import * as summaries from './useSessionSummaries';
import * as agents from './useSubagents';
import { EvolvePanel, type EvolvePanelProps } from '../ui/evolve/EvolvePanel';
import { Composer, type ComposerHandle } from '../ui/composer/Composer';
import { serialize } from '../core/composer';
import { PromptBar } from '../ui/prompt/PromptBar';
import { readSegments } from '../ui/composer/editorDom';
import { getSelectionOffsets, scanEditor, setSelectionOffsets } from '../ui/composer/mdEditorDom';
import { readSessionDraft, writeSessionDraft } from '../ui/composer/draft';
import * as flow from '../ui/flow/ConversationView';
import * as meter from '../ui/usage/UsageMeter';
import { clearActivitySummary, peekActivitySummary } from '../core/activitySummary';
import { MainApp, useDelegateModels, useSessionActivitySync, useSessionCostsAndUsage } from './MainApp';

vi.mock('../ui/prompt/PromptBar', async importOriginal => {
  const actual = await importOriginal<typeof import('../ui/prompt/PromptBar')>();
  return { ...actual, PromptBar: vi.fn(actual.PromptBar) };
});

vi.mock('../ui/evolve/EvolvePanel', () => ({ EvolvePanel: vi.fn(({ focusTarget, initialTab }: EvolvePanelProps) => (
  <div role="dialog" data-target={focusTarget} data-tab={initialTab} />
)) }));

// 只挂载主会话列，保留真实的 MainApp → Composer → UsageMeter 和账号快照订阅。
vi.mock('../ui/layout/AppShell', () => ({ AppShell: vi.fn(({ main }: AppShellProps) => main) }));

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
  vi.mocked(AppShell).mockClear();
  vi.mocked(PromptBar).mockClear();
  vi.restoreAllMocks();
});

describe('主会话轮末额度', () => {
  const now = Date.UTC(2026, 10, 16, 10);
  const at = now - 60_000;
  const resetsAt = now + 30 * 60_000;
  const info = (percent: number): UsageInfo => ({ at, limits: [{ kind: 'session', severity: 'normal', percent, resetsAt }] });
  const common = {
    id: 'default', label: '', plan: null, active: true, isDefault: true, disabled: false, delegateDefault: false,
    place: 'host' as const, unifiedQuota: { family: 'claude' as const, windows: [], sampledAt: null, unavailableReason: 'no_data' as const },
    showInQuota: true, maxRuns: 12, displayGroupId: null,
    login: { status: 'loggedIn' as const, checkedAt: at, expiresAt: null, lastLoginAt: at },
  };
  const empty = { status: 'unavailable', checkedAt: null, fetchedAt: null, value: null } as const;
  const claude = (percent = 32, status: 'ok' | 'failed' | 'expired' | 'resetPending' = 'ok'): Extract<AccountRow, { family: 'claude' }> => ({
    ...common, family: 'claude', name: '订阅',
    quota: { status, checkedAt: at, fetchedAt: at, value: { kind: 'claude', info: info(percent) } },
  });
  const allDue: AccountRow = { ...claude(), quota: { status: 'resetPending', checkedAt: at, fetchedAt: at, value: { kind: 'claude', info: {
    at, limits: [{ ...info(96).limits[0], resetsAt: now }],
  } } } };
  const codex = { ...common, family: 'codex', authMode: 'chatgpt', quota: empty } satisfies AccountRow;
  const session: SessionSummary = { phase: 'idle', id: 's1', cwd: '/mock', title: '模拟会话', lastActiveAt: at, dot: null, pinned: null };
  const listeners = new Set<(msg: ServerMsg) => void>();
  const emit = (...messages: ServerMsg[]) => act(async () => {
    for (const msg of messages) for (const fn of listeners) fn(msg);
  });
  const status = (status: 'running' | 'idle') => emit({ t: 'status', sessionId: session.id, status });
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const ring = () => host.querySelector<HTMLButtonElement>('.cz-usage__btn');
  const update = (row: AccountRow) => {
    const baseRevision = accountStore.getSnapshot()!.revision;
    return emit({ t: 'accounts.delta', delta: { baseRevision, revision: baseRevision + 1, upserts: [withMockQuota(row)], removals: [] } });
  };
  async function mount(rows: AccountRow[], overrides: Partial<SessionSummary> | null = {}, lastDraftEngine = 'claude', pendingSessions = false, pendingWorkspaces = false, last?: LastSession, entries: unknown[] = []) {
    vi.setSystemTime(now);
    localStorage.clear();
    if (last) saveLastSession(last);
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
    vi.stubGlobal('WebSocket', vi.fn(() => { throw new Error('禁止连接'); }));
    vi.spyOn(socket, 'acquire').mockReturnValue(() => {});
    vi.spyOn(socket, 'send').mockImplementation(() => {});
    vi.spyOn(socket, 'on').mockImplementation(fn => { listeners.add(fn); return () => { listeners.delete(fn); }; });
    const state = { installed: true, duplicates: 0 };
    const snapshot: AccountSnapshot = {
      revision: 1, rows: rows.map(row => row.unifiedQuota.windows.length ? row : withMockQuota(row)), removed: [], apiGroups: {}, displayGroups: [], delegateDefaults: {},
      families: { claude: state, agy: state, codex: state, dsh: state, pi: state,
        codebuddy: { ...state, localImport: { available: false, nickname: null, added: false } } },
    };
    vi.spyOn(api, 'accountSnapshot').mockResolvedValue(snapshot);
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/config') && init?.method === 'PATCH') {
        const fields = Object.fromEntries(Object.keys(JSON.parse(String(init.body))).map(k => [k, { ok: true, effective: 'now' }]));
        return Response.json({ revision: 1, fields });
      }
      if (url === '/api/bootstrap') return Response.json({ homeDir: '/mock/home', lastDraftEngine, defaults: { model: 'sonnet', effort: 'medium' } });
      if (url === '/api/workspaces') return Response.json({ current: session.cwd, list: [{ path: session.cwd, name: 'mock' }] });
      if (pendingSessions && url.startsWith('/api/sessions?')) return new Promise<Response>(() => {});
      if (url.startsWith('/api/sessions?')) return Response.json(overrides ? [
        { ...session, ...overrides }, { ...session, id: 's2', lastActiveAt: at - 1 },
      ] : []);
      if (url === '/api/pins' || url === '/api/deleted') return Response.json([]);
      if (url.includes('/history?')) return Response.json({ entries });
      if (url.includes('/activity?')) return Response.json(sampleActivity('mock'));
      if (url.includes('/subagent-costs?')) return Response.json({ items: [] });
      if (url === '/api/proxy/status') return Response.json({ readiness: { state: 'off', since: 0 } });
      if (url === '/api/speech/usage') return Response.json({ anyStopped: false });
      if (url === '/api/collab/info') return Response.json({ workspace: null });
      if (url === '/api/evolve/skill-opt/sessions') return Response.json({ sessions: [] });
      return Response.json(null);
    }));
    const usage = vi.spyOn(api, 'turnEnd').mockResolvedValue(undefined);
    const rendered = vi.spyOn(meter, 'UsageMeter');
    await act(async () => root!.render(<MainApp />));
    await flush();
    if (!pendingWorkspaces) expect(rendered).toHaveBeenCalled();
    expect(usage).not.toHaveBeenCalled();
    return { usage, props: () => rendered.mock.calls.at(-1)![0] };
  }
  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    listeners.clear();
    localStorage.clear();
    const connections = WebSocket;
    vi.unstubAllGlobals();
    expect(connections).not.toHaveBeenCalled();
  });

  it('回退候选只保留开轮消息，不显示转录插话', async () => {
    const composer = vi.spyOn(Composer as typeof Composer & { render: typeof Composer }, 'render');
    const conversation = vi.spyOn(flow, 'ConversationView');
    await mount([claude()], { engine: 'claude' }, 'claude', false, false, undefined, [
      { type: 'user', uuid: 'base', message: { role: 'user', content: '开轮' } },
      { type: 'attachment', uuid: 'q', parentUuid: 'base', attachment: { type: 'queued_command', commandMode: 'prompt', source_uuid: 'more', prompt: '插话' } },
    ]);
    expect(conversation.mock.calls.at(-1)![0].turns.some(t => t.steer && t.userId === 'more')).toBe(true);
    expect(composer.mock.calls.at(-1)![0].rewindTargets).toEqual([{ id: 'base', text: '开轮' }]);
  });

  it.each([
    ['claude', 'none', true, true], ['agy', 'none', false, false], ['codex', 'none', false, false], ['pi', 'none', true, true],
    ['codebuddy', 'none', false, false], ['dsh', 'none', false, false], ['kirocli', 'none', false, false],
    ['agy', 'catalog', true, false], ['codex', 'catalog', true, true], ['pi', 'disabled', false, false],
    ['agy', 'session', false, true], ['claude', 'session', false, true],
  ] as const)('%s 能力来源 %s 时的回退与消息分叉', async (engine, source, rewind, fork) => {
    if (source !== 'none') {
      const enabled = source !== 'disabled';
      vi.spyOn(data, 'useEngineData').mockReturnValue({ models: undefined, loading: false, error: false, refresh: async () => {},
        caps: { rewind: enabled ? 'native' : false, fork: enabled, compact: 'host', steer: false, images: false, controlRequests: [] } });
    }
    if (source === 'session') {
      vi.spyOn(engineApi, 'session').mockResolvedValue({
        info: { account: { machine: 'local', type: engine, accountId: 'default' } }, capabilities: [{ id: 'fork', version: 1 }],
      } as Awaited<ReturnType<typeof engineApi.session>>);
    }
    const composer = vi.spyOn(Composer as typeof Composer & { render: typeof Composer }, 'render');
    const conversation = vi.spyOn(flow, 'ConversationView');
    await mount([claude()], { engine });
    expect(composer.mock.calls.at(-1)![0].rewindEnabled).toBe(rewind);
    await emit({ t: 'stop', sessionId: session.id, info: { kind: 'rate_limit', reason: 'mock', attempts: 0, state: 'stopped', at, undelivered: 'm1' } });
    const props = conversation.mock.calls.at(-1)![0];
    expect(!!props.onFork).toBe(fork);
    expect(!!props.onForkAfter).toBe(fork);
  });

  const kiro = { ...claude(), kiro: { method: 'apiKey', proxy: 'ready', credential: 'ok', kirocli: true } } satisfies AccountRow;
  const pi = { ...common, family: 'pi', provider: 'mock', providerName: 'mock', authType: 'oauth', quota: empty } satisfies AccountRow;
  const engines = [
    // 引擎、账号、立即绑定、单账号菜单、能力入口、Claude 控件、持续模式、刷新来源、另开会话的账号
    ['claude', claude(), true, false, true, true, true, 'cli', undefined],
    ['agy', { ...common, family: 'agy', quota: empty }, false, true, false, false, false, 'engine', 'work'],
    ['codex', codex, false, true, true, false, false, 'engine', 'work'],
    ['pi', pi, false, true, true, false, false, 'engine', 'work'],
    ['codebuddy', { ...common, family: 'codebuddy', quota: empty, credits: empty }, false, true, true, false, false, 'engine', 'work'],
    ['dsh', { ...common, family: 'dsh', origin: null, quota: empty }, false, true, true, false, false, 'engine', 'work'],
    ['kirocli', kiro, false, true, true, false, false, 'engine', 'work'],
  ] as const;
  const watchComposer = () => {
    const spy = vi.spyOn(Composer as typeof Composer & { render: typeof Composer }, 'render');
    return () => spy.mock.calls.at(-1)![0];
  };
  const modelApis = () => ({
    cli: vi.spyOn(api, 'cliModels').mockResolvedValue({ at, models: [{ value: 'mock', displayName: 'Mock' }] }),
    catalog: vi.spyOn(api, 'engines').mockImplementation(async (_account, _force, engine) => [{
      id: engine!, name: 'Mock', models: [{ id: 'mock', name: 'Mock' }],
      caps: { rewind: false, fork: false, compact: 'host', steer: false, images: false, controlRequests: [] },
    }]),
  });
  const sends = () => vi.mocked(socket.send).mock.calls.map(([msg]) => msg).filter(msg => msg.t === 'send');

  it.each(engines)('%s 单账号草稿菜单与选中后的绑定', async (engine, row, bind, single) => {
    const picker = vi.spyOn(draft, 'DraftAccountPicker');
    const set = vi.spyOn(api, 'setDraftAccount');
    const save = vi.spyOn(api, 'saveDraftPrefs');
    await mount([row], null, engine);
    expect(!!picker.mock.calls.length).toBe(single);
    await update({ ...row, id: 'work', active: false, isDefault: false });
    set.mockClear();
    save.mockClear();
    await act(async () => picker.mock.calls.at(-1)![0].onChange('work'));
    expect(picker.mock.calls.at(-1)![0].value).toBe('work');
    expect(set.mock.calls).toEqual(bind ? [[expect.any(String), '/mock', 'work']] : []);
    expect(save.mock.calls).toEqual(bind ? [] : [[{ account: { engine, id: 'work' } }]]);
  });

  it.each(engines)('%s 会话面板、持续模式、模型刷新和另开会话账号', async (engine, row, _bind, _single, panel, controls, ultra, refresh, account) => {
    const composer = watchComposer();
    const proxyNotice = vi.spyOn(proxy, 'ProxyLeakNotice');
    const { cli, catalog } = modelApis();
    await mount([row, { ...row, id: 'work', active: false, isDefault: false }], { engine, account: 'work' });
    await emit({ t: 'session.config', sessionId: 's1', config: { engine, model: 'mock', effort: 'default', ultracode: true } },
      { t: 'settings', sessionId: 's1', applied: { ultracodeAvailable: true } });
    const shell = vi.mocked(AppShell).mock.calls.at(-1)![0];
    const context = shell.context as ReactElement<{ children: ReactElement<ContextPanelProps> }>;
    expect(!!context.props.children.props.onCapabilities).toBe(panel);
    expect(context.props.children.props.showClaudeControls).toBe(controls);
    expect(composer().config.ultracode).toBe(ultra);
    expect(composer().ultracodeAvailable).toBe(ultra);
    await act(async () => { await composer().onRefreshModels!(); });
    expect(cli.mock.calls).toEqual(refresh === 'cli' ? [[{ account: 'work', refresh: true }]] : []);
    expect(catalog.mock.calls).toEqual(refresh === 'engine' ? [['work', true, engine]] : []);
    await act(async () => proxyNotice.mock.calls.at(-1)![0].onOptimize!('检查代理'));
    expect(sends()).toMatchObject([{ text: '检查代理', isNew: true }]);
    expect(sends()[0]!.account).toBe(account);
  });

  it('委派模型只把 Kiro 行作为 kirocli 来源，普通 Claude 行不提供委派目录', async () => {
    vi.stubGlobal('WebSocket', vi.fn());
    const load = vi.spyOn(api, 'delegateModels').mockResolvedValue({ models: [], current: null, at });
    const rows = [kiro, { ...claude(), id: 'plain' }];
    let models!: ReturnType<typeof useDelegateModels>;
    function Harness() {
      models = useDelegateModels('mock', rows, { current: false });
      return null;
    }
    await act(async () => root!.render(<Harness />));
    await act(async () => {
      models.loadDelegateModels('claude', 'plain', false);
      models.loadDelegateModels('kirocli', 'plain', false);
      models.loadDelegateModels('kirocli', 'default', false);
    });
    expect(load.mock.calls).toEqual([[{ backend: 'kirocli', account: 'default', refresh: false }]]);
    expect(models.delegateModels['kirocli:default']?.list?.models).toEqual([]);
  });

  it('Codex 无可用账号时拦截另开会话并提示选账号', async () => {
    const notice = vi.spyOn(proxy, 'ProxyLeakNotice');
    await mount([], { engine: 'codex', config: { engine: 'codex', model: 'mock', effort: 'high' } });
    await act(async () => notice.mock.calls.at(-1)![0].onOptimize!('检查代理'));
    expect(host.textContent).toContain('请先选择可用的执行账号');
    expect(sends()).toEqual([]);
  });

  it('Codex 未保存草稿启动不借 Claude 默认模型，目录到达后选中可用模型', async () => {
    modelApis();
    const composer = vi.spyOn(Composer as typeof Composer & { render: typeof Composer }, 'render');
    await mount([codex], null, 'codex', true);
    const configs = () => composer.mock.calls.map(([props]) => props.config).filter(c => c.engine === 'codex');
    expect(configs()[0]?.model).toBe('');
    await act(async () => { await composer.mock.calls.at(-1)![0].onRefreshModels!(); });
    expect(configs().at(-1)?.model).toBe('mock');
  });

  it.each(['停用', '退出登录'])('Claude %s 后旧刷新入口不能请求模型，恢复后不复用旧目录', async kind => {
    const { cli } = modelApis();
    const composer = watchComposer();
    await mount([claude()]);
    const refresh = composer().onRefreshModels!;
    await act(async () => { await refresh(); });
    expect(composer().modelList).toMatchObject([{ value: 'mock' }]);
    await update(kind === '停用' ? { ...claude(), disabled: true } : { ...claude(), login: { ...common.login, status: 'loggedOut' } });
    await act(async () => { await refresh(); });
    expect(cli).toHaveBeenCalledTimes(1);
    await update(claude());
    expect(composer().modelList).toBeNull();
  });

  it.each([['kirocli', kiro], ['pi', pi]] as const)('%s 来源更新使旧模型失效，再打开菜单重取', async (engine, row) => {
    const { catalog } = modelApis();
    const composer = watchComposer();
    await mount([row], { engine, account: 'default' });
    // 自动选中会话前可能沿用 Claude 的同族行；先在当前引擎下重读一次快照。
    await update({ ...row, label: '改名' });
    await act(async () => { await composer().onRefreshModels!(); });
    expect(composer().modelList).toMatchObject([{ value: 'mock' }]);
    if (engine === 'pi') await act(async () => notifyPiModelsSaved('default'));
    else {
      const previous = composer().usageTarget;
      await update({ ...kiro, login: { ...common.login, lastLoginAt: now } });
      expect(composer().usageTarget).not.toBe(previous);
    }
    expect(composer().modelList).toBeUndefined();
    await act(async () => host.querySelector<HTMLButtonElement>('button.cz-model__trigger')!.click());
    expect(catalog.mock.calls).toEqual([['default', true, engine], ['default', false, engine]]);
  });

  const side = () => (vi.mocked(AppShell).mock.calls.at(-1)![0].sidebar as ReactElement<SidebarProps>).props;
  function network() {
    const reconnect = new Set<() => void>(), connection = new Set<(v: boolean) => void>();
    vi.spyOn(socket, 'onReconnect').mockImplementation(f => { reconnect.add(f); return () => reconnect.delete(f); });
    vi.spyOn(socket, 'onConnChange').mockImplementation(f => { connection.add(f); return () => connection.delete(f); });
    return async (v: boolean, first = false) => {
      await act(async () => {
        if (v && !first) for (const f of reconnect) f();
        if (!v && first) for (const f of connection) f(true);
        for (const f of connection) f(v);
      });
      await flush();
    };
  }

  it.each(['在线', '首次连上', '重连', '断线写入', '重拉失败', '503', 'TypeError'])('首次列表在途打开文件夹保留全部工作空间：%s', async mode => {
    const offline = mode === '首次连上' || mode === '重连' || mode === '断线写入';
    const menu = vi.spyOn(workspaceMenu, 'WorkspaceMenu');
    const link = network();
    const startup = vi.spyOn(agents, 'useSubagents');
    const initial = [{ name: 'mock', path: '/mock' }, { name: 'second', path: '/second' }];
    const added = { name: 'added', path: '/added' };
    let finish!: (w: Awaited<ReturnType<typeof api.workspaces>>) => void;
    const read = vi.spyOn(api, 'workspaces').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    if (mode !== '在线') read.mockRejectedValueOnce(mode === 'TypeError' ? new TypeError('读取失败') :
      mode === '503' ? Object.assign(Error('读取失败'), { status: 503 }) : Error('读取失败'));
    read.mockResolvedValue({ current: added.path, list: [...initial, added] });
    vi.spyOn(api, 'pickWorkspace').mockResolvedValue({ workspace: added });
    vi.spyOn(api, 'pins').mockResolvedValue([]);
    await mount([claude()], null, 'claude', false, true);
    await tick(1000);
    if (offline) await link(false);
    await act(async () => { host.querySelector<HTMLButtonElement>('.cz-app__empty button')!.click(); });
    await flush();
    await act(async () => { finish({ current: '/mock', list: initial }); });
    expect.soft(read).toHaveBeenCalledTimes(2);
    if (!offline && mode !== '在线') {
      expect(host.querySelector('.cz-app__fatal')?.textContent ?? '').toContain('读取失败');
      return;
    }
    if (offline) {
      expect(host.querySelector('.cz-app__fatal')).toBeNull();
      expect(side().workspaces).toContainEqual(added);
      if (mode === '断线写入') {
        vi.spyOn(api, 'moveWorkspaceTop').mockResolvedValue({ current: added.path, list: [added] });
        await act(async () => { menu.mock.calls.at(-1)![0].onMoveToTop!(added.path); });
      } else await link(true, mode === '首次连上');
      expect(read).toHaveBeenCalledTimes(3);
    }
    expect(side().workspaces).toEqual([...initial, added]);
    expect(startup.mock.calls.at(-1)![3]?.enabled).toBe(true);
  });

  it('首次连上时工作空间仍在读取，正常启动只请求一次', async () => {
    const link = network();
    let finish!: () => void;
    const read = vi.spyOn(api, 'workspaces').mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ current: session.cwd, list: [{ path: session.cwd, name: 'mock' }] });
    }));
    await mount([claude()], null, 'claude', false, true);
    await link(true, true);
    await act(async () => { finish(); });
    await tick(5000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(side().workspaces).toHaveLength(1);
  });

  it('完整列表先到，首次连上不补拉，重连只做一次侧栏刷新', async () => {
    const link = network();
    const read = vi.spyOn(api, 'workspaces');
    await mount([claude()]);
    expect(side().workspaces).toHaveLength(1);
    read.mockClear();
    await link(true, true);
    expect(read).not.toHaveBeenCalled();
    await link(false);
    await link(true);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('授权失效后首次工作空间读取失败不提示，晚到的连接通知不补拉', async () => {
    const link = network();
    let fail!: () => void;
    const read = vi.spyOn(api, 'workspaces').mockImplementationOnce(() => new Promise((_, reject) => {
      fail = () => reject(Error('工作空间读取出错'));
    }));
    await mount([claude()], null, 'claude', false, true);
    const close = vi.spyOn(socket, 'close');
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({}, { status: 403 }));
    await act(async () => { await expect(api.bootstrap()).rejects.toThrow('授权已失效'); fail(); });
    expect(close).toHaveBeenCalled();
    await link(true, true);
    expect(read).toHaveBeenCalledTimes(1);
    expect(host.querySelector('.cz-app__fatal')).toBeNull();
    expect(host.textContent).not.toContain('工作空间读取出错');
  });

  it.each(['在线', '断开'])('首次工作空间请求本身遇到网络错误仍显示启动失败页：%s', async mode => {
    const link = network();
    let fail!: () => void;
    vi.spyOn(api, 'workspaces').mockImplementationOnce(() => new Promise((_, reject) => {
      fail = () => reject(new TypeError('首次读取失败'));
    }));
    await mount([claude()], null, 'claude', false, true);
    if (mode === '断开') await link(false);
    await act(async () => { fail(); });
    expect(host.querySelector('.cz-app__fatal')?.textContent ?? '').toContain('首次读取失败');
  });

  it.each(['普通错误', '在线 502', '在线 503', '在线 504', '在线 TypeError', '断开 503', '断开 TypeError'])('完整工作空间补拉失败保留列表，仅在线提示：%s', async mode => {
    const link = network();
    await mount([claude()]); await tick(5000);
    const offline = mode.startsWith('断开');
    if (offline) await link(false);
    const before = side().workspaces;
    const error = mode.endsWith('TypeError') ? new TypeError('读取失败') : Error('读取失败');
    if (/\d$/.test(mode)) Object.assign(error, { status: Number(mode.slice(-3)) });
    vi.spyOn(api, 'workspaces').mockRejectedValueOnce(error);
    await emit({ t: 'sessions.changed', epoch: 'e', seq: 1, items: [], dirs: [], scopes: ['workspaces'] });
    expect(host.textContent?.includes('读取工作空间失败')).toBe(!offline);
    expect(host.querySelector('.cz-app__fatal')).toBeNull();
    expect(side().workspaces).toEqual(before);
  });

  it('同批引用只消费一次：只有引用也能发送', async () => {
    const { props, editor } = await editing();
    act(() => editor().submit());
    act(() => props().onRestoreQuotes!([{ quote: '引用', reply: '回复' }]));
    act(() => { editor().submit(); editor().submit(); });
    expect(sends().map(m => m.text)).toEqual(['原稿', '> 引用\n\n回复']);
  });

  it.each(['编号', '匿名', '空提交'])('同批引用只消费一次：%s', async mode => {
    const { editor, props } = await editing(mode !== '编号');
    const source = { msgId: 'msg', exact: '引用' };
    act(() => props().onRestoreQuotes!([{ quote: '引用', reply: '回复', source }]));
    const current = editor();
    act(() => {
      current.submit();
      if (mode !== '空提交') current.appendText('第二条');
      current.submit();
    });
    expect(sends().map(m => [m.text, m.replyTo])).toEqual([
      ['> 引用\n\n回复\n\n原稿', [source]], ...(mode === '空提交' ? [] : [['第二条', undefined]]),
    ]);
  });

  it.each(['计划', '意图', '草图', '拒发'])('同批引用附带内容：%s', async mode => {
    const { editor, props } = await editing();
    if (mode === '计划' || mode === '意图') {
      await emit({ t: 'prompts', sessionId: 's1', items: [mode === '计划' ? { kind: 'plan', id: 'p', plan: '步骤', at }
        : { kind: 'intent', id: 'p', understanding: '意图', seconds: 0, deadline: null, held: false, at }] });
    }
    if (mode === '草图') (await import('../ui/sketch/sketchEdits')).saveEdit('s1', 'hash', '旧图', '新图', null);
    act(() => props().onRestoreQuotes!([{ quote: '引用', reply: '回复' }]));
    act(() => {
      editor().submit();
      editor().submit();
      editor().appendText('第二条');
      editor().submit();
    });
    const first = '> 引用\n\n回复\n\n原稿';
    if (mode === '拒发') {
      await emit({ t: 'send.rejected', sessionId: 's1', id: sends()[0].id! });
      expect(editorText()).toBe(first);
    } else if (mode === '草图') {
      expect(sends().map(m => m.text)).toEqual([expect.stringContaining(first + '\n\n我在画布上改了草图'), '第二条']);
      expect(sends()[0].text).toContain('新图');
    } else {
      const replies = vi.mocked(socket.send).mock.calls.map(([m]) => m).filter(m => m.t === 'prompt.reply');
      expect(replies.map(m => m.reply)).toEqual([first, '第二条'].map(text => mode === '计划'
        ? { kind: 'revise', feedback: text } : { kind: 'intentCorrect', text }));
      expect(sends()).toHaveLength(0);
    }
  });

  it('关联永久删除后仍选中子会话，不提示迟到的撤回失败', async () => {
    await editing();
    vi.spyOn(api, 'purgeSession').mockResolvedValue({ ok: true, purgedIds: ['parent', 's1'] });
    await act(async () => side().onPurgeSession!('parent'));
    expect(side().currentSessionId).toBe('s1');
    await emit({ t: 'queue.cancelled', sessionId: 's1', id: 'q', ok: false });
    expect(host.textContent).not.toContain('这条消息已经开始执行，无法撤回');
  });

  async function openPanel() {
    const context = vi.mocked(AppShell).mock.calls.at(-1)![0].context as ReactElement<{ children: ReactElement<ContextPanelProps> }>;
    await act(async () => { context.props.children.props.evolve!.onOpen!(); });
    return vi.mocked(EvolvePanel).mock.calls.at(-1)![0];
  }

  const editorText = () => host.querySelector('[contenteditable]')!.textContent;
  async function editing(noSession = false) {
    const props = watchComposer();
    await mount([claude()], {}, 'claude', noSession); await tick(5000);
    const render = vi.mocked((Composer as typeof Composer & { render: (props: unknown, ref: { current: ComposerHandle }) => unknown }).render);
    const editor = () => render.mock.calls.at(-1)![1].current;
    act(() => editor().appendText('原稿'));
    return { props, editor };
  }

  const clickComposer = (label: string) => act(async () => {
    host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click();
  });

  const body = () => host.querySelector<HTMLElement>('.cz-composer__editor')!;
  const select = (id: string) => act(async () => side().onSelectSession(id));
  async function purge(id: string) {
    vi.spyOn(api, 'purgeSession').mockResolvedValue({ ok: true, purgedIds: [id] });
    await act(async () => side().onPurgeSession!(id));
  }

  for (const voice of [true, false]) it.each([
    '前台', '切走', '切回', '最大化', '永久删除', '发送', '首次发送', '无编号切走', '组字',
    ...voice ? ['段前', '段内', '段内改写', '段后', '附件', '引用', '整段兜底', '空段发送', '录音中发送', '后台中间', '组字切走', '空最终', '停录后关闭'] : [],
  ])(`迟到${voice ? '听写' : '文件'}：%s`, async mode => {
    const recorder = await import('../core/speech/recorder');
    const stream = await import('../core/speech/sttStream');
    const ensure = await import('../core/speech/ensure');
    const close = vi.fn();
    vi.spyOn(recorder, 'micSupport').mockReturnValue({ ok: true });
    const open = vi.spyOn(recorder, 'openMic').mockResolvedValue({ rate: 16000, close, resume() {}, alive: () => true });
    const batch = mode === '整段兜底';
    vi.spyOn(stream, 'isSupported').mockReturnValue(!batch);
    vi.spyOn(ensure, 'ensureSpeech').mockResolvedValue(undefined);
    const start = vi.spyOn(stream, 'startSession').mockReturnValue({ active: true, sendPcm() {}, end() {}, cancel() {} });
    let finish!: () => void;
    if (batch) vi.spyOn(api, 'stt').mockImplementation(() => new Promise(resolve => { finish = () => resolve({ text: '最终' }); }));
    if (!voice) vi.spyOn(api, 'pick').mockImplementation(() => new Promise(resolve => {
      finish = () => resolve({ items: [{ path: '/mock/file.txt', kind: 'file', isImage: false, previewToken: 'test' }], supportsMixed: false });
    }));
    const dock = batch || mode === '最大化' || mode === '停录后关闭';
    if (dock) vi.mocked<(props: EvolvePanelProps) => ReactElement | null>(EvolvePanel).mockImplementation(({ stageDock }) => <div role="dialog">{stageDock?.node}</div>);
    const fresh = mode === '首次发送' || mode === '无编号切走';
    const { editor, props } = await editing(fresh);
    writeSessionDraft('s2', { text: 'ORIGINAL2' });
    let closeStage!: () => Promise<void>;
    if (dock) {
      const stage = await pendingStage('dock', 'a');
      closeStage = async () => { await stage.exit(true); };
      await act(async () => stage.finish());
      act(() => editor().appendText('原稿'));
    }
    if (mode === '附件') act(() => { editor().insertChips([{ kind: 'file', path: '/mock/file.txt' }]); });
    const quotes = [{ quote: '引用', reply: '回复' }];
    if (mode === '引用') act(() => props().onRestoreQuotes!(quotes));
    const empty = fresh || mode === '空段发送';
    if (voice) {
      await clickComposer('语音输入');
      if (batch) {
        open.mock.calls[0][0](new Float32Array(8000));
        await clickComposer('停止录音并识别');
      } else {
        const cb = start.mock.calls[0][0];
        if (!empty) act(() => cb.onPartial!('临时', ''));
        if (mode !== '录音中发送') await clickComposer('正在听写，点击结束');
        finish = () => cb.onFinal!(mode === '段内' ? '临时最终' : mode === '空最终' ? '  ' : '最终');
      }
    } else await clickComposer('添加文件');
    const sent = mode.endsWith('发送');
    if (sent) {
      act(() => editor().submit());
      expect(sends()[0].text).toBe(voice && !empty ? '原稿临时' : '原稿');
      if (voice) expect(close).toHaveBeenCalledOnce();
      act(() => editor().appendText('新稿ABCDE'));
    }
    const id = dock ? 'a' : sent ? sends()[0].sessionId : 's1';
    const inside = mode.startsWith('段内');
    if (mode === '段前' || inside || mode.startsWith('组字')) act(() => {
      if (mode.startsWith('组字')) body().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      setSelectionOffsets(body(), inside ? 3 : 0);
      body().dispatchEvent(new InputEvent('beforeinput', { bubbles: true, inputType: 'insertText' }));
      body().textContent = inside ? '原稿临改时' : voice ? '用户原稿临时' : '用户原稿';
      body().dispatchEvent(new Event('input', { bubbles: true }));
    });
    if (mode === '段后') act(() => editor().appendText('尾'));
    if (mode === '附件') act(() => { editor().insertChips([{ kind: 'file', path: '/mock/end.txt' }]); });
    const away = ['切走', '永久删除', '无编号切走', '段前', '附件', '后台中间', '组字切走', '空最终'].includes(mode);
    if (mode === '组字切走') {
      act(() => start.mock.calls[0][0].onPartial!('候选', ''));
      expect(body().textContent).toBe('用户原稿临时');
    }
    if (away || mode === '切回') await select('s2');
    if (mode === '组字切走') expect(readSessionDraft(id).text).toBe('用户原稿临时');
    if (mode === '后台中间' || mode === '空最终') {
      const cb = start.mock.calls[0][0];
      for (const text of ['后台', '更新']) {
        act(() => cb.onPartial!(text, ''));
        expect(readSessionDraft(id).text).toBe('原稿临时');
      }
    }
    if (mode === '切回') await select('s1');
    if (mode === '永久删除') await purge(id);
    if (mode === '停录后关闭') {
      await closeStage();
      expect(readSessionDraft('a').text).toBe('原稿临时');
      setSelectionOffsets(body(), 1);
      await act(async () => finish());
      await tick(500);
      expect(readSessionDraft('a').text).toBe('原稿最终');
      expect(readSessionDraft('s1').text).toBe('原稿');
      expect(editorText()).toBe('原稿');
      expect(getSelectionOffsets(body())).toEqual({ anchor: 1, focus: 1 });
      return;
    }
    if (dock) {
      const next = await pendingStage('full', 'a');
      await act(async () => next.finish());
    }
    setSelectionOffsets(body(), away ? 3 : scanEditor(body()).text.length);
    const before = body().innerHTML;
    // jsdom 会静默忽略指向离屏节点的选区，连尝试移动也应拦住。
    const selection = vi.spyOn(window.getSelection()!, 'setBaseAndExtent');
    await act(async () => finish());
    if (away) expect(selection).not.toHaveBeenCalled();
    selection.mockRestore();
    if (mode === '组字') {
      expect(body().innerHTML).toBe(before);
      act(() => { body().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })); });
    }
    if (fresh && away) expect(host.textContent).toContain(voice ? '语音识别结果没有可写入的会话' : '文件没有可写入的会话');
    const base = sent ? '新稿ABCDE' : inside ? '原稿临改时' : mode.startsWith('组字') || mode === '段前' ? '用户原稿' : '原稿';
    const file = ' @"/mock/file.txt" ';
    const expected = mode === '永久删除' || (fresh && away) ? '' : !voice ? base + file
      : mode === '空最终' ? '原稿更新' : sent && !empty ? base : base + (mode === '附件' ? file : '') + '最终' + (mode === '段后' ? '尾' : mode === '附件' ? ' @"/mock/end.txt" ' : '');
    await tick(500);
    expect(readSessionDraft(id)).toEqual({ text: expected, quotes: mode === '引用' ? quotes : [] });
    expect(readSessionDraft('s2').text).toBe('ORIGINAL2');
    expect(serialize(readSegments(body()))).toBe(away ? 'ORIGINAL2' : expected);
    const caret = away ? 3 : scanEditor(body()).text.length - Number(mode === '段后');
    expect(getSelectionOffsets(body())).toEqual({ anchor: caret, focus: caret });
    if (dock) {
      act(() => editor().appendText('!'));
      await tick(500);
      expect(readSessionDraft(id).text).toBe(expected + '!');
    }
  });

  async function dictating(fresh = false) {
    const recorder = await import('../core/speech/recorder');
    const stream = await import('../core/speech/sttStream');
    vi.spyOn(recorder, 'micSupport').mockReturnValue({ ok: true });
    vi.spyOn(recorder, 'openMic').mockResolvedValue({ rate: 16000, close() {}, resume() {}, alive: () => true });
    vi.spyOn(stream, 'isSupported').mockReturnValue(true);
    const start = vi.spyOn(stream, 'startSession').mockReturnValue({ active: true, sendPcm() {}, end() {}, cancel() {} });
    const { editor, props } = await editing(fresh);
    await clickComposer('语音输入');
    return { editor, props, cb: start.mock.calls[0][0] };
  }

  it('通话首句不认领匿名输入框在途的文件选择', async () => {
    let finish!: () => void;
    vi.spyOn(api, 'pick').mockImplementation(() => new Promise(resolve => {
      finish = () => resolve({ items: [{ path: '/mock/file.txt', kind: 'file', isImage: false, previewToken: 'test' }], supportsMixed: false });
    }));
    const { props } = await editing(true);
    await clickComposer('添加文件');
    const start = vi.spyOn(call, 'start').mockResolvedValue(undefined);
    act(() => props().onCall!());
    act(() => { start.mock.calls[0][0].send('通话首句'); });
    await act(async () => finish());
    expect(editorText()).not.toContain('file.txt');
    expect(readSessionDraft(sends()[0].sessionId).text).not.toContain('file.txt');
  });

  it('通话首句不认领匿名输入框的听写', async () => {
    const { props, cb } = await dictating(true);
    await clickComposer('正在听写，点击结束');
    const start = vi.spyOn(call, 'start').mockResolvedValue(undefined);
    act(() => props().onCall!());
    act(() => { start.mock.calls[0][0].send('通话首句'); });
    act(() => cb.onFinal!('匿名识别'));
    expect(sends()[0].text).toBe('通话首句');
    expect(editorText()).not.toContain('匿名识别');
    expect(readSessionDraft(sends()[0].sessionId).text).not.toContain('匿名识别');
  });

  it('组字期间取消听写，积压的识别不得写回', async () => {
    const { cb } = await dictating();
    act(() => body().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })));
    act(() => cb.onPartial!('积压', ''));
    await select('s2');
    await select('s1');
    expect(editorText()).toBe('原稿');
  });

  it('选中文字开始听写，空结果不删除选区', async () => {
    const recorder = await import('../core/speech/recorder');
    const stream = await import('../core/speech/sttStream');
    vi.spyOn(recorder, 'micSupport').mockReturnValue({ ok: true });
    vi.spyOn(recorder, 'openMic').mockResolvedValue({ rate: 16000, close() {}, resume() {}, alive: () => true });
    vi.spyOn(stream, 'isSupported').mockReturnValue(true);
    const start = vi.spyOn(stream, 'startSession').mockReturnValue({ active: true, sendPcm() {}, end() {}, cancel() {} });
    await editing();
    setSelectionOffsets(body(), 0, 1);
    await clickComposer('语音输入');
    act(() => start.mock.calls[0][0].onFinal!(''));
    expect(editorText()).toBe('原稿');
  });

  it.each([
    ['哈哈', 2, 2, '哈', '原稿哈最终'], ['哈哈', 3, 3, '哈', '原稿哈哈哈最终'],
    ['哈哈', 4, 4, '哈', '原稿最终哈'], ['哈哈', 3, 4, '哈', '原稿哈哈最终'],
    ['哈哈', 3, 3, '改', '原稿哈改哈最终'], ['😀😀', 4, 4, '😀', '原稿😀😀😀最终'],
    ['临时', 2, 2, '临', '原稿临最终'], ['临时', 0, 4, '用户整段', '用户整段最终'],
    ['临时', 3, 3, '改', '原稿临改时新改增结束'],
  ] as const)('听写真实选区 %s %i-%i 输入 %s', async (word, from, to, data, expected) => {
    const { cb } = await dictating();
    act(() => cb.onPartial!(word, ''));
    await clickComposer('正在听写，点击结束');
    const edit = (a: number, b: number, text: string) => act(() => {
      setSelectionOffsets(body(), a, b);
      const range = window.getSelection()!.getRangeAt(0);
      const event = { bubbles: true, inputType: 'insertText', data: text };
      body().dispatchEvent(new InputEvent('beforeinput', event));
      range.deleteContents();
      const node = document.createTextNode(text);
      range.insertNode(node);
      window.getSelection()!.collapse(node, text.length);
      body().dispatchEvent(new InputEvent('input', event));
    });
    edit(from, to, data);
    if (expected.endsWith('结束')) {
      act(() => cb.onPartial!('临时新增', ''));
      edit(6, 6, '改');
      act(() => cb.onFinal!('临时新增结束'));
    } else act(() => cb.onFinal!('最终'));
    expect([editorText(), readSessionDraft('s1').text]).toEqual([expected, expected]);
  });

  it.each(['insertFromPaste', 'insertFromDrop', 'insertReplacementText', 'historyUndo', 'historyRedo',
    'insertCompositionText', '程序', '粘贴', 'emoji', '附件', '整段', '跨段首', '跨段尾', '短换长', '长换短', '光标错位', '目标范围'])
  ('听写无预输入替换：%s', async mode => {
    const { cb, editor } = await dictating();
    const word = mode === 'emoji' ? '临😀' : '临时';
    act(() => cb.onPartial!(word, ''));
    await clickComposer('正在听写，点击结束');
    const tail = mode === '跨段尾' ? '用户' : '';
    const old = '原稿' + word + tail;
    const from = mode === '跨段首' ? 1 : mode === '整段' || mode === '长换短' ? 2 : 3;
    const to = mode === '跨段首' ? 3 : tail ? 5 : old.length;
    const data = mode === 'emoji' ? '😄' : mode === '短换长' || mode === '整段' ? '改文字' : '改';
    act(() => {
      if (tail) editor().appendText(tail);
      const ed = body();
      setSelectionOffsets(ed, from, to);
      const sel = window.getSelection()!;
      const range = sel.getRangeAt(0).cloneRange();
      const mutate = () => {
        range.deleteContents();
        const node = document.createTextNode(data);
        range.insertNode(node);
        sel.collapse(node, mode === '光标错位' ? 0 : data.length);
        ed.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: mode, data }));
        return true;
      };
      if (mode === '附件') {
        document.dispatchEvent(new Event('selectionchange'));
        editor().insertChips([{ kind: 'file', path: '/mock/x.txt' }]);
      } else if (mode === '程序') {
        ed.textContent = '原稿临改';
        setSelectionOffsets(ed, 4);
        ed.dispatchEvent(new Event('input', { bubbles: true }));
      } else if (mode === '粘贴') {
        const paste = new Event('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(paste, 'clipboardData', { value: { files: [], getData: () => data } });
        const original = document.execCommand;
        document.execCommand = mutate;
        try { ed.dispatchEvent(paste); } finally { document.execCommand = original; }
      } else {
        if (mode === '目标范围') {
          const ev = new InputEvent('beforeinput', { bubbles: true });
          Object.defineProperty(ev, 'getTargetRanges', { value: () => [range] });
          sel.collapse(ed, 0);
          ed.dispatchEvent(ev);
        }
        mutate();
      }
    });
    act(() => cb.onFinal!('最终'));
    await tick(500);
    const expected = mode === '附件' ? '原稿临 @"/mock/x.txt" 最终'
      : old.slice(0, from) + data + (mode === '跨段首' ? '时' : '') + '最终' + (tail ? '户' : '');
    expect([serialize(readSegments(body())), readSessionDraft('s1').text]).toEqual([expected, expected]);
  });

  it('匿名首发同批先改配置再连续提交，两条都使用刚选的模型', async () => {
    const { props, editor } = await editing(true);
    const original = editor();
    const next = { ...props().config, model: 'new' };
    act(() => {
      props().onConfigChange(next);
      original.submit();
      original.appendText('第二条');
      original.submit();
    });
    const [first] = sends();
    expect(first.config?.model).toBe('new');
    expect(sends().map(m => [m.sessionId, m.isNew, m.config])).toEqual([
      [first.sessionId, true, first.config], [first.sessionId, false, undefined],
    ]);
    expect(props().config.model).toBe('new');
  });

  it.each(['两次', '三次', '切走', '拒发'])('匿名首发连续提交：%s', async mode => {
    let finish!: () => void;
    vi.spyOn(api, 'pick').mockImplementation(() => new Promise(resolve => {
      finish = () => resolve({ items: [{ path: '/mock/file.txt', kind: 'file', previewToken: 'a', isImage: false }], supportsMixed: false });
    }));
    const { editor, cb } = await dictating(true);
    await clickComposer('正在听写，点击结束');
    await clickComposer('添加文件');
    const original = editor();
    act(() => {
      original.submit();
      if (mode === '切走') side().onSelectSession('s2');
      original.appendText('新稿');
      original.submit();
      if (mode === '三次') {
        original.appendText('第三条');
        original.submit();
      }
    });
    const [first, second] = sends();
    const { sessionId, config } = first;
    expect(sends().map(m => [m.sessionId, m.text, m.isNew, m.config, m.account])).toEqual(
      (mode === '三次' ? ['原稿', '新稿', '第三条'] : ['原稿', '新稿']).map((text, i) => [sessionId, text, i === 0, i === 0 ? config : undefined, first.account]));
    expect(editor().sessionKey).toBe(mode === '切走' ? 's2' : sessionId);
    if (mode === '拒发') {
      await emit({ t: 'send.rejected', sessionId, id: first.id!, retryNew: true });
      await emit({ t: 'send.rejected', sessionId, id: second.id! });
      expect(readSessionDraft(sessionId).text).toBe('原稿\n新稿');
    }
    act(() => cb.onFinal!('最终'));
    await act(async () => finish());
    await tick(500);
    const saved = readSessionDraft(sessionId).text;
    expect(saved).toContain('最终');
    expect(saved).toContain('/mock/file.txt');
    expect(serialize(readSegments(body()))).toBe(mode === '切走' ? '' : saved);
  });

  it.each(['同批', '下一批'])('匿名首发同批输入，最终识别在%s', async mode => {
    const { editor, cb } = await dictating(true);
    act(() => {
      editor().submit();
      editor().appendText('用户新稿');
      if (mode === '同批') cb.onFinal!('最终');
    });
    if (mode === '下一批') act(() => cb.onFinal!('最终'));
    await tick(500);
    expect([editorText(), readSessionDraft(sends()[0].sessionId).text]).toEqual(['用户新稿最终', '用户新稿最终']);
  });

  it.each([
    [0, '切回', '听写先', ''], [0, '切回', '文件先', ''], [0, '切回', '听写先', '用户'],
    [0, '后台', '听写先', '用户'], [0, '后台', '文件先', '用户'], [0, '原地', '文件先', '用户'],
    [0, '原地', '失败', '用户'], [3, '切回', '文件先', '用户'], [3, '后台', '听写先', '用户'],
    [4, '切回', '听写先', '用户'], [4, '原地', '文件先', '用户'],
  ] as const)('听写与上传交错 %i %s %s %s', async (at, where, order, tail) => {
    let finish!: () => void;
    vi.spyOn(api, 'upload').mockImplementation(() => new Promise((resolve, reject) => {
      finish = () => order === '失败' ? reject(new Error('失败'))
        : resolve({ path: '/mock/a.txt', kind: 'file', previewToken: 'a', isImage: false });
    }));
    const { editor, cb } = await dictating();
    act(() => cb.onPartial!('临时', ''));
    await clickComposer('正在听写，点击结束');
    if (at === 3) act(() => editor().appendText(tail));
    await act(async () => {
      setSelectionOffsets(body(), at);
      document.dispatchEvent(new Event('selectionchange'));
      const paste = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(paste, 'clipboardData', { value: { files: [new File(['x'], 'a.txt')] } });
      body().dispatchEvent(paste);
    });
    expect(body().querySelector('[data-pending]')).not.toBeNull();
    if (tail && at !== 3) act(() => editor().appendText(tail));
    if (where !== '原地') await select('s2');
    if (where === '切回') await select('s1');
    if (order !== '听写先') await act(async () => finish());
    act(() => cb.onFinal!('最终'));
    if (order === '听写先') await act(async () => finish());
    await tick(500);
    if (where === '后台') {
      expect(editorText()).toBe('');
      await select('s1');
    }
    const saved = readSessionDraft('s1').text.trim();
    expect(saved.replace('@"/mock/a.txt"', '').replace(/\s/g, '')).toBe(`原稿${at === 3 ? '临时' : ''}最终${tail}`);
    expect(saved.includes('/mock/a.txt')).toBe(order !== '失败');
    expect(body().querySelector('[data-pending]')).toBeNull();
    act(() => editor().submit());
    expect(sends()).toMatchObject([{ sessionId: 's1', text: saved }]);
  });

  it.each([false, true])('阶段最大化接手上传占位和发送门禁，已删：%s', async removed => {
    vi.mocked<(props: EvolvePanelProps) => ReactElement | null>(EvolvePanel).mockImplementation(({ stageDock }) => <div role="dialog">{stageDock?.node}</div>);
    let finish!: () => void;
    vi.spyOn(api, 'upload').mockImplementation(() => new Promise(resolve => {
      finish = () => resolve({ path: '/mock/a.txt', kind: 'file', previewToken: 'a', isImage: false });
    }));
    const { editor } = await editing();
    const dock = await pendingStage('dock', 'a');
    await act(async () => dock.finish());
    act(() => editor().appendText('正文'));
    const el = host.querySelector('.cz-composer__file')!;
    Object.defineProperty(el, 'files', { value: [new File(['x'], 'a.txt')] });
    await act(async () => { el.dispatchEvent(new Event('change', { bubbles: true })); });
    const pending = () => {
      expect.soft(host.querySelectorAll('.cz-chip--pending')).toHaveLength(1);
      expect.soft(host.querySelector<HTMLButtonElement>('.cz-composer__btn--send')?.disabled).toBe(true);
    };
    pending();
    if (removed) act(() => {
      body().querySelector('[data-pending]')!.remove();
      body().dispatchEvent(new Event('input', { bubbles: true }));
    });
    for (const position of ['full', 'dock', 'full'] as const) {
      const next = await pendingStage(position, 'a');
      await act(async () => next.finish());
      if (!removed) pending();
      else {
        expect(body().querySelector('[data-pending]')).toBeNull();
        expect(host.querySelector<HTMLButtonElement>('.cz-composer__btn--send')?.disabled).toBe(true);
      }
    }
    act(() => editor().submit());
    expect.soft(sends()).toHaveLength(0);
    await act(async () => finish());
    await tick(500);
    expect(readSessionDraft('a').text).toContain('正文');
    act(() => editor().submit());
    expect(sends()).toMatchObject([{ sessionId: 'a', text: removed ? '正文' : expect.stringContaining('/mock/a.txt') }]);
    expect(readSessionDraft('a').text).toBe('');
  });

  it.each(['无中间结果', '已有中间结果'])('听写结束切走后只替换发起会话的识别段：%s', async path => {
    const recorder = await import('../core/speech/recorder');
    const stream = await import('../core/speech/sttStream');
    vi.spyOn(recorder, 'micSupport').mockReturnValue({ ok: true });
    vi.spyOn(recorder, 'openMic').mockResolvedValue({ rate: 16000, close() {}, resume() {}, alive: () => true });
    vi.spyOn(stream, 'isSupported').mockReturnValue(true);
    const start = vi.spyOn(stream, 'startSession').mockReturnValue({ active: true, sendPcm() {}, end() {}, cancel() {} });
    const { editor } = await editing();
    writeSessionDraft('s2', { text: '另一个草稿' });
    await clickComposer('语音输入');
    const callbacks = start.mock.calls[0][0];
    if (path === '已有中间结果') act(() => callbacks.onPartial!('临时', ''));
    await clickComposer('正在听写，点击结束');
    await act(async () => side().onSelectSession('s2'));
    act(() => callbacks.onFinal!('最终'));
    expect(editorText()).toBe('另一个草稿');
    act(() => editor().submit());
    expect(sends()).toMatchObject([{ sessionId: 's2', text: '另一个草稿' }]);
    await act(async () => side().onSelectSession('s1'));
    expect(editorText()).toBe('原稿最终');
  });

  it.each(['本机', '桌面解析', 'session.focus'])('文件回执只归发起会话：%s', async path => {
    let release!: () => void;
    const file = '/mock/original.txt';
    if (path === '桌面解析') vi.stubGlobal('cosyeeDesktop', { pick: async () => [file] });
    const read = vi.spyOn(api, path === '桌面解析' ? 'pickPaths' : 'pick').mockReturnValue(new Promise(resolve => {
      release = () => resolve({ items: [{ path: file, kind: 'file', previewToken: 'test', isImage: false }], supportsMixed: false });
    }));
    const { editor } = await editing();
    writeSessionDraft('s2', { text: '另一个草稿' });
    await clickComposer('添加文件');
    expect(read).toHaveBeenCalledOnce();
    if (path === 'session.focus') await emit({ t: 'session.focus', sessionId: 's2', cwd: session.cwd });
    else await act(async () => side().onSelectSession('s2'));
    await act(async () => release());
    act(() => editor().submit());
    expect(sends()).toMatchObject([{ sessionId: 's2', text: '另一个草稿' }]);
    await act(async () => side().onSelectSession('s1'));
    act(() => editor().submit());
    expect(sends()[1]).toMatchObject({ sessionId: 's1', text: expect.stringContaining(file) });
    expect(sends()[1].text).toContain('原稿');
  });

  it('配置接受前切走，不保存原会话的默认设置', async () => {
    const props = watchComposer();
    modelApis();
    vi.spyOn(engineApi, 'session').mockResolvedValue({
      info: { account: { machine: 'local', type: 'codex', accountId: 'default' } }, capabilities: [{ id: 'fork', version: 1 }],
    } as Awaited<ReturnType<typeof engineApi.session>>);
    let accept!: () => void;
    vi.spyOn(api, 'configureSession').mockImplementation(() => new Promise(resolve => {
      accept = () => resolve({ revision: 1, fields: { model: { ok: true, effective: 'now' } } });
    }));
    await mount([codex], { engine: 'codex', config: { engine: 'codex', model: 'mock', effort: 'medium' } }, 'codex');
    await tick(4000);
    await act(async () => props().onConfigChange({ ...props().config, model: 'new' }));
    await select('s2');
    const defaults = vi.spyOn(api, 'saveDefaults');
    await act(async () => accept());
    expect(defaults).not.toHaveBeenCalled();
  });

  it.each(engines)('%s 配置失败不撤销等待期间的服务端更新', async (engine, row) => {
    const props = watchComposer();
    modelApis();
    vi.spyOn(engineApi, 'session').mockResolvedValue({
      info: { account: { machine: 'local', type: engine, accountId: 'default' } }, capabilities: [{ id: 'fork', version: 1 }],
    } as Awaited<ReturnType<typeof engineApi.session>>);
    let reject!: (e: Error) => void;
    const request = vi.spyOn(api, 'configureSession').mockImplementation(() => new Promise((_, fail) => { reject = fail; }));
    await mount([row], { engine, config: { engine, model: 'mock', effort: 'medium' } }, engine);
    await tick(4000);
    await act(async () => props().onConfigChange({ ...props().config, model: 'new' }));
    expect(request).toHaveBeenCalledOnce();
    await act(async () => side().onSelectSession('s2'));
    await emit({ t: 'session.config', sessionId: 's1', config: { engine, model: 'server', effort: 'high' } });
    await act(async () => reject(new Error('拒绝')));
    await act(async () => side().onSelectSession('s1'));
    expect(props().config).toMatchObject({ model: 'server', effort: 'high' });
  });

  it.each([true, false, '同批'])('启动核对前连接关闭，曾连上：%s', async opened => {
    const link = network();
    let pins!: (rows: SessionSummary[]) => void, list!: (rows: SessionSummary[]) => void;
    const read = vi.spyOn(api, 'sessions').mockImplementation(() => new Promise(resolve => { list = resolve; }));
    vi.spyOn(api, 'pins').mockImplementationOnce(() => new Promise(resolve => { pins = resolve; }));
    await mount([claude()], {}, 'claude', false, false, { id: 's2', cwd: session.cwd, draft: false });
    if (opened === true) await link(true, true);
    await link(false, opened === '同批');
    await act(async () => pins([{ ...session, id: 'pin' }]));
    expect(side().currentSessionId).toBe(opened ? 'pin' : null);
    await act(async () => list([session, { ...session, id: 's2' }]));
    expect(side().currentSessionId).toBe(opened ? 'pin' : 's2');
    expect(read).toHaveBeenCalledOnce();
  });

  it('启动连续三次目录请求只在最后一次落地后恢复上次会话', async () => {
    const requests: ((rows: SessionSummary[]) => void)[] = [];
    vi.spyOn(api, 'sessions').mockImplementation(() => new Promise(resolve => requests.push(resolve)));
    vi.spyOn(api, 'pins').mockResolvedValue([{ ...session, id: 'pin' }]);
    const last = { id: 's2', cwd: session.cwd, draft: false };
    await mount([claude()], {}, 'claude', false, false, last);
    const change = (seq: number) => emit({ t: 'sessions.changed', epoch: 'x', seq, dirs: [session.cwd], scopes: [], items: [] });
    const finish = (i: number) => act(async () => requests[i]([session, { ...session, id: 's2' }]));
    await change(1); await finish(0);
    await change(2); await finish(1);
    expect(side().currentSessionId).toBeNull();
    await finish(2);
    expect(side().currentSessionId).toBe('s2');
    expect(readLastSession()).toEqual(last);
    expect(requests).toHaveLength(3);
  });

  it('输入框操作归属：未选会话时提交仍在原目录新建，不抢新选择', async () => {
    const { editor } = await editing(true);
    expect(side().currentSessionId).toBeNull();
    act(() => { side().onSelectSession('s2'); editor().submit(); });
    expect(sends()).toMatchObject([{ isNew: true, cwd: '/mock', text: '原稿' }]);
    expect(sends()[0].sessionId).not.toBe('s2');
    expect(side().currentSessionId).toBe('s2');
    expect(editorText()).toBe('');
  });

  it.each(['切换后提交', '先改模型', '旧菜单'])('输入框操作归属：%s', async path => {
    const { props, editor } = await editing();
    const old = props();
    const request = vi.spyOn(api, 'configureSession');
    await act(async () => {
      if (path !== '先改模型') side().onSelectSession('s2');
      if (path !== '切换后提交') old.onConfigChange({ ...old.config, model: 'opus' });
      if (path !== '旧菜单') editor().submit();
    });
    if (path !== '先改模型') {
      expect(side().currentSessionId).toBe('s2');
      expect(props().config.model).toBe('sonnet');
      expect(editorText()).toBe('');
      await act(async () => side().onSelectSession('s1'));
      await tick(2000);
    }
    if (path === '旧菜单') {
      expect(request.mock.calls).toEqual([['s1', { model: 'opus' }]]);
      expect(editorText()).toBe('原稿');
      act(() => editor().submit());
    }
    expect(props().config.model).toBe(path === '切换后提交' ? 'sonnet' : 'opus');
    expect(sends()).toMatchObject([{ sessionId: 's1', text: '原稿', isNew: false }]);
    expect(sends()[0]).not.toHaveProperty('config');
    expect(editorText()).toBe('');
  });

  it.each(['计划修改', '意图纠正'])('恢复原文归属：切换后提交%s，失效回执只恢复到原会话', async path => {
    const { editor } = await editing();
    const plan = path === '计划修改';
    await emit({ t: 'prompts', sessionId: 's1', items: [plan ? { kind: 'plan', id: 'p', plan: '步骤', at }
      : { kind: 'intent', id: 'p', understanding: '意图', seconds: 0, deadline: null, held: false, at }] });
    act(() => { side().onSelectSession('s2'); editor().submit(); });
    const sent = vi.mocked(socket.send).mock.calls.map(([m]) => m).find(m => m.t === 'prompt.reply');
    expect(sent).toMatchObject({ sessionId: 's1', id: 'p', reply: plan ? { kind: 'revise', feedback: '原稿' } : { kind: 'intentCorrect', text: '原稿' } });
    await emit({ t: 'prompt.reply.result', sessionId: 's1', id: 'p', reqId: sent!.reqId, ok: false, reason: 'stale' });
    expect(editorText()).toBe('');
    await act(async () => side().onSelectSession('s1'));
    await tick(2000);
    expect(editorText()).toBe('原稿');
  });

  it.each(['新会话撤回', '旧会话撤回', '旧会话回退'])('恢复原文归属：%s', async path => {
    const { props } = await editing();
    const rewind = path === '旧会话回退';
    const sessionId = path === '新会话撤回' ? 's2' : 's1';
    if (rewind) props().onRewind!('u');
    else if (sessionId === 's1') props().onQueueCancel!('q'); // s2 的撤回来自其他页面
    const request = vi.mocked(socket.send).mock.calls.at(-1)?.[0];
    const result: ServerMsg = request?.t === 'rewind'
      ? { t: 'rewind.result', sessionId, reqId: request.reqId, targetId: 'u', ok: true, prefillText: '恢复' }
      : { t: 'queue.cancelled', sessionId, id: 'q', ok: true, text: '恢复' };
    act(() => {
      side().onSelectSession('s2');
      for (const fn of listeners) fn(result);
    });
    expect(editorText()).toBe(sessionId === 's2' ? '恢复' : '');
    await act(async () => side().onSelectSession('s1'));
    await tick(2000);
    expect(editorText()).toBe(rewind ? '恢复' : sessionId === 's1' ? '原稿\n恢复' : '原稿');
  });

  it('防线：断线通知同批提交不清空原稿', async () => {
    network();
    const { editor } = await editing();
    act(() => {
      for (const [notify] of vi.mocked(socket.onConnChange).mock.calls) notify(false);
      editor().submit();
    });
    expect(sends()).toEqual([]);
    expect(editorText()).toBe('原稿');
  });

  it('防线：切换同批的旧输入框用原模型发信和回退，不打断新会话', async () => {
    const spoken = vi.spyOn(call, 'onUserTextSent');
    const defaults = vi.spyOn(api, 'saveDefaults');
    const { props, editor } = await editing();
    await emit({ t: 'session.config', sessionId: 's2', config: { model: '', effort: 'high' } });
    const old = props();
    spoken.mockClear(); defaults.mockClear();
    act(() => {
      side().onSelectSession('s2');
      old.onRewind!('u');
      editor().submit();
      old.onConfigChange({ ...old.config, model: 'opus' });
    });
    expect(socket.send).toHaveBeenCalledWith(expect.objectContaining({ t: 'rewind', sessionId: 's1', config: expect.objectContaining({ model: 'sonnet' }) }));
    expect(old.config.model).toBe('sonnet');
    expect(sends()).toMatchObject([{ sessionId: 's1', isNew: false }]);
    expect(sends()[0]).not.toHaveProperty('config');
    expect(spoken).not.toHaveBeenCalled();
    expect(defaults).not.toHaveBeenCalled();
  });

  it('防线：旧输入框回调不能覆盖新会话引用和启动记忆', async () => {
    const { props } = await editing();
    const old = props();
    const quotes = [{ quote: '引用', reply: '新回复' }];
    writeSessionDraft('s2', { text: '新稿', quotes });
    await act(async () => side().onSelectSession('s2'));
    expect(props().quotes).toEqual(quotes);
    act(() => { old.onSend('旧消息', []); old.onClearQuotes!(); });
    expect(props().quotes).toEqual(quotes);
    expect(readLastSession()?.id).toBe('s2');
  });

  it('防线：后台模式从未打开的摘要继承模型与强度', async () => {
    const props = watchComposer();
    const config = { model: 'opus', effort: 'high' } as const;
    vi.spyOn(api, 'sessions').mockResolvedValue([session, { ...session, id: 's2', config }]);
    await mount([claude()]);
    await emit({ t: 'mode', sessionId: 's2', permissionMode: 'plan' });
    await act(async () => side().onSelectSession('s2'));
    expect(props().config).toMatchObject({ ...config, permissionMode: 'plan' });
  });

  it.each(['正文', '引用', '永久删除', '切回', '后分支', '删除前分支', '删除后分支', '同编号阶段', '重复点击'])('迟到分支：%s', async mode => {
    if (mode === '同编号阶段') vi.mocked<(props: EvolvePanelProps) => ReactElement | null>(EvolvePanel).mockImplementation(({ stageDock }) => <div role="dialog">{stageDock?.node}</div>);
    const view = vi.spyOn(flow, 'ConversationView');
    await editing();
    await emit({ t: 'replay', sessionId: 's1', events: [
      { type: 'cosyee_user', id: 'u', text: 'first', at }, { type: 'cosyee_user', id: 'v', text: 'second', at: at + 1 },
    ], status: 'idle' } as ServerMsg);
    await tick(100);
    let finish!: () => void;
    vi.spyOn(api, 'forkSession').mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ sessionId: 'child' });
    }));
    const props = view.mock.calls.at(-1)![0];
    if (mode.endsWith('后分支')) props.onForkAfter!(undefined, false);
    else props.onFork!('v', false);
    if (mode.startsWith('删除')) {
      await purge('child');
      await act(async () => finish());
      expect(side().currentSessionId).toBe('s1');
      expect(readSessionDraft('child').text).toBe('');
      return;
    }
    if (mode === '同编号阶段' || mode === '重复点击') {
      if (mode === '重复点击') await select('s1');
      else {
        const stage = await pendingStage('dock', 's1');
        await act(async () => stage.finish());
        await stage.exit(true);
      }
      expect(side().currentSessionId).toBe('s1');
      await act(async () => finish());
      expect(side().currentSessionId).toBe(mode === '重复点击' ? 's1' : 'child');
      expect(host.textContent!.includes('已分支出新会话')).toBe(mode === '重复点击');
      return;
    }
    await select('s2');
    const quotes = mode === '引用' ? [{ quote: '引用', reply: '回复' }] : [];
    const text = mode === '正文' ? 'new' : '';
    writeSessionDraft('child', { text, quotes });
    if (mode === '永久删除') await purge('child');
    await select('s1');
    await act(async () => finish());
    expect(readSessionDraft('child')).toEqual({ text: mode === '切回' ? 'second' : text, quotes });
    expect(side().currentSessionId).toBe('s1');
    expect(host.textContent).toContain('已分支出新会话，见侧栏');
  });

  function holdSetting() {
    let finish!: (ok: boolean) => void;
    vi.mocked(fetch).mockReturnValueOnce(new Promise<Response>(resolve => {
      finish = ok => resolve(Response.json({ revision: 1, fields: { ultracode: { ok, effective: 'now' } } }));
    }));
    return finish;
  }

  it.each(['成功', '切走', '切回', '原配置失败', '途中失败', '换号后仍待确认', '工具失败后再成功', '工具缺回执', '其他会话工具失败'])('计划换号批准复验选择与配置：%s', async mode => {
    const { props } = await editing();
    await emit({ t: 'prompts', sessionId: 's1', items: [{ kind: 'plan', id: 'p', plan: '步骤', at }] });
    await act(async () => { await vi.dynamicImportSettled(); });
    const approve = vi.mocked(PromptBar).mock.calls.at(-1)![0].onSwitchApprove!;
    let switched!: () => void;
    vi.spyOn(api, 'switchSessionAccount').mockImplementationOnce(() => new Promise(resolve => {
      switched = () => resolve({ ok: true });
    }));
    const change = async () => {
      const finish = holdSetting();
      await act(async () => props().onConfigChange({ ...props().config, ultracode: !props().config.ultracode }));
      return finish;
    };
    const initial = mode === '原配置失败' ? holdSetting() : undefined;
    const saving = initial && api.configureSession('s1', { ultracode: true });
    const pending = approve('p', 'work');
    expect(api.switchSessionAccount).toHaveBeenCalledWith('s1', { account: 'work', wait: true });
    if (mode === '切走' || mode === '切回') await select('s2');
    if (mode === '切回') await select('s1');
    if (mode.includes('工具')) {
      const id = mode === '其他会话工具失败' ? 's2' : 's1';
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ revision: 2, fields: { tools: { ok: mode === '工具缺回执' } } }));
      await expect(api.applyToolProfile({ tools: { Read: false } }, 'session', id)).rejects.toThrow('工具配置未确认');
      await flush();
      if (mode === '工具失败后再成功') {
        await api.configureSession(id, { ultracode: true });
        await flush();
      }
    }
    const later = mode === '途中失败' || mode === '换号后仍待确认' ? await change() : undefined;
    await act(async () => { initial?.(false); await saving; if (mode === '途中失败') later!(false); });
    const approvals = () => vi.mocked(socket.send).mock.calls.map(([m]) => m).filter(m => m.t === 'prompt.reply');
    await act(async () => switched());
    if (mode === '换号后仍待确认') {
      expect(approvals()).toHaveLength(0);
      await act(async () => later!(true));
    }
    await act(async () => pending);
    expect(approvals()).toEqual(mode === '成功' || mode === '换号后仍待确认' || mode === '其他会话工具失败'
      ? [expect.objectContaining({ sessionId: 's1', id: 'p', reply: { kind: 'approve' } })] : []);
  });

  it.each(['计划换编号', '计划转意图', '意图结束', '新增计划'])('配置等待期间%s，保留反馈且不投递', async mode => {
    const { editor } = await editing();
    const plan = { kind: 'plan', id: 'p', plan: '步骤', at } as const;
    const intent = { kind: 'intent', id: 'p', understanding: '意图', seconds: 0, deadline: null, held: false, at } as const;
    if (mode !== '新增计划') await emit({ t: 'prompts', sessionId: 's1', items: [mode === '意图结束' ? intent : plan] });
    const finish = holdSetting();
    const saving = api.configureSession('s1', { ultracode: true });
    await Promise.resolve();
    act(() => editor().submit());
    expect(editorText()).toBe('原稿');
    await emit({ t: 'prompts', sessionId: 's1', items: mode === '意图结束' ? [] : [mode === '计划转意图' ? intent : { ...plan, id: 'new' }] });
    await act(async () => { finish(true); await saving; });
    expect(editorText()).toBe('原稿');
    expect(sends()).toHaveLength(0);
    expect(vi.mocked(socket.send).mock.calls.some(([m]) => m.t === 'prompt.reply')).toBe(false);
  });

  it.each([false, true])('防线：计划交接晚到不抢选择，打开交接会话沿用原配置，切回：%s', async back => {
    const { props } = await editing();
    await emit({ t: 'prompts', sessionId: 's1', items: [{ kind: 'plan', id: 'p', plan: '步骤', at }] },
      { t: 'session.config', sessionId: 's1', config: { model: 'opus', effort: 'high' } });
    let finish!: () => void;
    const handoff = vi.spyOn(api, 'planHandoff').mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ sessionId: 'child', cwd: session.cwd });
    }));
    await act(async () => { await vi.dynamicImportSettled(); });
    await act(async () => host.querySelector<HTMLButtonElement>('button[title*="在新会话里按计划执行"]')!.click());
    expect(handoff).toHaveBeenCalledTimes(1);
    await select('s2');
    if (back) await select('s1');
    await act(async () => finish());
    expect(side().currentSessionId).toBe(back ? 's1' : 's2');
    expect(host.textContent).toContain('已交接到新会话，见侧栏');
    await act(async () => side().onSelectSession('child'));
    expect(props().config).toMatchObject({ model: 'opus', effort: 'high', permissionMode: 'auto' });
  });

  it('防线：切走同批从首条消息分支不能抢走选择', async () => {
    const view = vi.spyOn(flow, 'ConversationView');
    await editing();
    await emit({ t: 'replay', sessionId: 's1', events: [{ type: 'cosyee_user', id: 'u', text: '首条', at }], status: 'idle' } as ServerMsg);
    await tick(100);
    const old = view.mock.calls.at(-1)![0];
    expect(old.turns[0]?.userId).toBe('u');
    act(() => { side().onSelectSession('s2'); old.onFork!('u', false); });
    expect(side().currentSessionId).toBe('s2');
  });

  it('防线：草稿切走同批旧账号与引擎菜单不改偏好', async () => {
    const accounts = vi.spyOn(draft, 'DraftAccountPicker');
    const engines = vi.spyOn(draftEngine, 'DraftEnginePicker');
    const prefs = vi.spyOn(api, 'saveDraftPrefs');
    const bind = vi.spyOn(api, 'setDraftAccount');
    await mount([claude(), codex, { ...claude(), id: 'work', active: false, isDefault: false }]);
    await act(async () => side().onNewSession());
    const account = accounts.mock.calls.at(-1)![0], engine = engines.mock.calls.at(-1)![0];
    prefs.mockClear(); bind.mockClear();
    act(() => { side().onSelectSession('s2'); account.onChange('work'); engine.onChange('codex'); });
    expect(bind).not.toHaveBeenCalled();
    expect(prefs).not.toHaveBeenCalled();
    expect(side().currentSessionId).toBe('s2');
  });

  it('回退同会话只允许一个在途，跨会话并行，错目标和重复回执不生效', async () => {
    const { props } = await editing();
    props().onRewind!('u');
    props().onRewind!('v');
    await act(async () => side().onSelectSession('s2'));
    props().onRewind!('w');
    const requests = vi.mocked(socket.send).mock.calls.map(([m]) => m).filter(m => m.t === 'rewind');
    expect(requests.map(m => m.targetId)).toEqual(['u', 'w']);
    const [a, b] = requests.map(({ sessionId, targetId, reqId }) => ({ t: 'rewind.result', sessionId, targetId, reqId, ok: true, prefillText: targetId } as const));
    await emit({ ...a, reqId: '旧请求', prefillText: '旧' }, { ...a, targetId: 'wrong', prefillText: '错' }, b, a, { ...b, prefillText: '重复' });
    expect(editorText()).toBe('w');
    expect(readSessionDraft('s1').text).toBe('u');
  });

  it('单次永久删除关联组中途失败，仍清掉已删除的来源草稿', async () => {
    await editing();
    writeSessionDraft('source', { text: '来源' });
    writeSessionDraft('failed', { text: '保留' });
    vi.spyOn(api, 'purgeSession').mockRejectedValue(new ApiError('清理失败', 500, { purgedIds: ['source'] }));
    await act(async () => side().onPurgeSession!('failed'));
    expect(readSessionDraft('source').text).toBe('');
    expect(readSessionDraft('failed').text).toBe('保留');
  });

  it.each(['单个', '批量'])('普通删除保留草稿，%s永久删除只清成功项且忽略迟到撤回', async path => {
    const link = network();
    await editing();
    vi.spyOn(api, 'deleteSession').mockResolvedValue({ ok: true, deletedIds: ['s1'] });
    await act(async () => { side().onDeleteSession(session); });
    expect(readSessionDraft('s1').text).toBe('原稿');
    const late = { t: 'queue.cancelled', sessionId: 's1', id: 'q', ok: true, text: '迟到' } as const;
    await emit(late);
    expect(readSessionDraft('s1').text).toBe('原稿\n迟到');
    writeSessionDraft('child', { text: '关联' });
    writeSessionDraft('failed', { text: '保留' });
    const result = { ok: true, purgedIds: ['s1', 'child'], purged: 2, failed: 1, error: '失败' } as const;
    vi.spyOn(api, 'purgeSession').mockResolvedValue(result);
    vi.spyOn(api, 'purgeDeleted').mockResolvedValue(result);
    await act(async () => {
      if (path === '单个') side().onPurgeSession!('s1');
      else side().onPurgeSessions!(['s1', 'failed']);
    });
    await link(false);
    await emit({ ...late, id: 'q2' });
    expect(readSessionDraft('s1').text).toBe('');
    expect(readSessionDraft('child').text).toBe('');
    expect(readSessionDraft('failed').text).toBe('保留');
    expect(editorText()).toBe('');
  });

  const modes = ['dock', 'full'];
  const restoredPanel = () => host.querySelector('[role="dialog"][data-tab="skills"][data-target="skill:review"]');
  const headerBack = () => (vi.mocked(AppShell).mock.calls.at(-1)![0].header as ReactElement<{ back?: { onClick(): void } }> | null)?.props.back;
  async function pendingStage(mode: string, id: string, cwd = session.cwd) {
    const panel = await openPanel();
    let finish!: () => void;
    vi.spyOn(api, 'evolveSkillOptSession').mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ sessionId: id, cwd, summary: { ...session, id, cwd } });
    }));
    act(() => {
      if (mode === 'dock') panel.onStageDock!({ sessionId: id, cwd: null });
      else panel.onOpenStageSession!(id, null, 'skill:review');
    });
    return { finish, async exit(open: boolean) {
      if (open) expect(side().currentSessionId).toBe(id);
      expect(side().evolveFocusId).toBe(open && mode === 'full' ? id : null);
      expect(!!headerBack()).toBe(open && mode === 'full');
      if (mode === 'dock') {
        expect(vi.mocked(EvolvePanel).mock.calls.at(-1)![0].stageDock?.sessionId).toBe(open ? id : undefined);
        await act(async () => { panel.onClose(); });
        expect(host.querySelector('[role="dialog"]')).toBeNull();
      } else if (open) {
        expect(host.querySelector('[role="dialog"]')).toBeNull();
        await act(async () => { headerBack()!.onClick(); });
        expect(restoredPanel()).not.toBeNull();
      }
      expect(side().evolveFocusId).toBeNull();
      expect(headerBack()).toBeUndefined();
    } };
  }

  it.each(['关闭', '保存后关闭', '最大化', '切阶段', '整页返回'])('阶段输入未到防抖时间就%s，立即保存所属草稿', async path => {
    vi.mocked<(props: EvolvePanelProps) => ReactElement | null>(EvolvePanel)
      .mockImplementation(({ stageDock }) => <div role="dialog">{stageDock?.node}</div>);
    const { editor } = await editing();
    const stage = await pendingStage(path === '整页返回' ? 'full' : 'dock', 'a');
    await act(async () => stage.finish());
    act(() => editor().appendText('阶段输入'));
    expect(editorText()).toBe('阶段输入');
    if (path === '保存后关闭') await tick(1000);
    if (path.endsWith('关闭')) await stage.exit(true);
    else if (path === '整页返回') await act(async () => headerBack()!.onClick());
    else {
      const next = await pendingStage(path === '最大化' ? 'full' : 'dock', path === '最大化' ? 'a' : 'b');
      await act(async () => next.finish());
    }
    expect(readSessionDraft('a').text).toBe('阶段输入');
    expect(editorText()).toBe(path === '最大化' ? '阶段输入' : path === '切阶段' ? '' : '原稿');
  });

  async function settle(order: string, stage: () => void, other: () => void) {
    const [first, second] = order.endsWith('阶段先') ? [stage, other] : [other, stage];
    if (order.startsWith('同批')) await act(async () => { first(); second(); });
    else {
      await act(async () => { first(); });
      await act(async () => { second(); });
    }
  }

  it.each(modes.flatMap(mode => ['阶段先', '删除先', '同批阶段先', '同批删除先'].flatMap(order =>
    ['外层', '阶段', '两者', '无剩余'].map(target => ({ mode, order, target })))))('阶段与删除 $mode $order 删$target', async ({ mode, order, target }) => {
    await mount([claude()]); await tick(5000);
    const id = target === '阶段' ? 's2' : 'a';
    const deletedIds = target === '阶段' ? [id] : target === '两者' ? ['s1', id] : target === '无剩余' ? ['s1', 's2'] : ['s1'];
    let remove!: () => void;
    if (deletedIds.length > 1) {
      vi.spyOn(api, 'deleteSessions').mockImplementationOnce(() => new Promise(resolve => {
        remove = () => resolve({ deleted: deletedIds.length, skipped: 0, deletedIds });
      }));
      act(() => side().onDeleteSessions(session.cwd, deletedIds));
    } else {
      vi.spyOn(api, 'deleteSession').mockImplementationOnce(() => new Promise(resolve => {
        remove = () => resolve({ ok: true, deletedIds });
      }));
      act(() => side().onDeleteSession({ ...session, id: deletedIds[0] }));
    }
    const stage = await pendingStage(mode, id);
    const panel = host.querySelector('[role="dialog"]');
    await settle(order, stage.finish, remove);
    if (order === '阶段先' && deletedIds.includes(id)) {
      expect(panel).not.toBeNull();
      if (mode === 'full') expect(restoredPanel()).not.toBeNull();
      else expect(host.querySelector('[role="dialog"]')).toBe(panel);
    }
    await stage.exit(!deletedIds.includes(id));
    expect(deletedIds).not.toContain(side().currentSessionId);
    if (target === '无剩余') expect(readLastSession()).toEqual({ id: side().currentSessionId, cwd: session.cwd, draft: true });
    else expect(side().currentSessionId).toBe(target === '阶段' ? 's1' : 's2');
  });

  it.each(modes.flatMap(mode => ['置顶', '第一行', '删除', '未替换'].map(path => ({ mode, path }))))('退出阶段才打开外层 $mode $path', async ({ mode, path }) => {
    const viewed = vi.spyOn(api, 'viewed').mockResolvedValue({ ok: true });
    const prefetch = vi.spyOn(api, 'prefetchHistory');
    const startup = path === '置顶' || path === '第一行';
    const target = { ...session, id: startup ? 's1' : 's2', dot: 'unread' as const };
    let finish!: () => void;
    if (startup) vi.spyOn(api, 'pins').mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve(path === '置顶' ? [{ ...target, pinned: 'manual' }] : []);
    }));
    vi.spyOn(api, 'sessions').mockResolvedValue(startup ? [target] : [session, target]);
    await mount([claude()], {}, 'claude', false, startup); await tick(5000);
    const stage = await pendingStage(mode, 'a');
    await act(async () => { stage.finish(); });
    viewed.mockClear(); prefetch.mockClear();
    if (startup) await act(async () => { finish(); });
    if (path === '删除') {
      vi.spyOn(api, 'deleteSession').mockResolvedValue({ ok: true, deletedIds: ['s1'] });
      await act(async () => { side().onDeleteSession(session); });
    }
    const dot = () => side().sessions.find(s => s.id === target.id)?.dot;
    expect(dot()).toBe('unread');
    expect(viewed).not.toHaveBeenCalled();
    expect(prefetch).not.toHaveBeenCalled();
    await stage.exit(true);
    if (path === '未替换') {
      expect(side().currentSessionId).toBe('s1');
      expect(viewed).not.toHaveBeenCalled();
    } else {
      expect(side().currentSessionId).toBe(target.id);
      expect(viewed.mock.calls).toEqual([[target.id, target.cwd]]);
      expect(prefetch.mock.calls.map(([id]) => id)).toEqual([target.id]);
      expect(dot()).toBeNull();
    }
  });

  it.each(['记忆草稿', '摘要草稿'])('退出阶段按外层目标初始化%s', async path => {
    const picker = vi.spyOn(draft, 'DraftAccountPicker');
    const engines = vi.spyOn(draftEngine, 'DraftEnginePicker');
    const composer = watchComposer();
    const work = { ...codex, id: 'work', active: false, isDefault: false };
    const saved: SessionSummary = { ...session, draft: true, engine: 'codex', account: 'work' };
    const fresh = path === '记忆草稿';
    vi.spyOn(api, 'sessions').mockResolvedValue(fresh ? [{ ...session, draft: true, engine: 'pi', account: 'default' }] : [session, { ...saved, id: 's2' }]);
    vi.spyOn(api, 'bootstrap').mockResolvedValue({ homeDir: '/mock/home', lastDraftEngine: fresh ? 'codex' : 'claude', lastDraftAccounts: fresh ? { codex: 'work' } : {}, defaults: { model: 'sonnet', effort: 'medium' } } as Awaited<ReturnType<typeof api.bootstrap>>);
    await mount([claude(), pi, codex, work]); await tick(5000);
    if (fresh) expect(engines.mock.calls.at(-1)![0].value).toBe('pi');
    const stage = await pendingStage('full', 'a', '/stage');
    await act(async () => { stage.finish(); });
    vi.spyOn(api, 'deleteSession').mockResolvedValue({ ok: true, deletedIds: ['s1'] });
    await act(async () => { side().onDeleteSession(session); });
    await stage.exit(true);
    expect(readLastSession()).toMatchObject({ cwd: session.cwd, draft: true });
    expect(engines.mock.calls.at(-1)![0].value).toBe('codex');
    expect(picker.mock.calls.at(-1)![0].value).toBe('work');
    expect(composer().config.engine).toBe('codex');
  });

  it('阶段期间外层目标再次被删，只打开最后的候选会话', async () => {
    const viewed = vi.spyOn(api, 'viewed').mockResolvedValue({ ok: true });
    const rows = ['s1', 's2', 's3'].map(id => ({ ...session, id }));
    vi.spyOn(api, 'sessions').mockResolvedValue(rows);
    vi.spyOn(api, 'deleteSession').mockImplementation(async id => ({ ok: true, deletedIds: [id] }));
    await mount([claude()]); await tick(5000);
    const stage = await pendingStage('full', 'a');
    await act(async () => { stage.finish(); });
    viewed.mockClear();
    for (const row of rows.slice(0, 2)) await act(async () => { side().onDeleteSession(row); });
    expect(viewed).not.toHaveBeenCalled();
    await stage.exit(true);
    expect(side().currentSessionId).toBe('s3');
    expect(viewed.mock.calls).toEqual([['s3', session.cwd]]);
  });

  it('外层会话不在索引时退出阶段恢复原模型和强度', async () => {
    const composer = watchComposer();
    await mount([claude()]); await tick(5000);
    await emit({ t: 'session.focus', sessionId: 'outside', cwd: '/outside' });
    const config = { engine: 'claude', model: 'opus', effort: 'high' } as const;
    await emit({ t: 'session.config', sessionId: 'outside', config });
    expect(composer().config).toMatchObject(config);
    const stage = await pendingStage('full', 'a');
    await act(async () => { stage.finish(); });
    expect(composer().config.model).not.toBe(config.model);
    await stage.exit(true);
    expect(side().currentSessionId).toBe('outside');
    expect(composer().config).toMatchObject(config);
  });

  it.each(['无更新', '服务端配置', '服务端模式'])('阶段修改默认模型不改变外层：%s', async update => {
    const props = watchComposer();
    await mount([claude()]); await tick(5000);
    const before = props().config;
    const stage = await pendingStage('full', 'a', '/stage');
    await act(async () => stage.finish());
    await act(async () => props().onConfigChange({ ...props().config, model: 'opus' }));
    expect(props().config.model).toBe('opus');
    const pushed = { ...before, model: 'haiku' };
    if (update === '服务端配置') await emit({ t: 'session.config', sessionId: 's1', config: pushed });
    if (update === '服务端模式') await emit({ t: 'mode', sessionId: 's1', permissionMode: 'plan' });
    expect(props().config.model).toBe('opus');
    await stage.exit(true);
    expect(props().config).toEqual(update === '无更新' ? before : update === '服务端配置' ? pushed : { ...before, permissionMode: 'plan' });
  });

  it('阶段落地同批关闭后不再命中单查缓存', async () => {
    await mount([claude()]); await tick(5000);
    const stage = await pendingStage('dock', 'a', '/stage');
    const close = vi.mocked(EvolvePanel).mock.calls.at(-1)![0].onClose;
    await act(async () => { stage.finish(); await Promise.resolve(); close(); });
    expect(side().currentSessionId).toBe('s1');
    const viewed = vi.spyOn(api, 'viewed').mockResolvedValue({ ok: true });
    act(() => side().onSelectSession('a'));
    expect(viewed).toHaveBeenCalledWith('a', '/mock');
  });

  it('连续进入两个阶段后返回最初的外层会话', async () => {
    await mount([claude()], null); await tick(5000);
    await emit({ t: 'session.focus', sessionId: 'outside', cwd: '/mock' });
    for (const id of ['a', 'b']) {
      const stage = await pendingStage('full', id);
      await act(async () => stage.finish());
      expect(side().currentSessionId).toBe(id);
    }
    await act(async () => headerBack()!.onClick());
    expect(side().currentSessionId).toBe('outside');
  });

  it('移除非当前目录不重选当前会话', async () => {
    const menu = vi.spyOn(workspaceMenu, 'WorkspaceMenu');
    const list = ['/mock', '/other'].map(path => ({ path, name: path }));
    vi.spyOn(api, 'workspaces').mockResolvedValue({ current: '/mock', list });
    vi.spyOn(api, 'removeWorkspace').mockResolvedValue({ current: '/mock', list: list.slice(0, 1) });
    await mount([claude()], null); await tick(5000);
    await emit({ t: 'session.focus', sessionId: 'outside', cwd: '/mock' });
    await act(async () => { menu.mock.calls.at(-1)![0].onRemove!('/other'); });
    expect(side().currentSessionId).toBe('outside');
  });

  it.each(['阶段目录', '当前目录', '共同目录'])('移除目录保留阶段：%s', async path => {
    const menu = vi.spyOn(workspaceMenu, 'WorkspaceMenu');
    const list = ['/mock', '/other', '/stage'].map(path => ({ path, name: path }));
    const removed = path === '阶段目录' ? '/stage' : '/mock';
    vi.spyOn(api, 'workspaces').mockResolvedValue({ current: '/mock', list });
    vi.spyOn(api, 'removeWorkspace').mockResolvedValue({ current: removed === '/mock' ? '/other' : '/mock', list: list.filter(w => w.path !== removed) });
    await mount([claude()], null); await tick(5000);
    const remove = menu.mock.calls.at(-1)![0].onRemove!;
    await emit({ t: 'session.focus', sessionId: 'outside', cwd: path === '当前目录' ? '/other' : '/mock' });
    const stage = await pendingStage('full', 'a', path === '共同目录' ? '/mock' : '/stage');
    await act(async () => stage.finish());
    await act(async () => { remove(removed); });
    await stage.exit(true);
    if (path === '共同目录') expect(readLastSession()).toEqual({ id: side().currentSessionId, cwd: '/other', draft: true });
    else expect(side().currentSessionId).toBe('outside');
  });

  it.each(['有下一项', '已清空', '阶段已打开'])('跨目录置顶等待时删除首项：%s', async path => {
    const pinned = { ...session, id: 'pin', pinned: 'manual' as const, cwd: '/other' };
    const next = { ...pinned, id: 'next' };
    let finish!: () => void;
    vi.spyOn(api, 'pins').mockResolvedValue(path === '已清空' ? [pinned] : [pinned, next]);
    vi.spyOn(api, 'setCurrentWorkspace').mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ok: true }); }));
    vi.spyOn(api, 'deleteSession').mockResolvedValue({ ok: true, deletedIds: ['pin'] });
    await mount([claude()], {}, 'claude', false, true); await tick(5000);
    const stage = path === '阶段已打开' ? await pendingStage('full', 'a') : null;
    await act(async () => { stage?.finish(); side().onDeleteSession(pinned); });
    await act(async () => finish());
    await stage?.exit(true);
    expect(side().currentSessionId).toBe(path === '已清空' ? 's1' : 'next');
  });

  it.each(['直接', '阶段返回'])('防线：删除最后一个草稿后不复用已删编号：%s', async path => {
    const props = watchComposer();
    const last: SessionSummary = { ...session, id: 'last', draft: true };
    const stageFirst = path === '阶段返回';
    vi.spyOn(api, 'sessions').mockResolvedValue(stageFirst ? [session, last] : [last]);
    vi.spyOn(api, 'deleteSession').mockImplementation(async id => ({ ok: true, deletedIds: [id] }));
    await mount([claude()]); await tick(5000);
    setNewDraftId(session.cwd, last.id);
    const stage = stageFirst ? await pendingStage('full', 'stage') : null;
    if (stage) {
      await act(async () => stage.finish());
      await act(async () => side().onDeleteSession(session));
    } else expect(props().sessionKey).toBe(last.id);
    await act(async () => side().onDeleteSession(last));
    await stage?.exit(true);
    expect(props().sessionKey).toBeTruthy();
    expect(props().sessionKey).not.toBe(last.id);
    expect(readLastSession()).toMatchObject({ draft: true, cwd: session.cwd });
  });

  it('防线：删除确认跳过刚恢复的同编号置顶和隐藏置顶', async () => {
    const index = vi.spyOn(summaries, 'useSessionSummaries');
    vi.spyOn(api, 'sessions').mockResolvedValue([session]);
    await mount([claude()]);
    let finish!: () => void;
    vi.spyOn(api, 'deleteSession').mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ok: true, deletedIds: ['s1'] }); }));
    act(() => side().onDeleteSession(session));
    const pin = { ...session, pinned: 'manual' as const };
    vi.spyOn(api, 'pins').mockResolvedValue([pin, { ...pin, id: 'hidden', hidden: true }, { ...pin, id: 'ok' }]);
    await act(async () => index.mock.results.at(-1)!.value.loadPins());
    await act(async () => finish());
    expect(side().currentSessionId).toBe('ok');
  });

  it.each(['目录', '同批目录', '同批置顶'])('删除确认按最新顺序选择：%s', async path => {
    const index = vi.spyOn(summaries, 'useSessionSummaries');
    await mount([claude()]); await tick(5000);
    let finish!: () => void;
    vi.spyOn(api, 'deleteSession').mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ok: true, deletedIds: ['s1'] }); }));
    act(() => side().onDeleteSession(session));
    const pinned = path === '同批置顶';
    vi.spyOn(api, 'sessions').mockResolvedValueOnce(pinned ? [] : [{ ...session, id: 's3' }, { ...session, id: 's2' }]);
    vi.spyOn(api, 'pins').mockResolvedValueOnce([{ ...session, id: 's3', pinned: 'manual' }]);
    await act(async () => {
      const store = index.mock.results.at(-1)!.value;
      await store.loadSessions('/mock');
      if (pinned) await store.loadPins();
      if (path.startsWith('同批')) finish();
    });
    if (path === '目录') await act(async () => finish());
    expect(side().currentSessionId).toBe('s3');
  });

  const removalCases = modes.flatMap(mode => [true, false].map(remaining => ({ mode, remaining })));
  it.each(removalCases)('移除外层工作空间不关闭阶段，退出后按剩余目录打开草稿 $mode 剩余=$remaining', async ({ mode, remaining }) => {
    const menu = vi.spyOn(workspaceMenu, 'WorkspaceMenu');
    const current = { path: session.cwd, name: 'mock' };
    const other = { path: '/other', name: 'other' };
    const stageDir = { path: '/stage', name: 'stage' };
    vi.spyOn(api, 'workspaces').mockResolvedValue(remaining
      ? { current: session.cwd, list: [current, other, stageDir] } : { current: other.path, list: [other] });
    vi.spyOn(api, 'removeWorkspace').mockResolvedValue(remaining
      ? { current: session.cwd, list: [current, stageDir] } : { current: null, list: [] });
    await mount([claude()], null); await tick(5000);
    const remove = menu.mock.calls.at(-1)![0].onRemove!;
    await emit({ t: 'session.focus', sessionId: 'other', cwd: '/other' });
    expect(side().currentSessionId).toBe('other');
    const stage = await pendingStage(mode, 'a', stageDir.path);
    await act(async () => { stage.finish(); });
    await act(async () => { remove('/other'); });
    await stage.exit(true);
    if (remaining) {
      expect(menu.mock.calls.at(-1)![0].currentWorkspace).toBe(session.cwd);
      expect(readLastSession()).toEqual({ id: side().currentSessionId, cwd: session.cwd, draft: true });
    } else {
      expect(side().currentSessionId).toBeNull();
      expect(host.querySelector('.cz-app__empty')?.textContent).toContain('先打开一个文件夹');
    }
  });

  const startupPaths = ['同目录置顶', '跨目录置顶', '恢复置顶', '上次草稿', '上次普通', '第一行', '空目录'];
  it.each(modes.flatMap(mode => ['阶段先', '启动先', '同批阶段先'].flatMap(order =>
    startupPaths.map(path => ({ mode, order, path })))))('阶段与启动 $mode $order $path', async ({ mode, order, path }) => {
    const last = path.startsWith('上次') || path === '恢复置顶' ? { id: 's2', cwd: session.cwd, draft: path === '上次草稿' } : undefined;
    const pinned = { ...session, id: 'pin', pinned: 'manual' as const, cwd: path === '跨目录置顶' ? '/other' : session.cwd };
    const pins = path === '恢复置顶' ? [pinned, { ...pinned, id: 's2' }] : path.endsWith('置顶') ? [pinned] : [];
    let start!: () => void;
    vi.spyOn(api, 'pins').mockImplementationOnce(() => new Promise(resolve => { start = () => resolve(pins); }));
    vi.spyOn(api, 'setCurrentWorkspace').mockResolvedValue({ ok: true });
    await mount([claude()], path === '空目录' ? null : {}, 'claude', false, true, last);
    await tick(5000);
    const stage = await pendingStage(mode, 'a');
    await settle(order, stage.finish, start);
    await stage.exit(true);
    if (path === '上次草稿' || path === '空目录') {
      expect(side().currentSessionId).toBeTruthy();
      expect(readLastSession()).toEqual({ id: side().currentSessionId, cwd: session.cwd, draft: true });
    } else {
      expect(side().currentSessionId).toBe(last?.id ?? pins[0]?.id ?? 's1');
      expect(readLastSession()?.cwd).toBe(path === '跨目录置顶' ? '/other' : session.cwd);
    }
  });

  it.each(['session.focus', '主动选择'])('%s 离开已打开的阶段，关闭面板不恢复旧选择', async source => {
    await mount([claude()]); await tick(5000);
    const stage = await pendingStage('dock', 'a');
    await act(async () => { stage.finish(); });
    expect(side().currentSessionId).toBe('a');
    if (source === 'session.focus') await emit({ t: 'session.focus', sessionId: 's2', cwd: session.cwd });
    else await act(async () => { side().onSelectSession('s2'); });
    await stage.exit(false);
    expect(side().currentSessionId).toBe('s2');
  });

  it('防线：启动置顶换目录后重新切换，失败只开会话不写工作空间', async () => {
    const first = { ...session, cwd: '/first', pinned: 'manual' as const };
    const next = { ...first, id: 'next', cwd: '/next' };
    vi.spyOn(api, 'pins').mockResolvedValueOnce([first]).mockResolvedValue([next]);
    let finish!: () => void;
    const switchDir = vi.spyOn(api, 'setCurrentWorkspace').mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ ok: true });
    })).mockRejectedValue(new Error('目录已移除'));
    await mount([claude()], {}, 'claude', false, true);
    await emit({ t: 'sessions.changed', epoch: 'e', seq: 1, items: [], dirs: [], scopes: ['pins'] });
    await act(async () => finish());
    expect(switchDir.mock.calls).toEqual([[first.cwd], [next.cwd]]);
    expect(side().currentSessionId).toBe(next.id);
    expect(side().workspaces.map(w => w.path)).toEqual([session.cwd]);
  });

  it('防线：启动核对与移除工作空间同批返回时不打开仍被协同引用的旧目录', async () => {
    const last = { ...session, cwd: '/old' };
    vi.spyOn(api, 'collabInfo').mockResolvedValue({ workspace: last.cwd, machine: 'local', version: '1', defaults: { model: 'sonnet', effort: 'medium' } });
    const list = [{ path: session.cwd, name: 'mock' }];
    vi.spyOn(api, 'workspaces').mockResolvedValueOnce({ current: session.cwd, list: [...list, { path: last.cwd, name: 'old' }] })
      .mockResolvedValue({ current: session.cwd, list });
    let finish!: () => void;
    vi.spyOn(api, 'sessions').mockImplementation(dir => dir === last.cwd ? new Promise(resolve => {
      finish = () => resolve([last]);
    }) : Promise.resolve([{ ...session, id: 'new' }]));
    await mount([claude()], {}, 'claude', false, true, { id: last.id, cwd: last.cwd, draft: false });
    await tick(5000);
    expect(side().currentSessionId).toBeNull();
    await act(async () => {
      for (const notify of listeners) notify({ t: 'sessions.changed', epoch: 'e', seq: 1, items: [], dirs: [], scopes: ['workspaces'] });
      finish();
    });
    expect(side().currentSessionId).toBe('new');
  });

  it.each(['置顶读取中', '置顶读取中有记忆', '核对中', '跨目录切换中'])('用户已选普通会话后启动不能覆盖：%s', async path => {
    const pin = { ...session, id: 'pin', cwd: '/other', pinned: 'manual' as const };
    let finish!: () => void;
    const menu = vi.spyOn(workspaceMenu, 'WorkspaceMenu');
    const set = vi.spyOn(api, 'setCurrentWorkspace').mockResolvedValue({ ok: true });
    const sessions = vi.spyOn(api, 'sessions');
    const last = { id: 'missing', cwd: session.cwd, draft: false };
    if (path.startsWith('置顶读取中')) vi.spyOn(api, 'pins').mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve([pin]); }));
    else {
      vi.spyOn(api, 'pins').mockResolvedValue([pin]);
      if (path === '核对中') sessions.mockResolvedValueOnce([session, { ...session, id: 's2' }])
        .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve([]); }));
      else set.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ok: true }); }));
    }
    await mount([claude()], {}, 'claude', false, true, path === '核对中' ? last : undefined); await tick(5000);
    await act(async () => { side().onSelectSession('s2'); });
    // 选择会写入本地记忆；模拟另一标签页在启动读取前清除或改写它。
    if (path === '置顶读取中') localStorage.removeItem('cz-last-session');
    if (path === '置顶读取中有记忆') saveLastSession(last);
    sessions.mockClear();
    await act(async () => { finish(); });
    expect(side().currentSessionId).toBe('s2');
    expect(set.mock.calls).toEqual(path === '跨目录切换中' ? [[pin.cwd]] : []);
    if (path === '跨目录切换中') {
      // 从工作空间外的会话新建草稿，菜单显示的才是当前工作空间，而不是所选会话的目录。
      await emit({ t: 'session.focus', sessionId: 'outside', cwd: '/outside' });
      await act(async () => { side().onNewSession(); });
      expect(menu.mock.calls.at(-1)![0].currentWorkspace).toBe(session.cwd);
    } else expect(sessions).not.toHaveBeenCalled();
  });

  it.each(['第一行', '置顶', '删除切走'])('自动选中%s不作废在途阶段，退出阶段返回自动选中项', async mode => {
    let ready!: () => void, finish!: () => void;
    const deleting = mode === '删除切走';
    if (!deleting) vi.spyOn(api, 'pins').mockImplementationOnce(() => new Promise(resolve => {
      ready = () => resolve(mode === '置顶' ? [{ ...session, pinned: 'manual' }] : []);
    }));
    await mount([claude()], {}, 'claude', false, !deleting); await tick(5000);
    const panel = await openPanel();
    vi.spyOn(api, 'evolveSkillOptSession').mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ sessionId: 'stage', cwd: session.cwd, summary: { ...session, id: 'stage' } });
    }));
    act(() => panel.onOpenStageSession!('stage', null));
    if (deleting) vi.spyOn(api, 'deleteSession').mockResolvedValue({ ok: true, deletedIds: [session.id] });
    await act(async () => { if (deleting) side().onDeleteSession(session); else ready(); });
    const expected = deleting ? 's2' : session.id;
    expect(side().currentSessionId).toBe(expected);
    await act(async () => { finish(); });
    expect(side().currentSessionId).toBe('stage');
    expect(side().evolveFocusId).toBe('stage');
    const header = vi.mocked(AppShell).mock.calls.at(-1)![0].header as ReactElement<{ back: { onClick(): void } }>;
    await act(async () => { header.props.back.onClick(); });
    expect(side().currentSessionId).toBe(expected);
  });

  it.each(['有效', '作废', '已删'])('阶段单查失败只提示有效请求：%s', async mode => {
    await mount([claude()]); await tick(5000);
    const panel = await openPanel();
    let fail!: () => void;
    vi.spyOn(api, 'evolveSkillOptSession').mockImplementationOnce(() => new Promise((_, reject) => {
      fail = () => reject(Object.assign(Error('不存在'), { status: 404 }));
    }));
    act(() => panel.onOpenStageSession!(session.id, null));
    if (mode === '已删') {
      vi.spyOn(api, 'deleteSession').mockResolvedValue({ ok: true, deletedIds: [session.id] });
      await act(async () => { side().onDeleteSession(session); });
      expect(side().currentSessionId).toBe('s2');
    } else if (mode === '作废') act(() => panel.onClose());
    await act(async () => { fail(); });
    expect(host.textContent?.includes('打不开阶段对话')).toBe(mode === '有效');
  });

  it.each(['先回 A', '返回退出'])('阶段单查 A、B 先后返回：%s', async mode => {
    await mount([claude()]); await tick(5000);
    const panel = await openPanel();
    const finish = new Map<string, () => void>();
    vi.spyOn(api, 'evolveSkillOptSession').mockImplementation(id => new Promise(resolve => {
      finish.set(id, () => resolve({ sessionId: id, cwd: session.cwd, summary: { ...session, id } }));
    }));
    act(() => panel.onOpenStageSession!('a', null));
    const resolveA = () => act(async () => { finish.get('a')!(); });
    if (mode === '返回退出') await resolveA();
    act(() => panel.onOpenStageSession!('b', null));
    if (mode === '返回退出') {
      expect(side().currentSessionId).toBe('a');
      const header = vi.mocked(AppShell).mock.calls.at(-1)![0].header as ReactElement<{ back: { onClick(): void } }>;
      await act(async () => { header.props.back.onClick(); });
    } else await resolveA();
    expect(side().currentSessionId).toBe(session.id);
    await act(async () => { finish.get('b')!(); });
    expect(side().currentSessionId).toBe(mode === '返回退出' ? session.id : 'b');
    expect(side().evolveFocusId).toBe(mode === '返回退出' ? null : 'b');
  });

  it.each(['切换工作空间', '打开文件夹', '直接发送', '另开会话发送'])('阶段单查迟到不能接管新会话：%s', async mode => {
    const menu = vi.spyOn(workspaceMenu, 'WorkspaceMenu');
    const notice = vi.spyOn(proxy, 'ProxyLeakNotice');
    const composer = watchComposer();
    const next = { path: '/new', name: 'new' };
    const current = { path: session.cwd, name: 'mock' };
    vi.spyOn(api, 'workspaces').mockResolvedValue({ current: session.cwd, list: mode === '切换工作空间' ? [current, next] : [current] });
    vi.spyOn(api, 'setCurrentWorkspace').mockResolvedValue({ ok: true });
    vi.spyOn(api, 'pickWorkspace').mockResolvedValue({ workspace: next });
    await mount([claude()], null, 'claude', mode === '直接发送'); await tick(5000);
    if (mode === '直接发送') expect(side().currentSessionId).toBeNull();
    const stage = await pendingStage('full', 'a');
    await act(async () => {
      const actions = menu.mock.calls.at(-1)![0];
      if (mode === '切换工作空间') actions.onSelectWorkspace(next.path);
      else if (mode === '打开文件夹') actions.onOpenFolder();
      else if (mode === '直接发送') composer().onSend('你好', []);
      else notice.mock.calls.at(-1)![0].onOptimize!('你好');
    });
    const selected = side().currentSessionId;
    expect(selected).toBeTruthy();
    if (mode.endsWith('发送')) expect(sends()).toMatchObject([{ sessionId: selected, text: '你好', isNew: true }]);
    else expect(menu.mock.calls.at(-1)![0].currentWorkspace).toBe(next.path);
    await act(async () => { stage.finish(); });
    expect(side().currentSessionId).toBe(selected);
    expect(headerBack()).toBeUndefined();
  });

  it.each(['删除', '关闭', '带提示', '无提示', '普通会话', '新建', '重置'])('阶段单查迟到不能接管页面：%s', async mode => {
    const index = vi.spyOn(summaries, 'useSessionSummaries');
    const link = network();
    await mount([claude()]); await tick(5000);
    const panel = await openPanel();
    const a = mode === '删除' ? session : { ...session, id: 'a' };
    const b = { ...session, id: 'b' };
    let finish!: () => void, deleted!: () => void;
    vi.spyOn(api, 'evolveSkillOptSession').mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ sessionId: a.id, cwd: a.cwd, summary: a });
    })).mockResolvedValue({ sessionId: b.id, cwd: b.cwd, summary: b });
    vi.spyOn(api, 'deleteSession').mockImplementation(() => new Promise(resolve => {
      deleted = () => resolve({ ok: true, deletedIds: [a.id] });
    }));
    if (mode === '删除') act(() => side().onDeleteSession(a));
    act(() => panel.onOpenStageSession!(a.id, null));
    await act(async () => {
      if (mode === '删除') deleted();
      else if (mode === '关闭') panel.onClose();
      else if (mode === '普通会话') side().onSelectSession('s2');
      else if (mode === '新建') side().onNewSession();
      else if (mode !== '重置') panel.onOpenStageSession!(b.id, mode === '带提示' ? b.cwd : null);
    });
    if (mode === '重置') await link(true);
    const expected = mode === '新建' ? side().currentSessionId : ['删除', '普通会话'].includes(mode) ? 's2' : mode.endsWith('提示') ? b.id : session.id;
    if (mode === '新建') expect(expected).not.toBe(session.id);
    expect(side().currentSessionId).toBe(expected);
    await act(async () => { finish(); });
    expect.soft(side().currentSessionId).toBe(expected);
    expect.soft(side().evolveFocusId).toBe(expected === b.id ? b.id : null);
    expect(index.mock.results.at(-1)!.value.readSummary(a.id)).toBeUndefined();
  });

  it.each(['单条', '批量', '断线', '目录失败'])('删除期间普通推送不能保留已删行和选中项：%s', async mode => {
    const link = network();
    await mount([claude()]); await tick(5000);
    expect(side().currentSessionId).toBe(session.id);
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    vi.spyOn(api, 'deleteSession').mockImplementation(async () => { await done; return { ok: true, deletedIds: [session.id] }; });
    vi.spyOn(api, 'deleteSessions').mockImplementation(async () => { await done; return { deleted: 1, skipped: 0, deletedIds: [session.id] }; });
    act(() => {
      if (mode === '批量') side().onDeleteSessions(session.cwd, [session.id]);
      else side().onDeleteSession(session);
    });
    await emit({ t: 'sessions.changed', epoch: 'e', seq: 1, items: [{ ...session, title: '更新' }], dirs: [], scopes: [] });
    if (mode === '断线') await link(false);
    if (mode === '目录失败') {
      vi.spyOn(api, 'sessions').mockRejectedValueOnce(Error('读取失败'));
      await emit({ t: 'sessions.changed', epoch: 'e', seq: 2, items: [], dirs: [session.cwd], scopes: [] });
    }
    await act(async () => { finish(); });
    expect.soft(side().sessions.map(s => s.id)).toEqual(['s2']);
    expect(side().currentSessionId).toBe('s2');
  });

  it.each(['单条', '批量'])('侧栏%s删除应答晚于恢复重拉，不移除已恢复的行', async action => {
    await mount([claude()]);
    await tick(5000);
    const sidebar = () => (vi.mocked(AppShell).mock.calls.at(-1)![0].sidebar as ReactElement<SidebarProps>).props;
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    vi.spyOn(api, 'deleteSession').mockImplementation(async () => { await done; return { ok: true, deletedIds: [session.id] }; });
    vi.spyOn(api, 'deleteSessions').mockImplementation(async () => { await done; return { deleted: 1, skipped: 0, deletedIds: [session.id] }; });
    act(() => {
      if (action === '单条') sidebar().onDeleteSession(session);
      else sidebar().onDeleteSessions(session.cwd, [session.id]);
    });
    vi.spyOn(api, 'sessions').mockResolvedValue([{ ...session, title: '已恢复' }]);
    await emit({ t: 'sessions.changed', epoch: 'e', seq: 1, items: [], dirs: [session.cwd], scopes: [] });
    await act(async () => { finish(); });
    expect(sidebar().sessions).toMatchObject([{ id: session.id, title: '已恢复' }]);
    expect(sidebar().currentSessionId).not.toBe(session.id);
  });

  it.each(['批次推送', '目录列表'])('完整行缺省可选字段时清掉侧栏旧值：%s', async source => {
    await mount([claude()]);
    await tick(5000);
    const current = () => side().sessions.find(row => row.id === session.id);
    const frame = { t: 'sessions.changed' as const, epoch: 'e', seq: 1, dirs: [], scopes: [] };
    const flags = { dot: 'error', draft: true, accountMissing: true, actionableStop: true } as const;
    await emit({ ...frame, items: [{ ...session, ...flags }] });
    expect(current()).toMatchObject(flags);
    if (source === '目录列表') {
      const read = vi.spyOn(api, 'sessions').mockResolvedValueOnce([session]);
      await emit({ ...frame, seq: 2, items: [], dirs: [session.cwd] });
      expect(read).toHaveBeenCalledWith(session.cwd);
    } else await emit({ ...frame, seq: 2, items: [session] });
    expect(current()).toMatchObject({ id: session.id, dot: null });
    expect(current()).not.toHaveProperty('draft');
    expect(current()).not.toHaveProperty('accountMissing');
    expect(current()).not.toHaveProperty('actionableStop');
  });

  it('未展开目录按置顶和舞台归属重查，不加载目录', async () => {
    const pin = { ...session, id: 'outside', cwd: '/outside', pinned: 'manual' as const };
    await mount([claude()]);
    await tick(5000);
    const pins = vi.spyOn(api, 'pins').mockResolvedValue([pin]);
    await emit({ t: 'sessions.changed', epoch: 'e', seq: 0, items: [], dirs: [], scopes: ['pins'] });
    const stage = vi.spyOn(api, 'evolveSkillOptSessions');
    const dirs = vi.spyOn(api, 'sessions');
    pins.mockClear();
    await emit({ t: 'sessions.changed', epoch: 'e', seq: 1, items: [], dirs: [pin.cwd, '/data/evolve/skill-opt/hello/work'], scopes: [] });
    expect(pins).toHaveBeenCalledTimes(1);
    expect(stage).toHaveBeenCalledTimes(1);
    expect(dirs).not.toHaveBeenCalled();
  });

  it.each(['置顶', '打开', '移除', '旧请求先结束'])('工作空间失效重拉，旧应答不能覆盖后来操作：%s', async action => {
    const menu = vi.spyOn(workspaceMenu, 'WorkspaceMenu');
    await mount([claude()], null);
    let finish!: (w: Awaited<ReturnType<typeof api.workspaces>>) => void;
    const read = vi.spyOn(api, 'workspaces').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await emit({ t: 'sessions.changed', epoch: 'e', seq: 1, items: [], dirs: [], scopes: ['workspaces'] });
    expect(read).toHaveBeenCalledTimes(1);
    if (action === '旧请求先结束') {
      const first = finish;
      read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await emit({ t: 'sessions.changed', epoch: 'e', seq: 2, items: [], dirs: [], scopes: ['workspaces'] });
      await act(async () => { first({ current: null, list: [] }); });
    }
    const original = { name: 'mock', path: session.cwd };
    const added = { name: '新目录', path: '/new' };
    const list = action === '移除' ? [] : action === '打开' ? [original, added] : [added, original];
    read.mockResolvedValue({ current: action === '移除' ? null : session.cwd, list });
    vi.spyOn(api, 'moveWorkspaceTop').mockResolvedValue({ current: session.cwd, list });
    vi.spyOn(api, 'removeWorkspace').mockResolvedValue({ current: null, list });
    vi.spyOn(api, 'pickWorkspace').mockResolvedValue({ workspace: added });
    await act(async () => {
      const actions = menu.mock.calls.at(-1)![0];
      if (action === '移除') actions.onRemove!(session.cwd);
      else if (action === '打开') actions.onOpenFolder();
      else actions.onMoveToTop!(session.cwd);
    });
    expect(read).toHaveBeenCalledTimes(action === '旧请求先结束' ? 3 : 2);
    await act(async () => { finish({ current: session.cwd, list: [{ name: '旧', path: session.cwd }] }); });
    const sidebar = vi.mocked(AppShell).mock.calls.at(-1)![0].sidebar as ReactElement<{ workspaces: unknown[] }>;
    expect(sidebar.props.workspaces).toEqual(list);
  });

  it('完整摘要不重拉，目录和集合独立，忽略旧帧和跳号，进程变化全量校正', async () => {
    await mount([claude()]);
    await tick(5000);
    const fetches = vi.mocked(fetch);
    const paths = ['/api/deleted', '/api/evolve/skill-opt/sessions', '/api/pins', '/api/sessions', '/api/workspaces'];
    const requests = () => fetches.mock.calls.map(([url]) => String(url).split('?')[0]!).filter(p => paths.includes(p)).sort();
    const change: ServerMsg = { t: 'sessions.changed', epoch: 'a', seq: 5, items: [session], dirs: [], scopes: [] };
    fetches.mockClear();
    await emit(change, { ...change, seq: 2, scopes: ['pins'] });
    await tick(300);
    expect(requests()).toEqual([]);
    await emit({ ...change, seq: 8, dirs: [session.cwd, session.cwd] });
    expect(requests()).toEqual(['/api/sessions']);
    fetches.mockClear();
    await emit({ ...change, seq: 9, scopes: ['deleted', 'pins'] });
    expect(requests()).toEqual(['/api/deleted', '/api/pins']);
    fetches.mockClear();
    await emit({ ...change, seq: 10, items: [], scopes: ['workspaces', 'pins', 'deleted', 'stage'] });
    expect(requests()).toEqual(paths);
    fetches.mockClear();
    await emit({ ...change, epoch: 'b', seq: 1 });
    expect(requests()).toEqual(paths);
  });

  it('未显式绑定时使用合法默认订阅；轮末不等旧响应，迟到高值不覆盖新快照', async () => {
    const { usage, props } = await mount([codex, claude()]);
    const initial = props().usageTarget;
    await tick(1500);
    expect(ring()?.title).toContain('32%');
    await status('running');
    expect(props().usageTarget).toBe(initial);
    expect(ring()?.title).toContain('32%');
    await act(async () => ring()!.click());
    expect(usage).not.toHaveBeenCalled();
    const target = props().usageTarget;
    expect(target).toBeDefined();
    await update(claude(43));
    expect(props().usageTarget).toBe(target);
    let finish!: () => void;
    usage.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await status('idle');
    expect(usage.mock.calls).toEqual([['s1']]);
    expect(ring()?.title).toContain('43%');
    await update(claude(51));
    await emit({ t: 'accounts.delta', delta: { baseRevision: 1, revision: 2, upserts: [withMockQuota(claude(97))], removals: [] } });
    expect(ring()?.title).toContain('51%');
    await act(async () => finish());
    expect(ring()?.title).toContain('51%');
    expect(ring()?.getAttribute('aria-expanded')).toBe('true');
    expect(usage).toHaveBeenCalledTimes(1);
  });

  it.each(['claude', 'codex', 'agy'] as const)('%s 圆环数字和严重度独立，统一窗口重置后无新帧也重算', async family => {
    const row: AccountRow = family === 'claude' ? claude() : family === 'codex'
      ? { ...codex, quota: { status: 'ok', checkedAt: at, fetchedAt: at, value: { fetchedAt: at, groups: [] } } }
      : { ...common, family, quota: { status: 'ok', checkedAt: at, fetchedAt: at, value: { at, groups: [] } } };
    row.unifiedQuota = { family, sampledAt: at, unavailableReason: null, windows: [
      { key: 'session', label: '5h', kind: 'session', usedPercent: 42, severity: 'critical', rejected: true, resetsAt: now + 3000, sampledAt: at, unavailableReason: null },
      { key: 'weekly', label: '本周', kind: 'weekly', usedPercent: 80, severity: 'normal', rejected: false, resetsAt: now + 5000, sampledAt: at, unavailableReason: null },
    ] };
    await mount(family === 'claude' ? [row] : [claude(), row], { engine: family, account: 'default' });
    expect(ring()?.title).toContain('80%');
    expect(ring()?.className).toContain('is-critical');
    await act(async () => ring()!.click());
    expect(host.querySelectorAll('.cz-usage__row.is-normal')).toHaveLength(1);
    await tick(3000);
    expect(ring()?.className).toContain('is-normal');
    expect(host.querySelectorAll('.cz-usage__row')).toHaveLength(1);
    await tick(2000);
    expect(ring()).toBeNull();
  });

  it('一个窗口到点后重新收到 resetPending 快照，圆环保留没到点的窗口', async () => {
    const due = { ...claude(42, 'resetPending'), unifiedQuota: { family: 'claude' as const, sampledAt: at, unavailableReason: null, windows: [
      { key: 'session', label: '5h', kind: 'session' as const, usedPercent: 42, severity: 'critical' as const, rejected: true, resetsAt: now - 1, sampledAt: at, unavailableReason: null },
      { key: 'weekly', label: '本周', kind: 'weekly' as const, usedPercent: 60, severity: 'normal' as const, rejected: false, resetsAt: now + 60_000, sampledAt: at, unavailableReason: null },
    ] } };
    await mount([claude()]);
    expect(ring()?.title).toContain('32%');
    await emit({ t: 'accounts.delta', delta: { baseRevision: 1, revision: 2, upserts: [due], removals: [] } });
    expect(ring()?.title).toContain('60%');
    expect(ring()?.className).toContain('is-normal');
  });

  it('Codex ChatGPT 无样本也通知，只有新快照能点亮圆环；旧接口取空、拒绝和过期窗口都不影响展示', async () => {
    const { usage, props } = await mount([claude(), codex], { engine: 'codex', account: 'default' });
    await status('running');
    await status('idle');
    expect(usage.mock.calls).toEqual([['s1']]);
    expect(ring()).toBeNull();
    const target = props().usageTarget;
    await update({ ...codex, quota: { status: 'ok', fetchedAt: at, checkedAt: now, value: {
      fetchedAt: at, groups: [{ limitId: 'codex', primary: { usedPercent: 46, windowMins: 300, resetsAt },
        secondary: { usedPercent: 101, windowMins: 10080, resetsAt } }],
    } } });
    expect(props().usageTarget).toBe(target);
    await tick(500);
    expect(ring()?.title).toContain('46%');
    await act(async () => ring()!.click());
    expect(usage).toHaveBeenCalledTimes(1);
    usage.mockRejectedValueOnce(new Error('mock'));
    for (let i = 2; i <= 5; i++) {
      await status('running');
      await status('idle');
      await status('idle');
      expect(usage).toHaveBeenCalledTimes(i);
      expect(usage).toHaveBeenLastCalledWith('s1');
      expect(ring()?.title).toContain('46%');
      expect(ring()?.getAttribute('aria-expanded')).toBe('true');
    }
  });

  it('同一订阅的采集时间、版本和状态变化不换目标；非 ok、过期及到点样本不显示，但轮末仍通知', async () => {
    const { usage, props } = await mount([claude()]);
    await status('running');
    await tick(1500);
    await act(async () => ring()!.click());
    const target = props().usageTarget;
    const invalid: AccountRow[] = [claude(96, 'failed'), claude(96, 'expired'), allDue,
      { ...claude(), quota: { ...empty, status: 'unknown' } },
      { ...claude(), quota: { status: 'ok', fetchedAt: now - 16 * 60_000, checkedAt: now, value: { kind: 'claude', info: info(94) } } },
      { ...claude(), quota: { status: 'ok', fetchedAt: now, checkedAt: now, value: { kind: 'claude', info: {
        at: now, limits: [{ ...info(93).limits[0], resetsAt: now }],
      } } } },
    ];
    for (const [i, row] of invalid.entries()) {
      await status('running');
      await update(row);
      expect(props().usageTarget).toBe(target);
      expect(ring()).toBeNull();
      expect(await props().load(true)).toBeNull();
      await status('idle');
      expect(usage).toHaveBeenCalledTimes(i + 1);
      expect(ring()).toBeNull();
    }
    await update(claude(57));
    await tick(500);
    expect(ring()?.title).toContain('57%');
    expect(ring()?.getAttribute('aria-expanded')).toBe('false');
  });

  it('Agy 保留原生采集时间、组名和窗口，点击和轮末均只读快照，到点的窗口撤下、其余保留', async () => {
    const agy: AccountRow = { ...common, family: 'agy', quota: { status: 'ok', fetchedAt: at + 1, checkedAt: now, value: {
      at, groups: [{ name: '模拟组', buckets: [
        { window: '5h', percent: 63, severity: 'normal', resetsAt: now + 3000 },
        { window: 'weekly', percent: 0, severity: 'normal', resetsAt: null },
        { window: 'invalid', percent: -1, severity: 'normal', resetsAt },
      ] }],
    } } };
    const { usage, props } = await mount([claude(), agy], { engine: 'agy' });
    await status('running');
    await tick(1500);
    await act(async () => ring()!.click());
    expect(await props().load(true)).toEqual({ at, limits: [
      { kind: 'scoped', model: '模拟组 · 5h', percent: 63, severity: 'normal', resetsAt: now + 3000 },
      { kind: 'scoped', model: '模拟组 · 本周', percent: 0, severity: 'normal', resetsAt: null },
    ] });
    await status('idle');
    expect(ring()?.title).toContain('63%');
    await tick(1500);
    expect(ring()?.title).toContain(' 0%');
    expect(host.querySelectorAll('.cz-usage__row')).toHaveLength(1);
    expect(usage).not.toHaveBeenCalled();
  });

  it.each<[string, AccountRow, Partial<SessionSummary>]>([
    ['停用', { ...claude(), disabled: true }, {}],
    ['登录未知', { ...claude(), login: { ...common.login, status: 'unknown' } }, {}],
    ['已退出', { ...claude(), login: { ...common.login, status: 'loggedOut' } }, {}],
    ['绑定已移除', claude(), { account: 'default', accountMissing: true }],
    ['绑定不存在', claude(), { account: 'missing' }],
    ['Claude API Key', { ...claude(), api: { authType: 'apiKey', origin: null } }, {}],
    ['Claude Auth Token', { ...claude(), api: { authType: 'authToken', origin: null } }, {}],
    ['Kiro', { ...claude(), kiro: { method: 'apiKey', proxy: 'ready', credential: 'ok' } }, {}],
    ['CodeBuddy 关联', { ...claude(), codebuddy: { accountId: 'cb', loggedIn: true } }, {}],
    ['Codex API Key', { ...codex, authMode: 'apiKey' }, { engine: 'codex' }],
    ['Codex 未知类型', { ...codex, authMode: null }, { engine: 'codex' }],
    ['Pi', { ...common, family: 'pi', provider: 'mock', providerName: 'mock', authType: 'oauth', quota: empty }, { engine: 'pi' }],
    ['Dsh 同名', { ...common, family: 'dsh', origin: null, quota: empty }, {}],
    ['CodeBuddy 同名', { ...common, family: 'codebuddy', quota: empty, credits: empty }, {}],
  ])('%s 不读旧接口或误借订阅额度', async (_, row, overrides) => {
    const { usage, props } = await mount([row], overrides);
    await status('running');
    expect(props().running).toBe(true);
    await status('idle');
    expect(props().running).toBe(false);
    expect(await props().load(false)).toBeNull();
    expect(await props().load(true)).toBeNull();
    expect(usage).not.toHaveBeenCalled();
    expect(ring()).toBeNull();
  });

  it('草稿即使有默认订阅和状态消息，也没有可通知的实际会话', async () => {
    const { usage, props } = await mount([claude()], null);
    const subscription = vi.mocked(socket.send).mock.calls.map(([msg]) => msg).find(msg => msg.t === 'subscribe');
    expect(subscription).toBeDefined();
    const sessionId = subscription!.sessionId;
    await emit({ t: 'status', sessionId, status: 'running' });
    expect(props().running).toBe(true);
    await emit({ t: 'status', sessionId, status: 'idle' });
    expect(props().running).toBe(false);
    expect(usage).not.toHaveBeenCalled();
  });

  it('切账号、切会话或重新登录后旧回调无效，上一会话的 running 不触发新目标', async () => {
    const other = { ...claude(49), active: false, id: 'other', isDefault: false };
    const { usage, props } = await mount([claude(), other]);
    await status('running');
    const first = props();
    await emit({ t: 'account-switch', state: 'done', sessionId: 's1', to: 'other' },
      { t: 'status', sessionId: 's1', status: 'idle' });
    expect(props().usageTarget).not.toBe(first.usageTarget);
    expect(await first.load('turn')).toBeNull();
    expect(usage).not.toHaveBeenCalled();
    await status('running');
    await status('idle');
    expect(usage.mock.calls).toEqual([['s1']]);
    usage.mockClear();
    await status('running');
    const second = props();
    await update({ ...other, login: { ...common.login, lastLoginAt: now } });
    expect(props().usageTarget).not.toBe(second.usageTarget);
    expect(await second.load('turn')).toBeNull();
    const third = props();
    await emit({ t: 'session.focus', sessionId: 's2', cwd: session.cwd });
    await flush();
    expect(props().usageTarget).not.toBe(third.usageTarget);
    expect(await third.load('turn')).toBeNull();
    await emit({ t: 'status', sessionId: 's2', status: 'idle' });
    expect(usage).not.toHaveBeenCalled();
    await emit({ t: 'status', sessionId: 's2', status: 'starting' });
    await emit({ t: 'status', sessionId: 's2', status: 'exited' });
    expect(usage.mock.calls).toEqual([['s2']]);
  });

  it.each(['换号', '换号再切回', '失去登录再重登'])('运行中%s 后才收到 idle，旧轮不通知，只有下一轮通知一次', async scenario => {
    const other = { ...claude(49), active: false, id: 'other', isDefault: false };
    const { usage, props } = await mount([claude(), other]);
    await status('running');
    const first = props();
    expect(first.running).toBe(true);
    if (scenario === '失去登录再重登') {
      await update({ ...claude(), login: { ...common.login, status: 'unknown' } });
      expect(props().running).toBe(true);
      expect(ring()).toBeNull();
      await update({ ...claude(), login: { ...common.login, lastLoginAt: now } });
    } else {
      await emit({ t: 'account-switch', state: 'done', sessionId: 's1', to: 'other' });
      expect(props().running).toBe(true);
      if (scenario === '换号再切回') await emit({ t: 'account-switch', state: 'done', sessionId: 's1', to: 'default' });
    }
    expect(props().running).toBe(true);
    expect(props().usageTarget).not.toBe(first.usageTarget);
    expect(await first.load('turn')).toBeNull();
    await status('idle');
    expect(usage).not.toHaveBeenCalled();
    await status('running');
    await status('idle');
    expect(usage.mock.calls).toEqual([['s1']]);
    expect(api.accountSnapshot).toHaveBeenCalledTimes(1);
  });

  it('打开的 32% 快照原位变为 57%，换到 49% 的账号不继承弹层', async () => {
    const other = { ...claude(49), active: false, id: 'other', isDefault: false };
    const { usage, props } = await mount([claude(), other]);
    await tick(1500);
    const initial = props().usageTarget;
    const button = ring()!;
    expect(button.title).toContain('32%');
    button.focus();
    await act(async () => button.click());
    const dialog = host.querySelector('.cz-usage__panel');
    expect(dialog).not.toBeNull();
    expect(hasOpenLayer()).toBe(true);
    await update(claude(57));
    expect(props().usageTarget).toBe(initial);
    expect(ring()).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(button.title).toContain('57%');
    expect(host.querySelector('.cz-usage__panel')).toBe(dialog);
    expect(hasOpenLayer()).toBe(true);
    await emit({ t: 'account-switch', state: 'done', sessionId: 's1', to: 'other' });
    expect(ring()?.title).toContain('49%');
    expect(ring()?.getAttribute('aria-expanded')).toBe('false');
    expect(host.querySelector('.cz-usage__panel')).toBeNull();
    expect(hasOpenLayer()).toBe(false);
    expect(usage).not.toHaveBeenCalled();
  });

  it('关闭或打开时快照失效均立即清环，恢复不自动展开，不等待空闲读取', async () => {
    const { usage, props } = await mount([claude()]);
    await tick(1500);
    const target = props().usageTarget;
    const invalid: AccountRow[] = [claude(96, 'failed'), claude(96, 'expired'), allDue,
      { ...claude(), quota: { ...empty, status: 'unknown' } },
      { ...claude(), quota: { status: 'ok', checkedAt: now, fetchedAt: at, value: { kind: 'claude', info: { at, limits: [] } } } },
    ];
    for (const row of invalid) {
      for (const open of [false, true]) {
        if (open) await act(async () => ring()!.click());
        expect(hasOpenLayer()).toBe(open);
        await update(row);
        expect(props().usageTarget).toBe(target);
        expect(ring()).toBeNull();
        expect(hasOpenLayer()).toBe(false);
        await update(claude(57));
        expect(ring()?.title).toContain('57%');
        expect(ring()?.getAttribute('aria-expanded')).toBe('false');
        expect(hasOpenLayer()).toBe(false);
      }
    }
    expect(usage).not.toHaveBeenCalled();
    expect(api.accountSnapshot).toHaveBeenCalledTimes(1);
  });

  it.each(['TTL', '重置'])('打开期间到达%s边界，由原快照时钟立即撤下圆环和层栈', async boundary => {
    const deadline = now + 3000;
    const fetchedAt = boundary === 'TTL' ? deadline - 15 * 60_000 : at;
    const sample = { at: fetchedAt, limits: [{ ...info(32).limits[0], resetsAt: boundary === '重置' ? deadline : resetsAt }] };
    const { usage, props } = await mount([{ ...claude(), quota: {
      status: 'ok', fetchedAt, checkedAt: now, value: { kind: 'claude', info: sample },
    } }]);
    const target = props().usageTarget;
    await tick(2999);
    await act(async () => ring()!.click());
    expect(ring()?.title).toContain('32%');
    expect(hasOpenLayer()).toBe(true);
    await tick(1);
    expect(props().usageTarget).toBe(target);
    expect(ring()).toBeNull();
    expect(hasOpenLayer()).toBe(false);
    expect(usage).not.toHaveBeenCalled();
  });

  it('授权失效后立即拒绝旧目标回调并清环，不将裸回执当作快照', async () => {
    const { usage, props } = await mount([claude()]);
    await status('running');
    await tick(1500);
    expect(ring()?.title).toContain('32%');
    const first = props();
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({}, { status: 403 }));
    await act(async () => {
      await expect(api.bootstrap()).rejects.toThrow('授权已失效');
      expect(await first.load('turn')).toBeNull();
    });
    expect(props().usageTarget).not.toBe(first.usageTarget);
    expect(ring()).toBeNull();
    await status('idle');
    expect(usage).not.toHaveBeenCalled();
  });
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
