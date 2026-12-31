import type { EgressInfo, TopologyExit, TopologyNamespace } from '@cosyee/shared';
import { fault, type NamespaceNetwork } from '../engine/contract.js';
import { browserBlocked, type Gateway, type GatewayDriver, type Outbound } from './gateway.js';
import type { Configuration, Namespace } from './store.js';
import { LoginTargets, type ActiveLogin } from '../accounts/loginTargets.js';

type State = EgressInfo['state'];
interface Space {
  netns?: string;
  gateway?: Gateway;
  exit?: TopologyExit;
  state: State;
  timer?: NodeJS.Timeout;
  opening?: Promise<{ netns: string }>;
  /** 正在进行的这次建立不允许启动虚拟机（后台读取或自动重试发起） */
  passive?: boolean;
  exited?: boolean;
  /** 已连通后连续核验失败的次数 */
  misses?: number;
}

/** 大流量占满带宽时核验请求会超时。流量仍只走原节点，连续失败到这个次数才判故障。 */
const VERIFY_MISSES = 3;

interface BrowserLease {
  key: string;
  namespaceId: string;
  netns: string;
  parentNetns: string;
  gateway?: Gateway;
  closed: boolean;
  closing?: Promise<void>;
}

function blocked() {
  return fault('EGRESS_BLOCKED', '网络出口不可用，已阻断网络', { retryable: true });
}

export const expiredReason = '线路已过期，续期后刷新订阅即可恢复';
export function expired(c: Configuration, id: string) {
  const sub = c.nodes.find(n => n.id === id)?.subscriptionId;
  const until = sub ? c.subscriptions.find(s => s.id === sub)?.expiresAt : undefined;
  return until != null && until <= Date.now();
}

export function changedSpaces(before: Configuration, after: Configuration) {
  const next = new Map(after.namespaces.map(n => [n.id, n.nodeId]));
  const available = (c: Configuration) => {
    const stale = new Set(c.subscriptions.filter(s => s.expiresAt != null && s.expiresAt <= Date.now()).map(s => s.id));
    return new Map(c.nodes.map(n => [n.id, n.subscriptionId && stale.has(n.subscriptionId) ? null : n.proxy]));
  };
  const oldNodes = available(before);
  const newNodes = available(after);
  return new Set(before.namespaces.filter(n => n.nodeId !== next.get(n.id) ||
    n.nodeId && JSON.stringify(oldNodes.get(n.nodeId)) !== JSON.stringify(newNodes.get(n.nodeId))).map(n => n.id));
}

export class NamespaceNetworks implements NamespaceNetwork {
  private readonly spaces = new Map<string, Space>();
  private readonly browsers = new Map<string, BrowserLease>();
  private readonly browserQueue = new Map<string, Promise<unknown>>();
  private readonly listeners = new Set<(id: string, state: State) => void>();
  private readonly paused = new Set<string>();
  private readonly faults = new Set<string>();
  private closed = false;
  private generation = 0;

  readonly loginTargets = new LoginTargets((target, opening) => {
    const { namespaceId: id, route } = target;
    if (opening) {
      if (this.closed || route.place !== 'vm' || (route.via !== 'direct' && route.via !== 'node')) throw blocked();
      if (route.via === 'node' && expired(this.config(), route.nodeId)) throw fault('EGRESS_BLOCKED', expiredReason);
      const proxy = route.via === 'direct' ? 'direct' : this.config().nodes.find(n => n.id === route.nodeId)?.proxy;
      if (!proxy) throw blocked();
      this.temporary.set(id, { target, space: { id, name: '登录出口', kind: route.via,
        nodeId: route.via === 'node' ? route.nodeId : null } });
    } else {
      this.temporary.delete(id);
      this.faults.delete(id);
      const cleanup = this.switch(new Set([id]), async () => {});
      this.retiring.add(cleanup);
      void cleanup.catch(() => console.error('[login-network] cleanup-failed')).finally(() => this.retiring.delete(cleanup));
    }
    this.loginChanged(target);
  });
  private readonly temporary = new Map<string, { target: ActiveLogin; space: Namespace }>();
  private readonly retiring = new Set<Promise<void>>();

  constructor(private driver: GatewayDriver, private config: () => Configuration,
    private loginChanged: (target: ActiveLogin) => void = () => {}) {}

