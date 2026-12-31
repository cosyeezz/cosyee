// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AccountKind, AccountRow, LoginFlowView, ManagedAccountView } from '@cosyee/shared';
import { createMockManageClient, DEFAULT_CAPABILITIES } from '../../dev/manage/mock';
import { api } from '../../core/api';
import { ManageDialog } from './ManageDialog';
import { KiroEngines } from './KiroEngines';
import type { ManageClient } from './client';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
let client: ManageClient;
const close = vi.fn();
beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  client = createMockManageClient();
  close.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const mount = async (kind: AccountKind, initialFlowId?: string) => {
  await act(async () => root.render(<ManageDialog client={client} onClose={close} initialKind={kind} initialFlowId={initialFlowId} />));
};
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const text = () => document.body.textContent ?? '';
const button = (name: string) => all('button').filter(el => el.textContent?.trim() === name || el.getAttribute('aria-label') === name).at(-1) as HTMLButtonElement;
const click = async (el: string | HTMLElement) => { await act(async () => {
  const target = typeof el === 'string' ? button(el) : el;
  if (!target) throw new Error(`找不到 ${el}`);
  target.click();
}); };
const key = async (el: Element, name: string) => { await act(async () => {
  el.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
}); };
const fill = async (el: HTMLInputElement, value: string) => { await act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}); };
const field = (selector: string) => document.querySelector<HTMLInputElement>(selector)!;
const row = (id: string) => document.querySelector<HTMLElement>(`[data-row="${id}"]`)!;
const tab = (name: string) => all('[aria-label="账号类型"] [role="tab"]').find(el => el.textContent?.startsWith(name))!;
const menu = async (el: Element, name?: string) => {
  await key(el, 'Enter');
  if (name) await click(all('[role="menuitem"]').find(item => item.textContent?.startsWith(name))!);
};
const action = (id: string, name?: string) => menu(row(id).querySelector('.cz-am-more')!, name);
const add = () => menu(button('新增账号'), '本机');
const tick = async (ms = 1000) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

it('行菜单未退出不能穿过 portal 切类；Esc 退菜单，切类后再按只关一次', async () => {
  await mount('codex');
  const target = tab('Kiro');
  await action('acc-codex-1');
  await click(target);
  expect(row('acc-codex-1')).toBeTruthy();
  await key(document.querySelector('[role="menu"]')!, 'Escape');
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(close).not.toHaveBeenCalled();
  await click(target);
  expect(row('acc-kiro-1')).toBeTruthy();
  await key(target, 'Escape');
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
});

it.each([4, 99, 100])('%i 个 Codex 切类、展开和展示增量不取数；单行刷新保留其他行焦点和草稿', async count => {
  const base = (await client.listAccounts()).find(a => a.kind === 'codex')!;
  const list = Array.from({ length: count }, (_, i) => ({ ...base, label: `测试${i}`, id: `id${i}` }));
  const read = vi.spyOn(client, 'listAccounts').mockResolvedValue(list);
  const refresh = vi.spyOn(client, 'refresh').mockResolvedValue();
  let update!: Parameters<ManageClient['subscribeState']>[0];
  client.subscribeState = listener => { update = listener; return () => {}; };
  client.getAccountDisplayMeta = (_, id) => ({ title: list.find(a => a.id === id)?.label });
  await mount('codex');
  expect(all('[data-row] .cz-am-more')).toHaveLength(count);
  const head = () => row('id0').querySelector<HTMLElement>('.cz-am-row__head')!;
  expect(head().getAttribute('aria-expanded')).toBe('false');
  await click(head());
  await click(tab('Kiro'));
  await click(tab('Codex'));
  expect(head().getAttribute('aria-expanded')).toBe('true');
  await click(head());
  expect(head().getAttribute('aria-expanded')).toBe('false');
  expect(read).toHaveBeenCalledTimes(1);
  expect(refresh).not.toHaveBeenCalled();
  await action('id0', '账号设置');
  await click('刷新账号');
  expect(refresh.mock.calls).toEqual([['codex', 'id0']]);
  expect(text()).toContain('账号已刷新');
  await click('取消');
  const first = row('id0');
  const next = row('id1');
  await click(next.querySelector<HTMLElement>('.cz-am-row__head')!);
  await action('id1', '改名');
  const input = field('[aria-label="修改备注名"]');
  await vi.waitFor(() => expect(document.activeElement === input).toBe(true));
  await fill(input, '草稿');
  input.setSelectionRange(1, 1);
  read.mockClear();
  list[0] = { ...list[0]!, label: '更新' };
  await act(async () => update(undefined, true));
  expect(read).not.toHaveBeenCalled();
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(row('id0')).toBe(first);
  expect(first.textContent).toContain('更新');
  expect(row('id1')).toBe(next);
  expect(document.activeElement === input).toBe(true);
  expect([input.value, input.selectionStart, input.selectionEnd]).toEqual(['草稿', 1, 1]);
  await key(input, 'Escape');
  expect(document.activeElement === next.querySelector('.cz-am-more')).toBe(true);
  expect(next.querySelector('.cz-am-row__head')?.getAttribute('aria-expanded')).toBe('true');
}, 15000);

