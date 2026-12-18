import type { EgressInfo, TopologyExit, TopologyNamespace } from '@cosyee/shared';
import { fault, type NamespaceNetwork } from '../engine/contract.js';
import type { Gateway, GatewayDriver } from './gateway.js';
import type { ProxySpec } from './nodes.js';
import type { Configuration } from './store.js';

type State = EgressInfo['state'];
interface Space {
  netns?: string;
  gateway?: Gateway;
  exit?: TopologyExit;
  state: State;
  timer?: NodeJS.Timeout;
  opening?: Promise<{ netns: string }>;
  exited?: boolean;
}

function blocked() {
  return fault('EGRESS_BLOCKED', '网络出口不可用，已阻断网络', { retryable: true });
}

export function changedSpaces(before: Configuration, after: Configuration) {
  const next = new Map(after.namespaces.map(n => [n.id, n.nodeId]));
  const oldNodes = new Map(before.nodes.map(n => [n.id, n.proxy]));
  const newNodes = new Map(after.nodes.map(n => [n.id, n.proxy]));
  return new Set(before.namespaces.filter(n => n.nodeId !== next.get(n.id) ||
    n.nodeId && JSON.stringify(oldNodes.get(n.nodeId)) !== JSON.stringify(newNodes.get(n.nodeId))).map(n => n.id));
}

export class NamespaceNetworks implements NamespaceNetwork {
  private readonly spaces = new Map<string, Space>();
  private readonly listeners = new Set<(id: string, state: State) => void>();
  private readonly paused = new Set<string>();
  private readonly faults = new Set<string>();
  private closed = false;

  constructor(private driver: GatewayDriver, private config: () => Configuration) {}

  private proxy(id: string) {
    const c = this.config();
    const nodeId = c.namespaces.find(n => n.id === id)?.nodeId;
    return nodeId && c.nodes.find(n => n.id === nodeId)?.proxy;
  }

  state(id: string): State {
    if (this.closed || !this.proxy(id)) return 'blocked';
    if (this.paused.has(id)) return 'applying';
    return this.spaces.get(id)?.state ?? (this.faults.has(id) ? 'fault' : 'idle');
  }

  view(id: string): TopologyNamespace {
    const { name, nodeId } = this.config().namespaces.find(n => n.id === id)!;
    const state = this.state(id);
    const reason = state === 'blocked' ? '没有可用节点，已断网' : state === 'fault' ? '网关或节点故障，已断网' : undefined;
    return { id, name, nodeId, state, reason, exit: this.spaces.get(id)?.exit };
  }

  onState(cb: (id: string, state: State) => void) {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }

  private publish(id: string, space: Space, state: State) {
    space.state = state;
    if (state !== 'ok') space.exit = undefined;
    for (const cb of this.listeners) cb(id, this.state(id));
  }

  private monitor(id: string, s: Space) {
    clearTimeout(s.timer);
    if (this.closed || this.paused.has(id) || !this.proxy(id)) return;
    s.timer = setTimeout(() => {
      void this.connect(id, true).catch(() => {});
    }, s.state === 'ok' ? 60_000 : 10_000);
    s.timer.unref();
  }

  private async stop(s: Space) {
    clearTimeout(s.timer);
    const gw = s.gateway;
    if (!gw) return;
    // 主动停止前先摘掉引用，避免 exited 回调把这次正常停止当成故障并重试。
    s.gateway = undefined;
    await gw.stop();
    clearTimeout(s.timer);
  }

  private async start(id: string, s: Space, proxy: ProxySpec) {
    try {
      if (!s.gateway || s.state !== 'ok') {
        this.publish(id, s, 'applying');
        await this.stop(s);
        s.netns ??= await this.driver.create();
        const gateway = await this.driver.start(s.netns, proxy);
        s.gateway = gateway;
        s.exited = false;
        void gateway.exited.then(() => {
          if (s.gateway !== gateway) return;
          s.exited = true;
          s.gateway = undefined;
          if (this.spaces.get(id) !== s) return;
          this.publish(id, s, 'fault');
          this.monitor(id, s);
        });
      }
      const gateway = s.gateway;
      const exit = await gateway.verify();
      if (gateway !== s.gateway || this.paused.has(id) || this.closed) throw blocked();
      s.exit = exit;
      this.publish(id, s, 'ok');
      return { netns: s.netns! };
    } catch {
      this.publish(id, s, 'fault');
      await this.stop(s).catch(() => {});
      throw blocked();
    } finally {
      this.monitor(id, s);
    }
  }

