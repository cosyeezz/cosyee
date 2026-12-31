// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AccountRow } from '@cosyee/shared';
import { createMockManageClient } from '../../dev/manage/mock';
import { openRowMenu, menuItem } from '../sidebar/managerTestUtils';
import { ManageDialog } from './ManageDialog';
import type { ManageClient } from './client';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
let client: ManageClient;
const close = vi.fn();
const row = () => document.querySelector('[data-row="acc-api-1"]')!;
const button = (name: string) => [...document.querySelectorAll('button')].filter(b => b.textContent?.trim() === name).at(-1)!;
const input = (name: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!;
const click = async (name: string) => { await act(async () => button(name).click()); };
async function fill(name: string, value: string) {
  const el = input(name);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function key(el: Element, key: string) {
  await act(async () => { el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
}
async function edit(name: string) {
  await openRowMenu(row());
  await key(menuItem(name)!, 'ArrowRight');
  expect(input(name)).toBeTruthy();
}
async function mapping() {
  await openRowMenu(row());
  await act(async () => menuItem('模型与别名')!.click());
  await click('账号模型映射');
}
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  client = createMockManageClient('default', { capabilitiesOverride: { api: { actions: [
    { name: 'api-tag', label: '类型' }, { name: 'model-map', label: '映射' },
  ] } } });
  client.listLocations = async () => [];
  close.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
async function mount(place: 'host' | 'vm' = 'host', followsGroup = false) {
  const base = (await client.listAccounts()).find(a => a.kind === 'api')!;
  const account = { ...base, maxRuns: 12, place };
  client.listAccounts = async () => [account];
  client.getAccountDisplayMeta = () => ({ row: {
    family: 'claude', id: account.id, isDefault: false, login: { status: 'loggedIn' }, running: 0,
    label: '原备注', apiTag: 'team', api: { followsGroup, models: { fallback: 'old' } },
  } as AccountRow });
  await act(async () => root.render(<ManageDialog client={client} initialKind="api" onClose={close} />));
}

it('刷新账号；备注和并发分别保存，重复点击只发一次请求', async () => {
  const refresh = vi.spyOn(client, 'refresh').mockResolvedValue();
  const label = vi.spyOn(client, 'setLabel').mockResolvedValue();
  const action = vi.spyOn(client, 'runAction');
  let finish!: () => void;
  const max = vi.spyOn(client, 'setMaxRuns').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await mount();
  await act(async () => row().querySelector<HTMLButtonElement>('[aria-label="刷新账号"]')!.click());
  expect(refresh.mock.calls).toEqual([['api', 'acc-api-1']]);
  await edit('备注');
  await fill('备注', ' 新备注 ');
  await click('保存');
  expect(label.mock.calls).toEqual([['api', 'acc-api-1', '新备注']]);
  await edit('并发上限');
  expect(input('并发上限').value).toBe('12');
  await fill('并发上限', '7');
  await act(async () => { button('保存').click(); button('保存').click(); });
  expect(input('并发上限').value).toBe('7');
  await act(async () => finish());
  expect(max.mock.calls).toEqual([['api', 'acc-api-1', 7]]);
  expect(action).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});

it('服务端仍声明标签动作时也不展示分组和类型；Esc 只退出备注子面板', async () => {
  const action = vi.spyOn(client, 'runAction');
  await mount();
  await edit('备注');
  for (const name of ['类型', '展示分组', '改名', '账号设置']) expect(menuItem(name)).toBeUndefined();
  await key(input('备注'), 'Escape');
  expect(input('备注')).toBeNull();
  expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1);
  expect(document.querySelector('[role="dialog"][aria-label="管理"]')).not.toBeNull();
  expect(close).not.toHaveBeenCalled();
  expect(action).not.toHaveBeenCalled();
});

it('Esc 依次退出映射编辑和模型与别名，管理弹窗不退出', async () => {
  await mount();
  await mapping();
  await key(input('默认兜底模型'), 'Escape');
  expect(input('默认兜底模型')).toBeNull();
  expect(button('账号模型映射')).toBeTruthy();
  expect(close).not.toHaveBeenCalled();
  await key(button('账号模型映射'), 'Escape');
  expect(row()).toBeTruthy();
  expect(button('账号模型映射')).toBeUndefined();
  expect(close).not.toHaveBeenCalled();
});

it('移除确认按一次 Esc 不退出管理，也不提交移除', async () => {
  await mount();
  const remove = vi.spyOn(client, 'removeAccount');
  await openRowMenu(row());
  await act(async () => menuItem('移除')!.click());
  expect(document.querySelector('[role="alertdialog"]')).toBeTruthy();
  await key(button('取消'), 'Escape');
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(row()).toBeTruthy();
  expect(remove).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});

it('并发保存失败后保留输入，重试跳过已保存的备注', async () => {
  const label = vi.spyOn(client, 'setLabel').mockResolvedValue();
  const max = vi.spyOn(client, 'setMaxRuns').mockRejectedValueOnce(new Error('断线')).mockResolvedValue();
  await mount();
  await edit('备注');
  await fill('备注', '改名');
  await click('保存');
  await edit('并发上限');
  await fill('并发上限', '7');
  await click('保存');
  expect(document.body.textContent).toContain('并发上限保存失败');
  expect(input('并发上限').value).toBe('7');
  await click('保存');
  expect(label).toHaveBeenCalledOnce();
  expect(max.mock.calls).toEqual(Array(2).fill(['api', 'acc-api-1', 7]));
  expect(input('并发上限')).toBeNull();
  expect(close).not.toHaveBeenCalled();
});

it.each(['host', 'vm'] as const)('%s：无候选可手填、保存失败重试、恢复默认，不关闭外层', async place => {
  const list = vi.spyOn(client, 'modelMap').mockRejectedValue(new Error('不可用'));
  const action = vi.spyOn(client, 'runAction').mockRejectedValueOnce(new Error('保存中断')).mockResolvedValue(undefined);
  await mount(place);
  await mapping();
  expect(list).toHaveBeenCalledTimes(place === 'vm' ? 0 : 1);
  expect(document.body.textContent).toContain('手动填写');
  expect(input('默认兜底模型').value).toBe('old');
  await fill('默认兜底模型', 'manual');
  await click('保存映射');
  expect(input('默认兜底模型').value).toBe('manual');
  await click('保存映射');
  expect(action).toHaveBeenLastCalledWith('api', 'acc-api-1', 'model-map', { models: { fallback: 'manual' } });
  await click('账号模型映射');
  expect(input('默认兜底模型').value).toBe('manual');
  await click('恢复默认');
  expect(action).toHaveBeenLastCalledWith('api', 'acc-api-1', 'model-map', { models: null });
  expect(close).not.toHaveBeenCalled();
});

it('继承的共享映射不写入个人草稿，个人映射可覆盖，恢复时只清个人映射', async () => {
  const save = vi.spyOn(client, 'runAction').mockResolvedValue(undefined);
  await mount('host', true);
  await mapping();
  expect(document.body.textContent).not.toMatch(/组模型映射|跟随分组|共享映射/);
  expect(input('默认兜底模型').value).toBe('');
  await fill('默认兜底模型', 'own');
  await click('保存映射');
  await click('账号模型映射');
  expect(input('默认兜底模型').value).toBe('own');
  await click('恢复默认');
  expect(save.mock.calls).toEqual([['api', 'acc-api-1', 'model-map', { models: { fallback: 'own' } }], ['api', 'acc-api-1', 'model-map', { models: null }]]);
  expect(client.getAccountDisplayMeta?.('api', 'acc-api-1')?.row).toMatchObject({ api: { followsGroup: true, models: { fallback: 'old' } } });
});
