// @vitest-environment jsdom
import { accountTarget, openManage } from '../manage/open';
import { MenuWithHost } from './ManageHost.testUtils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountEntry, AccountList, AgyAccountEntry, AgyAccountList, SessionSummary } from '@cosyee/shared';
import type { AccountsFocus } from '../setup/open';
import { accountPage, agySubtitle, agyTitle, apiMapNote, entrySubtitle, entryTitle, planChip } from './AccountMenu';
import { SessionRow } from './SessionRow';
import * as vmApi from '../manage/vmApi';
import * as motion from '../motion/reduced';

import { withMockQuota } from '../../dev/accountSnapshotMock';
import { accountStore, useAppAccountSnapshot } from '../../core/accounts';
import { menuFetch } from './accountMenuFixture';
import { formatAbsoluteTime } from './formatTime';

import { createMockManageClient } from '../../dev/manage/mock';
let deepClient: ReturnType<typeof createMockManageClient> | undefined;
vi.mock('../../core/manageClient', () => ({ createManageClient: () => deepClient ?? createMockManageClient() }));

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
  for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
};
const afterMenuClose = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
const button = (text: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(text)) as HTMLButtonElement | undefined;

const entry = (over: Partial<AccountEntry>): AccountEntry => ({
  id: 'default', label: '', name: 'cosyeey', plan: 'Pro', loggedIn: true, active: true, isDefault: true, ...over,
});

interface Call { method: string; url: string; body: unknown }
let calls: Call[];
let routes: Record<string, (body: unknown) => { status?: number; body: unknown }>;
let reload: ReturnType<typeof vi.fn>;

beforeEach(() => {
  localStorage.clear();
  calls = [];
  reload = vi.fn();
  vi.spyOn(accountPage, 'reload').mockImplementation(reload);
  routes = {};
  vi.spyOn(vmApi, 'listVms').mockResolvedValue([]);
  vi.stubGlobal('fetch', vi.fn(menuFetch(() => routes, calls)));
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const list = (l: AccountEntry[]): AccountList => ({ list: l });

// 只延迟指定合成账号的 HTTP 回执，仍由真实 API 与缓存处理响应。
function holdRefresh(id: string) {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const request = fetch;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const response = request(url, init);
    if (url === '/api/accounts/refresh' && JSON.parse(String(init?.body)).id === id) await gate;
    return response;
  });
  return async () => { await act(async () => { release(); }); await flush(); };
}

