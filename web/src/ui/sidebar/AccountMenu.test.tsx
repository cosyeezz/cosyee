// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountDelta, AccountEntry, AccountList, AccountLogin, AgyAccountEntry, AgyAccountList, KiroLoginStatus, SessionSummary } from '@cosyee/shared';
import type { AccountsFocus } from '../setup/open';
import { AccountMenu, accountPage, agySubtitle, agyTitle, apiMapNote, entrySubtitle, entryTitle, planChip } from './AccountMenu';
import { SessionRow } from './SessionRow';
import * as motion from '../motion/reduced';

import { withMockQuota } from '../../dev/accountSnapshotMock';
import { accountStore, useAppAccountSnapshot } from '../../core/accounts';
import { fixtureDelta, menuFetch } from './accountMenuFixture';
import { formatAbsoluteTime } from './formatTime';

/** 虚拟机模式：账号页只用它决定显示什么，单独模拟，不混进请求核对 */
const vmMode = vi.hoisted(() => ({ on: false }));
vi.mock('../../core/features', () => ({ useVmMode: () => vmMode.on }));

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

const list = (l: AccountEntry[]): AccountList => ({ list: l, login: null });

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
  mount(<AccountMenu account={{ name: 'cosyeey', plan: 'Pro' }} />);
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
const manager = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="管理账号"]');
const openManager = async () => {
  await openMenu();
  click(button('管理账号')!);
  await flush();
};
/** 管理面板左侧只渲染选中的服务商：取某个服务商的面板时若还没选中，先点它的导航标签 */
const section = (title: string) => {
  if (!manager()) return null;
  const find = () => manager()!.querySelector<HTMLElement>(`section.cz-am-main[aria-label="${title}"]`);
  if (!find()) {
    const tab = [...manager()!.querySelectorAll<HTMLButtonElement>('nav.cz-am-nav [role="tab"]')]
      .find((t) => t.querySelector('.cz-am-nav__name')?.textContent === title);
    if (tab) click(tab);
  }
  return find();
};
/** 服务商里的账号行 */
const cards = (title: string) => [...(section(title)?.querySelectorAll<HTMLElement>('.cz-am-row') ?? [])];
const cardOf = (title: string, name: string) =>
  cards(title).find((c) => c.querySelector('.cz-am-name')?.textContent === name);
