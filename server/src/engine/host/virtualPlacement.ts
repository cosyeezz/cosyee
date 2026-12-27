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
export function placementVm(home: string) {
  const name = process.env.COSYEE_ENGINE_VM_NAME || 'cosyee-engine-v2';
  return createVmHost({ name, disk: path.join(home, name) });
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
    placement: () => Pick<LocalDualRuntime['registry']['placement'], 'vmFetch' | 'vmProbe'>) {
  const vmRunning = () => lifecycle?.status().state === 'running';
  const ref = (type: 'pi' | 'dsh' | 'codebuddy', accountId: string): AccountRef => ({ machine: 'local', type, accountId });
  const requests = (type: Parameters<typeof ref>[0]) => ({
    vmRunning,
    vmFetch: (id: string, url: string, init?: RequestInit) => placement().vmFetch(ref(type, id), url, init),
  });
  return {
    vmRunning,
    manualTest(deps: AccountTestDeps, type: 'pi' | 'codebuddy', o: { account: { id: string }; signal: AbortSignal },
        pickModel: RunAccountTestOptions['pickModel']) {
      return runAccountTest(deps, {
        type, id: o.account.id, startVm: true, signal: o.signal, timeoutMs: TEST_TIMEOUT_MS, prompt: TEST_PROMPT, pickModel,
      });
    },
    pi: requests('pi'),
    dsh: requests('dsh'),
    codebuddy: {
      vmRunning,
      vmProbe: (id: string, signal?: AbortSignal) => placement().vmProbe(ref('codebuddy', id), 'codebuddy', ['--acp'], signal),
    },
    checkin: { ...requests('codebuddy'), onVmChange: (cb: () => void) => lifecycle?.onStatus(cb) },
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

export function virtualPlacement(vm: VmHost, topology: TopologyService, gate: AccountGate,
  versions: { codex: string; pi: string }, vmLifecycle: VmLifecycle, route: RouteResolver) {
  const codexGuest: GuestInstall = { kind: 'npm', package: '@openai/codex', bin: 'codex', version: versions.codex };
  const pi: GuestInstall = { kind: 'npm', package: '@earendil-works/pi-coding-agent', bin: 'pi', version: versions.pi };
  const codebuddyGuest: GuestInstall = { kind: 'npm', package: '@tencent-ai/codebuddy-code', bin: 'codebuddy', version: '2.191.3' };
  const dshGuest: GuestInstall = { kind: 'npm', package: DSH_PACKAGE, bin: 'dsh', version: '0.3.0-rc.3', node: NODE_RANGE };
  const guests = { codebuddyGuest, dshGuest, claudeGuest: CLAUDE_GUEST_INSTALL, codexGuest, agyGuest: AGY_GUEST_INSTALL, kiroGuest: KIRO_GUEST_INSTALL };
  for (const spec of [pi, ...Object.values(guests)]) checkInstall(spec);
  const npmGuests = new Map<string, GuestInstall>([[codebuddyGuest.bin, codebuddyGuest], [dshGuest.bin, dshGuest]]);
  const bindings = routeBindings(route, topology);
  const routing = vmRuntimeBridge({ machine: 'local', gate, bindings, route, network: topology.network }, vm, {
    vmUse: vmLifecycle,
    async guestInstall(type) {
      if (type === 'codex') return codexGuest;
      if (type === 'pi') return pi;
      if (type === 'claude') return guests.claudeGuest;
      if (type === 'agy') return guests.agyGuest;
      if (type === 'kirocli') return guests.kiroGuest;
      const install = npmGuests.get(type);
      if (install) return install;
      throw fault('UNSUPPORTED', '引擎没有已授权的客体安装配置');
    },
    report: message => console.warn('[engine-v2]', message),
  });
  return { routing, ...guests, piGuest: async () => pi };
}
