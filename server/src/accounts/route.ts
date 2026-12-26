import { DIRECT_NAMESPACE_ID, type AccountPlace, type AccountRef, type Route } from '@cosyee/shared';
import {
  EngineFault, fault, type EgressBindings, type RouteResolver,
} from '../engine/contract.js';
import type { Configuration } from '../egress/store.js';

export type { AccountPlace, Route } from '@cosyee/shared';
export type { RouteResolver } from '../engine/contract.js';

/** 暂不支持在虚拟机里运行的引擎名单；名单切换生效在 7b，此处仅供新位置解析器使用 */
export const ROUTE_HOST_ONLY_ENGINES: ReadonlySet<string> = new Set(['codex', 'pi', 'dsh', 'codebuddy']);
const DEFAULT_HOST_ENGINES: ReadonlySet<string> = new Set(['claude']);

export interface RouteResolverDeps {
  /**
   * 查询账号表里的运行位置：
   * - 'host' | 'vm'：已设置
   * - null：账号存在但未填位置
   * - undefined：账号不存在
   */
  placeOf(ref: AccountRef): AccountPlace | null | undefined;
  /** 账号位置变化订阅 */
  onPlaceChange?(cb: (refs: AccountRef[]) => void): () => void;
  /** 来自 TopologyService.bindings 的网络绑定查询与通知 */
  bindings?: Pick<EgressBindings, 'namespaceOf' | 'onChange'>;
  /**
   * 查询分组当前绑定的有效节点编号：
   * 分组不存在、未绑定节点或目标节点已删除时返回 null/undefined。
   */
  nodeIdOfNamespace?(namespaceId: string): string | null | undefined;
  /** 网络配置损坏或不可用时返回原因；有值时只影响虚拟机账号，本机账号照常解析 */
  networkProblem?(): string | null | undefined;
  /** 只能本机运行的引擎名单，默认 ROUTE_HOST_ONLY_ENGINES */
  hostOnlyEngines?: ReadonlySet<string>;
}

/** 从拓扑配置中解析分组对应的真实节点编号；分组无节点或节点已删时返回 null */
export function nodeIdFromTopologyConfig(
  config: Pick<Configuration, 'namespaces' | 'nodes'>,
  namespaceId: string,
): string | null {
  const ns = config.namespaces.find(n => n.id === namespaceId);
  if (!ns || !ns.nodeId) return null;
  return config.nodes.some(n => n.id === ns.nodeId) ? ns.nodeId : null;
}

function refKey(ref: AccountRef): string {
  return `${ref.machine}\0${ref.type}\0${ref.accountId}`;
}

export function createRouteResolver(deps: RouteResolverDeps): RouteResolver {
  const hostOnly = deps.hostOnlyEngines ?? ROUTE_HOST_ONLY_ENGINES;
  const listeners = new Set<(refs: AccountRef[]) => void>();
  const pending = new Map<string, AccountRef>();
  let scheduled = false;
  let unsubPlace: (() => void) | undefined;
  let unsubBindings: (() => void) | undefined;

  function enqueue(refs: AccountRef[]) {
    if (!refs.length || !listeners.size) return;
    for (const ref of refs) {
      pending.set(refKey(ref), { machine: ref.machine, type: ref.type, accountId: ref.accountId });
    }
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (!pending.size || !listeners.size) {
        pending.clear();
        return;
      }
      const batch = [...pending.values()];
      pending.clear();
      for (const cb of [...listeners]) {
        try {
          cb(batch.map(r => ({ ...r })));
        } catch {
          /* 单个监听者异常不影响其他监听者 */
        }
      }
    });
  }

  function attachUpstream() {
    if (!unsubPlace && deps.onPlaceChange) {
      unsubPlace = deps.onPlaceChange(enqueue);
    }
    if (!unsubBindings && deps.bindings) {
      unsubBindings = deps.bindings.onChange(enqueue);
    }
  }

  function detachUpstreamIfIdle() {
    if (listeners.size > 0) return;
    pending.clear();
    unsubPlace?.();
    unsubPlace = undefined;
    unsubBindings?.();
    unsubBindings = undefined;
  }

  return {
    routeOf(ref: AccountRef): Route {
      const place = deps.placeOf(ref);
      if (place === undefined) {
        // 默认 Claude 账号（没有目录行的本机登录）按本机处理，不报“账号不存在”。
        if (ref.accountId === 'default' && DEFAULT_HOST_ENGINES.has(ref.type)) return { place: 'host' };
        throw fault('ACCOUNT_NOT_FOUND', '账号不存在');
      }
      if (place === null) {
        throw fault('ACCOUNT_UNAVAILABLE', '请先选择运行位置');
      }
      if (place === 'host') {
        // 本机账号一律走本机；旧节点绑定或网络配置损坏均不影响本机账号解析。
        return { place: 'host' };
      }
      if (hostOnly.has(ref.type)) {
        throw fault('UNSUPPORTED', `引擎 ${ref.type} 暂不支持在虚拟机中运行`);
      }

      const problem = deps.networkProblem?.();
      if (problem) {
        throw fault('EGRESS_BLOCKED', problem);
      }

      if (!deps.bindings) {
        return { place: 'vm', via: 'unset' };
      }

      let namespaceId: string | null;
      try {
        namespaceId = deps.bindings.namespaceOf(ref);
      } catch (err) {
        if (err instanceof EngineFault) throw err;
        throw fault('EGRESS_BLOCKED', err instanceof Error && err.message ? err.message : '虚拟机与网络配置无法读取');
      }

      if (!namespaceId) {
        return { place: 'vm', via: 'unset' };
      }
      if (namespaceId === DIRECT_NAMESPACE_ID) {
        return { place: 'vm', via: 'direct' };
      }

      let nodeId: string | null | undefined;
      try {
        nodeId = deps.nodeIdOfNamespace?.(namespaceId);
      } catch (err) {
        if (err instanceof EngineFault) throw err;
        throw fault('EGRESS_BLOCKED', err instanceof Error && err.message ? err.message : '虚拟机与网络配置无法读取');
      }

      if (nodeId) {
        return { place: 'vm', via: 'node', nodeId };
      }
      return { place: 'vm', via: 'unset' };
    },

    onChange(cb) {
      listeners.add(cb);
      attachUpstream();
      return () => {
        listeners.delete(cb);
        detachUpstreamIfIdle();
      };
    },
  };
}
