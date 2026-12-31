// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountRow, AccountSnapshot, ServerMsg, SessionSummary } from '@cosyee/shared';
import { api, socket } from '../core/api';
import { readSessionDraft, writeSessionDraft } from '../ui/composer/draft';
import { accountStore } from '../core/accounts';
import { MainApp } from './MainApp';

import * as hubMode from '../core/hubMode';
import * as rowMenu from '../ui/sidebar/SessionRowMenu';

// 默认只挂载主会话列，计数用例同时挂载真实侧栏。
let showSidebar = false;
const shell = vi.hoisted(() => ({} as {
  lead: ReactNode;
  onNewSession: () => void;
  sidebar: ReactElement<{ onSelectSession: (id: string) => void }>;
}));
vi.mock('../ui/layout/AppShell', () => ({
  AppShell: (props: { main: ReactNode } & typeof shell) => { Object.assign(shell, props); return <>{props.lead}{showSidebar && props.sidebar}{props.main}</>; },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const at = Date.UTC(2026, 10, 16, 10);
const session: SessionSummary = {
  phase: 'idle',
  id: 's1', cwd: '/mock', title: '模拟会话', lastActiveAt: at, dot: null, pinned: null,
  engine: 'codex', account: 'default', config: { engine: 'codex', model: 'astra', effort: 'high' },
};
const other: SessionSummary = { ...session, id: 's2', title: '另一个会话', lastActiveAt: at - 1, config: { engine: 'codex', model: 'boreal', effort: 'low' } };
const codex = {
  id: 'default', label: '', plan: null, active: true, isDefault: true, disabled: false, delegateDefault: false,
  place: 'host', unifiedQuota: { family: 'codex', windows: [], sampledAt: null, unavailableReason: 'no_data' },
  showInQuota: true, maxRuns: 12, displayGroupId: null,
  login: { status: 'loggedIn', checkedAt: at, expiresAt: null, lastLoginAt: at },
  family: 'codex', authMode: 'chatgpt', quota: { status: 'unavailable', checkedAt: null, fetchedAt: null },
} satisfies AccountRow;

const state = { installed: true, duplicates: 0 };
const snapshot = (rows: AccountRow[]): AccountSnapshot => ({
  revision: 1, rows, removed: [], apiGroups: {}, displayGroups: [], delegateDefaults: {},
  families: { claude: state, agy: state, codex: state, dsh: state, pi: state,
    codebuddy: { ...state, localImport: { available: false, nickname: null, added: false } } },
});

let root: Root | null = null;
let host: HTMLElement;
const listeners = new Set<(msg: ServerMsg) => void>();
const flush = async () => {
  for (let i = 0; i < 12; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};
const emit = (msg: ServerMsg) => act(async () => { for (const fn of listeners) fn(msg); });
const editor = () => host.querySelector<HTMLElement>('.cz-app__composer [contenteditable="true"]')!;
const enter = async (text: string) => {
  await act(async () => {
    editor().textContent = text;
    editor().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => { editor().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
};
const sent = () => vi.mocked(socket.send).mock.calls.map(([m]) => m).filter((m) => m.t === 'send');

/** Codex 可用模型；null 表示接口没有返回列表 */
let models: { id: string; name: string; efforts: string[] }[] | null = null;
let modelDelay: Promise<void> | undefined;
let sessions = [session];
let pinned = session;
let remembered: Record<string, unknown> | undefined;
let lastAccounts: Record<string, string> | undefined;

/** 没有本地记录的首次打开；last 指定的接口等其他数据都到了才返回 */
async function open(from: 'list' | 'pin' = 'list', last = '/api/bootstrap') {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const pin = from === 'pin' ? [pinned] : [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === last) await held;
    if (String(url).endsWith('/handoff-prefs')) return Response.json({});
    if (url === '/api/hub') return Response.json({ revision: 1, items: [], flow: [], workspaces: [] });
    if (url === '/api/bootstrap') return Response.json({ homeDir: '/mock/home', defaults: { model: 'sonnet', effort: 'medium' }, lastDraftEngine: 'codex', lastDraftAccounts: lastAccounts, engineConfigs: remembered });
    if (url === '/api/workspaces') return Response.json({ current: session.cwd, list: [{ path: session.cwd, name: 'mock' }] });
    if (url.startsWith('/api/sessions?')) return Response.json(sessions);
    if (url.startsWith('/api/engines?')) {
      await modelDelay;
      return Response.json(models && [{ id: 'codex', models }]);
    }
    if (url === '/api/pins') return Response.json(pin);
    if (url === '/api/deleted') return Response.json([]);
    if (url.includes('/history?')) return Response.json({ entries: [] });
    if (url.includes('/subagent-costs?')) return Response.json({ items: [] });
    if (url === '/api/proxy/status') return Response.json({ readiness: { state: 'off', since: 0 } });
    if (url === '/api/speech/usage') return Response.json({ anyStopped: false });
    if (url === '/api/collab/info') return Response.json({ workspace: null });
    if (url === '/api/evolve/skill-opt/sessions') return Response.json({ sessions: [] });
    return Response.json(null);
  }));
  await act(async () => root!.render(<MainApp />));
  await flush();
  release();
  await flush();
}

beforeEach(() => {
  // 旧会话测试专测调试外壳；G1 用例恢复真实入口。
  vi.spyOn(hubMode, 'useHubMode').mockReturnValue({ mode: 'work', exitDebug: vi.fn(), enterDebug: undefined });
  showSidebar = false;
  localStorage.clear();
  modelDelay = undefined;
  models = null;
  sessions = [session];
  pinned = session;
  remembered = undefined;
  lastAccounts = undefined;
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  vi.stubGlobal('WebSocket', vi.fn(() => { throw new Error('禁止连接'); }));
  vi.spyOn(socket, 'acquire').mockReturnValue(() => {});
  vi.spyOn(socket, 'send').mockImplementation(() => {});
  vi.spyOn(socket, 'on').mockImplementation((fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; });
  vi.spyOn(api, 'accountSnapshot').mockResolvedValue(snapshot([codex]));
  vi.spyOn(api, 'turnEnd').mockResolvedValue(undefined);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root?.unmount());
  host.remove();
  listeners.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

vi.mock('../ui/manage/ManagePanel', () => ({
  default: ({ onEnterDebug, onClose }: { onEnterDebug?: () => void; onClose: () => void }) => (
    <button data-settings-debug disabled={!onEnterDebug} onClick={() => { onClose(); onEnterDebug?.(); }}>打开调试模式</button>
  ),
}));

it('G1：旧链接、事件和快捷键不切换；设置进、退出回管家并保留原输入', async () => {
  vi.mocked(hubMode.useHubMode).mockRestore();
  const previous = location.href;
  try {
    history.replaceState(null, '', '/?mode=work&debug=1#work');
    localStorage.setItem('cz-mode', 'work');
    await open();
    const hub = host.querySelector<HTMLElement>('.cz-hub')!;
    const field = hub.querySelector<HTMLTextAreaElement>('textarea[aria-label="交代一件事"]')!;
    expect(field.disabled).toBe(false);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '未发送');
      field.dispatchEvent(new Event('input', { bubbles: true }));
      window.dispatchEvent(new CustomEvent('cosyee:mode', { detail: { mode: 'work' } }));
      window.dispatchEvent(new KeyboardEvent('keydown', { ctrlKey: true, shiftKey: true, key: 'D' }));
    });
    expect(hub.style.display).not.toBe('none');
    expect(host.querySelector('[data-settings-debug]')).toBeNull();
    expect(editor()).toBeNull();
    await act(async () => hub.querySelector<HTMLButtonElement>('button[aria-label="管理账号、代理节点和虚拟机"]')!.click());
    await flush();
    expect(editor()).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-settings-debug]')!.click());
    expect(hub.style.display).toBe('none');
    const exit = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '退出调试模式');
    await act(async () => exit!.click());
    expect(host.querySelector('.cz-hub')).toBe(hub);
    expect(hub.style.display).not.toBe('none');
    expect(field.value).toBe('未发送');
    expect(sent()).toHaveLength(0);
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).startsWith('/api/hub/'))).toBe(false);
  } finally { history.replaceState(null, '', previous); }
});

