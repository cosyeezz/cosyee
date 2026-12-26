// @vitest-environment jsdom
import { MenuWithHost } from './ManageHost.testUtils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountEntry, AccountList, AccountLogin, ComponentList, ComponentStatus, KiroBalance, KiroLoginStatus } from '@cosyee/shared';
import { accountPage } from './AccountMenu';
import { managerRowOf, managerSection, menuLabelsOf, rowAct } from './managerTestUtils';
vi.mock('../../core/manageClient', async () => ({ createManageClient: (await import('../../dev/manage/mock')).createMockManageClient }));


/** 路由表不区分 refresh=1 / cached=1 / turn=1：找不到精确匹配时去掉这几个参数再找 */
const routeKey = (key: string) => {
  if (key.startsWith('GET /api/kiro?') || key.startsWith('GET /api/components?')) return key;
  const [path, qs] = key.split('?');
  if (!qs) return key;
  const p = new URLSearchParams(qs);
  for (const k of ['refresh', 'cached', 'turn']) p.delete(k);
  const rest = p.toString();
  return rest ? `${path}?${rest}` : path;
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
function mount(el: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(el));
}
const flush = async () => {
  for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
};
const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
const press = (el: EventTarget, key: string) => act(() => {
  el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
});
const type = (el: HTMLInputElement, v: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
});
const dlgBtn = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent?.trim() === text);
const radioByText = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((b) => b.textContent?.includes(text));

interface Call { method: string; url: string; body: unknown }
let calls: Call[];
let routes: Record<string, (body: unknown) => { status?: number; body: unknown }>;

const loginOnly = 'GET /api/kiro?loginOnly=1';
const scopeKiro = 'GET /api/components?scope=kiro';
const install = 'POST /api/components/kiro/update';
const requests = () => calls.map(c => `${c.method} ${c.url}`);
const kiroForm = (over?: Partial<Extract<KiroLoginStatus, { login: null }>>): KiroLoginStatus => ({
  enabled: true, installed: true, job: null, imports: { kiroIde: true, kiroCli: true }, login: null, ...over,
});

/** /api/components 里的 kiro.rs 一项；默认已安装、服务在跑 */
const kiroComp = (over?: Partial<ComponentStatus>): ComponentStatus => ({
  id: 'kiro', name: 'kiro.rs', installed: true, custom: false, version: '0.9.8', latest: '0.9.8', updateAvailable: false,
  checkedAt: null, checkError: null, autoUpdate: true, busy: 0, pending: false, updatedBy: 'server', installable: true, job: null,
  service: { state: 'ready', error: null, enabled: true, outdated: false, port: 21395, accounts: { total: 0, usable: 0 } },
  ...over,
});
const compsOf = (c: ComponentStatus): { body: ComponentList } => ({ body: { list: [c,
  kiroComp({ id: 'kirocli', name: 'Kiro CLI', service: undefined, version: '1.2.3' }),
] } });
const notInstalled = (job: ComponentStatus['job'] = null) => kiroComp({ installed: false, version: null, job, service: undefined });

const acctEntry = (over: Partial<AccountEntry>): AccountEntry => ({
  id: 'default', label: '', name: 'cosyeey', plan: 'Pro', loggedIn: true, active: true, isDefault: true, ...over,
});

