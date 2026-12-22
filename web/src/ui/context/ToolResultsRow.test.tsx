// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parseThreshold, ToolResultsRow } from './ToolResultsRow';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;
let server: { enabled: boolean; thresholdTokens: number };
let status: number;
let calls: unknown[];

beforeEach(() => {
  server = { enabled: true, thresholdTokens: 3000 };
  status = 200;
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.body && status === 200) { calls.push(JSON.parse(String(init.body))); Object.assign(server, calls.at(-1)); }
    return Response.json(server, { status });
  }));
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const render = async () => { await act(async () => root.render(<ToolResultsRow />)); await flush(); };
const field = () => host.querySelector<HTMLInputElement>('input[aria-label="大结果截短门槛"]');
const chip = () => host.querySelector<HTMLButtonElement>('.cz-ctx__idle-chip')!;
const toggle = () => host.querySelector<HTMLElement>('[role="switch"]')!;
const type = async (text: string, key = 'Enter') => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), text);
    field()!.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => { field()!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); });
  await flush();
};

it('门槛只收 2–100k，可带一位小数和 k', () => {
  expect(['3', '3k', '2.5', '100', '1.9', '101', '', 'abc', '3.55'].map(parseThreshold))
    .toEqual([3000, 3000, 2500, 100_000, undefined, undefined, undefined, undefined, undefined]);
});

it('服务端没有接口时不显示', async () => {
  status = 404;
  await render();
  expect(host.innerHTML).toBe('');
});

it('改门槛：回车保存，越界提示且不保存，Esc 放弃', async () => {
  await render();
  expect(chip().textContent).toBe('≥ 3k');
  await act(async () => chip().click());
  await type('1');
  expect(host.querySelector('[role="alert"]')!.textContent).toBe('需在 2–100k 之间');
  expect(calls).toEqual([]);
  await type('4.5');
  expect(calls).toEqual([{ thresholdTokens: 4500 }]);
  expect(chip().textContent).toBe('≥ 4.5k');
  await act(async () => chip().click());
  await type('9', 'Escape');
  expect(calls).toHaveLength(1);
  expect(chip().textContent).toBe('≥ 4.5k');
});

it('开关即时保存，关掉后门槛不能改；保存失败保持原值并提示', async () => {
  await render();
  await act(async () => toggle().click());
  await flush();
  expect(calls).toEqual([{ enabled: false }]);
  expect(toggle().getAttribute('aria-checked')).toBe('false');
  expect(chip().disabled).toBe(true);
  status = 500;
  await act(async () => toggle().click());
  await flush();
  expect(toggle().getAttribute('aria-checked')).toBe('false');
  expect(host.querySelector('[role="alert"]')!.textContent).toBe('没有保存成功，请重试');
});