it.each([false, true])('G1 桌面：旧标题栏抢点和迟到事件不能绕过设置，带标记=%s', async marked => {
  vi.mocked(hubMode.useHubMode).mockRestore();
  const html = document.documentElement;
  const previous = html.dataset.cosyeeTitlebar;
  const bar = document.createElement('cosyee-titlebar');
  const shadow = bar.attachShadow({ mode: 'open' });
  shadow.innerHTML = '<div class="bar"><button id="m">菜单</button><span class="brand">Cosyee</span><button id="c">服务器</button></div>';
  const menu = shadow.getElementById('m');
  const servers = shadow.getElementById('c')!;
  const legacy = document.createElement('div');
  legacy.id = 'hubmode';
  legacy.innerHTML = '<button data-m="work">工作台</button>';
  const request = (mode: 'work' | 'hub') => {
    window.dispatchEvent(new CustomEvent('cosyee:mode', { detail: { mode, x: 32, y: 12 } }));
  };
  const click = vi.fn(() => request('work'));
  legacy.querySelector('button')!.onclick = click;
  try {
    if (marked) html.dataset.cosyeeTitlebar = '1';
    else delete html.dataset.cosyeeTitlebar;
    servers.before(legacy);
    document.body.append(bar);
    await open();
    const hub = host.querySelector<HTMLElement>('.cz-hub')!;
    const exit = () => Array.from(host.querySelectorAll('button')).find(b => b.textContent === '退出调试模式');
    const expectHub = () => {
      expect(host.querySelector('.cz-hub')).toBe(hub);
      expect(hub.style.display).not.toBe('none');
      expect(exit()).toBeUndefined();
    };
    expect(legacy.isConnected).toBe(false);
    await act(async () => {
      // 旧壳重新插入按钮，在 MutationObserver 清理前同步点击。
      servers.before(legacy);
      legacy.querySelector('button')!.click();
    });
    expect(click).toHaveBeenCalledOnce();
    expect(shadow.getElementById('hubmode')).toBeNull();
    expect(shadow.getElementById('m')).toBe(menu);
    expect(shadow.getElementById('c')).toBe(servers);
    expectHub();
    expect(host.querySelector('[data-settings-debug]')).toBeNull();
    await act(async () => hub.querySelector<HTMLButtonElement>('button[aria-label="管理账号、代理节点和虚拟机"]')!.click());
    await flush();
    await act(async () => request('work'));
    expectHub();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-settings-debug]')!.click());
    expect(exit()).toBeDefined();
    await act(async () => request('hub'));
    expect(hub.style.display).toBe('none');
    await act(async () => exit()!.click());
    await act(async () => request('work'));
    expectHub();
    expect(sent()).toHaveLength(0);
  } finally {
    bar.remove();
    if (previous === undefined) delete html.dataset.cosyeeTitlebar;
    else html.dataset.cosyeeTitlebar = previous;
  }
});

