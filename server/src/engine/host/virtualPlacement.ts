import { cliFor } from '../adapters/declarations.js';
import path from 'node:path';
import { DIRECT_NAMESPACE_ID, type AccountRef, type EgressInfo } from '@cosyee/shared';
import { TEST_PROMPT, TEST_TIMEOUT_MS } from '../../accounts/reset-probe.js';
import { runAccountTest, type AccountTestDeps, type RunAccountTestOptions } from './oneshotRunner.js';
import type { TopologyService } from '../../egress/topology.js';
import { DSH_PACKAGE } from '../../delegate/dsh.js';
import { NODE_RANGE } from '../adapters/dsh/profile.js';
import { checkInstall } from '../../vm/install.js';
import type { VmLifecycle } from '../../vm/lifecycle.js';
import type { LocalDualRuntime } from './localTypes.js';
import { vmRuntimeBridge } from '../../vm/runtimeBridge.js';
import { createVmHost } from '../../vm/vm.js';
import { EngineFault, fault, type AccountGate, type EgressBindings, type GuestInstall, type RouteResolver, type VmHost } from '../contract.js';

/** 发行版名整机唯一；同机再开一份服务时用 COSYEE_ENGINE_VM_NAME 换名，合法性由 createVmHost 把关。 */
export function placementVm(home: string, guestArch: GuestArch = 'x64') {
  const name = process.env.COSYEE_ENGINE_VM_NAME || 'cosyee-engine-v2';
  // checkCli 可退回磁盘上同名旧 CLI，不能只隔离当前版本的安装键。
  const disk = path.join(home, guestArch === 'arm64' ? `${name}.arm64` : name);
  return createVmHost({ name, disk });
}

/** 将 RouteResolver 投影为 EgressBindings，供 hostGate、canRun 等只读绑定接口复用同一真相。 */
export function routeBindings(
  route: RouteResolver,
  topology?: Pick<TopologyService, 'bindings'>,
  blockedNeed?: 'engine' | 'vm',
): EgressBindings {
  function namespaceOf(ref: AccountRef): string | null {
    try {
      const r = route.routeOf(ref);
      if (r.place === 'host') return null;
      if (r.via === 'unset') return '';
      if (r.via === 'direct') return DIRECT_NAMESPACE_ID;
      return topology?.bindings.namespaceOf(ref) ?? '';
    } catch {
      return '';
    }
  }
  function info(ref: AccountRef): EgressInfo {
    try {
      const r = route.routeOf(ref);
      if (r.place === 'host') return { mode: 'direct', placement: 'host', label: '直连', state: 'ok' };
      if (r.via === 'unset') return { mode: 'proxy', state: 'blocked', reason: '请先为账号选择网络', need: 'network' };
      return topology?.bindings.info(ref)
        ?? { mode: 'proxy', state: 'blocked', reason: '请先为账号选择网络', need: 'network' };
    } catch (err) {
      const reason = err instanceof Error && err.message ? err.message : '无法确定账号运行位置';
      const need = err instanceof EngineFault && err.code === 'EGRESS_BLOCKED' ? blockedNeed : undefined;
      return { mode: 'proxy', state: 'blocked', reason, ...(need ? { need } : {}) };
    }
  }
  return {
    namespaceOf,
    info,
    onChange: route.onChange,
  };
}

export function accountVmIO(lifecycle: Pick<VmLifecycle, 'status' | 'onStatus'> | undefined,
    placement: () => Pick<LocalDualRuntime['registry']['placement'], 'vmFetch' | 'vmProbe'>,
    lifecycleFor?: (ref: AccountRef) => VmLifecycle | undefined) {
  // 多机模式下未绑定或实例不可用时，不能借用默认机的运行状态。
  const vmRunning = (account: AccountRef) => (lifecycleFor ? lifecycleFor(account) : lifecycle)?.status().state === 'running';
  const ref = (type: 'pi' | 'dsh' | 'codebuddy' | 'codex', accountId: string): AccountRef => ({ machine: 'local', type, accountId });
  const runningFor = (type: Parameters<typeof ref>[0]) => (id: string) => vmRunning(ref(type, id));
  const requests = (type: 'pi' | 'dsh') => ({
    vmRunning: runningFor(type),
    vmFetch: (id: string, url: string, init?: RequestInit) => placement().vmFetch(ref(type, id), url, init),
  });
  return {
    vmRunning,
    manualTest(deps: AccountTestDeps, type: 'pi' | 'codebuddy', o: { account: { id: string }; signal: AbortSignal },
        pickModel: RunAccountTestOptions['pickModel']) {
      return runAccountTest(deps, {
        type, id: o.account.id, startVm: !('guest' in o.account && o.account.guest), signal: o.signal, timeoutMs: TEST_TIMEOUT_MS, prompt: TEST_PROMPT, pickModel,
      });
    },
    codex: { vmRunning: runningFor('codex') },
    pi: requests('pi'),
    dsh: requests('dsh'),
    codebuddy: { vmRunning: runningFor('codebuddy') },
    codeBuddyProbe: (id: string, command: string, args: string[], signal?: AbortSignal) =>
      placement().vmProbe(ref('codebuddy', id), command, args, signal),
    checkin: { vmRunning: runningFor('codebuddy'), onVmChange: (cb: () => void) => lifecycle?.onStatus(cb) },
  };
}

