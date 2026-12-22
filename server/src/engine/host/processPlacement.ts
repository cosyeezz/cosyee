import type { AccountRef } from '@cosyee/shared';
import { acquireLock } from '../../egress/lock.js';
import { TopologyStore, type Configuration } from '../../egress/store.js';
import { fault, type AccountGate, type EgressBindings, type GuestInstall } from '../contract.js';
import { RuntimeGate } from '../runtime/gate.js';
import type { RegistryOptions } from '../runtime/index.js';

type Routing = Pick<RegistryOptions, 'machine' | 'bindings' | 'sandbox'> & { gate: AccountGate };
export interface ProcessPlacement {
  routing: Routing;
  codexGuest?: GuestInstall;
  piAdapter?: never;
  piLaunch?: never;
  piGuest(): Promise<GuestInstall>;
  close(): Promise<void>;
}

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

export async function openProcessPlacement(homeDir: string, setting: string): Promise<ProcessPlacement> {
  const choice = parsePlacement(setting);
  const store = new TopologyStore(homeDir);
  const lock = await acquireLock(store.file + '.lock', 'topology');
  let shutdown: (() => Promise<void>) | undefined;
  let closing: Promise<void> | undefined;
  function close() {
    return closing ??= (async () => {
      try { await shutdown?.(); } finally { await lock.release(); }
    })();
  }
  try {
    const config = await store.read();
    const gate = new RuntimeGate();
    if (choice.mode === 'direct') {
      return { routing: { machine: 'local', gate, bindings: processBindings(config) },
        piGuest: async () => denied(), close };
    }
    const { virtualPlacement } = await import('./virtualPlacement.js');
    return { ...await virtualPlacement(homeDir, config, gate, choice, stop => { shutdown = stop; }), close };
  } catch (error) {
    await close();
    throw error;
  }
}