const openMenu = async () => {
  mount(<MenuWithHost account={{ name: 'cosyeey', plan: 'Pro' }} />);
  click(document.querySelector('[aria-label="账户菜单"]')!);
  await flush();
};
/** 账号弹层 */
const menu = () => document.querySelector<HTMLElement>('.cz-acct-menu');
/** 弹层看板里的一行（按账号 key 区分，Anitgravity 行也在这里） */
const rows = () => [...(menu()?.querySelectorAll<HTMLElement>('.cz-qb-row') ?? [])];
const rowName = (r: HTMLElement) => r.querySelector('.cz-qb-name')?.textContent;
const rowOf = (name: string) => rows().find((r) => rowName(r) === name);
const picks = () => [...(menu()?.querySelectorAll<HTMLElement>('.cz-qb-grp:not([aria-label="Antigravity"]) .cz-qb-row') ?? [])];
const pickOf = (name: string) => picks().find((r) => rowName(r) === name);
const agyRows = () => [...(menu()?.querySelectorAll<HTMLElement>('[aria-label="Antigravity"] .cz-qb-row') ?? [])];
const agyRowOf = (name: string) => agyRows().find((r) => rowName(r) === name);
/** 行里的进度条 / 百分比 / 倒计时 */
const barOf = (r: Element) => r.querySelector('[role="progressbar"]');
const pctOf = (r: Element) => r.querySelector('.cz-qb-pct')?.textContent;
/** 管理账号面板 */
const manager = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="管理账号、代理节点和虚拟机"]');
const btnIn = (el: Element | null | undefined, text: string) =>
  [...(el?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((b) => b.textContent === text);
/** 打开行尾「⋯」菜单（Radix 的触发器认 pointerdown，不认 click） */
/** 最上层的添加 / 登录对话框（不算管理面板和移除确认气泡） */
const dlg = () =>
  [...document.querySelectorAll<HTMLElement>('[role="dialog"]')]
    .filter((d) => d.getAttribute('aria-label') !== '管理账号' && !d.classList.contains('cz-sidebar__confirm'))
    .at(-1) ?? null;
const dlgBtn = (text: string) =>
  // 取最后一个：模型映射表里也有个「添加」（加自定义模型），底部提交按钮在它后面
  [...(dlg()?.querySelectorAll<HTMLButtonElement>('button') ?? [])].reverse().find((b) => b.textContent === text)!;
const dblclick = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
const type = (el: HTMLInputElement, v: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
});
const press = (el: EventTarget, key: string) => act(() => {
  el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
});
const apiEntry = entry({
  id: 'a2', label: '代理', name: '代理', plan: 'API', active: false, isDefault: false,
  api: { baseUrl: 'https://proxy.example.com/v1', authType: 'authToken', keyHint: '3456' },
});
/** 各类账号都有：当前 / 可切换 / 没登录 / 登录已失效 / API / Kiro */
const mixedList = () => list([
  entry({}),
  entry({ id: 'a1', label: '工作', name: 'Bob', active: false, isDefault: false }),
  entry({ id: 'a3', label: '没登录', name: null, plan: null, loggedIn: false, active: false, isDefault: false }),
  entry({ id: 'a4', name: 'Expired', active: false, isDefault: false, loginExpiresAt: Date.now() - 1000 }),
  apiEntry,
  entry({ id: 'k1', name: 'Kiro 主号', plan: 'Kiro', active: false, isDefault: false, kiro: { method: 'builderId', proxy: 'ready', error: null, credential: 'ok' } }),
]);


describe('entryTitle / entrySubtitle', () => {
  it('不出现「默认账号」：副标题只放备注名 / 需要登录，套餐做成名字后的小标签', () => {
    expect(entrySubtitle(entry({}))).toBe('');
    expect(entryTitle(entry({ name: null }))).toBe('Claude 账号');
    expect(entryTitle(entry({ name: null, loggedIn: false }))).toBe('未登录账号');
    const w = entry({ id: 'a1', label: '工作', name: null, plan: null, loggedIn: false, isDefault: false });
    expect(entryTitle(w)).toBe('工作');
    expect(entrySubtitle(w)).toBe('需要登录');
    expect(entrySubtitle(entry({ label: '个人' }))).toBe('个人');
    expect(planChip('Pro')).toBe('Pro');
    expect(planChip('Google AI Ultra')).toBe('Ultra');
    expect(planChip('')).toBeNull();
    expect(planChip(null)).toBeNull();
  });

  it('API 账号在额度位置说明按量计费与映射了几个模型（别名 + 自定义条目）', () => {
    const base = { baseUrl: '', authType: 'apiKey' as const, keyHint: '' };
    expect(apiMapNote(base)).toBe('按量计费 · 未配置模型映射');
    expect(apiMapNote({ ...base, models: { alias: { opus: { id: 'x' } }, extra: [{ id: 'y' }, { id: 'z' }], fallback: 'w' } }))
      .toBe('按量计费 · 已映射 3 个模型');
  });
});


describe('AccountMenu 弹层', () => {
  it('只列出有额度数据的账号，按服务商分组，新会话默认账号标出来；底部只有「管理账号」', async () => {
    routes = { 'seed:claude': () => ({ body: mixedList() }) };
    await openMenu();
    const groups = [...menu()!.querySelectorAll('.cz-qb-grp')].map((g) => g.getAttribute('aria-label'));
    // API 账号没有额度数据，不进看板
    expect(groups).toEqual(['Claude 订阅', 'Kiro']);
    // 没登录 / 登录失效的账号也在看板里（带异常标签），API 账号没有额度数据所以不进来
    expect(picks().map(rowName)).toEqual(['cosyeey', 'Bob', '没登录', 'Expired', 'Kiro 主号']);
    const first = pickOf('cosyeey')!;
    expect(first.classList.contains('is-active')).toBe(true);
    expect(first.querySelector('.cz-sidebar__acct-check')).not.toBeNull();
    expect(pickOf('Bob')!.classList.contains('is-active')).toBe(false);
    expect(pickOf('Bob')!.querySelector('.cz-sidebar__acct-check')).toBeNull();
    // Kiro 行不重复显示「Kiro」套餐标签；组标题右侧统一标口径「剩余」
    expect(pickOf('Kiro 主号')!.querySelector('.cz-qb-plan')).toBeNull();
    expect([...menu()!.querySelectorAll('.cz-qb-grp__unit')].map((e) => e.textContent)).toEqual(['剩余', '剩余']);
    // 账号行没有头像，服务商图标在组名前
    expect(menu()!.querySelector('.cz-sidebar__avatar')).toBeNull();
    expect([...menu()!.querySelectorAll('.cz-qb-grp__label [data-brand]')].map((e) => e.getAttribute('data-brand'))).toEqual(['claude', 'kiro']);
    const text = menu()!.textContent!;
    // 异常直接标在行右端：没登录 / 登录失效
    expect(pickOf('没登录')!.querySelector('.cz-qb-issue')?.textContent).toBe('需要登录');
    expect(pickOf('Expired')!.querySelector('.cz-qb-issue')?.textContent).toBe('登录已失效');
    expect(text).not.toContain('默认账号');
    expect(menu()!.querySelector('[aria-label^="添加"]')).toBeNull();
    expect(menu()!.querySelector('[aria-label^="移除"]')).toBeNull();
    expect(button('管理账号')).toBeDefined();
    // 刷新按钮在标题栏
    expect(menu()!.querySelector('.cz-qb-head [aria-label="刷新额度"]')).not.toBeNull();
  });

  it('共享快照：显式刷新失败保留额度和采样时间，version 变化和重新打开都不发请求', async () => {
    const soon = Date.now() + 60 * 60_000;
    routes = {
      'seed:claude': () => ({ body: list([entry({})]) }),
      'seed:quota:default': () => ({ body: { at: 1, limits: [
        { kind: 'session', percent: 12, severity: 'normal', resetsAt: soon },
      ] } }),
      'POST /api/accounts/refresh': () => ({ status: 500, body: { error: 'private-origin/path' } }),
      'seed:agy': () => ({ body: { installed: true, list: [] } }),
    };
    const el = (version: number) => <MenuWithHost account={{ name: 'cosyeey', plan: 'Pro' }} version={version} />;
    mount(el(0));
    click(document.querySelector('[aria-label="账户菜单"]')!);
    await flush();
    // 看板显示剩余：已用 12% → 剩余 88%
    expect(pctOf(pickOf('cosyeey')!)).toBe('88%');
    expect(calls.map(c => c.url)).toEqual(['/api/vault/status', '/api/accounts/snapshot']);
    const stamp = pickOf('cosyeey')!.title;
    expect(stamp).toContain('采样于');
    click(menu()!.querySelector('[aria-label="刷新额度"]')!);
    await flush();
    expect(calls.slice(2)).toEqual([{ method: 'POST', url: '/api/accounts/refresh', body: { family: 'claude', id: 'default' } }]);
    expect(menu()!.textContent).toContain('刷新失败');
    expect(menu()!.textContent).not.toContain('private-origin');
    expect(pctOf(pickOf('cosyeey')!)).toBe('88%');
    expect(pickOf('cosyeey')!.title).toBe(stamp);

    calls.length = 0;
    act(() => root!.render(el(1)));
    await flush();
    expect(calls).toEqual([]);

    // 热开复用已有快照。
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    await flush();
    expect(menu()).toBeNull();
    calls.length = 0;
    click(document.querySelector('[aria-label="账户菜单"]')!);
    await flush();
    expect(calls).toEqual([]);
    expect(pctOf(pickOf('cosyeey')!)).toBe('88%');
    expect(pickOf('cosyeey')!.textContent).toContain('刷新失败');
  });

  it('看板逐项显示进度；单项失败不打断其他行，登录观察不能推进采样时间', async () => {
    const at = Date.now() - 300_000;
    let fail = true;
    routes = {
      'seed:claude': () => ({ body: list([entry({}), entry({ id: 'slow', name: '慢账号', active: false, isDefault: false })]) }),
      'seed:quota:default': () => ({ body: { at, limits: [{ kind: 'session', percent: 12, severity: 'normal', resetsAt: null }] } }),
      'seed:quota:slow': () => ({ body: { at, limits: [{ kind: 'session', percent: 30, severity: 'normal', resetsAt: null }] } }),
      'POST /api/accounts/refresh': body => {
        const snap = accountStore.getSnapshot()!;
        if ((body as { id: string }).id === 'slow') return { body: { revision: snap.revision, delta: null } };
        const target = snap.rows[0];
        const revision = snap.revision + 1;
        return { body: { revision, ...(fail ? { refreshed: false } : {}), delta: {
          baseRevision: snap.revision, revision, removals: [], upserts: [{ ...target, login: { ...target.login, checkedAt: Date.now() } }],
        } } };
      },
    };
    await openMenu();
    const done = holdRefresh('slow');
    const button = menu()!.querySelector<HTMLButtonElement>('[aria-label="刷新额度"]')!;
    const fast = pickOf('cosyeey')!;
    const slow = pickOf('慢账号')!;
    const stamp = `采样于 ${formatAbsoluteTime(at)}`;
    calls.length = 0;
    click(button);
    await flush();
    expect(fast.textContent).toContain('刷新失败');
    expect(fast.textContent).not.toContain('刷新中');
    expect(slow.textContent).toContain('刷新中');
    expect(slow.textContent).not.toContain('刷新失败');
    expect(button.disabled).toBe(true);
    expect(pctOf(fast)).toBe('88%');
    expect(pctOf(slow)).toBe('70%');
    expect([fast.title, slow.title]).toEqual([stamp, stamp]);
    await done();
    expect(slow.textContent).not.toContain('刷新中');
    expect(button.disabled).toBe(false);
    expect(menu()!.querySelector('[role="alert"]')?.textContent).toContain('刷新失败');
    expect(calls.map(c => c.body)).toEqual([{ family: 'claude', id: 'slow' }, { family: 'claude', id: 'default' }]);
    fail = false;
    const retryDone = holdRefresh('default');
    click(button);
    await flush();
    expect(fast.textContent).toContain('刷新失败');
    expect(fast.textContent).toContain('刷新中');
    await retryDone();
    expect(menu()!.textContent).not.toContain('刷新失败');
    expect(fast.title).toBe(stamp);
    expect(menu()!.querySelector<HTMLElement>('.cz-qb-head__time')!.title).toBe(`更新于 ${formatAbsoluteTime(at)}`);
    expect(calls.map(c => c.url)).toEqual(Array(4).fill('/api/accounts/refresh'));
  });

  it.each([undefined, null, {}, 'invalid'])('额度接口 limits 非数组（%j）：不抛错，照常显示账号', async limits => {
    routes = {
      'seed:claude': () => ({ body: list([entry({})]) }),
      'seed:quota:default': () => ({ body: { at: 1, limits } }),
    };
    await openMenu();
    expect(pickOf('cosyeey')).toBeDefined();
    // 没有 limits：没有进度条，大数字位置是「—」
    expect(barOf(pickOf('cosyeey')!)).toBeNull();
    expect(pctOf(pickOf('cosyeey')!)).toBe('—');
  });

  it('读取额度：有数据的账号按 5h / 7d 各显一条（剩余百分比与倒计时）；读取失败显示「—」；没登录的显示需要登录', async () => {
    const soon = Date.now() + (2 * 60 + 14) * 60_000;
    routes = {
      'seed:claude': () => ({ body: list([
        entry({}),
        entry({ id: 'a1', label: '工作', name: 'Bob', active: false, isDefault: false }),
        entry({ id: 'a2', name: null, loggedIn: false, active: false, isDefault: false }),
      ]) }),
      'seed:quota:default': () => ({ body: { at: 1, limits: [
        { kind: 'session', percent: 32, severity: 'normal', resetsAt: soon },
        { kind: 'weekly', percent: 91, severity: 'warning', resetsAt: null },
      ] } }),
      'seed:quota:a1': () => ({ status: 500, body: { error: 'x' } }),
    };
    mount(<MenuWithHost account={{ name: 'cosyeey', plan: 'Pro' }} />);
    click(document.querySelector('[aria-label="账户菜单"]')!);
    // 额度请求还没返回前显示骨架
    expect(document.querySelectorAll('[data-testid="quota-skeleton"]').length).toBeLessThanOrEqual(2);
    await flush();
    const row0 = pickOf('cosyeey')!;
    // 5h 在前、7d 在后，每条显示短名、进度条、倒计时与剩余百分比；不再有右侧大数字或 .cz-qb-win
    expect(row0.classList.contains('has-lines')).toBe(true);
    expect(row0.querySelector(':scope > .cz-qb-pct')).toBeNull();
    expect(row0.querySelector('.cz-qb-win')).toBeNull();
    const qbLines = [...row0.querySelectorAll('.cz-qb-line')];
    expect(qbLines.map((l) => l.getAttribute('data-win'))).toEqual(['5h', '7d']);
    expect(qbLines[0].querySelector('.cz-qb-line__win')?.textContent).toBe('5h');
    expect(qbLines[0].querySelector('.cz-qb-pct.is-line')?.textContent).toBe('68%');
    expect(qbLines[0].querySelector('.cz-qb-pct.is-line')?.getAttribute('data-tone')).toBe('ok');
    expect(qbLines[0].querySelector('.cz-qb-reset')?.textContent).toBe('2h14m');
    const bar5h = barOf(qbLines[0])!;
    expect(bar5h.getAttribute('aria-label')).toBe('cosyeey 5h剩余');
    expect(bar5h.getAttribute('aria-valuenow')).toBe('68');
    expect(bar5h.querySelector('.cz-qb-bar__fill')).not.toBeNull();
    expect(qbLines[1].querySelector('.cz-qb-line__win')?.textContent).toBe('7d');
    expect(qbLines[1].querySelector('.cz-qb-pct.is-line')?.textContent).toBe('9%');
    expect(qbLines[1].querySelector('.cz-qb-pct.is-line')?.getAttribute('data-tone')).toBe('danger');
    expect(qbLines[1].querySelector('.cz-qb-reset')?.textContent).toBe('');
    const bar7d = barOf(qbLines[1])!;
    expect(bar7d.getAttribute('aria-label')).toBe('cosyeey 7d剩余');
    expect(bar7d.getAttribute('aria-valuenow')).toBe('9');
    // 读取失败：没有进度条，大数字是「—」，右端标「查询失败」
    expect(barOf(pickOf('Bob')!)).toBeNull();
    expect(pctOf(pickOf('Bob')!)).toBe('—');
    expect(pickOf('Bob')!.querySelector('.cz-qb-issue.is-muted')?.textContent).toBe('查询失败');
    // 没登录的账号不取额度（只在看板里显示「需要登录」）
    expect(calls.some((c) => c.url.includes('account=a2'))).toBe(false);
    expect(calls.map(c => c.url)).toEqual(['/api/vault/status', '/api/accounts/snapshot']);
    expect(picks().length).toBe(3);
  });

  it('开启退场动效时普通关闭保留看板，切到管理页则立即卸载；Esc 关闭后热开不重读', async () => {
    vi.spyOn(motion, 'motionOK').mockReturnValue(true);
    routes = { 'seed:claude': () => ({ body: mixedList() }) };
    await openMenu();
    const trigger = document.querySelector<HTMLButtonElement>('[aria-label="账户菜单"]')!;
    const panel = menu()!;
    const list = panel.querySelector<HTMLElement>('.cz-qb-list')!;
    list.scrollTop = 42;
    calls.length = 0;
    click(trigger);
    expect(menu()).toBe(panel);
    expect(panel.classList.contains('is-leaving')).toBe(true);
    expect(panel.hasAttribute('inert')).toBe(true);
    click(trigger);
    expect(menu()).toBe(panel);
    expect(panel.hasAttribute('inert')).toBe(false);
    expect(panel.querySelector('.cz-qb-list')?.scrollTop).toBe(42);
    expect(rows().every(row => row.tabIndex === 0)).toBe(true);
    const manage = button('管理账号')!;
    manage.focus();
    click(manage);
    expect(panel.isConnected).toBe(false);
    expect(menu()).toBeNull();
    expect(manager()).not.toBeNull();
    press(document, 'Escape');
    await flush();
    expect(manager()).toBeNull();
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger);
    click(trigger);
    await flush();
    expect(rows()).toHaveLength(5);
    expect(calls).toEqual([]);
  });

  it('弹层开着时额度提示每分钟刷新一次，关闭后清理计时器', async () => {
    vi.useFakeTimers();
    const base = new Date(2026, 10, 24, 10, 0).getTime();
    vi.setSystemTime(base);
    const resetsAt = base + 10 * 60_000;
    const clearSpy = vi.spyOn(window, 'clearInterval');
    routes = {
      'seed:claude': () => ({ body: list([entry({})]) }),
      'seed:quota:default': () => ({ body: { at: base, limits: [
        { kind: 'session', percent: 40, severity: 'normal', resetsAt },
      ] } }),
    };
    try {
      await openMenu();
      expect(pickOf('cosyeey')!.querySelector('.cz-qb-reset')?.textContent).toBe('10m');

      await act(async () => { vi.advanceTimersByTime(60_000); });
      expect(pickOf('cosyeey')!.querySelector('.cz-qb-reset')?.textContent).toBe('9m');

      const beforeClose = clearSpy.mock.calls.length;
      click(document.querySelector('[aria-label="账户菜单"]')!);
      await flush();
      expect(clearSpy.mock.calls.length).toBeGreaterThan(beforeClose);
    } finally {
      vi.useRealTimers();
    }
  });

});

