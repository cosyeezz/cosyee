// @vitest-environment jsdom
import { MenuWithHost } from './ManageHost.testUtils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountList, AgyAccountList, CodexAccountList, PiAccountEntry, PiAccountList } from '@cosyee/shared';
import { managerSection } from './managerTestUtils';
vi.mock('../../core/manageClient', async () => ({ createManageClient: (await import('../../dev/manage/mock')).createMockManageClient }));
import { menuFetch } from './accountMenuFixture';

import { PiCardBody } from './AccountCard';
import { usePiModelVersions } from '../../core/piModelVersions';
import { PiModelsDialog } from './PiModelsDialog';
import { piPlan, piSubtitle, piTitle } from './accountParts';


/** 路由表不区分 refresh=1 / cached=1 / turn=1：找不到精确匹配时去掉这几个参数再找 */
const routeKey = (key: string) => {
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

interface Call { method: string; url: string; body: unknown }
let calls: Call[];
let routes: Record<string, (body: unknown) => { status?: number; body: unknown }>;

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
const type = (el: HTMLInputElement, v: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
});
const dlg = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const btnBy = (text: string) => [...dlg().querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text)!;

describe('Pi 自定义接口管理模型', () => {
  const endpoint = '/api/manage/accounts/pi/p1/actions/models-view';
  const save = '/api/manage/accounts/pi/p1/actions/manage-models';
  const route = `POST ${endpoint}`;
  const mountDialog = () => {
    function Harness() {
      const versions = usePiModelVersions();
      return <><output>{versions.get('p1') ?? 0}</output><PiModelsDialog id="p1" title="测试网关" onClose={vi.fn()} load={async body => {
        const saving = body.action === 'save';
        const payload = saving ? body.range === 'specified' ? { mode: 'list', models: body.models } : { mode: 'auto' }
          : { preview: body.action === 'preview' };
        const res = await fetch(saving ? save : endpoint, { method: 'POST', body: JSON.stringify(payload) });
        if (!res.ok) throw new Error('读取失败');
        return saving ? { range: body.range ?? 'auto', models: body.models ?? [] } : res.json();
      }} /></>;
    }
    mount(<Harness />);
  };
  it('预览全量可搜索，指定不能为空，切换模式保留勾选和手填项；只在保存成功后失效缓存', async () => {
    routes[`POST ${save}`] = () => ({ body: { ok: true } });
    routes[route] = body => ({ body: { range: 'specified', models: (body as { preview: boolean }).preview
      ? Array.from({ length: 151 }, (_, i) => `m-${i}`) : ['old'] } });
    mountDialog();
    await flush();
    expect(calls).toEqual([{ method: 'POST', url: endpoint, body: { preview: false } }]);
    expect(dlg().querySelector('input[type=password]')).toBeNull();
    click(btnBy('清空选择'));
    expect(btnBy('保存').disabled).toBe(true);
    click(btnBy('重新拉取'));
    await flush();
    expect(calls[1]).toEqual({ method: 'POST', url: endpoint, body: { preview: true } });
    const search = dlg().querySelector<HTMLInputElement>('[aria-label="搜索模型"]')!;
    type(search, 'M-150');
    expect(dlg().textContent).toContain('m-150');
    click(dlg().querySelector('input[type=checkbox]')!);
    type(search, ' local ');
    click(btnBy('添加'));
    click(btnBy('自动获取'));
    click(btnBy('指定模型'));
    expect(dlg().textContent).toContain('已选 2 个');
    expect(host!.textContent).toBe('0');
    click(btnBy('保存'));
    await flush();
    expect(calls[2]).toEqual({ method: 'POST', url: save, body: { mode: 'list', models: ['m-150', 'local'] } });
    expect(host!.textContent).toBe('1');
  });
  it('失败可重试，自动保存不传候选，取消不写入', async () => {
    mountDialog();
    await flush();
    expect(dlg().textContent).toContain('读取失败');
    routes[route] = () => ({ body: { range: 'auto', models: ['a'] } });
    click(btnBy('重试'));
    await flush();
    delete routes[route];
    click(btnBy('重新拉取'));
    await flush();
    expect(dlg().textContent).toContain('拉取失败');
    click(btnBy('保存'));
    await flush();
    expect(calls[3]).toEqual({ method: 'POST', url: save, body: { mode: 'auto' } });
    expect(dlg().textContent).toContain('保存失败');
    expect(host!.textContent).toBe('0');
    click(btnBy('取消'));
    await flush();
    expect(calls).toHaveLength(4);
  });
});

