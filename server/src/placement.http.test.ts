import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { runInNewContext } from 'node:vm';
import { MAIN_ENGINES, MAIN_ENGINE_IDS } from '@cosyee/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BrowserFacade } from './browser/facade.js';
import { ChromeProcess } from './browser/chrome.js';
import { BrowserManager } from './browser/manager.js';
import { VmBrowserEntry } from './browser/vm/entry.js';
import type { VmHost } from './engine/contract.js';
import { bootFeatures, featureApi } from './features.js';
import type { StateStore } from './workspaces.js';
import { createBrowserGate } from './hostGate.js';
import { createHandler, type HttpDeps } from './http.js';
import { createVmLifecycle } from './vm/lifecycle.js';

let root: string;
const cleanup: Array<() => unknown> = [];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cosyee-place-http-'));
  vi.stubEnv('COSYEE_HOME', root);
});
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (root.startsWith(join(tmpdir(), 'cosyee-place-http-'))) rmSync(root, { recursive: true, force: true });
});

type Dispatch = (req: IncomingMessage, res: ServerResponse) => void;
function request(dispatch: Dispatch, method: string, url: string, hint?: string, agentToken?: string) {
  const stream = new PassThrough();
  const req = Object.assign(stream, { method, url, headers: { host: '127.0.0.1:12345', 'x-cosyee-browser-profile': hint, 'x-cosyee-agent-token': agentToken } });
  let status: number;
  const result = new Promise<{ status: number; body: unknown }>(resolve => {
    const res = { req, writeHead(code: number) { status = code; }, end(data: string) { resolve({ status, body: JSON.parse(data) }); } };
    dispatch(req as unknown as IncomingMessage, res as unknown as ServerResponse);
  });
  return (body?: unknown) => { stream.end(JSON.stringify(body)); return result; };
}

it('虚拟机命令行读、安装、取消只允许界面会话和已开放引擎', async () => {
  const cliManager = { status: vi.fn(async () => ({ state: 'missing' })), start: vi.fn(async () => {}), cancel: vi.fn() };
  const handler = createHandler({ port: () => 12345, cliManager, agentToken: 'agent-token' } as unknown as HttpDeps);
  for (const method of ['GET', 'POST', 'DELETE']) {
    const url = '/api/vm-cli?type=claude';
    expect(await request(handler, method, url, undefined, 'agent-token')()).toMatchObject({ status: 403 });
    for (const type of [...MAIN_ENGINE_IDS.filter((id) => !MAIN_ENGINES[id].vm), 'nope']) {
      expect(await request(handler, method, `/api/vm-cli?type=${type}`)()).toMatchObject({ status: 400 });
    }
    expect(await request(handler, method, url)()).toMatchObject({ status: 200, body: { state: 'missing' } });
  }
  expect(cliManager.start).toHaveBeenCalledOnce();
  expect(cliManager.cancel).toHaveBeenCalledOnce();
});

it('观测设置只由界面修改，旧用量变量只提醒，环境和启动参数均可锁定', async () => {
  const store = { state: {}, save: vi.fn(), idle: async () => {} } as unknown as StateStore;
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const settings = bootFeatures(store, {}, { COSYEE_USAGE_V2: '0' });
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('COSYEE_USAGE_V2'));
  const handler = createHandler({ port: () => 12345, features: featureApi(store, settings), agentToken: 'agent-token' } as unknown as HttpDeps);
  const update = { id: 'observability', enabled: true };
  const off = { active: false, saved: false, locked: false };
  expect(await request(handler, 'GET', '/api/features')()).toEqual({ status: 200, body: { features: { observability: off } } });
  for (const method of ['GET', 'PUT']) for (const token of ['agent-token', 'invalid']) {
    expect(await request(handler, method, '/api/features', undefined, token)(update)).toMatchObject({ status: 403 });
  }
  for (const body of [{ ...update, enabled: 1 }, { ...update, id: 'constructor' }, { ...update, active: true }]) {
    expect(await request(handler, 'PUT', '/api/features')(body)).toMatchObject({ status: 400 });
  }
  expect(await request(handler, 'PUT', '/api/features')(update)).toEqual({ status: 200, body: { features: { observability: { ...off, saved: true } } } });
  expect(bootFeatures(store, {}, {}).features.observability.active).toBe(true);
  for (const locked of [bootFeatures(store, {}, { COSYEE_OBSERVABILITY: '0' }), bootFeatures(store, { observability: false }, {})]) {
    expect(locked.features.observability).toEqual({ active: false, saved: true, locked: true });
    await expect(featureApi(store, locked)(update)).rejects.toMatchObject({ status: 409 });
  }
});

