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

export const CLAUDE_GUEST_INSTALL: GuestInstall = {
  kind: 'archive',
  url: 'https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.357.tgz',
  sha512: '275e43e1d26be545d347cff07f3ea76583dac62ccf9d19551807969c6ac0863c548cece9b7cb4b78ae35017a536c7e57931cef761a9ca71b247b07cb3e1f64c2',
  version: '2.1.357',
  bin: 'claude',
};

export function virtualPlacement(vm: VmHost, topology: TopologyService, gate: AccountGate,
  versions: { codex: string; pi: string }) {
  const codexGuest: GuestInstall = { kind: 'npm', package: '@openai/codex', bin: 'codex', version: versions.codex };
  const pi: GuestInstall = { kind: 'npm', package: '@earendil-works/pi-coding-agent', bin: 'pi', version: versions.pi };
  const claudeGuest: GuestInstall = CLAUDE_GUEST_INSTALL;
  checkInstall(codexGuest);
  checkInstall(pi);
  checkInstall(claudeGuest);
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
      if (type === 'claude') return claudeGuest;
      throw fault('UNSUPPORTED', '引擎没有已授权的客体安装配置');
    },
    report: message => console.warn('[engine-v2]', message),
  });
  return { routing, codexGuest, claudeGuest, piGuest: async () => pi };
}
