// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { TOPOLOGY_ROUTES, ACCOUNT_FAMILIES, type AccountDeltaMessage, type AccountSnapshot, type ComponentList, type KiroLoginStatus } from '@cosyee/shared';
import { api, socket } from '../core/api';
import { BROWSER_OPEN_EVENT, openExternal, openInPanel } from '../ui/browser/links';
import { accountStore, changeDisplayGroup, purgeAccount, refreshAccount } from '../core/accounts';
import { accountLists } from '../core/accountView';
import * as mocks from './accountSnapshotMock';
import { createAccountSnapshotMock, installAccountSnapshotMock } from './accountSnapshotMock';

const key = { family: 'codex', id: 'codex-pro' } as const;
const current = () => accountStore.getSnapshot()!;
const pro = (s: AccountSnapshot) => s.rows.find(r => r.family === 'codex' && r.id === key.id)!;
const originalStorage = Object.getOwnPropertyDescriptor(window, 'localStorage')!;
const originalBeacon = Object.getOwnPropertyDescriptor(navigator, 'sendBeacon');
let root: Root | undefined;
const blocked = vi.fn(() => { throw new Error('不允许联网'); });
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', blocked);
  vi.stubGlobal('WebSocket', blocked);
  vi.stubGlobal('XMLHttpRequest', blocked);
  vi.stubGlobal('EventSource', blocked);
  vi.stubGlobal('__cosyeeLocalRemote', { request: blocked });
  Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: blocked });
  vi.spyOn(mocks, 'installAccountSnapshotMock');
  vi.spyOn(socket, 'connect').mockImplementation(blocked);
  accountStore.clear();
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  history.replaceState({}, '', '/');
  for (const result of vi.mocked(installAccountSnapshotMock).mock.results.slice().reverse()) {
    if (result.type === 'return') result.value.uninstall();
  }
  expect(Object.getOwnPropertyDescriptor(window, 'localStorage')).toEqual(originalStorage);
  if (originalBeacon) Object.defineProperty(navigator, 'sendBeacon', originalBeacon);
  else Reflect.deleteProperty(navigator, 'sendBeacon');
  accountStore.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  expect(blocked).not.toHaveBeenCalled();
});
function setup(query = '') {
  const frames: AccountDeltaMessage[] = [];
  const mock = createAccountSnapshotMock(new URLSearchParams(query), Date.now(), message => {
    frames.push(message);
    accountStore.apply(message.delta);
  });
  const fetch = vi.fn(mock.fetch);
  vi.stubGlobal('fetch', fetch);
  return { fetch, frames };
}
const post = (path: string, body: unknown) => fetch(path, { method: 'POST', body: JSON.stringify(body) });

