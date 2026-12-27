import { createServer } from 'node:net';
import { expect, it, vi } from 'vitest';
import type { DriverProcess, Link } from '../contract.js';
import { forwardLogin, withLoginForward } from './loginForward.js';

async function freePort() {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}
const link = { state: 'ready', onState: () => () => {}, openStream: async () => { throw Error('unused'); } } as unknown as Link;

it('取消时立即释放端口，不等登录进程退出', async () => {
  const port = await freePort();
  const controller = new AbortController();
  const proc = { exited: new Promise(() => {}) } as unknown as DriverProcess;
  const stopped = vi.fn();
  expect(await withLoginForward(() => forwardLogin(link, port, stopped), controller.signal, async () => proc)).toBe(proc);
  await expect(forwardLogin(link, port)).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringContaining(String(port)) });
  expect(stopped).not.toHaveBeenCalled();
  controller.abort();
  expect(stopped).toHaveBeenCalledOnce();
  const again = await vi.waitFor(() => forwardLogin(link, port));
  await again();
});

it('开始前已取消：不启动进程，端口已释放', async () => {
  const port = await freePort();
  const spawn = vi.fn();
  await expect(withLoginForward(() => forwardLogin(link, port), AbortSignal.abort(), spawn)).rejects.toThrow();
  expect(spawn).not.toHaveBeenCalled();
  await (await forwardLogin(link, port))();
});
