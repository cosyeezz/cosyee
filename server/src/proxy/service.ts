// 代理服务：设置 → 网关 → 上游解析与健康检查 → 出口探测 → 发布运行时快照（环境变量、全局 dispatcher、注入点）。
import { isDeepStrictEqual } from 'node:util';
import type { ProxyReadiness, ProxyBrief, ProxyExitInfo, ProxyKernelView, ProxySettings, ProxyStatus, ProxyUpstreamHealth, ServerMsg } from '@cosyee/shared';
import type { VaultService } from '../vault/index.js';
import { readSystemProxy } from '../android/sysproxy.js';
import { installGlobalDispatcher } from './dispatcher.js';
import { applyProxyEnv } from './env.js';
import { ProxyMonitor } from './monitor/index.js';
import { selfCheck } from './selfcheck.js';
import type { ProxySelfCheckResult } from '@cosyee/shared';
import { gatewayFetcher, probe204, probeExit } from './exit.js';
import { createRouteMatcher, ProxyGateway, type GatewayRoute, type RouteMatcher } from './gateway.js';
import { KernelManager, type KernelManagerDeps } from './kernel/manager.js';
import { SubscriptionSecrets } from './kernel/secrets.js';
import { RulesManager, type RulesDeps } from './rules.js';
import { chromeNeedsRestart, getProxyRuntime, setProxyReadiness, setProxyRuntime, PROXY_WAIT_MS } from './runtime.js';
import { effectiveDirect, mergeSettings, ProxySettingsStore } from './settings.js';
import { describeUpstream, parseUpstream, upstreamTcpOk, type Upstream } from './upstream.js';

const TCP_CHECK_MS = 5_000;
const HTTP_CHECK_MS = 60_000;
const SYSTEM_REFRESH_MS = 30_000;
const EXIT_REFRESH_MS = 10 * 60_000;

export interface ProxyServiceDeps {
  upstreamWaitMs?: number;
  broadcast?: (m: ServerMsg) => void;
  store?: ProxySettingsStore;
  readSystemProxy?: () => Promise<string | null>;
  gateway?: (route: () => GatewayRoute) => ProxyGateway;
  /** 默认开启：真实安装全局 dispatcher、写 process.env；测试关掉 */
  applyGlobals?: boolean;
  /** 默认开启：启动定时健康检查 */
  timers?: boolean;
  probeExit?: (port: number, signal?: AbortSignal, generation?: number) => Promise<ProxyExitInfo>;
  probe204?: (port: number, signal?: AbortSignal, generation?: number) => Promise<boolean>;
  now?: () => number;
  secrets?: SubscriptionSecrets;
  /** 测试注入：替换内核管理器的部分依赖 */
  rules?: Pick<RulesDeps, 'dir' | 'fetch'>;
  kernel?: Partial<KernelManagerDeps>;
}

export class ProxyService {
  // 同一轮启动共用截止时间。Vault 补齐订阅后再次 apply 不延长已有请求的等待。
  private cold?: { wait: (retry: boolean) => Promise<boolean>; finish: (ready: boolean) => void };

  private beginColdStart(): void {
    if (this.lifecycle.stopped || this.settings.mode !== 'kernel' || this.cold) return;
    const pending = new Set<(ready: boolean) => void>();
    let logged = false;
    let completed: boolean | undefined;
    const timer = setTimeout(() => {
      if (pending.size) console.warn(`[proxy] 冷启动等待上游超时 ${pending.size} 次`);
      finish(false);
    }, this.deps.upstreamWaitMs ?? 15_000).unref();
    const finish = (ready: boolean) => {
      clearTimeout(timer);
      completed = ready;
      this.cold = undefined;
      for (const wake of pending) wake(ready);
    };
    this.cold = {
      finish,
      wait: retry => new Promise<boolean>(resolve => {
        if (completed !== undefined) return resolve(completed && this.settings.mode === 'kernel');
        if (!logged) {
          logged = true;
          console.info('[proxy] 冷启动首个请求等待上游');
        }
        const wake = (ready: boolean) => {
          clearTimeout(poll);
          pending.delete(wake);
          resolve(ready);
        };
        const poll = retry ? setTimeout(() => wake(true), 100) : undefined;
        pending.add(wake);
      }),
    };
  }

