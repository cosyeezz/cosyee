import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DIRECT_NAMESPACE_ID, MAIN_ENGINES, type AccountRef } from '@cosyee/shared';
import { AccountDatabase } from '../../accounts/database.js';
import { accountPlacesSource } from '../../accounts/place-backfill.js';
import { isolatedAccountsRoot } from '../../accounts/isolated.js';
import { createRouteResolver } from '../../accounts/route.js';
import { createVmLifecycle } from '../../vm/lifecycle.js';
import { createVmHost } from '../../vm/vm.js';
import type { EngineDriver, VmHost } from '../contract.js';
import { RuntimeGate } from '../runtime/gate.js';
import { createAppTools } from './appTools.js';
import { createLocalDualRuntime, type LocalDualOptions } from './assemble.js';
import { createDelegateBackends } from './delegateBackend.js';
import { openProcessPlacement, VM_SETTING } from './processPlacement.js';
import * as virtual from './virtualPlacement.js';

let root: string;
let db: AccountDatabase;
const cleanup: Array<() => unknown> = [];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cosyee-dual-placement-'));
  vi.stubEnv('COSYEE_HOME', root);
  db = new AccountDatabase({ file: ':memory:' });
  db.setNodeBindingCheck(() => 'node');
});
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  db.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (root.startsWith(join(tmpdir(), 'cosyee-dual-placement-'))) rmSync(root, { recursive: true, force: true });
});

const types = ['claude', 'codex', 'agy', 'pi', 'kirocli', 'codebuddy', 'dsh'] as const;

function add(type: typeof types[number], place: 'host' | 'vm' | null): AccountRef {
  const id = type + (place ?? 'unset');
  const dir = join(place === 'vm' ? isolatedAccountsRoot(type) : root, id);
  mkdirSync(dir, { recursive: true });
  db.write([{ op: 'add', family: type === 'kirocli' ? 'claude' : type, account: { id, dir, label: id, createdAt: 1,
      ...(type === 'codebuddy' && { source: 'browser' as const }),
      ...(type === 'pi' && { provider: 'openai', authType: 'apiKey' as const }) },
    ...(type === 'kirocli' ? { api: { kind: 'kiro' as const } } : {}), ...(place && { place }), ...(place === 'vm' && { vmId: 'legacy' }) }]);
  return { machine: 'local', type, accountId: id };
}
const info = (ref: AccountRef) => ({ ref, label: ref.accountId, groupLabel: ref.type, state: 'ready' as const, isDefault: false });
function driver(side: string) {
  return {
    quota: vi.fn(async () => [{ id: 'session', label: side, usedPercent: 42 }]),
    models: vi.fn(async () => [{ id: side, label: side }]), release: vi.fn(), dispose: vi.fn(),
  };
}
function assemble(routing: LocalDualOptions['routing'], mixed = false) {
  const watch = () => () => {};
  const inert = async () => { throw Error('未注入假驱动'); };
  const runtime = createLocalDualRuntime({ routing, createAppTools, database: join(root, 'engine.sqlite'),
    accounts: {}, codexAccounts: {}, installed: () => ({ available: true }),
    ...(mixed && { agy: { accounts: {}, watch }, codebuddy: { accounts: {}, watch }, dsh: { accounts: {}, watch }, kirocli: { listKiroAccounts: () => [], watch },
      piAdapter: { type: 'pi', label: 'Pi', icon: 'pi', history: 'native', capabilities: [],
        site: inert, createDriver: inert, guestInstall: inert } }),
  } as unknown as LocalDualOptions);
  cleanup.push(() => runtime.dispose());
  return runtime.registry;
}