it('千行：相同改名分别经目录和置顶重拉、按条推送，比较请求和实际行渲染', async () => {
  showSidebar = true;
  sessions = [session, other, ...Array.from({ length: 998 }, (_, i) => ({ ...other, id: `row-${i}` }))];
  const render = vi.spyOn(rowMenu, 'rowAccountText');
  await open('pin');
  const requests = vi.mocked(fetch);
  const count = () => requests.mock.calls.filter(([url]) => /^\/api\/(sessions\?|pins$)/.test(String(url))).length;
  render.mockClear(); requests.mockClear();
  sessions[1] = { ...other, title: '标题甲' };
  const common = { t: 'sessions.changed' as const, epoch: '00000000-0000-4000-8000-000000000000' };
  await emit({ ...common, seq: 1, items: [], dirs: [session.cwd], scopes: ['pins'] });
  await flush();
  expect(count()).toBe(2);
  expect(render.mock.calls.map(([s]) => s.id)).toEqual(['s2']);
  render.mockClear(); requests.mockClear();
  const next = { ...common, seq: 2, items: [{ ...other, title: '标题乙' }], dirs: [], scopes: [] };
  await emit(next);
  await flush();
  expect(count()).toBe(0);
  expect(render.mock.calls.map(([s]) => s.id)).toEqual(['s2']);
  const bytes = (obj: unknown) => new TextEncoder().encode(JSON.stringify(obj)).length;
  const old = bytes({ t: common.t, cwd: session.cwd });
  console.log('1000 summaries: old frame / old with lists / new frame', old, old + bytes(sessions) + bytes([pinned]), bytes(next));
}, 30000);