  private settings: ProxySettings;
  private readonly store: ProxySettingsStore;
  private readiness: ProxyReadiness;
  private activatedAt = 0;
  private failures = 0;
  private retryAt = 0;
  private retryDelay = TCP_CHECK_MS;
  // 跨 await 持有本轮对象，显式重启不能让上一轮的回调恢复执行。
  private lifecycle: { stopped: boolean; listening?: Promise<void> } = { stopped: false };
  private gatewayError?: string;
  private gateway: ProxyGateway | null = null;
  private portChanged = false;
  private matcher: RouteMatcher;
  readonly rules: RulesManager;
  private upstream: Upstream | null = null;
  private upstreamError: string | undefined;
  private systemCheckedAt = 0;
  private health: ProxyUpstreamHealth = { upstream: null, reachable: null, tcpCheckedAt: null, httpCheckedAt: null, httpOk: null };
  private exit: ProxyExitInfo | null = null;
  private exitAt = 0;
  private timers: NodeJS.Timeout[] = [];
  private upstreamGeneration = 0;
  private systemReadGeneration = 0;
  private exitProbing: Promise<void> | null = null;
  private probes = new AbortController();
  private readonly now: () => number;
  private readonly secrets: SubscriptionSecrets;
  readonly kernel: KernelManager;
  readonly monitor = new ProxyMonitor(() => ({
    matcher: this.matcher, upstream: this.upstream, direct: this.directSockets(), kernel: this.kernel.pids(),
    pending: this.pendingDirect(), selfPid: process.pid,
  }), events => this.deps.broadcast?.({ t: 'proxy.leaks', count: events.length }));
  lastCheck: ProxySelfCheckResult | null = null;

  async check(ws: string | undefined) {
    return this.lastCheck = await selfCheck(this.status(), {
      ws, monitor: () => this.monitor.view(),
      gateway: async port => (await (this.deps.probeExit ?? defaultProbeExit)(port, this.probes.signal, this.upstreamGeneration)).ip,
    });
  }

  constructor(private readonly deps: ProxyServiceDeps = {}) {
    this.store = deps.store ?? new ProxySettingsStore();
    this.settings = this.store.load();
    this.now = deps.now ?? Date.now;
    this.activatedAt = this.now();
    this.readiness = { state: this.settings.mode === 'off' ? 'off' : 'connecting', since: this.activatedAt };
    if (deps.applyGlobals !== false) installGlobalDispatcher();
    this.rules = new RulesManager({
      ...deps.rules,
      settings: () => this.settings.rules,
      gatewayPort: () => this.settings.mode !== 'off' && this.upstream && this.health.reachable ? this.gateway?.port ?? null : null,
      readSystemProxy: deps.readSystemProxy,
      onChange: () => {
        this.matcher = this.buildMatcher();
        this.gateway?.revokeDisallowedDirect();
      },
    });
    this.matcher = this.buildMatcher();
    this.secrets = deps.secrets ?? new SubscriptionSecrets();
    this.kernel = new KernelManager({
      getKernel: () => this.settings.kernel,
      setKernel: (k) => {
        this.settings = { ...this.settings, kernel: k };
        this.store.save(this.settings);
      },
      active: () => this.settings.mode === 'kernel',
      secrets: this.secrets,
      bootstrap: () => ({ gatewayPort: this.settings.mode !== 'off' && this.upstream && this.health.reachable ? (this.gateway?.port ?? null) : null }),
      onChange: () => void this.onKernelChange(),
      onStarting: () => this.beginColdStart(),
      onStop: () => this.cold?.finish(false),
      ...deps.kernel,
    });
    if (deps.applyGlobals !== false) this.publish();
    this.kernel.load();
  }

  /** vault 创建后挂上：订阅敏感数据改存 vault（首次启用时迁移） */
  attachVault(vault: VaultService): void {
    this.secrets.attachVault(vault, () => {
      if (this.lifecycle.stopped) return;
      this.kernel.load();
      if (this.settings.mode === 'kernel') {
        this.beginColdStart();
        void this.kernel.apply();
      }
    });
  }

  kernelView(): ProxyKernelView {
    return this.kernel.view();
  }

  private kernelChanging: Promise<void> | null = null;

