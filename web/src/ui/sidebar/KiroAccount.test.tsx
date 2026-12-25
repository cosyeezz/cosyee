// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountEntry, AccountList, AccountLogin, ComponentList, ComponentStatus, KiroBalance, KiroLoginStatus } from '@cosyee/shared';
import { AccountMenu, accountPage } from './AccountMenu';
import { AddKindSeg, type AddKind } from './ApiAccountDialog';
import { KiroAccountDialog } from './KiroAccountDialog';
import { managerRowOf, managerSection, menuLabelsOf, rowAct } from './managerTestUtils';

// 账号页只用它决定虚拟机模式显示什么，单独模拟，不混进请求核对
vi.mock('../../core/features', () => ({ useVmMode: () => false }));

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

describe('AddKindSeg 键盘循环', () => {
  function Harness() {
    const [kind, setKind] = useState<AddKind>('login');
    return <AddKindSeg kind={kind} onChange={setKind} />;
  }

  it('三选一支持方向键正向与反向循环', () => {
    mount(<Harness />);
    const radios = () => [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    expect(radios().map((r) => r.querySelector('.cz-method__label')?.textContent)).toEqual(['Claude 账号', 'API Key', 'Kiro']);
    expect(radios()[0].getAttribute('aria-checked')).toBe('true');

    press(radios()[0], 'ArrowRight');
    expect(radios()[1].getAttribute('aria-checked')).toBe('true');

    press(radios()[1], 'ArrowDown');
    expect(radios()[2].getAttribute('aria-checked')).toBe('true');

    press(radios()[2], 'ArrowRight');
    expect(radios()[0].getAttribute('aria-checked')).toBe('true');

    press(radios()[0], 'ArrowLeft');
    expect(radios()[2].getAttribute('aria-checked')).toBe('true');

    press(radios()[2], 'ArrowUp');
    expect(radios()[1].getAttribute('aria-checked')).toBe('true');
  });
});

describe('KiroAccountDialog', () => {
  const noop = () => {};
  const starting: AccountLogin = { loginId: 'start1', status: 'starting', accountId: null, url: null, error: null };
  const progress = 'GET /api/kiro/login/start1';
  const advance = async (ms = 1000) => {
    await act(async () => { vi.advanceTimersByTime(ms); });
    await flush();
  };
  function holdResponse(path: string) {
    const original = fetch;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const response = original(url, init);
      if (url === path) await gate;
      return response;
    });
    return async () => { await act(async () => { release(); }); await flush(); };
  }

  it('安装中只轮询登录状态，遇到 starting 立即交给同一登录进度，完成只通知一次', async () => {
    vi.useFakeTimers();
    try {
      const onDone = vi.fn();
      routes[loginOnly] = () => ({ body: kiroForm({ installed: false, job: 'running' }) });
      mount(<KiroAccountDialog onClose={noop} onDone={onDone} />);
      await flush();
      expect(dlgBtn('正在下载…')?.disabled).toBe(true);
      expect(dlgBtn('获取登录链接')).toBeUndefined();
      routes[loginOnly] = () => ({ body: { login: starting } });
      await advance();
      expect(document.body.textContent).toContain('正在启动登录');
      expect(dlgBtn('正在下载…')).toBeUndefined();
      expect(requests()).toEqual([loginOnly, loginOnly]);
      routes[progress] = () => ({ body: { ...starting, status: 'done', accountId: 'k3' } });
      const release = holdResponse('/api/kiro/login/start1');
      await advance();
      await advance(3000);
      expect(requests()).toEqual([loginOnly, loginOnly, progress]);
      await release();
      expect(dlgBtn('完成')).toBeDefined();
      act(() => root!.render(<KiroAccountDialog onClose={noop} onDone={id => onDone(id)} />));
      click(dlgBtn('完成')!);
      await advance(3000);
      expect(onDone.mock.calls).toEqual([['k3']]);
      expect(requests()).toEqual([loginOnly, loginOnly, progress, 'GET /api/kiro/balance?account=k3']);
    } finally { vi.useRealTimers(); }
  });

  it('安装和设备码的瞬时失败只重试各自接口，404 结束轮询，不透出原错', async () => {
    vi.useFakeTimers();
    try {
      const failure = { error: '不应展示的服务错误' };
      routes[loginOnly] = () => ({ body: kiroForm({ installed: false, job: 'running' }) });
      mount(<KiroAccountDialog onClose={noop} onDone={noop} />);
      await flush();
      routes[loginOnly] = () => ({ status: 500, body: failure });
      await advance();
      expect(document.body.textContent).toContain('读取进度失败');
      expect(document.body.textContent).not.toContain(failure.error);
      expect(dlgBtn('获取登录链接')).toBeUndefined();
      routes[loginOnly] = () => ({ body: { login: starting } });
      await advance();
      expect(document.body.textContent).not.toContain('读取进度失败');
      routes[progress] = () => ({ status: 500, body: failure });
      await advance();
      expect(document.body.textContent).toContain('读取进度失败：账号请求失败（HTTP 500）');
      routes[progress] = () => ({ status: 404, body: failure });
      await advance();
      expect(document.body.textContent).toContain('登录失败：账号请求失败（HTTP 404）');
      expect(document.body.textContent).not.toContain(failure.error);
      await advance(3000);
      expect(requests()).toEqual([loginOnly, loginOnly, loginOnly, progress, progress]);
    } finally { vi.useRealTimers(); }
  });

  it('进度回执迟于确认中断时丢弃，既不完成也不重读', async () => {
    vi.useFakeTimers();
    try {
      const onDone = vi.fn();
      routes[loginOnly] = () => ({ body: { login: starting } });
      routes[progress] = () => ({ body: { ...starting, status: 'done', accountId: 'k3' } });
      routes['POST /api/kiro/login/start1/cancel'] = () => ({ body: { ok: true } });
      const release = holdResponse('/api/kiro/login/start1');
      mount(<KiroAccountDialog resume={starting} onClose={noop} onDone={onDone} />);
      await flush();
      await advance();
      click(dlgBtn('取消登录')!);
      click(dlgBtn('中断登录')!);
      await release();
      await advance(3000);
      expect(onDone).not.toHaveBeenCalled();
      expect(requests()).toEqual([loginOnly, progress, 'POST /api/kiro/login/start1/cancel?accountDelta=1']);
    } finally { vi.useRealTimers(); }
  });

  it('状态未就绪、旧全量结构或缺少字段均不放行，只有明确重试才重取', async () => {
    const onDone = vi.fn();
    const release = holdResponse('/api/kiro?loginOnly=1');
    routes[loginOnly] = () => ({ body: { service: { enabled: true }, login: null, imports: {} } });
    mount(<KiroAccountDialog onClose={noop} onDone={onDone} />);
    await flush();
    expect(document.body.textContent).toContain('正在读取 Kiro 登录状态');
    expect(dlgBtn('获取登录链接')).toBeUndefined();
    await release();
    const invalid = [null, { service: {}, login: starting }, { ...kiroForm(), imports: {} }, { ...kiroForm(), job: 'unknown' },
      { login: { ...starting, status: 'waiting', url: 'javascript:void(0)' } },
      { login: { ...starting, status: 'done', accountId: 'k3' } }];
    for (const body of invalid) {
      expect(dlgBtn('获取登录链接')).toBeUndefined();
      expect(dlgBtn('下载 kiro.rs')).toBeUndefined();
      routes[loginOnly] = () => ({ body });
      click(dlgBtn('重试')!);
      await flush();
      expect(document.body.textContent).toContain('读取 Kiro 状态失败');
    }
    routes[loginOnly] = () => ({ body: kiroForm() });
    click(dlgBtn('重试')!);
    await flush();
    expect(dlgBtn('获取登录链接')?.disabled).toBe(false);
    expect(onDone).not.toHaveBeenCalled();
    expect(requests()).toEqual(Array(invalid.length + 2).fill(loginOnly));
  });

  it('重登不接管另一个账号，登录目标或进度 id 变化不触发完成', async () => {
    vi.useFakeTimers();
    try {
      const onDone = vi.fn();
      const current = { ...starting, accountId: 'k1' };
      routes[loginOnly] = () => ({ body: { login: { ...current, accountId: 'k2' } } });
      mount(<KiroAccountDialog relogin={{ id: 'k1', title: '工作', active: true }} onClose={noop} onDone={onDone} />);
      await flush();
      await advance(3000);
      expect(dlgBtn('取消登录')).toBeUndefined();
      expect(requests()).toEqual([loginOnly]);
      routes[loginOnly] = () => ({ body: { login: current } });
      for (const changed of [{ accountId: 'k2' }, { loginId: 'start2' }]) {
        click(dlgBtn('重试')!);
        await flush();
        routes[progress] = () => ({ body: { ...current, ...changed, status: 'done' } });
        await advance();
        expect(document.body.textContent).toContain('登录状态已变化');
        expect(onDone).not.toHaveBeenCalled();
      }
      expect(requests()).toEqual([loginOnly, loginOnly, progress, loginOnly, progress]);
    } finally { vi.useRealTimers(); }
  });

  it('换重登目标丢弃在途提交和密钥，已有表单的失败重试不查状态，导入不带密钥', async () => {
    const onDone = vi.fn();
    const dialog = (id: string) => <KiroAccountDialog relogin={{ id, title: '个人', active: false }} onClose={noop} onDone={onDone} />;
    const post = 'POST /api/kiro/login?accountDelta=1';
    routes[loginOnly] = () => ({ body: kiroForm() });
    routes['POST /api/kiro/login'] = () => ({ body: { ...starting, status: 'done', accountId: 'k1' } });
    const release = holdResponse('/api/kiro/login?accountDelta=1');
    mount(dialog('k1'));
    await flush();
    const password = () => document.querySelector<HTMLInputElement>('input[type="password"]')!;
    click(dlgBtn('其他方式')!);
    click(radioByText('Kiro API Key')!);
    type(password(), 'ksk_synthetic');
    const submit = dlgBtn('保存修改')!;
    act(() => { submit.click(); submit.click(); });
    expect(requests()).toEqual([loginOnly, post]);
    act(() => root!.render(dialog('k2')));
    await flush();
    await release();
    expect(onDone).not.toHaveBeenCalled();
    click(dlgBtn('其他方式')!);
    click(radioByText('Kiro API Key')!);
    expect(password().value).toBe('');
    type(password(), 'ksk_second');
    routes['POST /api/kiro/login'] = () => ({ body: { ...starting, accountId: 'k2', status: 'failed', error: '登录超时' } });
    click(dlgBtn('保存修改')!);
    await flush();
    click(dlgBtn('重试')!);
    await flush();
    expect(password().value).toBe('');
    click(radioByText('从 Kiro CLI 导入')!);
    click(dlgBtn('导入账号')!);
    await flush();
    expect(calls.at(-1)?.body).toEqual({ method: 'kiroCli', accountId: 'k2' });
    expect(requests()).toEqual([loginOnly, post, loginOnly, post, post]);
    expect(onDone).not.toHaveBeenCalled();
  });

  it('无引擎：显示下载说明与「下载 kiro.rs」按钮，不再提示编译工具', async () => {
    routes = {
      [loginOnly]: () => ({ body: kiroForm({ installed: false }) }),
    };
    mount(<KiroAccountDialog onClose={noop} onDone={noop} onSwitch={noop} />);
    await flush();

    const dlg = document.querySelector('[role="dialog"]')!;
    expect(dlg.textContent).toContain('ZyphrZero/kiro.rs');
    expect(dlg.textContent).not.toContain('cargo');
    expect(dlg.textContent).not.toContain('缺少编译工具');
    expect(dlg.querySelector('a')).toBeNull();
    expect(dlgBtn('下载 kiro.rs')?.disabled).toBe(false);
    expect(requests()).toEqual([loginOnly]);
  });

  it('无引擎：403 仅显示安全提示；通过登录状态轮询直到失败可重试、成功后进入登录表单', async () => {
    vi.useFakeTimers();
    let step = 0;
    routes = {
      [loginOnly]: () => {
        if (step === 0) return { body: kiroForm({ installed: false }) };
        if (step === 1) {
          step = 2;
          return { body: kiroForm({ installed: false, job: 'running' }) };
        }
        if (step === 2) return { body: kiroForm({ installed: false, job: 'failed' }) };
        return { body: kiroForm() };
      },
      'POST /api/components/kiro/update': () => {
        if (step === 0) {
          step = 1;
          return { status: 403, body: { error: '不应展示的安装错误' } };
        }
        if (step !== 1) step = 3;
        return { body: notInstalled({ kind: 'install', state: 'running', error: null }) };
      },
    };
    try {
      mount(<KiroAccountDialog onClose={noop} onDone={noop} onSwitch={noop} />);
      await flush();

      // 第一次 build 403 → 根据状态码显示原有提示，不读取原错
      click(dlgBtn('下载 kiro.rs')!);
      await flush();
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain('该操作仅允许本机连接');
      expect(document.body.textContent).not.toContain('不应展示的安装错误');

      // 第二次 → running → 轮询 → failed
      click(dlgBtn('下载 kiro.rs')!);
      await flush();
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain('正在下载 kiro.rs');
      expect(dlgBtn('正在下载…')?.disabled).toBe(true);

      await act(async () => { vi.advanceTimersByTime(1000); });
      await flush();
      expect(dlgBtn('正在下载…')?.disabled).toBe(true);

      await act(async () => { vi.advanceTimersByTime(1000); });
      await flush();
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain('下载失败，请重试。');
      expect(dlgBtn('重试下载')?.disabled).toBe(false);

      // 重试下载 → 完成后进入登录表单
      click(dlgBtn('重试下载')!);
      await flush();
      await act(async () => { vi.advanceTimersByTime(1000); });
      await flush();
      expect(document.querySelector('[role="radiogroup"][aria-label="Kiro 登录方式"]')).not.toBeNull();
      await act(async () => { vi.advanceTimersByTime(3000); });
      expect(requests()).toEqual([loginOnly, install, install, loginOnly, loginOnly, install, loginOnly]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('各登录方式提交体：企业账号 / 导入警告与禁用 / Kiro API Key', async () => {
    routes = {
      [loginOnly]: () => ({ body: kiroForm({ imports: { kiroIde: true, kiroCli: false } }) }),
      'POST /api/kiro/login': (b) => {
        const m = (b as { method: string }).method;
        if (m === 'apiKey') return { body: { loginId: 'L-key', status: 'done', url: null, accountId: 'kiro-1', error: null } };
        return { body: { loginId: 'L-1', status: 'waiting', userCode: 'WXYZ-9999', url: 'https://view.awsapps.com/start/#/device', accountId: null, error: null } };
      },
      'POST /api/kiro/login/L-1/cancel': () => ({ body: { ok: true } }),
    };
    const onDone = vi.fn();
    const onSwitch = vi.fn();
    mount(<KiroAccountDialog onClose={noop} onDone={onDone} onSwitch={onSwitch} />);
    await flush();

    const dlg = document.querySelector('[role="dialog"]')!;
    // 主选项与 Kiro 官方登录页一致，默认 Google；其余收在「其他方式」
    const labels = () => [...dlg.querySelectorAll('.cz-method__label')].map((x) => x.textContent);
    expect(labels()).toEqual(['Google', 'GitHub', 'AWS Builder ID', '企业账号']);
    expect(radioByText('Google')!.getAttribute('aria-checked')).toBe('true');
    expect(dlg.textContent).toContain('邮箱相同也不共享套餐和额度');
    const other = dlgBtn('其他方式')!;
    expect(other.getAttribute('aria-expanded')).toBe('false');
    click(other);
    expect(other.getAttribute('aria-expanded')).toBe('true');
    expect(labels().slice(4)).toEqual(['从 Kiro IDE 导入', '从 Kiro CLI 导入', 'Kiro API Key']);

    // kiroCli 未找到时禁用并提示
    const cliRadio = radioByText('从 Kiro CLI 导入')!;
    expect(cliRadio.disabled).toBe(true);
    expect(cliRadio.textContent).toContain('未找到本机登录');

    // 选 Kiro IDE 导入：显示共享登录警告
    const ideRadio = radioByText('从 Kiro IDE 导入')!;
    expect(ideRadio.disabled).toBe(false);
    click(ideRadio);
    expect(dlg.textContent).toContain('导入后两边共用同一个登录，刷新令牌可能使 Kiro IDE / CLI 需要重新登录');
    // 收起后不留看不见的选中项
    click(other);
    expect(labels()).toHaveLength(4);
    expect(radioByText('Google')!.getAttribute('aria-checked')).toBe('true');

    // 选企业账号：Start URL 为空禁用，Region 默认 us-east-1
    click(radioByText('企业账号')!);
    expect(dlgBtn('获取设备码')?.disabled).toBe(true);
    const idcInputs = dlg.querySelectorAll<HTMLInputElement>('input');
    // 0: 备注名, 1: Start URL, 2: Region
    expect(idcInputs[2].value).toBe('us-east-1');
    type(idcInputs[0], '企业号');
    type(idcInputs[1], 'https://d-12345.awsapps.com/start');
    type(idcInputs[2], 'eu-central-1');
    click(dlgBtn('获取设备码')!);
    await flush();
    expect(calls.find((c) => c.url === '/api/kiro/login?accountDelta=1')?.body).toEqual({
      method: 'idc',
      label: '企业号',
      startUrl: 'https://d-12345.awsapps.com/start',
      region: 'eu-central-1',
    });
    // 设备码与登录页链接显示，取消确认后调用 cancel
    expect(dlg.textContent).toContain('WXYZ-9999');
    expect(dlg.querySelector('a')?.getAttribute('href')).toBe('https://view.awsapps.com/start/#/device');
    click(dlgBtn('取消登录')!);
    click(dlgBtn('中断登录')!);
    await flush();
    expect(calls.some((c) => c.url === '/api/kiro/login/L-1/cancel?accountDelta=1')).toBe(true);
    expect(requests()).toEqual([loginOnly, 'POST /api/kiro/login?accountDelta=1', 'GET /api/browser', 'POST /api/kiro/login/L-1/cancel?accountDelta=1']);

    // 重新挂载测 API Key：password 输入框、提交后 done、完成与切换
    act(() => root?.unmount());
    calls = [];
    mount(<KiroAccountDialog onClose={noop} onDone={onDone} onSwitch={onSwitch} />);
    await flush();
    click(dlgBtn('其他方式')!);
    click(radioByText('Kiro API Key')!);
    const keyInput = document.querySelector<HTMLInputElement>('[role="dialog"] input[type="password"]')!;
    expect(keyInput).not.toBeNull();
    expect(keyInput.value).toBe('');
    expect(dlgBtn('添加账号')?.disabled).toBe(true);
    type(keyInput, 'ksk_test_secret_123');
    click(dlgBtn('添加账号')!);
    await flush();
    expect(calls.find((c) => c.url === '/api/kiro/login?accountDelta=1')?.body).toEqual({
      method: 'apiKey',
      label: '',
      apiKey: 'ksk_test_secret_123',
    });
    expect(onDone).toHaveBeenCalledWith('kiro-1');
    click(dlgBtn('切换到该账号')!);
    expect(onSwitch).toHaveBeenCalledWith('kiro-1');
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(requests()).toEqual([loginOnly, 'POST /api/kiro/login?accountDelta=1', 'GET /api/kiro/balance?account=kiro-1']);
  });

  it('Google 登录：可粘贴回调链接，无效时原地提示；完成后显示套餐额度，服务端收尾时自动重试', async () => {
    vi.useFakeTimers();
    let login: AccountLogin = {
      loginId: 'L-g', status: 'waiting', url: 'https://app.kiro.dev/signin?state=s', userCode: null, acceptsCallback: true, accountId: 'k1', error: null,
    };
    let balances = 0;
    const balance: KiroBalance = { subscription: 'KIRO PRO', used: 0.39, limit: 320, resetsAt: null };
    routes = {
      [loginOnly]: () => ({ body: kiroForm() }),
      'POST /api/kiro/login': () => ({ body: login }),
      'GET /api/kiro/login/L-g': () => ({ body: login }),
      'POST /api/kiro/login/L-g/callback': (b) => (b as { url: string }).url === 'bad'
        ? { status: 400, body: { error: '回调链接不合法，请粘贴浏览器地址栏里的完整链接' } } : { body: { ok: true } },
      'GET /api/kiro/balance?account=k1': () => ++balances === 1
        ? { status: 409, body: { error: '账号状态已变化' } } : { body: balance },
    };
    const tick = async () => {
      await act(async () => { vi.advanceTimersByTime(1000); });
      await flush();
    };
    try {
      mount(<KiroAccountDialog relogin={{ id: 'k1', title: 'Kiro 个人', active: true }} onClose={noop} onDone={noop} />);
      await flush();
      click(dlgBtn('获取登录链接')!);
      await flush();
      expect(calls.find((c) => c.url.startsWith('/api/kiro/login?'))?.body).toEqual({ method: 'google', accountId: 'k1' });
      const dlg = document.querySelector('[role="dialog"]')!;
      const field = () => dlg.querySelector<HTMLInputElement>('input[inputmode="url"]')!;
      expect(dlgBtn('提交')!.disabled).toBe(true);
      type(field(), 'bad');
      click(dlgBtn('提交')!);
      await flush();
      expect(dlg.textContent).toContain('回调链接不合法');
      const link = 'http://127.0.0.1:3128/oauth/callback?code=c&state=s';
      type(field(), ` ${link} `);
      expect(dlg.textContent).not.toContain('回调链接不合法');
      press(field(), 'Enter');
      await flush();
      expect(calls.filter((c) => c.url.includes('/callback')).at(-1)!.body).toEqual({ url: link });

      login = { ...login, status: 'starting', url: null, acceptsCallback: undefined };
      await tick();
      expect(dlg.textContent).toContain('授权已完成，正在登记账号');
      login = { ...login, status: 'done' };
      await tick();
      expect(dlg.textContent).toContain('正在读取套餐和额度');
      await tick();
      expect(dlg.textContent).toContain('KIRO PRO');
      expect(dlg.textContent).toContain('已用 0.39 / 320');
      expect(balances).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('套餐查询失败不影响登录成功', async () => {
    routes = {
      [loginOnly]: () => ({ body: kiroForm() }),
      'POST /api/kiro/login': () => ({ body: { loginId: 'L-ok', status: 'done', url: null, accountId: 'k2', error: null } }),
      'GET /api/kiro/balance?account=k2': () => ({ status: 502, body: { error: 'Kiro 额度查询失败' } }),
    };
    const onDone = vi.fn();
    mount(<KiroAccountDialog onClose={noop} onDone={onDone} />);
    await flush();
    click(dlgBtn('获取登录链接')!);
    await flush();
    const text = document.querySelector('[role="dialog"]')!.textContent;
    expect(text).toContain('登录成功');
    expect(text).toContain('暂时没有读到套餐和额度');
    expect(text).not.toContain('登录失败');
    expect(onDone).toHaveBeenCalledWith('k2');
  });

  it('设备码轮询到失败可重试；relogin 传 accountId；从 loginOnly 自动恢复', async () => {
    vi.useFakeTimers();
    let pollState: AccountLogin = {
      loginId: 'L-dev',
      status: 'waiting',
      userCode: 'ABCD-1234',
      url: 'https://view.awsapps.com/start/#/device',
      accountId: 'k1',
      error: null,
    };
    routes = {
      [loginOnly]: () => ({ body: pollState.status === 'failed' ? kiroForm() : { login: pollState } }),
      'GET /api/kiro/login/L-dev': () => ({ body: pollState }),
      'POST /api/kiro/login': () => ({
        body: { loginId: 'L-re', status: 'done', url: null, accountId: 'k1', error: null },
      }),
    };
    try {
      mount(<KiroAccountDialog relogin={{ id: 'k1', title: 'Kiro 个人', active: false }} onClose={noop} onDone={noop} onSwitch={noop} />);
      await flush();
      expect(requests()).toEqual([loginOnly, 'GET /api/browser']);
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain('ABCD-1234');

      pollState = { ...pollState, status: 'failed', error: '用户拒绝授权' };
      await act(async () => { vi.advanceTimersByTime(1000); });
      await flush();
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain('用户拒绝授权');

      expect(requests()).toEqual([loginOnly, 'GET /api/browser', 'GET /api/kiro/login/L-dev']);
      // 点重试才获取缺失的表单，提交带 accountId（不带 label）
      click(dlgBtn('重试')!);
      await flush();
      click(radioByText('AWS Builder ID')!);
      click(dlgBtn('获取设备码')!);
      await flush();
      expect(calls.find((c) => c.url === '/api/kiro/login?accountDelta=1')?.body).toEqual({
        method: 'builderId',
        accountId: 'k1',
      });
      expect(requests()).toEqual([loginOnly, 'GET /api/browser', 'GET /api/kiro/login/L-dev', loginOnly, 'POST /api/kiro/login?accountDelta=1', 'GET /api/kiro/balance?account=k1']);
    } finally {
      vi.useRealTimers();
    }
  });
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
    mount(<AccountMenu account={{ name: 'cosyeey', plan: 'Pro' }} />);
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

      click(btnIn(document.querySelector('.cz-acct-menu'), '管理账号')!);
      await flush();
      // Kiro 主号（详情默认展开）：used / limit 与重置时间、没有订阅日期、菜单里是「重新登录」而不是「编辑」
      const ok = cardOf('Kiro 主号')!;
      expect(ok.querySelector('.cz-am-row__head')?.getAttribute('aria-expanded')).toBe('true');
      expect(ok.textContent).toContain('已用120 / 500');
      expect(ok.textContent).toContain('2小时后重置');
      expect(ok.textContent).not.toContain('订阅约');
      const okMenu = await menuLabelsOf(ok);
      expect(okMenu).toContain('重新登录');
      expect(okMenu).not.toContain('编辑');

      // Kiro 异常（详情默认展开）：额度用完的红色标签与额度读取失败
      const bad = cardOf('Kiro 异常')!;
      expect(bad.querySelector('.ui-badge--danger')?.textContent).toBe('额度用完');
      expect(ok.querySelector('.ui-badge--danger')).toBeNull();
      expect(bad.querySelector('.cz-am-row__head')?.getAttribute('aria-expanded')).toBe('true');
      expect(bad.textContent).toContain('额度读取失败');

      // kiro.rs 一行（API 组标题下）：版本、运行中、可用账号数（不足时标黄），没有检查更新 / 更新按钮
      await inspectEngines();
      const eng = managerSection('Kiro')!.querySelector('.cz-am-engines .cz-kiro-eng')!;
      expect(eng.textContent).toContain('kiro.rs');
      expect(eng.textContent).toContain('运行中 · 1/2 账号可用');
      expect(eng.querySelector('.cz-kiro-eng__step.is-warn')).not.toBeNull();
      expect(eng.querySelectorAll('button').length).toBe(0);

      // 菜单里的「重新登录」打开 KiroAccountDialog，叠在面板上
      await rowAct(cardOf('Kiro 主号')!, '重新登录');
      expect(topDlg()?.textContent).toContain('重新登录 Kiro：Kiro 主号');
      expect(topDlg()?.textContent).toContain('AWS Builder ID');
      expect(requests().slice(2)).toEqual([scopeKiro, loginOnly]);
      expect(manager()).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('管理面板：Kiro 卡片「模型映射」打开映射表，下拉来自 kiro.rs，保存为自定义，可恢复自动', async () => {
    const auto = { alias: { opus: { id: 'claude-opus-5-5' } } };
    let custom = false;
    const kiroAcc = () => acctEntry({
      id: 'k1', label: 'Kiro 主号', name: 'Kiro 主号', plan: null, loggedIn: true, active: false, isDefault: false,
      kiro: { method: 'builderId', proxy: 'ready', error: null, credential: 'ok', models: auto, ...(custom ? { modelsCustom: true } : {}) },
      modelMap: { custom, autoUpdates: true, source: 'kiro' },
    });
    routes = {
      'GET /api/accounts': () => ({ body: { list: [acctEntry({}), kiroAcc()], login: null } satisfies AccountList }),
      'GET /api/accounts/model-map?account=k1': () => ({ body: { source: { label: 'kiro.rs', autoUpdates: true }, models: ['claude-opus-5-5', 'claude-sonnet-5-5'] } }),
      'POST /api/accounts/model-map': (b) => {
        custom = (b as { models: unknown }).models !== null;
        return { body: { ok: true } };
      },
    };
    await openManager();
    click(btnIn(document.querySelector('.cz-acct-menu'), '管理账号')!);
    await flush();
    await rowAct(cardOf('Kiro 主号')!, '模型映射');

    const dlg = topDlg()!;
    expect(dlg.getAttribute('aria-label')).toBe('模型映射：Kiro 主号');
    expect(dlg.textContent).toContain('当前是自动映射');
    expect(calls.some(c => c.url.includes('model-map'))).toBe(false);
    expect([...dlg.querySelectorAll('input')].some(input => input.value === 'claude-opus-5-5')).toBe(true);
    click(btnIn(dlg, '获取模型列表')!);
    await flush();
    expect(calls.filter(c => c.url === '/api/accounts/model-map?account=k1')).toHaveLength(1);
    expect(dlg.textContent).toContain('从 kiro.rs 拉到 2 个模型');
    expect(btnIn(dlg, '恢复自动')).toBeUndefined();
    click(btnIn(dlg, '保存修改')!);
    await flush();
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ account: 'k1', models: auto });

    await flush();
    await rowAct(cardOf('Kiro 主号')!, '模型映射');
    expect(topDlg()!.textContent).toContain('当前是自定义映射');
    click(btnIn(topDlg(), '恢复自动')!);
    await flush();
    expect(calls.filter((c) => c.method === 'POST').at(-1)?.body).toEqual({ account: 'k1', models: null });
  });

  it('管理面板：CodeBuddy 主会话账号同样有「模型映射」按钮，打开同一个对话框（默认映射、恢复默认）', async () => {
    const dflt = { alias: { opus: { id: 'glm-5.2' } }, fallback: 'glm-5.2' };
    let custom = false;
    const cbAcc = () => acctEntry({
      id: 'cb1', label: 'CB 主号', name: 'CB 主号', plan: 'CodeBuddy', loggedIn: true, active: false, isDefault: false,
      api: { baseUrl: 'http://127.0.0.1:1/codebuddy', authType: 'apiKey', keyHint: '', models: dflt },
      codebuddy: { accountId: 'x1', loggedIn: true },
      modelMap: { custom, autoUpdates: false, source: 'codebuddy' },
    });
    routes = {
      'GET /api/accounts': () => ({ body: { list: [acctEntry({}), cbAcc()], login: null } satisfies AccountList }),
      'GET /api/accounts/model-map?account=cb1': () => ({ body: { source: { label: 'CodeBuddy 网关', autoUpdates: false }, models: ['glm-5.2', 'kimi-k2'] } }),
      'POST /api/accounts/model-map': (b) => {
        custom = (b as { models: unknown }).models !== null;
        return { body: { ok: true } };
      },
    };
    await openManager();
    click(btnIn(document.querySelector('.cz-acct-menu'), '管理账号')!);
    await flush();
    const cbMenu = await menuLabelsOf(managerRowOf('API', 'CB 主号')!);
    expect(cbMenu).not.toContain('编辑');
    expect(cbMenu).toContain('模型映射');
    await rowAct(managerRowOf('API', 'CB 主号')!, '模型映射');

    const dlg = topDlg()!;
    expect(dlg.getAttribute('aria-label')).toBe('模型映射：CB 主号');
    expect(dlg.textContent).toContain('当前是默认映射');
    expect(calls.some(c => c.url.includes('model-map'))).toBe(false);
    click(btnIn(dlg, '获取模型列表')!);
    await flush();
    expect(calls.filter(c => c.url === '/api/accounts/model-map?account=cb1')).toHaveLength(1);
    expect(dlg.textContent).toContain('从 CodeBuddy 网关 拉到 2 个模型');
    expect(btnIn(dlg, '恢复默认')).toBeUndefined();
    click(btnIn(dlg, '保存修改')!);
    await flush();
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ account: 'cb1', models: dflt });

    await flush();
    await rowAct(managerRowOf('API', 'CB 主号')!, '模型映射');
    expect(topDlg()!.textContent).toContain('当前是自定义映射');
    click(btnIn(topDlg(), '恢复默认')!);
    await flush();
    expect(calls.filter((c) => c.method === 'POST').at(-1)?.body).toEqual({ account: 'cb1', models: null });
  });

  it('管理面板：手动停止时 kiro.rs 一行显示「已手动停止」，没装时只有「安装」；对话框提示到客户端「组件」启动', async () => {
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

    // 打开 Kiro 对话框：提示到客户端的「组件」启动
    await rowAct(cardOf('Kiro 主号')!, '重新登录');
    expect(topDlg()?.textContent).toContain('「组件」');
    expect(btnIn(topDlg(), '获取登录链接')?.disabled).toBe(true);
    expect(requests().slice(2)).toEqual([scopeKiro, loginOnly]);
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