it('侧栏单条更新只重绘对应行', async () => {
  showSidebar = true;
  sessions = [session, other, { ...other, id: 's3' }];
  // SessionRow 每次渲染都会调用一次，保留原组件的 memo 边界。
  const render = vi.spyOn(rowMenu, 'rowAccountText');
  await open('pin');
  expect(host.querySelectorAll('.cz-sidebar__row')).toHaveLength(3);
  render.mockClear();
  await emit({ t: 'session.config', sessionId: 's2', config: { ...other.config!, model: 'changed' } });
  expect.soft(render.mock.calls.map(([s]) => s.id)).toEqual(['s2']);
  render.mockClear();
  sessions[1] = { ...other, title: '自动生成', config: { ...other.config!, model: 'changed' } };
  await emit({ t: 'sessions.changed', epoch: 'test', seq: 1, items: [sessions[1]!], dirs: [], scopes: [] });
  await flush();
  expect(render.mock.calls.map(([s]) => s.id)).toEqual(['s2']);
});

describe('启动时自动打开的会话', () => {
  it.each(['list', 'pin'] as const)('草稿记忆是 Codex 时恢复会话自己的模型，直接回车能发出（%s）', async (from) => {
    await open(from);
    expect(host.querySelector('.cz-model__trigger')?.textContent).toContain('astra');
    await enter('你好');
    expect(sent()).toMatchObject([{ sessionId: 's1', isNew: false, text: '你好' }]);
    // 已有会话沿用服务端配置，只有新会话的首条消息携带 config。
    expect(sent()[0]).not.toHaveProperty('config');
  });

  it('刚选中会话、还没渲染时账号快照到达，也不清空模型', async () => {
    vi.mocked(api.accountSnapshot).mockResolvedValue(snapshot([]));
    // viewed 在 selectSession 里调用；账号 store 的更新走同步渲染，会先于选中会话的那次渲染
    vi.spyOn(api, 'viewed').mockImplementationOnce(async () => {
      const baseRevision = accountStore.getSnapshot()!.revision;
      for (const fn of listeners) fn({ t: 'accounts.delta', delta: { baseRevision, revision: baseRevision + 1, upserts: [codex], removals: [] } });
      return { ok: true };
    });
    await open('pin', '/api/pins');
    expect(host.querySelector('.cz-model__trigger')?.textContent).toContain('astra');
  });

  it('会话模型为空时回车不发送，保留文字并提示', async () => {
    await open();
    await emit({ t: 'session.config', sessionId: 's1', config: { engine: 'codex', model: '', effort: 'default' } } as ServerMsg);
    await enter('别丢掉');
    expect(sent()).toEqual([]);
    expect(editor().textContent).toBe('别丢掉');
    expect(host.textContent).toContain('请选择模型后再发送');
  });
});

