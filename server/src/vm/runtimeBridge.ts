import type { AccountGate, EgressBindings, GuestInstall, NamespaceNetwork, RouteResolver, VmHost, VmUseTracker } from '../engine/contract.js';
import { createLink, webSocketOverDuplex } from '../engine/transport/index.js';
import { connectSandbox, type SandboxOptions } from '../engine/runtime/sandbox.js';
import { createSandboxHost } from './sandbox.js';
import { withSandboxIO } from './client.js';
import type { MacVmHost } from './macVm.js';
import { validateDirectories } from './directories.js';
import { cosyeeHome } from '../paths.js';

interface Routing {
  machine: string;
  bindings: EgressBindings;
  route: RouteResolver;
  network: NamespaceNetwork;
  gate: AccountGate;
}

/** Share one topology and the same account gate with the registry. No direct fallback. */
export function vmRuntimeBridge(routing: Routing, vm: VmHost, options: {
  vmUse: VmUseTracker;
  bundle?: string;
  directories?: () => import('@cosyee/shared').VmDirectory[];
  guestInstall(type: string): Promise<GuestInstall>;
  report(message: string): void;
}) {
  const { machine, bindings, route, network, gate } = routing;
  if (!machine.trim() || !bindings || !route || !network || !gate || !options.vmUse || (options.bundle !== undefined && !options.bundle.trim())) {
    throw new Error('Missing VM placement dependencies');
  }
  const mac = 'macMounts' in vm ? vm as MacVmHost : undefined;
  const host = createSandboxHost({
    ...(mac && {
      macMounts: () => mac.macMounts(),
      macGeneration: () => mac.macGeneration(),
      holdMacGeneration: generation => mac.holdMacGeneration(generation),
      onMacCleanupUncertain: (generation, error) => mac.onMacCleanupUncertain(generation, error),
    }),
    machine, network, vm, directories: options.directories, vmUse: options.vmUse, bundle: options.bundle, guestInstall: options.guestInstall, report: options.report,
    connect: dial => createLink({
      reconnectDelayMs: 100, handshakeTimeoutMs: 15000,
      connect: async signal => webSocketOverDuplex(await dial(signal), signal),
    }),
  });
  const sandbox: SandboxOptions = {
    host: !mac ? host : {
      ...host,
      async stageBootMounts(key, mounts) {
        const dirs = await validateDirectories(options.directories?.() ?? [], cosyeeHome());
        return mac.stageMacGrants(key, [...mounts, ...dirs.map(({ host, guest, readOnly }) => ({
          host, guest, mode: readOnly ? 'ro' as const : 'rw' as const,
        }))]);
      },
    }, network, paths: vm.paths, vmUse: options.vmUse,
    connect: withSandboxIO(connectSandbox, options.vmUse),
  };
  return { machine, bindings, route, gate, sandbox, cliManager: host.cliManager };
}