beforeEach(() => {
  localStorage.clear();
  calls = [];
  routes = {};
  vi.spyOn(accountPage, 'reload').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    const fallback = { status: 404, body: { error: 'not found' } };
    const wrapped = method === 'POST' && url.endsWith('?accountDelta=1');
    const key = `${method} ${wrapped ? url.split('?')[0] : url}`;
    const r = (routes[key] ?? routes[routeKey(key)])?.(body) ?? fallback;
    const result = wrapped && (r.status ?? 200) < 400 ? { value: r.body, revision: 1, delta: null } : r.body;
    return new Response(JSON.stringify(result), { status: r.status ?? 200 });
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

import { menuFetch } from './accountMenuFixture';

describe('AccountMenu Kiro 集成', () => {
  const inspectEngines = async () => {
    const section = managerSection('Kiro')!;
    await flush();
    expect(requests()).toEqual(['GET /api/vault/status', 'GET /api/accounts/snapshot']);
    click(btnIn(section, '查看 kiro.rs / Kiro CLI 状态')!);
    await flush();
    expect(requests().slice(2)).toEqual([scopeKiro]);
    expect(section.querySelectorAll('.cz-kiro-eng')).toHaveLength(2);
    expect(section.textContent).toContain('Kiro CLI 1.2.3');
  };
  const openManager = async () => {
    vi.stubGlobal('fetch', vi.fn(menuFetch(() => routes, calls)));
    mount(<MenuWithHost account={{ name: 'cosyeey', plan: 'Pro' }} />);
    click(document.querySelector('[aria-label="账户菜单"]')!);
    await flush();
  };
  /** 弹层额度看板里的一行 */
  const pickOf = (name: string) => [...document.querySelectorAll<HTMLElement>('.cz-acct-menu .cz-qb-row')]
    .find((b) => b.querySelector('.cz-qb-name')?.textContent === name);
  const manager = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="管理账号"]');
  /** Kiro 账号在管理面板的「API」服务商里 */
  const cardOf = (name: string) => managerRowOf('Kiro', name);
  const btnIn = (el: Element | null | undefined, text: string) =>
    [...(el?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((b) => b.textContent === text);
  /** 叠在管理面板上的登录对话框 */
  const topDlg = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"]')]
    .filter((d) => d.getAttribute('aria-label') !== '管理账号' && !d.classList.contains('cz-sidebar__confirm'))
    .at(-1) ?? null;

  it('弹层 Kiro 行只显示月度额度；管理面板卡片显示额度、凭据状态、重新登录，面板里一行 kiro.rs 状态', async () => {
    vi.useFakeTimers();
    const base = new Date(2026, 10, 24, 10, 0).getTime();
    vi.setSystemTime(base);
    const kiroOk = acctEntry({
      id: 'k1', label: 'Kiro 主号', name: 'Kiro 主号', plan: null, loggedIn: true, active: false, isDefault: false,
      subscribedAt: base, loginExpiresAt: base + 86400_000,
      kiro: { method: 'builderId', proxy: 'ready', error: null, credential: 'ok' },
    });
    const kiroFail = acctEntry({
      id: 'k2', label: 'Kiro 异常', name: 'Kiro 异常', plan: null, loggedIn: true, active: false, isDefault: false,
      kiro: { method: 'apiKey', proxy: 'ready', error: null, credential: 'quota', credentialReason: 'QuotaExceeded' },
    });
    routes = {
      'GET /api/accounts': () => ({ body: { list: [acctEntry({}), kiroOk, kiroFail], login: null } satisfies AccountList }),
      'GET /api/usage?account=default': () => ({ body: { at: base, limits: [] } }),
      'GET /api/kiro/balance?account=k1': () => ({
        body: { subscription: 'Kiro Pro', used: 120, limit: 500, resetsAt: base + 2 * 3_600_000 } satisfies KiroBalance,
      }),
      'GET /api/kiro/balance?account=k2': () => ({ status: 500, body: { error: 'boom' } }),
      [loginOnly]: () => ({ body: kiroForm() }),
      [scopeKiro]: () => compsOf(kiroComp({
        version: '0.9.9',
        service: { state: 'ready', error: null, enabled: true, outdated: false, port: 21395, accounts: { total: 2, usable: 1 } },
      })),
    };
    try {
      await openManager();

      // Claude 用量和 Kiro 余额来自唯一的共享快照。
      expect(calls.map(c => c.url)).toEqual(['/api/vault/status', '/api/accounts/snapshot']);

      // 弹层：Kiro 行没有套餐标签，一条「本月」进度条，右侧大数字是剩余百分比（500 里用了 120 → 76%）
      const pick = pickOf('Kiro 主号')!;
      expect(pick.querySelector('.cz-qb-plan')).toBeNull();
      expect(pick.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('76');
      expect(pick.querySelector('.cz-qb-pct')?.textContent).toBe('76%');
      // 看板不再写「额度用完」标签；读不到额度的 Kiro 行显示淡色「查询失败」
      expect(pickOf('Kiro 异常')!.querySelector('.cz-qb-issue')?.textContent).toBe('查询失败');
      expect(pickOf('Kiro 异常')!.textContent).not.toContain('额度用完');
      expect(document.querySelector('.cz-kiro-eng')).toBeNull();

    } finally {
      vi.useRealTimers();
    }
  });

  it('管理面板：手动停止时 kiro.rs 一行显示「已手动停止」，没装时只有「安装」', async () => {
    const kiroAcc = acctEntry({
      id: 'k1', label: 'Kiro 主号', name: 'Kiro 主号', plan: null, loggedIn: true, active: false, isDefault: false,
      kiro: { method: 'builderId', proxy: 'stopped', error: null, credential: 'unknown' },
    });
    const comp = kiroComp({
      service: { state: 'stopped', error: null, enabled: false, outdated: true, port: null, accounts: { total: 1, usable: 0 } },
    });
    routes = {
      'GET /api/accounts': () => ({ body: { list: [acctEntry({}), kiroAcc], login: null } satisfies AccountList }),
      'GET /api/usage?account=default': () => ({ body: { at: 1, limits: [] } }),
      'GET /api/kiro/balance?account=k1': () => ({ status: 500, body: { error: 'stopped' } }),
      [loginOnly]: () => ({ body: kiroForm({ enabled: false }) }),
      [scopeKiro]: () => compsOf(comp),
    };
    await openManager();
    click(btnIn(document.querySelector('.cz-acct-menu'), '管理账号')!);
    await flush();

    await inspectEngines();
    const eng = managerSection('Kiro')!.querySelector('.cz-kiro-eng')!;
    expect(eng.textContent).toContain('已手动停止');
    expect(eng.textContent).toContain('重启后用新版');
    expect(eng.querySelectorAll('button').length).toBe(0);
  });

  it('管理面板：检查拿到全组件列表时拒绝展示和安装，仅点击重试后重新读取限定范围', async () => {
    routes = {
      'GET /api/accounts': () => ({ body: { list: [acctEntry({})], login: null } }),
      [scopeKiro]: () => ({ body: { list: [notInstalled(), kiroComp({ id: 'server' })] } }),
    };
    await openManager();
    click(btnIn(document.querySelector('.cz-acct-menu'), '管理账号')!);
    await flush();
    const section = managerSection('Kiro')!;
    click(btnIn(section, '查看 kiro.rs / Kiro CLI 状态')!);
    await flush();
    expect(section.querySelector('.cz-kiro-eng')).toBeNull();
    expect(btnIn(section, '安装')).toBeUndefined();
    expect(requests().slice(2)).toEqual([scopeKiro]);
    routes[scopeKiro] = () => compsOf(kiroComp());
    click(btnIn(section, '读取失败，重试')!);
    await flush();
    expect(section.querySelectorAll('.cz-kiro-eng')).toHaveLength(2);
    expect(requests().slice(2)).toEqual([scopeKiro, scopeKiro]);
  });

  it('管理面板：kiro.rs 没装时只显示「安装」，点了走组件安装接口', async () => {
    const kiroAcc = acctEntry({
      id: 'k1', label: 'Kiro 主号', name: 'Kiro 主号', plan: null, loggedIn: true, active: false, isDefault: false,
      kiro: { method: 'builderId', proxy: 'stopped', error: null, credential: 'unknown' },
    });
    routes = {
      'GET /api/accounts': () => ({ body: { list: [acctEntry({}), kiroAcc], login: null } satisfies AccountList }),
      'GET /api/usage?account=default': () => ({ body: { at: 1, limits: [] } }),
      'GET /api/kiro/balance?account=k1': () => ({ status: 500, body: { error: 'stopped' } }),
      [scopeKiro]: () => compsOf(notInstalled()),
      [install]: () => ({ body: notInstalled({ kind: 'install', state: 'running', error: null }) }),
    };
    await openManager();
    click(btnIn(document.querySelector('.cz-acct-menu'), '管理账号')!);
    await flush();
    await inspectEngines();
    const eng = managerSection('Kiro')!.querySelector('.cz-kiro-eng')!;
    expect(eng.textContent).toContain('未安装');
    vi.useFakeTimers();
    try {
      click(btnIn(eng, '安装')!);
      await flush();
      expect(calls.some((c) => c.method === 'POST' && c.url === '/api/components/kiro/update')).toBe(true);
      expect(eng.textContent).toContain('正在安装');
      routes[scopeKiro] = () => compsOf(kiroComp());
      await act(async () => { vi.advanceTimersByTime(1000); });
      await flush();
      expect(eng.textContent).toContain('运行中');
      await act(async () => { vi.advanceTimersByTime(3000); });
      expect(requests().slice(2)).toEqual([scopeKiro, install, scopeKiro]);
    } finally {
      vi.useRealTimers();
    }
  });
});