const btnIn = (el: Element | null | undefined, text: string) =>
  [...(el?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((b) => b.textContent === text);
/** 打开行尾「⋯」菜单（Radix 的触发器认 pointerdown，不认 click） */
const openRowMenu = async (row: Element) => {
  const more = row.querySelector<HTMLElement>('.cz-am-more')!;
  act(() => { more.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, ctrlKey: false })); });
  await flush();
};
const menuItems = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemcheckbox"]')];
const menuItem = (text: string) => menuItems().find((i) => i.querySelector('.ui-menu__label')?.textContent === text);
/** 某行「⋯」菜单里所有项的文字（看完关掉菜单） */
const menuLabelsOf = async (row: Element) => {
  await openRowMenu(row);
  const labels = menuItems().map((i) => i.querySelector('.ui-menu__label')?.textContent);
  press(document, 'Escape');
  await flush();
  return labels;
};
/** 点某行「⋯」菜单里的一项 */
const rowAct = async (row: Element, text: string) => {
  await openRowMenu(row);
  const it = menuItem(text);
  expect(it, `菜单里没有「${text}」：${menuItems().map((i) => i.textContent).join(' / ')}`).toBeDefined();
  click(it!);
  await flush();
};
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
    routes = { 'GET /api/accounts': () => ({ body: mixedList() }) };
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
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
      'GET /api/usage?account=default': () => ({ body: { at: 1, limits: [
        { kind: 'session', percent: 12, severity: 'normal', resetsAt: soon },
      ] } }),
      'POST /api/accounts/refresh': () => ({ status: 500, body: { error: 'private-origin/path' } }),
      'GET /api/agy-accounts': () => ({ body: { installed: true, list: [], login: null } }),
    };
    const el = (version: number) => <AccountMenu account={{ name: 'cosyeey', plan: 'Pro' }} version={version} />;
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
      'GET /api/accounts': () => ({ body: list([entry({}), entry({ id: 'slow', name: '慢账号', active: false, isDefault: false })]) }),
      'GET /api/usage?account=default': () => ({ body: { at, limits: [{ kind: 'session', percent: 12, severity: 'normal', resetsAt: null }] } }),
      'GET /api/usage?account=slow': () => ({ body: { at, limits: [{ kind: 'session', percent: 30, severity: 'normal', resetsAt: null }] } }),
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

  it('行刷新期间切回看板，共用失败结果；收起的行也能看到错误并重试', async () => {
    let fail = true;
    routes = {
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
      'POST /api/accounts/refresh': () => ({ body: { revision: 1, delta: null, ...(fail ? { refreshed: false } : {}) } }),
    };
    await openManager();
    const done = holdRefresh('default');
    calls.length = 0;
    await rowAct(cardOf('Claude 订阅', 'cosyeey')!, '刷新账号');
    press(document, 'Escape');
    await flush();
    click(document.querySelector('[aria-label="账户菜单"]')!);
    await flush();
    const refresh = menu()!.querySelector<HTMLButtonElement>('[aria-label="刷新额度"]')!;
    expect(pickOf('cosyeey')!.textContent).toContain('刷新中');
    click(refresh);
    await flush();
    expect(refresh.disabled).toBe(true);
    expect(calls).toHaveLength(1);
    await done();
    expect(refresh.disabled).toBe(false);
    expect(pickOf('cosyeey')!.textContent).toContain('刷新失败');
    click(button('管理账号')!);
    await flush();
    const row = cardOf('Claude 订阅', 'cosyeey')!;
    expect(row.querySelector('[role="alert"]')?.textContent).toBe('刷新失败，请重试。');
    click(row.querySelector('.cz-am-row__head')!);
    expect(row.textContent).toContain('刷新失败，请重试。');
    fail = false;
    await rowAct(row, '刷新账号');
    expect(row.textContent).not.toContain('刷新失败');
    expect(row.querySelector('.cz-am-row__head')?.getAttribute('aria-expanded')).toBe('false');
    expect(calls).toEqual(Array(2).fill({ method: 'POST', url: '/api/accounts/refresh', body: { family: 'claude', id: 'default' } }));
  });

  it('管理页只刷新目标：失败回执保留旧样本，重试成功应用目标增量并清除错误', async () => {
    const now = Date.now() - 300_000;
    const checked = now + 120_000;
    const updated = now + 240_000;
    let used = 12;
    routes = {
      'GET /api/accounts': () => ({ body: list([entry({}), entry({ id: 'other', name: '另一个', active: false, isDefault: false })]) }),
      'GET /api/usage?account=default': () => ({ body: { at: used === 12 ? now : updated, limits: [{ kind: 'session', percent: used, severity: 'normal', resetsAt: now + 3600_000 }] } }),
      'POST /api/accounts/refresh': () => {
        const delta = fixtureDelta(routes);
        if (used === 12) {
          const target = accountStore.getSnapshot()!.rows[0];
          if (target.family !== 'claude') throw new Error('测试账号类型不符');
          delta.upserts = [{ ...target, quota: { ...target.quota, status: 'failed', checkedAt: checked } }];
        }
        return { body: { revision: delta.revision, delta, ...(used === 12 ? { refreshed: false } : {}) } };
      },
    };
    await openManager();
    const row = cardOf('Claude 订阅', 'cosyeey')!;
    const other = accountStore.getSnapshot()!.rows[1];
    calls.length = 0;
    await rowAct(row, '刷新账号');
    expect(row.textContent).toContain('刷新失败');
    expect(row.textContent).toContain('88%');
    expect(accountStore.getSnapshot()!.rows[0].quota).toMatchObject({ status: 'failed', checkedAt: checked, fetchedAt: now });
    const alert = () => row.querySelector('[role="alert"]')?.textContent;
    expect(alert()).toBe('刷新失败，请重试。');
    expect(row.textContent).toContain(`上次有效值 ${formatAbsoluteTime(now)} · 检查 ${formatAbsoluteTime(checked)}`);
    used = 18;
    const done = holdRefresh('default');
    await rowAct(row, '刷新账号');
    expect(alert()).toBe('刷新失败，请重试。');
    expect(row.textContent).toContain('刷新中…');
    expect(row.textContent).toContain('88%');
    await openRowMenu(row);
    expect(menuItem('刷新中…')?.hasAttribute('data-disabled')).toBe(true);
    press(document, 'Escape');
    await flush();
    await afterMenuClose();
    const neighbor = cardOf('Claude 订阅', '另一个')!;
    await rowAct(neighbor, '改名');
    await afterMenuClose();
    const input = neighbor.querySelector('input')!;
    expect(document.activeElement).toBe(input);
    type(input, '未保存的草稿');
    input.setSelectionRange(2, 2);
    expect(document.activeElement).toBe(input);
    await done();
    expect(neighbor.querySelector('input')).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('未保存的草稿');
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 2]);
    expect(neighbor.querySelector('.cz-am-row__head')?.getAttribute('aria-expanded')).toBe('true');
    expect(row.querySelector('.cz-am-row__head')?.getAttribute('aria-expanded')).toBe('true');
    expect(row.textContent).toContain(`采样 ${formatAbsoluteTime(updated)}`);
    expect(row.textContent).not.toContain('刷新中');
    expect(accountStore.getSnapshot()!.rows[0].quota).toMatchObject({ status: 'ok', fetchedAt: updated, checkedAt: updated });
    expect(row.textContent).toContain('82%');
    expect(row.textContent).not.toContain('刷新失败');
    expect(accountStore.getSnapshot()!.rows[1]).toBe(other);
    expect(calls).toEqual(Array(2).fill({ method: 'POST', url: '/api/accounts/refresh', body: { family: 'claude', id: 'default' } }));
  });

  it.each([undefined, null, {}, 'invalid'])('额度接口 limits 非数组（%j）：不抛错，照常显示账号', async limits => {
    routes = {
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
      'GET /api/usage?account=default': () => ({ body: { at: 1, limits } }),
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
      'GET /api/accounts': () => ({ body: list([
        entry({}),
        entry({ id: 'a1', label: '工作', name: 'Bob', active: false, isDefault: false }),
        entry({ id: 'a2', name: null, loggedIn: false, active: false, isDefault: false }),
      ]) }),
      'GET /api/usage?account=default': () => ({ body: { at: 1, limits: [
        { kind: 'session', percent: 32, severity: 'normal', resetsAt: soon },
        { kind: 'weekly', percent: 91, severity: 'warning', resetsAt: null },
      ] } }),
      'GET /api/usage?account=a1': () => ({ status: 500, body: { error: 'x' } }),
    };
    mount(<AccountMenu account={{ name: 'cosyeey', plan: 'Pro' }} />);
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
    routes = { 'GET /api/accounts': () => ({ body: mixedList() }) };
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
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
      'GET /api/usage?account=default': () => ({ body: { at: base, limits: [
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

describe('管理账号面板', () => {
  it('从弹层底部打开：按组列出全部账号（包括没登录 / 已失效），卡片带状态标记与对应操作；Esc 关闭', async () => {
    routes = { 'GET /api/accounts': () => ({ body: mixedList() }) };
    await openManager();
    expect(manager()).not.toBeNull();
    expect(menu()).toBeNull();
    // 八分类固定，右侧一次只渲染选中的服务商。
    expect([...manager()!.querySelectorAll('nav.cz-am-nav [role="tab"] .cz-am-nav__name')].map((n) => n.textContent))
      .toEqual(['Claude 订阅', 'API', 'Antigravity', 'Codex', 'CodeBuddy', 'Kiro', 'DeepSeek', 'Pi']);
    expect([...manager()!.querySelectorAll('section.cz-am-main')].map((s) => s.getAttribute('aria-label'))).toEqual(['Claude 订阅']);
    expect(cards('Claude 订阅').length).toBe(4);
    expect(section('Claude 订阅')!.querySelector('.cz-am-main__count')?.textContent).toBe('4 个 · 4 个在额度面板');
    // 每组有自己的添加按钮
    expect(btnIn(section('Claude 订阅'), '用 claude.ai 登录')).toBeDefined();
    // 点导航切到 API：右侧换成 API 组，只有「添加 API 账号」；Kiro 是独立分区
    expect(btnIn(section('API'), '添加 API 账号')).toBeDefined();
    expect(btnIn(section('API'), '登录 Kiro')).toBeUndefined();
    expect([...manager()!.querySelectorAll('section.cz-am-main')].map((s) => s.getAttribute('aria-label'))).toEqual(['API']);
    expect(btnIn(section('Kiro'), '登录 Kiro')).toBeDefined();
    const kiro = cardOf('Kiro', 'Kiro 主号')!;
    expect(kiro.textContent).toContain('额度未知');
    click(kiro.querySelector('.cz-am-row__head')!);
    expect(kiro.querySelector('[data-testid="quota-skeleton"], [title="额度读取失败"]')).toBeNull();

    const cur = cardOf('Claude 订阅', 'cosyeey')!;
    expect(cur.classList.contains('is-active')).toBe(true);
    expect(cur.querySelector('.ui-badge')?.textContent).toBe('当前');
    const curMenu = await menuLabelsOf(cur);
    expect(curMenu).not.toContain('切换');
    expect(curMenu).not.toContain('改名'); // 默认账号不能改名
    await openRowMenu(cur);
    // 本机默认账号保护不等同于普通当前账号。
    expect(menuItem('移除')!.hasAttribute('data-disabled')).toBe(true);
    press(document, 'Escape');
    await flush();

    const bob = cardOf('Claude 订阅', 'Bob')!;
    expect(bob.querySelector('.cz-am-sub')?.textContent).toBe('工作');
    const bobMenu = await menuLabelsOf(bob);
    expect(bobMenu).not.toContain('切换'); // 全局切换已取消，账号只在会话里切
    expect(bobMenu).toContain('改名');
    await openRowMenu(bob);
    expect(menuItem('移除')!.hasAttribute('data-disabled')).toBe(false);
    press(document, 'Escape');
    await flush();

    // 没登录 / 登录已失效：第二行只有一段文字和一个主按钮，更多操作在 ⋯ 里
    const off = cardOf('Claude 订阅', '没登录')!;
    expect(off.classList.contains('is-off')).toBe(true);
    expect(off.querySelector('.cz-am-problem')?.textContent).toContain('需要登录');
    expect([...off.querySelectorAll('.cz-am-problem button')].map((b) => b.textContent)).toEqual(['重新登录']);
    expect(await menuLabelsOf(off)).not.toContain('切换');
    const exp = cardOf('Claude 订阅', 'Expired')!;
    expect(exp.querySelector('.cz-am-problem')?.textContent).toContain('登录已失效');
    expect(btnIn(exp.querySelector('.cz-am-problem'), '重新登录')).toBeDefined();

    press(document, 'Escape');
    await flush();
    expect(manager()).toBeNull();
  });

  it('卡片显示全部额度，一条一行带重置时间；读取失败显示淡提示', async () => {
    const soon = Date.now() + (2 * 60 + 14) * 60_000;
    routes = {
      'GET /api/accounts': () => ({ body: list([entry({}), entry({ id: 'a1', name: 'Bob', active: false, isDefault: false })]) }),
      'GET /api/usage?account=default': () => ({ body: { at: 1, limits: [
        { kind: 'session', percent: 32, severity: 'normal', resetsAt: soon },
        { kind: 'weekly', percent: 91, severity: 'warning', resetsAt: null },
      ] } }),
      'GET /api/usage?account=a1': () => ({ status: 500, body: { error: 'x' } }),
    };
    await openManager();
    // 行默认展开，直接显示各窗口剩余额度与重置时间（展开时不重复显示行头汇总）
    const c0 = cardOf('Claude 订阅', 'cosyeey')!;
    expect(c0.querySelector('.cz-am-row__head')?.getAttribute('aria-expanded')).toBe('true');
    expect(c0.querySelector('.cz-am-pct')).toBeNull();
    const lines = [...c0.querySelectorAll('.cz-acctq__line')];
    expect(lines.map((l) => l.querySelector('.cz-acctq__name')?.textContent)).toEqual(['5h', '本周']);
    expect(lines[0].textContent).toContain('剩余68%');
    expect(lines[0].querySelector('.cz-acctq__reset')?.textContent).toContain('2小时14分后重置');
    expect(lines[1].classList.contains('is-critical')).toBe(true);
    expect(lines[1].textContent).toContain('剩余9%');
    // 点行头收起后显示汇总剩余，再点重新展开
    click(c0.querySelector('.cz-am-row__head')!);
    expect(c0.querySelector('.cz-am-row__head')?.getAttribute('aria-expanded')).toBe('false');
    expect(c0.querySelector('.cz-am-detail')).toBeNull();
    expect(c0.querySelector('.cz-am-pct')?.textContent).toBe('9%');
    click(c0.querySelector('.cz-am-row__head')!);
    expect(c0.querySelector('.cz-am-row__head')?.getAttribute('aria-expanded')).toBe('true');
    // Bob 也默认展开，直接显示读取失败提示
    expect(cardOf('Claude 订阅', 'Bob')!.textContent).toContain('额度读取失败');
    expect(calls.map(c => c.url)).toEqual(['/api/vault/status', '/api/accounts/snapshot']);
  });

  it('账号到期时间：显示推算订阅到期与登录有效期（正常 / 7天内警告）；已失效改成标记；API 只显示计费说明', async () => {
    vi.useFakeTimers();
    const now = new Date(2026, 10, 24, 12, 0).getTime();
    vi.setSystemTime(now);
    const DAY = 24 * 3_600_000;
    routes = {
      'GET /api/accounts': () => ({ body: list([
        entry({ id: 'default', subscribedAt: new Date(2026, 10, 9).getTime(), loginExpiresAt: new Date(2026, 11, 16).getTime() }),
        entry({ id: 'a1', name: 'WarnUser', active: false, isDefault: false, subscribedAt: null, loginExpiresAt: now + 3 * DAY }),
        entry({ id: 'a2', name: 'ExpUser', active: false, isDefault: false, plan: null, subscribedAt: new Date(2026, 10, 9).getTime(), loginExpiresAt: now - 1000 }),
        entry({ id: 'a3', name: 'ApiAcc', plan: 'API', active: false, isDefault: false, subscribedAt: new Date(2026, 10, 9).getTime(), loginExpiresAt: now + 20 * DAY, api: { baseUrl: '', authType: 'apiKey', keyHint: '1234' } }),
      ]) }),
      'GET /api/usage?account=default': () => ({ body: { at: now, limits: [] } }),
      'GET /api/usage?account=a1': () => ({ body: { at: now, limits: [] } }),
    };
    try {
      await openManager();
      // 详情默认展开，到期信息直接可见
      const meta = (sec: string, name: string) =>
        [...(cardOf(sec, name)?.querySelectorAll('.cz-am-detail__meta:not(.cz-am-sample) > span') ?? [])].map((s) => s.textContent);
      expect(meta('Claude 订阅', 'cosyeey')).toEqual(['订阅约 12/09 到期', '登录至 12/16']);
      expect(cardOf('Claude 订阅', 'cosyeey')!.querySelector('.cz-am-detail__meta:not(.cz-am-sample) > span')?.getAttribute('title')).toContain('按订阅开始日 2026/11/09 每月推算');
      expect(meta('Claude 订阅', 'WarnUser')).toEqual(['登录 3 天后失效']);
      expect(cardOf('Claude 订阅', 'WarnUser')!.querySelector('.cz-am-detail__meta .is-warn')).not.toBeNull();
      const exp = cardOf('Claude 订阅', 'ExpUser')!;
      expect(meta('Claude 订阅', 'ExpUser')).toEqual([]);
      expect(exp.querySelector('.cz-am-detail__meta:not(.cz-am-sample)')).toBeNull();
      expect(exp.querySelector('.cz-am-sample')?.textContent).toContain('登录到期');
      expect(exp.querySelector('.cz-am-problem')?.textContent).toContain('登录已失效');
      expect(meta('API', 'ApiAcc')).toEqual(['按量计费 · 未配置模型映射']);
      // 已失效的账号不取额度，也不在弹层里
      expect(calls.some((c) => c.url === '/api/usage?account=a2')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('有隐藏的重复账号时显示提示，点「清理」调用 dedupe 并刷新列表，报告跳过的个数', async () => {
    let dup = 2;
    routes = {
      'GET /api/accounts': () => ({ body: { ...list([entry({})]), duplicates: dup } }),
      'POST /api/accounts/dedupe': () => {
        dup = 1;
        return { body: { removed: 1, skipped: 1 } };
      },
    };
    await openManager();
    const note = () => section('Claude 订阅')!.querySelector('.cz-acct-dup');
    expect(note()?.textContent).toContain('有 2 个重复的账号已隐藏');
    click(btnIn(note(), '清理')!);
    await flush();
    expect(calls.some((c) => c.method === 'POST' && c.url === '/api/accounts/dedupe')).toBe(true);
    expect(note()!.textContent).toContain('有 1 个重复的账号已隐藏');
    expect(note()!.textContent).toContain('已清理 1 个；1 个正在使用');
    // 剩下的 1 个就是刚才跳过的那个：不再给「清理」按钮
    expect(btnIn(note(), '清理')).toBeUndefined();
  });

  it('没有重复账号时不显示清理提示', async () => {
    routes = { 'GET /api/accounts': () => ({ body: list([entry({})]) }) };
    await openManager();
    expect(document.querySelector('.cz-acct-dup')).toBeNull();
  });

  it.each(['切换分类', '关闭管理页'])('读取登录进度时%s：迟到的响应不打开弹窗或发起登录', async action => {
    routes = { 'GET /api/accounts': () => ({ body: mixedList() }) };
    await openManager();
    let release!: () => void;
    const delay = new Promise<void>(resolve => { release = resolve; });
    const request = fetch;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const response = request(url, init);
      if (url === '/api/accounts/current-login?family=claude') await delay;
      return response;
    });
    calls.length = 0;
    click(btnIn(cardOf('Claude 订阅', '没登录'), '重新登录')!);
    expect(calls.map(c => c.url)).toEqual(['/api/accounts/current-login?family=claude']);
    if (action === '切换分类') section('API');
    else click(manager()!.querySelector('[aria-label="关闭"]')!);
    await flush();
    await act(async () => { release(); });
    await flush();
    expect(dlg()).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('没登录的账号点「重新登录」：带 accountId 发起登录，对话框叠在面板上', async () => {
    routes = {
      'GET /api/accounts': () => ({ body: list([entry({}), entry({ id: 'a1', label: '工作', name: null, loggedIn: false, active: false, isDefault: false })]) }),
      'POST /api/accounts/login': () => ({ body: { loginId: 'L1', status: 'waiting', url: 'https://claude.ai/oauth/authorize?x=1', accountId: null, error: null } }),
    };
    await openManager();
    click(btnIn(cardOf('Claude 订阅', '工作'), '重新登录')!);
    await flush();
    expect(calls.find((c) => c.url === '/api/accounts/login')?.body).toEqual({ accountId: 'a1' });
    expect(calls.some((c) => c.url === '/api/accounts/switch')).toBe(false);
    expect(dlg()!.textContent).toContain('重新登录：工作');
    expect(dlg()!.querySelector('a')?.getAttribute('href')).toBe('https://claude.ai/oauth/authorize?x=1');
    // 面板还在下面
    expect(manager()).not.toBeNull();
  });

  it('Claude 订阅「续期」菜单项：正常 / 临期 / 失效 / 停用均在「用量」下方显示，非 Claude 订阅不显示', async () => {
    const now = Date.now();
    const DAY = 24 * 3_600_000;
    routes = {
      'GET /api/accounts': () => ({
        body: list([
          entry({ id: 'default', name: 'NormalUser', loginExpiresAt: now + 20 * DAY }),
          entry({ id: 'a1', name: 'WarnUser', active: false, isDefault: false, loginExpiresAt: now + 3 * DAY }),
          entry({ id: 'a2', name: 'ExpUser', active: false, isDefault: false, loginExpiresAt: now - 1000 }),
          entry({ id: 'a3', name: 'OffUser', active: false, isDefault: false, disabled: true, loginExpiresAt: now + 20 * DAY }),
          { ...apiEntry, id: 'api1' },
          entry({ id: 'k1', name: 'Kiro 主号', plan: 'Kiro', active: false, isDefault: false, kiro: { method: 'builderId', proxy: 'ready', error: null, credential: 'ok' } }),
        ]),
      }),
      'GET /api/agy-accounts': () => ({
        body: {
          installed: true,
          list: [{ id: 'g1', label: 'AgyUser', email: 'agy@example.com', plan: 'Pro', loggedIn: true, active: true, running: 0, quota: null }],
          login: null,
        },
      }),
      'GET /api/codex-accounts': () => ({
        body: {
          installed: true,
          active: 'x1',
          list: [{ id: 'x1', label: 'CodexUser', email: 'cx@example.com', plan: 'Plus', loggedIn: true, active: true, isDefault: true, running: 0, authMode: 'chatgpt', quota: null }],
          login: null,
        },
      }),
      'GET /api/usage?account=default': () => ({ body: { at: now, limits: [] } }),
      'GET /api/usage?account=a1': () => ({ body: { at: now, limits: [] } }),
    };
    await openManager();
    for (const name of ['NormalUser', 'WarnUser', 'ExpUser', 'OffUser']) {
      const labels = await menuLabelsOf(cardOf('Claude 订阅', name)!);
      expect(labels).toContain('续期');
      expect(labels.indexOf('续期')).toBe(labels.indexOf('用量') + 1);
    }
    expect(await menuLabelsOf(cardOf('API', '代理')!)).not.toContain('续期');
    expect(await menuLabelsOf(cardOf('Kiro', 'Kiro 主号')!)).not.toContain('续期');
    expect(await menuLabelsOf(cardOf('Antigravity', 'AgyUser')!)).not.toContain('续期');
    expect(await menuLabelsOf(cardOf('Codex', 'CodexUser')!)).not.toContain('续期');
  });

  it('点「续期」对目标账号发起重登，模拟授权成功后刷新列表并更新有效期', async () => {
    vi.useFakeTimers();
    const now = new Date(2026, 10, 24, 12, 0).getTime();
    vi.setSystemTime(now);
    const DAY = 24 * 3_600_000;
    const renewedAt = new Date(2026, 11, 28, 12, 0).getTime();
    const accounts: AccountEntry[] = [
      entry({ id: 'default', name: 'NormalUser', loginExpiresAt: new Date(2026, 11, 20).getTime() }),
      entry({ id: 'a1', label: '工作', name: 'WarnUser', active: false, isDefault: false, loginExpiresAt: now + 3 * DAY }),
    ];
    let renewed = false;
    routes = {
      'GET /api/accounts': () => ({ body: list(accounts.map((a) => (a.id === 'a1' && renewed ? { ...a, loginExpiresAt: renewedAt } : a))) }),
      'GET /api/usage?account=default': () => ({ body: { at: now, limits: [] } }),
      'GET /api/usage?account=a1': () => ({ body: { at: now, limits: [] } }),
      'POST /api/accounts/login': () => ({ body: { loginId: 'L-renew', status: 'waiting', url: 'https://claude.ai/oauth/authorize?renew=1', accountId: 'a1', error: null } }),
      'GET /api/accounts/login/L-renew': () => {
        renewed = true;
        accountStore.apply(fixtureDelta(routes));
        return { body: { loginId: 'L-renew', status: 'done', url: 'https://claude.ai/oauth/authorize?renew=1', accountId: 'a1', error: null } };
      },
    };
    try {
      await openManager();
      const metaOf = (name: string) =>
        [...(cardOf('Claude 订阅', name)?.querySelectorAll('.cz-am-detail__meta:not(.cz-am-sample) > span') ?? [])].map((s) => s.textContent);
      expect(metaOf('WarnUser')).toEqual(['登录 3 天后失效']);
      expect(cardOf('Claude 订阅', 'WarnUser')!.querySelector('.cz-am-detail__meta .is-warn')).not.toBeNull();

      await rowAct(cardOf('Claude 订阅', 'WarnUser')!, '续期');
      expect(calls.find((c) => c.url === '/api/accounts/login')?.body).toEqual({ accountId: 'a1' });
      expect(calls.some((c) => c.url === '/api/accounts/switch')).toBe(false);
      expect(dlg()!.textContent).toContain('重新登录：WarnUser');
      expect(dlg()!.querySelector('a')?.getAttribute('href')).toBe('https://claude.ai/oauth/authorize?renew=1');
      expect(manager()).not.toBeNull();

      await act(async () => { vi.advanceTimersByTime(1100); });
      await flush();
      expect(dlg()!.textContent).toContain('登录成功');

      click(dlgBtn('完成'));
      await act(async () => { vi.advanceTimersByTime(500); });
      await flush();
      expect(dlg()).toBeNull();
      expect(reload).not.toHaveBeenCalled();
      expect(metaOf('WarnUser')).toEqual(['登录至 12/28']);
      expect(cardOf('Claude 订阅', 'WarnUser')!.querySelector('.cz-am-detail__meta .is-warn')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('虚拟机模式：Kiro 账号不提 kiro.rs、不显示额度和模型映射；Agy 只测连通性，不做重置探测', async () => {
    vmMode.on = true;
    try {
      const vm = { method: 'builderId', proxy: 'stopped', error: null, credential: 'unknown', vm: true } as const;
      routes = {
        'GET /api/accounts': () => ({
          body: list([
            entry({ id: 'default', name: 'cosyeey' }),
            entry({ id: 'k1', name: '虚拟机 Kiro', plan: null, active: false, isDefault: false, kiro: { ...vm, kirocli: true },
              modelMap: { custom: false, autoUpdates: true, source: 'kiro.rs' } } as Partial<AccountEntry>),
            entry({ id: 'k2', name: '没登录 Kiro', plan: null, active: false, isDefault: false, loggedIn: false, kiro: { ...vm, kirocli: false, kirocliReason: '还没有登录' } }),
          ]),
        }),
        'GET /api/agy-accounts': () => ({
          body: { installed: true, login: null,
            list: [{ id: 'g1', label: 'AgyUser', email: 'agy@example.com', plan: 'Pro', loggedIn: true, active: true, running: 0, quota: null }] },
        }),
      };
      await openManager();
      expect(btnIn(section('Kiro'), '查看 kiro.rs / Kiro CLI 状态')).toBeUndefined();
      expect(section('Kiro')!.textContent).not.toContain('代理');
      expect(section('Kiro')!.textContent).toContain('2 个 · 0 个在额度面板');
      const labels = await menuLabelsOf(cardOf('Kiro', '虚拟机 Kiro')!);
      expect(labels).toEqual(expect.arrayContaining(['设为 Kiro CLI 默认', '测试连通性', '重新登录']));
      expect(labels).not.toContain('设为委派默认');
      expect(labels).not.toContain('模型映射');
      expect(cardOf('Kiro', '没登录 Kiro')!.textContent).toContain('需要登录');
      const agy = await menuLabelsOf(cardOf('Antigravity', 'AgyUser')!);
      expect(agy).toContain('测试连通性');
      expect(agy).not.toContain('自动探测');
      calls.length = 0;
      await rowAct(cardOf('Antigravity', 'AgyUser')!, '测试连通性');
      expect(calls.map((c) => c.url).filter((u) => u.includes('probe'))).toEqual([]);
      expect(calls.map((c) => c.url).some((u) => u.includes('/api/agy-accounts/test'))).toBe(true);
    } finally { vmMode.on = false; }
  });

  it('从停止提示跳来：直接打开管理面板，定位到账号所在分组和那一行；手动再开时不再定位', async () => {
    routes = {
      'GET /api/accounts': () => ({ body: list([
        entry({ id: 'default', name: 'cosyeey' }),
        entry({ id: 'a1', name: '网关', plan: null, active: false, isDefault: false, api: { baseUrl: 'https://gw.example' } } as Partial<AccountEntry>),
        entry({ id: 'k1', name: 'Kiro 号', plan: null, active: false, isDefault: false, loggedIn: false,
          kiro: { method: 'builderId', proxy: 'stopped', error: null, credential: 'unknown' } } as Partial<AccountEntry>),
      ]) }),
    };
    const el = (focus: AccountsFocus | null, seq = 0) => <AccountMenu account={{ name: 'cosyeey', plan: 'Pro' }} focusRequest={focus && { focus, seq }} />;
    const shown = () => manager()?.querySelector('section.cz-am-main')?.getAttribute('aria-label');
    const located = () => [...document.querySelectorAll<HTMLElement>('[data-located]')].map((r) => r.dataset.row);
    mount(el(null));
    expect(manager()).toBeNull();
    for (const [i, [type, accountId, title]] of ([['claude', 'a1', 'API'], ['kirocli', 'k1', 'Kiro'], ['claude', 'default', 'Claude 订阅']] as const).entries()) {
      act(() => root!.render(el({ type, accountId }, i + 1)));
      await flush();
      expect(shown()).toBe(title);
      expect(located()).toEqual([`c:${accountId}`]);
      expect(document.activeElement?.closest('[data-row]')?.getAttribute('data-row')).toBe(`c:${accountId}`);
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
        'GET /api/accounts': () => ({ body: list([entry({})]) }),
        'GET /api/codex-accounts': () => ({ body: { installed: false, login: null, list: [] } }),
        'POST /api/components/codex/update': () => ({ status, body: status === 200 ? now : { error: '仅限本机' } }),
        'GET /api/components': () => ({ body: { list: [now] } }),
      };
      mount(<AccountMenu account={{ name: 'cosyeey', plan: 'Pro' }} focusRequest={{ focus: { type: 'codex', install: true }, seq: 1 }} />);
      await flush();
      const box = () => manager()!.querySelector<HTMLElement>('.cz-am-install')!;
      const go = async () => { click(box().querySelector('button')!); await flush(); };
      const poll = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(1000); }); await flush(); };
      expect(box().textContent).toBe('没有安装 Codex CLI安装');
      await go();
      expect(box().querySelector('[role="alert"]')?.textContent).toBe('远程连接时不能安装，请在运行 Cosyee 的电脑上操作。');
      status = 200;
      await go();
      expect(box().textContent).toBe('正在安装 Codex CLI…安装中…');
      expect(box().querySelector('button')!.disabled).toBe(true);
      now = codex({ job: { state: 'failed', error: '下载超时' } });
      await poll();
      expect(box().querySelector('[role="alert"]')?.textContent).toBe('Codex CLI 安装失败：下载超时');
      now = codex({ job: { state: 'running' } });
      await go();
      now = codex({ installed: true });
      await poll();
      expect(box().textContent).toBe('Codex CLI 已安装');
    } finally { vi.useRealTimers(); }
  });

  it('Kiro 组：「登录 Kiro」打开 Kiro 添加对话框（不是 API Key 表单）；API 组只有「添加 API 账号」', async () => {
    const kiroStatus = (): KiroLoginStatus => ({
      enabled: true, installed: true, job: null,
      imports: { kiroIde: false, kiroCli: false },
      login: null,
    });
    routes = {
      'GET /api/accounts': () => ({ body: list([entry({}), apiEntry]) }),
      'GET /api/usage?account=default': () => ({ body: { at: 1, limits: [] } }),
      'GET /api/kiro?loginOnly=1': () => ({ body: kiroStatus() }),
    };
    await openManager();
    const actsOf = (t: string) => [...section(t)!.querySelectorAll<HTMLButtonElement>('.cz-am-head-acts button')].map((b) => b.textContent);
    expect(actsOf('API')).toEqual(['展示分组', '添加 API 账号']);
    expect(actsOf('Kiro')).toEqual(['展示分组', '登录 Kiro']);
    expect(calls.map(c => c.url)).toEqual(['/api/vault/status', '/api/accounts/snapshot']);

    click(btnIn(section('Kiro'), '登录 Kiro')!);
    await flush();
    const d = dlg()!;
    expect(d.getAttribute('aria-label')).toBe('添加 Kiro 账号');
    expect(calls.slice(2)).toEqual([{ method: 'GET', url: '/api/kiro?loginOnly=1', body: undefined }]);
    // Kiro 的登录方式（API Key 表单里没有）
    expect([...d.querySelectorAll('[role="radio"]')].some((b) => b.textContent?.includes('AWS Builder ID'))).toBe(true);
    // 正式添加流程顶部有服务商切换和 Claude 方式切换，且默认选中 Kiro
    expect(d.querySelector('[aria-label="添加到"]')).not.toBeNull();
    expect(d.querySelector('[role="radiogroup"][aria-label="添加方式"] [data-method="kiro"]')?.getAttribute('aria-checked')).toBe('true');
  });

  it('API 组：卡片副标题是主机名、不取额度；「添加 API Key」直接打开 API 表单并提交 Base URL / 密钥', async () => {
    routes = {
      'GET /api/accounts': () => ({ body: list([entry({}), apiEntry]) }),
      'GET /api/usage?account=default': () => ({ body: { at: 1, limits: [] } }),
      'POST /api/accounts/api': () => ({ body: { ok: true, id: 'a3' } }),
    };
    await openManager();
    expect(entrySubtitle(apiEntry)).toBe('proxy.example.com');
    const card = cardOf('API', '代理')!;
    expect(card.querySelector('.cz-am-sub')?.textContent).toBe('proxy.example.com');
    const apiMenu = await menuLabelsOf(card);
    expect(apiMenu).toContain('编辑');
    expect(apiMenu).not.toContain('改名'); // API 账号在编辑里改名
    expect(calls.map(c => c.url)).toEqual(['/api/vault/status', '/api/accounts/snapshot']);

    click(btnIn(section('API'), '添加 API 账号')!);
    await flush();
    const d = dlg()!;
    // 正式添加流程顶部有「添加方式」切换，且默认选中 API Key
    expect(d.querySelector('[role="radiogroup"][aria-label="添加方式"] [data-method="api"]')?.getAttribute('aria-checked')).toBe('true');
    // 主字段：备注名 / 标签 / Base URL / API Key（排除模型映射表里的输入框）
    const inputs = [...d.querySelectorAll<HTMLInputElement>('input')].filter((i) => !i.closest('.cz-mmap'));
    expect(inputs.length).toBe(4);
    expect(dlgBtn('添加账号').disabled).toBe(true); // 没填密钥
    type(inputs[2], 'sk-test-123456789');
    expect(dlgBtn('添加账号').disabled).toBe(true); // 新建必须填地址
    type(inputs[1], 'https://gw.example.com/');
    click([...d.querySelectorAll<HTMLButtonElement>('[aria-label="认证方式"] button')].find((b) => b.textContent?.trim() === 'Bearer')!);
    click(dlgBtn('添加账号'));
    await flush();
    expect(calls.find((c) => c.url === '/api/accounts/api')?.body).toEqual({
      label: '', baseUrl: 'https://gw.example.com/', apiKey: 'sk-test-123456789', authType: 'authToken', models: null, tag: '',
    });
    expect(dlg()!.textContent).toContain('已添加');
    expect(dlgBtn('切换到该账号')).toBeUndefined();
  });

  it('修改 API 账号：原地址和密钥不回填，留空获取模型、保存均省略；保存后回到面板', async () => {
    routes = {
      'GET /api/accounts': () => ({ body: list([entry({}), apiEntry]) }),
      'GET /api/usage?account=default': () => ({ body: { at: 1, limits: [] } }),
      'POST /api/accounts/api': () => ({ body: { ok: true, id: 'a2' } }),
      'POST /api/accounts/api/models': () => ({ body: { models: ['test'], url: 'https://proxy.example.com/private' } }),
    };
    await openManager();
    await rowAct(cardOf('API', '代理')!, '编辑');
    const d = dlg()!;
    expect(d.textContent).toContain('修改 API 账号：代理');
    expect(d.querySelector('[role="radiogroup"][aria-label="添加方式"]')).toBeNull();
    expect(d.querySelector('[aria-label="添加到"]')).toBeNull();
    const inputs = [...d.querySelectorAll<HTMLInputElement>('input')].filter((i) => !i.closest('.cz-mmap'));
    expect(inputs[1].value).toBe('');
    expect(inputs[2].value).toBe('');
    expect(inputs[2].placeholder).toContain('留空则不修改');
    expect(d.innerHTML).not.toContain('3456');
    type(inputs[1], 'https://new.example.com');
    expect(dlgBtn('保存修改').disabled).toBe(true);
    click(dlgBtn('获取模型列表'));
    await flush();
    expect(calls.some(c => c.url.endsWith('/models'))).toBe(false);
    type(inputs[1], '');
    click(dlgBtn('获取模型列表'));
    await flush();
    expect(calls.find(c => c.url.endsWith('/models'))?.body).toEqual({ id: 'a2', authType: 'authToken' });
    expect(d.textContent).toContain('拉到 1 个模型');
    expect(d.innerHTML).not.toContain('proxy.example.com');
    click(dlgBtn('保存修改'));
    await flush();
    await act(async () => { await new Promise((r) => setTimeout(r, 350)); });
    // 该账号没配映射，映射表也没动过 → models: null（显式清空，服务端规范化后仍是「没有映射」）
    expect(calls.find((c) => c.url === '/api/accounts/api')?.body).toEqual({
      id: 'a2', label: '代理', authType: 'authToken', models: null, tag: '',
    });
    expect(dlg()).toBeNull();
    expect(manager()).not.toBeNull();
  });

  it('API 只换密钥：发现模型和保存不传地址、不查登录进度', async () => {
    routes = {
      'GET /api/accounts': () => ({ body: list([entry({}), apiEntry]) }),
      'POST /api/accounts/api/models': () => ({ body: { models: [] } }),
      'POST /api/accounts/api': () => ({ body: { ok: true, id: 'a2' } }),
    };
    await openManager();
    calls.length = 0;
    await rowAct(cardOf('API', '代理')!, '编辑');
    const inputs = [...dlg()!.querySelectorAll<HTMLInputElement>('input')].filter(i => !i.closest('.cz-mmap'));
    type(inputs[2], 'synthetic-replacement');
    click(dlgBtn('获取模型列表'));
    await flush();
    click(dlgBtn('保存修改'));
    await flush();
    const endpoint = { id: 'a2', authType: 'authToken', apiKey: 'synthetic-replacement' };
    expect(calls).toEqual([
      { method: 'POST', url: '/api/accounts/api/models', body: endpoint },
      { method: 'POST', url: '/api/accounts/api', body: { ...endpoint, label: '代理', models: null, tag: '' } },
    ]);
  });

  it('各分区行菜单改名和类型：菜单卸载后输入框保持焦点并全选，Esc 只退出编辑', async () => {
    const common = { label: '原备注', loggedIn: true, active: false, isDefault: false, plan: null };
    routes = {
      'GET /api/accounts': () => ({ body: list([
        entry({ ...common, id: 'k', name: 'Kiro 主号', apiTag: 'kiro',
          kiro: { method: 'builderId', proxy: 'ready', credential: 'ok', error: null } }),
        { ...apiEntry, ...common, apiTag: 'cb', codebuddy: { accountId: 'cb', loggedIn: true } },
      ]) }),
      'GET /api/pi-accounts': () => ({ body: { installed: true, login: null, list: [
        { ...common, id: 'p', provider: 'demo', providerName: 'Demo', authType: 'apiKey' },
      ] } }),
      'GET /api/dsh-accounts': () => ({ body: { installed: true, login: null, list: [
        { ...common, id: 'd', authMode: 'account' },
      ] } }),
    };
    await openManager();
    const panel = manager();
    const snap = accountStore.getSnapshot()!;
    const empty = { status: 'unknown' as const, checkedAt: null, fetchedAt: null, value: null };
    act(() => accountStore.apply({ baseRevision: snap.revision, revision: snap.revision + 1, removals: [],
      families: { codebuddy: { ...snap.families.codebuddy, installed: true } },
      upserts: [{ family: 'codebuddy', id: 'cb', label: common.label, login: snap.rows[0].login, plan: null,
        unifiedQuota: { family: 'codebuddy', windows: [], sampledAt: null, unavailableReason: 'no_data' },
        active: false, isDefault: false, disabled: false, delegateDefault: false, showInQuota: true, maxRuns: 12,
        displayGroupId: null, quota: empty, credits: empty }] }));
    for (const [group, tag] of [['Kiro', 'kiro'], ['API', 'cb'], ['CodeBuddy', ''], ['DeepSeek', ''], ['Pi', '']]) {
      const row = cards(group)[0];
      const more = row.querySelector('.cz-am-more');
      for (const action of tag ? ['改名', '类型'] : ['改名']) {
        await rowAct(row, action);
        await afterMenuClose();
        const input = row.querySelector('input')!;
        expect(document.activeElement, `${group} ${action}`).toBe(input);
        expect(input.value).toBe(action === '改名' ? common.label : tag);
        expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);
        type(input, '临时输入');
        press(input, 'Escape');
        await flush();
        await afterMenuClose();
        expect(row.querySelector('input')).toBeNull();
        expect(document.activeElement, `${group} ${action} 取消`).toBe(more);
        expect(manager()).toBe(panel);
      }
    }
    expect(calls.map(c => c.url)).toEqual(['/api/vault/status', '/api/accounts/snapshot']);
  });

  // 同一帧既可先经 WS 到达，也可先随 HTTP 回执落地。只延迟回执，不替换缓存或业务回调。
  async function pendingTag(initial: string, draft: string, group = 'Kiro', fail = false, otherTag?: string) {
    const account = entry({ id: 'k', name: '测试主号', apiTag: initial || undefined, active: false, isDefault: false,
      ...(group === 'Kiro' ? { kiro: { method: 'builderId' as const, proxy: 'ready' as const, credential: 'ok' as const, error: null } }
        : { api: apiEntry.api, codebuddy: { accountId: 'cb', loggedIn: true } }) });
    const accounts = [account];
    if (otherTag !== undefined) accounts.push({ ...account, id: 'peer', name: '其他账号', apiTag: otherTag || undefined });
    let frame!: AccountDelta;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    routes = {
      'GET /api/accounts': () => ({ body: list(accounts) }),
      'POST /api/accounts/api-tag': () => {
        account.apiTag = draft.trim().toLowerCase() || undefined;
        frame = fixtureDelta(routes);
        return fail ? { status: 400, body: {} } : { body: { ok: true } };
      },
    };
    const request = fetch;
    const raw = vi.fn(async (url: string, init?: RequestInit) => {
      const response = request(url, init);
      if (url === '/api/accounts/api-tag?accountDelta=1') await gate;
      return response;
    });
    vi.stubGlobal('fetch', raw);
    await openManager();
    const panel = manager()!;
    const previous = cards(group).find(row => row.dataset.row === 'c:k')!;
    await rowAct(previous, '类型');
    await afterMenuClose();
    const input = previous.querySelector('input')!;
    expect(document.activeElement).toBe(input);
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    type(input, draft);
    press(input, 'Enter');
    await flush();
    expect(input.disabled).toBe(true);
    const checkRequests = () => {
      expect(raw.mock.calls.map(([url]) => url)).toEqual(['/api/vault/status', '/api/accounts/snapshot', '/api/accounts/api-tag?accountDelta=1']);
      expect(calls.slice(2)).toEqual([{ method: 'POST', url: '/api/accounts/api-tag', body: { account: 'k', tag: draft.trim() } }]);
    };
    checkRequests();
    return { panel, previous, input, accounts, focus, checkRequests,
      ws: () => act(() => accountStore.apply(frame)),
      update: () => act(() => accountStore.apply(fixtureDelta(routes))),
      finish: async () => { await act(async () => release()); await flush(); await afterMenuClose(); },
    };
  }

  it.each([
    ['HTTP', 'Kiro', 'demo', 'work'], ['WS', 'Kiro', 'demo', ' Work '],
    ['HTTP', 'Kiro', '', 'work'], ['WS', 'Kiro', '', 'work'],
    ['HTTP', 'Kiro', 'demo', ''], ['WS', 'Kiro', 'demo', ''], ['WS', 'API', 'demo', 'work'],
  ])('行内类型保存：%s 先到，%s %s → %s 仅在成功后换组并还焦新按钮一次', async (first, group, initial, draft) => {
    const t = await pendingTag(initial, draft, group);
    const original = t.previous.querySelector('.cz-am-more')!;
    const groupOf = (row: Element) => row.closest('[role="group"]')?.getAttribute('aria-label');
    const changes = vi.fn();
    const off = accountStore.subscribe(changes);
    try {
      if (first === 'WS') {
        t.ws();
        expect(accountStore.getSnapshot()?.revision).toBe(2);
        expect(t.previous.isConnected).toBe(true);
        expect(t.previous.querySelector('input')).toBe(t.input);
        expect(t.input.value).toBe(draft);
        expect(t.input.disabled).toBe(true);
        expect(groupOf(t.previous)).toBe(initial ? `类型 ${initial}` : undefined);
        expect(t.focus).not.toHaveBeenCalled();
      }
      await t.finish();
      if (first === 'HTTP') t.ws();
      expect(changes).toHaveBeenCalledTimes(1);
    } finally { off(); }
    const row = t.panel.querySelector<HTMLElement>('[data-row="c:k"]')!;
    const more = row.querySelector('.cz-am-more');
    expect(groupOf(row)).toBe(draft ? '类型 work' : undefined);
    expect(row.textContent).toContain('测试主号');
    expect(t.panel.querySelector('input')).toBeNull();
    expect(original.isConnected).toBe(false);
    expect(more).not.toBe(original);
    expect(document.activeElement).toBe(more);
    expect(t.focus.mock.contexts).toEqual([more]);
    expect(t.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(accountStore.getSnapshot()?.revision).toBe(2);
    t.accounts[0].label = '无关增量';
    t.update();
    expect(t.focus).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(more);
    t.checkRequests();
  });

  it.each(['', 'peer'])('行内类型保存：等待 HTTP 时其他行改变分组分支（初始 %s），不重挂本行或冻结其他行', async otherTag => {
    const t = await pendingTag('', 'work', 'Kiro', false, otherTag);
    t.ws();
    const peer = t.panel.querySelector('[data-row="c:peer"]')!;
    const list = t.previous.closest<HTMLElement>('.cz-am-list')!;
    list.scrollTop = 31;
    t.accounts[1].apiTag = otherTag ? undefined : 'work';
    t.accounts[1].label = '外部更新';
    t.update();
    expect(t.panel.querySelector('[aria-label="修改类型"]')).toBe(t.input);
    expect(t.input.disabled).toBe(true);
    expect(t.input.value).toBe('work');
    expect(t.panel.querySelector('[data-row="c:peer"]')?.textContent).toContain('外部更新');
    expect(t.panel.querySelector('[data-row="c:peer"] [title="类型：用于账号分组和共享模型映射"]')?.textContent).toBe(otherTag ? undefined : 'work');
    expect(t.focus).not.toHaveBeenCalled();
    await t.finish();
    expect(t.panel.querySelector('input')).toBeNull();
    const target = t.panel.querySelector('[aria-label="类型 work"] [data-row="c:k"] .cz-am-more');
    expect(document.activeElement).toBe(target);
    expect(t.focus.mock.contexts).toEqual([target]);
    expect(list.isConnected).toBe(true);
    expect(list.scrollTop).toBe(31);
    expect(peer.querySelector('.cz-am-more')).not.toBe(document.activeElement);
    t.checkRequests();
  });

  it('行内类型保存：WS 已更新但 HTTP 失败，原编辑器保留草稿，取消后才按真实类型展示', async () => {
    const t = await pendingTag('demo', ' Work ', 'Kiro', true);
    t.ws();
    await t.finish();
    expect(t.panel.querySelector('[role="alert"]')?.textContent).toContain('操作未完成');
    expect(t.previous.querySelector('input')).toBe(t.input);
    expect(t.input.disabled).toBe(false);
    expect(t.input.value).toBe(' Work ');
    expect(document.activeElement).toBe(t.input);
    expect(t.previous.closest('[role="group"]')?.getAttribute('aria-label')).toBe('类型 demo');
    press(t.input, 'Escape');
    expect(t.panel.querySelector('[aria-label="类型 work"] [data-row="c:k"]')).not.toBeNull();
    expect(t.panel.querySelector('input')).toBeNull();
    t.checkRequests();
  });

  it.each(['转焦', '转焦再失焦', '切族', '取消', '重开', '移除', '冲突', '停用', '清空', 'inert', '换分区', '关闭面板'])('行内类型保存：%s 后迟到成功和无关更新不能抢焦或关闭新编辑器', async action => {
    const t = await pendingTag('demo', 'work');
    let next: HTMLInputElement | null = null;
    if (action.startsWith('转焦') || action === '切族') {
      const tab = t.panel.querySelector<HTMLButtonElement>(`[role="tab"][aria-controls="cz-am-panel-${action === '切族' ? 'api' : 'kiro'}"]`)!;
      click(tab);
      expect(document.activeElement).toBe(tab);
      if (action === '转焦再失焦') act(() => tab.blur());
    } else if (action === 'inert') {
      t.panel.setAttribute('inert', '');
    } else if (action === '重开' || action === '取消') {
      act(() => { t.panel.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
      expect(t.input.isConnected).toBe(false);
      if (action === '重开') {
        await rowAct(t.previous, '类型');
        await afterMenuClose();
        next = t.previous.querySelector('input')!;
        type(next, '新草稿');
        expect(document.activeElement).toBe(next);
      }
    } else if (action === '清空') {
      act(() => accountStore.clear());
    } else if (action === '关闭面板') {
      click(t.panel.querySelector('[aria-label="关闭"]')!);
      await afterMenuClose();
      expect(manager()).toBeNull();
    } else {
      t.ws();
      if (action === '换分区') {
        t.accounts[0].kiro = undefined;
        t.accounts[0].api = apiEntry.api;
        t.accounts[0].codebuddy = { accountId: 'cb', loggedIn: true };
      }
      if (action === '移除') t.accounts.pop();
      if (action === '冲突') t.accounts[0].apiTag = 'other';
      if (action === '停用') t.accounts[0].disabled = true;
      t.update();
    }
    const active = document.activeElement;
    t.focus.mockClear();
    await t.finish();
    if (action !== '清空' && t.accounts.length) {
      t.accounts[0].apiTag = 'work';
      t.accounts[0].disabled = false;
      t.accounts[0].label = '延后增量';
      t.update();
    }
    expect(t.focus).not.toHaveBeenCalled();
    if (action === '关闭面板') {
      expect(manager()).toBeNull();
      expect(t.input.isConnected).toBe(false);
    } else {
      expect(manager()).toBe(t.panel);
      expect(t.panel.querySelector('input')).toBe(next);
    }
    if (next) expect(next.value).toBe('新草稿');
    if (action === '转焦' || action === '切族' || next) expect(document.activeElement).toBe(active);
    t.checkRequests();
  });

  it('行内类型保存：非法类型保留错误与草稿，修正后点击保存，原值也照常提交并还焦', async () => {
    const account = entry({ id: 'k', name: '测试主号', apiTag: 'demo', active: false, isDefault: false,
      kiro: { method: 'builderId', proxy: 'ready', credential: 'ok', error: null } });
    let valid = false;
    routes = {
      'GET /api/accounts': () => ({ body: list([account]) }),
      'POST /api/accounts/api-tag': () => valid ? { body: { ok: true } } : { status: 400, body: { error: '非法类型' } },
    };
    await openManager();
    const row = cards('Kiro')[0];
    const more = row.querySelector('.cz-am-more');
    await rowAct(row, '类型');
    await afterMenuClose();
    const input = row.querySelector('input')!;
    type(input, 'invalid/tag');
    for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
      const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...ime });
      act(() => { input.dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(false);
      expect(calls).toHaveLength(2);
    }
    press(input, 'Enter');
    await flush();
    expect(manager()?.querySelector('[role="alert"]')?.textContent).toContain('操作未完成');
    expect(row.querySelector('input')).toBe(input);
    expect(input.value).toBe('invalid/tag');
    expect(input.disabled).toBe(false);
    expect(document.activeElement).toBe(input);
    valid = true;
    type(input, ' demo ');
    click(row.querySelector('[aria-label="保存类型"]')!);
    await flush();
    await afterMenuClose();
    expect(row.querySelector('input')).toBeNull();
    expect(document.activeElement).toBe(more);
    expect(manager()?.querySelector('[role="alert"]')).toBeNull();
    expect(accountStore.getSnapshot()?.revision).toBe(1);
    expect(calls.slice(2)).toEqual(['invalid/tag', 'demo'].map(tag => ({
      method: 'POST', url: '/api/accounts/api-tag', body: { account: 'k', tag },
    })));
  });

  it('改名：Esc 只取消改名不关面板，Enter 保存；移除走居中确认卡（Esc 只收起确认）', async () => {
    let accts = [entry({}), entry({ id: 'a1', label: '工作', name: 'Bob', active: false, isDefault: false })];
    routes = {
      'GET /api/accounts': () => ({ body: list(accts) }),
      'POST /api/accounts/label': (b) => {
        const { id, label } = b as { id: string; label: string };
        accts = accts.map((x) => (x.id === id ? { ...x, label } : x));
        return { body: { ok: true } };
      },
      'GET /api/account-usage?family=claude&id=a1': () => ({ body: { running: 0, boundSessions: 0, isDefault: false, delegateDefault: [] } }),
      'POST /api/accounts/remove': (b) => {
        accts = accts.filter((x) => x.id !== (b as { id: string }).id);
        return { body: { ok: true } };
      },
    };
    await openManager();
    const more = cardOf('Claude 订阅', 'Bob')!.querySelector('.cz-am-more');
    await rowAct(cardOf('Claude 订阅', 'Bob')!, '改名');
    await afterMenuClose();
    const inp = manager()!.querySelector<HTMLInputElement>('[aria-label="修改备注名"]')!;
    expect(document.activeElement).toBe(inp);
    expect([inp.selectionStart, inp.selectionEnd]).toEqual([0, inp.value.length]);
    expect(inp.value).toBe('工作');
    press(inp, 'Escape');
    await flush();
    expect(manager()!.querySelector('[aria-label="修改备注名"]')).toBeNull();
    expect(manager()).not.toBeNull();

    expect(document.activeElement).toBe(more);
    await rowAct(cardOf('Claude 订阅', 'Bob')!, '改名');
    await afterMenuClose();
    const inp2 = manager()!.querySelector<HTMLInputElement>('[aria-label="修改备注名"]')!;
    expect(document.activeElement).toBe(inp2);
    type(inp2, '团队');
    press(inp2, 'Enter');
    await flush();
    await afterMenuClose();
    expect(document.activeElement).toBe(more);
    expect(calls.find((c) => c.url === '/api/accounts/label')?.body).toEqual({ id: 'a1', label: '团队' });
    expect(cardOf('Claude 订阅', 'Bob')!.querySelector('.cz-am-sub')?.textContent).toBe('团队');

    // 移除：菜单里点「移除」只弹出居中确认卡，不会直接删；Esc 只收起确认
    const card = () => document.querySelector('[role="alertdialog"]');
    await rowAct(cardOf('Claude 订阅', 'Bob')!, '移除');
    expect(card()?.textContent).toContain('移除账号「Bob」？');
    expect(calls.some((c) => c.url === '/api/accounts/remove')).toBe(false);
    press(document, 'Escape');
    await flush();
    expect(card()).toBeNull();
    expect(manager()).not.toBeNull();

    await rowAct(cardOf('Claude 订阅', 'Bob')!, '移除');
    click(btnIn(card(), '移除账号')!);
    await flush();
    expect(calls.find((c) => c.url === '/api/accounts/remove')?.body).toEqual({ id: 'a1' });
    expect(cardOf('Claude 订阅', 'Bob')).toBeUndefined();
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
  const agyEntry = (over: Partial<AgyAccountEntry>): AgyAccountEntry => ({
    id: 'g1', label: '', plan: 'Google AI Pro', loggedIn: true, active: true, isDefault: false, running: 0, ...over,
    email: over.email !== undefined ? over.email : over.id ? null : 'main@example.com',
  });
  const agyList = (l: AgyAccountEntry[], installed = true, login: AccountLogin | null = null): AgyAccountList => ({
    installed, list: l, login,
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
    routes = { 'GET /api/accounts': () => ({ body: list([entry({})]) }) };
    await openMenu();
    expect(menu()!.querySelector('[aria-label="Antigravity"]')).toBeNull();
    expect(picks().length).toBe(1);
    act(() => root?.unmount());
    accountStore.clear();

    routes = {
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
      'GET /api/agy-accounts': () => ({ body: agyList([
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
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
      'GET /api/agy-accounts': () => ({ body: agyList([]) }),
    };
    await openMenu();
    expect(menu()!.querySelector('[aria-label="Antigravity"]')).toBeNull();
    expect(menu()!.querySelector('.cz-qb-list [class*="__menu-sep"]')).toBeNull();

    click(button('管理账号')!);
    await flush();
    const mgr = section('Antigravity')!;
    expect(cards('Antigravity').length).toBe(0);
    expect(mgr.querySelector('.cz-am-empty')?.textContent).toBe('还没有 Antigravity 账号');
    expect(mgr.querySelector('.cz-am-main__count')?.textContent).toBe('0 个 · 0 个在额度面板');
    expect(btnIn(mgr, '登录 Antigravity')).toBeDefined();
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
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
      'GET /api/agy-accounts': () => ({ body: agyList([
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

    click(button('管理账号')!);
    await flush();
    const card = cardOf('Antigravity', 'me@example.com')!;
    // 默认展开，行头不显示汇总细条，详情按模型组列出全部窗口（剩余口径）
    expect(card.querySelector('.cz-am-row__head')?.getAttribute('aria-expanded')).toBe('true');
    expect(card.querySelector('.cz-am-row__head [role="progressbar"]')).toBeNull();
    const bars = [...card.querySelectorAll('.cz-am-detail [role="progressbar"]')];
    expect(bars.map((b) => b.getAttribute('aria-label'))).toEqual(['Gemini 5h剩余', 'Gemini 本周剩余', 'Claude · GPT 5h剩余']);
    expect(bars.map((b) => b.getAttribute('aria-valuenow'))).toEqual(['88', '15', '0']);
    expect([...card.querySelectorAll('.cz-acctq__grp-name')].map((g) => g.textContent)).toEqual(['Gemini', 'Claude · GPT']);
    expect(card.querySelector('.cz-acctq__line.is-warning')?.textContent).toContain('剩余15%');
    expect(card.querySelector('.cz-acctq__updated')?.textContent).toContain('更新');
    // 收起后行头显示汇总细条：最紧张窗口（Claude · GPT 5h）剩余 0%
    click(card.querySelector('.cz-am-row__head')!);
    expect(card.querySelector('.cz-am-row__head [role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('0');
    // 没登录：第二行只有「需要登录」和「重新登录」，不显示额度（异常行不再显示邮箱副标题）
    const off = cardOf('Antigravity', '工作')!;
    expect(off.querySelector('.cz-am-problem')?.textContent).toContain('需要登录');
    expect(off.querySelector('.cz-acctq-lines')).toBeNull();
    expect(btnIn(off, '重新登录')).toBeDefined();
  });

  it('未安装 Antigravity CLI：弹层不显示 Antigravity 分组；管理面板里说明没安装，不给添加按钮', async () => {
    routes = {
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
      'GET /api/agy-accounts': () => ({ body: agyList([], false) }),
    };
    await openManager();
    expect(section('Antigravity')!.textContent).toContain('没有安装 Antigravity CLI');
    expect(btnIn(section('Antigravity'), '登录 Antigravity')).toBeUndefined();
    expect(cards('Antigravity').length).toBe(0);
    press(document, 'Escape');
    await flush();
    click(document.querySelector('[aria-label="账户菜单"]')!);
    await flush();
    expect(menu()!.querySelector('[aria-label="Antigravity"]')).toBeNull();
  });

  it('弹层里的 Antigravity 分组只展示：点击不调用任何切换接口、不关闭弹层、不标选中', async () => {
    const agys = [agyEntry({}), agyEntry({ id: 'w', label: '工作', plan: 'Ultra', active: false, isDefault: false })];
    routes = {
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
      'GET /api/agy-accounts': () => ({ body: agyList(agys) }),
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

  it('管理面板 agy 卡片：当前账号也能改名 / 移除；执行中不能移除；切换后面板不关', async () => {
    let agys = [
      agyEntry({}),
      agyEntry({ id: 'w', label: '工作', plan: 'Ultra', active: false, running: 2 }),
      agyEntry({ id: 'p', label: '个人', plan: null, active: false, running: 0 }),
    ];
    routes = {
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
      'GET /api/agy-accounts': () => ({ body: agyList(agys) }),
      'POST /api/agy-accounts/switch': (b) => {
        const id = (b as { id: string }).id;
        agys = agys.map((x) => ({ ...x, active: x.id === id }));
        return { body: { ok: true } };
      },
    };
    await openManager();
    /** 打开行菜单，读「移除」项的状态后关掉 */
    const rm = async (name: string) => {
      await openRowMenu(cardOf('Antigravity', name)!);
      const it = menuItem('移除')!;
      const r = { disabled: it.hasAttribute('data-disabled'), title: it.title };
      press(document, 'Escape');
      await flush();
      return r;
    };
    const cur = cardOf('Antigravity', 'main@example.com')!;
    expect(cur.classList.contains('is-active')).toBe(true);
    expect(await menuLabelsOf(cur)).toContain('改名');
    expect((await rm('main@example.com')).disabled).toBe(false);

    const busy = cardOf('Antigravity', '工作')!;
    expect(busy.querySelector('.cz-am-sub')?.textContent).toBe('2 个委派执行中');
    expect(await menuLabelsOf(busy)).toContain('改名');
    expect((await rm('工作')).disabled).toBe(true);
    expect(calls.some(c => c.url.endsWith('/remove'))).toBe(false);

    const pending = cardOf('Antigravity', '个人')!;
    expect(pending.querySelector('.cz-am-sub')?.textContent ?? '').toBe('');
    expect(pending.classList.contains('is-off')).toBe(false);
    expect((await rm('个人')).disabled).toBe(false);
    await rowAct(pending, '切换');
    expect(calls.find((c) => c.url === '/api/agy-accounts/switch')?.body).toEqual({ id: 'p' });
    expect(reload).not.toHaveBeenCalled();
    expect(manager()).not.toBeNull();
    expect(cardOf('Antigravity', '个人')!.classList.contains('is-active')).toBe(true);
  });

  it('agy 改名：Esc 只取消改名不关面板，Enter 保存', async () => {
    let agys = [agyEntry({}), agyEntry({ id: 'w', label: '工作', active: false, isDefault: false })];
    routes = {
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
      'GET /api/agy-accounts': () => ({ body: agyList(agys) }),
      'POST /api/agy-accounts/label': (b) => {
        const { id, label } = b as { id: string; label: string };
        agys = agys.map((x) => (x.id === id ? { ...x, label } : x));
        return { body: { ok: true } };
      },
    };
    await openManager();
    const more = cardOf('Antigravity', '工作')!.querySelector('.cz-am-more');
    await rowAct(cardOf('Antigravity', '工作')!, '改名');
    await afterMenuClose();
    const inp = manager()!.querySelector<HTMLInputElement>('[aria-label="修改备注名"]')!;
    expect(document.activeElement).toBe(inp);
    expect([inp.selectionStart, inp.selectionEnd]).toEqual([0, inp.value.length]);
    expect(inp.value).toBe('工作');
    press(inp, 'Escape');
    await flush();
    expect(manager()!.querySelector('[aria-label="修改备注名"]')).toBeNull();
    expect(manager()).not.toBeNull();

    expect(document.activeElement).toBe(more);
    await rowAct(cardOf('Antigravity', '工作')!, '改名');
    await afterMenuClose();
    const inp2 = manager()!.querySelector<HTMLInputElement>('[aria-label="修改备注名"]')!;
    type(inp2, '团队');
    press(inp2, 'Enter');
    await flush();
    await afterMenuClose();
    expect(document.activeElement).toBe(more);
    expect(calls.find((c) => c.url === '/api/agy-accounts/label')?.body).toEqual({ id: 'w', label: '团队' });
    expect(cardOf('Antigravity', '团队')).toBeDefined();
  });

  it('「登录 Antigravity」：授权码失败后重新获取登录链接重试、成功后用于新的委派任务；以及取消登录', async () => {
    vi.useFakeTimers();
    let seq = 0;
    let pollState: AccountLogin = { loginId: 'L0', status: 'waiting', url: 'https://accounts.google.com/mock', accountId: null, error: null };
    let submitCount = 0;
    routes = {
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
      'GET /api/agy-accounts': () => ({ body: agyList([agyEntry({})]) }),
      'POST /api/agy-accounts/login': () => {
        seq += 1;
        pollState = { loginId: `L${seq}`, status: 'waiting', url: `https://accounts.google.com/mock?s=${seq}`, accountId: null, error: null };
        return { body: pollState };
      },
      'GET /api/agy-accounts/login/L1': () => ({ body: pollState }),
      'GET /api/agy-accounts/login/L2': () => ({ body: pollState }),
      'GET /api/agy-accounts/login/L3': () => ({ body: pollState }),
      'POST /api/agy-accounts/login/L1/code': () => {
        submitCount += 1;
        pollState = { ...pollState, status: 'failed', error: '授权码无效或已过期，请重新登录' };
        return { body: { ok: true } };
      },
      'POST /api/agy-accounts/login/L2/code': () => {
        submitCount += 1;
        pollState = { ...pollState, status: 'done', accountId: 'agy-new', error: null };
        return { body: { ok: true } };
      },
      'POST /api/agy-accounts/login/L3/cancel': () => ({ body: { ok: true } }),
      'POST /api/agy-accounts/switch': () => ({ body: { ok: true } }),
    };

    try {
      await openManager();
      click(btnIn(section('Antigravity'), '登录 Antigravity')!);
      await flush();
      // 正式添加流程顶部有「添加到」服务商切换，且默认选中 Antigravity
      const agyTarget = [...dlg()!.querySelectorAll<HTMLButtonElement>('[aria-label="添加到"] button')].find((b) => b.textContent?.trim() === 'Antigravity')!;
      expect(agyTarget.getAttribute('data-state')).toBe('on');
      type(dlgInput(), '副号');
      click(dlgBtn('获取登录链接'));
      await flush();
      expect(calls.find((c) => c.url === '/api/agy-accounts/login')?.body).toEqual({ label: '副号' });
      expect(dlg()!.querySelector('a')?.getAttribute('href')).toBe('https://accounts.google.com/mock?s=1');

      // 第一次提交授权码 → failed
      type(dlgInput(), 'bad-code');
      click(dlgBtn('提交'));
      await flush();
      await act(async () => { vi.advanceTimersByTime(400); });
      await flush();
      expect(dlg()!.textContent).toContain('授权码无效或已过期');
      expect(dlg()!.textContent).toContain('旧的登录链接已失效');

      // 「重新获取登录链接」保留之前填的备注名
      click(dlgBtn('重新获取登录链接'));
      await flush();
      expect(calls.filter((c) => c.url === '/api/agy-accounts/login').map((c) => c.body)).toEqual([{ label: '副号' }, { label: '副号' }]);

      // 第二次提交 → done → 用于新的委派任务
      type(dlgInput(), 'good-code');
      click(dlgBtn('提交'));
      await flush();
      await act(async () => { vi.advanceTimersByTime(400); });
      await flush();
      expect(submitCount).toBe(2);
      expect(dlg()!.textContent).toContain('登录成功');
      click(dlgBtn('用于新的委派任务'));
      await act(async () => { vi.advanceTimersByTime(500); });
      await flush();
      expect(calls.find((c) => c.url === '/api/agy-accounts/switch')?.body).toEqual({ id: 'agy-new' });

      // 取消登录流程：先询问，点「中断登录」才调用 cancel
      click(btnIn(section('Antigravity'), '登录 Antigravity')!);
      await flush();
      click(dlgBtn('获取登录链接'));
      await flush();
      click(dlgBtn('取消登录'));
      expect(calls.some((c) => c.url === '/api/agy-accounts/login/L3/cancel')).toBe(false);
      click(dlgBtn('中断登录'));
      await act(async () => { vi.advanceTimersByTime(500); });
      await flush();
      expect(calls.some((c) => c.url === '/api/agy-accounts/login/L3/cancel')).toBe(true);
      expect(manager()).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('轮询瞬时错误后继续重试并恢复，不清掉提交授权码错误；只有 404 才停止并转失败态', async () => {
    vi.useFakeTimers();
    let pollCount = 0;
    routes = {
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
      'GET /api/agy-accounts': () => ({ body: agyList([agyEntry({})]) }),
      'POST /api/agy-accounts/login': () => ({
        body: { loginId: 'L1', status: 'waiting', url: 'https://accounts.google.com/mock', accountId: null, error: null },
      }),
      'POST /api/agy-accounts/login/L1/code': () => ({ status: 400, body: { error: '授权码格式不对' } }),
      'GET /api/agy-accounts/login/L1': () => {
        pollCount += 1;
        if (pollCount === 1) return { status: 502, body: { error: '临时网络波动' } };
        if (pollCount === 2) return { body: { loginId: 'L1', status: 'waiting', url: 'https://accounts.google.com/mock', accountId: null, error: null } };
        return { status: 404, body: { error: '登录已结束' } };
      },
    };
    try {
      await openManager();
      click(btnIn(section('Antigravity'), '登录 Antigravity')!);
      await flush();
      click(dlgBtn('获取登录链接'));
      await flush();

      type(dlgInput(), 'bad');
      click(dlgBtn('提交'));
      await flush();
      expect(dlg()!.textContent).toContain('账号请求失败（HTTP 400）');
      expect(dlg()!.textContent).not.toContain('授权码格式不对');

      await act(async () => { vi.advanceTimersByTime(1000); });
      await flush();
      expect(pollCount).toBe(1);
      expect(dlg()!.textContent).toContain('账号请求失败（HTTP 502）');
      expect(dlg()!.textContent).not.toContain('临时网络波动');
      expect(dlg()!.textContent).toContain('账号请求失败（HTTP 400）');

      await act(async () => { vi.advanceTimersByTime(1000); });
      await flush();
      expect(pollCount).toBe(2);
      expect(dlg()!.textContent).not.toContain('HTTP 502');
      expect(dlg()!.textContent).toContain('账号请求失败（HTTP 400）');

      await act(async () => { vi.advanceTimersByTime(1000); });
      await flush();
      expect(pollCount).toBe(3);
      expect(dlg()!.textContent).toContain('账号请求失败（HTTP 404）');
      expect(dlgBtn('重新获取登录链接')).toBeDefined();

      await act(async () => { vi.advanceTimersByTime(3000); });
      await flush();
      expect(pollCount).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('接续进行中的重新登录：保留标题与 accountId；卡片上重新登录遇 409 显示错误，关闭时不取消别的登录', async () => {
    vi.useFakeTimers();
    const ongoing: AccountLogin = {
      loginId: 'L-re', status: 'waiting', url: 'https://accounts.google.com/re', accountId: 'a2', error: null,
    };
    const agys = [
      agyEntry({}),
      agyEntry({ id: 'a2', label: '备用账号', plan: null, loggedIn: false, active: false }),
      agyEntry({ id: 'a3', label: '三号', plan: null, loggedIn: false, active: false }),
    ];
    routes = {
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
      'GET /api/agy-accounts': () => ({ body: agyList(agys, true, ongoing) }),
      'GET /api/accounts/current-login?family=agy': () => ({ body: ongoing }),
      'GET /api/agy-accounts/login/L-re': () => ({ body: { ...ongoing, status: 'failed', error: '授权已过期' } }),
      'POST /api/agy-accounts/login': (b) => {
        const body = b as { accountId?: string };
        if (body.accountId === 'a3') return { status: 409, body: { error: '已有另一个登录正在进行' } };
        return { body: { loginId: 'L-re2', status: 'waiting', url: 'https://accounts.google.com/re2', accountId: body.accountId ?? null, error: null } };
      },
    };
    try {
      await openManager();
      expect(calls.map(c => c.url)).toEqual(['/api/vault/status', '/api/accounts/snapshot']);
      // 有进行中的登录：「登录 Antigravity」接续它（不显示服务商切换）
      click(btnIn(section('Antigravity'), '登录 Antigravity')!);
      await flush();
      expect(calls.filter(c => c.url === '/api/accounts/current-login?family=agy')).toHaveLength(1);
      expect(dlg()!.getAttribute('aria-label')).toBe('重新登录：备用账号');
      expect(dlg()!.querySelector('[aria-label="添加到"]')).toBeNull();
      await act(async () => { vi.advanceTimersByTime(1000); });
      await flush();
      click(dlgBtn('重新获取登录链接'));
      await flush();
      expect(calls.filter((c) => c.url === '/api/agy-accounts/login').at(-1)?.body).toEqual({ accountId: 'a2' });
      click(dlgBtn('取消登录'));
      click(dlgBtn('中断登录'));
      await act(async () => { vi.advanceTimersByTime(500); });
      await flush();

      click(btnIn(cardOf('Antigravity', '三号'), '重新登录')!);
      await flush();
      expect(calls.filter(c => c.url === '/api/accounts/current-login?family=agy')).toHaveLength(2);
      expect(calls.filter(c => c.url === '/api/agy-accounts/login').at(-1)?.body).toEqual({ accountId: 'a3' });
      expect(dlg()!.textContent).toContain('账号请求失败（HTTP 409）');
      expect(dlg()!.querySelector('[aria-label="添加到"]')).toBeNull();
      const cancelBefore = calls.filter((c) => c.url.endsWith('/cancel')).length;
      click(dlgBtn('取消'));
      await act(async () => { vi.advanceTimersByTime(500); });
      await flush();
      expect(dlg()).toBeNull();
      expect(manager()).not.toBeNull();
      expect(calls.filter((c) => c.url.endsWith('/cancel')).length).toBe(cancelBefore);
    } finally {
      vi.useRealTimers();
    }
  });

  it('正式添加流程切换服务商：切换后弹窗正确且 enter 不重播，重新登录不显示切换条', async () => {
    routes = {
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
      'GET /api/agy-accounts': () => ({ body: agyList([agyEntry({})]) }),
    };
    await openManager();
    click(btnIn(section('Antigravity'), '登录 Antigravity')!);
    await flush();
    expect(dlg()!.getAttribute('aria-label')).toBe('添加 Antigravity 账号');
    // 首次打开：不带 cz-adlg__swap
    expect(dlg()!.querySelector('.cz-adlg__swap')).toBeNull();
    // 切到 Claude：切换成 Claude 登录弹窗且带 cz-adlg__swap（enter={false}）
    const claudeBtn = [...dlg()!.querySelectorAll<HTMLButtonElement>('[aria-label="添加到"] button')]
      .find((b) => b.textContent?.trim() === 'Claude')!;
    click(claudeBtn);
    await flush();
    expect(dlg()!.getAttribute('aria-label')).toBe('添加账号');
    expect(dlg()!.querySelector('.cz-adlg__swap')).not.toBeNull();
    // 切回 Antigravity：同样 enter={false}
    const agyBtn = [...dlg()!.querySelectorAll<HTMLButtonElement>('[aria-label="添加到"] button')]
      .find((b) => b.textContent?.trim() === 'Antigravity')!;
    click(agyBtn);
    await flush();
    expect(dlg()!.getAttribute('aria-label')).toBe('添加 Antigravity 账号');
    expect(dlg()!.querySelector('.cz-adlg__swap')).not.toBeNull();
  });
});

describe('深链 ?add=kiro', () => {
  const kiroStatus = (login: AccountLogin | null = null): KiroLoginStatus => login ? { login } : {
    enabled: true, installed: true, job: null,
    imports: { kiroIde: true, kiroCli: true }, login: null,
  };
  const kiroRequests = () => calls.filter(c => /^\/api\/(kiro|components|accounts\/current-login)/.test(c.url))
    .map(c => `${c.method} ${c.url}`);

  const savedUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  const savedState: unknown = window.history.state;

  afterEach(() => {
    window.history.replaceState(savedState, '', savedUrl);
  });

  it('带 ?add=kiro 时弹出 Kiro 对话框、不打开菜单，且只删除 add 参数并保留其它参数、hash 和 history.state', async () => {
    routes = {
      'GET /api/kiro?loginOnly=1': () => ({ body: kiroStatus() }),
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
    };
    window.history.replaceState({ keep: 1 }, '', '/?foo=1&add=kiro&bar=2#sec');
    mount(<AccountMenu account={{ name: 'cosyeey', plan: 'Pro' }} />);
    await flush();

    const dlgs = document.querySelectorAll('[role="dialog"]');
    expect(dlgs.length).toBe(1);
    expect(dlgs[0].textContent).toContain('AWS Builder ID');
    expect(document.querySelector('.cz-sidebar__menu')).toBeNull();
    expect(window.location.search).toBe('?foo=1&bar=2');
    expect(window.location.hash).toBe('#sec');
    expect(window.history.state).toEqual({ keep: 1 });
    expect(kiroRequests()).toEqual(['GET /api/kiro?loginOnly=1']);
  });

  it('StrictMode 下带 ?add=kiro 只弹出一个对话框且参数被清', async () => {
    routes = {
      'GET /api/kiro?loginOnly=1': () => ({ body: kiroStatus() }),
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
    };
    window.history.replaceState(null, '', '/?add=kiro');
    mount(
      <StrictMode>
        <AccountMenu account={{ name: 'cosyeey', plan: 'Pro' }} />
      </StrictMode>,
    );
    await flush();

    const dlgs = document.querySelectorAll('[role="dialog"]');
    expect(dlgs.length).toBe(1);
    expect(dlgs[0].textContent).toContain('AWS Builder ID');
    expect(kiroRequests()).toEqual(['GET /api/kiro?loginOnly=1']);
    expect(window.location.search).toBe('');
  });

  it('无参数或 add 为其它值时不弹对话框，也不修改 URL', async () => {
    routes = {
      'GET /api/kiro?loginOnly=1': () => ({ body: kiroStatus() }),
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
    };
    window.history.replaceState(null, '', '/');
    mount(<AccountMenu account={{ name: 'cosyeey', plan: 'Pro' }} />);
    await flush();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(window.location.search).toBe('');

    act(() => root?.unmount());
    window.history.replaceState({ stay: true }, '', '/?add=claude&foo=1#h');
    mount(<AccountMenu account={{ name: 'cosyeey', plan: 'Pro' }} />);
    await flush();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(window.location.search).toBe('?add=claude&foo=1');
    expect(window.location.hash).toBe('#h');
    expect(window.history.state).toEqual({ stay: true });
    expect(kiroRequests()).toEqual([]);
  });

  it('关闭对话框后重新渲染或重新挂载不再弹出', async () => {
    routes = {
      'GET /api/kiro?loginOnly=1': () => ({ body: kiroStatus() }),
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
    };
    window.history.replaceState(null, '', '/?add=kiro');
    mount(<AccountMenu account={{ name: 'cosyeey', plan: 'Pro' }} version={0} />);
    await flush();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    click([...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === '取消')!);
    await flush();
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // 重新渲染不再弹
    act(() => root!.render(<AccountMenu account={{ name: 'cosyeey', plan: 'Pro' }} version={1} />));
    await flush();
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // 卸载后再挂载也不再弹
    act(() => root?.unmount());
    mount(<AccountMenu account={{ name: 'cosyeey', plan: 'Pro' }} version={2} />);
    await flush();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(kiroRequests()).toEqual(['GET /api/kiro?loginOnly=1']);
  });

  it('服务端已有进行中的 Kiro 登录时，带 ?add=kiro 弹出后自动续接该登录', async () => {
    vi.useFakeTimers();
    const ongoing: AccountLogin = {
      loginId: 'L-kiro-1',
      status: 'waiting',
      userCode: 'ABCD-1234',
      url: 'https://view.awsapps.com/start/#/device',
      accountId: null,
      error: null,
    };
    routes = {
      'GET /api/kiro?loginOnly=1': () => ({ body: kiroStatus(ongoing) }),
      'GET /api/kiro/login/L-kiro-1': () => ({ body: ongoing }),
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
    };
    try {
      window.history.replaceState(null, '', '/?add=kiro');
      mount(<AccountMenu account={{ name: 'cosyeey', plan: 'Pro' }} />);
      await flush();

      const dlg = document.querySelector('[role="dialog"]')!;
      expect(dlg).not.toBeNull();
      expect(dlg.textContent).toContain('ABCD-1234');
      expect(dlg.querySelector('a')?.getAttribute('href')).toBe('https://view.awsapps.com/start/#/device');
      expect(dlg.querySelector('[role="radiogroup"][aria-label="登录方式"]')).toBeNull();
      expect(dlg.querySelector('[aria-label="Kiro 登录方式"]')).toBeNull();
      expect(window.location.search).toBe('');
      expect(kiroRequests()).toEqual(['GET /api/kiro?loginOnly=1']);
      await act(async () => { vi.advanceTimersByTime(1000); });
      await flush();
      expect(kiroRequests()).toEqual(['GET /api/kiro?loginOnly=1', 'GET /api/kiro/login/L-kiro-1']);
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
      'GET /api/accounts': () => ({ body: list([
        entry({ loginExpiresAt: now + 3 * 86_400_000 }),
        entry({ id: 'b', label: '', name: 'Bob', plan: 'Max', active: false, isDefault: false, loginExpiresAt: now + 5 * 86_400_000 }),
        // API 账号没有额度数据，不在看板里
        entry({ id: 'p', label: 'RS', name: null, plan: null, active: false, isDefault: false, api: {
          baseUrl: 'https://relay.example.com/v1', authType: 'authToken', keyHint: 'abcd',
          models: { alias: { opus: { id: 'glm-4.6', label: 'GLM 4.6' } } },
        } }),
      ]) }),
      'GET /api/usage?account=b': () => ({ body: { at: now, limits: [
        { kind: 'weekly', percent: 20, severity: 'normal', resetsAt: now + 2 * 86_400_000 },
      ] } }),
      'GET /api/usage?account=default': () => ({ body: { at: now, limits: [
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

  it('CodeBuddy 观测不使用积分的重置点，关联主账号独立展示两次采样', async () => {
    const snap = accountStore.getSnapshot()!;
    const first = snap.rows[0];
    if (first.family !== 'claude') throw new Error('缺少测试账号');
    const now = Date.now();
    const observed = now - 3600_000;
    const cb = { family: 'codebuddy' as const, id: 'cb', label: '观测账号', isDefault: false, active: false,
      unifiedQuota: { family: 'codebuddy' as const, windows: [], sampledAt: null, unavailableReason: 'no_data' as const },
      login: first.login, plan: null, disabled: false, delegateDefault: false, showInQuota: true, maxRuns: 12, displayGroupId: null,
      quota: { status: 'expired' as const, checkedAt: observed, fetchedAt: observed,
        value: [{ model: 'demo', percent: 23, at: observed, resetAt: null }] },
      credits: { status: 'ok' as const, checkedAt: now, fetchedAt: now, value: { credits: 80, at: now,
        groups: [{ kind: 'plan_base', name: '套餐', total: 100, used: 20, remain: 80, resetsAt: now + 3600_000 }] } } };
    const main = snap.rows.find(r => r.family === 'claude' && r.api);
    if (main?.family !== 'claude') throw new Error('缺少主账号');
    calls.length = 0;
    act(() => accountStore.apply({ baseRevision: snap.revision, revision: snap.revision + 1, removals: [],
      families: { codebuddy: { ...snap.families.codebuddy, installed: true } },
      upserts: [withMockQuota(cb), { ...main, codebuddy: { accountId: 'cb', loggedIn: true } }] }));
    const pick = rowOf('观测账号')!;
    expect(pick.textContent).toContain('77%');
    expect(pick.querySelector('.cz-qb-reset')?.textContent).toBe('');
    expect(pick.title).toBe(`采样于 ${formatAbsoluteTime(observed)}`);
    click(button('管理账号')!);
    await flush();
    for (const row of [cards('API')[0], cards('CodeBuddy')[0]]) {
      expect(row.textContent).toContain(`观测 · 样本已过期 · 上次有效值 ${formatAbsoluteTime(observed)}`);
      expect(row.textContent).toContain(`积分 · 采样 ${formatAbsoluteTime(now)}`);
      expect(row.textContent).toContain('77%');
      expect(row.textContent).toContain('剩余 80 积分');
    }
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
        { ...row, quota: { value: null, status, checkedAt: null, fetchedAt: null } },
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
          quota: { value: null, status, checkedAt: null, fetchedAt: null },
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
    click(button('管理账号')!);
    const row = cardOf('Kiro', '无月度窗口')!;
    check(row);
    expect(row.textContent).toContain(`采样 ${formatAbsoluteTime(at)}`);
    click(row.querySelector('.cz-am-row__head')!);
    expect(row.querySelector('.cz-am-pct')?.getAttribute('title')).toBe('没有额度数据');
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
      click(button('管理账号')!);
      check(cardOf('Kiro', '历史月度窗口')!);
      expect(calls).toEqual([]);
    },
  );

  it('悬浮卡同步显示刷新失败和上次有效值；登录失效后不再显示可用卡片', async () => {
    calls.length = 0;
    pointer(pickOf('Bob')!, 'pointerover');
    await wait(450);
    const snap = accountStore.getSnapshot()!;
    const row = snap.rows.find(r => r.family === 'claude' && r.id === 'b')!;
    if (row.family !== 'claude' || !row.quota.value) throw new Error('缺少测试样本');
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
  const agyItem = (over: Partial<AgyAccountEntry>): AgyAccountEntry => ({
    id: 'g1', label: '', email: 'agy@example.com', plan: 'Google AI Pro', loggedIn: true, active: true, isDefault: false, running: 0, ...over,
  });

  it('无分页，按「Claude 订阅 / Kiro → Antigravity」顺序展示；看板只读，点账号不切换', async () => {
    routes = {
      'GET /api/accounts': () => ({ body: mixedList() }),
      'GET /api/agy-accounts': () => ({ body: { installed: true, list: [agyItem({})], login: null } satisfies AgyAccountList }),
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
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
      'GET /api/agy-accounts': () => ({ body: { installed: true, list: [agyItem({ id: 'g1', label: '工作', email: 'w@example.com',
        quota: { at: Date.now(), groups: [{ name: 'G', buckets: [{ window: '5h', percent: 42, severity: 'critical', resetsAt: null }] }] } })], login: null } satisfies AgyAccountList }),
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
      return <AccountMenu account={{ name: '合成账号', plan: 'Pro' }} />;
    }
    routes = { 'GET /api/accounts': () => ({ body: list([entry({ name: '旧账号' })]) }) };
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
    routes = { 'GET /api/accounts': () => ({ body: list([entry({ name: '新账号' })]) }) };
    act(() => root!.render(<Bootstrap home="second" />));
    await flush();
    expect(pickOf('新账号')).toBeDefined();
    expect(pickOf('旧账号')).toBeUndefined();
    expect(calls.map(c => c.url)).toEqual(['/api/accounts/snapshot']);
  });

  it('快照失败不暴露原错，version 递增不重读，显式重试成功清除旧错误', async () => {
    routes = {
      'GET /api/accounts/snapshot': () => ({ status: 500, body: { error: '临时网络故障' } }),
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
    };

    mount(<AccountMenu account={{ name: 'cosyeey', plan: 'Pro' }} version={0} />);
    click(document.querySelector('[aria-label="账户菜单"]')!);
    await flush();
    expect(menu()!.textContent).toContain('无法读取账号');
    expect(menu()!.textContent).not.toContain('临时网络故障');
    delete routes['GET /api/accounts/snapshot'];
    act(() => root!.render(<AccountMenu account={{ name: 'cosyeey', plan: 'Pro' }} version={1} />));
    await flush();
    expect(calls.map(c => c.url)).toEqual(['/api/vault/status', '/api/accounts/snapshot']);
    click(btnIn(menu(), '重试')!);
    await flush();
    expect(calls.map(c => c.url)).toEqual(['/api/vault/status', '/api/accounts/snapshot', '/api/accounts/snapshot']);
    expect(menu()!.textContent).not.toContain('无法读取账号');
    expect(pickOf('cosyeey')).toBeDefined();
  });

  it('无可用主账号时显示空态提示与「添加账号」入口，点击打开管理账号面板', async () => {
    routes = { 'GET /api/accounts': () => ({ body: list([]) }) };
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

  it('管理账号面板：展示委派默认徽标并可设为默认委派账号（Kiro 与 Kiro CLI 独立设置）', async () => {
    let claudeDefault = 'default';
    let kiroDefault = 'k1';
    let kirocliDefault = 'k1';
    let agyDefault = 'g1';
    routes = {
      'GET /api/accounts': () => ({
        body: list([
          entry({ id: 'default', name: 'cosyeey', active: true, isDefault: true, delegateDefault: claudeDefault === 'default' }),
          entry({ id: 'a1', label: '工作', name: 'Bob', active: false, isDefault: false, delegateDefault: claudeDefault === 'a1' }),
          entry({ id: 'a3', label: '没登录', name: null, plan: null, loggedIn: false, active: false, isDefault: false }),
          entry({
            id: 'k1', name: 'Kiro 一号', plan: 'Kiro', active: false, isDefault: false,
            delegateDefault: kiroDefault === 'k1',
            kiro: { method: 'builderId', proxy: 'ready', error: null, credential: 'ok', kirocli: true, kirocliDelegateDefault: kirocliDefault === 'k1' },
          }),
          entry({
            id: 'k2', name: 'Kiro 二号', plan: 'Kiro', active: false, isDefault: false,
            delegateDefault: kiroDefault === 'k2',
            kiro: { method: 'builderId', proxy: 'ready', error: null, credential: 'ok', kirocli: true, kirocliDelegateDefault: kirocliDefault === 'k2' },
          }),
        ]),
      }),
      'GET /api/agy-accounts': () => ({
        body: {
          installed: true,
          list: [
            { id: 'g1', label: '', email: 'a@example.com', plan: 'Pro', loggedIn: true, active: true, isDefault: false, running: 0, delegateDefault: agyDefault === 'g1' },
            { id: 'g2', label: '备用', email: 'b@example.com', plan: 'Pro', loggedIn: true, active: false, isDefault: false, running: 0, delegateDefault: agyDefault === 'g2' },
          ],
          login: null,
        } satisfies AgyAccountList,
      }),
      'POST /api/delegate-default-account': (body) => {
        const b = body as { group: string; accountId: string | null };
        if (b.group === 'claude' && b.accountId) claudeDefault = b.accountId;
        if (b.group === 'kiro' && b.accountId) kiroDefault = b.accountId;
        if (b.group === 'kirocli' && b.accountId) kirocliDefault = b.accountId;
        if (b.group === 'agy' && b.accountId) agyDefault = b.accountId;
        return { body: { ok: true, group: b.group, accountId: b.accountId, defaultAccounts: {} } };
      },
    };
    await openManager();

    const delegateBadges = (c: HTMLElement | undefined) =>
      [...(c?.querySelectorAll('.ui-badge[data-tone="delegate"]') ?? [])].map((el) => el.textContent);

    // 默认账号显示「委派默认」徽标且不显示「设为委派默认」；未登录账号不显示
    expect(delegateBadges(cardOf('Claude 订阅', 'cosyeey'))).toEqual(['委派默认']);
    expect(await menuLabelsOf(cardOf('Claude 订阅', 'cosyeey')!)).not.toContain('设为委派默认');
    expect(await menuLabelsOf(cardOf('Claude 订阅', '没登录')!)).not.toContain('设为委派默认');

    // 把 Bob 设为 Claude 订阅委派默认
    await rowAct(cardOf('Claude 订阅', 'Bob')!, '设为委派默认');
    expect(calls.find((c) => c.url === '/api/delegate-default-account')?.body).toEqual({ group: 'claude', accountId: 'a1' });
    expect(delegateBadges(cardOf('Claude 订阅', 'Bob'))).toEqual(['委派默认']);
    expect(delegateBadges(cardOf('Claude 订阅', 'cosyeey'))).toEqual([]);

    // Kiro 一号同时有「委派默认」与「Kiro CLI 默认」，Kiro 二号有两个独立按钮
    expect(delegateBadges(cardOf('Kiro', 'Kiro 一号'))).toEqual(['委派默认', 'Kiro CLI 默认']);
    await rowAct(cardOf('Kiro', 'Kiro 二号')!, '设为 Kiro CLI 默认');
    expect(calls.filter((c) => c.url === '/api/delegate-default-account').at(-1)?.body).toEqual({ group: 'kirocli', accountId: 'k2' });
    expect(delegateBadges(cardOf('Kiro', 'Kiro 二号'))).toEqual(['Kiro CLI 默认']);
    expect(delegateBadges(cardOf('Kiro', 'Kiro 一号'))).toEqual(['委派默认']);

    // Antigravity 设置委派默认
    await rowAct(cardOf('Antigravity', '备用')!, '设为委派默认');
    expect(calls.filter((c) => c.url === '/api/delegate-default-account').at(-1)?.body).toEqual({ group: 'agy', accountId: 'g2' });
    expect(delegateBadges(cardOf('Antigravity', '备用'))).toEqual(['委派默认']);
  });
});

describe('账号停用', () => {
  it('停用卡片显示「已停用」与「启用」，没有「切换」和委派默认；当前账号的「停用」不可点；点「停用」调用接口并重读列表', async () => {
    let disabled = new Set<string>(['a1']);
    routes = {
      'GET /api/accounts': () => ({
        body: list([
          entry({}),
          entry({ id: 'a1', label: '工作', name: 'Bob', active: false, isDefault: false, disabled: disabled.has('a1') || undefined }),
          entry({ id: 'a5', name: 'Carol', active: false, isDefault: false, disabled: disabled.has('a5') || undefined }),
        ]),
      }),
      'GET /api/agy-accounts': () => ({
        body: {
          installed: true,
          list: [
            { id: 'g1', label: '', email: 'a@example.com', plan: 'Pro', loggedIn: true, active: true, isDefault: false, running: 0, delegateDefault: true },
            { id: 'g2', label: '备用', email: 'b@example.com', plan: 'Pro', loggedIn: true, active: false, isDefault: false, running: 0, disabled: true },
          ],
          login: null,
        } satisfies AgyAccountList,
      }),
      'POST /api/account-disabled': (body) => {
        const b = body as { family: string; id: string; disabled: boolean };
        disabled = new Set(disabled);
        if (b.disabled) disabled.add(b.id);
        else disabled.delete(b.id);
        return { body: { ok: true } };
      },
    };
    await openManager();

    const bob = cardOf('Claude 订阅', 'Bob')!;
    expect(bob.classList.contains('is-disabled')).toBe(true);
    expect(bob.querySelector('.ui-badge[data-off]')?.textContent).toBe('已停用');
    expect(bob.querySelector('.ui-badge--danger')).toBeNull();
    const bobMenu = await menuLabelsOf(bob);
    expect(bobMenu).toContain('启用');
    expect(bobMenu).not.toContain('停用');
    expect(bobMenu).not.toContain('切换');
    expect(bobMenu).not.toContain('设为委派默认');
    expect(bobMenu).toContain('改名');
    expect(bobMenu).toContain('移除');

    const cur = cardOf('Claude 订阅', 'cosyeey')!;
    await openRowMenu(cur);
    expect(menuItem('停用')!.hasAttribute('data-disabled')).toBe(true);
    expect(menuItem('停用')!.title).toBe('当前账号不能停用，先切换到其他账号');
    press(document, 'Escape');
    await flush();

    const g2 = cardOf('Antigravity', '备用')!;
    expect(g2.querySelector('.ui-badge[data-off]')?.textContent).toBe('已停用');
    const g2Menu = await menuLabelsOf(g2);
    expect(g2Menu).not.toContain('切换');
    expect(g2Menu).toContain('启用');

    // 停用 Carol
    const carol = cardOf('Claude 订阅', 'Carol')!;
    expect(await menuLabelsOf(carol)).not.toContain('切换');
    await rowAct(carol, '停用');
    expect(calls.find((c) => c.url === '/api/account-disabled')?.body).toEqual({ family: 'claude', id: 'a5', disabled: true });
    expect(cardOf('Claude 订阅', 'Carol')!.classList.contains('is-disabled')).toBe(true);
    expect(await menuLabelsOf(cardOf('Claude 订阅', 'Carol')!)).toContain('启用');

    // 启用 agy 备用
    await rowAct(cardOf('Antigravity', '备用')!, '启用');
    expect(calls.filter((c) => c.url === '/api/account-disabled').at(-1)?.body).toEqual({ family: 'agy', id: 'g2', disabled: false });
  });

  it('弹层的可选列表不含停用账号', async () => {
    routes = {
      'GET /api/accounts': () => ({
        body: list([
          entry({}),
          entry({ id: 'a1', label: '工作', name: 'Bob', active: false, isDefault: false, disabled: true }),
          entry({ id: 'a5', name: 'Carol', active: false, isDefault: false }),
        ]),
      }),
      'GET /api/agy-accounts': () => ({
        body: {
          installed: true,
          list: [
            { id: 'g1', label: '', email: 'a@example.com', plan: 'Pro', loggedIn: true, active: true, isDefault: false, running: 0 },
            { id: 'g2', label: '备用', email: 'b@example.com', plan: 'Pro', loggedIn: true, active: false, isDefault: false, running: 0, disabled: true },
          ],
          login: null,
        } satisfies AgyAccountList,
      }),
    };
    await openMenu();
    expect(picks().map(rowName)).toEqual(['cosyeey', 'Carol']);
    expect(agyRows().map(rowName)).toEqual(['a@example.com']);
  });
});

describe('API 分区按类型分组', () => {
  const tagged = (id: string, name: string, apiTag?: string, extra: Partial<AccountEntry> = {}) =>
    entry({ id, name, plan: 'API', active: false, isDefault: false, api: { baseUrl: `https://${id}.example.com`, authType: 'apiKey', keyHint: '1234' }, ...(apiTag ? { apiTag } : {}), ...extra });

  it('展示分组增改、分配和删除只提交目标族，保留 API 类型和映射', async () => {
    const group = { family: 'claude' as const, groupId: 'g1', name: '工作' };
    const mapping = { wb: { models: { alias: { opus: { id: 'existing' } } } } };
    const changes = [
      { op: 'create', family: 'claude', name: '工作' },
      { op: 'rename', ...group, name: '工作二' },
      { op: 'set', family: 'claude', id: 'w1', groupId: 'g1' },
      { op: 'delete', family: 'claude', groupId: 'g1' },
    ];
    let step = 0;
    routes = {
      'GET /api/accounts': () => ({ body: { ...list([tagged('w1', 'W 一号', 'wb')]), apiGroups: mapping } }),
      'POST /api/accounts/display-group': () => {
        const { revision: baseRevision, rows } = accountStore.getSnapshot()!;
        const delta: AccountDelta = { baseRevision, revision: baseRevision + 1, upserts: [], removals: [] };
        if (step < 2) delta.displayGroupUpserts = [{ ...group, name: step ? '工作二' : '工作' }];
        else delta.upserts = [{ ...rows[0], displayGroupId: step === 2 ? 'g1' : null }];
        if (step === 3) delta.displayGroupRemovals = [{ family: 'claude', groupId: 'g1' }];
        step++;
        return { body: { revision: delta.revision, delta } };
      },
    };
    await openManager();
    calls.length = 0;
    const row = cardOf('API', 'W 一号')!;
    click(btnIn(section('API'), '展示分组')!);
    const name = () => dlg()!.querySelector<HTMLInputElement>('[aria-label="展示组名称"]')!;
    type(name(), ' 工作 ');
    click(dlgBtn('新建'));
    await flush();
    click(dlgBtn('改名'));
    expect(dlgBtn('保存').disabled).toBe(true);
    type(name(), '工作二');
    click(dlgBtn('保存'));
    await flush();
    press(document, 'Escape');
    await flush();
    await openRowMenu(row);
    press(menuItem('展示分组')!, 'ArrowRight');
    await flush();
    click(menuItem('工作二')!);
    await flush();
    expect(row.textContent).toContain('工作二');
    click(btnIn(section('API'), '展示分组')!);
    click(dlgBtn('删除组'));
    await flush();
    expect(row.textContent).not.toContain('工作二');
    expect(row.querySelector('.ui-badge')?.textContent).toBe('wb');
    expect(accountStore.getSnapshot()!.apiGroups).toEqual(mapping);
    expect(calls).toEqual(changes.map(body => ({ method: 'POST', url: '/api/accounts/display-group', body })));
  });

  it('有类型标签时按 tag 分组（无类型放最后）；组标题带徽标、数量与「模型映射」；保存组映射走 group-model-map', async () => {
    const grp = { alias: { opus: { id: 'g-opus' } } };
    const l = { ...list([entry({}), tagged('w1', 'W 一号', 'wb'), tagged('w2', 'W 二号', 'wb'), tagged('p1', '普通')]), apiGroups: { wb: { models: grp } } };
    routes = {
      'GET /api/accounts': () => ({ body: l }),
      'GET /api/accounts/group-model-map?tag=wb': () => ({ body: { tag: 'wb', models: grp, members: 2, options: ['g-opus', 'g-sonnet'] } }),
      'POST /api/accounts/group-model-map': () => ({ body: { ok: true } }),
    };
    await openManager();
    const groups = [...section('API')!.querySelectorAll<HTMLElement>('.cz-am-grp')];
    expect(groups.map((g) => g.getAttribute('aria-label'))).toEqual(['类型 wb', '未分组']);
    expect(groups[0].querySelectorAll('.cz-am-row').length).toBe(2);
    expect(groups[0].textContent).toContain('已配分组映射');
    expect(btnIn(groups[1], '模型映射')).toBeUndefined();
    // 卡片上的类型徽标
    expect(cardOf('API', 'W 一号')!.querySelector('.ui-badge')?.textContent).toBe('wb');

    click(btnIn(groups[0], '模型映射')!);
    await flush();
    expect(dlg()?.getAttribute('aria-label')).toBe('分组模型映射：wb');
    expect(calls.some(c => c.url.includes('group-model-map'))).toBe(false);
    click(dlgBtn('获取模型列表'));
    await flush();
    expect(calls.filter(c => c.url === '/api/accounts/group-model-map?tag=wb')).toHaveLength(1);
    expect(dlg()!.textContent).toContain('从组内 2 个账号的来源拉到 2 个模型');
    expect(btnIn(dlg(), '清除分组映射')).toBeDefined();
    click(btnIn(dlg(), '清除分组映射')!);
    await flush();
    expect(calls.find((c) => c.url === '/api/accounts/group-model-map' && c.method === 'POST')?.body).toEqual({ tag: 'wb', models: null });
  });
});

describe('管理账号：眼睛按钮（在额度面板显示）', () => {
  const eye = (row: Element | undefined) => row?.querySelector<HTMLButtonElement>('.cz-am-eye');
  const codexEntry = (over: Record<string, unknown>) => ({
    id: 'x1', label: '', email: 'c@d.com', plan: 'plus', planType: 'plus', authMode: 'chatgpt', loggedIn: true,
    active: false, isDefault: false, running: 0, quota: null, ...over,
  });

  it('点眼睛调用 /api/quota-panel-account（family / id / shown），改完重读列表，弹层随之增减该账号', async () => {
    let bobShown = true;
    routes = {
      'GET /api/accounts': () => ({ body: list([
        entry({}),
        entry({ id: 'a1', name: 'Bob', active: false, isDefault: false, showInQuota: bobShown ? undefined : false }),
      ]) }),
      'GET /api/usage?account=default': () => ({ body: { at: 1, limits: [] } }),
      'GET /api/usage?account=a1': () => ({ body: { at: 1, limits: [] } }),
      'POST /api/quota-panel-account': (b) => {
        bobShown = (b as { shown: boolean }).shown;
        return { body: { ok: true } };
      },
    };
    await openManager();
    expect(eye(cardOf('Claude 订阅', 'Bob'))!.getAttribute('aria-pressed')).toBe('true');
    expect(section('Claude 订阅')!.querySelector('.cz-am-main__count')?.textContent).toBe('2 个 · 2 个在额度面板');

    // 关掉：shown=false
    click(eye(cardOf('Claude 订阅', 'Bob'))!);
    await flush();
    expect(calls.find((c) => c.url === '/api/quota-panel-account')?.body).toEqual({ family: 'claude', id: 'a1', shown: false });
    expect(eye(cardOf('Claude 订阅', 'Bob'))!.getAttribute('aria-pressed')).toBe('false');
    expect(section('Claude 订阅')!.querySelector('.cz-am-main__count')?.textContent).toBe('2 个 · 1 个在额度面板');
    // 点眼睛不会切换行的展开/收起状态（保持默认展开）
    expect(cardOf('Claude 订阅', 'Bob')!.querySelector('.cz-am-row__head')?.getAttribute('aria-expanded')).toBe('true');
    expect(cardOf('Claude 订阅', 'Bob')!.querySelector('.cz-am-detail')).not.toBeNull();

    // 再打开：shown=true
    click(eye(cardOf('Claude 订阅', 'Bob'))!);
    await flush();
    expect(calls.filter((c) => c.url === '/api/quota-panel-account').at(-1)?.body).toEqual({ family: 'claude', id: 'a1', shown: true });
    expect(eye(cardOf('Claude 订阅', 'Bob'))!.getAttribute('aria-pressed')).toBe('true');

    // 关掉后回到弹层：Bob 不在看板里
    click(eye(cardOf('Claude 订阅', 'Bob'))!);
    await flush();
    press(document, 'Escape');
    await flush();
    click(document.querySelector('[aria-label="账户菜单"]')!);
    await flush();
    expect(rows().map(rowName)).toEqual(['cosyeey']);
  });

  it('Pi 和 Codex Key 只刷新登录；Codex 认证未知不展示额度、不开探测', async () => {
    const checked = Date.now();
    routes = {
      'GET /api/accounts': () => ({ body: list([]) }),
      'GET /api/codex-accounts': () => ({ body: { installed: true, login: null, list: [
        codexEntry({ id: 'key', label: 'Key 号', authMode: 'apiKey' }),
        codexEntry({ id: 'unsure', label: '未识别', authMode: null, quota: { fetchedAt: checked, groups: [
          { limitId: 'codex', primary: { windowMins: 300, usedPercent: 21, resetsAt: checked + 3600_000 } },
        ] } }),
      ] } }),
      'GET /api/pi-accounts': () => ({ body: { installed: true, login: null, list: [
        { id: 'key', label: 'Pi 号', loggedIn: true, active: true, plan: null, provider: 'demo', providerName: 'Demo', authType: 'apiKey' },
      ] } }),
      'POST /api/accounts/refresh': body => {
        const { family, id } = body as { family: string; id: string };
        const snap = accountStore.getSnapshot()!;
        const target = snap.rows.find(r => r.family === family && r.id === id)!;
        const revision = snap.revision + 1;
        return { body: { revision, delta: { baseRevision: snap.revision, revision, removals: [],
          upserts: [{ ...target, login: { ...target.login, checkedAt: checked } }],
        } } };
      },
    };
    await openMenu();
    expect(rows()).toHaveLength(0);
    expect(menu()!.querySelector('.cz-qb-head__time')?.textContent).toBe('');
    calls.length = 0;
    click(button('管理账号')!);
    await flush();
    const unsure = cardOf('Codex', '未识别')!;
    expect(eye(unsure)!.disabled).toBe(true);
    expect(unsure.textContent).toContain('认证方式未知');
    expect(unsure.textContent).not.toMatch(/79%|采样|上次有效值/);
    expect(await menuLabelsOf(unsure)).not.toContain('自动探测');
    for (const [title, name] of [['Codex', 'Key 号'], ['Pi', 'Pi 号']]) {
      const row = cardOf(title, name)!;
      expect(eye(row)!.disabled).toBe(true);
      expect(row.textContent).toContain('额度 · 不可查询');
      expect(await menuLabelsOf(row)).not.toContain('刷新账号');
      await rowAct(row, '刷新登录状态');
      expect(row.textContent).toContain(`登录检查 ${formatAbsoluteTime(checked)}`);
      expect(row.textContent).not.toMatch(/采样|刷新失败|上次有效值/);
      expect(row.querySelector('[role="progressbar"], [data-testid="quota-skeleton"]')).toBeNull();
    }
    expect(calls).toEqual(['codex', 'pi'].map(family => ({ method: 'POST', url: '/api/accounts/refresh', body: { family, id: 'key' } })));
  });

  it('DeepSeek 仅官方已知认证显示余额采样；未知认证刷新登录失败，重试期间保留错误', async () => {
    const at = Date.now() - 60_000;
    const base = { loggedIn: true, active: false, plan: null, running: 0, authMode: null,
      quota: { fetchedAt: at, available: true, wallets: [{ currency: 'CNY', total: 12.34, granted: null, toppedUp: null }] } };
    let fail = true;
    routes = {
      'GET /api/dsh-accounts': () => ({ body: { installed: true, login: null, list: [
        { ...base, id: 'official', label: '官方', authMode: 'account' },
        { ...base, id: 'unknown', label: '未识别' },
        { ...base, id: 'off', label: '已登出', loggedIn: false },
        { ...base, id: 'custom', label: '自定义', authMode: 'apiKey', baseUrl: 'https://example.test/v1' },
      ] } }),
      'POST /api/accounts/refresh': () => ({ body: { revision: 1, delta: null, ...(fail ? { refreshed: false } : {}) } }),
    };
    await openMenu();
    expect(rows()).toHaveLength(1);
    expect(pctOf(rowOf('官方')!)).toContain('12.34');
    expect(rowOf('官方')!.title).toBe(`采样于 ${formatAbsoluteTime(at)}`);
    expect(menu()!.querySelector<HTMLElement>('.cz-qb-head__time')!.title).toBe(`更新于 ${formatAbsoluteTime(at)}`);
    calls.length = 0;
    click(button('管理账号')!);
    await flush();
    for (const name of ['未识别', '已登出', '自定义']) {
      const row = cardOf('DeepSeek', name)!;
      expect(eye(row)!.disabled).toBe(true);
      expect(row.textContent).toContain('额度 · 不可查询');
      expect(row.textContent).not.toMatch(/12\.34|采样|上次有效值/);
    }
    const target = cardOf('DeepSeek', '未识别')!;
    expect(await menuLabelsOf(target)).not.toContain('测试连通性');
    await rowAct(target, '刷新登录状态');
    expect(target.querySelector('[role="alert"]')?.textContent).toBe('登录状态刷新失败，请重试。');
    fail = false;
    const done = holdRefresh('unknown');
    await rowAct(target, '刷新登录状态');
    expect(target.textContent).toContain('正在刷新登录状态…');
    expect(target.textContent).toContain('登录状态刷新失败，请重试。');
    await done();
    expect(target.textContent).not.toMatch(/刷新失败|正在刷新|采样|上次有效值/);
    expect(calls).toEqual(Array(2).fill({ method: 'POST', url: '/api/accounts/refresh', body: { family: 'dsh', id: 'unknown' } }));
  });

  it('没有额度数据的账号（API Key、Codex API Key）眼睛置灰不可点，不发请求；有额度数据的 Codex 账号可点（family=codex）', async () => {
    routes = {
      'GET /api/accounts': () => ({ body: list([entry({}), apiEntry]) }),
      'GET /api/agy-accounts': () => ({ body: { installed: false, list: [], login: null } }),
      'GET /api/codex-accounts': () => ({ body: {
        installed: true,
        list: [codexEntry({ id: 'x1', label: 'ChatGPT 号' }), codexEntry({ id: 'x2', label: 'Key 号', authMode: 'apiKey', plan: null, planType: null, email: null })],
        login: null,
      } }),
      'GET /api/usage?account=default': () => ({ body: { at: 1, limits: [] } }),
      'POST /api/quota-panel-account': () => ({ body: { ok: true } }),
    };
    await openManager();

    const api1 = eye(cardOf('API', '代理'))!;
    expect(api1.disabled).toBe(true);
    expect(api1.getAttribute('aria-pressed')).toBe('false');
    expect(api1.title).toBe('这个账号没有额度数据，不能在额度面板显示');
    click(api1);
    await flush();

    const key = eye(cardOf('Codex', 'Key 号'))!;
    expect(key.disabled).toBe(true);
    click(key);
    await flush();
    expect(calls.some((c) => c.url === '/api/quota-panel-account')).toBe(false);
    // 组标题只统计能进额度面板的账号
    expect(section('Codex')!.querySelector('.cz-am-main__count')?.textContent).toBe('2 个 · 1 个在额度面板');

    const chat = eye(cardOf('Codex', 'ChatGPT 号'))!;
    expect(chat.disabled).toBe(false);
    click(chat);
    await flush();
    expect(calls.find((c) => c.url === '/api/quota-panel-account')?.body).toEqual({ family: 'codex', id: 'x1', shown: false });
  });
});

describe('管理账号：Antigravity 测试连通性（走重置探测）', () => {
  const agyEntry = (over: Partial<AgyAccountEntry> = {}): AgyAccountEntry => ({
    id: 'g1',
    label: 'Pro 号',
    plan: 'Google AI Pro',
    loggedIn: true,
    active: true,
    isDefault: false,
    running: 0,
    email: 'pro@example.com',
    quota: null,
    resetProbe: { enabled: false, state: 'idle', window: '5h' },
    ...over,
  });

  it('探测告警只按同轮白名单观测区分发送失败和连续三次未固定，徽标与详情一致', async () => {
    const at = Date.now() - 3600_000;
    const warn = { enabled: true, state: 'warn', window: 'weekly' } as const;
    const lastRun = { at, ok: false, window: 'weekly' } as const;
    const lastTest = { at, ok: false, model: 'mock', ms: 250 };
    let probe: AgyAccountEntry['resetProbe'] = { ...warn, lastRun, lastTest };
    routes = {
      'GET /api/accounts': () => ({ body: list([]) }),
      'GET /api/agy-accounts': () => ({
        body: { installed: true, list: [agyEntry({ resetProbe: probe })], login: null } satisfies AgyAccountList,
      }),
    };
    await openManager();
    const row = cardOf('Antigravity', 'Pro 号')!;
    const expectAlert = (text: string, title: string) => {
      const badge = row.querySelector('.cz-am-row__top [data-tone="danger"]');
      expect(badge?.textContent).toBe(text);
      expect(badge?.getAttribute('title')).toBe(title);
      expect(row.querySelector('.cz-am-probe [role="alert"]')?.textContent).toBe(title);
      expect(row.textContent).not.toContain('连通 ·');
    };
    expectAlert('探测失败', '探测失败：测试请求未成功');
    expect(row.textContent).not.toContain('未固定');
    const success = { ...lastTest, ok: true, at: at - 180_000 };
    probe = { ...warn, lastRun, lastTest: success, checks: 3 };
    act(() => accountStore.apply(fixtureDelta(routes)));
    expectAlert('探测告警', '周窗口未固定：连续 3 次检测重置时间未固定');
    // 手动重试失败可能留下前一轮的 checks 和 lastRun。
    probe = { ...warn, lastRun, lastTest: { ...lastTest, at: at + 1 }, checks: 3 };
    act(() => accountStore.apply(fixtureDelta(routes)));
    expectAlert('探测失败', '探测失败：测试请求未成功');
    for (const observation of [
      { lastTest: success },
      { lastTest: { ...success, at: at + 1 }, checks: 3 },
      { lastTest: { ...lastTest, at: at - 1 } },
      { lastTest, checks: 3 },
    ]) {
      probe = { ...warn, lastRun, ...observation };
      act(() => accountStore.apply(fixtureDelta(routes)));
      expectAlert('探测告警', '探测告警');
      expect(row.textContent).not.toContain('未固定');
    }
    probe = { enabled: false, state: 'idle', window: 'weekly', lastRun, lastTest };
    act(() => accountStore.apply(fixtureDelta(routes)));
    expect(row.querySelector('.cz-am-probe [role="status"]')?.textContent).toBe('探测失败');
    expect(row.textContent).not.toContain('未固定');
    probe = { ...warn, state: 'checking', lastRun, lastTest: success, checks: 1 };
    act(() => accountStore.apply(fixtureDelta(routes)));
    expect(row.textContent).not.toContain('连通 ·');
    probe = { ...warn, state: 'idle', lastRun: { ...lastRun, ok: true }, lastTest: success };
    act(() => accountStore.apply(fixtureDelta(routes)));
    expect(row.textContent).toContain(`探测于 ${formatAbsoluteTime(at)}`);
    expect(row.textContent).toContain(`连通 · 0.3s · mock · ${formatAbsoluteTime(success.at)}`);
    expect(calls.map(c => c.url)).toEqual(['/api/vault/status', '/api/accounts/snapshot']);
  });

  it('没有单独的「手动探测」入口；⋯ →「测试连通性」调 /api/agy-accounts/reset-probe/run，依次展示测试中、连通结果 + 检测进度、窗口固定结果', async () => {
    const resetsAt = new Date(2026, 11, 6, 23, 45).getTime();
    let currentProbe: AgyAccountEntry['resetProbe'] = { enabled: false, state: 'idle', window: '5h' };
    routes = {
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
      'GET /api/usage?account=default': () => ({ body: { at: 1, limits: [] } }),
      'GET /api/agy-accounts': () => ({
        body: { installed: true, list: [agyEntry({ resetProbe: currentProbe })], login: null } satisfies AgyAccountList,
      }),
      'POST /api/agy-accounts/reset-probe/run': () => {
        currentProbe = { enabled: false, state: 'sending', window: '5h' };
        return { body: currentProbe };
      },
    };

    mount(<AccountMenu account={{ name: 'cosyeey', plan: 'Pro' }} version={0} />);
    click(document.querySelector('[aria-label="账户菜单"]')!);
    await flush();
    click(button('管理账号')!);
    await flush();

    const row = cardOf('Antigravity', 'Pro 号')!;
    expect(btnIn(row, '手动探测')).toBeUndefined();
    const labels = await menuLabelsOf(row);
    expect(labels).toContain('测试连通性');
    expect(labels).toContain('自动探测');
    expect(labels).not.toContain('手动探测');

    await rowAct(row, '测试连通性');
    expect(calls.find((c) => c.url === '/api/agy-accounts/reset-probe/run' && c.method === 'POST')?.body).toEqual({ id: 'g1' });
    expect(calls.some((c) => c.url === '/api/agy-accounts/test')).toBe(false);
    expect(row.textContent).toContain('测试中…');

    // 服务端单行增量 → 显示连通结果与 checking 进度
    currentProbe = { enabled: false, state: 'checking', window: '5h', checks: 1, lastTest: { at: Date.now(), ok: true, ms: 1200, model: 'gemini-flash' } };
    act(() => accountStore.apply(fixtureDelta(routes)));
    await flush();
    expect(row.textContent).toContain('连通 · 1.2s · gemini-flash');
    expect(row.textContent).toContain('检测 5h 窗口 1/3…');
    await openRowMenu(row);
    expect(menuItem('测试中…')?.getAttribute('aria-disabled')).toBe('true');
    press(document, 'Escape');
    await flush();

    // 检测完成回 idle 并带 lastRun → 显示固定结果，菜单项恢复
    currentProbe = {
      enabled: false,
      state: 'idle',
      window: '5h',
      lastRun: { at: Date.now(), ok: true, window: '5h', resetsAt },
    };
    act(() => accountStore.apply(fixtureDelta(routes)));
    expect(calls.filter(c => c.method === 'GET').map(c => c.url)).toEqual(['/api/vault/status', '/api/accounts/snapshot']);
    await flush();
    expect(row.textContent).toContain('5h 窗口已固定 · 重置');
    expect(await menuLabelsOf(row)).toContain('测试连通性');
  });
});

describe('管理账号：全类型测试连通性与 Claude/Codex 重置探测', () => {
  it('Claude 订阅行有测试连通性（走探测）与自动探测开关；DeepSeek 行只有测试连通性（无自动探测）', async () => {
    let claudeProbe: { enabled: boolean; state: 'idle' | 'sending'; window: '5h' } = {
      enabled: false,
      state: 'idle',
      window: '5h',
    };
    const dshEntry = {
      id: 'd1',
      label: 'DeepSeek 主号',
      plan: null,
      loggedIn: true,
      active: true,
      isDefault: false,
      running: 0,
      email: 'ds@example.com',
      authMode: 'account' as const,
      quota: null,
    };
    routes = {
      'GET /api/accounts': () => ({
        body: list([
          entry({ id: 'default', name: 'Alice', resetProbe: claudeProbe }),
          entry({ id: 'api1', name: 'MyAPI', label: 'MyAPI', isDefault: false, active: false, api: { baseUrl: 'https://api.example.com', keyHint: 'sk-…1234', authType: 'apiKey' } }),
        ]),
      }),
      'GET /api/usage?account=default': () => ({ body: { at: 1, limits: [] } }),
      'GET /api/dsh-accounts': () => ({
        body: { installed: true, list: [dshEntry], login: null },
      }),
      'POST /api/accounts/reset-probe/run': () => {
        claudeProbe = { enabled: false, state: 'sending', window: '5h' };
        return { body: claudeProbe };
      },
      'POST /api/dsh-accounts/test': () => ({
        body: { ok: true, model: 'deepseek-flash', ms: 420, reply: 'OK' },
      }),
    };

    mount(<AccountMenu account={{ name: 'Alice', plan: 'Pro' }} version={0} />);
    click(document.querySelector('[aria-label="账户菜单"]')!);
    await flush();
    click(button('管理账号')!);
    await flush();

    // 1. Claude 订阅行：没有「手动探测」入口，⋯ 菜单含「测试连通性」「自动探测」
    const claudeRow = cardOf('Claude 订阅', 'Alice')!;
    expect(btnIn(claudeRow, '手动探测')).toBeUndefined();
    const claudeMenus = await menuLabelsOf(claudeRow);
    expect(claudeMenus).toContain('测试连通性');
    expect(claudeMenus).not.toContain('手动探测');
    expect(claudeMenus).toContain('自动探测');

    // 测试连通性 → 走探测：调 /api/accounts/reset-probe/run，不再单独调测试接口
    await rowAct(claudeRow, '测试连通性');
    expect(calls.find((c) => c.url === '/api/accounts/reset-probe/run' && c.method === 'POST')?.body).toEqual({ id: 'default' });
    expect(calls.some((c) => c.url === '/api/accounts/test')).toBe(false);
    expect(claudeRow.textContent).toContain('测试中…');

    // 2. API 组行：只有「测试连通性」，无「自动探测」
    const apiRow = cardOf('API', 'MyAPI')!;
    const apiMenus = await menuLabelsOf(apiRow);
    expect(apiMenus).toContain('测试连通性');
    expect(apiMenus).not.toContain('手动探测');
    expect(apiMenus).not.toContain('自动探测');

    // 3. DeepSeek 行：只有「测试连通性」，无「自动探测」；点击后显示连通结果
    const dshRow = cardOf('DeepSeek', 'DeepSeek 主号')!;
    const dshMenus = await menuLabelsOf(dshRow);
    expect(dshMenus).toContain('测试连通性');
    expect(dshMenus).not.toContain('手动探测');
    expect(dshMenus).not.toContain('自动探测');

    await rowAct(dshRow, '测试连通性');
    expect(calls.find((c) => c.url === '/api/dsh-accounts/test' && c.method === 'POST')?.body).toEqual({ id: 'd1' });
    expect(dshRow.textContent).toContain('连通 · 0.4s · deepseek-flash');
  });

  it('Codex 订阅行的测试连通性走探测并有自动探测，Codex API Key 行只有测试连通性', async () => {
    routes = {
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
      'GET /api/usage?account=default': () => ({ body: { at: 1, limits: [] } }),
      'GET /api/codex-accounts': () => ({
        body: {
          installed: true,
          list: [
            {
              id: 'default',
              label: '',
              plan: 'Plus',
              loggedIn: true,
              active: true,
              isDefault: true,
              running: 0,
              email: 'plus@example.com',
              authMode: 'chatgpt' as const,
              quota: null,
              resetProbe: { enabled: false, state: 'idle' as const, window: '5h' as const },
            },
            {
              id: 'xapi',
              label: 'Codex Key',
              plan: null,
              loggedIn: true,
              active: false,
              isDefault: false,
              running: 0,
              email: null,
              authMode: 'apiKey' as const,
              quota: null,
            },
          ],
          login: null,
        },
      }),
      'POST /api/codex-accounts/reset-probe/run': () => ({ body: { enabled: false, state: 'sending', window: '5h' } }),
      'POST /api/codex-accounts/test': () => ({ body: { ok: true, model: 'gpt-5', ms: 300, reply: 'OK' } }),
    };

    mount(<AccountMenu account={{ name: 'cosyeey', plan: 'Pro' }} version={0} />);
    click(document.querySelector('[aria-label="账户菜单"]')!);
    await flush();
    click(button('管理账号')!);
    await flush();

    const subRow = cardOf('Codex', 'plus@example.com')!;
    expect(btnIn(subRow, '手动探测')).toBeUndefined();
    const subMenus = await menuLabelsOf(subRow);
    expect(subMenus).toContain('测试连通性');
    expect(subMenus).not.toContain('手动探测');
    expect(subMenus).toContain('自动探测');
    await rowAct(subRow, '测试连通性');
    expect(calls.find((c) => c.url === '/api/codex-accounts/reset-probe/run' && c.method === 'POST')?.body).toEqual({ id: 'default' });

    const keyRow = cardOf('Codex', 'Codex Key')!;
    const keyMenus = await menuLabelsOf(keyRow);
    expect(keyMenus).toContain('测试连通性');
    expect(keyMenus).not.toContain('自动探测');
    await rowAct(keyRow, '测试连通性');
    expect(calls.find((c) => c.url === '/api/codex-accounts/test' && c.method === 'POST')?.body).toEqual({ id: 'xapi' });
  });
});

describe('管理账号：行「⋯」菜单', () => {
  // modal 菜单开着时 body 为 pointer-events:none，真实浏览器里点菜单外的目标是 <html>
  const downOn = (el: Element) => act(() => {
    el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
  });

  it('鼠标点「同时运行上限」只保存一次，重开勾选新值，也能恢复默认', async () => {
    let maxRuns: number | undefined;
    routes = {
      'GET /api/accounts': () => ({ body: list([entry({ id: 'a1', name: 'Bob', maxRuns })]) }),
      'POST /api/account-max-runs': (body) => {
        maxRuns = (body as { maxRuns: number | null }).maxRuns ?? undefined;
        return { body: { ok: true } };
      },
    };
    await openManager();
    const row = () => cardOf('Claude 订阅', 'Bob')!;
    const initialCalls = calls.length;
    const hint = () => menuItem('同时运行上限')!.querySelector('.cz-am-menu__hint');
    const saves = () => calls.filter((c) => c.method === 'POST' && c.url === '/api/account-max-runs').map((c) => c.body);
    const select = async (label: string) => {
      const option = menuItem(label)!;
      // 按下与点击分开 act，才能复现 mousedown 误关子菜单、click 落空。
      downOn(option);
      act(() => {
        option.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, cancelable: true, button: 0 }));
        option.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
      });
      click(option);
      await flush();
      expect(menuItems()).toHaveLength(0);
      expect(manager()).not.toBeNull();
    };

    await rowAct(row(), '同时运行上限');
    expect(hint()).toBeNull();
    expect(menuItem('12（默认）')?.getAttribute('aria-checked')).toBe('true');
    await select('4');
    const saved = { family: 'claude', id: 'a1', maxRuns: 4 };
    expect(saves()).toEqual([saved]);
    expect(row().querySelector('.cz-am-sub')?.textContent).toContain('并发 4');

    await rowAct(row(), '同时运行上限');
    expect(hint()?.textContent).toBe('4');
    expect(menuItem('4')?.getAttribute('aria-checked')).toBe('true');
    expect(menuItem('12（默认）')?.getAttribute('aria-checked')).toBe('false');
    await select('12（默认）');
    expect(saves()).toEqual([saved, { ...saved, maxRuns: null }]);
    expect(row().textContent).not.toContain('并发');

    await rowAct(row(), '同时运行上限');
    expect(menuItem('12（默认）')?.getAttribute('aria-checked')).toBe('true');
    expect(hint()).toBeNull();
    downOn(document.documentElement);
    await flush();
    expect(menuItems()).toHaveLength(0);
    expect(manager()).not.toBeNull();
    expect(saves()).toHaveLength(2);
    expect(calls).toHaveLength(initialCalls + 2);
  });

  it('同时运行上限：非菜单预设的 13 也显示在副标题和行菜单，不发额外请求', async () => {
    routes = { 'GET /api/accounts': () => ({ body: list([entry({ maxRuns: 13 })]) }) };
    await openManager();
    const initialCalls = calls.length;
    const row = cardOf('Claude 订阅', 'cosyeey')!;
    expect(row.querySelector('.cz-am-sub')?.textContent).toContain('并发 13');
    await openRowMenu(row);
    expect(menuItem('同时运行上限')!.querySelector('.cz-am-menu__hint')?.textContent).toBe('13');
    expect(calls).toHaveLength(initialCalls);
  });

  it('键盘右箭头打开「同时运行上限」，回车选中后只关菜单', async () => {
    routes = {
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
      'POST /api/account-max-runs': () => ({ body: { ok: true } }),
    };
    await openManager();
    await openRowMenu(cardOf('Claude 订阅', 'cosyeey')!);
    press(menuItem('同时运行上限')!, 'ArrowRight');
    await flush();
    press(menuItem('1')!, 'Enter');
    await flush();
    expect(calls.filter((c) => c.url === '/api/account-max-runs')).toEqual([
      { method: 'POST', url: '/api/account-max-runs', body: { family: 'claude', id: 'default', maxRuns: 1 } },
    ]);
    expect(menuItems()).toHaveLength(0);
    expect(manager()).not.toBeNull();
  });

  it('点击只关菜单，管理面板保持打开；菜单关掉后再点面板外才关面板', async () => {
    routes = {
      'GET /api/accounts': () => ({ body: list([entry({})]) }),
      'GET /api/usage?account=default': () => ({ body: { at: 1, limits: [] } }),
    };
    await openManager();
    const row = cardOf('Claude 订阅', 'cosyeey')!;

    await openRowMenu(row);
    expect(menuItems().length).toBeGreaterThan(0);
    downOn(document.documentElement);
    await flush();
    expect(menuItems()).toHaveLength(0);
    expect(manager()).not.toBeNull();

    await openRowMenu(row);
    expect(menuItems().length).toBeGreaterThan(0);
    downOn(manager()!.querySelector('.cz-acct-mgr__title')!);
    await flush();
    expect(menuItems()).toHaveLength(0);
    expect(manager()).not.toBeNull();
  });

  it('移除前查占用：展示绑定、默认、委派信息；有执行中会话禁用确认且不自动停止', async () => {
    routes = {
      'GET /api/accounts': () => ({
        body: list([
          entry({ id: 'default', name: 'Local', active: true, isDefault: true }),
          entry({ id: 'w1', name: 'Work', label: '工作', active: false, isDefault: false }),
        ]),
      }),
      'GET /api/usage?account=default': () => ({ body: { at: 1, limits: [] } }),
      'GET /api/usage?account=w1': () => ({ body: { at: 1, limits: [] } }),
      'GET /api/account-usage?family=claude&id=w1': () => ({
        body: {
          running: 2,
          boundSessions: 3,
          isDefault: true,
          nextDefault: 'default',
          delegateDefault: ['claude'],
        },
      }),
      'POST /api/accounts/remove': () => ({ body: { ok: true } }),
    };
    await openManager();
    const row = cardOf('Claude 订阅', 'Work')!;
    await rowAct(row, '移除');
    await flush();

    const confirm = document.querySelector('[role="alertdialog"]')!;
    expect(confirm).not.toBeNull();
    expect(confirm.textContent).toContain('保留目录、凭据和历史记录');
    expect(confirm.textContent).toContain('2 个会话或委派正在执行');
    expect(confirm.textContent).toContain('手动停止');
    expect(confirm.textContent).toContain('3 个会话绑定了它，打开这些会话时会让你重新选账号');
    expect(confirm.textContent).toContain('它是新会话默认账号，移除后改用「Local」');
    expect(confirm.textContent).toContain('它是 Claude 订阅 的委派默认');

    expect(btnIn(confirm, '停止并移除')).toBeUndefined();
    const okBtn = btnIn(confirm, '移除账号')!;
    expect(okBtn.disabled).toBe(true);
    click(okBtn);
    await flush();
    expect(calls.some(c => c.method === 'POST')).toBe(false);
  });
});