  /** 内核就绪 / 退出 / 切节点：重新解析上游并检查 */
  private async onKernelChange(): Promise<void> {
    if (this.lifecycle.stopped || this.settings.mode !== 'kernel') return;
    if (this.gatewayError) return this.retryGateway();
    const run = this.lifecycle;
    // 只合并健康检查，不能漏掉检查期间到达的就绪事件。
    await this.resolveUpstream();
    if (run.stopped) return;
    this.publish();
    const generation = this.upstreamGeneration;
    this.kernelChanging ??= this.tcpCheck().finally(() => {
      if (generation === this.upstreamGeneration) this.kernelChanging = null;
    });
    return this.kernelChanging;
  }

  private buildMatcher(): RouteMatcher {
    return createRouteMatcher(this.settings, this.rules);
  }

  getSettings(): ProxySettings {
    return structuredClone(this.settings);
  }

  /** 网关路由快照 */
  route(): GatewayRoute & { matcher: RouteMatcher } {
    return { generation: this.upstreamGeneration, waitUpstream: this.cold?.wait, mode: this.settings.mode, matcher: this.matcher, upstream: this.upstream, upstreamError: this.upstreamError };
  }

  async start(): Promise<void> {
    if (this.lifecycle.stopped) {
      this.lifecycle = { stopped: false };
      this.gatewayError = undefined;
    }
    const run = this.lifecycle;
    this.kernel.resume();
    this.beginColdStart();
    this.rules.load();
    if (this.settings.mode !== 'off') await this.activate();
    else this.publish(); // 关闭代理时也要恢复委派直连设置，供历史事件过滤使用。
    if (run.stopped) return;
    this.monitor.configure(this.settings, this.deps.timers);
    if (this.settings.mode === 'kernel') void this.kernel.apply();
    if (this.deps.timers !== false) this.kernel.startTimers();
    if (this.deps.timers !== false) this.rules.startTimers();
    if (this.deps.timers !== false) {
      this.timers.push(setInterval(() => void this.tick(), TCP_CHECK_MS).unref());
      this.timers.push(setInterval(() => void this.httpCheck(), HTTP_CHECK_MS).unref());
    }
  }

  async stop(): Promise<void> {
    this.lifecycle.stopped = true;
    this.systemReadGeneration++;
    this.cold?.finish(false);
    this.rules.stop();
    this.monitor.stop();
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    // 等待内核退出前就撤销路由和探测，任一关闭失败仍等另一方完成。
    this.upstream = null;
    this.resetUpstreamState();
    const gateway = this.gateway;
    this.gateway = null;
    this.gatewayError = this.settings.mode === 'off' ? undefined : '代理服务已停止';
    const closing = Promise.allSettled([gateway?.close(), this.kernel.stop()]);
    this.publish();
    const errors = (await closing).filter(r => r.status === 'rejected').map(r => r.reason);
    if (errors.length > 1) throw new AggregateError(errors, '网关和代理内核关闭失败');
    if (errors.length) throw errors[0];
  }

  /** 进程退出钩子：同步杀掉内核 */
  killSync(): void {
    this.rules.stop();
    this.monitor.stop();
    this.kernel.killSync();
  }

  async updateWithStatus(patch: Record<string, unknown>) {
    const before = this.getSettings();
    const settings = await this.update(patch);
    const keys = ['mode', 'customUrl', 'directCidrs', 'directDomains'] as const;
    const restartRequired = keys.some(key => JSON.stringify(before[key]) !== JSON.stringify(settings[key]));
    return { settings, status: this.status(), restartRequired };
  }