describe('独立账号模拟协议', () => {
  it.each(ACCOUNT_FAMILIES)('%s 的未完成登录只按需读取副本，不推进轮询', async family => {
    const { frames } = setup(`pending=${family}`);
    const before = await api.accountSnapshot();
    const detail = await api.currentAccountLogin(family);
    expect(detail?.status).toBe('waiting');
    expect(detail?.url).toBe(`about:blank#mock-${family}`);
    expect(before.families[family].login).not.toHaveProperty('loginId');
    expect(JSON.stringify(before)).not.toContain('about:blank');
    detail!.status = 'done';
    expect((await api.currentAccountLogin(family))?.status).toBe('waiting');
    expect(await api.accountSnapshot()).toEqual(before);
    expect(frames).toHaveLength(0);
  });

  it('取消、失败、完成均不返回详情；未知账号请求拒绝且不外发', async () => {
    setup('dlg=codex&state=failed');
    expect(await api.currentAccountLogin('codex')).toBeNull();
    setup();
    const login = await api.startCodexLogin({ method: 'deviceAuth' });
    await api.cancelCodexLogin(login.loginId);
    expect(await api.currentAccountLogin('codex')).toBeNull();
    for (const path of ['/api/accounts/current-login?family=kiro', '/api/accounts', '/api/codex-accounts?refresh=1', '/api/accounts/unknown']) {
      expect((await fetch(new Request(`https://mock.invalid${path}`))).ok).toBe(false);
    }
  });

  it('延迟查询期间可取消，错误不回退到登录列表', async () => {
    vi.useFakeTimers();
    const { fetch } = setup('pending=codex&loginDelay=250&loginError=1');
    const failed = expect(api.currentAccountLogin('codex')).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(250);
    await failed;
    expect(fetch).toHaveBeenCalledTimes(1);
    setup('loginDelay=250');
    const login = await api.startCodexLogin({ method: 'deviceAuth' });
    const pending = api.currentAccountLogin('codex');
    await api.cancelCodexLogin(login.loginId);
    await vi.advanceTimersByTimeAsync(250);
    expect(await pending).toBeNull();
  });

  it('旧写 HTTP 拆包 + 后台 WS 原子替换，重复帧不重取', async () => {
    const { frames, fetch } = setup();
    const before = await accountStore.ensure();
    const login = await api.startCodexLogin({ method: 'deviceAuth' });
    expect(fetch.mock.calls[1][0]).toBe('/api/codex-accounts/login?accountDelta=1');
    expect(current().revision).toBe(before.revision + 1);
    expect(current().families.codex.login?.status).toBe('waiting');
    const result = await api.codexLogin(login.loginId);
    expect(result.status).toBe('done');
    expect(await api.currentAccountLogin('codex')).toBeNull();
    expect(frames).toMatchObject([{ t: 'accounts.delta', delta: { baseRevision: before.revision + 1, revision: before.revision + 2 } }]);
    const after = current();
    accountStore.apply(frames[0].delta);
    expect(current()).toBe(after);
    expect(after.rows.some(r => r.id === result.accountId)).toBe(true);
    expect(fetch.mock.calls.filter(([url]) => url === '/api/accounts/snapshot')).toHaveLength(1);
    expect(after).toEqual(await api.accountSnapshot());
  });

  it('重置待确认的旧样本刷新失败时只移动 checkedAt，未触及行及投影保留引用', async () => {
    setup('count=100&quota=resetPending&refresh=failed');
    const before = await accountStore.ensure();
    const old = pro(before);
    const other = accountLists(before, { forDisplay: true }).codex.list[0];
    expect(old.quota.status).toBe('resetPending');
    const response = vi.spyOn(api, 'refreshAccount');
    await expect(refreshAccount(key)).rejects.toThrow('本次未能刷新');
    await expect(response.mock.results[0].value).resolves.toMatchObject({ refreshed: false, delta: { baseRevision: before.revision } });
    const after = current();
    expect(pro(after).quota).toMatchObject({ status: 'failed', value: old.quota.value, fetchedAt: old.quota.fetchedAt });
    expect(pro(after).quota.checkedAt!).toBeGreaterThan(old.quota.checkedAt!);
    expect(after.rows.filter((r, i) => r !== before.rows[i])).toEqual([pro(after)]);
    expect(accountLists(after, { forDisplay: true }).codex.list[0]).toBe(other);
    expect(after).toEqual(await api.accountSnapshot());
  });

  it('刷新成功只替换目标；分组、停用、普通移除及独立确认清理', async () => {
    setup('quota=expired');
    const before = await accountStore.ensure();
    expect(pro(before).quota.status).toBe('expired');
    await refreshAccount(key);
    expect(pro(current()).quota.status).toBe('ok');
    const target = { ...key, id: 'codex-api' };
    await changeDisplayGroup({ op: 'create', family: 'codex', name: '备选' });
    const groupId = current().displayGroups[0].groupId;
    await changeDisplayGroup({ op: 'set', ...target, groupId });
    await api.setAccountDisabled(target.family, target.id, true);
    expect(current().rows.find(r => r.id === target.id)).toMatchObject({ disabled: true, displayGroupId: groupId });
    await changeDisplayGroup({ op: 'delete', family: 'codex', groupId });
    expect(current().rows.find(r => r.id === target.id)?.displayGroupId).toBeNull();
    await expect(purgeAccount(target)).rejects.toThrow();
    await expect(api.removeCodexAccount('default')).rejects.toThrow();
    await expect(api.removeCodexAccount(key.id)).rejects.toThrow();
    await api.removeCodexAccount(target.id);
    expect(current().removed.some(r => r.id === target.id)).toBe(true);
    expect(current().rows.some(r => r.id === target.id)).toBe(false);
    for (const body of [target, { ...target, force: false, confirm: 'purge' }]) expect((await post('/api/accounts/purge', body)).ok).toBe(false);
    await purgeAccount(target);
    expect(current().removed).toEqual(before.removed);
    expect(current()).toEqual(await api.accountSnapshot());
  });

  it('编辑旧 id 省略地址和映射保持原值；新增不泄露路径、密钥', async () => {
    setup();
    const before = await accountStore.ensure();
    const old = before.rows.find(r => r.family === 'claude' && r.id === 'a2')!;
    const edit = { id: 'a2', authType: 'authToken' as const };
    expect((await api.apiModelList(edit)).models.length).toBeGreaterThan(0);
    await api.saveApiAccount({ ...edit, label: '编辑后' });
    expect(current().rows.find(r => r.id === edit.id)).toEqual({ ...old, label: '编辑后' });
    await expect(api.saveApiAccount({ ...edit, baseUrl: 'https://new.invalid' })).rejects.toThrow();
    const added = await api.saveApiAccount({ baseUrl: 'https://new.invalid/fixture-path', apiKey: 'fixture-input', authType: 'apiKey' });
    expect(current().rows.some(r => r.id === added.id)).toBe(true);
    expect(JSON.stringify(current())).not.toMatch(/fixture-path|fixture-input/);
    expect(current()).toEqual(await api.accountSnapshot());
  });
});