  private expiry?: NodeJS.Timeout;
  private scheduleExpiry() {
    clearTimeout(this.expiry);
    if (this.closed || !this.spaces.size) return;
    // 时刻取在扫描之前：扫描途中才过期的线路仍会进入下面的定时器。
    const now = Date.now();
    // 重排会取消已到点但还没执行的定时器，所以每次都先停掉已过期的出口。
    for (const [id, s] of this.spaces) {
      const node = this.namespace(id)?.nodeId;
      if (!node || !s.gateway && s.state === 'blocked' || !expired(this.config(), node)) continue;
      void this.stop(id, s).catch(() => console.error('[network] expired-stop-failed'));
      this.publish(id, s, 'blocked');
    }
    // 状态通知可能同步触发关停或再次重排。
    clearTimeout(this.expiry);
    if (this.closed || !this.spaces.size) return;
    let next = Infinity;
    for (const { expiresAt } of this.config().subscriptions)
      if (expiresAt != null && expiresAt > now) next = Math.min(next, expiresAt);
    if (!Number.isFinite(next)) return;
    this.expiry = setTimeout(() => this.scheduleExpiry(), Math.min(Math.max(next - Date.now(), 0), 0x7fffffff));
    this.expiry.unref();
  }

  loginTarget(id: string) { return this.temporary.get(id)?.target; }

  private namespace(id: string) {
    return this.temporary.get(id)?.space ?? this.config().namespaces.find(n => n.id === id);
  }

  /** 没有出口时返回空值；只有内置直连分组才会得到直连，节点缺失不会。 */
  private proxy(id: string): Outbound | null | undefined | '' {
    const c = this.config();
    const space = this.namespace(id);
    if (space?.kind === 'direct') return 'direct';
    const nodeId = space?.nodeId;
    return nodeId && !expired(c, nodeId) ? c.nodes.find(n => n.id === nodeId)?.proxy : undefined;
  }

  private requireBrowserTarget(
    namespaceId: string, parentNetns: string, generation: number,
    expected?: { space: Space; gateway: Gateway; proxy: Outbound },
  ) {
    if (this.closed || this.generation !== generation || this.paused.has(namespaceId)) throw browserBlocked();
    const proxy = this.proxy(namespaceId);
    const space = this.spaces.get(namespaceId);
    if (!proxy || !space || space.netns !== parentNetns || space.state !== 'ok' || space.exited || !space.gateway) {
      throw browserBlocked();
    }
    const gateway = space.gateway;
    if (expected && (space !== expected.space || gateway !== expected.gateway || proxy !== expected.proxy)) {
      throw browserBlocked();
    }
    return { space, gateway, proxy };
  }

  private closeBrowser(lease: BrowserLease): Promise<void> {
    if (lease.closed) return Promise.resolve();
    if (lease.closing) return lease.closing;
    const gateway = lease.gateway;
    if (!gateway) {
      lease.closed = true;
      if (this.browsers.get(lease.key) === lease) this.browsers.delete(lease.key);
      return Promise.resolve();
    }
    const pending = (async () => {
      await gateway.stop();
      if (lease.gateway === gateway) {
        lease.gateway = undefined;
        lease.closed = true;
        if (this.browsers.get(lease.key) === lease) this.browsers.delete(lease.key);
      }
    })();
    lease.closing = pending;
    const clear = () => { if (lease.closing === pending) lease.closing = undefined; };
    void pending.then(clear, clear);
    return pending;
  }

  private async stopBrowsers(id: string): Promise<void> {
    const results = await Promise.allSettled(
      [...this.browsers.values()].filter(lease => lease.namespaceId === id).map(lease => this.closeBrowser(lease)),
    );
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  private serializeBrowser<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.browserQueue.get(key) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    const tail = run.then(() => {}, () => {});
    this.browserQueue.set(key, tail);
    void tail.then(() => { if (this.browserQueue.get(key) === tail) this.browserQueue.delete(key); });
    return run;
  }

  state(id: string): State {
    if (this.closed || !this.proxy(id)) return 'blocked';
    if (this.paused.has(id)) return 'applying';
    return this.spaces.get(id)?.state ?? (this.faults.has(id) ? 'fault' : 'idle');
  }