  /** 保存设置并即时生效 */
  async update(patch: Record<string, unknown>): Promise<ProxySettings> {
    const run = this.lifecycle;
    if (run.stopped) throw new Error('代理服务已停止');
    const next = mergeSettings(this.settings, patch);
    const prevRules = this.settings.rules;
    const prevMode = this.settings.mode;
    const upstreamChanged = next.mode !== prevMode || (next.mode === 'custom' && next.customUrl !== this.settings.customUrl);
    this.store.save(next);
    this.settings = next;
    if (upstreamChanged) {
      this.systemReadGeneration++;
      this.upstream = null;
      this.upstreamError = undefined;
      this.resetUpstreamState();
      this.retryDelay = TCP_CHECK_MS;
    }
    if (next.mode !== prevMode && (prevMode === 'kernel' || next.mode === 'kernel')) {
      this.cold?.finish(false);
      this.beginColdStart();
    }
    this.matcher = this.buildMatcher();
    this.gateway?.revokeDisallowedDirect();
    if (this.settings.mode !== 'off') await this.activate();
    else {
      this.gatewayError = undefined;
      this.upstream = null;
      this.upstreamError = undefined;
      this.health = { upstream: null, reachable: null, tcpCheckedAt: null, httpCheckedAt: null, httpOk: null };
      this.publish();
    }
    if (run.stopped) return this.getSettings();
    if (next.mode !== prevMode && (next.mode === 'kernel' || prevMode === 'kernel')) void this.kernel.apply();
    this.monitor.configure(this.settings, this.deps.timers);
    if (patch.rules !== undefined || (upstreamChanged && this.deps.timers !== false)) this.rules.refreshDue(prevRules);
    return this.getSettings();
  }

  /** 确保网关在跑、解析上游、发布运行时 */
  private async activate(): Promise<void> {
    const run = this.lifecycle;
    this.activatedAt = this.now();
    this.retryAt = Infinity;
    this.publish();
    try {
      // 只合并同一轮的监听，系统代理读取仍按各自的请求顺序生效。
      run.listening ??= this.ensureGateway().finally(() => { run.listening = undefined; });
      await run.listening;
      if (run.stopped || this.settings.mode === 'off') return;
      this.retryDelay = TCP_CHECK_MS;
      this.gatewayError = undefined;
    } catch (e) {
      if (run.stopped) return;
      this.retryAt = this.now() + this.retryDelay;
      this.retryDelay = Math.min(60_000, this.retryDelay * 2);
      this.gatewayError = String(e);
      this.upstream = null;
      this.health = { upstream: null, reachable: false, tcpCheckedAt: null, httpCheckedAt: null, httpOk: null, error: this.gatewayError };
      this.publish();
      return;
    }
    if (await this.resolveUpstream(true) === false || run.stopped) return;
    this.publish();
    const upstreamGeneration = this.upstreamGeneration;
    await this.tcpCheck();
    if (upstreamGeneration === this.upstreamGeneration) void this.refreshExit();
  }

  private async ensureGateway(): Promise<void> {
    if (this.gateway?.running) return;
    const run = this.lifecycle;
    const gw = (this.deps.gateway ?? ((route) => new ProxyGateway({ route, onUpstreamError: () => this.markUnreachable() })))(() => this.route());
    const want = this.settings.gatewayPort;
    let port: number;
    try {
      port = await gw.listen(want);
    } catch (e) {
      if (run.stopped) return;
      if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE' || want === 0) throw e;
      port = await gw.listen(0);
      if (run.stopped) return gw.close();
      this.portChanged = true;
      console.warn(`[proxy] 网关端口 ${want} 被占用，改用 ${port}；已运行的会话需要重启`);
    }
    if (run.stopped) return gw.close();
    this.gateway = gw;
    console.info(`[proxy] 网关监听 127.0.0.1:${port}`);
    if (port !== this.settings.gatewayPort) {
      this.settings = { ...this.settings, gatewayPort: port };
      this.store.save(this.settings);
    }
  }

  private resetUpstreamState(): void {
    this.upstreamGeneration++;
    this.gateway?.revokeUpstream();
    this.kernelChanging = null;
    this.exitProbing = null;
    this.probes.abort();
    this.probes = new AbortController();
    this.exit = null;
    this.exitAt = 0;
    this.failures = 0;
    this.health = { upstream: describeUpstream(this.upstream), reachable: null, tcpCheckedAt: null, httpOk: null, httpCheckedAt: null };
  }

