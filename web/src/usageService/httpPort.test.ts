import { afterEach, expect, it, vi } from 'vitest';
import { httpPort } from './httpPort';
import { Denied, type Query } from './port';

const query: Query = { filter: { machine: 'local', account: 'a', days: 7 }, page: 2, snapshot: 'v' };
afterEach(() => { vi.unstubAllGlobals(); });

it('三个 POST 传递查询快照和信号，导出保留原文', async () => {
  const signal = new AbortController().signal;
  const raw = ' { "value": 1 }\n';
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(raw));
  vi.stubGlobal('fetch', fetch);
  expect(await httpPort.query(query, signal)).toEqual({ value: 1 });
  expect(await httpPort.detail(query, 'r', signal)).toEqual({ value: 1 });
  expect(await httpPort.exportPage(query, signal)).toBe(raw);
  for (const [i, op] of ['query', 'detail', 'export'].entries()) {
    const [url, init] = fetch.mock.calls[i];
    expect(url).toBe(`/api/usage-v2/${op}`);
    expect(init.method).toBe('POST');
    expect(init.signal).toBe(signal);
    expect(JSON.parse(String(init.body))).toEqual(op === 'detail' ? { query, id: 'r' } : { query });
  }
});

it('403 映射 Denied，网络错误和取消原样传播', async () => {
  const controller = new AbortController();
  const network = new TypeError('offline');
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockRejectedValueOnce(network).mockImplementation(async (_, init) => init.signal.throwIfAborted()));
  await expect(httpPort.query(query, controller.signal)).rejects.toBeInstanceOf(Denied);
  await expect(httpPort.detail(query, 'r', controller.signal)).rejects.toBe(network);
  controller.abort();
  await expect(httpPort.exportPage(query, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
});