it('分组和移除记录按族隔离，独立确认时拒绝时间戳已变的记录', async () => {
  let removedAt = 1;
  client.groups = async () => [{ family: 'claude', groupId: 'g', name: '本组' }, { family: 'codex', groupId: 'g', name: '外组' }];
  client.removed = () => [{ family: 'claude', kind: 'kiro', id: 'gone', label: '旧号', removedAt },
    { family: 'codex', kind: 'codex', id: 'gone', label: '外族旧号', removedAt }];
  const purge = vi.spyOn(client, 'purge');
  await mount('kiro');
  expect(row('gone')).toBeNull();
  await click('分组与清理');
  expect(text()).toContain('本组');
  expect(text()).not.toContain('外组');
  expect(text()).not.toContain('外族旧号');
  await click('彻底清理 · 旧号');
  expect(purge).not.toHaveBeenCalled();
  removedAt++;
  await click('确认');
  expect(text()).toContain('移除记录已变化');
  expect(purge).not.toHaveBeenCalled();
});

it('Kiro 管理行展示凭据和额度，允许重登；安装拒绝只提示安全文案，重装后能登录', async () => {
  const comp = { id: 'kiro', installed: false };
  vi.spyOn(api, 'kiroComponents').mockResolvedValue({ list: [comp] } as never);
  vi.spyOn(api, 'updateComponent').mockRejectedValueOnce(Object.assign(new Error('private-detail'), { status: 403 }))
    .mockResolvedValue({ ...comp, installed: true, version: 'v2' } as never);
  const accounts = await client.listAccounts();
  client.listAccounts = async () => accounts.map(a => a.kind === 'kiro' ? { ...a, place: 'host', route: { place: 'host' } } : a);
  client.getAccountDisplayMeta = (_, id) => ({ quotaWindows: [{ label: '本月', key: 'month', usedPercent: 24 }], row: {
    id, family: 'claude', kiro: { credential: 'disabled' }, login: { status: 'loggedIn' }, quota: { status: 'unknown' },
  } as AccountRow });
  await mount('kiro');
  await click('查看 kiro.rs / Kiro CLI 状态');
  await click('安装');
  expect(text()).not.toContain('private-detail');
  expect(text()).toContain('安装失败，请稍后重试');
  await click('安装');
  expect(text()).toContain('v2');
  const card = row('acc-kiro-1');
  const head = card.querySelector<HTMLElement>('.cz-am-row__head')!;
  if (head.getAttribute('aria-expanded') !== 'true') await click(head);
  expect(card.textContent).toContain('凭据已停用');
  expect(card.textContent).toContain('本月');
  await action('acc-kiro-1', '重新登录');
  expect(button('开始登录')).toBeTruthy();
});

