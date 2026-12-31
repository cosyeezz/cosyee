import path from 'node:path';
import type { AccountRef } from '@cosyee/shared';
import { createRouteResolver, type AccountPlace, type RouteResolver } from '../../accounts/route.js';
import type { VmBrowserServices } from '../../browser/vm/entry.js';
import { TopologyService, type TopologyOptions } from '../../egress/topology.js';
import { LockUnavailable } from '../../egress/lock.js';
import { placementVm, routeBindings, virtualPlacement, type GuestArch } from './virtualPlacement.js';
import { TopologyStore } from '../../egress/store.js';
import { createVmLifecycle, type VmLifecycle } from '../../vm/lifecycle.js';
import { EngineFault, fault, type AccountGate, type GuestInstall, type VmHost } from '../contract.js';
import { RuntimeGate } from '../runtime/gate.js';
import type { RegistryOptions } from '../runtime/index.js';

type Routing = Pick<RegistryOptions, 'machine' | 'bindings' | 'route' | 'sandbox'> & {
  gate: AccountGate;
  forAccount?(ref: AccountRef): Routing;
  forVm?(id: string): Routing;
};
export const VM_SHUTDOWN_TIMEOUT_MS = 20_000;

/**
 * 退出服务时统一收尾拓扑与虚拟机：
 * 1. 先取消在途的按需虚拟机启动，不再让网络/沙箱干等；
 * 2. 用同一个总时限覆盖拓扑收尾和虚拟机停机（拓扑超时不饿死虚拟机停机）；
 * 3. 超时或抛错只记日志，不中断退出，外层仍会释放占用锁。
 */
export async function closePlacement(options: {
  topology?: Pick<TopologyService, 'close'>;
  vmLifecycle: Pick<VmLifecycle, 'beginShutdown' | 'shutdown'>;
  timeoutMs?: number;
  log?: (msg: string, err?: unknown) => void;
}): Promise<void> {
  const {
    topology,
    vmLifecycle,
    timeoutMs = VM_SHUTDOWN_TIMEOUT_MS,
    log = (msg, err) => console.warn(msg, err ?? ''),
  } = options;
  const budget = Math.max(0, timeoutMs);
  // 一开始就取消在途的按需启动，避免 topology.close() 等在途网关/虚拟机启动卡住。
  try { vmLifecycle.beginShutdown(); } catch (err) { log('[vm] 取消在途启动失败，继续退出服务', err); }

  let totalTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const totalTimeout = new Promise<void>(resolve => {
    totalTimer = setTimeout(() => {
      timedOut = true;
      log(`[vm] 退出收尾超过 ${budget}ms，继续退出服务`);
      resolve();
    }, budget);
    totalTimer.unref?.();
  });

  const run = (async () => {
    if (topology) {
      const topoBudget = Math.floor(budget / 2);
      let topoTimer: ReturnType<typeof setTimeout> | undefined;
      let topoTimedOut = false;
      const topoTimeout = new Promise<void>(resolve => {
        topoTimer = setTimeout(() => {
          topoTimedOut = true;
          log(`[vm] 拓扑收尾超过 ${topoBudget}ms，先执行虚拟机停机`);
          resolve();
        }, topoBudget);
        topoTimer.unref?.();
      });
      const topoRun = Promise.resolve().then(() => topology.close()).catch(err => {
        log('[vm] 拓扑收尾失败，继续退出服务', err);
      });
      try {
        await Promise.race([topoRun, topoTimeout]);
      } finally {
        if (topoTimer) clearTimeout(topoTimer);
        if (!topoTimedOut) await topoRun;
      }
    }
    if (timedOut) return;
    try {
      await vmLifecycle.shutdown();
    } catch (err) {
      log('[vm] 退出停机失败，继续退出服务', err);
    }
  })();

  try {
    await Promise.race([run, totalTimeout]);
  } finally {
    if (totalTimer) clearTimeout(totalTimer);
    if (!timedOut) await run;
  }
}

/** 退出服务时收尾虚拟机：加总时限，shutdown() 抛错或超时只记日志不中断退出。 */
export async function shutdownVmWithTimeout(
  lifecycle: Pick<VmLifecycle, 'beginShutdown' | 'shutdown'>,
  timeoutMs = VM_SHUTDOWN_TIMEOUT_MS,
  log: (msg: string, err?: unknown) => void = (msg, err) => console.warn(msg, err ?? ''),
): Promise<void> {
  await closePlacement({ vmLifecycle: lifecycle, timeoutMs, log });
}