const piEntry = (over: Partial<PiAccountEntry> = {}): PiAccountEntry => ({
  id: 'p1',
  label: '',
  provider: 'anthropic',
  providerName: 'Anthropic',
  authType: 'oauth',
  plan: 'Claude Pro / Max',
  loggedIn: true,
  authError: null,
  active: true,
  running: 0,
  email: 'me@example.com',
  ...over,
});

function stubFetch() {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    const key = `${method} ${url}`;
    const r = (routes[key] ?? routes[routeKey(key)])?.(body) ?? { status: 404, body: { error: 'not found' } };
    const result = r.body;
    return new Response(JSON.stringify(result), { status: r.status ?? 200 });
  }));
}

beforeEach(() => {
  calls = [];
  routes = {};
  stubFetch();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Pi accountParts / 卡片 / 添加入口', () => {
  it('标题、副标题、套餐与移除限制', () => {
    const a = piEntry();
    expect(piTitle(a)).toBe('me@example.com');
    expect(piSubtitle(a)).toBe('Anthropic');
    expect(piPlan(a)).toBe('Claude Pro / Max');
    expect(piPlan(piEntry({ authType: 'apiKey', plan: null }))).toBe('API Key');
    expect(piPlan(piEntry({ authType: 'custom', plan: null }))).toBe('自定义接口');
    const off = piEntry({ label: '工作', loggedIn: false, running: 2 });
    expect(piTitle(off)).toBe('工作');
    expect(piSubtitle(off)).toBe('2 个执行中 · Anthropic · me@example.com · 需要登录');
    expect(piTitle(piEntry({ email: null }))).toBe('Anthropic');
  });

  it('PiCardBody：订阅显示无额度接口，API Key 显示按量计费', () => {
    mount(<PiCardBody a={piEntry()} />);
    expect(host!.textContent).toContain('me@example.com');
    expect(host!.textContent).toContain('Claude Pro / Max');
    expect(host!.textContent).toContain('无额度接口');
    act(() => root!.unmount());
    mount(<PiCardBody a={piEntry({ authType: 'apiKey', plan: null, email: null, provider: 'deepseek', providerName: 'DeepSeek' })} />);
    expect(host!.textContent).toContain('按量计费（无额度接口）');
    expect(host!.textContent).toContain('DeepSeek');
  });

});

describe('AccountMenu & AccountManager · Pi 分组', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('fetch', vi.fn(menuFetch(() => routes, calls)));
    const accounts: AccountList = {
      list: [{ id: 'default', label: '', name: 'cosyeey', plan: 'Pro', loggedIn: true, active: true, isDefault: true }],
    };
    const agy: AgyAccountList = { installed: false, list: [] };
    const codex: CodexAccountList = { installed: false, list: [] };
    const pi: PiAccountList = {
      installed: true,
      list: [
        piEntry(),
        piEntry({ id: 'p2', label: 'DeepSeek 工作', provider: 'deepseek', providerName: 'DeepSeek', authType: 'apiKey', plan: null, email: null, active: false }),
        piEntry({ id: 'p4', label: '测试网关', provider: 'cosyee-custom', authType: 'custom', active: false, email: null }),
        piEntry({ id: 'p3', label: '过期的', loggedIn: false, authError: 'HTTP 401', active: false, email: null }),
      ],
    };
    routes = {
      'seed:claude': () => ({ body: accounts }),
      'seed:agy': () => ({ body: agy }),
      'seed:codex': () => ({ body: codex }),
      'seed:pi': () => ({ body: pi }),
      'seed:quota:default': () => ({ body: null }),
      'POST /api/manage/active': body => {
        for (const a of pi.list) a.active = a.id === (body as { accountId: string }).accountId;
        return { body: { ok: true } };
      },
    };
  });

  it('Pi 没有额度数据：弹层看板里没有 Pi 分组；统一管理仍可添加', async () => {
    mount(<MenuWithHost account={{ name: 'cosyeey', plan: 'Pro' }} />);
    click(document.querySelector('[aria-label="账户菜单"]')!);
    await flush();
    // 看板只收有额度数据的账号：Pi 账号（订阅登录 / API Key）都没有额度接口，不进弹层
    expect(document.querySelector('.cz-acct-menu [role="group"][aria-label="Pi"]')).toBeNull();
    expect(document.querySelector('.cz-acct-menu')!.textContent).not.toContain('DeepSeek 工作');

    click([...document.querySelectorAll('button')].find((b) => b.textContent?.includes('管理账号'))!);
    await flush();
    const sec = managerSection('Pi')!;
    expect(sec).toBeTruthy();
    expect(sec.closest('[role="tabpanel"]')?.querySelector('.cz-mc-head__acts')?.textContent).toContain('新增账号');
    expect(calls.map(c => c.url)).toEqual(['/api/vault/status', '/api/accounts/snapshot', '/api/engine/instances']);
  });
});
