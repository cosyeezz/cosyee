// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountList, AccountLogin, AgyAccountList, CodexAccountList, PiAccountEntry, PiAccountList } from '@cosyee/shared';
import { managerRowOf, managerSection, menuLabelsOf, rowAct } from './managerTestUtils';
import { menuFetch } from './accountMenuFixture';
import { AccountMenu } from './AccountMenu';
import { PiCardBody } from './AccountCard';
import { AddTargetSeg } from './AddTargetSeg';
import { usePiModelVersions } from '../../core/piModelVersions';
import { PiModelsDialog } from './PiModelsDialog';
import { PiAccountDialog } from './PiAccountDialog';
import { piPlan, piSubtitle, piTitle } from './accountParts';

// 账号页只用它决定虚拟机模式显示什么，单独模拟，不混进请求核对
vi.mock('../../core/features', () => ({ useVmMode: () => false }));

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
const methodBy = (m: string) => dlg().querySelector<HTMLButtonElement>(`[role="radio"][data-method="${m}"]`)!;
const provBy = (name: string) => [...dlg().querySelectorAll<HTMLButtonElement>('.cz-pi-prov')].find((b) => b.querySelector('.cz-pi-prov__name')?.textContent === name)!;
const btnBy = (text: string) => [...dlg().querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text)!;