it('Kiro 安装轮询瞬时失败继续，任务失败可重装，成功后停轮询且不显示原错', async () => {
  vi.useFakeTimers();
  const comp = { id: 'kiro', installed: false };
  const read = vi.spyOn(api, 'kiroComponents').mockResolvedValueOnce({ list: [comp] } as never)
    .mockRejectedValueOnce(new Error('private-detail'))
    .mockResolvedValueOnce({ list: [{ ...comp, job: { state: 'failed', error: 'private-detail' } }] } as never)
    .mockResolvedValue({ list: [{ ...comp, installed: true, version: 'v2' }] } as never);
  const install = vi.spyOn(api, 'updateComponent').mockResolvedValue({ ...comp, job: { state: 'running' } } as never);
  await act(async () => root.render(<KiroEngines inspectNow />));
  await click('安装');
  await tick();
  expect(text()).toContain('正在安装');
  await tick();
  expect(text()).toContain('组件安装失败');
  expect(text()).not.toContain('private-detail');
  await click('安装');
  await tick();
  expect(text()).toContain('v2');
  await tick(3000);
  expect(read).toHaveBeenCalledTimes(4);
  expect(install.mock.calls).toEqual([['kiro'], ['kiro']]);
});

const flow = (kind: AccountKind, change: Partial<LoginFlowView> = {}): LoginFlowView => ({
  kind, authClass: kind === 'api' ? 'api' : 'oauth', family: DEFAULT_CAPABILITIES[kind].family, flowId: 'progress', route: { place: 'host' },
  mode: 'add', targetAccountId: null, accountId: null, status: 'waiting', stopping: false, createdAt: 1, updatedAt: 1,
  waiting: { authCode: 'none', input: 'none', openIn: null, progress: '等待确认' }, ...change,
});
const done = (kind: AccountKind) => flow(kind, { status: 'done', accountId: 'created', waiting: undefined });
const localRow = async (kind: 'pi' | 'kiro') => {
  const source = (await client.listAccounts())[0]!;
  const account: ManagedAccountView = { ...source, kind, id: 'target', family: DEFAULT_CAPABILITIES[kind].family,
    capabilities: DEFAULT_CAPABILITIES[kind], place: 'host', route: { place: 'host' } };
  client.listAccounts = async () => [account];
  if (kind === 'pi') client.getAccountDisplayMeta = () => ({ row: { family: 'pi', authType: 'oauth', provider: 'openai-codex' } as AccountRow });
  await mount(kind);
  await action('target', '重新登录');
};

it.each(['codex', 'kiro', 'pi'] as const)('%s 轮询瞬时失败继续，404 结束旧进度，可重新发起并取消', async kind => {
  const pending = flow(kind);
  const read = vi.spyOn(client, 'getLogin').mockResolvedValueOnce(pending).mockRejectedValueOnce(new Error('暂不可用')).mockResolvedValue(null);
  const cancel = vi.spyOn(client, 'cancelLogin').mockResolvedValue({ status: 'failed' });
  const start = vi.spyOn(client, 'startLogin').mockResolvedValue({ ...pending, flowId: 'fresh' });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  await mount(kind, pending.flowId);
  await tick();
  expect(text()).toContain('正在重试');
  await tick();
  expect(text()).toContain('这次登录已经结束');
  await tick(3000);
  expect(read).toHaveBeenCalledTimes(3);
  await add();
  await click('开始登录');
  expect(start).toHaveBeenCalledOnce();
  await click('取消登录');
  expect(cancel).toHaveBeenCalledWith('fresh');
});

