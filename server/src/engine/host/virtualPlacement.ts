import path from 'node:path';
import type { TopologyService } from '../../egress/topology.js';
import { checkInstall } from '../../vm/install.js';
import { vmRuntimeBridge } from '../../vm/runtimeBridge.js';
import { createVmHost } from '../../vm/vm.js';
import { fault, type AccountGate, type EgressBindings, type GuestInstall, type VmHost } from '../contract.js';

/** 发行版名整机唯一；同机再开一份服务时用 COSYEE_ENGINE_VM_NAME 换名，合法性由 createVmHost 把关。 */
export function placementVm(home: string) {
  const name = process.env.COSYEE_ENGINE_VM_NAME || 'cosyee-engine-v2';
  return createVmHost({ name, disk: path.join(home, name) });
}

export function virtualPlacement(vm: VmHost, topology: TopologyService, gate: AccountGate,
  versions: { codex: string; pi: string }) {
  const codexGuest: GuestInstall = { kind: 'npm', package: '@openai/codex', bin: 'codex', version: versions.codex };
  const pi: GuestInstall = { kind: 'npm', package: '@earendil-works/pi-coding-agent', bin: 'pi', version: versions.pi };
  checkInstall(codexGuest);
  checkInstall(pi);
  // null 在放置协议中表示宿主直连；未绑定必须保持 VM 目标且不可通过核验。
  const bindings: EgressBindings = {
    namespaceOf: ref => topology.bindings.namespaceOf(ref) ?? '',
    info: ref => topology.bindings.namespaceOf(ref) ? topology.bindings.info(ref) :
      { mode: 'proxy', state: 'blocked', reason: '请先为账号绑定网络出口' },
    onChange: topology.bindings.onChange,
  };
  const routing = vmRuntimeBridge({ machine: 'local', gate, bindings, network: topology.network }, vm, {
    async guestInstall(type) {
      if (type === 'codex') return codexGuest;
      if (type === 'pi') return pi;
      throw fault('UNSUPPORTED', '引擎没有已授权的客体安装配置');
    },
    report: message => console.warn('[engine-v2]', message),
  });
  return { routing, codexGuest, piGuest: async () => pi };
}