it('同一装配内七种引擎各自混跑，留空拒绝，停虚拟机后本机驱动继续工作', async () => {
  const pairs = types.map(type => ({ type, host: add(type, 'host'), vm: add(type, 'vm'), unset: add(type, null) }));
  await db.directoriesReady();
  let running = false;
  const stop = vi.fn(async () => { running = false; });
  const lifecycle = createVmLifecycle({ vm: {
    status: async () => ({ kind: 'wsl2', state: running ? 'running' : 'stopped' }), onState: () => () => {},
    ensure: async () => { running = true; }, stop, drain: async () => {},
  } as unknown as VmHost });
  cleanup.push(() => lifecycle.shutdown());
  const bindings = { namespaceOf: () => DIRECT_NAMESPACE_ID, onChange: () => () => {},
    info: () => ({ mode: 'direct', placement: 'vm', state: 'ok' } as const) };
  const sources = { ...accountPlacesSource(() => db), bindings };
  const production = createRouteResolver(sources);
  for (const { type, vm } of pairs) {
    if (!MAIN_ENGINES[type].vm) expect(() => production.routeOf(vm)).toThrow(/暂不支持/);
    else expect(production.routeOf(vm)).toEqual({ place: 'vm', vmId: 'legacy', via: 'direct' });
  }
  // 登记表里还没开放虚拟机的类型只在假驱动装配中放行，验证底层分流。
  const route = { ...production, routeOf: (ref: AccountRef) =>
    !MAIN_ENGINES[ref.type as keyof typeof MAIN_ENGINES].vm && sources.placeOf(ref) === 'vm'
      ? { place: 'vm', vmId: 'legacy', via: 'direct' } as const : production.routeOf(ref) };
  const open = vi.fn(async () => {
    const lease = await lifecycle.acquire({ kind: 'session', id: 'open' }, { start: true });
    lease.release();
    return { link: { get state() { return running ? 'open' : 'closed'; } }, close: async () => {} };
  });
  const connect = vi.fn(async (_link, _services, ref: AccountRef) => ({ driver: driver('vm:' + ref.type) }));
  const registry = assemble({ machine: 'local', gate: new RuntimeGate(), bindings, route,
    forVm: (id: string) => {
      expect(id).toBe('legacy');
      return { sandbox: { host: { open }, connect, vmUse: lifecycle,
        guestInstall: async (type: string) => ({ kind: 'npm', package: type, bin: type, version: '1.0.0' }) } };
    } } as unknown as LocalDualOptions['routing'], true);
  const locals = await Promise.all(pairs.map(async ({ type, host, vm, unset }) => {
    const { adapter } = await registry.get(type);
    const local = driver('host:' + type);
    const site = vi.spyOn(adapter, 'site').mockImplementation(async (id, where) => ({ home: where + '/' + id, env: {} } as never));
    vi.spyOn(adapter, 'guestInstall').mockResolvedValue({ kind: 'npm', package: type, bin: type, version: '1.0.0' });
    const create = vi.spyOn(adapter, 'createDriver').mockResolvedValue(local as unknown as EngineDriver);
    await expect(registry.placement.driver(unset)).rejects.toThrow('请先选择运行位置');
    const [a, b] = await Promise.all([registry.placement.driver(host), registry.placement.driver(vm)]);
    expect(site.mock.calls).toHaveLength(2);
    expect(a.account.home).toBe('host/' + host.accountId);
    expect(b.account.home).toBe('sandbox/' + vm.accountId);
    // 注册表包装 dispose 并绑定方法；核实实际调用的驱动和后续缓存身份。
    expect(await a.driver.models(a.account)).toEqual([{ id: 'host:' + type, label: 'host:' + type }]);
    expect(local.models).toHaveBeenCalledWith(a.account);
    expect(await b.driver.models(b.account)).toEqual([{ id: 'vm:' + type, label: 'vm:' + type }]);
    expect(create).toHaveBeenCalledOnce();
    return { wrapped: a.driver, local };
  }));
  expect(open).toHaveBeenCalledTimes(types.length);
  expect(connect.mock.calls.map(call => call[2].accountId).sort()).toEqual(pairs.map(p => p.vm.accountId).sort());
  await lifecycle.stop();
  expect(stop).toHaveBeenCalledOnce();
  for (const [i, { type, host, vm }] of pairs.entries()) {
    await expect(registry.placement.driver(vm, { startVm: false })).rejects.toMatchObject({ code: 'vm_not_running' });
    const current = await registry.placement.driver(host);
    expect(current.driver).toBe(locals[i]!.wrapped);
    expect(await current.driver.models(current.account)).toEqual([{ id: 'host:' + type, label: 'host:' + type }]);
    expect(locals[i]!.local.models).toHaveBeenCalledTimes(2);
  }
  expect(running).toBe(false);
});