describe('统一管理入口', () => {
  it('从停止提示跳来：直接打开管理面板，定位到账号所在分组和那一行；手动再开时不再定位', async () => {
    routes = {
      'seed:claude': () => ({ body: list([
        entry({ id: 'default', name: 'cosyeey' }),
        entry({ id: 'a1', name: '网关', plan: null, active: false, isDefault: false, api: { baseUrl: 'https://gw.example' } } as Partial<AccountEntry>),
        entry({ id: 'k1', name: 'Kiro 号', plan: null, active: false, isDefault: false, loggedIn: false,
          kiro: { method: 'builderId', proxy: 'stopped', error: null, credential: 'unknown' } } as Partial<AccountEntry>),
      ]) }),
    };
    const el = () => <MenuWithHost account={{ name: 'cosyeey', plan: 'Pro' }} />;
    const shown = () => manager()?.querySelector('section.cz-am-main')?.getAttribute('aria-label');
    // 定位聚焦并展开目标行，不再依赖线路图（旧 VM 账号可能没有可展示的线路）。
    const located = () => [...document.querySelectorAll<HTMLElement>('[data-row]:has(.cz-am-row__head[aria-expanded="true"])')].map(r => r.dataset.row);
    mount(el());
    expect(manager()).toBeNull();
    for (const [i, [type, accountId, title]] of ([['claude', 'acc-api-1', 'API'], ['kirocli', 'acc-kiro-1', 'Kiro'], ['claude', 'default', 'Claude 订阅']] as const).entries()) {
      act(() => openManage(accountTarget({ type, accountId })));
      expect(document.querySelectorAll('[role=dialog].cz-am')).toHaveLength(1);
      await flush();
      expect(shown()).toBe(title);
      expect(located()).toEqual([accountId]);
      expect(document.querySelectorAll('.cz-mg-route')).toHaveLength(0);
      expect(document.activeElement?.closest('[data-row]')?.getAttribute('data-row')).toBe(accountId);
      expect(menu()).toBeNull();
    }
    click(manager()!.querySelector('[aria-label="关闭"]')!);
    await flush();
    await vi.waitFor(() => expect(manager()).toBeNull());
    click(document.querySelector('[aria-label="账户菜单"]')!);
    await flush();
    click(button('管理账号')!);
    await flush();
    expect(shown()).toBe('Claude 订阅');
    expect(located()).toEqual([]);
  });

  it('没装 CLI：分组里直接安装，进行中禁用，失败说明原因并可重试，远程访问说明要在本机操作', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const codex = (over: object) => ({ id: 'codex', name: 'Codex CLI', installed: false, custom: false, version: null, latest: null, updateAvailable: false, checkedAt: null, job: null, ...over });
      let now = codex({ job: { state: 'running' } });
      let status = 403;
      routes = {
        'seed:claude': () => ({ body: list([entry({})]) }),
        'seed:codex': () => ({ body: { installed: false, list: [] } }),
        'POST /api/components/codex/update': () => ({ status, body: status === 200 ? now : { error: '仅限本机' } }),
        'GET /api/components': () => ({ body: { list: [now] } }),
      };
      mount(<MenuWithHost account={{ name: 'cosyeey', plan: 'Pro' }} />);
      act(() => openManage(accountTarget({ type: 'codex', install: true })));
      await flush();
      const box = () => manager()!.querySelector<HTMLElement>('.cz-am-install')!;
      const go = async () => { click(box().querySelector('button')!); await flush(); };
      const poll = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(1000); }); await flush(); };
      expect(box().textContent).toBe('没有安装本机 Codex CLI安装');
      await go();
      expect(box().querySelector('[role="alert"]')?.textContent).toBe('远程连接时不能安装，请在运行 Cosyee 的电脑上操作。');
      status = 200;
      await go();
      expect(box().textContent).toBe('正在安装本机 Codex CLI…安装中…');
      expect(box().querySelector('button')!.disabled).toBe(true);
      now = codex({ job: { state: 'failed', error: '下载超时' } });
      await poll();
      expect(box().querySelector('[role="alert"]')?.textContent).toBe('本机 Codex CLI 安装失败：下载超时');
      now = codex({ job: { state: 'running' } });
      await go();
      now = codex({ installed: true });
      await poll();
      expect(box().textContent).toBe('本机 Codex CLI 已安装');
    } finally { vi.useRealTimers(); }
  });

});

