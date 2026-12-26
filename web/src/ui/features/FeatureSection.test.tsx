// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useFeatures } from '../../core/features';
import { FeatureSection } from './FeatureSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLDivElement;
const http = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  vi.stubGlobal('fetch', http.mockReset());
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
function Live() { return <FeatureSection {...useFeatures(true)} />; }
const mount = () => act(async () => root.render(<Live />));
const open = () => act(async () => host.querySelector<HTMLElement>('[aria-expanded]')!.click());
const toggle = () => host.querySelector<HTMLButtonElement>('[role=switch]')!;
const reply = (saved: boolean, active = saved, locked = false) => http.mockResolvedValueOnce(Response.json({ features: { observability: { saved, active, locked } } }));

it.each([
  [true, true, true, '由环境变量固定'], [false, false, false, '未开启'], [true, false, false, '重启后开启'],
  [false, true, false, '重启后关闭'], [true, true, false, '已生效'],
] as const)('系统健康 %s/%s/%s：%s', async (saved, active, locked, label) => {
  reply(saved, active, locked);
  await mount(); await open();
  expect(host.textContent).toContain(label);
  expect(host.textContent).not.toContain('运行位置');
  expect(toggle().disabled).toBe(locked);
  expect(host.textContent?.includes('请在方便时手动重启服务')).toBe(saved !== active);
});

it.each([new Response(null, { status: 404 }), Response.json({ features: { observability: true } })])('不支持时整节隐藏', async response => {
  http.mockResolvedValueOnce(response); await mount(); expect(host.innerHTML).toBe('');
});

it('读取失败可以重试', async () => {
  http.mockResolvedValueOnce(Response.json({ error: '读取设置失败' }, { status: 500 }));
  await mount(); await open();
  expect(host.querySelector('[role=alert]')?.textContent).toContain('读取设置失败');
  reply(true);
  await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === '重试')!.click());
  expect(toggle().getAttribute('aria-checked')).toBe('true');
});

it('保存期间不提前翻转也不重复提交，失败保持原值与焦点', async () => {
  reply(false); await mount(); await open();
  let answer!: (response: Response) => void;
  http.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
  act(() => toggle().focus());
  await act(async () => toggle().click());
  expect(toggle().getAttribute('aria-disabled')).toBe('true');
  await act(async () => toggle().click());
  expect(http).toHaveBeenCalledTimes(2);
  expect(http.mock.calls[1][1]?.body).toBe('{"id":"observability","enabled":true}');
  await act(async () => answer(Response.json({ error: { message: '磁盘已满' } }, { status: 500 })));
  expect(host.querySelector('[role=alert]')?.textContent).toBe('保存失败，磁盘已满');
  expect(toggle().getAttribute('aria-checked')).toBe('false');
  expect(document.activeElement).toBe(toggle());
});