describe('Kiro 显式登录与主动查看组件', () => {
  const loginPath = '/api/kiro?loginOnly=1';
  const scopePath = '/api/components?scope=kiro';
  const form = { login: null, enabled: true, imports: { kiroIde: true, kiroCli: false }, installed: true, job: null };
  const readLogin = async (): Promise<KiroLoginStatus> => (await fetch(loginPath)).json();
  const readComponents = async (): Promise<ComponentList> => (await fetch(scopePath)).json();

  it('待授权只返回白名单副本，不轮询、不读取组件、不投递增量；取消后才显示安装状态', async () => {
    const { fetch, frames } = setup('dlg=kiro&state=waiting&kiroInstall=failed');
    const status = await readLogin();
    expect(status).toEqual({ login: { loginId: expect.any(String), accountId: null, status: 'waiting',
      url: 'https://example.invalid/mock-kiro', userCode: 'ABCD-1234', error: null } });
    const id = status.login!.loginId;
    status.login!.status = 'done';
    expect((await readLogin()).login?.status).toBe('waiting');
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([loginPath, loginPath]);
    expect(frames).toHaveLength(0);
    expect(JSON.stringify(await api.accountSnapshot())).not.toMatch(/ABCD-1234|about:blank|kiro-L|example\.invalid\/mock-kiro/);
    expect((await api.kiroStatus()).login).toEqual({ ...status.login, status: 'waiting' });
    await api.kiroLoginCancel(id);
    expect(await readLogin()).toEqual({ ...form, installed: false, job: 'failed' });
  });

  it.each(['form', 'failed'])('%s 不返回授权信息；旧无参查询仍返回完整原结构', async state => {
    setup(`dlg=kiro&state=${state}`);
    expect(await readLogin()).toEqual(form);
    const legacy = await api.kiroStatus();
    expect(legacy.service).toMatchObject({ enabled: true, accounts: 4, usable: 1 });
    expect(legacy.imports).toEqual(form.imports);
    expect(legacy.login).toEqual(state === 'failed' ? expect.objectContaining({ status: 'failed' }) : null);
    const scoped = await readComponents();
    expect(scoped.list.map(item => item.id)).toEqual(['kiro', 'kirocli']);
    expect(scoped).toEqual(await api.components());
    expect(await (await fetch('/api/components?group=runtime')).json()).toEqual(scoped);
  });

  it.each(['running', 'failed', 'missing'])('kiroInstall=%s 仅覆盖新查询的引擎，不污染 CLI 和旧资料', async install => {
    setup(`dlg=kiro&state=form&kiroInstall=${install}`);
    const job = install === 'missing' ? null : install;
    expect(await readLogin()).toEqual({ ...form, installed: false, job });
    const scoped = await readComponents();
    const legacy = await api.components();
    expect(legacy.list[0]).toMatchObject({ installed: true, version: '0.9.9', job: null });
    expect(scoped.list).toEqual([{
      ...legacy.list[0], installed: false, version: null,
      service: { ...legacy.list[0].service, state: 'stopped', port: null },
      job: job ? { kind: 'install', state: job, error: null } : null,
    }, legacy.list[1]]);
  });

  it('错值、重复、混用、附加参数或错误方法都拒绝，不回落旧响应或原始传输', async () => {
    installAccountSnapshotMock(new URLSearchParams('dlg=kiro&state=waiting'));
    for (const path of [
      '/api/kiro?loginOnly=0', '/api/kiro?scope=kiro', `${loginPath}&loginOnly=1`, `${loginPath}&extra=1`,
      '/api/components?scope=all', '/api/components?loginOnly=1', `${scopePath}&scope=kiro`, `${scopePath}&group=runtime`,
    ]) {
      const response = await fetch(new Request(`https://mock.invalid${path}`));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: expect.stringMatching(/^无效(组件|登录)查询$/) });
    }
    for (const path of [loginPath, scopePath]) expect((await post(path, {})).status).toBe(400);
    expect(blocked).not.toHaveBeenCalled();
  });
});

