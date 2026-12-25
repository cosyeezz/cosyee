// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useFeatures, type FeatureControl, type FeatureMap, type FeatureState } from '../../core/features';
import { FeatureSection } from './FeatureSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const state = (saved: boolean, active = saved, locked = false): FeatureState => ({ saved, active, locked });
const map = (engineV2: FeatureState, usageV2 = state(false), observability = state(false)): FeatureMap =>
  ({ engineV2, usageV2, observability });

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

it('四种状态：已生效、等待重启、由环境变量固定、未开启', async () => {
  http.mockResolvedValue(Response.json({ features: map(state(true), state(true, false), state(true, true, true)) }));
  await mount();
  await open();
  for (const label of ['已生效', '重启后开启', '由环境变量固定', '请在方便时手动重启服务']) expect(host.textContent).toContain(label);
  expect([0, 1, 2].map((i) => toggle(i).disabled)).toEqual([false, false, true]);
  expect(host.textContent).not.toContain('未开启');
  // 换成只剩未开启和等待关闭
  http.mockResolvedValue(Response.json({ features: map(state(false), state(false, true)) }));
  await click(0);
  expect(host.textContent).toContain('未开启');
  expect(host.textContent).toContain('重启后关闭');
});

it('没有准备好时不请求，404 与无法识别的内容整节隐藏', async () => {
  await mount(false);
  expect(http).not.toHaveBeenCalled();
  http.mockResolvedValue(new Response(null, { status: 404 }));
  await mount();
  expect(host.innerHTML).toBe('');
  act(() => root.unmount());
  root = createRoot(host);
  http.mockResolvedValue(Response.json({ features: { engineV2: true } }));
  await mount();
  expect(host.innerHTML).toBe('');
});

it('读取失败可以重试', async () => {
  http.mockResolvedValueOnce(Response.json({ error: '读取设置失败' }, { status: 500 }));
  await mount();
  await open();
  expect(host.querySelector('[role=alert]')?.textContent).toContain('读取设置失败');
  http.mockResolvedValueOnce(Response.json({ features: map(state(true)) }));
  await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === '重试')!.click());
  expect(host.querySelector('[role=alert]')).toBeNull();
  expect(toggle(0).getAttribute('aria-checked')).toBe('true');
});

it('保存期间不提前翻转也不重复提交，失败保持原值并在对应项下提示', async () => {
  http.mockResolvedValueOnce(Response.json({ features: map(state(false)) }));
  await mount();
  await open();
  let answer!: (response: Response) => void;
  http.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  act(() => toggle(0).focus());
  await click(0);
  expect(host.textContent).toContain('正在保存…');
  expect(toggle(0).getAttribute('aria-checked')).toBe('false');
  // 正在保存的开关不真正禁用，键盘焦点留在原处；其他开关暂时禁用
  expect([0, 1, 2].map((i) => toggle(i).disabled)).toEqual([false, true, true]);
  expect(toggle(0).getAttribute('aria-disabled')).toBe('true');
  expect(document.activeElement).toBe(toggle(0));
  await click(0);
  await click(1);
  expect(http).toHaveBeenCalledTimes(2);
  expect(http.mock.calls[1]).toEqual(['/api/features', expect.objectContaining({
    method: 'PUT', body: '{"id":"engineV2","enabled":true}',
  })]);
  await act(async () => answer(Response.json({ error: { message: '磁盘已满' } }, { status: 500 })));
  expect(host.querySelector('[role=alert]')?.textContent).toBe('保存失败，磁盘已满');
  expect(toggle(0).getAttribute('aria-checked')).toBe('false');
  expect(toggle(0).hasAttribute('aria-disabled')).toBe(false);
  expect(document.activeElement).toBe(toggle(0));
});

const placed = (saved: 'direct' | 'wsl2', active: 'direct' | 'wsl2' | null, base = state(true)): FeatureState =>
  ({ ...base, placement: { saved, active } });
const group = () => host.querySelector<HTMLElement>('[aria-label="新引擎运行位置"]');
const place = (label: string) => [...group()!.querySelectorAll('button')].find((b) => b.textContent === label)!;
const chosen = () => [...group()!.querySelectorAll('[aria-checked=true]')].map((b) => b.textContent);
const answer = (engineV2: FeatureState) => http.mockResolvedValueOnce(Response.json({ features: map(engineV2) }));

it.each([
  ['旧服务端没有这一项', state(true)],
  ['格式不对', { ...state(true), placement: { saved: 'cloud', active: null } } as unknown as FeatureState],
  ['新引擎没有开启', placed('wsl2', null, state(false))],
])('不显示运行位置：%s', async (_name, engineV2) => {
  answer(engineV2);
  await mount();
  await open();
  expect(toggle(0)).toBeTruthy();
  expect(group()).toBeNull();
});

