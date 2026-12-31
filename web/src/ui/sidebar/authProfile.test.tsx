// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMockManageClient } from '../../dev/manage/mock';
import { BROWSER_OPEN_EVENT, type BrowserOpenDetail } from '../browser/links';
import { socket } from '../../core/api';
import { ManageHost } from './ManageHost.testUtils';
import type { AccountRow } from '@cosyee/shared';
import { rowAct } from './managerTestUtils';
import * as vmApi from '../manage/vmApi';
import { openManage } from '../manage/open';
import {
  ACCOUNT_AUTH_CHANNEL,
  ACCOUNT_AUTH_EVENT,
  AUTH_PROFILES_STORAGE_KEY,
  DEFAULT_ACCOUNT_AUTH_KIND,
  authProfileFamily,
  markProfileOpened,
  finishProfileBinding,
  clearPendingProfiles,
  clearAccountAuthProfile,
  getAccountAuthProfile,
  listenAccountAuthChannel,
  normalizeAccountAuthKind,
  saveAccountAuthProfile,
  startAccountAuth,
  useAuthProfile,
  type AccountAuthDetail,
  type AccountAuthKind,
} from './authProfile';
let client: ReturnType<typeof createMockManageClient>;
vi.mock('../../core/manageClient', () => ({ createManageClient: () => client }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

function mount(el: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(el));
}

const flush = async (n = 8) => {
  for (let i = 0; i < n; i++) await act(async () => { await Promise.resolve(); });
};

const click = (el: Element) => act(() => {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
});

/** 内存 BroadcastChannel：同通道名的实例之间互通，不回传给自己 */
class MockBroadcastChannel {
  static peers = new Map<string, Set<MockBroadcastChannel>>();
  readonly name: string;
  private listeners = new Set<(e: MessageEvent) => void>();

  constructor(name: string) {
    this.name = name;
    let set = MockBroadcastChannel.peers.get(name);
    if (!set) {
      set = new Set();
      MockBroadcastChannel.peers.set(name, set);
    }
    set.add(this);
  }

  addEventListener(type: string, fn: (e: MessageEvent) => void) {
    if (type === 'message') this.listeners.add(fn);
  }

  removeEventListener(type: string, fn: (e: MessageEvent) => void) {
    if (type === 'message') this.listeners.delete(fn);
  }

  postMessage(data: unknown) {
    for (const peer of MockBroadcastChannel.peers.get(this.name) ?? []) {
      if (peer === this) continue;
      const ev = { data } as MessageEvent;
      for (const fn of peer.listeners) fn(ev);
    }
  }

  close() {
    MockBroadcastChannel.peers.get(this.name)?.delete(this);
    this.listeners.clear();
  }
}

const PROFILES = [
  { id: 'default', name: '默认身份', running: false, display: 'closed', owner: 'ai', url: null, title: null, viewers: 0 },
  { id: 'work', name: '工作号', running: false, display: 'closed', owner: 'ai', url: null, title: null, viewers: 0 },
  { id: 'personal', name: '个人号', running: false, display: 'closed', owner: 'ai', url: null, title: null, viewers: 0 },
];

function findButton(label: string): HTMLButtonElement | undefined {
  const btns = Array.from(document.querySelectorAll<HTMLButtonElement>('button'));
  return btns.find((b) => b.textContent?.trim() === label)
    ?? btns.find((b) => b.textContent?.includes(label));
}

beforeEach(() => {
  localStorage.clear();
  MockBroadcastChannel.peers.clear();
  vi.stubGlobal('BroadcastChannel', MockBroadcastChannel);
});

afterEach(() => {
  act(() => root?.unmount());
  clearPendingProfiles();
  host?.remove();
  root = host = null;
  document.body.innerHTML = '';
  localStorage.clear();
  MockBroadcastChannel.peers.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('authProfile 单元逻辑', () => {
  it('绑定读写、清理与弹窗家族映射', () => {
    expect(authProfileFamily('login')).toBe('claude');
    expect(authProfileFamily('api')).toBe('claude');
    expect(authProfileFamily('kiro')).toBe('claude');
    expect(authProfileFamily('agy')).toBe('agy');
    expect(authProfileFamily('codex')).toBe('codex');
    expect(authProfileFamily('codebuddy')).toBe('codebuddy');
    expect(authProfileFamily('dsh')).toBe('dsh');
    expect(authProfileFamily('pi')).toBe('pi');

    expect(DEFAULT_ACCOUNT_AUTH_KIND).toBe('codex');
    for (const k of ['login', 'agy', 'codex', 'codebuddy', 'kiro', 'pi', 'dsh'] as const) {
      expect(normalizeAccountAuthKind(k)).toBe(k);
    }
    expect(normalizeAccountAuthKind('unknown')).toBe('codex');
    expect(normalizeAccountAuthKind(undefined)).toBe('codex');

    expect(getAccountAuthProfile('codex', 'acc-1')).toBeNull();
    saveAccountAuthProfile('codex', 'acc-1', ' work ');
    expect(getAccountAuthProfile('codex', 'acc-1')).toBe('work');
    expect(getAccountAuthProfile('claude', 'acc-1')).toBeNull();

    // 空值不写入
    saveAccountAuthProfile('codex', '', 'work');
    saveAccountAuthProfile('codex', 'acc-2', '   ');
    expect(getAccountAuthProfile('codex', 'acc-2')).toBeNull();

    clearAccountAuthProfile('codex', 'acc-1');
    expect(DEFAULT_ACCOUNT_AUTH_KIND).toBe('codex');
    for (const k of ['login', 'agy', 'codex', 'codebuddy', 'kiro', 'pi', 'dsh'] as const) {
      expect(normalizeAccountAuthKind(k)).toBe(k);
    }
    expect(normalizeAccountAuthKind('unknown')).toBe('codex');
    expect(normalizeAccountAuthKind(undefined)).toBe('codex');

    expect(getAccountAuthProfile('codex', 'acc-1')).toBeNull();
    expect(localStorage.getItem(AUTH_PROFILES_STORAGE_KEY)).toBeNull();

    // 损坏 JSON 兜底返回 null
    localStorage.setItem(AUTH_PROFILES_STORAGE_KEY, '{broken');
    expect(DEFAULT_ACCOUNT_AUTH_KIND).toBe('codex');
    for (const k of ['login', 'agy', 'codex', 'codebuddy', 'kiro', 'pi', 'dsh'] as const) {
      expect(normalizeAccountAuthKind(k)).toBe(k);
    }
    expect(normalizeAccountAuthKind('unknown')).toBe('codex');
    expect(normalizeAccountAuthKind(undefined)).toBe('codex');

    expect(getAccountAuthProfile('codex', 'acc-1')).toBeNull();
  });

  it('startAccountAuth：同窗口消费时不广播，无监听方时经 BroadcastChannel 转发并透传 kind', () => {
    const received: { profile: string; kind: AccountAuthKind }[] = [];
    const stopChannel = listenAccountAuthChannel((profile, kind) => received.push({ profile, kind }));

    // 无同窗口监听方（如独立隐私窗口）：走 BroadcastChannel，默认 kind 为 codex
    startAccountAuth(' work ');
    startAccountAuth(' work ', 'agy');
    expect(received).toEqual([
      { profile: 'work', kind: 'codex' },
      { profile: 'work', kind: 'agy' },
    ]);

    // 空白 profile 不触发
    startAccountAuth('   ', 'login');
    expect(received).toHaveLength(2);

    // 同窗口有监听方并 preventDefault：不再走 BroadcastChannel
    const local: AccountAuthDetail[] = [];
    const onLocal = (e: Event) => {
      e.preventDefault();
      local.push((e as CustomEvent<AccountAuthDetail>).detail);
    };
    window.addEventListener(ACCOUNT_AUTH_EVENT, onLocal);
    startAccountAuth('personal', 'kiro');
    window.removeEventListener(ACCOUNT_AUTH_EVENT, onLocal);
    stopChannel();

    expect(local).toEqual([{ profile: 'personal', kind: 'kiro' }]);
    expect(received).toHaveLength(2);
    expect(MockBroadcastChannel.peers.get(ACCOUNT_AUTH_CHANNEL)?.size ?? 0).toBe(0);
  });

  it('useAuthProfile 在无 Provider 时回退到本地状态', () => {
    let latest: ReturnType<typeof useAuthProfile> | null = null;
    function Probe() {
      latest = useAuthProfile();
      return <span>{latest.profile}</span>;
    }
    mount(<Probe />);
    expect(host!.textContent).toBe('default');
    act(() => latest!.select('work'));
    expect(host!.textContent).toBe('work');
    act(() => latest!.opened('personal'));
    expect(host!.textContent).toBe('personal');
  });
});

describe('统一管理授权身份上下文接线', () => {
  const opened: BrowserOpenDetail[] = [];
  function receive(event: Event) {
    event.preventDefault();
    opened.push((event as CustomEvent<BrowserOpenDetail>).detail);
  }
  beforeEach(() => {
    client = createMockManageClient('default');
    vi.spyOn(vmApi, 'listVms').mockResolvedValue([]);
    vi.spyOn(socket, 'on');
    vi.spyOn(socket, 'onReconnect');
    opened.length = 0;
    window.addEventListener(BROWSER_OPEN_EVENT, receive);
    vi.stubGlobal('fetch', vi.fn(async (path: string) => Response.json(path === '/api/browser' ? { profiles: PROFILES } : {})));
    mount(<ManageHost />);
  });
  afterEach(() => window.removeEventListener(BROWSER_OPEN_EVENT, receive));
  const chooseHost = async () => {
    expect(document.querySelector('.cz-mg-login')).toBeNull();
    const items = document.querySelectorAll('[role="menu"][aria-label="新增账号"] [role="menuitem"]');
    const direct = [...items].find(item => item.textContent === '本机直连');
    expect(direct).toBeDefined();
    click(direct!);
    await flush();
  };
  const begin = async (kind: AccountAuthKind) => {
    act(() => startAccountAuth('work', kind));
    await flush();
    await chooseHost();
  };
  const press = async (label: string) => {
    const button = findButton(label);
    expect(button, label).toBeDefined();
    await act(async () => button!.click());
    await flush();
  };
  const title = () => document.querySelector('.ui-dialog__title')?.textContent;
  const finish = async () => {
    const flow = client.getSnapshot().flows.at(-1)!;
    await act(async () => { client.simulateAuthorize(flow.flowId); });
    await flush();
    return client.getSnapshot().flows.at(-1)!.accountId!;
  };

  it('从保险箱发起授权 → 切目标沿用身份 → 成功记住绑定 → 重登预选', async () => {
    const start = vi.spyOn(client, 'startLogin');
    await begin('login');
    expect(title()).toBe('添加 Claude 订阅 账号');
    Element.prototype.scrollIntoView = vi.fn();
    Element.prototype.hasPointerCapture = vi.fn(() => false);
    const type = document.querySelector<HTMLElement>('.cz-mg-login [role="combobox"][aria-label="账号类型"]')!;
    act(() => { type.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
    await flush();
    const option = document.querySelector<HTMLElement>('[role="option"][data-value="codex"]')!;
    act(() => { option.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    await flush();
    expect(start).not.toHaveBeenCalled();
    await chooseHost();
    expect(title()).toBe('添加 Codex 账号');
    await press('开始登录');
    await press('一键授权');
    expect(opened).toEqual([{ url: client.getSnapshot().flows[0].waiting?.url, profile: 'work' }]);
    expect(start.mock.calls[0][0]).toMatchObject({ kind: 'codex', route: { place: 'host' } });
    expect(localStorage.getItem(AUTH_PROFILES_STORAGE_KEY)).toBeNull();
    const id = await finish();
    expect(getAccountAuthProfile('codex', id)).toBe('work');
    await press('完成');
    await act(async () => { openManage({ initialKind: 'codex' }); });
    await flush();
    await rowAct(document.querySelector(`[data-row="${id}"]`)!, '重新登录');
    await press('开始登录');
    await press('一键授权');
    expect(opened.slice(1)).toEqual([{ url: client.getSnapshot().flows.at(-1)?.waiting?.url, profile: 'work' }]);
    expect(start).toHaveBeenCalledTimes(2);
    expect(start.mock.calls[1][0]).toMatchObject({ kind: 'codex', accountId: id });
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual(['/api/browser', '/api/browser']);
  });

  it.each(['广播', '重连'])('关窗后通过%s补齐成功绑定', async source => {
    await begin('codex');
    await press('开始登录');
    await press('一键授权');
    const flow = client.getSnapshot().flows.at(-1)!;
    await act(async () => { root!.render(<ManageHost hidden />); });
    expect(document.querySelector('.cz-am')).toBeNull();
    const done = client.simulateAuthorize(flow.flowId)!;
    expect(getAccountAuthProfile('codex', done.accountId!)).toBeNull();
    if (source === '广播') {
      vi.mocked(socket.on).mock.calls[0][0]({ t: 'accounts.login', event: { ...done, hasWaitingPrompt: false, hasDuplicate: false } });
    } else {
      const read = vi.spyOn(client, 'getLogin');
      vi.mocked(socket.onReconnect).mock.calls[0][0]();
      await vi.waitFor(() => expect(read).toHaveBeenCalledWith(flow.flowId));
    }
    expect(getAccountAuthProfile('codex', done.accountId!)).toBe('work');
  });

  it.each([true, false])('移除成功才清除账号绑定：成功=%s', async success => {
    const id = 'acc-claude-relogin';
    saveAccountAuthProfile('claude', id, 'work');
    // 没有账号行时状态不明，界面不允许移除
    const meta = client.getAccountDisplayMeta!;
    client.getAccountDisplayMeta = (kind, target) => target === id
      ? { ...meta(kind, target), row: { family: 'claude', id, isDefault: false, login: { status: 'loggedOut' }, running: 0 } as AccountRow }
      : meta(kind, target);
    const remove = vi.spyOn(client, 'removeAccount');
    if (!success) remove.mockRejectedValueOnce(new Error('移除失败'));
    await act(async () => { openManage({ initialKind: 'claude' }); });
    await flush();
    await rowAct(document.querySelector(`[data-row="${id}"]`)!, '移除');
    await press('移除账号');
    expect(remove).toHaveBeenCalledWith('claude', id);
    expect(getAccountAuthProfile('claude', id)).toBe(success ? null : 'work');
  });

  it.each(['失败', '虚拟机成功'])('%s 不绑定本机，迟到的成功不能复活', flowId => {
    const done = { flowId, family: 'codex', accountId: flowId, status: 'done', route: { place: 'host' } } as const;
    markProfileOpened(flowId, 'work');
    finishProfileBinding(flowId === '失败' ? { ...done, status: 'failed' } : { ...done, route: { place: 'vm', via: 'direct' } });
    finishProfileBinding(done);
    expect(getAccountAuthProfile('codex', flowId)).toBeNull();
  });

  it('第 65 条暂存只淘汰最早的一条', () => {
    for (let i = 0; i <= 64; i++) markProfileOpened(String(i), 'work');
    for (const flowId of ['0', '1', '64']) {
      finishProfileBinding({ flowId, family: 'codex', accountId: flowId, status: 'done', route: { place: 'host' } });
      expect(getAccountAuthProfile('codex', flowId)).toBe(flowId === '0' ? null : 'work');
    }
  });

  it('取消授权不记忆新绑定，也不覆盖原有绑定', async () => {
    saveAccountAuthProfile('claude', 'acc-1', 'work');
    await begin('codex');
    await press('开始登录');
    await press('一键授权');
    const flow = client.getSnapshot().flows.at(-1)!;
    expect(opened).toEqual([{ url: flow.waiting?.url, profile: 'work' }]);
    const cancel = vi.spyOn(client, 'cancelLogin');
    await press('取消登录');
    expect(cancel.mock.calls).toEqual([[flow.flowId]]);
    finishProfileBinding({ ...flow, status: 'done', accountId: 'late' });
    expect(JSON.parse(localStorage.getItem(AUTH_PROFILES_STORAGE_KEY)!)).toEqual({ 'claude:acc-1': 'work' });
  });

  it('未通过内置浏览器打开（仅系统浏览器/API Key 完成）时不写入绑定', async () => {
    await begin('login');
    await press('开始登录');
    expect(getAccountAuthProfile('claude', await finish())).toBeNull();
  });

  it('startAccountAuth 支持路由到全部 7 个官方授权入口', async () => {
    const cases = [['login', 'Claude 订阅'], ['agy', 'Antigravity'], ['codex', 'Codex'], ['codebuddy', 'CodeBuddy'], ['kiro', 'Kiro'], ['pi', 'Pi'], ['dsh', 'DeepSeek']] as const;
    const local = vi.spyOn(client, 'localImports');
    for (const [kind, label] of cases) {
      local.mockClear();
      await begin(kind);
      expect(title()).toBe(`添加 ${label} 账号`);
      if (kind === 'kiro') expect(document.querySelector('[aria-label="登录方式"]')).not.toBeNull();
      // 只有这两类能从本机导入，其他类型不发请求。
      expect(local.mock.calls).toEqual(kind === 'kiro' || kind === 'codebuddy' ? [[kind]] : []);
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it('主窗口接收保险箱请求后选择本机直连，保留指定 kind 和 profile', async () => {
    await begin('codex');
    expect(title()).toBe('添加 Codex 账号');
    await press('开始登录');
    await press('一键授权');
    expect(opened[0].profile).toBe('work');
  });
});
