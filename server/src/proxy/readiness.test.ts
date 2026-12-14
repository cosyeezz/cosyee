import { getGlobalDispatcher, setGlobalDispatcher, MockAgent } from 'undici';
import { CosyeeDispatcher } from './dispatcher.js';
import { afterEach, expect, it, vi } from 'vitest';
import { resetProxyRuntimeForTest, setProxyReadiness, setProxyRuntime, waitProxyReady } from './runtime.js';

afterEach(() => {
  resetProxyRuntimeForTest();
  vi.useRealTimers();
});

it('off、ready 和回环立即通过，直连网段等待，关闭也放行', async () => {
  await waitProxyReady();
  setProxyReadiness({ state: 'connecting', since: 1 });
  for (const host of ['localhost', '127.42.0.1', '::1', '[::1]']) await waitProxyReady({ host });
  vi.useFakeTimers();
  const done = vi.fn();
  const waiting = waitProxyReady({ host: '192.168.1.1', timeoutMs: Infinity }).then(done);
  await vi.advanceTimersByTimeAsync(60000);
  expect(done).not.toHaveBeenCalled();
  setProxyReadiness({ state: 'ready', since: 2 });
  await waiting;
  await waitProxyReady();
  setProxyReadiness({ state: 'failed', since: 3, error: '断开' });
  const timeout = expect(waitProxyReady()).rejects.toThrow(/断开.*网络 → 代理/);
  await vi.advanceTimersByTimeAsync(30000);
  await timeout;
  const pending = waitProxyReady();
  setProxyReadiness({ state: 'off', since: 4 });
  await pending;
});

it('等待中取消，失败态不释放其余等待者', async () => {
  setProxyReadiness({ state: 'connecting', since: 1 });
  const controller = new AbortController();
  const pending = waitProxyReady({ signal: controller.signal });
  setProxyReadiness({ state: 'failed', since: 2 });
  controller.abort(new Error('取消'));
  await expect(pending).rejects.toThrow('取消');
});

it('全局 fetch 超时前不直连，放行后才分流', async () => {
  setProxyRuntime({ mode: 'system', directCidrs: ['192.168.0.0/16'], gatewayPort: 12345 });
  const previous = getGlobalDispatcher();
  const direct = new MockAgent();
  direct.disableNetConnect();
  direct.get('http://192.168.1.1').intercept({ path: '/' }).reply(200, 'ok');
  const spy = vi.spyOn(direct, 'dispatch');
  setGlobalDispatcher(new CosyeeDispatcher(undefined, direct));
  try {
    setProxyReadiness({ state: 'connecting', since: 1 });
    vi.useFakeTimers();
    const timeout = expect(fetch('http://192.168.1.1')).rejects.toMatchObject({
      cause: expect.objectContaining({ message: expect.stringContaining('网络 → 代理') }),
    });
    await vi.advanceTimersByTimeAsync(30000);
    await timeout;
    vi.useRealTimers();
    const response = fetch('http://192.168.1.1');
    expect(spy).not.toHaveBeenCalled();
    setProxyReadiness({ state: 'ready', since: 2 });
    expect(await (await response).text()).toBe('ok');
    expect(spy).toHaveBeenCalledTimes(1);
  } finally {
    setGlobalDispatcher(previous);
    await direct.close();
  }
});