  view(id: string): TopologyNamespace {
    const { name, nodeId, kind } = this.namespace(id)!;
    const state = this.state(id);
    const reason = nodeId && this.config().deleted?.includes(nodeId) ? '线路已删除'
      : nodeId && expired(this.config(), nodeId) ? expiredReason
      : state === 'blocked' ? '没有可用节点，已断网'
      : state === 'fault' ? kind === 'direct' ? '本机网络不通，已断网' : '网关或节点故障，已断网' : undefined;
    return { id, name, ...(kind && { kind }), nodeId, state, reason, exit: this.spaces.get(id)?.exit };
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
    if (this.closed || this.spaces.get(id) !== s || this.paused.has(id) || !this.proxy(id)) return;
    s.timer = setTimeout(() => {
      // 自动核验和重试不是真实使用：不启动虚拟机，也不刷新空闲计时。
      void this.connect(id, true, { startVm: false }).catch(() => {});
    }, s.state === 'ok' && !s.misses ? 60_000 : 10_000);
    s.timer.unref();
  }

  private async stop(id: string, s: Space) {
    clearTimeout(s.timer);
    const gw = s.gateway;
    if (gw) {
      // 主动停止前先摘掉引用，避免 exited 回调把这次正常停止当成故障并重试。
      s.gateway = undefined;
    }
    const tasks: Promise<void>[] = [];
    if (gw) {
      try { tasks.push(gw.stop()); } catch (error) { tasks.push(Promise.reject(error)); }
    }
    for (const lease of [...this.browsers.values()]) {
      if (lease.namespaceId === id) tasks.push(this.closeBrowser(lease));
    }
    const results = await Promise.allSettled(tasks);
    clearTimeout(s.timer);
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  private async start(id: string, s: Space, proxy: Outbound, o?: { startVm?: boolean }) {
    try {
      const running = !!s.gateway && s.state === 'ok';
      if (!running) {
        this.publish(id, s, 'applying');
        await this.stop(id, s);
        s.netns ??= await this.driver.create(o);
        if (this.spaces.get(id) !== s || this.closed || this.paused.has(id) || !this.proxy(id)) throw blocked();
        const gateway = await this.driver.start(s.netns, proxy);
        s.gateway = gateway;
        if (!this.proxy(id)) throw blocked();
        s.misses = 0;
        s.exited = false;
        void gateway.exited.then(() => {
          if (s.gateway !== gateway) return;
          s.exited = true;
          s.gateway = undefined;
          if (this.spaces.get(id) !== s) return;
          this.publish(id, s, 'fault');
          void this.stopBrowsers(id).catch(() => {});
          this.monitor(id, s);
        });
      }
      const gateway = s.gateway!;
      let exit: TopologyExit;
      try { exit = await gateway.verify(); } catch (error) {
        s.misses = (s.misses ?? 0) + 1;
        const alive = this.spaces.get(id) === s && gateway === s.gateway && !s.exited && !this.paused.has(id) && !this.closed && this.proxy(id);
        if (!running || !alive || s.misses >= VERIFY_MISSES) throw error;
        return { netns: s.netns! };
      }
      s.misses = 0;
      if (this.spaces.get(id) !== s || gateway !== s.gateway || this.paused.has(id) || this.closed || !this.proxy(id)) throw blocked();
      s.exit = exit;
      this.publish(id, s, 'ok');
      return { netns: s.netns! };
    } catch {
      this.publish(id, s, 'fault');
      await this.stop(id, s).catch(() => {});
      throw blocked();
    } finally {
      this.monitor(id, s);
    }
  }

  private async connect(id: string, verify: boolean, o?: { startVm?: boolean }) {
    const proxy = this.proxy(id);
    if (!proxy) {
      const node = this.namespace(id)?.nodeId;
      if (node && expired(this.config(), node)) throw fault('EGRESS_BLOCKED', expiredReason);
    }
    if (!proxy || this.closed || this.paused.has(id)) throw blocked();
    this.faults.delete(id);
    const s: Space = this.spaces.get(id) ?? { state: 'idle' };
    const first = !this.spaces.size;
    this.spaces.set(id, s);
    if (first) this.scheduleExpiry();
    if (s.opening) return this.join(id, s, o);
    if (!verify && s.state === 'ok' && s.gateway && s.netns && !s.exited) {
      const gateway = s.gateway;
      // 让已 resolve 的 exited 回调先运行，再复核引用与存活标志，避免返回刚退出的网关。
      await Promise.resolve();
      if (s.opening) return this.join(id, s, o);
      if (!verify && s.state === 'ok' && s.gateway === gateway && !s.exited && s.netns &&
          !this.paused.has(id) && !this.closed && this.proxy(id)) return { netns: s.netns };
    }
    s.passive = o?.startVm === false;
    s.opening = this.start(id, s, proxy, o).finally(() => { s.opening = undefined; });
    return s.opening;
  }

  /**
   * 真实使用加入后台发起的建立：先占住虚拟机再等，后台那次因虚拟机没运行而没建成时再建一次。
   * 只有取占用这一步能启动虚拟机，之后一律按不启动执行，所以等待期间的手动停机不会被重建推翻。
   */
  private async join(id: string, s: Space, o?: { startVm?: boolean }): Promise<{ netns: string }> {
    const opening = s.opening!;
    if (!s.passive || o?.startVm === false) return opening;
    const lease = await this.driver.hold();
    try {
      // 取占用时等过一次空闲停机，旧空间已作废。
      if (this.spaces.get(id) !== s) return await this.connect(id, false, { startVm: false });
      try { return await opening; } catch (error) {
        if (this.spaces.get(id) !== s || s.netns) throw error;
        return await this.connect(id, false, { startVm: false });
      }
    } finally {
      lease.release();
    }
  }

  ensure(id: string, o?: { startVm?: boolean }) {
    return this.connect(id, false, o);
  }

  async attachBrowser(spec: {
    key: string;
    namespaceId: string;
    netns: string;
    parentNetns: string;
    allowDirect: false;
  }): Promise<{ verified: boolean; close(): Promise<void> }> {
    if (!spec || typeof spec !== 'object') throw browserBlocked();
    const { key, namespaceId, netns, parentNetns, allowDirect } = spec;
    if (allowDirect !== false) throw browserBlocked();
    if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(key)) throw browserBlocked();
    if (typeof namespaceId !== 'string' || !namespaceId) throw browserBlocked();
    if (typeof netns !== 'string' || netns !== '/run/netns/browser-' + key) throw browserBlocked();
    if (typeof parentNetns !== 'string' || parentNetns === netns
      || !/^\/run\/netns\/[A-Za-z0-9_-]{1,128}$/.test(parentNetns)) throw browserBlocked();

    return this.serializeBrowser(key, async () => {
      if (this.closed) throw browserBlocked();
      const generation = this.generation;
      this.requireBrowserTarget(namespaceId, parentNetns, generation);
      const existing = this.browsers.get(key);
      if (existing) {
        try { await this.closeBrowser(existing); } catch { throw browserBlocked(); }
      }
      const target = this.requireBrowserTarget(namespaceId, parentNetns, generation);
      const verifyBrowser = this.driver.verifyBrowser?.bind(this.driver);
      if (!verifyBrowser) throw browserBlocked();
      let gateway: Gateway;
      try { gateway = await this.driver.start(netns, target.proxy); } catch { throw browserBlocked(); }
      try {
        this.requireBrowserTarget(namespaceId, parentNetns, generation, target);
      } catch (error) {
        await gateway.stop().catch(() => {});
        throw error;
      }
      const lease: BrowserLease = {
        key, namespaceId, netns, parentNetns, gateway, closed: false,
      };
      this.browsers.set(key, lease);
      void gateway.exited.then(() => {
        if (lease.gateway !== gateway || lease.closing) return;
        lease.gateway = undefined;
        lease.closed = true;
        if (this.browsers.get(key) === lease) this.browsers.delete(key);
      });
      try {
        await verifyBrowser(netns);
        await Promise.resolve();
        this.requireBrowserTarget(namespaceId, parentNetns, generation, target);
        if (lease.gateway !== gateway || lease.closed || this.browsers.get(key) !== lease) {
          throw browserBlocked();
        }
      } catch {
        await this.closeBrowser(lease).catch(() => {});
        throw browserBlocked();
      }
      return { verified: true, close: () => this.closeBrowser(lease) };
    });
  }