describe('Pi 自定义接口管理模型', () => {
  const endpoint = '/api/pi-accounts/models';
  const route = `POST ${endpoint}`;
  const mountDialog = () => {
    function Harness() {
      const versions = usePiModelVersions();
      return <><output>{versions.get('p1') ?? 0}</output><PiModelsDialog id="p1" title="测试网关" onClose={vi.fn()} /></>;
    }
    mount(<Harness />);
  };
  it('预览全量可搜索，指定不能为空，切换模式保留勾选和手填项；只在保存成功后失效缓存', async () => {
    routes[route] = body => ({ body: { range: 'specified', models: (body as { action: string }).action === 'preview'
      ? Array.from({ length: 151 }, (_, i) => `m-${i}`) : ['old'] } });
    mountDialog();
    await flush();
    expect(calls).toEqual([{ method: 'POST', url: endpoint, body: { id: 'p1', action: 'read' } }]);
    expect(dlg().querySelector('input[type=password]')).toBeNull();
    click(btnBy('清空选择'));
    expect(btnBy('保存').disabled).toBe(true);
    click(btnBy('重新拉取'));
    await flush();
    expect(calls[1]?.body).toEqual({ id: 'p1', action: 'preview' });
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
    expect(calls[2]?.body).toEqual({ id: 'p1', action: 'save', range: 'specified', models: ['m-150', 'local'] });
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
    expect(calls[3]?.body).toEqual({ id: 'p1', action: 'save', range: 'auto' });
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
  quota: null,
  ...over,
});

const loginOf = (over: Partial<AccountLogin>): AccountLogin => ({
  loginId: 'pl-1',
  status: 'waiting',
  url: null,
  userCode: null,
  provider: 'anthropic',
  prompt: null,
  progress: null,
  accountId: null,
  error: null,
  ...over,
});

function stubFetch() {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    const wrapped = method === 'POST' && url.endsWith('?accountDelta=1');
    const key = `${method} ${wrapped ? url.split('?')[0] : url}`;
    const r = (routes[key] ?? routes[routeKey(key)])?.(body) ?? { status: 404, body: { error: 'not found' } };
    const result = wrapped && (r.status ?? 200) < 400 ? { value: r.body, revision: 1, delta: null } : r.body;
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

  it('AddTargetSeg：pi 选项与未安装提示', () => {
    const onChange = vi.fn();
    const targetBtn = (name: string) =>
      [...host!.querySelectorAll<HTMLButtonElement>('[aria-label="添加到"] button')].find((b) => b.textContent?.trim() === name)!;
    mount(<AddTargetSeg target="claude" piDisabled onChange={onChange} />);
    const r = targetBtn('Pi');
    expect(r).toBeTruthy();
    expect(r.disabled).toBe(true);
    expect(host!.textContent).toContain('没有安装 Pi');
    act(() => root!.unmount());
    mount(<AddTargetSeg target="claude" onChange={onChange} />);
    click(targetBtn('Pi'));
    expect(onChange).toHaveBeenCalledWith('pi');
  });
});

describe('PiAccountDialog', () => {
  it('订阅登录：选提供方 → 回答选择题 → 链接 + 授权码 → 完成并可切换', async () => {
    vi.useFakeTimers();
    const onDone = vi.fn();
    const onSwitch = vi.fn();
    let poll = 0;
    routes['POST /api/pi-accounts/login'] = () => ({ body: loginOf({ status: 'starting', provider: 'openai-codex' }) });
    routes['GET /api/pi-accounts/login/pl-1'] = () => {
      poll++;
      if (poll === 1) return { body: loginOf({ provider: 'openai-codex', prompt: { id: 'q1', kind: 'select', message: '选择登录方式', placeholder: null, options: [{ id: 'browser', label: '浏览器登录', description: null }, { id: 'device', label: '设备码', description: '适合远程' }] } }) };
      if (poll === 2) return { status: 500, body: { error: '网络抖动' } };
      if (poll === 3) return { body: loginOf({ provider: 'openai-codex', url: 'https://auth.openai.com/oauth', prompt: { id: 'q2', kind: 'code', message: '粘贴授权码', placeholder: null, options: null } }) };
      return { body: loginOf({ provider: 'openai-codex', status: 'done', accountId: 'p9' }) };
    };
    routes['POST /api/pi-accounts/login/pl-1/answer'] = () => ({ body: { ok: true } });

    mount(<PiAccountDialog onClose={vi.fn()} onDone={onDone} onSwitch={onSwitch} />);
    expect(methodBy('oauth').getAttribute('aria-checked')).toBe('true');
    // 订阅登录只列出支持订阅的提供方
    expect(provBy('DeepSeek')).toBeUndefined();
    click(provBy('OpenAI Codex'));
    type(dlg().querySelector<HTMLInputElement>('input[placeholder*="工作"]')!, '团队');
    click(btnBy('开始登录'));
    await flush();
    expect(calls[0]).toEqual({ method: 'POST', url: '/api/pi-accounts/login?accountDelta=1', body: { method: 'oauth', provider: 'openai-codex', label: '团队' } });
    expect(dlg().textContent).toContain('正在启动登录');

    await act(async () => { vi.advanceTimersByTime(1000); });
    await flush();
    expect(dlg().textContent).toContain('选择登录方式');
    click(btnBy('设备码适合远程'));
    await flush();
    expect(calls.at(-1)).toEqual({ method: 'POST', url: '/api/pi-accounts/login/pl-1/answer?accountDelta=1', body: { promptId: 'q1', value: 'device' } });

    await act(async () => { vi.advanceTimersByTime(1000); });
    await flush();
    expect(dlg().textContent).toContain('读取登录进度失败：账号请求失败（HTTP 500）');
    expect(dlg().textContent).not.toContain('网络抖动');

    await act(async () => { vi.advanceTimersByTime(1000); });
    await flush();
    expect(dlg().textContent).not.toContain('网络抖动');
    expect(dlg().textContent).not.toContain('读取登录进度失败');
    expect(dlg().querySelector<HTMLAnchorElement>('a[href="https://auth.openai.com/oauth"]')?.textContent).toBe('用系统浏览器打开');
    const code = dlg().querySelector<HTMLInputElement>('input[placeholder*="授权码"]')!;
    expect(btnBy('提交').disabled).toBe(true);
    type(code, 'auth-code-123');
    click(btnBy('提交'));
    expect(code.value).toBe('');
    await flush();
    expect(calls.at(-1)).toEqual({ method: 'POST', url: '/api/pi-accounts/login/pl-1/answer?accountDelta=1', body: { promptId: 'q2', value: 'auth-code-123' } });

    await act(async () => { vi.advanceTimersByTime(1000); });
    await flush();
    expect(onDone).toHaveBeenCalledWith('p9');
    expect(dlg().textContent).toContain('登录成功');
    click(btnBy('用于新的委派任务'));
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(onSwitch).toHaveBeenCalledWith('p9');
  });

  it('API Key：只列支持 Key 的提供方，提交后立即清空 Key', async () => {
    routes['POST /api/pi-accounts/login'] = () => ({ body: loginOf({ status: 'done', provider: 'deepseek', accountId: 'p2' }) });
    const onDone = vi.fn();
    mount(<PiAccountDialog onClose={vi.fn()} onDone={onDone} onSwitch={vi.fn()} />);
    click(methodBy('apiKey'));
    expect(provBy('OpenAI Codex')).toBeUndefined();
    click(provBy('DeepSeek'));
    const key = dlg().querySelector<HTMLInputElement>('input[type="password"]')!;
    expect(btnBy('添加账号').disabled).toBe(true);
    type(key, 'sk-deep-secret');
    click(btnBy('添加账号'));
    expect(key.value).toBe('');
    await flush();
    expect(calls[0]!.body).toEqual({ method: 'apiKey', provider: 'deepseek', label: '', apiKey: 'sk-deep-secret' });
    expect(onDone).toHaveBeenCalledWith('p2');
  });

  it('自定义接口：地址 + Key + 可选模型；服务端报错显示在对话框里', async () => {
    routes['POST /api/pi-accounts/login'] = () => ({ status: 400, body: { error: '接口地址必须是 http(s):// 开头的网址' } });
    mount(<PiAccountDialog onClose={vi.fn()} onDone={vi.fn()} onSwitch={vi.fn()} />);
    click(methodBy('custom'));
    expect(dlg().querySelector('.cz-pi-provs')).toBeNull();
    type(dlg().querySelector<HTMLInputElement>('input[placeholder="https://example.com/v1"]')!, 'ftp://x');
    type(dlg().querySelector<HTMLInputElement>('input[type="password"]')!, 'sk-c');
    type(dlg().querySelector<HTMLInputElement>('input[placeholder*="deepseek-chat"]')!, 'm1, m2');
    click(btnBy('添加账号'));
    await flush();
    expect(calls[0]!.body).toEqual({ method: 'custom', provider: 'cosyee-custom', label: '', apiKey: 'sk-c', baseUrl: 'ftp://x', models: 'm1, m2' });
    expect(dlg().textContent).toContain('账号请求失败（HTTP 400）');
    expect(dlg().textContent).not.toContain('接口地址必须是 http(s):// 开头的网址');
  });

  it('重新登录：固定提供方与方式，不显示备注名；取消调用 cancel；轮询 404 进入失败态并可重试', async () => {
    vi.useFakeTimers();
    routes['POST /api/pi-accounts/login'] = () => ({ body: loginOf({ accountId: 'p1', url: 'https://claude.ai/oauth' }) });
    routes['POST /api/pi-accounts/login/pl-1/cancel'] = () => ({ body: { ok: true } });
    const onClose = vi.fn();
    mount(<PiAccountDialog relogin={{ id: 'p1', title: '主力', active: true, provider: 'deepseek', authType: 'apiKey' }} onClose={onClose} onDone={vi.fn()} onSwitch={vi.fn()} />);
    expect(dlg().getAttribute('aria-label')).toBe('重新登录 Pi：主力');
    expect(dlg().querySelector('[role="radiogroup"][aria-label="登录方式"]')).toBeNull();
    expect(dlg().querySelector('.cz-pi-fixed')?.textContent).toBe('DeepSeek');
    expect(dlg().querySelector('input[placeholder*="工作"]')).toBeNull();
    type(dlg().querySelector<HTMLInputElement>('input[type="password"]')!, 'sk-new');
    click(btnBy('保存修改'));
    await flush();
    expect(calls[0]!.body).toEqual({ method: 'apiKey', provider: 'deepseek', accountId: 'p1', apiKey: 'sk-new' });
    click(btnBy('取消登录'));
    click(btnBy('中断登录'));
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(calls.some((c) => c.method === 'POST' && c.url === '/api/pi-accounts/login/pl-1/cancel?accountDelta=1')).toBe(true);
    expect(onClose).toHaveBeenCalled();

    act(() => root!.unmount());
    routes['GET /api/pi-accounts/login/pl-1'] = () => ({ status: 404, body: { error: '登录已结束或不存在' } });
    mount(<PiAccountDialog resume={loginOf({ accountId: 'p1', url: 'https://claude.ai/oauth' })} onClose={vi.fn()} onDone={vi.fn()} onSwitch={vi.fn()} />);
    expect(dlg().textContent).toContain('在浏览器完成 Anthropic 授权');
    await act(async () => { vi.advanceTimersByTime(1000); });
    await flush();
    expect(dlg().textContent).toContain('登录失败：账号请求失败（HTTP 404）');
    expect(dlg().textContent).not.toContain('登录已结束或不存在');
    click(btnBy('重试'));
    await flush();
    expect(dlg().querySelector('.cz-pi-provs, .cz-pi-fixed')).toBeTruthy();
  });
});

describe('AccountMenu & AccountManager · Pi 分组', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('fetch', vi.fn(menuFetch(() => routes, calls)));
    const accounts: AccountList = {
      list: [{ id: 'default', label: '', name: 'cosyeey', plan: 'Pro', loggedIn: true, active: true, isDefault: true }],
      login: null,
    };
    const agy: AgyAccountList = { installed: false, list: [], login: null };
    const codex: CodexAccountList = { installed: false, list: [], login: null };
    const pi: PiAccountList = {
      installed: true,
      list: [
        piEntry(),
        piEntry({ id: 'p2', label: 'DeepSeek 工作', provider: 'deepseek', providerName: 'DeepSeek', authType: 'apiKey', plan: null, email: null, active: false }),
        piEntry({ id: 'p4', label: '测试网关', provider: 'cosyee-custom', authType: 'custom', active: false, email: null }),
        piEntry({ id: 'p3', label: '过期的', loggedIn: false, authError: 'HTTP 401', active: false, email: null }),
      ],
      login: null,
    };
    routes = {
      'GET /api/accounts': () => ({ body: accounts }),
      'GET /api/agy-accounts': () => ({ body: agy }),
      'GET /api/codex-accounts': () => ({ body: codex }),
      'GET /api/pi-accounts': () => ({ body: pi }),
      'GET /api/usage?account=default': () => ({ body: null }),
      'POST /api/pi-accounts/switch': body => {
        for (const a of pi.list) a.active = a.id === (body as { id: string }).id;
        return { body: { ok: true } };
      },
    };
  });

  it('只有自定义接口显示管理模型，打开时只读取该账号', async () => {
    routes['POST /api/pi-accounts/models'] = () => ({ body: { range: 'specified', models: ['example-model'] } });
    mount(<AccountMenu account={{ name: 'test', plan: 'Pro' }} />);
    click(document.querySelector('[aria-label="账户菜单"]')!);
    await flush();
    click([...document.querySelectorAll('button')].find(b => b.textContent?.includes('管理账号'))!);
    await flush();
    expect(await menuLabelsOf(managerRowOf('Pi', 'DeepSeek 工作')!)).not.toContain('管理模型');
    await rowAct(managerRowOf('Pi', '测试网关')!, '管理模型');
    await flush();
    expect(calls.at(-1)?.body).toEqual({ id: 'p4', action: 'read' });
    expect(document.querySelector('[aria-label="管理模型：测试网关"]')?.textContent).toContain('example-model');
  });

  it('Pi 没有额度数据：弹层看板里没有 Pi 分组；管理面板可切换、重新登录、打开添加对话框', async () => {
    mount(<AccountMenu account={{ name: 'cosyeey', plan: 'Pro' }} />);
    click(document.querySelector('[aria-label="账户菜单"]')!);
    await flush();
    // 看板只收有额度数据的账号：Pi 账号（订阅登录 / API Key）都没有额度接口，不进弹层
    expect(document.querySelector('.cz-acct-menu [role="group"][aria-label="Pi"]')).toBeNull();
    expect(document.querySelector('.cz-acct-menu')!.textContent).not.toContain('DeepSeek 工作');

    click([...document.querySelectorAll('button')].find((b) => b.textContent?.includes('管理账号'))!);
    await flush();
    const sec = managerSection('Pi')!;
    expect(sec).toBeTruthy();
    expect(sec.textContent).toContain('过期的');
    expect(sec.textContent).toContain('不可查询');
    expect(calls.map(c => c.url)).toEqual(['/api/vault/status', '/api/accounts/snapshot']);

    const work = managerRowOf('Pi', 'DeepSeek 工作')!;
    // 没有额度数据：行尾「在额度面板显示」眼睛不可点
    expect(work.querySelector<HTMLButtonElement>('.cz-am-eye')!.disabled).toBe(true);
    await rowAct(work, '切换');
    expect(calls.some((c) => c.method === 'POST' && c.url === '/api/pi-accounts/switch' && (c.body as { id: string }).id === 'p2')).toBe(true);
    expect(await menuLabelsOf(managerRowOf('Pi', 'DeepSeek 工作')!)).not.toContain('切换');
    expect(calls.map(c => c.url)).toEqual(['/api/vault/status', '/api/accounts/snapshot', '/api/pi-accounts/switch']);

    const off = managerRowOf('Pi', '过期的')!;
    click([...off.querySelectorAll('.cz-am-problem button')].find((b) => b.textContent === '重新登录')!);
    await flush();
    const re = document.querySelector<HTMLElement>('[role="dialog"][aria-label="重新登录 Pi：过期的"]')!;
    expect(re).toBeTruthy();
    expect(re.querySelector('.cz-pi-fixed')?.textContent).toBe('Anthropic');
    expect(calls.filter(c => c.url === '/api/accounts/current-login?family=pi')).toHaveLength(1);
    click([...re.querySelectorAll('button')].find((b) => b.textContent === '取消')!);
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });

    click([...sec.querySelectorAll('button')].find((b) => b.textContent?.includes('添加 Pi 账号'))!);
    await flush();
    expect(document.querySelector('[role="dialog"][aria-label="添加 Pi 账号"]')).toBeTruthy();
  });
});
