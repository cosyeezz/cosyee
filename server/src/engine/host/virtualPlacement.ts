import path from 'node:path';
import type { Configuration } from '../../egress/store.js';
import { NamespaceNetworks } from '../../egress/network.js';
import { vmGateways } from '../../egress/gateway.js';
import { locateEngineHost } from '../../vm/engineHost.js';
import { checkInstall } from '../../vm/install.js';
import { vmRuntimeBridge } from '../../vm/runtimeBridge.js';
import { createVmHost } from '../../vm/vm.js';
import { fault, type AccountGate, type GuestInstall } from '../contract.js';
import { processBindings } from './processPlacement.js';

export async function virtualPlacement(homeDir: string, config: Configuration, gate: AccountGate,
  versions: { codex: string; pi: string }, own: (close: () => Promise<void>) => void) {
  const codexGuest: GuestInstall = { kind: 'npm', package: '@openai/codex', bin: 'codex', version: versions.codex };
  const pi: GuestInstall = { kind: 'npm', package: '@earendil-works/pi-coding-agent', bin: 'pi', version: versions.pi };
  checkInstall(codexGuest);
  checkInstall(pi);
  const bundle = locateEngineHost();
  const disk = path.join(homeDir, 'cosyee-engine-v2');
  const vm = createVmHost({ name: 'cosyee-engine-v2', disk,
    rootfs: path.join(disk, 'rootfs.tar'), node: path.join(disk, 'node.tar.xz') });
  if ((await vm.status()).state !== 'stopped') {
    throw fault('ENGINE_UNAVAILABLE', '需已配置且已停机的专用 WSL2 发行版');
  }
  const network = new NamespaceNetworks(vmGateways(vm), () => config);
  const unsubscribe = vm.onState(status => {
    if (status.state === 'fault' || status.state === 'stopped') network.reset();
  });
  own(async () => {
    unsubscribe();
    try { await network.close(); } finally { await vm.stop(); }
  });
  const bindings = processBindings(config, network);
  const routing = vmRuntimeBridge({ machine: 'local', gate, bindings, network }, vm, {
    bundle,
    async guestInstall(type) {
      if (type === 'codex') return codexGuest;
      if (type === 'pi') return pi;
      throw fault('UNSUPPORTED', '引擎没有已授权的客体安装配置');
    },
    report: message => console.warn('[engine-v2]', message),
  });
  return { routing, codexGuest, piGuest: async () => pi };
}