  lineChanges(before: Configuration, after: Configuration) {
    const spaces = [...this.temporary.values()].map(t => t.space);
    return changedSpaces({ ...before, namespaces: before.namespaces.concat(spaces) },
      { ...after, namespaces: after.namespaces.concat(spaces) });
  }

  /** 先撤老 TUN，保留 netns 和正在运行的进程，提交后仅重建变过的出口。 */
  async switch(ids: Set<string>, commit: () => Promise<void>) {
    const active = [...ids].filter(id => this.spaces.has(id));
    for (const id of ids) this.paused.add(id);
    try {
      for (const id of active) {
        const s = this.spaces.get(id)!;
        await s.opening?.catch(() => {});
        await this.stop(id, s);
        this.publish(id, s, 'applying');
      }
      await commit();
    } finally {
      this.scheduleExpiry();
      for (const id of ids) this.paused.delete(id);
      for (const id of active) {
        const s = this.spaces.get(id);
        if (!s) continue;
        if (!this.namespace(id)) {
          this.spaces.delete(id);
          this.faults.delete(id);
          if (s.netns) await this.driver.remove(s.netns).catch(() => {});
        } else if (this.proxy(id)) {
          void this.ensure(id, { startVm: false }).catch(() => {});
        } else this.publish(id, s, 'blocked');
      }
    }
  }