export interface ProcessPlacement {
  /** 网络配置读不出时没有，界面不能查看 */
  topology?: TopologyService;
  fleet?: import('./vmFleet.js').VmFleet;
  forVm?(id: string): ProcessPlacement;
  forAccount?(ref: AccountRef): ProcessPlacement;
  vm: VmHost;
  vmLifecycle: VmLifecycle;
  cliManager?: import('../../vm/cliManager.js').CliManager;
  route: RouteResolver;
  /** 虚拟机浏览器与引擎共用网络和沙箱宿主 */
  browser?: VmBrowserServices;
  routing: Routing;
  codexGuest?: GuestInstall;
  claudeGuest?: GuestInstall;
  agyGuest?: GuestInstall;
  kiroGuest?: GuestInstall;
  codebuddyGuest?: GuestInstall;
  dshGuest?: GuestInstall;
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

/** 虚拟机 CLI 版本的唯一来源，升级前须在虚拟机里重新验证 */
const VM_VERSIONS = { codex: '0.179.0', pi: '1.11.0' } as const;
export const VM_SETTING = `wsl2:${VM_VERSIONS.codex}:${VM_VERSIONS.pi}`;

export function parsePlacement(value: string) {
  if (value === 'direct') return { mode: 'direct' } as const;
  const pair = /^wsl2:(\d+\.\d+\.\d+):(\d+\.\d+\.\d+)$/.exec(value);
  if (!pair || value.length > 100) throw fault('INVALID_ARGUMENT', '引擎放置配置无效');
  return { mode: 'wsl2', codex: pair[1], pi: pair[2] } as const;
}

function denied(message = '执行环境与账号出口不匹配，已拒绝启动'): never {
  throw fault('EGRESS_BLOCKED', message);
}

/** 占位虚拟机：只说明原因。另一个 Cosyee 可能正在用真的那台，这里不能碰它。 */
export function blockedVm(reason: string): VmHost {
  const reject = () => { throw fault('ENGINE_UNAVAILABLE', reason); };
  return {
    status: async () => ({ kind: 'none', state: 'unsupported', reason }),
    ensure: async () => reject(), exec: async () => reject(), spawn: reject, stop: async () => {}, drain: async () => {},
    paths: { toGuest: reject, toHost: reject }, onState: () => () => {},
  };
}

export interface AccountPlacesSource {
  vmIdOf?(ref: AccountRef): string | undefined;
  placeOf(ref: AccountRef): AccountPlace | null | undefined;
  onPlaceChange?(cb: (refs: AccountRef[]) => void): () => void;
}

type TopologySources = Partial<Pick<TopologyOptions, 'accounts' | 'browsers' | 'push' | 'instanceName' | 'instanceId'>> & {
  guestArch?: GuestArch; instanceHost?: VmHost; sharedGate?: RuntimeGate;
  library?: () => import('../../egress/store.js').Configuration;
};

/** 按后端选客体镜像，不按运行服务的 Node 架构推断（可能经 Rosetta）。 */
export function placementGuestArch(platform = process.platform): GuestArch {
  return platform === 'darwin' ? 'arm64' : 'x64';
}
export type PlacementSources = TopologySources & {
  places: AccountPlacesSource;
  directories?: () => import('@cosyee/shared').VmDirectory[];
};

export async function openProcessTopology(home: string, sources: TopologySources = {}, writable = false, store = new TopologyStore(home), blocked?: string) {
  const { guestArch = placementGuestArch(), instanceHost, sharedGate, ...topologySources } = sources;
  const gate = sharedGate ?? new RuntimeGate();
  const vm = blocked === undefined ? instanceHost ?? placementVm(home, guestArch) : blockedVm(blocked);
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
    ...topologySources,
  }, store);
  return { topology, gate, vm, guestArch };
}

export async function openProcessPlacement(homeDir: string, setting: string, sources: PlacementSources): Promise<ProcessPlacement & { topology: TopologyService }> {
  const choice = parsePlacement(setting);
  const store = new TopologyStore(homeDir, sources.library);
  const release = await store.hold();
  let shutdown: (() => Promise<void>) | undefined;
  let closing: Promise<void> | undefined;
  function close() {
    return closing ??= (async () => {
      try { await shutdown?.(); } finally { await release(); }
    })();
  }
  try {
    const { topology, gate, vm, guestArch } = await openProcessTopology(homeDir, sources, true, store);
    const vmLifecycle = topology.lifecycle;
    shutdown = () => closePlacement({ topology, vmLifecycle });
    const route = createRouteResolver({
      placeOf: sources.places.placeOf,
      onPlaceChange: sources.places.onPlaceChange,
      vmIdOf: sources.places.vmIdOf,
      bindings: topology.bindings,
      nodeIdOfNamespace: nsId => topology.nodeIdOf(nsId),
    });
    const versions = choice.mode === 'wsl2' ? choice : VM_VERSIONS;
    const placement = virtualPlacement(vm, topology, gate, versions, vmLifecycle, route, guestArch, sources.directories);
    const browser = { vm, vmUse: vmLifecycle, network: topology.network, sandbox: placement.routing.sandbox.host, browserEgress: topology.browserEgress };
    const { cliManager } = placement.routing;
    shutdown = async () => {
      try { await cliManager.shutdown(); } finally { await closePlacement({ topology, vmLifecycle }); }
    };
    return { topology, vm, vmLifecycle, route, browser, cliManager, ...placement, close };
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
export async function openPlacementOrBlocked(home: string, mode: PlacementMode, sources: PlacementSources): Promise<OpenedPlacement> {
  try {
    const setting = mode === 'wsl2' ? VM_SETTING : 'direct';
    if (sources.places.vmIdOf) {
      const { openVmFleet } = await import('./vmFleet.js');
      return { mode, placement: await openVmFleet(home, setting, sources) };
    }
    return { mode, placement: await openProcessPlacement(home, setting, sources) };
  } catch (error) {
    const { problem, need } = problemOf(error, home, mode);
    // 只供查看，配置读不出就没有。
    const topology = await openProcessTopology(home, sources, false, undefined, problem).then(x => x.topology, () => undefined);
    const vm = blockedVm(problem);
    const vmLifecycle = topology?.lifecycle ?? createVmLifecycle({ vm });
    // 锁被占或网络配置损坏只挡虚拟机账号与网络页，本机账号经 RouteResolver 照常运行。
    const route = createRouteResolver({
      placeOf: sources.places.placeOf,
      onPlaceChange: sources.places.onPlaceChange,
      networkProblem: () => problem,
    });
    const bindings = routeBindings(route, undefined, need);
    return { mode, problem, placement: {
      topology, vm, vmLifecycle, route,
      routing: { machine: 'local', gate: new RuntimeGate(), bindings, route },
      piGuest: async () => denied(problem),
      close: () => closePlacement({ topology, vmLifecycle }),
    } };
  }
}
