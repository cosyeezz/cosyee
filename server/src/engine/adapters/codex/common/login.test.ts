import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createAgyAdapter } from '../../agy/index.js';
import { createCodexAdapter } from '../index.js';
import type { LoginPlacement } from './host.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fakeProcess() {
  const exited = deferred<{ code: number | null; signal: NodeJS.Signals | null }>();
  const proc = {
    child: new PassThrough() as unknown as ChildProcess,
    pid: 123,
    exited: exited.promise,
    stop: vi.fn(async () => {}),
  };
  return { proc, exited };
}

let base: string;
let dir: string;
beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'codex-login-'));
  vi.stubEnv('COSYEE_HOME', path.join(base, 'real-home'));
  dir = path.join(base, 'real-home', 'engine-isolated', 'accounts', 'codex', 'acc');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'auth.json'), '{}');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  await rm(base, { recursive: true, force: true });
});

const accounts = () => ({
  list: () => ({ list: [] }),
  accountFor: (id: string) => id === 'acc' ? { dir } : null,
});

function codexHarness() {
  const { proc, exited } = fakeProcess();
  const spawn = vi.fn<LoginPlacement['spawn']>(async () => proc);
  const release = vi.fn(async () => {});
  const forwardLogin = vi.fn(async () => release);
  const resolve = vi.fn(() => ({ mode: 'vm' as const, namespaceId: 'ns-1' }));
  const placement: LoginPlacement = { resolve, spawn, forwardLogin };
  const adapter = createCodexAdapter({
    machine: 'local', accounts: accounts(), cli: { command: 'fake-codex' }, placement: () => placement,
  });
  return { adapter, placement, spawn, release, forwardLogin, resolve, proc, exited };
}

const account = { machine: 'local', type: 'codex', accountId: 'acc' };

it('Codex 不允许把本机目录挂入虚拟机或由本机使用隔离目录', async () => {
  const { adapter } = codexHarness();
  await expect(adapter.site('acc', 'host')).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
  dir = base;
  await expect(adapter.site('acc', 'sandbox')).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
});

it('Codex login 成功后随进程退出释放回环转发句柄', async () => {
  const h = codexHarness();
  const controller = new AbortController();
  const result = await h.adapter.login!('acc', { mode: 'chatgpt', signal: controller.signal });
  expect(result).toBe(h.proc);
  expect(h.resolve).toHaveBeenCalledWith(account);
  expect(h.forwardLogin).toHaveBeenCalledWith(account, 1455);
  expect(h.spawn).toHaveBeenCalledWith(account, 'codex',
    ['-c', 'cli_auth_credentials_store="file"', 'app-server', '--listen', 'stdio://'],
    expect.objectContaining({ signal: controller.signal, env: expect.objectContaining({ CODEX_HOME: '/home/engine/.codex-accounts/acc' }) }));
  expect(h.release).not.toHaveBeenCalled();
  h.exited.resolve({ code: 0, signal: null });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(h.release).toHaveBeenCalledTimes(1);
});

it('Codex login 默认使用 chatgpt，并释放异常退出进程的句柄', async () => {
  const h = codexHarness();
  expect(await h.adapter.login!('acc')).toBe(h.proc);
  expect(h.spawn.mock.calls[0][2]).toEqual([
    '-c', 'cli_auth_credentials_store="file"', 'app-server', '--listen', 'stdio://',
  ]);
  h.exited.reject(new Error('进程异常退出'));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(h.forwardLogin).toHaveBeenCalledTimes(1);
  expect(h.release).toHaveBeenCalledTimes(1);
});

it('Codex login 取消时等待释放句柄并透传取消错误', async () => {
  const h = codexHarness();
  const controller = new AbortController();
  h.spawn.mockImplementationOnce(async (_account, _command, _args, o) => {
    expect(o?.signal).toBe(controller.signal);
    controller.abort();
    throw new Error('登录已取消');
  });
  await expect(h.adapter.login!('acc', { mode: 'chatgpt', signal: controller.signal }))
    .rejects.toThrow('登录已取消');
  expect(h.forwardLogin).toHaveBeenCalledWith(account, 1455);
  expect(h.release).toHaveBeenCalledTimes(1);
});

it('Codex login 启动失败时等待释放句柄并透传失败', async () => {
  const h = codexHarness();
  h.spawn.mockRejectedValueOnce(new Error('启动失败'));
  await expect(h.adapter.login!('acc', { mode: 'chatgpt' })).rejects.toThrow('启动失败');
  expect(h.forwardLogin).toHaveBeenCalledWith(account, 1455);
  expect(h.release).toHaveBeenCalledTimes(1);
});