function commandCounter() {
  const commands: string[] = [];
  const name = 'cosyee-engine-test-counter';
  const disk = join(root, name);
  const calls: string[] = [];
  const spawn = (file: string, args: string[]) => {
    const cmd = basename(file).toLowerCase();
    commands.push(cmd);
    calls.push([cmd, ...args].join(' '));
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter() });
    queueMicrotask(() => {
      if (cmd === 'powershell.exe') child.stdout.emit('data', Buffer.from(disk));
      child.emit('close', 0);
    });
    return child;
  };
  vi.spyOn(virtual, 'placementVm').mockImplementation(() => createVmHost({ name, disk, spawn: spawn as never }, 'win32'));
  function install() {
    mkdirSync(disk);
    writeFileSync(join(disk, 'engine-owner'), name);
  }
  return { commands, calls, install };
}

it('纯本机启动、拓扑推送、账号列表、额度、委派目录、退出均不执行命令；虚拟机对照能计数', async () => {
  const { commands, install } = commandCounter();
  const host = add('claude', 'host');
  await db.directoriesReady();
  const rows = [info(host)];
  const push = vi.fn();
  const sources = { places: accountPlacesSource(() => db), accounts: async () => rows, push };
  const opened = await openProcessPlacement(root, VM_SETTING, sources);
  cleanup.push(() => opened.close());
  const registry = assemble(opened.routing);
  const engine = await registry.get('claude');
  const local = driver('local');
  vi.spyOn(engine.adapter, 'accounts').mockImplementation(sources.accounts);
  vi.spyOn(engine.adapter, 'site').mockResolvedValue({ home: root, env: {} } as never);
  vi.spyOn(engine.adapter, 'createDriver').mockResolvedValue(local as unknown as EngineDriver);
  vi.spyOn((await registry.get('codex')).adapter, 'accounts').mockResolvedValue([]);
  opened.topology.changed();
  await vi.waitFor(() => expect(push).toHaveBeenCalledWith(expect.objectContaining({ t: 'engine.topology',
    view: expect.objectContaining({ members: [expect.objectContaining({ label: host.accountId })] }) })));
  expect(await engine.accounts()).toEqual(rows);
  const controller = new AbortController();
  expect(await engine.quota(host, { signal: controller.signal })).toMatchObject({ account: host, windows: [{ usedPercent: 42 }] });
  expect(local.quota).toHaveBeenCalledWith(expect.anything(), { signal: controller.signal });
  controller.abort();
  await expect(engine.quota(host, { signal: controller.signal })).rejects.toThrow();
  expect(local.quota).toHaveBeenCalledOnce();
  const directory = createDelegateBackends(registry);
  try { expect((await directory.list()).map(b => b.id)).toContain('claude'); }
  finally { directory.dispose(); }
  for (const close of cleanup.splice(0).reverse()) await close();
  expect(commands).toEqual([]);

  // 模拟已安装且属于当前引擎的磁盘，由真实启动探测读两个假命令的输出。
  rows.push(info(add('claude', 'vm')));
  await db.directoriesReady();
  install();
  const control = await openProcessPlacement(root, VM_SETTING, sources);
  cleanup.push(() => control.close());
  expect(control.route.routeOf(rows[1]!.ref).place).toBe('vm');
  await vi.waitFor(() => expect(commands).toEqual(expect.arrayContaining(['powershell.exe', 'wsl.exe'])));
});

it('装过虚拟机但只有本机账号时，启动退出只查状态，不启动也不关闭虚拟机', async () => {
  const { calls, install } = commandCounter();
  install();
  const host = add('claude', 'host');
  await db.directoriesReady();
  const opened = await openProcessPlacement(root, VM_SETTING, {
    places: accountPlacesSource(() => db), accounts: async () => [info(host)],
  });
  await vi.waitFor(() => expect(calls.some(call => call.startsWith('wsl.exe'))).toBe(true));
  await opened.close();
  expect(calls.filter(call => call.startsWith('wsl.exe'))).toEqual(['wsl.exe --list --running --quiet']);
});
