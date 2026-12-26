import path from 'node:path';
import { DIRECT_NAMESPACE_ID, type AccountRef } from '@cosyee/shared';
import { createRouteResolver, type AccountPlace, type RouteResolver } from '../../accounts/route.js';
import type { VmBrowserServices } from '../../browser/vm/entry.js';
import { TopologyService, type TopologyOptions } from '../../egress/topology.js';
import { LockUnavailable } from '../../egress/lock.js';
import { placementVm, routeBindings, virtualPlacement } from './virtualPlacement.js';
import { TopologyStore } from '../../egress/store.js';
import { createVmLifecycle, type VmLifecycle } from '../../vm/lifecycle.js';
import { EngineFault, fault, type AccountGate, type EgressBindings, type GuestInstall, type VmHost } from '../contract.js';
import { RuntimeGate } from '../runtime/gate.js';
import type { RegistryOptions } from '../runtime/index.js';

type Routing = Pick<RegistryOptions, 'machine' | 'bindings' | 'route' | 'sandbox'> & { gate: AccountGate };
export const VM_SHUTDOWN_TIMEOUT_MS = 20_000;

/** 退出服务时收尾虚拟机：加总时限，shutdown() 抛错或超时只记日志不中断退出。 */
export async function shutdownVmWithTimeout(
  lifecycle: Pick<VmLifecycle, 'shutdown'>,
  timeoutMs = VM_SHUTDOWN_TIMEOUT_MS,
  log: (msg: string, err?: unknown) => void = (msg, err) => console.warn(msg, err ?? ''),
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeout = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      timedOut = true;
      log(`[vm] 退出停机超过 ${timeoutMs}ms，继续退出服务`);
      resolve();
    }, Math.max(0, timeoutMs));
    timer.unref?.();
  });
  const run = Promise.resolve().then(() => lifecycle.shutdown()).catch(err => {
    log('[vm] 退出停机失败，继续退出服务', err);
  });
  try {
    await Promise.race([run, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    if (!timedOut) await run;
  }
}

export interface ProcessPlacement {
  /** 网络配置读不出时没有，界面不能查看 */
  topology?: TopologyService;
  vm: VmHost;
  vmLifecycle: VmLifecycle;
  route?: RouteResolver;
  /** 仅虚拟机模式提供，与引擎共用虚拟机、网络和沙箱宿主 */
  browser?: VmBrowserServices;
  routing: Routing;
  codexGuest?: GuestInstall;
  claudeGuest?: GuestInstall;
  agyGuest?: GuestInstall;
  kiroGuest?: GuestInstall;
  piAdapter?: never;
  piLaunch?: never;
  piGuest(): Promise<GuestInstall>;
  close(): Promise<void>;
}

export type PlacementMode = 'direct' | 'wsl2';
export interface OpenedPlacement {
  mode: PlacementMode;
  placement: ProcessPlacement;
  /** 这次不能运行的原因，直接给用户看 */
  problem?: string;
}

/** 界面保存虚拟机模式时安装的 CLI 版本，升级前须在虚拟机里重新验证 */
export const VM_SETTING = 'wsl2:0.179.0:1.11.0';

export function parsePlacement(value: string) {
  if (value === 'direct') return { mode: 'direct' } as const;
  const pair = /^wsl2:(\d+\.\d+\.\d+):(\d+\.\d+\.\d+)$/.exec(value);
  if (!pair || value.length > 100) throw fault('INVALID_ARGUMENT', '引擎放置配置无效');
  return { mode: 'wsl2', codex: pair[1], pi: pair[2] } as const;
}

function denied(message = '执行环境与账号出口不匹配，已拒绝启动'): never {
  throw fault('EGRESS_BLOCKED', message);
}

const HOST_BLOCKED = '这个账号选了节点，但现在是在本机运行。请到「虚拟机与网络」清除，或改回在虚拟机运行';

/** 本机模式按账号判断，每次读实时配置：没设或选直连的在本机运行，留着节点的只拒绝它自己。 */
export function hostBindings(live: EgressBindings): EgressBindings {
  function namespaceOf(ref: AccountRef) {
    if (ref.machine !== 'local' || !ref.accountId) return denied();
    const id = live.namespaceOf(ref);
    return id === null || id === DIRECT_NAMESPACE_ID ? null : '';
  }
  return {
    namespaceOf,
    info: ref => namespaceOf(ref) === null ? { mode: 'direct', state: 'ok' }
      : { mode: 'proxy', state: 'blocked', reason: HOST_BLOCKED },
    onChange: live.onChange,
  };
}

/** 这次不能运行：所有账号都没有可用位置，放置层一律拒绝，不会落到本机网络。 */
function blockedBindings(reason: string, need: 'engine' | 'vm'): EgressBindings {
  return { namespaceOf: () => '', info: () => ({ mode: 'proxy', state: 'blocked', reason, need }), onChange: () => () => {} };
}

/** 占位虚拟机：只说明原因。另一个 Cosyee 可能正在用真的那台，这里不能碰它。 */
function blockedVm(reason: string): VmHost {
  const reject = () => { throw fault('ENGINE_UNAVAILABLE', reason); };
  return {
    status: async () => ({ kind: 'none', state: 'unsupported', reason }),
    ensure: async () => reject(), exec: async () => reject(), spawn: reject, stop: async () => {}, drain: async () => {},
    paths: { toGuest: reject, toHost: reject }, onState: () => () => {},
  };
}

export interface AccountPlacesSource {
  placeOf(ref: AccountRef): AccountPlace | null | undefined;
  onPlaceChange?(cb: (refs: AccountRef[]) => void): () => void;
}

type Sources = Partial<Pick<TopologyOptions, 'accounts' | 'browsers' | 'push'>> & {
  places?: AccountPlacesSource;
};

export async function openProcessTopology(home: string, sources: Sources = {}, writable = false, store = new TopologyStore(home), blocked?: string) {
  const gate = new RuntimeGate();
  const vm = blocked === undefined ? placementVm(home) : blockedVm(blocked);
  const topology = await TopologyService.open({
    home, machine: 'local', gate, vm, readOnly: !writable, blocked, subscriptionFetch: fetch,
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

export async function openProcessPlacement(homeDir: string, setting: string, sources: Sources = {}): Promise<ProcessPlacement & { topology: TopologyService }> {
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
    const { topology, gate, vm } = await openProcessTopology(homeDir, sources, choice.mode === 'wsl2' || !!sources.places, store);
    const vmLifecycle = topology.lifecycle;
    shutdown = async () => {
      try { await topology.close(); } finally { await shutdownVmWithTimeout(vmLifecycle); }
    };
    if (sources.places) {
      const route = createRouteResolver({
        placeOf: sources.places.placeOf,
        onPlaceChange: sources.places.onPlaceChange,
        bindings: topology.bindings,
        nodeIdOfNamespace: nsId => topology.nodeIdOf(nsId),
      });
      const fallback = parsePlacement(VM_SETTING);
      const versions = choice.mode === 'wsl2' ? choice : fallback.mode === 'wsl2' ? fallback : { codex: '0.179.0', pi: '1.11.0' };
      const placement = virtualPlacement(vm, topology, gate, versions, vmLifecycle, route);
      const browser = { vm, vmUse: vmLifecycle, network: topology.network, sandbox: placement.routing.sandbox.host, browserEgress: topology.browserEgress };
      return { topology, vm, vmLifecycle, route, browser, ...placement, close };
    }
    if (choice.mode === 'direct') {
      return { topology, vm, vmLifecycle, routing: { machine: 'local', gate, bindings: hostBindings(topology.bindings) },
        piGuest: async () => denied(), close };
    }
    const placement = virtualPlacement(vm, topology, gate, choice, vmLifecycle);
    const browser = { vm, vmUse: vmLifecycle, network: topology.network, sandbox: placement.routing.sandbox.host, browserEgress: topology.browserEgress };
    return { topology, vm, vmLifecycle, browser, ...placement, close };
  } catch (error) {
    await close();
    throw error;
  }
}

function problemOf(error: unknown, home: string, mode: PlacementMode): { problem: string; need: 'engine' | 'vm' } {
  const file = path.join(path.resolve(home), 'network-topology.json');
  if (error instanceof LockUnavailable) {
    return { need: 'engine', problem: error.reason === 'held' ? '虚拟机与网络正被另一个 Cosyee 占用，请先关掉它，再重启这个 Cosyee'
      : `虚拟机与网络的占用记录已损坏，请确认没有其他 Cosyee 在运行，删除 ${file}.lock 后重启` };
  }
  if (error instanceof EngineFault && error.code === 'EGRESS_BLOCKED') {
    return { need: 'engine', problem: `虚拟机与网络配置读不出，请从备份恢复 ${file} 后重启。删除这个文件会清空所有账号和浏览器的节点设置` };
  }
  const detail = error instanceof EngineFault ? `：${error.message}` : '';
  return mode === 'wsl2' ? { need: 'vm', problem: `虚拟机打不开${detail}` } : { need: 'engine', problem: `引擎运行环境打不开${detail}` };
}

/** 不抛错。打不开时返回一个不能运行的位置和原因，服务照常启动，发消息时再说明。 */
export async function openPlacementOrBlocked(home: string, mode: PlacementMode, sources: Sources = {}): Promise<OpenedPlacement> {
  try {
    return { mode, placement: await openProcessPlacement(home, mode === 'wsl2' ? VM_SETTING : 'direct', sources) };
  } catch (error) {
    const { problem, need } = problemOf(error, home, mode);
    // 只供查看，配置读不出就没有。
    const topology = await openProcessTopology(home, sources, false, undefined, problem).then(x => x.topology, () => undefined);
    const vm = blockedVm(problem);
    const vmLifecycle = topology?.lifecycle ?? createVmLifecycle({ vm });
    // 锁被占或网络配置损坏只挡虚拟机账号与网络页，本机账号经 RouteResolver 照常运行。
    const route = sources.places ? createRouteResolver({
      placeOf: sources.places.placeOf,
      onPlaceChange: sources.places.onPlaceChange,
      networkProblem: () => problem,
    }) : undefined;
    const bindings = route ? routeBindings(route, undefined, need) : blockedBindings(problem, need);
    return { mode, problem, placement: {
      topology, vm, vmLifecycle, ...(route ? { route } : {}),
      routing: { machine: 'local', gate: new RuntimeGate(), bindings, ...(route ? { route } : {}) },
      piGuest: async () => denied(problem),
      close: async () => {
        try { await topology?.close(); } finally { await shutdownVmWithTimeout(vmLifecycle); }
      },
    } };
  }
}
