import path from 'node:path';
import { DIRECT_NAMESPACE_ID, MAIN_ENGINE_IDS, isMainEngineId, supportsVm } from '@cosyee/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { createRouteResolver } from '../../accounts/route.js';
import type { TopologyService } from '../../egress/topology.js';
import type { VmLifecycle } from '../../vm/lifecycle.js';
import type { AccountGate, GuestInstall, VmHost } from '../contract.js';
import { checkInstall } from '../../vm/install.js';

const created: { name: string; disk: string }[] = [];
const bridgeOpts: { guestInstall(type: string): Promise<GuestInstall> }[] = [];
vi.mock('../../vm/vm.js', async importOriginal => {
  const real = await importOriginal<typeof import('../../vm/vm.js')>();
  return { ...real, createVmHost: (options: { name: string; disk: string }) => {
    const vm = real.createVmHost(options);
    created.push(options);
    return vm;
  } };
});
vi.mock('../../vm/runtimeBridge.js', async importOriginal => {
  const real = await importOriginal<typeof import('../../vm/runtimeBridge.js')>();
  return { ...real, vmRuntimeBridge: (...args: Parameters<typeof real.vmRuntimeBridge>) => {
    bridgeOpts.push(args[2]);
    return real.vmRuntimeBridge(...args);
  } };
});
const { accountVmIO, CLAUDE_GUEST_INSTALL, placementVm, virtualPlacement } = await import('./virtualPlacement.js');

afterEach(() => { vi.unstubAllEnvs(); created.length = 0; bridgeOpts.length = 0; });

it('三类后台装配按账号类型转发，和 Codex、签到共用运行状态', async () => {
  let running = false;
  const onStatus = vi.fn(() => vi.fn());
  const vmFetch = vi.fn(async () => new Response(null));
  const vmProbe = vi.fn(async () => { throw Error('模拟结束'); });
  const io = accountVmIO({ status: () => ({ kind: 'wsl2', state: running ? 'running' : 'stopped' }), onStatus }, () => ({ vmFetch, vmProbe }));
  for (running of [false, true, false]) {
    expect(io.vmRunning({ machine: 'local', type: 'claude', accountId: 'one' })).toBe(running);
    for (const service of [io.codex, io.pi, io.dsh, io.checkin, io.codebuddy]) expect(service.vmRunning('one')).toBe(running);
  }
  const notify = vi.fn();
  io.checkin.onVmChange(notify);
  expect(onStatus).toHaveBeenCalledWith(notify);
  running = true;
  const signal = new AbortController().signal;
  for (const [service, type] of [[io.pi, 'pi'], [io.dsh, 'dsh']] as const) {
    await service.vmFetch('one', 'test', { signal });
    expect(vmFetch).toHaveBeenLastCalledWith({ machine: 'local', type, accountId: 'one' }, 'test', { signal });
  }
  expect(io.checkin).not.toHaveProperty('vmFetch');
  for (const op of ['identity', 'checkin']) {
    await expect(io.codeBuddyProbe('two', '/usr/local/bin/node', ['-e', op], signal)).rejects.toThrow('模拟结束');
    expect(vmProbe).toHaveBeenLastCalledWith({ machine: 'local', type: 'codebuddy', accountId: 'two' }, '/usr/local/bin/node', ['-e', op], signal);
  }
});

it('后台只读账号绑定机状态，同名跨引擎隔离，未绑定不借默认机也不启动', () => {
  const start = vi.fn(), acquire = vi.fn();
  const vm = (state: 'running' | 'stopped') => ({ status: () => ({ kind: 'wsl2', state }), start, acquire } as unknown as VmLifecycle);
  const active = vm('running'), stopped = vm('stopped');
  const bindings = new Map([['pi:a', active], ['pi:b', stopped], ['dsh:a', stopped], ['codebuddy:a', active],
    ['codex:a', stopped], ['agy:a', active], ['claude:a', stopped]]);
  const io = accountVmIO(active, () => { throw Error('状态检查不应发请求'); }, ref => {
    expect(ref.machine).toBe('local');
    return bindings.get(`${ref.type}:${ref.accountId}`);
  });
  expect(io.pi.vmRunning('a')).toBe(true);
  expect(io.pi.vmRunning('b')).toBe(false);
  expect(io.dsh.vmRunning('a')).toBe(false);
  expect(io.codex.vmRunning('a')).toBe(false);
  expect(io.codebuddy.vmRunning('a')).toBe(true);
  expect(io.checkin.vmRunning('a')).toBe(true);
  expect(io.vmRunning({ machine: 'local', type: 'agy', accountId: 'a' })).toBe(true);
  expect(io.vmRunning({ machine: 'local', type: 'claude', accountId: 'a' })).toBe(false);
  bindings.delete('codebuddy:a');
  expect(io.checkin.vmRunning('a')).toBe(false);
  expect(io.codebuddy.vmRunning('a')).toBe(false);
  expect(start).not.toHaveBeenCalled();
  expect(acquire).not.toHaveBeenCalled();
});