describe('服务端明确拒发后恢复原文', () => {
  const reject = (id: string, extra = {}) => emit({ t: 'send.rejected', sessionId: 's1', id, ...extra } as ServerMsg);
  const lastId = () => sent().at(-1)!.id!;

  it.each([false, true])('启动前立即进流，队列和真实开轮不重复（新建=%s）', async fresh => {
    remembered = { 'codex:default': { engine: 'codex', model: 'astra', effort: 'high' } };
    await open();
    if (fresh) { await act(async () => shell.onNewSession()); await flush(); }
    const text = '正在启动的首条消息';
    await enter(text);
    const { sessionId, id } = sent()[0]!;
    const flowText = () => host.querySelector('.cz-app__flow')?.textContent ?? '';
    expect(flowText()).toContain(text);
    await emit({ t: 'queue', sessionId, items: [{ id, text, mode: 'next', at: Date.now() }] } as ServerMsg);
    await flush();
    expect(host.querySelector('.cz-queue__btn')).toBeNull();
    expect(flowText()).toContain(text);
    await emit({ t: 'event', sessionId, e: { type: 'cosyee_user', text, id, at: Date.now() } } as ServerMsg);
    await emit({ t: 'queue', sessionId, items: [] } as ServerMsg);
    await flush();
    expect(flowText().split(text)).toHaveLength(2);
    expect(sent()).toHaveLength(1);
    expect(vi.mocked(socket.send).mock.calls.some(([m]) => m.t === 'queue.sendNow')).toBe(false);
  });

  it('前台合并回执清除同号乐观首发，普通回执和其他编号不误清', async () => {
    await open();
    await enter('重复的首发');
    const id = lastId();
    const flow = () => host.querySelector('.cz-app__flow')?.textContent ?? '';
    await emit({ t: 'send.settled', sessionId: 's1', id });
    await emit({ t: 'send.settled', sessionId: 's1', id: 'other', merged: true });
    expect(flow()).toContain('重复的首发');
    await emit({ t: 'send.settled', sessionId: 's1', id, merged: true });
    await flush();
    expect(flow()).not.toContain('重复的首发');
    expect(editor().textContent).toBe('');
  });

  it('执行中插话仍在队列中，不当成空闲首发', async () => {
    await open();
    await emit({ t: 'status', sessionId: 's1', status: 'running' });
    await flush();
    await enter('真正的插话');
    const { id, text, mode } = sent()[0]!;
    expect(mode).toBe('next');
    await emit({ t: 'queue', sessionId: 's1', items: [{ id, text, mode, at: Date.now() }] } as ServerMsg);
    await flush();
    expect(host.querySelector('.cz-app__flow')?.textContent).not.toContain(text);
    expect(host.querySelector('.cz-queue__btn')).not.toBeNull();
  });

  it('只在收到同编号的拒发时写回，保留新草稿且只恢复一次', async () => {
    await open();
    await enter('原文');
    const id = lastId();
    expect(editor().textContent).toBe('');
    await emit({ t: 'error', sessionId: 's1', message: '通用错误' } as ServerMsg);
    await reject('99999999-9999-4999-8999-999999999999');
    await emit({ t: 'send.rejected', sessionId: 's2', id } as ServerMsg);
    expect(editor().textContent).toBe('');
    await act(async () => {
      editor().textContent = '新草稿';
      editor().dispatchEvent(new Event('input', { bubbles: true }));
    });
    await reject(id);
    await reject(id);
    expect(host.querySelector('.cz-app__flow')?.textContent).not.toContain('原文');
    expect(editor().textContent!.match(/原文/g)).toHaveLength(1);
    expect(editor().textContent).toMatch(/^新草稿/);
    expect(sent()).toHaveLength(1);
  });

  it.each([99, 100, 101])('后台 %i 条撤回不挤掉当前拒发，直接追加到带引用的草稿', async length => {
    await open();
    const quotes = [{ quote: '引用', reply: '回复' }];
    writeSessionDraft('s2', { text: '已有', quotes });
    const items = Array.from({ length }, (_, n) => `item${n}!`);
    for (const id of items) await emit({ t: 'queue.cancelled', sessionId: 's2', id, ok: true, text: id });
    await enter('待确认');
    await reject(lastId());
    expect(editor().textContent).toBe('待确认');
    expect(readSessionDraft('s2')).toEqual({ text: ['已有', ...items].join('\n'), quotes });
    await act(async () => shell.sidebar.props.onSelectSession('s2'));
    expect(editor().textContent).toContain(items[0]);
    expect(editor().textContent).toContain(items[length - 1]);
  });

  it('组字时多条拒发在切走后按到达顺序写回', async () => {
    await open();
    await enter('甲');
    const first = lastId();
    await enter('乙');
    await act(async () => { editor().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); });
    await reject(lastId());
    await reject(first);
    await act(async () => shell.sidebar.props.onSelectSession('s2'));
    expect(readSessionDraft('s1').text).toBe('乙\n甲');
    expect(editor().textContent).toBe('');
  });

  it('引擎接收后即使再收到拒发也不恢复', async () => {
    await open();
    await enter('已接收');
    await emit({ t: 'event', sessionId: 's1', e: { type: 'cosyee_user', id: lastId(), text: '已接收' } } as ServerMsg);
    await reject(lastId());
    expect(editor().textContent).toBe('');
  });

  it('输入法组合期间暂缓，组合结束后自动写回', async () => {
    await open();
    await enter('稍后恢复');
    await act(async () => { editor().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); });
    await reject(lastId());
    expect(editor().textContent).toBe('');
    await act(async () => { editor().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })); });
    expect(editor().textContent).toBe('稍后恢复');
  });

  describe('会话还没开始就失败', () => {
    const trigger = () => host.querySelector('.cz-model__trigger')?.textContent;
    const drafts = () => JSON.parse(localStorage.getItem('cz-new-draft-ids') ?? '{}');
    const select = (id: string) => act(async () => shell.sidebar.props.onSelectSession(id));
    const again = { sessionId: 's1', isNew: true, config: { engine: 'codex', model: 'astra', effort: 'high' } };

    beforeEach(() => {
      models = ['boreal', 'astra'].map((id) => ({ id, name: id, efforts: ['low', 'medium', 'high'] }));
      // 账号记住的是另一个模型：退回草稿不能套用它
      remembered = { 'codex:default': { engine: 'codex', model: 'boreal', effort: 'low' } };
      sessions = [session, other];
    });

    it('退回草稿：保留引擎、账号、模型和强度，原文恢复一次，不自动重发，再发仍按新会话', async () => {
      await open();
      await enter('首条');
      expect(sent().at(-1)).toMatchObject({ isNew: false });
      const id = lastId();
      await reject(id, { retryNew: true });
      await reject(id, { retryNew: true });
      await flush();
      expect(editor().textContent).toBe('首条');
      expect(drafts()).toEqual({ '/mock': 's1' });
      expect(trigger()).toContain('astra');
      expect(sent()).toHaveLength(1);
      await enter('首条改');
      await flush();
      expect(sent()).toHaveLength(2);
      expect(sent()[1]).toMatchObject({ ...again, text: '首条改' });
    });

    it.each([true, false])('刷新页面后（本地记成草稿=%s）仍按草稿打开：不读记录，再发按新会话并保留选择', async (draft) => {
      pinned = { ...session, title: '', dot: 'error', pinned: 'auto', draft: true };
      sessions = [other];
      localStorage.setItem('cz-last-session', JSON.stringify({ id: 's1', cwd: '/mock', draft }));
      await open('pin');
      await flush();
      expect(host.textContent).not.toContain('加载会话失败');
      expect(JSON.parse(localStorage.getItem('cz-last-session')!)).toMatchObject({ id: 's1', draft: true });
      expect(trigger()).toContain('astra');
      await emit({ t: 'stop', sessionId: 's1', info: { kind: 'fatal', reason: '虚拟机打不开', attempts: 0, state: 'stopped', at, setup: { need: 'engine', type: 'codex' } } } as ServerMsg);
      expect(host.textContent).toContain('查看运行位置');
      await enter('再发一次');
      await flush();
      expect(sent()).toHaveLength(1);
      expect(sent()[0]).toMatchObject({ ...again, text: '再发一次', account: 'default' });
    });

    it('点侧栏里退回草稿的会话：不当成有记录的会话去读', async () => {
      pinned = { ...session, title: '', dot: 'error', pinned: 'auto', draft: true };
      sessions = [other];
      localStorage.setItem('cz-last-session', JSON.stringify({ id: 's2', cwd: '/mock', draft: false }));
      await open('pin');
      await select('s1');
      await flush();
      const history = vi.mocked(fetch).mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/s1/history'));
      expect(history).toEqual([]);
      expect(trigger()).toContain('astra');
    });

    it('草稿选了非当前账号：退回后同一编号、同一账号再发', async () => {
      const work = { ...codex, id: 'work', label: '工作', active: false, isDefault: false };
      vi.mocked(api.accountSnapshot).mockResolvedValue(snapshot([codex, work]));
      lastAccounts = { codex: 'work' };
      await open();
      await act(async () => shell.onNewSession());
      await flush();
      await enter('首条');
      await flush();
      const first = sent().at(-1)!;
      expect(first).toMatchObject({ isNew: true, account: 'work' });
      await emit({ t: 'send.rejected', sessionId: first.sessionId!, id: first.id!, retryNew: true } as ServerMsg);
      await flush();
      expect(editor().textContent).toBe('首条');
      expect(sent()).toHaveLength(1);
      await enter('首条改');
      await flush();
      expect(sent()).toHaveLength(2);
      expect(sent()[1]).toMatchObject({ sessionId: first.sessionId, isNew: true, account: 'work', config: first.config });
    });

    it('失败时已切到别的会话：再点新建回到这份草稿，选择和原文都在', async () => {
      await open();
      await enter('首条');
      const id = lastId();
      await select('s2');
      await reject(id, { retryNew: true });
      expect(editor().textContent).toBe('');
      expect(trigger()).toContain('boreal');
      await act(async () => shell.onNewSession());
      await flush();
      expect(editor().textContent).toBe('首条');
      expect(trigger()).toContain('astra');
      expect(sent()).toHaveLength(1);
      await enter('首条改');
      await flush();
      expect(sent()[1]).toMatchObject({ ...again, text: '首条改' });
    });

    it('该目录已有别的新会话草稿：原文追加到那份草稿，不再丢下无处可去的内容', async () => {
      await open();
      await enter('首条');
      const id = lastId();
      await act(async () => shell.onNewSession());
      await flush();
      const draft = drafts()['/mock'];
      expect(draft).not.toBe('s1');
      await reject(id, { retryNew: true });
      expect(drafts()).toEqual({ '/mock': draft });
      expect(editor().textContent).toBe('首条');
      expect(sent()).toHaveLength(1);
    });

    it.each([{ catalog: null }, { catalog: [] }])('新草稿目录失败或为空（$catalog），仍直接发送底栏记忆的模型和强度', async ({ catalog }) => {
      models = catalog;
      await open();
      await act(async () => shell.onNewSession());
      await flush();
      expect(trigger()).toContain('boreal');
      await enter('直接发');
      expect(sent()).toMatchObject([{ isNew: true, text: '直接发', config: { engine: 'codex', model: 'boreal', effort: 'low' } }]);
    });

    it('退回草稿预加载目录，未返回时立即按原模型发出，迟到列表不会重发', async () => {
      let release!: () => void;
      modelDelay = new Promise<void>(resolve => { release = resolve; });
      const requests = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).startsWith('/api/engines?')).length;
      await open();
      await enter('首条');
      await reject(lastId(), { retryNew: true });
      await flush();
      expect(trigger()).toContain('astra');
      const preloaded = requests();
      expect(preloaded).toBeGreaterThan(0);
      await enter('首条改');
      await flush();
      expect(sent()[1]).toMatchObject({ ...again, text: '首条改' });
      expect(requests()).toBe(preloaded);
      await act(async () => release());
      await flush();
      expect(sent()).toHaveLength(2);
    });
  });
});
