import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HostServices } from '../contract.js';
import { shorten } from './toolOutput.js';

const output = { sessionId: 's', toolName: 'Read', text: 'x'.repeat(1600) };
const toolResult = vi.fn<NonNullable<HostServices['toolResult']>>();
const host = { toolResult, api: vi.fn(), call: vi.fn(), callTool: vi.fn() };

beforeEach(() => { vi.useFakeTimers(); toolResult.mockReset(); });
afterEach(() => {
  const timers = vi.getTimerCount();
  vi.useRealTimers();
  expect(timers).toBe(0);
});

it('刚到门槛就询问宿主，拼回替换文字', async () => {
  toolResult.mockResolvedValue({ content: [{ type: 'text', text: '头' }, { type: 'text', text: '尾' }] });
  expect(await shorten(host, output)).toBe('头\n尾');
  expect(toolResult.mock.calls[0][0]).toEqual({ sessionId: 's', toolName: 'Read', content: [{ type: 'text', text: output.text }] });
});

it('短文字、自有工具和已存文件不调用宿主', async () => {
  for (const patch of [{ text: output.text.slice(1) }, { toolName: 'mcp__cosyee__query' }, { storedPath: 'out.txt' }]) {
    expect(await shorten(host, { ...output, ...patch })).toBeNull();
  }
  expect(toolResult).not.toHaveBeenCalled();
});

it('宿主抛错或不替换时立即退回原文', async () => {
  toolResult.mockImplementationOnce(() => { throw new Error('offline'); }).mockResolvedValueOnce(null);
  expect(await shorten(host, output)).toBeNull();
  expect(await shorten(host, output)).toBeNull();
  expect(toolResult).toHaveBeenCalledTimes(2);
});

it.each(['超时', '取消'])('宿主挂起时%s会中止宿主信号并返回 null', async reason => {
  toolResult.mockImplementation(() => new Promise(() => {}));
  const controller = new AbortController();
  const result = shorten(host, output, controller.signal);
  const signal = toolResult.mock.calls[0][1]!.signal!;
  vi.advanceTimersByTime(2999);
  expect(signal.aborted).toBe(false);
  if (reason === '取消') controller.abort();
  else vi.advanceTimersByTime(1);
  expect(signal.aborted).toBe(true);
  expect(await result).toBeNull();
});