describe('模拟页安装边界', () => {
  it('外链保护不读取桥 getter；乱序卸载后恢复原描述符、缺失属性、窗口事件和原生链接行为', async () => {
    vi.stubGlobal('open', blocked);
    vi.stubGlobal('cosyeeDesktop', undefined);
    Object.defineProperty(window, 'cosyeeDesktop', { configurable: true, enumerable: false, get: blocked });
    vi.stubGlobal('__cosyeeOpenExternal', blocked);
    vi.stubGlobal('__cosyeeBrowserWindow', undefined);
    Reflect.deleteProperty(window, '__cosyeeBrowserWindow');
    const keys = ['open', 'cosyeeDesktop', '__cosyeeOpenExternal', '__cosyeeBrowserWindow', 'dispatchEvent'];
    const descriptors = () => keys.map(k => Object.getOwnPropertyDescriptor(window, k));
    const before = descriptors();
    const link = document.createElement('a');
    link.href = 'https://example.invalid/mock-kiro';
    document.body.append(link);
    const panel = vi.fn();
    const ordinary = vi.fn();
    window.addEventListener(BROWSER_OPEN_EVENT, panel);
    window.addEventListener('mock:ordinary', ordinary);
    try {
      const outer = installAccountSnapshotMock(new URLSearchParams());
      const inner = installAccountSnapshotMock(new URLSearchParams());
      outer.uninstall();
      outer.uninstall();
      expect(window.cosyeeDesktop).toBeUndefined();
      expect(window.__cosyeeOpenExternal).toBeUndefined();
      expect(window.__cosyeeBrowserWindow).toBeUndefined();
      expect(window.open(link.href)).toBeNull();
      await openExternal(link.href);
      openInPanel(link.href);
      window.dispatchEvent(new Event('mock:ordinary'));
      expect(ordinary).toHaveBeenCalledTimes(1);
      expect(panel).not.toHaveBeenCalled();
      for (const type of ['click', 'auxclick', 'contextmenu', 'dragstart']) {
        expect(link.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }))).toBe(false);
      }
      inner.uninstall();
      expect(descriptors()).toEqual(before);
      window.dispatchEvent(new Event(BROWSER_OPEN_EVENT));
      expect(panel).toHaveBeenCalledTimes(1);
      expect(link.dispatchEvent(new Event('contextmenu', { cancelable: true }))).toBe(true);
    } finally {
      window.removeEventListener(BROWSER_OPEN_EVENT, panel);
      window.removeEventListener('mock:ordinary', ordinary);
    }
  });

  it.each(['cosyeeDesktop', '__cosyeeOpenExternal', 'open', 'dispatchEvent'])('无法接管 %s 时回滚并拒绝挂载', key => {
    const clear = vi.spyOn(accountStore, 'clear');
    const keys = ['open', 'cosyeeDesktop', '__cosyeeOpenExternal', '__cosyeeBrowserWindow', 'dispatchEvent'];
    const descriptors = () => keys.map(k => Object.getOwnPropertyDescriptor(window, k));
    const before = descriptors();
    const define = Object.defineProperty;
    const spy = vi.spyOn(Object, 'defineProperty').mockImplementation((target, name, descriptor) => {
      if (target === window && name === key) throw new Error('不能覆盖');
      return define(target, name, descriptor);
    });
    try { expect(() => installAccountSnapshotMock(new URLSearchParams())).toThrow('拒绝安装'); }
    finally { spy.mockRestore(); }
    expect(clear).not.toHaveBeenCalled();
    expect(descriptors()).toEqual(before);
    expect(window.fetch).toBe(blocked);
    expect(window.__cosyeeLocalRemote?.request).toBe(blocked);
  });

  it('clear 前已隔离所有应用传输与身份，未知请求和外站不调用原能力', async () => {
    const open = vi.fn();
    vi.stubGlobal('XMLHttpRequest', class { open(...args: unknown[]) { open(...args); } });
    const original = window.localStorage;
    const clear = accountStore.clear;
    const protectedAtClear: boolean[] = [];
    vi.spyOn(accountStore, 'clear').mockImplementation(() => {
      protectedAtClear.push(window.localStorage !== original && window.fetch !== blocked
        && !window.__cosyeeLocalRemote && navigator.sendBeacon('/api/accounts') === false);
      clear();
    });
    const mock = installAccountSnapshotMock(new URLSearchParams());
    expect(protectedAtClear).toEqual([true]);
    for (const path of ['/api/accounts', '/api/unknown', '/ws', 'https://external.invalid/assets/a.js']) {
      expect((await fetch(path)).ok).toBe(false);
      expect(() => new XMLHttpRequest().open('GET', path)).toThrow('禁止真实连接');
      expect(() => new EventSource(path)).toThrow('禁止真实连接');
      expect(navigator.sendBeacon(path)).toBe(false);
    }
    expect(open).not.toHaveBeenCalled();
    expect(() => new WebSocket(`ws://${location.host}/ws`, 'vite-hmr')).toThrow('禁止真实连接');
    expect(() => new WebSocket('ws://external.invalid/', 'vite-hmr')).toThrow('禁止真实连接');
    expect(window.__cosyeeLocalRemote).toBeUndefined();
    expect((await fetch(new Request('https://mock.invalid/api/accounts/snapshot'))).ok).toBe(true);
    mock.uninstall();
    expect(protectedAtClear).toEqual([true, true]);
    expect(window.__cosyeeLocalRemote?.request).toBe(blocked);
    expect(navigator.sendBeacon).toBe(blocked);
    expect(window.localStorage).toBe(original);
  });

  it('嵌套安装和乱序重复卸载保留上层缓存，最后恢复；同源资源和 HMR 可用', async () => {
    const resource = vi.fn(async () => new Response('asset'));
    const hmr = vi.fn();
    const open = vi.fn();
    vi.stubGlobal('fetch', resource);
    vi.stubGlobal('WebSocket', hmr);
    vi.stubGlobal('XMLHttpRequest', class { open(...args: unknown[]) { open(...args); } });
    const outer = installAccountSnapshotMock(new URLSearchParams());
    localStorage.setItem('preview', 'outer');
    const inner = installAccountSnapshotMock(new URLSearchParams('count=100'));
    expect(localStorage.getItem('preview')).toBeNull();
    inner.uninstall();
    expect(localStorage.getItem('preview')).toBe('outer');
    const last = installAccountSnapshotMock(new URLSearchParams('count=100'));
    const before = await accountStore.ensure();
    outer.uninstall();
    outer.uninstall();
    expect(current()).toBe(before);
    expect(before.rows.filter(r => r.family === 'codex')).toHaveLength(100);
    expect(resource).not.toHaveBeenCalled();
    expect(await (await fetch('/@vite/client')).text()).toBe('asset');
    new XMLHttpRequest().open('GET', '/assets/local.svg');
    new WebSocket(`ws://${location.host}/`, 'vite-hmr');
    expect(resource).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
    expect(hmr).toHaveBeenCalledTimes(1);
    const guarded = window.fetch;
    window.fetch = blocked;
    expect(() => installAccountSnapshotMock(new URLSearchParams())).toThrow('拒绝安装');
    window.fetch = guarded;
    last.uninstall();
    expect(window.fetch).toBe(resource);
    expect(window.WebSocket).toBe(hmr);
    expect(window.EventSource).toBe(blocked);
  });

  it('无法屏蔽桥时拒绝安装，逆序恢复且不清缓存', () => {
    const clear = vi.spyOn(accountStore, 'clear');
    const define = Object.defineProperty;
    const spy = vi.spyOn(Object, 'defineProperty').mockImplementation((target, key, descriptor) => {
      if (target === window && key === '__cosyeeLocalRemote') throw new Error('不能覆盖');
      return define(target, key, descriptor);
    });
    try { expect(() => installAccountSnapshotMock(new URLSearchParams())).toThrow('拒绝安装'); }
    finally { spy.mockRestore(); }
    expect(clear).not.toHaveBeenCalled();
    expect(window.fetch).toBe(blocked);
    expect(window.WebSocket).toBe(blocked);
    expect(navigator.sendBeacon).toBe(blocked);
    expect(window.__cosyeeLocalRemote?.request).toBe(blocked);
  });
});