it('网络配置不可读时拓扑返回 503，浏览器新标签请求给出恢复原因', async () => {
  const reason = '虚拟机与网络配置读不出，请从备份恢复 network-topology.json 后重启';
  const browser = new BrowserManager({ install: { binPath: () => null } as never, dataDir: () => root, headless: true, profileBlocked: createBrowserGate(undefined, reason) });
  cleanup.push(() => browser.close());
  const handler = createHandler({ port: () => 12345, browser } as HttpDeps);
  expect(await request(handler, 'GET', '/api/engine/topology')()).toMatchObject({ status: 503 });
  expect(await request(handler, 'POST', '/api/browser/tab')({ action: 'new' })).toEqual({ status: 409, body: { error: reason } });
});

function policyFixture() {
  const initial = { idleMinutes: 30, resident: false };
  let saved = initial;
  const read = vi.fn(async () => saved);
  const write = vi.fn(async (policy: typeof initial) => { saved = policy; });
  const vm = { status: async () => ({ kind: 'wsl2', state: 'running' }), onState: () => () => {}, ensure: async () => {}, drain: async () => {}, stop: async () => {} } as unknown as VmHost;
  const vmPolicy = createVmLifecycle({ vm, initialPolicy: initial, policyStore: { read, write } });
  cleanup.push(() => vmPolicy.shutdown());
  const handler = createHandler({ port: () => 12345, vmPolicy, agentToken: 'agent-token' } as unknown as HttpDeps);
  return { handler, read, write, vmPolicy, get: () => request(handler, 'GET', '/api/vm-policy')(), put: (body: unknown) => request(handler, 'PUT', '/api/vm-policy')(body) };
}

it('策略 GET / PUT 返回实际占用和两端边界值，非法输入不落盘', async () => {
  const { write, get, put, vmPolicy } = policyFixture();
  expect(await get()).toEqual({ status: 200, body: { idleMinutes: 30, resident: false, activeUses: 0 } });
  const lease = await vmPolicy.acquire({ kind: 'session', id: 's' }, { start: true });
  try {
    for (const policy of [{ idleMinutes: 1, resident: true }, { idleMinutes: 1440, resident: false }]) {
      const expected = { status: 200, body: { ...policy, activeUses: 1 } };
      expect(await put(policy)).toEqual(expected);
      expect(await get()).toEqual(expected);
      expect(write).toHaveBeenLastCalledWith(policy);
    }
    for (const bad of [{ resident: 1 }, { resident: 'false' }, { extra: true },
      ...[0, 1441, 1.5, '2', null].map(idleMinutes => ({ idleMinutes }))]) {
      expect(await put({ idleMinutes: 2, resident: false, ...bad })).toMatchObject({ status: 400, body: { error: expect.any(String) } });
    }
    expect(write).toHaveBeenCalledTimes(2);
  } finally { lease.release(); }
});

it.each(['agent-token', '伪造'])('代理令牌（%s）不能读写策略', async token => {
  const { handler, write } = policyFixture();
  for (const method of ['GET', 'PUT']) {
    expect(await request(handler, method, '/api/vm-policy', undefined, token)({ idleMinutes: 5, resident: true }))
      .toMatchObject({ status: 403, body: { error: '虚拟机策略仅限界面会话' } });
  }
  expect(write).not.toHaveBeenCalled();
});

it('策略读取失败返回安全的 503，拒绝保存，重新读取成功后可以保存', async () => {
  const { read, write, get, put } = policyFixture();
  const next = { idleMinutes: 22, resident: true };
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  await get();
  read.mockRejectedValueOnce(Error('EACCES /private/test'));
  const failed = await get();
  expect(failed).toMatchObject({ status: 503, body: { error: expect.stringContaining('无法读取虚拟机策略') } });
  expect(JSON.stringify(failed)).not.toContain('/private');
  expect(await put(next)).toEqual(failed);
  expect(write).not.toHaveBeenCalled();
  expect(log).toHaveBeenCalled();
  expect(await get()).toMatchObject({ status: 200, body: { idleMinutes: 30 } });
  expect(await put(next)).toMatchObject({ status: 200, body: next });
});