it('切换运行位置随新引擎一起保存，普通开关不带位置', async () => {
  answer(placed('direct', 'direct'));
  await mount();
  await open();
  expect(chosen()).toEqual(['本机']);
  expect(host.textContent).toContain('直接使用本机网络');
  await act(async () => place('本机').click());
  expect(http).toHaveBeenCalledTimes(1);

  let reply!: (response: Response) => void;
  http.mockReturnValueOnce(new Promise((resolve) => { reply = resolve; }));
  act(() => place('虚拟机').focus());
  await act(async () => place('虚拟机').click());
  expect(http.mock.calls[1][1]?.body).toBe('{"id":"engineV2","enabled":true,"placement":"wsl2"}');
  // 保存中不提前切换、不重复提交，键盘焦点留在原处
  expect(chosen()).toEqual(['本机']);
  expect(group()!.getAttribute('aria-disabled')).toBe('true');
  expect(document.activeElement).toBe(place('虚拟机'));
  await act(async () => place('虚拟机').click());
  expect(http).toHaveBeenCalledTimes(2);
  await act(async () => reply(Response.json({ features: map(placed('wsl2', 'direct')) })));
  expect(chosen()).toEqual(['虚拟机']);
  expect(document.activeElement).toBe(place('虚拟机'));
  expect(group()!.hasAttribute('aria-disabled')).toBe(false);
  for (const text of ['重启后改用虚拟机', '只有 Codex 与 Pi', '虚拟机打不开时，服务照常启动', '先到“虚拟机与网络”解除绑定，再在这里改为本机', '服务启动不了时，设置环境变量 COSYEE_ENGINE_V2=off 启动', '请在方便时手动重启服务']) expect(host.textContent).toContain(text);

  answer(placed('wsl2', 'direct', state(false, true)));
  await click(0);
  expect(http.mock.calls[2][1]?.body).toBe('{"id":"engineV2","enabled":false}');
  expect(host.textContent).toContain('重启后关闭');
});

it('改回本机等待重启；由环境变量固定时显示实际位置且不能改', async () => {
  answer(placed('direct', 'wsl2'));
  await mount();
  await open();
  expect(host.textContent).toContain('重启后改用本机');
  answer(placed('direct', 'wsl2', state(true, true, true)));
  await click(0);
  expect(host.textContent).toContain('由环境变量固定');
  expect(host.textContent).not.toContain('重启后改用');
  expect(chosen()).toEqual(['虚拟机']);
  expect(place('本机').disabled).toBe(true);
});

it('切本机因绑定被拒时完整显示服务端文案且保持原位置', async () => {
  answer(placed('wsl2', 'wsl2'));
  await mount();
  await open();
  const reason = '还有账号（工作号）和浏览器（主浏览器）绑定了网络出口，请先到“虚拟机与网络”解除绑定';
  http.mockResolvedValueOnce(Response.json({ error: { message: reason } }, { status: 409 }));
  await act(async () => place('本机').click());
  expect(host.querySelector('[role=alert]')?.textContent).toBe(`保存失败，${reason}`);
  expect(chosen()).toEqual(['虚拟机']);
});

it('这次不能运行时在运行位置下说明原因', async () => {
  const engine = { ...state(true), placement: { saved: 'wsl2', active: 'wsl2', problem: '网络配置读不出' } } as FeatureState;
  http.mockResolvedValue(Response.json({ features: map(engine) }));
  await mount();
  await open();
  expect(host.textContent?.split('这次不能运行：网络配置读不出')).toHaveLength(2);
});

it('从停止提示跳来：读到设置后展开小节，焦点落在当前运行位置，只定位一次', async () => {
  const engine = { ...state(true), placement: { saved: 'wsl2', active: 'wsl2' } } as FeatureState;
  const control = { error: null, busy: null, save: vi.fn(), reload: vi.fn() } as unknown as FeatureControl;
  const onLocated = vi.fn();
  const show = (features: FeatureMap | null, locate: boolean) =>
    act(async () => root.render(<FeatureSection {...control} features={features} locate={locate} onLocated={onLocated} />));
  await show(null, true);
  expect(onLocated).not.toHaveBeenCalled();
  await show(map(engine), true);
  await act(async () => { await vi.waitFor(() => expect(onLocated).toHaveBeenCalledOnce()); });
  expect(host.querySelector('[aria-expanded]')?.getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement?.textContent).toBe('虚拟机');
  // 定位完由用户自己收起，不再弹开
  await show(map(engine), false);
  await open();
  expect(host.querySelector('[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false');
});
