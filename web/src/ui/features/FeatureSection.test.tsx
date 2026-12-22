// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useFeatures, type FeatureMap, type FeatureState } from '../../core/features';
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