  /** 测速独占临时 netns，绝不改动业务中的网关。 */
  async test(proxy: Outbound, signal?: AbortSignal) {
    if (this.closed || signal?.aborted) throw blocked();
    const netns = await this.driver.create(signal ? { startVm: false } : undefined);
    try {
      signal?.throwIfAborted();
      const gateway = await this.driver.start(netns, proxy);
      let abort: (() => void) | undefined;
      try {
        signal?.throwIfAborted();
        const start = Date.now();
        const exit = await (signal ? Promise.race([gateway.verify(), new Promise<never>((_, reject) => {
          abort = () => reject(blocked());
          signal.addEventListener('abort', abort, { once: true });
        })]) : gateway.verify());
        return { exit, latencyMs: Date.now() - start };
      } finally {
        if (abort) signal?.removeEventListener('abort', abort);
        await gateway.stop();
      }
    } finally {
      await this.driver.remove(netns);
    }
  }

  /** 重启后只恢复到待核验，不复用旧出口。 */
  ready() {
    for (const id of [...this.faults]) {
      this.faults.delete(id);
      for (const cb of this.listeners) cb(id, this.state(id));
    }
  }

  /**
   * 虚拟机已经退出，原有 netns、网关和浏览器租约全部失效。
   * - `fault`（默认）：异常退出或缺失，标为故障，不自动重连。
   * - `idle`：主动停止，回到待用；下次 ensure 必须新建 netns/网关并重新核验。
   */
  reset(mode: 'fault' | 'idle' = 'fault') {
    clearTimeout(this.expiry);
    this.generation++;
    for (const lease of this.browsers.values()) {
      lease.gateway = undefined;
      lease.closed = true;
      lease.closing = undefined;
    }
    this.browsers.clear();
    const affected = new Set<string>();
    for (const [id, s] of this.spaces) {
      clearTimeout(s.timer);
      s.exited = true;
      s.gateway = undefined;
      affected.add(id);
    }
    this.spaces.clear();
    for (const binding of this.config().bindings) affected.add(binding.namespaceId);
    const namespaces = new Set([...this.temporary.keys(), ...this.config().namespaces.map(n => n.id)]);
    for (const id of affected) {
      if (!namespaces.has(id)) continue;
      if (mode === 'idle') this.faults.delete(id);
      else this.faults.add(id);
      for (const cb of this.listeners) cb(id, this.state(id));
    }
  }

  async close() {
    this.closed = true;
    clearTimeout(this.expiry);
    await Promise.allSettled(this.retiring);
    this.generation++;
    const spaces = [...this.spaces.entries()];
    const ids = new Set(spaces.map(([id]) => id));
    const mutations: Promise<void>[] = spaces.map(async ([id, s]) => {
      await s.opening?.catch(() => {});
      await this.stop(id, s);
      if (s.netns) await this.driver.remove(s.netns);
    });
    for (const lease of [...this.browsers.values()]) {
      if (!ids.has(lease.namespaceId)) mutations.push(this.closeBrowser(lease));
    }
    const results = await Promise.allSettled(mutations);
    this.spaces.clear();
    this.browsers.clear();
    this.faults.clear();
    this.listeners.clear();
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
}