  private async resolveUpstream(force = false): Promise<void | false> {
    const mode = this.settings.mode;
    const before = this.upstream;
    if (mode === 'custom') {
      this.upstream = parseUpstream(this.settings.customUrl);
      this.upstreamError = this.upstream ? undefined : '自定义代理地址不合法';
    } else if (mode === 'system') {
      if (!force && this.now() - this.systemCheckedAt < SYSTEM_REFRESH_MS) return;
      this.systemCheckedAt = this.now();
      const generation = ++this.systemReadGeneration;
      const raw = await (this.deps.readSystemProxy ?? (() => readSystemProxy(process.platform)))().catch(() => null);
      if (generation !== this.systemReadGeneration) return false;
      const up = raw ? parseUpstream(raw) : null;
      const self = this.gateway?.port;
      if (up && self && up.port === self && /^(127\.|localhost$|::1$)/.test(up.host)) {
        this.upstream = null;
        this.upstreamError = '系统代理指向了 Cosyee 网关自身';
      } else {
        this.upstream = up;
        this.upstreamError = up ? undefined : '没有读到系统 HTTP 代理（未开启，或只有 PAC / SOCKS）';
      }
    } else if (mode === 'kernel') {
      const r = this.kernel.upstream();
      this.upstream = r.upstream;
      this.upstreamError = r.error;
      if (r.upstream && this.cold && this.kernel.selectedReady()) this.cold.finish(true);
    } else {
      this.upstream = null;
      this.upstreamError = undefined;
    }
    if (!isDeepStrictEqual(this.upstream, before)) {
      this.resetUpstreamState();
      if (!force) void this.refreshExit();
      void this.httpCheck();
    }
  }

  private markUnreachable(): void {
    if (this.settings.mode === 'off') return;
    // 网关已经明确报上游连不上：HTTP 探测此时只会得到假结果，保留 null（未知），由下一轮 tcpCheck 判活。
    this.health = { ...this.health, reachable: false, error: '上游代理连接失败' };
  }

  private async retryGateway(): Promise<void> {
    if (this.now() >= this.retryAt) await this.activate();
  }

  private async tick(): Promise<void> {
    if (this.lifecycle.stopped || this.settings.mode === 'off') return;
    if (this.gatewayError) return this.retryGateway();
    const run = this.lifecycle;
    if (await this.resolveUpstream() === false || run.stopped) return;
    await this.tcpCheck();
    if (!run.stopped && this.health.reachable && this.now() - this.exitAt > EXIT_REFRESH_MS) void this.refreshExit();
  }

  private async tcpCheck(): Promise<void> {
    if (this.lifecycle.stopped) return;
    const up = this.upstream;
    const generation = this.upstreamGeneration;
    const was = this.health.reachable;
    const ok = up ? await upstreamTcpOk(up) : false;
    if (generation !== this.upstreamGeneration) return;
    this.failures = ok ? 0 : this.failures + 1;
    this.health = {
      ...this.health,
      upstream: describeUpstream(up),
      reachable: ok,
      error: ok ? undefined : up ? `连不上上游代理 ${describeUpstream(up)}` : this.upstreamError,
      tcpCheckedAt: this.now(),
    };
    this.publishReadiness();
    if (ok && was !== true && this.timers.length) this.rules.refreshDue();
    if (ok && was === false && !this.exit) void this.refreshExit();
  }

  /** 经网关探一次 204；换上游 / 重启网关时也用它即时刷新，避免状态里留着旧上游的结论 */
  private async httpCheck(): Promise<void> {
    const port = this.gateway?.port;
    if (this.settings.mode === 'off' || !port || !this.upstream) return;
    const generation = this.upstreamGeneration;
    const ok = await (this.deps.probe204 ?? defaultProbe204)(port, this.probes.signal, generation).catch(() => false);
    if (generation !== this.upstreamGeneration) return;
    this.health = { ...this.health, httpOk: ok, httpCheckedAt: this.now() };
  }

  /** 经网关探测出口；结果写入运行时（TZ、浏览器时区语言随之变化） */
  refreshExit(): Promise<void> {
    if (this.exitProbing) return this.exitProbing;
    const port = this.gateway?.port;
    if (this.settings.mode === 'off' || !port || !this.upstream) return Promise.resolve();
    const generation = this.upstreamGeneration;
    const signal = this.probes.signal;
    this.exitProbing = (async () => {
      try {
        const exit = await (this.deps.probeExit ?? defaultProbeExit)(port, signal, generation);
        if (generation !== this.upstreamGeneration) return;
        this.exit = exit;
        this.health = { ...this.health, httpOk: true, httpCheckedAt: this.now() };
      } catch (e) {
        if (generation === this.upstreamGeneration) console.warn('[proxy] 出口探测失败:', (e as Error).message);
      }
    })().finally(() => {
      if (generation !== this.upstreamGeneration) return;
      this.exitAt = this.now();
      this.exitProbing = null;
      this.publish();
    });
    return this.exitProbing;
  }