it('Kiro 待授权优先于安装失败；真实弹窗点击不外发，只轮询原登录且不提交', async () => {
  history.replaceState({}, '', '/?dev=account&dlg=kiro&state=waiting&kiroInstall=failed');
  vi.stubGlobal('cosyeeDesktop', { openExternal: blocked });
  vi.stubGlobal('__cosyeeOpenExternal', blocked);
  vi.stubGlobal('open', blocked);
  const panel = vi.fn();
  window.addEventListener(BROWSER_OPEN_EVENT, panel);
  const mock = installAccountSnapshotMock(new URLSearchParams(location.search));
  const requests = vi.spyOn(window, 'fetch');
  const progress = vi.spyOn(api, 'kiroLoginStatus');
  try {
    const { KiroAccountDialog } = await import('../ui/sidebar/KiroAccountDialog');
    vi.useFakeTimers();
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => { root!.render(createElement(StrictMode, null, createElement(KiroAccountDialog, { onClose: vi.fn(), onDone: vi.fn() }))); });
    expect(document.body.textContent).toContain('等你在浏览器里完成授权');
    expect(document.body.textContent).toContain('ABCD-1234');
    const link = document.querySelector<HTMLAnchorElement>('a[href="https://example.invalid/mock-kiro"]')!;
    const authorize = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('一键授权'))!;
    expect(authorize.disabled).toBe(false);
    await act(async () => {
      expect(link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))).toBe(false);
      authorize.click();
    });
    for (let i = 0; i < 2; i++) await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(document.body.textContent).not.toMatch(/无法确认当前登录或安装状态|登录状态已变化/);
    expect(document.body.textContent).toContain('ABCD-1234');
    const paths = requests.mock.calls.map(([path, init]) => {
      expect(init?.method ?? 'GET').toBe('GET');
      return String(path);
    });
    expect(paths).toContain('/api/browser');
    const initial = await progress.mock.results[0].value;
    if (!('login' in initial) || !initial.login) throw new Error('缺少原登录');
    const poll = `/api/kiro/login/${initial.login.loginId}`;
    expect(paths.filter(p => p !== '/api/browser')).toEqual(['/api/kiro?loginOnly=1', poll, poll]);
    expect(panel).not.toHaveBeenCalled();
    expect(blocked).not.toHaveBeenCalled();
  } finally {
    act(() => root?.unmount());
    root = undefined;
    requests.mockRestore();
    mock.uninstall();
    window.removeEventListener(BROWSER_OPEN_EVENT, panel);
  }
  expect(window.open).toBe(blocked);
  expect(window.cosyeeDesktop?.openExternal).toBe(blocked);
  expect(window.__cosyeeOpenExternal).toBe(blocked);
});