it('默认用固定名，设了 COSYEE_ENGINE_VM_NAME 就换名和磁盘目录', () => {
  vi.stubEnv('COSYEE_ENGINE_VM_NAME', '');
  placementVm('/h');
  vi.stubEnv('COSYEE_ENGINE_VM_NAME', 'cosyee-engine-test-next');
  placementVm('/h');
  expect(created).toEqual([
    { name: 'cosyee-engine-v2', disk: path.join('/h', 'cosyee-engine-v2') },
    { name: 'cosyee-engine-test-next', disk: path.join('/h', 'cosyee-engine-test-next') },
  ]);
});

it.each(['Ubuntu-22.04', 'cosyee-engine-test-../x', 'cosyee-engine-other'])('拒绝不是引擎专用的名字：%s', name => {
  vi.stubEnv('COSYEE_ENGINE_VM_NAME', name);
  expect(() => placementVm('/h')).toThrow('仅允许专用引擎发行版');
});

it('Claude 安装描述正确，Codex 和 Pi 安装描述不变', async () => {
  const expectedSha512 = Buffer.from(
    'J15D4dJr5UXTR8/wfz6nZYPaxizPnRlVGAeWnGrAhjxUjOzpt8tLeK41AXpTbH5XkxzvdhqcpxskewfLPh9kwg==',
    'base64',
  ).toString('hex');
  const topology = {
    lifecycle: { acquire: async () => ({ release() {} }) },
    bindings: { namespaceOf: () => null, info: () => ({ mode: 'proxy', state: 'ok' }), onChange: () => () => {} },
    network: { ensure: async () => ({ netns: '/run/netns/t' }), state: () => 'ok', onState: () => () => {} },
  } as unknown as TopologyService;
  const route = createRouteResolver({ placeOf: () => 'vm', bindings: topology.bindings });
  const result = virtualPlacement({} as VmHost, topology, {} as AccountGate, { codex: '0.179.0', pi: '1.11.0' }, topology.lifecycle as VmLifecycle, route);

  expect(result.claudeGuest).toEqual(CLAUDE_GUEST_INSTALL);
  expect(result.claudeGuest).toEqual({
    kind: 'archive',
    url: 'https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.357.tgz',
    sha512: expectedSha512,
    version: '2.1.357',
    bin: 'claude',
  });
  expect(() => checkInstall(result.claudeGuest)).not.toThrow();

  // 安装目录键是 sha256(JSON.stringify(spec))，Codex 与 Pi 的键顺序和值都不能变。
  expect(JSON.stringify(result.codexGuest)).toBe(
    JSON.stringify({ kind: 'npm', package: '@openai/codex', bin: 'codex', version: '0.179.0' }),
  );
  expect(JSON.stringify(await result.piGuest())).toBe(
    JSON.stringify({ kind: 'npm', package: '@earendil-works/pi-coding-agent', bin: 'pi', version: '1.11.0' }),
  );

  expect(result.agyGuest).toMatchObject({ version: '1.6.4', bin: 'agy', member: 'antigravity' });
  expect(result.kiroGuest).toMatchObject({ version: '3.14.0', bin: 'kiro-cli', preunpack: 'kiro-runtime' });

  expect(result.codebuddyGuest).toEqual({ kind: 'npm', package: '@tencent-ai/codebuddy-code', bin: 'codebuddy', version: '2.191.3' });
  checkInstall(result.codebuddyGuest);
  expect(await bridgeOpts[0].guestInstall('codebuddy')).toBe(result.codebuddyGuest);
  expect(bridgeOpts).toHaveLength(1);
  expect(await bridgeOpts[0].guestInstall('agy')).toBe(result.agyGuest);
  expect(await bridgeOpts[0].guestInstall('kirocli')).toBe(result.kiroGuest);
  expect(await bridgeOpts[0].guestInstall('claude')).toEqual(result.claudeGuest);
  expect(await bridgeOpts[0].guestInstall('codex')).toEqual(result.codexGuest);
  expect(await bridgeOpts[0].guestInstall('pi')).toEqual(await result.piGuest());
  const dsh = await bridgeOpts[0].guestInstall('dsh');
  expect(dsh).toEqual({ kind: 'npm', package: '@deepseek-ai/dsh', bin: 'dsh', version: '0.3.0-rc.3', node: '^24.22.3 || >=26.13.1' });
  expect(dsh).toBe(result.dshGuest);
  checkInstall(dsh);
  await expect(bridgeOpts[0].guestInstall('unknown')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
});

function bindings(bound: Record<string, string>, places?: Record<string, 'host' | 'vm' | null>) {
  const topology = {
    lifecycle: { acquire: async () => ({ release() {} }) },
    bindings: {
      namespaceOf: (ref: { type: string }) => bound[ref.type] ?? null,
      info: () => ({ mode: 'direct', placement: 'vm', state: 'fault' }), onChange: () => () => {},
    },
    network: {},
  } as unknown as TopologyService;
  const vm = { paths: {}, onState: vi.fn(() => () => {}) } as unknown as VmHost;
  const route = createRouteResolver({
    placeOf: ref => places ? (places[ref.type] ?? null) : (isMainEngineId(ref.type) && !supportsVm(ref.type) ? 'host' : 'vm'),
    bindings: topology.bindings,
    nodeIdOfNamespace: id => id === 'ns1' ? 'node1' : null,
  });
  const { routing } = virtualPlacement(vm, topology, {} as AccountGate, { codex: '1.2.3', pi: '4.5.6' }, topology.lifecycle as VmLifecycle, route);
  return (type: string) => {
    const ref = { machine: 'local', type, accountId: 'a' };
    return [routing.bindings.namespaceOf(ref), routing.bindings.info(ref)];
  };
}
const blocked = ['', { mode: 'proxy', state: 'blocked', reason: '请先为账号选择网络', need: 'network' }];
const hostOk = [null, { mode: 'direct', placement: 'host', label: '直连', state: 'ok' }];

const hostOnly = MAIN_ENGINE_IDS.filter(type => !supportsVm(type));
const dual = MAIN_ENGINE_IDS.filter(supportsVm);

it('虚拟机账号没配置网络时阻断，仅本机引擎始终走本机直连', () => {
  const at = bindings({});
  for (const type of dual) expect(at(type)).toEqual(blocked);
  expect(at('unknown')[1]).toMatchObject({ state: 'blocked', reason: '未登记的引擎类型' });
  for (const type of hostOnly) expect(at(type)).toEqual(hostOk);
});

it('仅本机引擎在本机运行，其余类型的直连仍在虚拟机', () => {
  const at = bindings(Object.fromEntries(['claude', 'agy', 'kirocli', 'codex', 'pi', 'codebuddy', 'dsh', 'unknown'].map(t => [t, DIRECT_NAMESPACE_ID])));
  for (const type of hostOnly) {
    // 虚拟机直连的故障状态不影响在本机运行的账号。
    expect(at(type)).toEqual(hostOk);
  }
  expect(at('unknown')[1]).toMatchObject({ state: 'blocked', reason: '未登记的引擎类型' });
  for (const type of dual) {
    expect(at(type)).toEqual([DIRECT_NAMESPACE_ID, { mode: 'direct', placement: 'vm', state: 'fault' }]);
  }
});

it('配置文件被手工改成 vm 时，仅本机引擎按 RouteResolver 拒绝', () => {
  const at = bindings({ codex: 'ns1', pi: 'ns1', codebuddy: 'ns1', dsh: 'ns1' }, { codex: 'vm', pi: 'vm', codebuddy: 'vm', dsh: 'vm' });
  for (const type of ['codex', 'pi', 'codebuddy', 'dsh'] as const) {
    if (supportsVm(type)) { expect(at(type)[0]).toBe('ns1'); continue; }
    expect(at(type)[0]).toBe('');
    expect(at(type)[1]).toMatchObject({ mode: 'proxy', state: 'blocked' });
  }
});