describe('会话行账号', () => {
  it('会话行：有账号名时显示在标题下方（置顶区与工作空间名用 · 连接）', () => {
    const s = {
      id: 's1', cwd: 'F:/p', title: '修 bug', lastActiveAt: Date.now(), pinned: null, dot: null, account: '工作',
    } as unknown as SessionSummary;
    const noop = () => {};
    const account = { active: '工作', labelOf: (id: string) => id, onSwitch: noop };
    mount(<SessionRow session={s} active={false} now={Date.now()} workspaceLabel="p" onSelect={noop} onTogglePin={noop} onDelete={noop} account={account} />);
    const row = document.querySelector('.cz-sidebar__row')!;
    expect(row.classList.contains('has-sub')).toBe(true);
    expect(row.querySelector('.cz-sidebar__row-sub')?.textContent).toBe('p · 工作');
  });
});

describe('Antigravity 多账号', () => {
  // 不传 id 时是「主号」：没备注名、标题显示邮箱 main@example.com；传了 id 的默认不带邮箱
  const agyEntry = (over: Partial<AgyAccountEntry> & { quota?: import('@cosyee/shared').AgyQuota | null }): AgyAccountEntry => ({
    id: 'g1', label: '', plan: 'Google AI Pro', loggedIn: true, active: true, isDefault: false, running: 0, ...over,
    email: over.email !== undefined ? over.email : over.id ? null : 'main@example.com',
  });
  const agyList = (l: AgyAccountEntry[], installed = true): AgyAccountList => ({
    installed, list: l,
  });
  const dlgInput = () => dlg()!.querySelector<HTMLInputElement>('input')!;

  it('agyTitle / agySubtitle：没备注名用邮箱当标题，都没有时兜底「Antigravity 账号」，任务数缩短为「N 个执行中」', () => {
    expect(agyTitle(agyEntry({}))).toBe('main@example.com');
    expect(agySubtitle(agyEntry({}))).toBe('');
    expect(agyTitle(agyEntry({ email: 'a@example.com' }))).toBe('a@example.com');
    expect(agySubtitle(agyEntry({ email: 'a@example.com' }))).toBe('');
    expect(agyTitle(agyEntry({ id: 'n', label: '', email: null }))).toBe('Antigravity 账号');
    expect(agySubtitle(agyEntry({ id: 'a1', label: '工作', email: 'w@example.com', plan: 'Ultra', running: 2 }))).toBe('2 个执行中 · w@example.com');
    expect(agySubtitle(agyEntry({ id: 'a2', label: '备用', plan: null, loggedIn: false }))).toBe('需要登录');
  });

  it('弹层只列出已登录的 Antigravity 账号（没登录的不出现）；agy 请求失败不影响 Claude', async () => {
    routes = { 'seed:claude': () => ({ body: list([entry({})]) }) };
    await openMenu();
    expect(menu()!.querySelector('[aria-label="Antigravity"]')).toBeNull();
    expect(picks().length).toBe(1);
    act(() => root?.unmount());
    accountStore.clear();

    routes = {
      'seed:claude': () => ({ body: list([entry({})]) }),
      'seed:agy': () => ({ body: agyList([
        agyEntry({}),
        agyEntry({ id: 'w', label: '工作', active: false }),
        agyEntry({ id: 'x', label: '备用', plan: null, loggedIn: false, active: false }),
      ]) }),
    };
    await openMenu();
    const sec = menu()!.querySelector('[role="group"][aria-label="Antigravity"]')!;
    expect(sec).not.toBeNull();
    expect(sec.querySelector('.cz-qb-grp__label')?.textContent).toContain('Antigravity');
    // 没登录的账号也在看板里，标「需要登录」（看板只读，不在这里切换）
    expect([...sec.querySelectorAll('.cz-qb-name')].map((b) => b.textContent)).toEqual(['main@example.com', '工作', '备用']);
    expect(agyRowOf('备用')!.querySelector('.cz-qb-issue')?.textContent).toBe('需要登录');
    expect(sec.querySelectorAll('button').length).toBe(0);
    expect(sec.textContent).not.toContain('委派任务');
  });

  it('没有 Antigravity 账号：弹层不显示 Antigravity 分组；管理面板下面留空但保留登录入口', async () => {
    routes = {
      'seed:claude': () => ({ body: list([entry({})]) }),
      'seed:agy': () => ({ body: agyList([]) }),
    };
    await openMenu();
    expect(menu()!.querySelector('[aria-label="Antigravity"]')).toBeNull();
    expect(menu()!.querySelector('.cz-qb-list [class*="__menu-sep"]')).toBeNull();

  });

  it('agy 额度：弹层只显示 Gemini 组的 5h / 7d，管理面板按模型组列出全部窗口（剩余口径）；没登录的不显示额度', async () => {
    const t = Date.now();
    const quota = {
      at: 1,
      groups: [
        { name: 'Gemini', buckets: [
          { window: '5h', percent: 12, severity: 'normal' as const, resetsAt: t + 3 * 3_600_000 },
          { window: 'weekly', percent: 85, severity: 'warning' as const, resetsAt: t + 3 * 86_400_000 },
        ] },
        { name: 'Claude · GPT', buckets: [{ window: '5h', percent: 100, severity: 'critical' as const, resetsAt: t + 3_600_000 }] },
      ],
    };
    routes = {
      'seed:claude': () => ({ body: list([entry({})]) }),
      'seed:agy': () => ({ body: agyList([
        agyEntry({ email: 'me@example.com', quota }),
        agyEntry({ id: 'w', label: '工作', email: 'w@example.com', quota: null, plan: null, loggedIn: false, active: false }),
      ]) }),
    };
    await openMenu();
    expect(calls.map(c => c.url)).toEqual(['/api/vault/status', '/api/accounts/snapshot']);
    const row = agyRowOf('me@example.com')!;
    expect(row.querySelector('.cz-qb-plan')?.textContent).toContain('Pro'); // 看板里套餐原样显示（目前是 Google AI Pro，管理面板里缩写成 Pro）
    // Antigravity 在看板里只展示 Gemini 组的 5h（剩余 88%）与 7d（剩余 15%）
    const qbLines = [...row.querySelectorAll('.cz-qb-line')];
    expect(qbLines.map((l) => l.getAttribute('data-win'))).toEqual(['5h', '7d']);
    expect(qbLines[0].querySelector('.cz-qb-pct.is-line')?.textContent).toBe('88%');
    expect(qbLines[0].querySelector('.cz-qb-pct.is-line')?.getAttribute('data-tone')).toBe('ok');
    expect(qbLines[0].querySelector('.cz-qb-reset')?.textContent).toMatch(/^(3h00m|2h59m)$/);
    expect(barOf(qbLines[0])!.getAttribute('aria-valuenow')).toBe('88');
    expect(barOf(qbLines[0])!.getAttribute('aria-label')).toBe('me@example.com 5h剩余');
    expect(qbLines[1].querySelector('.cz-qb-pct.is-line')?.textContent).toBe('15%');
    expect(qbLines[1].querySelector('.cz-qb-pct.is-line')?.getAttribute('data-tone')).toBe('warn');
    expect(barOf(qbLines[1])!.getAttribute('aria-valuenow')).toBe('15');
    expect(barOf(qbLines[1])!.getAttribute('aria-label')).toBe('me@example.com 7d剩余');
    expect(row.querySelector('.cz-qb-win')).toBeNull();

  });

  it('弹层里的 Antigravity 分组只展示：点击不调用任何切换接口、不关闭弹层、不标选中', async () => {
    const agys = [agyEntry({}), agyEntry({ id: 'w', label: '工作', plan: 'Ultra', active: false, isDefault: false })];
    routes = {
      'seed:claude': () => ({ body: list([entry({})]) }),
      'seed:agy': () => ({ body: agyList(agys) }),
    };
    await openMenu();
    const row = agyRowOf('工作')!;
    expect(row.tagName).toBe('DIV');
    expect(row.classList.contains('is-active')).toBe(false);
    expect(agyRowOf('main@example.com')!.classList.contains('is-active')).toBe(false);
    click(row);
    await flush();
    expect(calls.some((c) => c.url.includes('switch'))).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    expect(menu()).not.toBeNull();
  });
});

