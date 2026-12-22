import type { AccountRef } from '@cosyee/shared';
import type { VmBrowserServices } from '../../browser/vm/entry.js';
import { TopologyService, type TopologyOptions } from '../../egress/topology.js';
import { placementVm, virtualPlacement } from './virtualPlacement.js';
import { TopologyStore, type Configuration } from '../../egress/store.js';
import { fault, type AccountGate, type EgressBindings, type GuestInstall } from '../contract.js';
import { RuntimeGate } from '../runtime/gate.js';
import type { RegistryOptions } from '../runtime/index.js';

type Routing = Pick<RegistryOptions, 'machine' | 'bindings' | 'sandbox'> & { gate: AccountGate };
export interface ProcessPlacement {
  topology: TopologyService;
  vm: TopologyOptions['vm'];
  /** 仅虚拟机模式提供，与引擎共用虚拟机、网络和沙箱宿主 */
  browser?: VmBrowserServices;
  routing: Routing;
  codexGuest?: GuestInstall;
  piAdapter?: never;
  piLaunch?: never;
  piGuest(): Promise<GuestInstall>;
  close(): Promise<void>;
}

/** 界面保存虚拟机模式时安装的 CLI 版本，升级前须在虚拟机里重新验证 */
export const VM_SETTING = 'wsl2:0.179.0:1.11.0';

export function parsePlacement(value: string) {
  if (value === 'direct') return { mode: 'direct' } as const;
  const pair = /^wsl2:(\d+\.\d+\.\d+):(\d+\.\d+\.\d+)$/.exec(value);
  if (!pair || value.length > 100) throw fault('INVALID_ARGUMENT', '引擎放置配置无效');
  return { mode: 'wsl2', codex: pair[1], pi: pair[2] } as const;
}

function denied(): never {
  throw fault('EGRESS_BLOCKED', '执行环境与账号出口不匹配，已拒绝启动');
}

// Static while the topology write lock is held. Never infer direct from a missing VM binding.
export function processBindings(config: Configuration, network?: Pick<import('../contract.js').NamespaceNetwork, 'state' | 'onState'>): EgressBindings {
  const rows = config.bindings.filter(b => b.kind === 'account');
  if (!network && rows.length) denied();
  if (network && !rows.length) denied();
  const refs = rows.map(row => {
    if (row.kind !== 'account') return denied();
    const space = config.namespaces.find(s => s.id === row.namespaceId);
    if (!space?.nodeId) return denied();
    return { space, account: { machine: 'local', type: row.type, accountId: row.accountId } };
  });
  function resolve(account: AccountRef) {
    if (account.machine !== 'local' || !account.accountId) return denied();
    if (!network) return null;
    return refs.find(r => r.account.type === account.type && r.account.accountId === account.accountId)?.space ?? denied();
  }
  return {
    namespaceOf: account => resolve(account)?.id ?? null,
    info(account) {
      const space = resolve(account);
      return space && network ? { mode: 'proxy', label: space.name, state: network.state(space.id) }
        : { mode: 'direct', state: 'ok' };
    },
    onChange(cb) {
      return network?.onState(id => cb(refs.filter(r => r.space.id === id).map(r => r.account))) ?? (() => {});
    },
  };
}

type Sources = Partial<Pick<TopologyOptions, 'accounts' | 'browsers' | 'push'>>;

export async function openProcessTopology(home: string, sources: Sources = {}, writable = false, store = new TopologyStore(home)) {
  const gate = new RuntimeGate();
  const vm = placementVm(home);
  const topology = await TopologyService.open({
    home, machine: 'local', gate, vm, readOnly: !writable, subscriptionFetch: fetch,
    accounts: async () => [],
    sessions: { async byAccounts(refs) {
      return refs.flatMap(ref => gate.holders(ref).flatMap(h => h.sessionId ? [{
        sessionId: h.sessionId, title: h.label, type: ref.type, accountId: ref.accountId,
        running: true, kind: 'chat', effect: 'stop' as const,
      }] : []));
    } },
    browsers: { list: async () => [], byProfiles: async () => [], stop: async () => {}, onChange: () => () => {} },
    ...sources,
  }, store);
  return { topology, gate, vm };
}

export async function openProcessPlacement(homeDir: string, setting: string, sources: Sources = {}): Promise<ProcessPlacement> {
  const choice = parsePlacement(setting);
  const store = new TopologyStore(homeDir);
  const release = await store.hold();
  let shutdown: (() => Promise<void>) | undefined;
  let closing: Promise<void> | undefined;
  function close() {
    return closing ??= (async () => {
      try { await shutdown?.(); } finally { await release(); }
    })();
  }
  try {
    const { topology, gate, vm } = await openProcessTopology(homeDir, sources, choice.mode === 'wsl2', store);
    shutdown = async () => {
      try { await topology.close(); } finally { if (choice.mode === 'wsl2') await vm.stop(); }
    };
    if (choice.mode === 'direct') {
      return { topology, vm, routing: { machine: 'local', gate, bindings: processBindings(await store.read()) },
        piGuest: async () => denied(), close };
    }
    const placement = virtualPlacement(vm, topology, gate, choice);
    const browser = { vm, network: topology.network, sandbox: placement.routing.sandbox.host, browserEgress: topology.browserEgress };
    return { topology, vm, browser, ...placement, close };
  } catch (error) {
    await close();
    throw error;
  }
}