it('账号深链只取一次当前登录，存储与授权详情均不回退', async () => {
  history.replaceState({}, '', '/?dev=account&dlg=codex&state=waiting');
  const query = vi.spyOn(api, 'currentAccountLogin');
  const storage = window.localStorage;
  const { default: Page } = await import('./account');
  expect(window.localStorage).not.toBe(storage);
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(createElement(StrictMode, null, createElement(Page))); });
  expect(query.mock.calls).toEqual([['codex']]);
  expect(document.body.textContent).toContain('WXYZ-9876');
  expect((await window.fetch('/api/accounts/not-mocked')).ok).toBe(false);
});

it('账本管理入口也只取一份快照，账号时钟不受账本固定时间影响', async () => {
  history.replaceState({}, '', '/?dev=ledger&scene=manager&count=100');
  const { default: Page } = await import('./ledger');
  const reads = vi.spyOn(api, 'accountSnapshot');
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(createElement(StrictMode, null, createElement(Page))); });
  expect(reads).toHaveBeenCalledTimes(1);
  expect(document.querySelector('[role="dialog"][aria-label="管理账号"]')).not.toBeNull();
  const rows = current().rows.filter(r => r.family === 'codex');
  expect(rows).toHaveLength(100);
  expect(rows[0].quota.status).toBe('ok');
  expect(rows.map(r => r.quota.status)).toEqual(expect.arrayContaining(['failed', 'expired', 'resetPending']));
  expect(current().removed).toHaveLength(1);
  expect(current().families.claude.duplicates).toBeGreaterThan(0);
});