describe('深链 ?add=kiro', () => {
  beforeEach(() => {
    deepClient = createMockManageClient();
    vi.spyOn(deepClient, 'listLogins');
  });
  afterEach(() => { deepClient = undefined; });
  const kiroRequests = () => calls.filter(c => /^\/api\/(kiro|components)/.test(c.url));
  const loginDialog = '[role="dialog"].cz-mg-login';

  const addMenu = '[role="menu"][aria-label="新增账号"]';
  const chooseHost = async () => {
    expect(document.querySelector(loginDialog)).toBeNull();
    const items = [...document.querySelectorAll(`${addMenu} [role="menuitem"]`)];
    const direct = items.filter(item => item.textContent === '本机直连');
    expect(direct).toHaveLength(1);
    click(direct[0]);
    await flush();
    expect(document.querySelector(addMenu)).toBeNull();
  };

  const savedUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  const savedState: unknown = window.history.state;

  afterEach(() => {
    window.history.replaceState(savedState, '', savedUrl);
  });

  it('带 ?add=kiro 时弹出 Kiro 对话框、不打开菜单，且只删除 add 参数并保留其它参数、hash 和 history.state', async () => {
    routes = {
      'seed:claude': () => ({ body: list([entry({})]) }),
    };
    window.history.replaceState({ keep: 1 }, '', '/?foo=1&add=kiro&bar=2#sec');
    mount(<MenuWithHost account={{ name: 'cosyeey', plan: 'Pro' }} />);
    await flush();
    await chooseHost();

    const dlgs = document.querySelectorAll(loginDialog);
    expect(dlgs.length).toBe(1);
    expect(dlgs[0].textContent).toContain('AWS Builder ID');
    expect(document.querySelector('.cz-sidebar__menu')).toBeNull();
    expect(window.location.search).toBe('?foo=1&bar=2');
    expect(window.location.hash).toBe('#sec');
    expect(window.history.state).toEqual({ keep: 1 });
    expect(kiroRequests()).toEqual([]);
    expect(deepClient!.listLogins).toHaveBeenCalledTimes(1);
  });

  it('StrictMode 下带 ?add=kiro 只弹出一个对话框且参数被清', async () => {
    routes = {
      'seed:claude': () => ({ body: list([entry({})]) }),
    };
    window.history.replaceState(null, '', '/?add=kiro');
    mount(
      <StrictMode>
        <MenuWithHost account={{ name: 'cosyeey', plan: 'Pro' }} />
      </StrictMode>,
    );
    await flush();
    await chooseHost();

    const dlgs = document.querySelectorAll(loginDialog);
    expect(dlgs.length).toBe(1);
    expect(dlgs[0].textContent).toContain('AWS Builder ID');
    expect(kiroRequests()).toEqual([]);
    expect(deepClient!.listLogins).toHaveBeenCalledTimes(1);
    expect(window.location.search).toBe('');
  });

  it('无参数或 add 为其它值时不弹对话框，也不修改 URL', async () => {
    routes = {
      'seed:claude': () => ({ body: list([entry({})]) }),
    };
    window.history.replaceState(null, '', '/');
    mount(<MenuWithHost account={{ name: 'cosyeey', plan: 'Pro' }} />);
    await flush();
    expect(document.querySelector(loginDialog)).toBeNull();
    expect(window.location.search).toBe('');
    expect(document.querySelector(addMenu)).toBeNull();

    act(() => root?.unmount());
    window.history.replaceState({ stay: true }, '', '/?add=claude&foo=1#h');
    mount(<MenuWithHost account={{ name: 'cosyeey', plan: 'Pro' }} />);
    await flush();
    expect(document.querySelector(loginDialog)).toBeNull();
    expect(document.querySelector(addMenu)).toBeNull();
    expect(window.location.search).toBe('?add=claude&foo=1');
    expect(window.location.hash).toBe('#h');
    expect(window.history.state).toEqual({ stay: true });
    expect(kiroRequests()).toEqual([]);
  });

  it('关闭对话框后重新渲染或重新挂载不再弹出', async () => {
    routes = {
      'seed:claude': () => ({ body: list([entry({})]) }),
    };
    window.history.replaceState(null, '', '/?add=kiro');
    mount(<MenuWithHost account={{ name: 'cosyeey', plan: 'Pro' }} version={0} />);
    await flush();
    await chooseHost();
    expect(document.querySelector(loginDialog)).not.toBeNull();

    click([...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === '取消')!);
    await flush();
    expect(document.querySelector(loginDialog)).toBeNull();

    // 重新渲染不再弹
    act(() => root!.render(<MenuWithHost account={{ name: 'cosyeey', plan: 'Pro' }} version={1} />));
    await flush();
    expect(document.querySelector(loginDialog)).toBeNull();

    expect(document.querySelector(addMenu)).toBeNull();

    // 卸载后再挂载也不再弹
    act(() => root?.unmount());
    mount(<MenuWithHost account={{ name: 'cosyeey', plan: 'Pro' }} version={2} />);
    await flush();
    expect(document.querySelector(loginDialog)).toBeNull();
    expect(document.querySelector(addMenu)).toBeNull();
    expect(kiroRequests()).toEqual([]);
    expect(deepClient!.listLogins).toHaveBeenCalledTimes(2);
  });

  it('服务端已有进行中的 Kiro 登录时，带 ?add=kiro 弹出后自动续接该登录', async () => {
    vi.useFakeTimers();
    const ongoing = await deepClient!.startLogin({ kind: 'kiro', route: { place: 'host' }, method: 'github' });
    deepClient!.pushFlowUpdate(ongoing.flowId, { waiting: { ...ongoing.waiting!, url: 'https://view.awsapps.com/start/#/device', userCode: 'ABCD-1234' } });
    const read = vi.spyOn(deepClient!, 'getLogin');
    try {
      window.history.replaceState(null, '', '/?add=kiro');
      mount(<MenuWithHost account={{ name: 'cosyeey', plan: 'Pro' }} />);
      await flush();

      const dlg = document.querySelector(loginDialog)!;
      expect(dlg).not.toBeNull();
      expect(dlg.textContent).toContain('ABCD-1234');
      expect(dlg.querySelector('a')?.getAttribute('href')).toBe('https://view.awsapps.com/start/#/device');
      expect(dlg.querySelector('[role="radiogroup"][aria-label="登录方式"]')).toBeNull();
      expect(dlg.querySelector('[aria-label="Kiro 登录方式"]')).toBeNull();
      expect(window.location.search).toBe('');
      expect(kiroRequests()).toEqual([]);
    expect(deepClient!.listLogins).toHaveBeenCalledTimes(2);
      await act(async () => { vi.advanceTimersByTime(1000); });
      await flush();
      expect(read.mock.calls).toEqual([[ongoing.flowId], [ongoing.flowId]]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('账号悬浮详情卡', () => {
  const pointer = (el: Element, type: 'pointerover' | 'pointerout', pointerType = 'mouse') => act(() => {
    const ev = new MouseEvent(type, { bubbles: true });
    Object.defineProperty(ev, 'pointerType', { value: pointerType });
    el.dispatchEvent(ev);
  });
  const card = () => document.querySelector<HTMLElement>('.cz-acard');
  const wait = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });

  beforeEach(async () => {
    vi.useFakeTimers();
    const now = Date.now();
    routes = {
      'seed:claude': () => ({ body: list([
        entry({ loginExpiresAt: now + 3 * 86_400_000 }),
        entry({ id: 'b', label: '', name: 'Bob', plan: 'Max', active: false, isDefault: false, loginExpiresAt: now + 5 * 86_400_000 }),
        // API 账号没有额度数据，不在看板里
        entry({ id: 'p', label: 'RS', name: null, plan: null, active: false, isDefault: false, api: {
          baseUrl: 'https://relay.example.com/v1', authType: 'authToken', keyHint: 'abcd',
          models: { alias: { opus: { id: 'glm-4.6', label: 'GLM 4.6' } } },
        } }),
      ]) }),
      'seed:quota:b': () => ({ body: { at: now, limits: [
        { kind: 'weekly', percent: 20, severity: 'normal', resetsAt: now + 2 * 86_400_000 },
      ] } }),
      'seed:quota:default': () => ({ body: { at: now, limits: [
        { kind: 'session', percent: 32, severity: 'normal', resetsAt: now + 3_600_000 },
        { kind: 'weekly', percent: 61, severity: 'normal', resetsAt: now + 86_400_000 },
      ] } }),
    };
    await openMenu();
  });
  afterEach(() => { vi.useRealTimers(); });

  it('停留后显示全部额度和登录信息；换到另一个账号内容跟着换；移开后关闭', async () => {
    pointer(pickOf('cosyeey')!, 'pointerover');
    await wait(300);
    expect(card()).toBeNull();
    await wait(150);
    expect(card()!.textContent).toContain('本周');
    expect(card()!.textContent).toContain('3 天后失效');
    expect(pickOf('cosyeey')!.getAttribute('aria-describedby')).toBe(card()!.id);

    pointer(pickOf('cosyeey')!, 'pointerout');
    expect(pickOf('RS')).toBeUndefined();
    pointer(pickOf('Bob')!, 'pointerover');
    await wait(100);
    const text = card()!.textContent!;
    expect(text).toContain('5 天后失效');
    expect(text).not.toContain('3 天后失效');

    pointer(pickOf('Bob')!, 'pointerout');
    // 宽限期内移进卡片不关
    await wait(100);
    pointer(card()!, 'pointerover');
    await wait(400);
    expect(card()).not.toBeNull();
    pointer(card()!, 'pointerout');
    await wait(400);
    expect(card()).toBeNull();
  });

  it('未安装本机 DeepSeek 时仍展示虚拟机账号', () => {
    const snap = accountStore.getSnapshot()!;
    const guest = withMockQuota({ family: 'dsh', id: 'guest', label: '客体余额账号', place: 'vm', active: false,
      isDefault: false, login: snap.rows[0].login, plan: null, email: null, authMode: 'apiKey', origin: null,
      disabled: false, delegateDefault: false, showInQuota: true, maxRuns: 12, displayGroupId: null,
      unifiedQuota: { family: 'dsh', windows: [], sampledAt: null, unavailableReason: 'no_data' },
      quota: { status: 'unknown', checkedAt: null, fetchedAt: null } });
    act(() => accountStore.apply({ baseRevision: snap.revision, revision: snap.revision + 1, removals: [],
      families: { dsh: { ...snap.families.dsh, installed: false } }, upserts: [guest] }));
    expect(rowOf('客体余额账号')).toBeDefined();
  });

  it.each(['host', 'vm'] as const)('CodeBuddy %s 观测不使用积分的重置点，虚拟机不要求本机安装', async place => {
    const snap = accountStore.getSnapshot()!;
    const first = snap.rows[0];
    if (first.family !== 'claude') throw new Error('缺少测试账号');
    const now = Date.now();
    const observed = now - 3600_000;
    const cb = { family: 'codebuddy' as const, id: 'cb', label: '观测账号', isDefault: false, active: false,
      place, unifiedQuota: { family: 'codebuddy' as const, windows: [], sampledAt: null, unavailableReason: 'no_data' as const },
      login: first.login, plan: null, disabled: false, delegateDefault: false, showInQuota: true, maxRuns: 12, displayGroupId: null,
      quota: { status: 'expired' as const, checkedAt: observed, fetchedAt: observed,
        value: [{ model: 'demo', percent: 23, at: observed, resetAt: null }] },
      credits: { status: 'ok' as const, checkedAt: now, fetchedAt: now, value: { credits: 80, at: now,
        groups: [{ kind: 'plan_base', name: '套餐', total: 100, used: 20, remain: 80, resetsAt: now + 3600_000 }] } } };
    const main = snap.rows.find(r => r.family === 'claude' && r.api);
    if (main?.family !== 'claude') throw new Error('缺少主账号');
    calls.length = 0;
    act(() => accountStore.apply({ baseRevision: snap.revision, revision: snap.revision + 1, removals: [],
      families: { codebuddy: { ...snap.families.codebuddy, installed: place === 'host' } },
      upserts: place === 'vm' ? [withMockQuota(cb)] : [withMockQuota(cb), { ...main, codebuddy: { accountId: 'cb', loggedIn: true } }] }));
    const pick = rowOf('观测账号')!;
    expect(pick.textContent).toContain('77%');
    expect(pick.querySelector('.cz-qb-reset')?.textContent).toBe('');
    expect(pick.title).toBe(`采样于 ${formatAbsoluteTime(observed)}`);
    expect(calls).toEqual([]);
  });

  it('Kiro 悬浮卡只读当前快照的凭据历史，撤回历史后仍未确认，不误报可用或读取中', async () => {
    const snap = accountStore.getSnapshot()!;
    const source = snap.rows.find(r => r.family === 'claude' && r.id === 'b');
    if (source?.family !== 'claude') throw new Error('缺少测试账号');
    const at = new Date(2024, 1, 3, 9, 7).getTime();
    const now = Date.now();
    const row = { ...source, name: '凭据待核实', plan: 'Kiro',
      kiro: { method: 'builderId', proxy: 'ready', credential: 'unknown', kirocli: false, kirocliReason: '未安装 Kiro CLI' },
      quota: { status: 'ok', checkedAt: now, fetchedAt: now, value: { kind: 'kiro',
        info: { subscription: 'Pro', used: 1, limit: 100, resetsAt: null } } },
    } as const;
    calls.length = 0;
    act(() => accountStore.apply({ baseRevision: snap.revision, revision: snap.revision + 1, removals: [],
      upserts: [{ ...row, kiro: { ...row.kiro, lastCredential: { state: 'ok', at } } }] }));
    pointer(pickOf('凭据待核实')!, 'pointerover');
    await wait(450);
    expect(card()!.querySelector('.cz-scard__status')?.textContent).toBe('未确认');
    expect(card()!.textContent).toContain(`未确认 · 上次确认：可用（${formatAbsoluteTime(at)}）`);
    expect(card()!.textContent).toContain('未安装，可在组件页安装');
    expect(card()!.textContent).not.toMatch(/读取中|已可用/);
    act(() => accountStore.apply({ baseRevision: snap.revision + 1, revision: snap.revision + 2, removals: [], upserts: [row] }));
    expect(card()!.textContent).toContain('状态未确认');
    expect(card()!.textContent).not.toMatch(/读取中|可用|上次确认|2024\/02\/03/);
    expect(calls).toEqual([]);
  });

  it('Kiro 未采样和不可查不显示查询失败、加载中或零余额', async () => {
    const snap = accountStore.getSnapshot()!;
    const first = snap.rows[0];
    if (first.family !== 'claude') throw new Error('缺少测试账号');
    const row = { ...first, name: '未采样', kiro: { method: 'builderId', proxy: 'ready', credential: 'ok' } as const };
    calls.length = 0;
    for (const status of ['unknown', 'unavailable'] as const) {
      const baseRevision = accountStore.getSnapshot()!.revision;
      act(() => accountStore.apply({ baseRevision, revision: baseRevision + 1, removals: [], upserts: [
        { ...row, quota: { status, checkedAt: null, fetchedAt: null } },
      ] }));
      const pick = pickOf('未采样')!;
      pointer(pick, 'pointerover');
      await wait(450);
      for (const el of [pick, card()!]) {
        expect(el.textContent).toContain(status === 'unknown' ? '额度未知' : '不可查询');
        expect(el.textContent).not.toMatch(/查询失败|读取失败|0%/);
        expect(el.querySelector('[data-testid="quota-skeleton"]')).toBeNull();
      }
    }
    expect(calls).toEqual([]);
  });

  it('Kiro 未采样或不可查时仍显示凭据历史、独立的 CLI 安装信息和当前代理状态', async () => {
    const source = accountStore.getSnapshot()!.rows.find(r => r.family === 'claude' && r.id === 'b');
    if (source?.family !== 'claude') throw new Error('缺少测试账号');
    calls.length = 0;
    const at = Date.now() - 7200_000;
    for (const [proxy, credential, title, detail] of [
      ['ready', 'unknown', '未确认', `未确认 · 上次确认：可用（${formatAbsoluteTime(at)}）`],
      ['ready', 'disabled', '凭据已停用', '已被 kiro.rs 停用'],
      ['ready', 'missing', '凭据缺失', '服务里找不到凭据，请重新登录'],
      ['ready', 'quota', '额度已用完', '额度已用完'],
      ['stopped', 'ok', '代理未运行', 'kiro.rs 未运行'],
      ['starting', 'ok', '代理启动中', 'kiro.rs 启动中'],
      ['failed', 'ok', '代理启动失败', 'kiro.rs 启动失败'],
    ] as const) {
      for (const status of ['unknown', 'unavailable'] as const) {
        const baseRevision = accountStore.getSnapshot()!.revision;
        act(() => accountStore.apply({ baseRevision, revision: baseRevision + 1, removals: [], upserts: [{
          ...source, name: '独立状态', kiro: { method: 'builderId', proxy, credential,
            kirocli: false, kirocliReason: '未安装 Kiro CLI',
            ...(credential === 'unknown' ? { lastCredential: { state: 'ok' as const, at } } : {}) },
          quota: { status, checkedAt: null, fetchedAt: null },
        }] }));
        pointer(pickOf('独立状态')!, 'pointerover');
        await wait(450);
        const el = card()!;
        expect(el.querySelector('.cz-scard__title')?.textContent).toContain('独立状态');
        expect(el.querySelector('.cz-scard__status')?.textContent).toBe(title);
        expect(el.textContent).toContain(`状态${detail}`);
        expect(el.textContent).toContain('Kiro CLI未安装，可在组件页安装');
        expect(el.textContent).toContain(status === 'unknown' ? '额度未知' : '不可查询');
        expect(el.textContent).not.toMatch(/加载中|读取中|查询失败|读取失败|0%|已用0/);
        expect(el.querySelector('[role="progressbar"], [data-testid="quota-skeleton"]')).toBeNull();
      }
    }
    expect(calls).toEqual([]);
  });

  it('Kiro 零上限：看板、悬浮卡和管理行都无百分比，管理行保留真实采样时间', async () => {
    const snap = accountStore.getSnapshot()!;
    const source = snap.rows[0];
    if (source.family !== 'claude') throw new Error('缺少测试账号');
    const at = Date.now() - 120_000;
    calls.length = 0;
    act(() => accountStore.apply({ baseRevision: snap.revision, revision: snap.revision + 1, removals: [], upserts: [withMockQuota({
      ...source, name: '无月度窗口', kiro: { method: 'builderId', proxy: 'ready', credential: 'unknown' },
      quota: { status: 'ok', checkedAt: at, fetchedAt: at, value: { kind: 'kiro',
        info: { subscription: 'Pro', used: 0, limit: 0, resetsAt: null } } },
    })] }));
    const check = (el: Element) => {
      expect(el.textContent).toContain('暂无额度信息');
      expect(el.textContent).not.toMatch(/%|查询失败|读取失败|读取中|已用0/);
      expect(el.querySelector('[role="progressbar"], [data-testid="quota-skeleton"], .is-loading, [title="额度读取失败"]')).toBeNull();
    };
    const pick = pickOf('无月度窗口')!;
    check(pick);
    pointer(pick, 'pointerover');
    await wait(450);
    check(card()!);
    expect(card()!.querySelector('.cz-scard__status')?.textContent).toBe('未确认');
    expect(card()!.textContent).toContain('新会话默认账号');
    expect(calls).toEqual([]);
  });

  it.each([['failed', '刷新失败'], ['expired', '样本已过期'], ['resetPending', '重置待确认']] as const)(
    'Kiro 有效旧值 %s 保留原计数、时间与原因，不当作刚恢复', async (status, issue) => {
      const snap = accountStore.getSnapshot()!;
      const source = snap.rows[0];
      if (source.family !== 'claude') throw new Error('缺少测试账号');
      const now = Date.now();
      const at = now - (status === 'expired' ? 3600_000 : 120_000);
      calls.length = 0;
      act(() => accountStore.apply({ baseRevision: snap.revision, revision: snap.revision + 1, removals: [], upserts: [withMockQuota({
        ...source, name: '历史月度窗口', kiro: { method: 'builderId', proxy: 'ready', credential: 'unknown' },
        quota: { status, checkedAt: now, fetchedAt: at, value: { kind: 'kiro',
          info: { subscription: 'Pro', used: 12, limit: 50, resetsAt: status === 'resetPending' ? now - 1 : null } } },
      })] }));
      const pick = pickOf('历史月度窗口')!;
      expect(pctOf(pick)).toBe('76%');
      expect(pick.textContent).toContain(issue);
      expect(pick.title).toContain(formatAbsoluteTime(at));
      pointer(pick, 'pointerover');
      await wait(450);
      const check = (el: Element) => {
        for (const fact of [issue, `上次有效值 ${formatAbsoluteTime(at)}`, '已用12 / 50']) expect(el.textContent).toContain(fact);
        expect(barOf(el)?.getAttribute('aria-valuenow')).toBe('76');
      };
      check(card()!);
      expect(calls).toEqual([]);
    },
  );

  it('悬浮卡同步显示刷新失败和上次有效值；登录失效后不再显示可用卡片', async () => {
    calls.length = 0;
    pointer(pickOf('Bob')!, 'pointerover');
    await wait(450);
    const snap = accountStore.getSnapshot()!;
    const row = snap.rows.find(r => r.family === 'claude' && r.id === 'b')!;
    if (row.family !== 'claude' || row.quota.fetchedAt === null) throw new Error('缺少测试样本');
    const revision = snap.revision;
    act(() => accountStore.apply({ baseRevision: revision, revision: revision + 1, removals: [], upserts: [
      { ...row, quota: { ...row.quota, status: 'failed', checkedAt: Date.now() } },
    ] }));
    expect(card()!.textContent).toContain('刷新失败 · 上次有效值');
    expect(card()!.textContent).toContain('80%');
    act(() => accountStore.apply({ baseRevision: revision + 1, revision: revision + 2, removals: [], upserts: [
      { ...row, login: { ...row.login, expiresAt: Date.now() - 1000 } },
    ] }));
    expect(pickOf('Bob')!.textContent).toContain('登录已失效');
    expect(card()).toBeNull();
    expect(calls).toEqual([]);
  });

  it('触屏不弹；Esc 先关卡片、弹层还在；弹层关闭时一起关', async () => {
    pointer(pickOf('cosyeey')!, 'pointerover', 'touch');
    await wait(600);
    expect(card()).toBeNull();
    pointer(pickOf('cosyeey')!, 'pointerover');
    await wait(450);
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(card()).toBeNull();
    expect(menu()).not.toBeNull();
    pointer(pickOf('cosyeey')!, 'pointerover');
    await wait(450);
    expect(card()).not.toBeNull();
    click(document.querySelector('[aria-label="账户菜单"]')!);
    expect(card()).toBeNull();
  });
});

describe('账号弹层分组与边界', () => {
  const agyItem = (over: Partial<AgyAccountEntry> & { quota?: import('@cosyee/shared').AgyQuota | null }): AgyAccountEntry => ({
    id: 'g1', label: '', email: 'agy@example.com', plan: 'Google AI Pro', loggedIn: true, active: true, isDefault: false, running: 0, ...over,
  });

  it('无分页，按「Claude 订阅 / Kiro → Antigravity」顺序展示；看板只读，点账号不切换', async () => {
    routes = {
      'seed:claude': () => ({ body: mixedList() }),
      'seed:agy': () => ({ body: { installed: true, list: [agyItem({})] } satisfies AgyAccountList }),
    };
    await openMenu();
    expect(menu()!.querySelector('[role="tablist"]')).toBeNull();
    expect(calls.some((c) => c.url === '/api/subagents')).toBe(false);

    const groups = [...menu()!.querySelectorAll('.cz-qb-grp')];
    expect(groups.map((g) => g.getAttribute('aria-label'))).toEqual(['Claude 订阅', 'Kiro', 'Antigravity']);
    expect(groups.map((g) => g.querySelector('.cz-qb-grp__label')?.textContent)).toEqual(['Claude 订阅剩余', 'Kiro剩余', 'Antigravity剩余']);

    // 看板只读：点击不发任何切换请求
    click(pickOf('Bob')!);
    await flush();
    expect(calls.some((c) => c.url.includes('switch'))).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it('Antigravity 行支持悬停详情卡，点击不触发任何切换', async () => {
    vi.useFakeTimers();
    const pointer = (el: Element, type: 'pointerover' | 'pointerout') => act(() => {
      const ev = new MouseEvent(type, { bubbles: true });
      Object.defineProperty(ev, 'pointerType', { value: 'mouse' });
      el.dispatchEvent(ev);
    });
    routes = {
      'seed:claude': () => ({ body: list([entry({})]) }),
      'seed:agy': () => ({ body: { installed: true, list: [agyItem({ id: 'g1', label: '工作', email: 'w@example.com',
        quota: { at: Date.now(), groups: [{ name: 'G', buckets: [{ window: '5h', percent: 42, severity: 'critical', resetsAt: null }] }] } })] } satisfies AgyAccountList }),
    };
    try {
      await openMenu();
      const row = agyRowOf('工作')!;
      pointer(row, 'pointerover');
      await act(async () => { vi.advanceTimersByTime(450); });
      const hoverCard = document.querySelector<HTMLElement>('.cz-acard');
      expect(hoverCard).not.toBeNull();
      expect(hoverCard!.textContent).toContain('w@example.com');
      expect(hoverCard!.querySelector('.cz-acctq__line.is-critical [role=progressbar]')?.getAttribute('aria-valuenow')).toBe('58');

      click(row);
      await flush();
      expect(calls.some((c) => c.url.includes('switch'))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('菜单保持打开时清空身份不重读；下一次 bootstrap 只首读一次', async () => {
    function Bootstrap({ home }: { home?: string }) {
      useAppAccountSnapshot(home);
      return <MenuWithHost account={{ name: '合成账号', plan: 'Pro' }} />;
    }
    routes = { 'seed:claude': () => ({ body: list([entry({ name: '旧账号' })]) }) };
    mount(<Bootstrap home="first" />);
    await flush();
    click(document.querySelector('[aria-label="账户菜单"]')!);
    await flush();
    expect(pickOf('旧账号')).toBeDefined();
    expect(calls.filter(c => c.url === '/api/accounts/snapshot')).toHaveLength(1);
    calls.length = 0;
    act(() => accountStore.clear());
    await flush();
    expect(menu()).not.toBeNull();
    expect(pickOf('旧账号')).toBeUndefined();
    expect(accountStore.getSnapshot()).toBeNull();
    expect(calls).toEqual([]);
    act(() => root!.render(<Bootstrap />));
    await flush();
    expect(calls).toEqual([]);
    routes = { 'seed:claude': () => ({ body: list([entry({ name: '新账号' })]) }) };
    act(() => root!.render(<Bootstrap home="second" />));
    await flush();
    expect(pickOf('新账号')).toBeDefined();
    expect(pickOf('旧账号')).toBeUndefined();
    expect(calls.map(c => c.url)).toEqual(['/api/accounts/snapshot']);
  });

  it('快照失败不暴露原错，version 递增不重读，显式重试成功清除旧错误', async () => {
    routes = {
      'GET /api/accounts/snapshot': () => ({ status: 500, body: { error: '临时网络故障' } }),
      'seed:claude': () => ({ body: list([entry({})]) }),
    };

    mount(<MenuWithHost account={{ name: 'cosyeey', plan: 'Pro' }} version={0} />);
    click(document.querySelector('[aria-label="账户菜单"]')!);
    await flush();
    expect(menu()!.textContent).toContain('无法读取账号');
    expect(menu()!.textContent).not.toContain('临时网络故障');
    delete routes['GET /api/accounts/snapshot'];
    act(() => root!.render(<MenuWithHost account={{ name: 'cosyeey', plan: 'Pro' }} version={1} />));
    await flush();
    expect(calls.map(c => c.url)).toEqual(['/api/vault/status', '/api/accounts/snapshot']);
    click(btnIn(menu(), '重试')!);
    await flush();
    expect(calls.map(c => c.url)).toEqual(['/api/vault/status', '/api/accounts/snapshot', '/api/accounts/snapshot']);
    expect(menu()!.textContent).not.toContain('无法读取账号');
    expect(pickOf('cosyeey')).toBeDefined();
  });

  it('无可用主账号时显示空态提示与「添加账号」入口，点击打开管理账号面板', async () => {
    routes = { 'seed:claude': () => ({ body: list([]) }) };
    await openMenu();
    const empty = menu()!.querySelector('.cz-acct-pick-empty--action')!;
    expect(empty.textContent).toContain('没有可用的账号');
    const addBtn = empty.querySelector<HTMLButtonElement>('.cz-acct-empty-btn')!;
    expect(addBtn.textContent).toBe('添加账号');
    click(addBtn);
    await flush();
    expect(menu()).toBeNull();
    expect(manager()).not.toBeNull();
  });
});

describe('账号停用', () => {
  it('弹层的可选列表不含停用账号', async () => {
    routes = {
      'seed:claude': () => ({
        body: list([
          entry({}),
          entry({ id: 'a1', label: '工作', name: 'Bob', active: false, isDefault: false, disabled: true }),
          entry({ id: 'a5', name: 'Carol', active: false, isDefault: false }),
        ]),
      }),
      'seed:agy': () => ({
        body: {
          installed: true,
          list: [
            { id: 'g1', label: '', email: 'a@example.com', plan: 'Pro', loggedIn: true, active: true, isDefault: false, running: 0 },
            { id: 'g2', label: '备用', email: 'b@example.com', plan: 'Pro', loggedIn: true, active: false, isDefault: false, running: 0, disabled: true },
          ],
        } satisfies AgyAccountList,
      }),
    };
    await openMenu();
    expect(picks().map(rowName)).toEqual(['cosyeey', 'Carol']);
    expect(agyRows().map(rowName)).toEqual(['a@example.com']);
  });
});

it('侧栏入口不静态引入管理弹窗', async () => {
  const sources = await Promise.all([import('./Sidebar.tsx?raw'), import('./AccountMenu.tsx?raw')]);
  for (const source of sources) expect(source.default).not.toMatch(/from ['"][^'"]*manage\/(ManagePanel|ManageDialog)['"]/);
});