it('Codex 脏表单关闭先询问，完成后直接关闭且不取消', async () => {
  const cancel = vi.spyOn(client, 'cancelLogin');
  vi.spyOn(client, 'startLogin').mockResolvedValue(done('codex'));
  await mount('codex');
  await add();
  await click('API Key');
  await fill(field('input[type="password"]'), 'demo');
  await click('取消');
  expect(text()).toContain('已填的内容还没保存');
  await click('继续编辑');
  await click('验证并添加');
  await click('完成');
  expect(text()).not.toContain('已填的内容还没保存');
  expect(button('完成')).toBeUndefined();
  expect(cancel).not.toHaveBeenCalled();
});

it.each([null, { list: [] }, [{ method: 'kiroIde', available: true }]])('Kiro 导入拒绝未就绪、旧结构或缺字段 %j，仅显式重试', async invalid => {
  const read = vi.spyOn(client, 'localImports').mockResolvedValueOnce(invalid as never)
    .mockResolvedValue([{ method: 'kiroIde', available: true, added: false }]);
  const start = vi.spyOn(client, 'startLogin').mockResolvedValue(done('kiro'));
  await mount('kiro');
  await add();
  await click('导入 Kiro IDE 本机登录');
  expect(button('开始登录').disabled).toBe(true);
  await click('API Key');
  await fill(field('input[type="password"]'), 'demo');
  await click('导入 Kiro IDE 本机登录');
  expect(read).toHaveBeenCalledOnce();
  await click('重新检查本机导入');
  expect(text()).toContain('不会自动同步');
  await click('开始登录');
  expect(read).toHaveBeenCalledTimes(2);
  expect(start.mock.calls[0]?.[0].method).toBe('kiroIde');
  expect(start.mock.calls[0]?.[0].apiKey).toBeUndefined();
});

it('Kiro 换重登目标清空密钥，前一账号的迟到完成不能关闭第二份草稿', async () => {
  const base = (await client.listAccounts()).find(a => a.kind === 'kiro')!;
  client.listAccounts = async () => ['first', 'second'].map(id => ({ ...base, id, place: 'host', route: { place: 'host' } }));
  let resolve!: (view: LoginFlowView) => void;
  const start = vi.spyOn(client, 'startLogin').mockImplementationOnce(() => new Promise(r => { resolve = r; }))
    .mockResolvedValue({ ...done('kiro'), mode: 'relogin', targetAccountId: 'second' });
  await mount('kiro');
  await action('first', '重新登录');
  await click('API Key');
  const secret = field('input[type="password"]');
  await fill(secret, 'demo');
  await click('验证并保存');
  expect(secret.value).toBe('');
  await click('先关窗口');
  await action('second', '重新登录');
  await act(async () => resolve({ ...done('kiro'), mode: 'relogin', targetAccountId: 'first' }));
  expect(button('完成')).toBeUndefined();
  await click('API Key');
  expect(field('input[type="password"]').value).toBe('');
  await fill(field('input[type="password"]'), 'demo2');
  await click('验证并保存');
  expect(start.mock.calls.map(([v]) => [v.accountId, v.method])).toEqual([['first', 'apiKey'], ['second', 'apiKey']]);
  expect(button('完成')).toBeTruthy();
});

it('Kiro 企业登录提交区域和起始地址；表单失败重试不重复读取导入状态', async () => {
  const read = vi.spyOn(client, 'localImports');
  const start = vi.spyOn(client, 'startLogin').mockRejectedValueOnce(new Error('请重试')).mockResolvedValue(done('kiro'));
  await mount('kiro');
  await add();
  await click('AWS IAM Identity Center');
  await fill(field('.cz-mg-form input[type="url"]'), 'https://example.test');
  await click('开始登录');
  await click('开始登录');
  expect(read).toHaveBeenCalledOnce();
  expect(start).toHaveBeenCalledTimes(2);
  expect(start.mock.calls[1]?.[0]).toMatchObject({ method: 'idc', extra: { region: 'us-east-1', startUrl: 'https://example.test' } });
});