  private computeReadiness(): Omit<ProxyReadiness, 'since'> {
    if (this.settings.mode === 'off') return { state: 'off' };
    if (this.gatewayError) return { state: 'failed', error: this.gatewayError };
    if (this.gateway?.running && this.gateway.port && this.upstream &&
        (this.settings.mode !== 'kernel' || this.kernel.selectedReady())) {
      if (this.health.reachable === true ||
          (this.health.reachable === false && this.readiness.state === 'ready' && this.failures < 2)) {
        return { state: 'ready' };
      }
    }
    return this.now() - this.activatedAt < PROXY_WAIT_MS
      ? { state: 'connecting' }
      : { state: 'failed', error: this.health.error || this.upstreamError };
  }

  private publishReadiness(): void {
    const next = this.computeReadiness();
    const changed = next.state !== this.readiness.state || next.error !== this.readiness.error;
    if (changed) this.readiness = { ...next, since: this.now() };
    setProxyReadiness(this.readiness);
    if (changed) this.deps.broadcast?.({ t: 'proxy.state', readiness: this.readiness });
  }

  private publish(): void {
    const d = effectiveDirect(this.settings);
    setProxyRuntime({
      mode: this.settings.mode,
      gatewayPort: this.gatewayError ? null : this.gateway?.port ?? null,
      gatewayError: this.settings.mode === 'off' ? undefined : this.gatewayError ?? (!this.gateway ? '网关启动中，已阻断外网' : undefined),
      directCidrs: d.cidrs,
      directDomains: d.domains,
      directBackends: this.settings.directBackends,
      browserLang: this.settings.browserLang,
      exit: this.settings.mode === 'off' ? null : this.exit,
    });
    if (this.deps.applyGlobals !== false) applyProxyEnv(getProxyRuntime());
    this.publishReadiness();
  }

  status(): ProxyStatus {
    return {
      mode: this.settings.mode,
      readiness: this.readiness,
      gatewayRunning: !!this.gateway?.running,
      gatewayPort: this.gatewayError ? null : this.gateway?.port ?? null,
      gatewayError: this.settings.mode === 'off' ? undefined : this.gatewayError,
      portChanged: this.portChanged,
      health: this.settings.mode === 'off' ? { upstream: null, reachable: null, tcpCheckedAt: null, httpCheckedAt: null, httpOk: null } : { ...this.health },
      exit: this.settings.mode === 'off' ? null : this.exit,
      chromeNeedsRestart: chromeNeedsRestart(),
      directSockets: this.gateway?.directSockets().length ?? 0,
    };
  }

  brief(): ProxyBrief {
    const s = this.status();
    return {
      mode: s.mode,
      gatewayPort: s.gatewayPort,
      reachable: s.health.reachable,
      exitIp: s.exit?.ip ?? null,
      exitCountry: s.exit?.country ?? null,
      chromeNeedsRestart: s.chromeNeedsRestart,
    };
  }

  /** 网关登记的合法直连（P3 泄露监控用） */
  directSockets() {
    return this.gateway?.directSockets() ?? [];
  }

  pendingDirect() {
    return this.gateway?.pendingDirectTargets() ?? [];
  }
}

async function defaultProbeExit(port: number, signal?: AbortSignal, generation?: number): Promise<ProxyExitInfo> {
  const f = gatewayFetcher(port, undefined, generation);
  try {
    return await probeExit(f, Date.now, signal);
  } finally {
    void f.close().catch(error => console.warn('[proxy] 关闭探测连接失败:', error));
  }
}

async function defaultProbe204(port: number, signal?: AbortSignal, generation?: number): Promise<boolean> {
  const f = gatewayFetcher(port, undefined, generation);
  try {
    return await probe204(f, signal);
  } finally {
    void f.close().catch(error => console.warn('[proxy] 关闭探测连接失败:', error));
  }
}
