import path from 'node:path';
import type { AccountRef, TopologyBinding } from '@cosyee/shared';
import type { VmBrowserServices } from '../../browser/vm/entry.js';
import { TopologyService, type TopologyOptions } from '../../egress/topology.js';
import { LockUnavailable } from '../../egress/lock.js';
import { placementVm, virtualPlacement } from './virtualPlacement.js';
import { TopologyStore, type Configuration } from '../../egress/store.js';
import { EngineFault, fault, type AccountGate, type EgressBindings, type GuestInstall } from '../contract.js';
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
  claudeGuest?: GuestInstall;
  agyGuest?: GuestInstall;
  kiroGuest?: GuestInstall;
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

function safeMemberId(id: string): string {
  return id.includes('@') ? '***' : id;
}

/** 仅用于启动日志：只输出类型加编号，不输出邮箱、节点地址、订阅地址或密钥。 */
export function summarizeBindingsForLog(bindings: readonly TopologyBinding[], limit = 6): string {
  const items = bindings.slice(0, limit).map(b =>
    b.kind === 'account' ? `${b.type}:${safeMemberId(b.accountId)}` : `browser:${safeMemberId(b.profileId)}`);
  return bindings.length > limit ? `${items.join('、')} 等共 ${bindings.length} 项` : items.join('、');
}

function denied(message = '执行环境与账号出口不匹配，已拒绝启动'): never {
  throw fault('EGRESS_BLOCKED', message);
}

export interface StartupFailureContext {
  saved: 'direct' | 'wsl2' | null;
  cleaned: boolean;
  ownedOpened: boolean;
  engineActive: boolean;
  error: unknown;
  home: string;
}

export type StartupFailureAction =
  | { action: 'fallback'; message: string }
  | { action: 'reject'; message?: string };

export function isEgressBlockedError(error: unknown): error is EngineFault {
  return error instanceof EngineFault && error.code === 'EGRESS_BLOCKED';
}

function isLockHeldError(error: unknown): boolean {
  return error instanceof LockUnavailable && error.reason === 'held';
}

export function formatEgressBlockedStartupMessage(error: EngineFault, home: string): string {
  if (error.message.includes('虚拟机与网络配置无法读取')) {
    const dir = path.resolve(home);
    return `[engine-v2] 无法读取数据目录 ${dir} 中的 network-topology.json，已拒绝启动且不降级到旧引擎。请先从备份恢复或人工修复该文件；注意：删除 network-topology.json 等于清空所有账号和浏览器的出口绑定，重启后它们将走本机网络。`;
  }
  return `[engine-v2] ${error.message}。本机模式已拒绝启动且不降级到旧引擎。请设置环境变量 COSYEE_ENGINE_V2=off 启动，到“虚拟机与网络”解除账号或浏览器绑定，或改回虚拟机模式，再去掉环境变量重启。`;
}

/** 纯函数：决定已保存的新引擎启动失败时是降级重试一次，还是直接拒绝启动。 */
export function decideEngineV2StartupFailure(ctx: StartupFailureContext): StartupFailureAction {
  // 虚拟机模式保持既有行为和提示，绝不降级到旧引擎。
  if (ctx.saved === 'wsl2') {
    if (isLockHeldError(ctx.error)) {
      return { action: 'reject', message: '[engine-v2] 另一个 Cosyee 进程正占着虚拟机与网络配置，请先关掉它再启动；找不到时重启电脑即可' };
    }
    return { action: 'reject', message: '[engine-v2] 新引擎以虚拟机模式启动失败。如需进入界面修改，请设置环境变量 COSYEE_ENGINE_V2=off 后重新启动' };
  }
  // 出口绑定冲突或拓扑文件损坏：严禁降级到旧引擎（否则会绕过绑定走本机网络）。
  if (isEgressBlockedError(ctx.error)) {
    return { action: 'reject', message: formatEgressBlockedStartupMessage(ctx.error, ctx.home) };
  }
  // 其他启动失败（如执行环境打开失败或注册中心装配失败）：仅本机模式且清理成功时降级重试一次。
  if (ctx.saved === 'direct' && ctx.cleaned && (!ctx.ownedOpened || !ctx.engineActive)) {
    return { action: 'fallback', message: '[engine-v2] 启用已保存的新引擎设置后启动失败，本次关闭新引擎重试' };
  }
  return { action: 'reject' };
}

/**
 * 唯一降级入口前的只读复核：仅当准备返回 fallback 时只读重读一次 TopologyStore。
 * 只要仍有任何绑定（账号、浏览器或已删除的残留绑定）或拓扑读不出，一律拒绝启动、不降级。
 */
export async function resolveEngineV2StartupFailure(ctx: StartupFailureContext): Promise<StartupFailureAction> {
  const decision = decideEngineV2StartupFailure(ctx);
  if (decision.action !== 'fallback') return decision;
  const lockHeld = isLockHeldError(ctx.error);
  let config: Configuration;
  try {
    config = await new TopologyStore(ctx.home).read();
  } catch (readError) {
    const base = isEgressBlockedError(readError)
      ? formatEgressBlockedStartupMessage(readError, ctx.home)
      : formatEgressBlockedStartupMessage(fault('EGRESS_BLOCKED', '虚拟机与网络配置无法读取，已阻止启动'), ctx.home);
    if (lockHeld) {
      return {
        action: 'reject',
        message: `[engine-v2] 另一个进程占着虚拟机与网络配置，请先关掉占用的那个 Cosyee 进程再启动；${base.replace(/^\[engine-v2\]\s*/, '')}`,
      };
    }
    return { action: 'reject', message: base };
  }
  if (config.bindings.length > 0) {
    const summary = summarizeBindingsForLog(config.bindings);
    if (lockHeld) {
      return {
        action: 'reject',
        message: `[engine-v2] 另一个进程占着虚拟机与网络配置，请先关掉占用的那个 Cosyee 进程再启动；同时检测到仍有绑定未解除（${summary}），本机模式已拒绝启动且不降级到旧引擎。如需解除绑定，请设置环境变量 COSYEE_ENGINE_V2=off 启动，到“虚拟机与网络”解除账号或浏览器绑定，或改回虚拟机模式，再去掉环境变量重启。`,
      };
    }
    return {
      action: 'reject',
      message: formatEgressBlockedStartupMessage(
        fault('EGRESS_BLOCKED', `执行环境与出口绑定不匹配，仍有绑定未解除（${summary}），已拒绝启动`),
        ctx.home,
      ),
    };
  }
  return decision;
}

// Static while the topology write lock is held. Never infer direct from a missing VM binding.
export function processBindings(config: Configuration, network?: Pick<import('../contract.js').NamespaceNetwork, 'state' | 'onState'>): EgressBindings {
  const rows = config.bindings.filter(b => b.kind === 'account');
  if (!network && config.bindings.length) {
    denied(`执行环境与出口绑定不匹配，仍有绑定未解除（${summarizeBindingsForLog(config.bindings)}），已拒绝启动`);
  }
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
    void topology.autoStart();
    return { topology, vm, browser, ...placement, close };
  } catch (error) {
    await close();
    throw error;
  }
}