  private async connect(id: string, verify: boolean) {
    const proxy = this.proxy(id);
    if (!proxy || this.closed || this.paused.has(id)) throw blocked();
    this.faults.delete(id);
    const s: Space = this.spaces.get(id) ?? { state: 'idle' };
    this.spaces.set(id, s);
    if (s.opening) return s.opening;
    if (!verify && s.state === 'ok' && s.gateway && s.netns && !s.exited) {
      const gateway = s.gateway;
      // 让已 resolve 的 exited 回调先运行，再复核引用与存活标志，避免返回刚退出的网关。
      await Promise.resolve();
      if (s.opening) return s.opening;
      if (!verify && s.state === 'ok' && s.gateway === gateway && !s.exited && s.netns &&
          !this.paused.has(id) && !this.closed && this.proxy(id)) return { netns: s.netns };
    }
    s.opening = this.start(id, s, proxy).finally(() => { s.opening = undefined; });
    return s.opening;
  }

  ensure(id: string) {
    return this.connect(id, false);
  }

  /** 先撤老 TUN，保留 netns 和正在运行的进程，提交后仅重建变过的出口。 */
  async switch(ids: Set<string>, commit: () => Promise<void>) {
    const active = [...ids].filter(id => this.spaces.has(id));
    for (const id of ids) this.paused.add(id);
    try {
      for (const id of active) {
        const s = this.spaces.get(id)!;
        await s.opening?.catch(() => {});
        await this.stop(s);
        this.publish(id, s, 'applying');
      }
      await commit();
    } finally {
      for (const id of ids) this.paused.delete(id);
      for (const id of active) {
        const s = this.spaces.get(id);
        if (!s) continue;
        if (!this.config().namespaces.some(n => n.id === id)) {
          this.spaces.delete(id);
          this.faults.delete(id);
          if (s.netns) await this.driver.remove(s.netns).catch(() => {});
        } else if (this.proxy(id)) {
          void this.ensure(id).catch(() => {});
        } else this.publish(id, s, 'blocked');
      }
    }
  }

  /** 测速独占临时 netns，绝不改动业务中的网关。 */
  async test(proxy: ProxySpec) {
    if (this.closed) throw blocked();
    const netns = await this.driver.create();
    try {
      const gateway = await this.driver.start(netns, proxy);
      try {
        const start = Date.now();
        const exit = await gateway.verify();
        return { exit, latencyMs: Date.now() - start };
      } finally {
        await gateway.stop();
      }
    } finally {
      await this.driver.remove(netns);
    }
  }

  /** 虚拟机已经退出，原有 netns 句柄全部失效。 */
  reset() {
    const affected = new Set<string>();
    for (const [id, s] of this.spaces) {
      clearTimeout(s.timer);
      s.gateway = undefined;
      affected.add(id);
    }
    this.spaces.clear();
    for (const binding of this.config().bindings) affected.add(binding.namespaceId);
    const namespaces = new Set(this.config().namespaces.map(n => n.id));
    for (const id of affected) {
      if (!namespaces.has(id)) continue;
      this.faults.add(id);
      for (const cb of this.listeners) cb(id, this.state(id));
    }
  }

  async close() {
    this.closed = true;
    await Promise.all([...this.spaces.values()].map(async s => {
      await s.opening?.catch(() => {});
      await this.stop(s);
      if (s.netns) await this.driver.remove(s.netns);
    }));
    this.spaces.clear();
    this.faults.clear();
    this.listeners.clear();
  }
}