export const CLAUDE_GUEST_INSTALL: GuestInstall = {
  kind: 'archive',
  url: 'https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.357.tgz',
  sha512: '275e43e1d26be545d347cff07f3ea76583dac62ccf9d19551807969c6ac0863c548cece9b7cb4b78ae35017a536c7e57931cef761a9ca71b247b07cb3e1f64c2',
  version: '2.1.357',
  bin: 'claude',
};

/** 官方 Linux 包，与适配器验证过的版本一致；改版本须重新验证 */
export const AGY_GUEST_INSTALL: GuestInstall = {
  kind: 'archive',
  url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4-4620199824064512/linux-x64/cli_linux_x64.tar.gz',
  sha512: 'ec5844c3130cd78b9ccdb10ec9bf6f6ec960933b4cc3efe7c23c6a80b4635591d2a4b3cc9d8e25c5afe0b60adddca3452cbea67112bade42f09240ad5e1d3272',
  version: '1.6.4',
  bin: 'agy',
  member: 'antigravity',
};

export const KIRO_GUEST_INSTALL: GuestInstall = {
  kind: 'archive',
  url: 'https://prod.download.cli.kiro.dev/stable/3.14.0/kirocli-x86_64-linux.tar.gz',
  sha256: 'bd4b2664823f832994701aca7658d58ba6fd438c35f1146b6e34f5feed424852',
  version: '3.14.0',
  bin: 'kiro-cli',
  preunpack: 'kiro-runtime',
};

export type GuestArch = 'x64' | 'arm64';

const armArchives = {
  claudeGuest: {
    ...CLAUDE_GUEST_INSTALL,
    url: 'https://registry.npmjs.org/@anthropic-ai/claude-code-linux-arm64/-/claude-code-linux-arm64-2.1.357.tgz',
    sha512: '9e593a75d6349dadc6937bbbd1ec8bbff9093de01467e789a86498dfbeda94bdb3bd9fb7c896c2ae21e19901a0043f50b220202e3ac0a98b9f13c0e2fbed78a6',
  },
  agyGuest: {
    ...AGY_GUEST_INSTALL,
    url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4-4620199824064512/linux-arm/cli_linux_arm64.tar.gz',
    sha512: '4ccca64dd7eb8aafcc0513350f4d7f3b46c71c2a71751eca329a0c492b4c59fe627d9e741786dcba0fb02c70143747392eb1380573ce0629690868afee409265',
  },
  kiroGuest: {
    ...KIRO_GUEST_INSTALL,
    url: 'https://prod.download.cli.kiro.dev/stable/3.14.0/kirocli-aarch64-linux.tar.gz',
    sha256: '91f0f9c65e30308d8b59a509ddcecda9f0c3c71cfa93750bff03468b53f4d02b',
  },
} satisfies Record<string, GuestInstall>;

export function guestInstalls(guestArch: GuestArch, versions: { codex: string; pi: string }) {
  if (guestArch !== 'x64' && guestArch !== 'arm64') throw fault('UNSUPPORTED', '不支持的虚拟机客体架构');
  // cliRoot 对完整描述取摘要。保留旧 x64 键；npm 仍由客体自行选原生可选依赖。
  const cache = guestArch === 'arm64' ? { guestArch } : {};
  const codexGuest: GuestInstall = { kind: 'npm', package: '@openai/codex', bin: 'codex', version: versions.codex, ...cache };
  const pi: GuestInstall = { kind: 'npm', package: '@earendil-works/pi-coding-agent', bin: 'pi', version: versions.pi, ...cache };
  const codebuddyGuest: GuestInstall = { kind: 'npm', package: '@tencent-ai/codebuddy-code', bin: 'codebuddy', version: '2.191.3', ...cache };
  const dshGuest: GuestInstall = { kind: 'npm', package: DSH_PACKAGE, bin: 'dsh', version: '0.3.0-rc.3', node: NODE_RANGE, ...cache };
  const archives = guestArch === 'arm64' ? armArchives : {
    claudeGuest: CLAUDE_GUEST_INSTALL, agyGuest: AGY_GUEST_INSTALL, kiroGuest: KIRO_GUEST_INSTALL,
  };
  return { pi, codebuddyGuest, dshGuest, codexGuest, ...archives };
}

export function virtualPlacement(vm: VmHost, topology: TopologyService, gate: AccountGate,
  versions: { codex: string; pi: string }, vmLifecycle: VmLifecycle, route: RouteResolver, guestArch: GuestArch = 'x64',
  directories?: () => import('@cosyee/shared').VmDirectory[]) {
  const { pi, ...guests } = guestInstalls(guestArch, versions);
  const installs = new Map<string, GuestInstall>();
  for (const spec of [pi, ...Object.values(guests)]) {
    checkInstall(spec);
    installs.set(spec.bin, spec);
  }
  const bindings = routeBindings(route, topology);
  async function guestInstall(type: string) {
    const cli = cliFor(type);
    const install = cli && installs.get(cli.bin);
    if (install) return install;
    throw fault('UNSUPPORTED', '引擎没有已授权的客体安装配置');
  }
  const routing = vmRuntimeBridge({ machine: 'local', gate, bindings, route, network: topology.network }, vm, {
    vmUse: vmLifecycle, guestInstall, directories,
    report: message => console.warn('[engine-v2]', message),
  });
  routing.sandbox.guestInstall = guestInstall;
  return { routing, ...guests, piGuest: async () => pi };
}
