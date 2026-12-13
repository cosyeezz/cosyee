import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { resetProxyRuntimeForTest, setProxyRuntime } from '../proxy/runtime.js';
import { NetworkProbe } from './bypassWatch.js';
import { readNetcheck, runTailscale } from './cli.js';

const exec = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), execFile: exec,
}));

afterEach(() => {
  resetProxyRuntimeForTest();
  exec.mockReset();
});

it.each([null, 3128])('代理端口 %s 时禁止两种 netcheck，保留本机状态读取', async gatewayPort => {
  setProxyRuntime({ mode: 'system', gatewayPort });
  await expect(readNetcheck()).resolves.toBeNull();
  await expect(runTailscale(['netcheck'])).rejects.toThrow('代理已启用');
  expect(exec).not.toHaveBeenCalled();
  exec.mockImplementationOnce((_file, _args, _options, done) => done(null, '{}', ''));
  expect((await runTailscale(['status', '--json'])).stdout).toBe('{}');
});

it('代理开启时终止在途 netcheck，关闭后解除订阅，不重试文本探测', async () => {
  const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
  exec.mockReturnValue(child);
  const pending = readNetcheck();
  expect(exec.mock.calls[0]?.[1]).toEqual(['netcheck', '--format=json']);
  setProxyRuntime({ mode: 'kernel', gatewayPort: null });
  expect(child.kill).toHaveBeenCalledOnce();
  exec.mock.calls[0]![3]({ killed: true }, '', '');
  child.emit('close');
  setProxyRuntime({ gatewayPort: 3128 });
  expect(child.kill).toHaveBeenCalledOnce();
  expect(await pending).toBeNull();
  expect(exec).toHaveBeenCalledOnce();
});

it('测试默认不启动真实探测，开启代理后停用旧样本，关闭后可重新采集', async () => {
  const networkKey = vi.fn(() => 'wifi');
  new NetworkProbe('.', Date.now, { networkKey }).refresh();
  expect(networkKey).not.toHaveBeenCalled();
  const netcheck = vi.fn(async () => ({ udp: true, portMapping: [], at: 1 }));
  const probe = new NetworkProbe('.', Date.now, { networkKey, netcheck });
  probe.refresh();
  await vi.waitFor(() => expect(probe.cached('wifi')?.udp).toBe(true));
  setProxyRuntime({ mode: 'custom', gatewayPort: 3128 });
  expect(probe.cached('wifi')).toBeNull();
  expect(probe.observe('').netcheck).toBeNull();
  probe.refresh();
  expect(netcheck).toHaveBeenCalledOnce();
  setProxyRuntime({ mode: 'off' });
  probe.refresh();
  await vi.waitFor(() => expect(netcheck).toHaveBeenCalledTimes(2));
});
