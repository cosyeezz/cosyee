// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useFeatures, type FeatureControl, type FeatureSettings, type FeatureState } from '../../core/features';
import { FeatureSection } from './FeatureSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Place = FeatureSettings['placement'];
const state = (saved: boolean, active = saved, locked = false): FeatureState => ({ saved, active, locked });
const place = (saved: Place['saved'], active = saved, problem?: string): Place => ({ saved, active, ...(problem && { problem }) });
const map = (usageV2 = state(false), observability = state(false), placement = place('direct')): FeatureSettings =>
  ({ features: { usageV2, observability }, placement });

let root: Root;
let host: HTMLDivElement;
const http = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  vi.stubGlobal('fetch', http.mockReset());
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

function Live({ ready = true }: { ready?: boolean }) { return <FeatureSection {...useFeatures(ready)} />; }
const mount = (ready?: boolean) => act(async () => root.render(<Live ready={ready} />));
const open = () => act(async () => host.querySelector<HTMLElement>('[aria-expanded]')!.click());
const toggle = (index: number) => host.querySelectorAll<HTMLButtonElement>('[role=switch]')[index];
const click = (index: number) => act(async () => toggle(index).click());

const reply = (settings: FeatureSettings) => http.mockResolvedValueOnce(Response.json(settings));
const group = () => host.querySelector<HTMLElement>('[role=radiogroup], [role=group]')!;
const choice = (label: string) => [...group().querySelectorAll('button')].find((b) => b.textContent === label)!;
const chosen = () => [...group().querySelectorAll('[aria-checked=true]')].map((b) => b.textContent);
const summary = () => host.querySelector('[aria-expanded]')!.textContent;

it('四种状态：已生效、等待重启、由环境变量固定、未开启', async () => {
  reply(map(state(true, false), state(true, true, true)));
  await mount();
  await open();
  for (const label of ['重启后开启', '由环境变量固定', '请在方便时手动重启服务']) expect(host.textContent).toContain(label);
  expect([0, 1].map((i) => toggle(i).disabled)).toEqual([false, true]);
  expect(host.textContent).not.toContain('未开启');
  reply(map(state(false, true), state(true)));
  await click(0);
  for (const label of ['重启后关闭', '已生效']) expect(host.textContent).toContain(label);
  reply(map());
  await click(0);
  expect(host.textContent).toContain('未开启');
  expect(host.textContent).not.toContain('手动重启服务');
});

it.each([
  ['404', new Response(null, { status: 404 })],
  ['旧服务端的格式', Response.json({ features: { engineV2: state(true), usageV2: state(false), observability: state(false) } })],
  ['开关格式不对', Response.json({ features: { usageV2: true }, placement: place('direct') })],
  ['运行位置格式不对', Response.json({ ...map(), placement: { saved: 'cloud', active: 'direct' } })],
])('整节隐藏：%s', async (_name, response) => {
  await mount(false);
  expect(http).not.toHaveBeenCalled();
  http.mockResolvedValue(response);
  await mount();
  expect(http).toHaveBeenCalledOnce();
  expect(host.innerHTML).toBe('');
});

it('读取失败可以重试', async () => {
  http.mockResolvedValueOnce(Response.json({ error: '读取设置失败' }, { status: 500 }));
  await mount();
  await open();
  expect(host.querySelector('[role=alert]')?.textContent).toContain('读取设置失败');
  reply(map(state(true)));
  await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === '重试')!.click());
  expect(host.querySelector('[role=alert]')).toBeNull();
  expect(toggle(0).getAttribute('aria-checked')).toBe('true');
});