it.each(['targetAccountId', 'flowId'])('Kiro 重登不接管其他账号；进度的 %s 改变不得完成', async changed => {
  const pending = flow('kiro', { mode: 'relogin', targetAccountId: 'target' });
  const start = vi.spyOn(client, 'startLogin').mockRejectedValueOnce({ code: 'login-in-progress', flowId: pending.flowId }).mockResolvedValue(pending);
  vi.spyOn(client, 'getLogin').mockResolvedValueOnce({ ...pending, targetAccountId: 'other' })
    .mockResolvedValue({ ...pending, status: 'done', [changed]: 'other' });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  await localRow('kiro');
  await click('开始登录');
  expect(text()).toContain('登录进度与当前账号不符');
  await click('开始登录');
  expect(start.mock.calls[1]?.[0].accountId).toBe('target');
  await tick();
  expect(text()).toContain('登录进度与当前账号不符');
  expect(button('完成')).toBeUndefined();
});

it('Kiro Google 回调错误可原地修正；收尾短暂失败后继续，套餐未读到不影响成功', async () => {
  let failed = false;
  let refresh!: Parameters<ManageClient['subscribeState']>[0];
  client.subscribeState = fn => { refresh = fn; return () => {}; };
  client.getAccountDisplayMeta = (_, id) => id !== 'created' ? undefined : { row: {
    family: 'claude', id, name: null, kiro: { method: 'builderId', proxy: 'stopped', credential: 'unknown' },
    place: 'host', label: '', plan: null, active: false, isDefault: false, delegateDefault: false, disabled: false,
    showInQuota: true, maxRuns: 12, displayGroupId: null,
    login: { status: 'loggedIn', lastLoginAt: null, checkedAt: 1, expiresAt: null },
    quota: { status: failed ? 'failed' : 'ok', fetchedAt: 1, checkedAt: 1 },
    unifiedQuota: { family: 'kiro', windows: [], sampledAt: 1, unavailableReason: null, detail: {
      kind: 'kiro', balance: { subscription: 'KIRO PRO', used: 0.39, limit: 320, resetsAt: null },
    } },
  } };
  const pending = flow('kiro', { waiting: { input: 'callback', openIn: null, authCode: 'none' } });
  vi.spyOn(client, 'getLogin').mockResolvedValueOnce(pending).mockRejectedValueOnce(new Error('正在收尾')).mockResolvedValue(done('kiro'));
  const submit = vi.spyOn(client, 'submitLoginCode').mockRejectedValueOnce(new Error('回调无效')).mockResolvedValue(flow('kiro', { status: 'preparing' }));
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  await mount('kiro', pending.flowId);
  const input = field('[placeholder*="回调地址"]');
  await fill(input, 'invalid');
  await click('提交');
  expect(text()).toContain('回调无效');
  await fill(input, 'corrected');
  await click('提交');
  expect(submit).toHaveBeenCalledTimes(2);
  await tick();
  expect(text()).toContain('正在重试');
  await tick();
  expect(button('完成')).toBeTruthy();
  const result = () => document.querySelector('.cz-mg-done')?.textContent;
  expect(result()).toContain('KIRO PRO');
  expect(result()).toContain('已用 0.39 / 320');
  failed = true;
  await act(async () => refresh(undefined, true));
  expect(result()).toContain('额度读取失败');
  expect(result()).toContain('已添加到账号列表');
  expect(button('完成')).toBeTruthy();
});

it.each(['relogin', 'relocate'] as const)('Kiro 设备授权重登接回同一账号的 %s 流程，失败后按原编号重试', async mode => {
  const pending = flow('kiro', { mode, targetAccountId: 'target' });
  const start = vi.spyOn(client, 'startLogin').mockRejectedValue({ code: 'login-in-progress', flowId: pending.flowId });
  vi.spyOn(client, 'getLogin').mockResolvedValueOnce(pending).mockResolvedValue({ ...pending, status: 'failed', error: '请重试' });
  const retry = vi.spyOn(client, 'retryLogin').mockResolvedValue(pending);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  await localRow('kiro');
  await click('AWS Builder ID');
  await click('开始登录');
  expect(start.mock.calls[0]?.[0]).toMatchObject({ accountId: 'target', method: 'builderId' });
  await tick();
  await click('重试');
  expect(retry).toHaveBeenCalledWith(pending.flowId);
  expect(text()).toContain('等待确认');
});

