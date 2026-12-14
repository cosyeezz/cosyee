import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getProxyRuntime, resetProxyRuntimeForTest, setProxyRuntime } from '../proxy/runtime.js';
import { NetworkProbe } from './bypassWatch.js';
import { readNetcheck, runTailscale } from './cli.js';
import { TransferService } from './transfer.js';

const exec = vi.hoisted(() => vi.fn());
const spawn = vi.hoisted(() => vi.fn());
const proxyKeys = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'NODE_USE_ENV_PROXY', 'node_use_env_proxy'];
const savedEnv: Record<string, string | undefined> = {};
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), execFile: exec, spawn,
}));

afterEach(() => {
  for (const k of proxyKeys) if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
  resetProxyRuntimeForTest();
  exec.mockReset();
  spawn.mockReset();
});
beforeEach(() => { for (const k of proxyKeys) { savedEnv[k] = process.env[k]; delete process.env[k]; } });

it.each([null, 3128])('代理端口 %s 时禁止两种 netcheck，保留本机状态读取', async gatewayPort => {
  setProxyRuntime({ mode: 'system', gatewayPort });
  await expect(readNetcheck()).resolves.toBeNull();
  await expect(runTailscale(['netcheck'])).rejects.toThrow('代理已启用');
  expect(exec).not.toHaveBeenCalled();
  exec.mockImplementationOnce((_file, _args, _options, done) => done(null, '{}', ''));
  expect((await runTailscale(['status', '--json'])).stdout).toBe('{}');
});

it.each(['HTTP_PROXY', 'https_proxy', 'ALL_PROXY', 'NODE_USE_ENV_PROXY'])('代理服务未启动时仅凭 %s 阻止探测，保留状态读取', async key => {
  expect(getProxyRuntime().mode).toBe('off');
  process.env[key] = key === 'NODE_USE_ENV_PROXY' ? '1' : 'http://127.0.0.1:3128';
  await expect(runTailscale(['netcheck'])).rejects.toThrow('代理已启用');
  await expect(runTailscale(['--socket=x', 'netcheck'])).rejects.toThrow('代理已启用');
  await expect(readNetcheck()).resolves.toBeNull();
  const networkKey = vi.fn(() => 'wifi');
  vi.stubEnv('VITEST', undefined);
  try {
    new NetworkProbe('.', Date.now, { networkKey }).refresh();
  } finally {
    vi.unstubAllEnvs();
  }
  expect(networkKey).not.toHaveBeenCalled();
  expect(exec).not.toHaveBeenCalled();
  exec.mockImplementationOnce((_file, _args, _options, done) => done(null, '{}', ''));
  expect((await runTailscale(['status', '--json'])).stdout).toBe('{}');
  expect(exec).toHaveBeenCalledOnce();
});

it('Vitest 未指定测试 CLI 时不启动文件接收进程', () => {
  expect(process.env.VITEST).toBeTruthy();
  const service = new TransferService({ dir: './unused-transfer-test', broadcast: vi.fn() });
  try {
    service.start();
    expect(service.state(true).receiver).toBe('off');
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    service.stop();
  }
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
