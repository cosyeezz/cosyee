// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AccountRow } from '@cosyee/shared';
import { createMockManageClient } from '../../dev/manage/mock';
import { pickSelect } from '../kit/selectTestUtils';
import { AccountTools } from './AccountTools';
import type { ManageClient } from './client';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
let client: ManageClient;
const close = vi.fn();
const reload = vi.fn();

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  client = createMockManageClient('default', { capabilitiesOverride: { api: { actions: [
    { name: 'api-tag', label: '类型' }, { name: 'model-map', label: '映射' },
  ] } } });
  client.getAccountDisplayMeta = () => ({ row: {
    family: 'claude', label: '原备注', apiTag: 'team', api: { models: { fallback: 'old' } },
  } as AccountRow });
  close.mockClear(); reload.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mount(place: 'host' | 'vm' = 'host') {
  const base = (await client.listAccounts()).find(a => a.kind === 'api')!;
  const account = { ...base, maxRuns: 12, place };
  await act(async () => root.render(<AccountTools client={client} account={account} kind="api" family="claude" close={close} reload={reload} />));
}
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

it('刷新、取消后继续编辑保留备注和并发；重复点击只提交一次，未改的标签不写', async () => {
  const refresh = vi.spyOn(client, 'refresh').mockResolvedValue();
  const label = vi.spyOn(client, 'setLabel').mockResolvedValue();
  const action = vi.spyOn(client, 'runAction');
  let finish!: () => void;
  const max = vi.spyOn(client, 'setMaxRuns').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await mount();
  expect(button('保存修改').disabled).toBe(true);
  await fill('备注', ' 新备注 ');
  await fill('并发上限', '7');
  await click('刷新账号');
  expect(refresh).toHaveBeenCalledOnce();
  await click('取消');
  expect(button('放弃修改')).toBeTruthy();
  await click('继续编辑');
  expect(input('并发上限').value).toBe('7');
  expect(label).not.toHaveBeenCalled();
  await act(async () => { button('保存修改').click(); button('保存修改').click(); });
  expect(button('保存修改').disabled).toBe(true);
  expect(close).not.toHaveBeenCalled();
  await act(async () => finish());
  expect(label.mock.calls).toEqual([['api', 'acc-api-1', '新备注']]);
  expect(max.mock.calls).toEqual([['api', 'acc-api-1', 7]]);
  expect(action).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it('展示分组与 API 标签统一保存，标签无效时不发出任何写请求', async () => {
  vi.spyOn(client, 'groups').mockResolvedValue([{ family: 'claude', groupId: 'work', name: '工作' }]);
  const group = vi.spyOn(client, 'setDisplayGroup').mockResolvedValue();
  const action = vi.spyOn(client, 'runAction').mockResolvedValue(undefined);
  await mount();
  await pickSelect(document.querySelector('[aria-label="展示分组"]')!, 'g:work');
  await fill('API 标签', 'bad tag');
  expect(button('保存修改').disabled).toBe(true);
  expect(group).not.toHaveBeenCalled();
  expect(action).not.toHaveBeenCalled();
  await fill('API 标签', 'new');
  await click('保存修改');
  expect(group.mock.calls).toEqual([['api', 'acc-api-1', 'work']]);
  expect(action.mock.calls).toEqual([['api', 'acc-api-1', 'api-tag', { tag: 'new' }]]);
});

it('并发保存失败后保留输入，重试跳过已保存的备注', async () => {
  const label = vi.spyOn(client, 'setLabel').mockResolvedValue();
  const max = vi.spyOn(client, 'setMaxRuns').mockRejectedValueOnce(new Error('断线')).mockResolvedValue();
  await mount();
  await fill('备注', '改名');
  await fill('并发上限', '7');
  await click('保存修改');
  expect(close).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('并发上限保存失败：断线');
  expect(input('备注').value).toBe('改名');
  expect(input('并发上限').value).toBe('7');
  await click('保存修改');
  expect(label).toHaveBeenCalledOnce();
  expect(max).toHaveBeenCalledTimes(2);
  expect(close).toHaveBeenCalledOnce();
});

it.each(['host', 'vm'] as const)('%s：无候选可手填、保存失败重试、恢复跟随，外层草稿不变', async place => {
  const list = vi.spyOn(client, 'modelMap').mockRejectedValue(new Error('不可用'));
  const action = vi.spyOn(client, 'runAction').mockRejectedValueOnce(new Error('保存中断')).mockResolvedValue(undefined);
  await mount(place);
  await fill('备注', '未提交');
  await click('账号模型映射');
  expect(list).toHaveBeenCalledTimes(place === 'vm' ? 0 : 1);
  expect(document.body.textContent).toContain('手动填写');
  expect(input('默认兜底模型').value).toBe('old');
  await fill('默认兜底模型', 'manual');
  await click('保存映射');
  expect(input('默认兜底模型').value).toBe('manual');
  await click('保存映射');
  expect(action).toHaveBeenLastCalledWith('api', 'acc-api-1', 'model-map', { models: { fallback: 'manual' } });
  expect(input('备注').value).toBe('未提交');
  await click('账号模型映射');
  expect(input('默认兜底模型').value).toBe('manual');
  await click('跟随分组');
  expect(action).toHaveBeenLastCalledWith('api', 'acc-api-1', 'model-map', { models: null });
  expect(input('备注').value).toBe('未提交');
  expect(close).not.toHaveBeenCalled();
});

it('共享映射在展示成员数量并确认后才写入', async () => {
  vi.spyOn(client, 'groupModelMap').mockResolvedValue({ tag: 'team', models: null, options: [], members: 3 });
  const save = vi.spyOn(client, 'saveGroupModelMap').mockResolvedValue();
  await mount();
  await click('组模型映射 · team');
  await fill('默认兜底模型', 'shared');
  await click('保存映射');
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('涉及 3 个账号');
  expect(save).not.toHaveBeenCalled();
  await click('确认');
  expect(save.mock.calls).toEqual([['team', { fallback: 'shared' }]]);
});