it('保存期间不提前翻转也不重复提交，失败保持原值并在对应项下提示', async () => {
  reply(map());
  await mount();
  await open();
  let answer!: (response: Response) => void;
  http.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  act(() => toggle(0).focus());
  await click(0);
  expect(host.textContent).toContain('正在保存…');
  expect(toggle(0).getAttribute('aria-checked')).toBe('false');
  // 正在保存的开关不真正禁用，键盘焦点留在原处；其他项暂时禁用
  expect([0, 1].map((i) => toggle(i).disabled)).toEqual([false, true]);
  expect(choice('虚拟机').disabled).toBe(true);
  expect(toggle(0).getAttribute('aria-disabled')).toBe('true');
  expect(document.activeElement).toBe(toggle(0));
  await click(0);
  await click(1);
  expect(http).toHaveBeenCalledTimes(2);
  expect(http.mock.calls[1]).toEqual(['/api/features', expect.objectContaining({
    method: 'PUT', body: '{"id":"usageV2","enabled":true}',
  })]);
  await act(async () => answer(Response.json({ error: { message: '磁盘已满' } }, { status: 500 })));
  expect(host.querySelector('[role=alert]')?.textContent).toBe('保存失败，磁盘已满');
  expect(toggle(0).getAttribute('aria-checked')).toBe('false');
  expect(toggle(0).hasAttribute('aria-disabled')).toBe(false);
  expect(document.activeElement).toBe(toggle(0));
});

it('切换运行位置只提交位置，重启前说明会改到哪里', async () => {
  reply(map());
  await mount();
  await open();
  expect(chosen()).toEqual(['本机']);
  expect(document.getElementById(group().getAttribute('aria-labelledby')!)?.textContent).toBe('运行位置');
  expect(summary()).toContain('在本机运行');
  expect(host.textContent).toContain('还选着节点的账号在本机不能用');
  await act(async () => choice('本机').click());
  expect(http).toHaveBeenCalledTimes(1);

  let answer!: (response: Response) => void;
  http.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  act(() => choice('虚拟机').focus());
  await act(async () => choice('虚拟机').click());
  expect(http.mock.calls[1][1]?.body).toBe('{"placement":"wsl2"}');
  // 保存中不提前切换、不重复提交，键盘焦点留在原处
  expect(chosen()).toEqual(['本机']);
  expect(group().getAttribute('aria-disabled')).toBe('true');
  expect(document.activeElement).toBe(choice('虚拟机'));
  await act(async () => choice('虚拟机').click());
  expect(http).toHaveBeenCalledTimes(2);
  await act(async () => answer(Response.json(map(undefined, undefined, place('wsl2', 'direct')))));
  expect(chosen()).toEqual(['虚拟机']);
  expect(document.activeElement).toBe(choice('虚拟机'));
  expect(group().hasAttribute('aria-disabled')).toBe(false);
  expect(summary()).toContain('重启后生效');
  for (const text of ['重启后改用虚拟机', 'CodeBuddy 和 DeepSeek Harness 只能直连', '也不会退回本机', '请在方便时手动重启服务']) expect(host.textContent).toContain(text);
});

it('改回本机等待重启；保存失败时完整显示原因并保持原位置', async () => {
  reply(map(undefined, undefined, place('direct', 'wsl2')));
  await mount();
  await open();
  expect(host.textContent).toContain('重启后改用本机');
  http.mockResolvedValueOnce(Response.json({ error: { message: '正在保存设置' } }, { status: 409 }));
  await act(async () => choice('虚拟机').click());
  expect(host.querySelector('[role=alert]')?.textContent).toBe('保存失败，正在保存设置');
  expect(chosen()).toEqual(['本机']);
});

it('这次不能运行时在运行位置下说明原因', async () => {
  reply(map(undefined, undefined, place('wsl2', 'wsl2', '网络配置读不出')));
  await mount();
  expect(summary()).toContain('不能运行');
  await open();
  expect(host.textContent?.split('这次不能运行：网络配置读不出')).toHaveLength(2);
});

it('从停止提示跳来：读到设置后展开小节，焦点落在当前运行位置，只定位一次', async () => {
  const settings = map(undefined, undefined, place('wsl2'));
  const control = { save: vi.fn(), reload: vi.fn() } satisfies Partial<FeatureControl>;
  const onLocated = vi.fn();
  const show = (next: FeatureSettings | null, locate: boolean) =>
    act(async () => root.render(<FeatureSection {...control} settings={next} locate={locate} onLocated={onLocated} />));
  await show(null, true);
  expect(onLocated).not.toHaveBeenCalled();
  await show(settings, true);
  await act(async () => { await vi.waitFor(() => expect(onLocated).toHaveBeenCalledOnce()); });
  expect(host.querySelector('[aria-expanded]')?.getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement?.textContent).toBe('虚拟机');
  // 定位完由用户自己收起，不再弹开
  await show(settings, false);
  await open();
  expect(host.querySelector('[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false');
});