it('Codex login 透传非 chatgpt 方式且不申请回环转发', async () => {
  for (const [mode, extra] of [
    ['apiKey', ['login', '--with-api-key']],
    ['deviceAuth', ['login', '--device-auth']],
  ] as const) {
    const h = codexHarness();
    expect(await h.adapter.login!('acc', { mode })).toBe(h.proc);
    expect(h.spawn.mock.calls[0][2]).toEqual(['-c', 'cli_auth_credentials_store="file"', ...extra]);
    expect(h.forwardLogin).not.toHaveBeenCalled();
    h.exited.resolve({ code: 0, signal: null });
  }
});

it('Codex login 对未知方式和缺少 Placement 报 UNSUPPORTED', async () => {
  const h = codexHarness();
  await expect(h.adapter.login!('acc', { mode: 'bogus' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(h.resolve).not.toHaveBeenCalled();
  expect(h.spawn).not.toHaveBeenCalled();
  const noPlacement = createCodexAdapter({
    machine: 'local', accounts: accounts(), cli: { command: 'fake-codex' },
  });
  await expect(noPlacement.login!('acc', { mode: 'chatgpt' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(h.spawn).not.toHaveBeenCalled();
});

it('Codex/Agy VM 登录子进程环境只带账号 site.env/unset，不带宿主代理与身份变量', async () => {
  vi.stubEnv('HTTPS_PROXY', 'http://host-proxy:7890');
  vi.stubEnv('HTTP_PROXY', 'http://host-proxy:7891');
  vi.stubEnv('GH_TOKEN', 'host-gh');
  vi.stubEnv('GITHUB_TOKEN', 'host-gh2');
  const home = path.join(base, 'real-home');
  const isolated = path.join(home, 'engine-isolated', 'accounts', 'agy', 'acc');
  await mkdir(isolated, { recursive: true });
  vi.stubEnv('COSYEE_HOME', home);
  vi.stubEnv('COSYEE_AGENT_TOKEN', 'host-token');
  try {
    const h = codexHarness();
    await h.adapter.login!('acc', { mode: 'apiKey' });
    const codexEnv = h.spawn.mock.calls[0]![3]!.env!;
    for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'GH_TOKEN', 'GITHUB_TOKEN', 'COSYEE_HOME', 'COSYEE_AGENT_TOKEN'])
      expect(Object.hasOwn(codexEnv, key), key).toBe(false);
    expect(codexEnv.CODEX_HOME).toBe('/home/engine/.codex-accounts/acc');
    h.exited.resolve({ code: 0, signal: null });

    const agyIn = (d: string) => createAgyAdapter({
      machine: 'local', accounts: { ...accounts(), accountFor: () => ({ dir: d }) },
      cli: { command: 'fake-agy' }, placement: () => h.placement,
    });
    // 本机登录的账号目录不能带进虚拟机
    await expect(agyIn(dir).login!('acc')).rejects.toThrow();
    expect(h.spawn).toHaveBeenCalledTimes(1);
    await agyIn(isolated).login!('acc');
    const agyEnv = h.spawn.mock.calls[1]![3]!.env!;
    for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'GH_TOKEN', 'GITHUB_TOKEN', 'COSYEE_HOME', 'COSYEE_AGENT_TOKEN'])
      expect(Object.hasOwn(agyEnv, key), key).toBe(false);
    expect(agyEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');
    expect(agyEnv.SSH_CONNECTION).toEqual(expect.any(String));
  } finally {
    vi.unstubAllEnvs();
  }
});

it('Agy login 复用 spawnLogin 的 agy 模式，能力与实现一致', async () => {
  const h = codexHarness();
  const resolve = vi.fn(() => ({ mode: 'host' as const }));
  const placement: LoginPlacement = { resolve, spawn: h.spawn, forwardLogin: h.forwardLogin };
  const agy = createAgyAdapter({
    machine: 'local', accounts: accounts(), cli: { command: 'fake-agy' }, placement: () => placement,
  });
  expect(Object.hasOwn(agy, 'login')).toBe(true);
  expect(typeof agy.login).toBe('function');
  expect(typeof agy.spawnLogin).toBe('function');
  expect(agy.capabilities.some(c => c.id === 'login')).toBe(true);
  expect(agy.capabilities.some(c => c.id === 'rewind')).toBe(false);
  expect(await agy.login!('acc')).toBe(h.proc);
  expect(h.spawn).toHaveBeenCalledWith(
    { machine: 'local', type: 'agy', accountId: 'acc' }, 'fake-agy',
    expect.arrayContaining(['acp', '--login', '--gemini-dir', '--app-data-dir']),
    expect.objectContaining({ env: expect.objectContaining({ SSH_CONNECTION: expect.any(String) }) }));
  h.exited.resolve({ code: 0, signal: null });

  const before = resolve.mock.calls.length;
  await expect(agy.login!('acc', { mode: 'bogus' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(resolve.mock.calls.length).toBe(before);
  const noPlacement = createAgyAdapter({ machine: 'local', accounts: accounts(), cli: { command: 'fake-agy' } });
  await expect(noPlacement.login!('acc')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
});
