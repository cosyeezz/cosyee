import path from 'node:path';
import { DIRECT_NAMESPACE_ID } from '@cosyee/shared';
import { afterEach, expect, it, vi } from 'vitest';
import type { TopologyService } from '../../egress/topology.js';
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
const { CLAUDE_GUEST_INSTALL, placementVm, virtualPlacement } = await import('./virtualPlacement.js');

afterEach(() => { vi.unstubAllEnvs(); created.length = 0; bridgeOpts.length = 0; });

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
  const result = virtualPlacement({} as VmHost, topology, {} as AccountGate, { codex: '0.179.0', pi: '1.11.0' });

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

  expect(bridgeOpts).toHaveLength(1);
  expect(await bridgeOpts[0].guestInstall('agy')).toBe(result.agyGuest);
  expect(await bridgeOpts[0].guestInstall('kirocli')).toBe(result.kiroGuest);
  expect(await bridgeOpts[0].guestInstall('claude')).toEqual(result.claudeGuest);
  expect(await bridgeOpts[0].guestInstall('codex')).toEqual(result.codexGuest);
  expect(await bridgeOpts[0].guestInstall('pi')).toEqual(await result.piGuest());
  await expect(bridgeOpts[0].guestInstall('unknown')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
});

function bindings(bound: Record<string, string>) {
  const topology = {
    lifecycle: { acquire: async () => ({ release() {} }) },
    bindings: {
      namespaceOf: (ref: { type: string }) => bound[ref.type] ?? null,
      info: () => ({ mode: 'direct', placement: 'vm', state: 'fault' }), onChange: () => () => {},
    },
    network: {},
  } as unknown as TopologyService;
  const vm = { paths: {}, onState: vi.fn(() => () => {}) } as unknown as VmHost;
  const { routing } = virtualPlacement(vm, topology, {} as AccountGate, { codex: '1.2.3', pi: '4.5.6' });
  return (type: string) => {
    const ref = { machine: 'local', type, accountId: 'a' };
    return [routing.bindings.namespaceOf(ref), routing.bindings.info(ref)];
  };
}
const blocked = ['', { mode: 'proxy', state: 'blocked', reason: '请先为账号选择网络' }];
const needDirect = ['', { mode: 'proxy', state: 'blocked', reason: '请先到「虚拟机与网络」给这个账号选择直连' }];

it('没配置网络的账号都不能启动，不会得到本机运行', () => {
  const at = bindings({});
  for (const type of ['claude', 'agy', 'kirocli', 'unknown']) expect(at(type)).toEqual(blocked);
  for (const type of ['codex', 'pi', 'codebuddy', 'dsh']) expect(at(type)).toEqual(needDirect);
});

it('四类本机引擎（codex/pi/codebuddy/dsh）选直连后在本机运行，其余类型的直连仍在虚拟机', () => {
  const at = bindings(Object.fromEntries(['claude', 'agy', 'kirocli', 'codex', 'pi', 'codebuddy', 'dsh', 'unknown'].map(t => [t, DIRECT_NAMESPACE_ID])));
  for (const type of ['codex', 'pi', 'codebuddy', 'dsh']) {
    // 虚拟机直连的故障状态不影响在本机运行的账号。
    expect(at(type)).toEqual([null, { mode: 'direct', placement: 'host', label: '直连', state: 'ok' }]);
  }
  for (const type of ['claude', 'agy', 'kirocli', 'unknown']) {
    expect(at(type)).toEqual([DIRECT_NAMESPACE_ID, { mode: 'direct', placement: 'vm', state: 'fault' }]);
  }
});

it('配置文件被手工改成节点时，四类本机引擎仍然阻断', () => {
  const at = bindings({ codex: 'ns1', pi: 'ns1', codebuddy: 'ns1', dsh: 'ns1' });
  for (const type of ['codex', 'pi', 'codebuddy', 'dsh']) expect(at(type)).toEqual(needDirect);
});