const click = async (el?: Element | null) => {
  expect(el).toBeTruthy();
  await act(async () => { el!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
};

it.each([4, 100])('生产菜单 → 看板 → 管理，%i 个 Codex 冷读一次、热切换和展开零请求', async count => {
  const { fetch: local } = setup(`dev=account&count=${count}`);
  const { createMockManageClient } = await import('./manage/mock');
  const client = createMockManageClient('waiting');
  const codex = (await client.listAccounts('codex')).find(a => a.kind === 'codex')!;
  const [flow] = await client.listLogins();
  const detail = await client.getLogin(flow.flowId);
  const fallback = local.getMockImplementation()!;
  local.mockImplementation(async (url, init) => {
    const json = (data: unknown) => new Response(JSON.stringify(data));
    switch (url) {
      case TOPOLOGY_ROUTES.view: return json({ ...await client.getEnvironment(), members: [], namespaces: [], version: 1 });
      case '/api/manage/capabilities': return json(await client.getCapabilities());
      case '/api/manage/accounts': return json(current().rows.filter(r => r.family === 'codex').map(r => ({ ...codex, id: r.id })));
      case '/api/manage/logins': return json([{ ...flow, kind: 'codex', family: 'codex' }]);
      case `/api/manage/logins/${flow.flowId}`: return json({ ...detail, kind: 'codex', family: 'codex', waiting: { ...detail?.waiting, userCode: 'WXYZ-9876' } });
      default: return fallback(url, init);
    }
  });
  const { AccountMenu } = await import('../ui/sidebar/AccountMenu');
  const calls = vi.mocked(fetch).mock.calls;
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(createElement(StrictMode, null, createElement(AccountMenu, { account: null }))); });
  await click(document.querySelector('[aria-label="账户菜单"]'));
  expect(document.querySelector('.cz-qb-row')).not.toBeNull();
  await click([...document.querySelectorAll('button')].find(b => b.textContent?.includes('管理账号')));
  const tab = (title: string) => [...document.querySelectorAll('[role="tab"]')].find(t => t.querySelector('.cz-am-nav__name')?.textContent === title);
  expect(tab('Codex')?.querySelector('.cz-am-nav__count')?.textContent).toBe(String(count));
  expect(calls.filter(([url]) => String(url).startsWith('/api/accounts/'))).toEqual([['/api/accounts/snapshot', expect.anything()]]);
  expect(calls.filter(([url, init]) => url === '/api/manage/accounts' && !init?.signal?.aborted)).toHaveLength(1);
  expect(calls.some(([url]) => /^\/api\/(kiro|components)(\?|$)/.test(String(url)))).toBe(false);
  const cold = calls.length;
  await click(tab('Codex'));
  const head = document.querySelector<HTMLElement>('.cz-am-row__head')!;
  const expanded = head.getAttribute('aria-expanded');
  head.focus();
  await click(head);
  expect(head.getAttribute('aria-expanded')).not.toBe(expanded);
  await click(head);
  expect(document.activeElement).toBe(head);
  await click(tab('Claude 订阅'));
  await click(tab('Codex'));
  expect(calls.length).toBe(cold);
  await click([...document.querySelectorAll('button')].find(b => b.textContent?.includes('继续登录')));
  expect(calls.slice(cold).map(([url]) => url)).toEqual([`/api/manage/logins/${flow.flowId}`, '/api/manage/logins']);
  expect(document.body.textContent).toContain('WXYZ-9876');
}, 15000);