it('Pi 订阅从提供方到选择题、授权码、完成且不设置默认账号', async () => {
  const start = vi.spyOn(client, 'startLogin').mockResolvedValue(flow('pi', { waiting: {
    input: 'none', authCode: 'none', openIn: null, prompt: { kind: 'select', message: '请选择', id: 'p', options: [{ id: 'one', label: '个人' }] },
  } }));
  const answer = vi.spyOn(client, 'submitLoginAnswer').mockResolvedValue(flow('pi', { waiting: { input: 'code', authCode: 'none', openIn: null, url: 'https://example.invalid' } }));
  const submit = vi.spyOn(client, 'submitLoginCode').mockResolvedValue(done('pi'));
  const active = vi.spyOn(client, 'setActive').mockResolvedValue();
  await mount('pi');
  await add();
  await click('开始登录');
  expect(start.mock.calls[0]?.[0]).toMatchObject({ method: 'oauth', provider: 'anthropic' });
  await click('个人');
  expect(answer).toHaveBeenCalledWith('progress', 'p', 'one');
  expect(document.querySelector('.cz-adlg-link')).toBeTruthy();
  expect(button('提交').disabled).toBe(true);
  const code = field('input[placeholder*="授权码"]');
  await fill(code, 'demo');
  await click('提交');
  expect(submit).toHaveBeenCalledOnce();
  expect(text()).not.toContain('设为默认账号');
  await click('完成');
  expect(active).not.toHaveBeenCalled();
});

it.each(['', 'model-a,model-b'])('Pi 自定义地址和可选模型 %s，失败显示原因并清空密钥', async models => {
  const start = vi.spyOn(client, 'startLogin').mockRejectedValue(new Error('模型不可用'));
  await mount('pi');
  await add();
  await click('自定义兼容接口');
  await fill(field('input[type="url"]'), 'https://example.test');
  const secret = field('input[type="password"]');
  await fill(secret, 'demo');
  if (models) await fill(field('.cz-mg-form input[type="text"]'), models);
  await click('验证并添加');
  const data = start.mock.calls[0]?.[0];
  expect(data?.method).toBe('custom');
  expect(data?.baseUrl).toBe('https://example.test');
  expect(!!data?.apiKey).toBe(true);
  expect(data?.extra?.models).toBe(models || undefined);
  expect(secret.value).toBe('');
  expect(text()).toContain('模型不可用');
});

it('Pi 重登不可切换提供方，404 结束后可按原账号重新登录和取消', async () => {
  const pending = flow('pi', { mode: 'relogin', targetAccountId: 'target' });
  const start = vi.spyOn(client, 'startLogin').mockResolvedValue(pending);
  vi.spyOn(client, 'getLogin').mockResolvedValue(null);
  const cancel = vi.spyOn(client, 'cancelLogin').mockResolvedValue({ status: 'failed' });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  await localRow('pi');
  expect(document.querySelector('[aria-label="服务商"]')).toBeNull();
  expect(document.querySelector('.cz-mg-form')!.textContent).not.toContain('备注名');
  await click('开始登录');
  await tick();
  expect(text()).toContain('这次登录已经结束');
  await action('target', '重新登录');
  await click('开始登录');
  expect(start.mock.calls.map(([v]) => [v.accountId, v.method, v.provider])).toEqual(Array(2).fill(['target', 'oauth', 'openai-codex']));
  await click('取消登录');
  expect(cancel).toHaveBeenCalledWith(pending.flowId);
});
