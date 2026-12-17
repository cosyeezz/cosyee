import net from 'node:net';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { startServer } from '../server.js';
import { KernelManager } from './kernel/manager.js';

it.each([false, true])('服务端关停等待代理并清理主 HTTP，内核失败=%s', async fail => {
  const before = new Set(process.listeners('exit'));
  const hook = () => process.listeners('exit').find(fn => !before.has(fn) && fn.name === 'onExitProxy');
  const error = new Error('内核停止超时');
  const fallback = vi.spyOn(KernelManager.prototype, 'killSync');
  const log = vi.spyOn(console, 'error');
  const stop = KernelManager.prototype.stop;
  let protectedDuringStop = false;
  vi.spyOn(KernelManager.prototype, 'stop').mockImplementation(async function (this: KernelManager) {
    protectedDuringStop = !!hook();
    await stop.call(this);
    if (fail) throw error;
  });
  try {
    const srv = await startServer({ host: '127.0.0.1', port: 0, webDist: null });
    const stopping = srv.stop();
    expect(srv.stop()).toBe(stopping);
    if (fail) {
      await expect(stopping).rejects.toBe(error);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('[proxy]'), error);
      expect(fallback).toHaveBeenCalledTimes(1);
      expect(hook()).toBeDefined();
    } else {
      await stopping;
      expect(fallback).not.toHaveBeenCalled();
      expect(hook()).toBeUndefined();
    }
    expect(protectedDuringStop).toBe(true);
    const client = net.connect(srv.port, '127.0.0.1');
    try {
      await expect(once(client, 'connect')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    } finally {
      client.destroy();
    }
  } finally {
    const remaining = hook();
    if (remaining) process.off('exit', remaining);
    vi.restoreAllMocks();
  }
}, 30_000);