it('策略持久化失败后 GET 仍是旧值，可重试', async () => {
  const { write, get, put } = policyFixture();
  const old = await get();
  const next = { resident: true, idleMinutes: 50 };
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const cause = Error('disk full /private/test/engine-vm.json');
  write.mockRejectedValueOnce(cause);
  const failed = await put(next);
  expect(failed).toEqual({ status: 500, body: { error: '虚拟机策略操作失败' } });
  expect(JSON.stringify(failed)).not.toContain('/private');
  expect(log).toHaveBeenCalledWith(expect.any(String), cause);
  expect(await get()).toEqual(old);
  expect(await put(next)).toEqual({ status: 200, body: { ...next, activeUses: 0 } });
});

// 入口闭包没有独立导出。只执行生产请求回调和 getter，不执行外围服务初始化或监听。
function browserDispatch(browser: BrowserManager, vmBrowser: VmBrowserEntry): Dispatch {
  const source = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
  const storage = source.match(/const browserRequest = new AsyncLocalStorage<.*?>\(\);/)![0];
  const getter = source.match(/get vmBrowser\(\) \{[^}]+\}/)![0];
  const callback = source.match(/const server = http\.createServer\(([\s\S]+?\n  \})\);/)![1];
  const script = `${storage}\nconst handler = createHandler({ port: () => 12345, browser, ${getter} });\n(${callback})`;
  return runInNewContext(stripTypeScriptTypes(script), { AsyncLocalStorage, createHandler, browser, vmBrowser, closingAccounts: false });
}

function browserFixture() {
  const egress = { namespaceOf: (id: string) => id === guest ? 'node' : null, onChange: () => () => {},
    info: () => ({ mode: 'proxy', state: 'ok' } as const) };
  const browser = new BrowserManager({ install: { binPath: () => null } as never, dataDir: () => root, headless: true, profileBlocked: createBrowserGate(egress) });
  cleanup.push(() => browser.close());
  const guest: string = browser.createProfile('guest').id;
  const chrome = vi.spyOn(ChromeProcess.prototype, 'ensure').mockRejectedValue(Error('unexpected Chrome'));
  const local = vi.spyOn(browser.session('default'), 'open').mockResolvedValue({ url: 'local', title: '' });
  const entry = new VmBrowserEntry(browser);
  const remote = vi.fn(async (id: string) => ({ list: () => ({ tabs: [{ targetId: id }] }), operate: vi.fn(), release: vi.fn() }));
  const facade = new BrowserFacade({ local: browser, vm: { open: remote, onChange: () => () => {} } as never, egress, requireVm: true });
  Object.assign(entry, { services: { browserEgress: egress }, facade });
  cleanup.push(() => entry.close());
  const dispatch = browserDispatch(browser, entry);
  const begin = (hint?: string) => {
    const finish = request(dispatch, 'POST', '/api/browser/open', hint);
    return (profile: string) => finish({ profile, url: 'https://example.invalid/' });
  };
  return { browser, guest, chrome, local, remote, begin };
}

it('缺失或伪造本机身份提示都不能在本机打开绑节点身份', async () => {
  const { guest, chrome, local, remote, begin } = browserFixture();
  for (const hint of [undefined, 'default']) expect(await begin(hint)(guest)).toMatchObject({ status: 409 });
  expect(await begin(guest)('default')).toMatchObject({ status: 403 });
  expect(chrome).not.toHaveBeenCalled();
  expect(local).not.toHaveBeenCalled();
  expect(remote).not.toHaveBeenCalled();
});

it('已删除身份不回落到默认浏览器，也不进入虚拟机', async () => {
  const { browser, local, remote, chrome, begin } = browserFixture();
  const id = browser.createProfile('removed').id;
  await browser.deleteProfile(id);
  expect(await begin(id)(id)).toMatchObject({ status: 404 });
  expect(local).not.toHaveBeenCalled();
  expect(chrome).not.toHaveBeenCalled();
  expect(remote).not.toHaveBeenCalled();
});

it('并发请求交错读取正文后仍按各自身份打开', async () => {
  const { guest, local, remote, chrome, begin } = browserFixture();
  const vm = begin(guest);
  const host = begin('default');
  expect(await Promise.all([host('default'), vm(guest)])).toEqual([
    { status: 200, body: { url: 'local', title: '' } }, { status: 200, body: { targetId: guest, url: 'https://example.invalid/', title: '' } },
  ]);
  expect(local).toHaveBeenCalledOnce();
  expect(remote).toHaveBeenCalledOnce();
  expect(chrome).not.toHaveBeenCalled();
});
