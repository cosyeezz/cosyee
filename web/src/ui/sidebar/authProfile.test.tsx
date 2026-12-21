// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountLogin, CodexAccountEntry } from '@cosyee/shared';
import { BROWSER_OPEN_EVENT, type BrowserOpenDetail } from '../browser/links';
import { AccountMenu } from './AccountMenu';
import { accountStore } from '../../core/accounts';
import { fixtureDelta, menuFetch } from './accountMenuFixture';
import {
  ACCOUNT_AUTH_CHANNEL,
  ACCOUNT_AUTH_EVENT,
  AUTH_PROFILES_STORAGE_KEY,
  DEFAULT_ACCOUNT_AUTH_KIND,
  authProfileFamily,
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
import { managerRowOf, managerSection, rowAct } from './managerTestUtils';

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

const codexEntry = (over: Partial<CodexAccountEntry> = {}): CodexAccountEntry => ({
  id: 'cx-1',
  label: '工作 Codex',
  plan: 'plus',
  planType: 'plus',
  authMode: 'chatgpt',
  email: 'work@openai.com',
  loggedIn: true,
  active: false,
  isDefault: false,
  running: 0,
  quota: null,
  ...over,
});

function stubApi(routes: Record<string, unknown | (() => unknown)>) {
  const entries = Object.fromEntries(Object.keys(routes).map(key => [key, () => {
    const entry = routes[key];
    return { body: typeof entry === 'function' ? entry() : entry };
  }]));
  const fn = vi.fn(menuFetch(() => entries, []));
  vi.stubGlobal('fetch', fn);
  return {
    push: () => act(() => accountStore.apply(fixtureDelta(entries))),
    urls: () => fn.mock.calls.map(([url]) => url),
  };
}

function baseRoutes(extra: Record<string, unknown | (() => unknown)> = {}) {
  return {
    'GET /api/browser': { profiles: PROFILES },
    'GET /api/accounts': { active: null, list: [], login: null },
    'GET /api/agy-accounts': { installed: true, active: null, list: [], login: null },
    'GET /api/codex-accounts': { installed: true, active: null, list: [], login: null },
    'GET /api/codebuddy-accounts': { installed: true, active: null, list: [], login: null, localImport: { available: false, added: false } },
    'GET /api/dsh-accounts': { installed: true, active: null, list: [], login: null },
    'GET /api/pi-accounts': { installed: true, active: null, list: [], login: null },
    ...extra,
  };
}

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

describe('AccountMenu 授权身份上下文接线', () => {
  it('从保险箱发起授权 -> 切目标沿用 profile -> 一键授权成功后记住绑定 -> 重登预选', async () => {
    vi.useFakeTimers();
    let pollCount = 0;
    const codexList: CodexAccountEntry[] = [];
    const waiting: AccountLogin = {
      loginId: 'l-codex-1',
      status: 'waiting',
      method: 'chatgpt',
      url: 'https://auth.openai.com/authorize?state=1',
      accountId: null,
      error: null,
    };
    const done: AccountLogin = {
      ...waiting,
      status: 'done',
      accountId: 'cx-new',
    };

    let current = waiting;
    const mock = stubApi(baseRoutes({
      'GET /api/codex-accounts': () => ({ installed: true, active: codexList[0]?.id ?? null, list: codexList, login: null }),
      'POST /api/codex-accounts/login': () => current,
      'GET /api/codex-accounts/login/l-codex-relogin': () => current,
      'POST /api/codex-accounts/login/l-codex-relogin/cancel': { ok: true },
      'GET /api/codex-accounts/login/l-codex-1': () => {
        pollCount++;
        if (pollCount >= 1) {
          if (!codexList.some((a) => a.id === 'cx-new')) codexList.push(codexEntry({ id: 'cx-new' }));
          return done;
        }
        return waiting;
      },
      'POST /api/codex-accounts/login/l-codex-1/cancel': { ok: true },
    }));

    const openedLinks: BrowserOpenDetail[] = [];
    const onBrowserOpen = (e: Event) => {
      e.preventDefault();
      openedLinks.push((e as CustomEvent<BrowserOpenDetail>).detail);
    };
    window.addEventListener(BROWSER_OPEN_EVENT, onBrowserOpen);

    try {
      mount(<AccountMenu account={{ name: 'Alice', plan: 'Pro' }} />);
      await flush();

      // 1. 保险箱条目发起授权（指定 work profile 和 login 目标）
      act(() => startAccountAuth('work', 'login'));
      await flush();
      expect(document.querySelector('.ui-dialog__title')?.textContent).toBe('添加账号');

      // 2. 切到 Codex 目标，profile 应沿用 work
      const codexTab = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
        .find((b) => b.textContent?.includes('Codex'))!;
      click(codexTab);
      await flush();
      expect(document.querySelector('.ui-dialog__title')?.textContent).toBe('添加 Codex 账号');

      // 3. 点击「打开浏览器登录」进入 waiting 态，显示 LoginLinkActions
      click(findButton('打开浏览器登录')!);
      await flush();

      // 4. 点击「一键授权」应带着 profile: 'work' 打开内置浏览器
      click(findButton('一键授权')!);
      await flush();
      expect(openedLinks).toEqual([{ url: waiting.url, profile: 'work' }]);

      // 5. 轮询完成登录 -> 记住绑定 codex:cx-new -> work
      await act(async () => { vi.advanceTimersByTime(1100); });
      await flush();
      expect(getAccountAuthProfile('codex', 'cx-new')).toBe('work');
      mock.push();

      // 关闭完成对话框（Dialog.leave 退场动画依赖定时器）
      click(findButton('完成')!);
      await act(async () => { vi.advanceTimersByTime(500); });
      await flush();

      // 6. 账号登录失效后，打开管理账号 -> 对 cx-new 点「重新登录」-> 预选 work
      codexList[0] = { ...codexList[0]!, loggedIn: false };
      mock.push();
      click(host!.querySelector('button[aria-label="账户菜单"]')!);
      await flush();
      click(findButton('管理账号')!);
      await flush();
      const row = managerRowOf('Codex', '工作 Codex')!;
      const reloginBtn = Array.from(row.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent?.includes('重新登录'));
      if (reloginBtn) {
        click(reloginBtn);
        await flush();
      } else {
        await rowAct(row, '重新登录');
        await flush();
      }

      // 开始重新登录，点击一键授权验证预选的身份仍是 work
      pollCount = 0;
      const reloginWaiting: AccountLogin = {
        loginId: 'l-codex-relogin',
        status: 'waiting',
        method: 'chatgpt',
        url: 'https://auth.openai.com/authorize?state=2',
        accountId: 'cx-new',
        error: null,
      };
      current = reloginWaiting;

      click(findButton('打开浏览器登录')!);
      await flush();
      openedLinks.length = 0;
      click(findButton('一键授权')!);
      await flush();
      expect(openedLinks).toEqual([{ url: reloginWaiting.url, profile: 'work' }]);
      expect(mock.urls().filter(url => url === '/api/accounts/snapshot')).toHaveLength(1);
      expect(mock.urls().filter(url => url === '/api/codex-accounts/login?accountDelta=1')).toHaveLength(2);
      expect(mock.urls()).not.toContain('/api/codex-accounts');
    } finally {
      window.removeEventListener(BROWSER_OPEN_EVENT, onBrowserOpen);
    }
  });

  it('取消授权不记忆新绑定，也不覆盖原有绑定', async () => {
    // 预设旧绑定 claude:acc-1 -> work
    saveAccountAuthProfile('claude', 'acc-1', 'work');

    const waiting: AccountLogin = {
      loginId: 'l-claude-1',
      status: 'waiting',
      url: 'https://claude.ai/oauth/authorize?state=1',
      accountId: null,
      error: null,
    };

    stubApi(baseRoutes({
      'POST /api/accounts/login': waiting,
      'GET /api/accounts/login/l-claude-1': waiting,
      'POST /api/accounts/login/l-claude-1/cancel': { ok: true },
    }));

    const onBrowserOpen = (e: Event) => e.preventDefault();
    window.addEventListener(BROWSER_OPEN_EVENT, onBrowserOpen);

    try {
      mount(<AccountMenu account={{ name: 'Alice', plan: 'Pro' }} />);
      await flush();

      // 新账号授权：点了「一键授权」但取消登录 -> 不应写入任何新绑定
      act(() => startAccountAuth('personal', 'login'));
      await flush();
      const startBtn = findButton('打开浏览器登录');
      expect(startBtn).toBeDefined();
      click(startBtn!);
      await flush();
      const authBtn = findButton('一键授权');
      expect(authBtn, `dialog: ${document.querySelector('.ui-dialog')?.textContent}`).toBeDefined();
      click(authBtn!);
      await flush();

      // 点击「取消登录」并在确认框中放弃登录
      click(findButton('取消登录')!);
      await flush();
      const abandon = findButton('放弃登录') ?? findButton('确认放弃');
      if (abandon) {
        click(abandon);
        await flush();
      }

      // 存储中只有原本的 claude:acc-1 -> work，没有多出任何新记录
      const raw = JSON.parse(localStorage.getItem(AUTH_PROFILES_STORAGE_KEY) || '{}') as Record<string, string>;
      expect(raw).toEqual({ 'claude:acc-1': 'work' });
    } finally {
      window.removeEventListener(BROWSER_OPEN_EVENT, onBrowserOpen);
    }
  });

  it('未通过内置浏览器打开（仅系统浏览器/API Key 完成）时不写入绑定', async () => {
    vi.useFakeTimers();
    const waiting: AccountLogin = {
      loginId: 'l-claude-ext',
      status: 'waiting',
      url: 'https://claude.ai/oauth/authorize?state=ext',
      accountId: null,
      error: null,
    };
    const done: AccountLogin = {
      ...waiting,
      status: 'done',
      accountId: 'acc-ext',
    };

    stubApi(baseRoutes({
      'POST /api/accounts/login': waiting,
      'GET /api/accounts/login/l-claude-ext': done,
    }));

    mount(<AccountMenu account={{ name: 'Alice', plan: 'Pro' }} />);
    await flush();

    act(() => startAccountAuth('work', 'login'));
    await flush();
    click(findButton('打开浏览器登录')!);
    await flush();

    // 不点「一键授权」，直接等轮询完成
    await act(async () => { vi.advanceTimersByTime(1100); });
    await flush();
    expect(getAccountAuthProfile('claude', 'acc-ext')).toBeNull();
  });

  it('startAccountAuth 支持路由到全部 7 个官方授权入口', async () => {
    const mock = stubApi(baseRoutes({
      'GET /api/kiro?loginOnly=1': { enabled: true, installed: true, job: null, imports: { kiroIde: false, kiroCli: false }, login: null },
    }));
    mount(<AccountMenu account={{ name: 'Alice', plan: 'Pro' }} />);
    await flush();

    const cases: [AccountAuthKind, string][] = [
      ['login', '添加账号'],
      ['agy', '添加 Antigravity 账号'],
      ['codex', '添加 Codex 账号'],
      ['codebuddy', '添加 CodeBuddy 账号'],
      ['kiro', '添加 Kiro 账号'],
      ['pi', '添加 Pi 账号'],
      ['dsh', '添加 DeepSeek 账号'],
    ];
    for (const [kind, expectedTitle] of cases) {
      const before = mock.urls().length;
      act(() => startAccountAuth('work', kind));
      await flush();
      expect(document.querySelector('.ui-dialog__title')?.textContent).toBe(expectedTitle);
      if (kind === 'kiro') {
        expect(document.querySelector('[aria-label="Kiro 登录方式"]')).not.toBeNull();
        expect(mock.urls().slice(before)).toEqual(['/api/kiro?loginOnly=1']);
      } else {
        expect(mock.urls().slice(before).filter(url => /^\/api\/(kiro|components)/.test(url))).toEqual([]);
      }
    }
  });

  it('authRequest prop 驱动懒加载首帧挂载后直接打开指定 kind 和 profile 授权弹窗', async () => {
    stubApi(baseRoutes());
    mount(<AccountMenu account={{ name: 'Alice', plan: 'Pro' }} authRequest={{ profile: 'work', kind: 'codex', seq: 1 }} />);
    await flush();
    expect(document.querySelector('.ui-dialog__title')?.textContent).toBe('添加 Codex 账号');
  });
});
