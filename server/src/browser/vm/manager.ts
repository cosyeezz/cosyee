import type { BrowserTabOwner } from '@cosyee/shared';
import {
  fault, vmEgress,
  type BrowserEgress, type BrowserProfileLookup, type SandboxHandle, type VmHost, type VmUseLease, type VmUseTracker,
} from '../../engine/contract.js';
import {
  blocked, browserSite, prepareNetwork, removeNetwork, verifyNetwork,
  type BrowserNetwork, type BrowserSandboxHost, type BrowserSite,
} from './network.js';
import { BrowserSession, type Authorize } from './session.js';

interface Profile {
  profileId: string;
  label: string;
}

export interface VmBrowserOptions {
  profiles(): readonly Profile[];
  vm: VmHost;
  vmUse: VmUseTracker;
  network: BrowserNetwork;
  sandbox: BrowserSandboxHost;
  egress: BrowserEgress;
  authorize: Authorize;
  /** 由宿主调度器执行一次，返回注销函数。 */
  scheduleIdle(profileId: string, close: () => Promise<void>): () => void;
  onFailure(profileId: string): void;
  onProgress?(profileId: string, message: string): void;
}

interface Instance {
  site: BrowserSite;
  starting: Promise<BrowserSession>;
  session?: BrowserSession;
  sandbox?: SandboxHandle;
  lease?: Awaited<ReturnType<BrowserNetwork['attachBrowser']>>;
  vmLease?: VmUseLease;
  networkCreated: boolean;
  networkTask?: Promise<void>;
  abort: AbortController;
  stopped: boolean;
  closing?: Promise<void>;
  cancelIdle?: () => void;
  off: (() => void)[];
  launchSettled: boolean;
  cleanupTask?: Promise<void>;
  completed: boolean;
  done: Promise<void>;
  resolveDone: () => void;
  rejectDone: (error: Error) => void;
  doneSettled: boolean;
  failureReported: boolean;
}

const CLEANUP_WAIT_MS = 10000;

function waitAbortable(promise: Promise<unknown>, signal: AbortSignal, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('aborted'));
      return;
    }
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => finish(() => reject(new Error('aborted')));
    timer = setTimeout(() => finish(() => reject(new Error('timeout'))), Math.max(0, timeoutMs));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(() => finish(resolve), () => finish(() => reject(new Error('failed'))));
  });
}

/** 只管理严格隔离的身份。不得向本机 BrowserManager 回退。 */
export class VmBrowserManager implements BrowserProfileLookup {
  private readonly running = new Map<string, Instance>();
  private readonly retiring = new Map<string, Set<Instance>>();
  private readonly listeners = new Set<() => void>();
  private readonly off: (() => void)[];
  private disposed = false;

  constructor(private readonly options: VmBrowserOptions) {
    const { vm, egress, network } = options;
    this.off = [
      egress.onChange(ids => {
        for (const id of ids) {
          const instance = this.running.get(id);
          if (!instance) continue;
          const info = egress.info(id);
          if (instance.networkCreated ? !this.ready(id, instance)
            : egress.namespaceOf(id) !== instance.site.namespaceId || !vmEgress(info) ||
              info.state === 'blocked' || info.state === 'fault') this.fail(id, instance);
        }
      }),
      network.onState((ns, state) => {
        if (state === 'ok') return;
        for (const [id, instance] of this.running) {
          if (instance.site.namespaceId === ns && (instance.networkCreated || state === 'fault' || state === 'blocked')) {
            this.fail(id, instance);
          }
        }
      }),
      vm.onState(s => {
        if (s.state === 'fault' || s.state === 'stopped' || s.state === 'unsupported' || s.state === 'missing') {
          for (const [id, instance] of this.running) this.fail(id, instance);
        }
      }),
    ];
  }

  /** 只查看已运行的身份，不因状态查询而启动浏览器。 */
  current(id: string): BrowserSession | undefined {
    const instance = this.running.get(id);
    return instance?.session && this.ready(id, instance) ? instance.session : undefined;
  }

  async list() {
    return this.options.profiles().map(({ profileId, label }) => ({
      profileId, label, tabs: this.running.get(profileId)?.session?.count ?? 0,
    }));
  }

  async byProfiles(profileIds: string[]) {
    const selected = new Set(profileIds);
    return (await this.list()).filter(p => selected.has(p.profileId) &&
      (this.running.has(p.profileId) || (this.retiring.get(p.profileId)?.size ?? 0) > 0))
      .map(p => ({ ...p, effect: 'stop' as const }));
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private notify(): void {
    for (const cb of this.listeners) cb();
  }

  private ready(id: string, instance: Instance): boolean {
    const { network, egress } = this.options;
    const info = egress.info(id);
    return !instance.stopped && egress.namespaceOf(id) === instance.site.namespaceId &&
      vmEgress(info) && info.state === 'ok' && network.state(instance.site.namespaceId) === 'ok';
  }

  private fail(id: string, instance: Instance): void {
    if (instance.stopped || this.running.get(id) !== instance || instance.failureReported) return;
    instance.failureReported = true;
    void this.stop(id).catch(() => {});
    this.reportFailure(id);
  }

  /** 宿主回调异常不能影响清理、去重或调用方流程；回调返回被拒绝的 Promise 时也一并吞掉。 */
  private reportFailure(id: string): void {
    try {
      const result: unknown = this.options.onFailure(id);
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).catch(() => {});
      }
    } catch { /* 回调异常已隔离 */ }
  }

  private changed(id: string, instance: Instance): void {
    if (instance.stopped || !instance.session) return;
    instance.cancelIdle?.();
    instance.cancelIdle = undefined;
    if (!instance.session.busy) {
      instance.cancelIdle = this.options.scheduleIdle(id, async () => {
        if (this.running.get(id) === instance && !instance.session?.busy) await this.stop(id);
      });
    }
    this.notify();
  }

  async open(id: string, actor: BrowserTabOwner): Promise<BrowserSession> {
    const { egress, authorize, profiles } = this.options;
    if (this.disposed || !id || !authorize(actor, id, 'start') || !profiles().some(p => p.profileId === id)) {
      throw fault('AUTH_REQUIRED', '浏览器身份不存在或未授权');
    }
    const namespaceId = egress.namespaceOf(id);
    const info = egress.info(id);
    const existing = this.running.get(id);
    if (existing) {
      if (!existing.stopped) {
        if (namespaceId !== existing.site.namespaceId ||
            (existing.session && !this.ready(id, existing))) {
          this.fail(id, existing);
          throw blocked();
        }
        const session = await existing.starting;
        if (!this.ready(id, existing)) throw blocked();
        this.changed(id, existing);
        return session;
      }
      if (existing.doneSettled) throw blocked();
      this.retire(id, existing);
    }
    if (!namespaceId || !vmEgress(info) || !['idle', 'ok'].includes(info.state)) throw blocked();
    let resolveDone!: () => void;
    let rejectDone!: (error: Error) => void;
    const done = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    void done.catch(() => {});
    const instance: Instance = {
      site: browserSite(id, namespaceId), stopped: false, off: [],
      networkCreated: false, abort: new AbortController(),
      launchSettled: false, completed: false, done, resolveDone, rejectDone,
      doneSettled: false, failureReported: false,
      starting: Promise.resolve().then(() => this.launch(id, instance)),
    };
    this.running.set(id, instance);
    this.notify();
    try {
      return await instance.starting;
    } catch (error) {
      if (this.running.get(id) === instance && !instance.stopped) {
        await this.stopInstance(id, instance);
      }
      throw error;
    }
  }

  private retire(id: string, instance: Instance): void {
    if (this.running.get(id) === instance) this.running.delete(id);
    let set = this.retiring.get(id);
    if (!set) this.retiring.set(id, set = new Set());
    set.add(instance);
  }

  private removeInstance(id: string, instance: Instance): void {
    if (this.running.get(id) === instance) this.running.delete(id);
    const set = this.retiring.get(id);
    if (set) {
      set.delete(instance);
      if (set.size === 0) this.retiring.delete(id);
    }
  }

  private completeRetired(id: string, instance: Instance): void {
    if (instance.completed) return;
    instance.completed = true;
    if (!instance.doneSettled) {
      instance.doneSettled = true;
      instance.resolveDone();
    }
    this.removeInstance(id, instance);
    this.notify();
  }

  private failLateCleanup(id: string, instance: Instance, error: unknown): void {
    instance.closing = undefined;
    if (!instance.doneSettled) {
      instance.doneSettled = true;
      instance.rejectDone(error instanceof Error ? error : new Error('隔离浏览器尚未彻底停止'));
    }
    if (!instance.failureReported) {
      instance.failureReported = true;
      this.reportFailure(id);
    }
  }

  private async waitPrevious(id: string, instance: Instance): Promise<void> {
    while (true) {
      if (instance.stopped || instance.abort.signal.aborted) throw blocked();
      const previous = this.retiring.get(id);
      if (!previous || previous.size === 0) return;
      try {
        await waitAbortable(Promise.all([...previous].map(old => old.done)),
          instance.abort.signal, CLEANUP_WAIT_MS);
      } catch {
        throw blocked();
      }
    }
  }

  private async launch(id: string, instance: Instance): Promise<BrowserSession> {
    const { network, vm, sandbox, authorize } = this.options;
    const { site } = instance;
    const check = () => {
      if (instance.stopped) throw blocked();
      if (!this.ready(id, instance)) {
        this.fail(id, instance);
        throw blocked();
      }
    };
    try {
      await this.waitPrevious(id, instance);
      if (instance.stopped) throw blocked();
      const report = (message: string) => this.options.onProgress?.(id, message);
      instance.vmLease = await this.options.vmUse.acquire(
        { kind: 'browser', id: 'browser:' + id },
        { start: true, signal: instance.abort.signal },
      );
      if (instance.stopped) throw blocked();
      const parent = await network.ensure(site.namespaceId);
      instance.networkCreated = true;
      if (instance.stopped) throw blocked();
      check();
      if (!parent.netns || parent.netns === site.netns) throw blocked();
      await prepareNetwork(vm, site, instance.abort.signal);
      check();
      const handle = await sandbox.openBrowser({ ...site, dataDir: '/var/lib/cosyee/browser/' + site.key, onProgress: report });
      instance.sandbox = handle;
      if (instance.stopped) throw blocked();
      check();
      const lease = await network.attachBrowser({ ...site, parentNetns: parent.netns, allowDirect: false });
      instance.lease = lease;
      if (instance.stopped) throw blocked();
      if (lease.verified !== true) throw blocked();
      const netns = await verifyNetwork(vm, site, instance.abort.signal);
      check();
      const { link } = handle;
      if (link.state !== 'open') throw blocked();
      instance.off.push(
        link.on('browser.failed', () => this.fail(id, instance)),
        link.onState(state => { if (state === 'closed') this.fail(id, instance); }),
      );
      const session = instance.session = new BrowserSession(link, id, authorize, () => {
        try {
          check();
          if (link.state !== 'open') throw blocked();
        } catch {
          throw blocked();
        }
      }, () => this.changed(id, instance));
      await session.start(site.key, netns, instance.abort.signal);
      check();
      this.changed(id, instance);
      return session;
    } catch (error) {
      if (instance.stopped) throw blocked();
      throw error;
    } finally {
      instance.launchSettled = true;
      if (instance.stopped) await this.settleStopped(id, instance);
    }
  }

  private needsCleanup(instance: Instance): boolean {
    return !!instance.session || instance.off.length > 0 || !!instance.sandbox ||
      !!instance.lease || !!instance.vmLease || instance.networkCreated;
  }

  private async cleanResources(instance: Instance): Promise<void> {
    instance.session?.dispose();
    instance.session = undefined;
    for (const off of instance.off.splice(0)) off();
    await this.closeSandbox(instance);
    if (instance.lease) {
      await instance.lease.close();
      instance.lease = undefined;
    }
    await this.cleanupNetwork(instance);
    if (instance.vmLease) {
      instance.vmLease.release();
      instance.vmLease = undefined;
    }
  }

  private cleanupOnce(instance: Instance): Promise<void> {
    if (instance.cleanupTask) return instance.cleanupTask;
    let task!: Promise<void>;
    task = this.cleanResources(instance).finally(() => {
      if (instance.cleanupTask === task) instance.cleanupTask = undefined;
    });
    instance.cleanupTask = task;
    return task;
  }

  private async cleanupFully(instance: Instance): Promise<void> {
    for (let round = 0; round < 8; round++) {
      if (instance.cleanupTask) {
        await instance.cleanupTask;
      } else if (this.needsCleanup(instance)) {
        await this.cleanupOnce(instance);
      }
      if (!this.needsCleanup(instance)) return;
    }
    throw new Error('隔离浏览器尚未彻底停止');
  }

  private async settleStopped(id: string, instance: Instance): Promise<void> {
    try {
      await this.cleanupFully(instance);
      this.completeRetired(id, instance);
    } catch (error) {
      this.failLateCleanup(id, instance, error);
    }
  }

  private cleanupNetwork(instance: Instance): Promise<void> {
    if (!instance.networkCreated) return Promise.resolve();
    if (instance.networkTask) return instance.networkTask;
    const task = removeNetwork(this.options.vm, instance.site).then(() => {
      instance.networkCreated = false;
    }).finally(() => {
      if (instance.networkTask === task) instance.networkTask = undefined;
    });
    instance.networkTask = task;
    return task;
  }

  private async closeSandbox(instance: Instance): Promise<void> {
    const sandbox = instance.sandbox;
    if (!sandbox) return;
    if (sandbox.link.state === 'open') {
      await sandbox.link.call('browser.stop', {}, { timeoutMs: 5000 }).catch(() => {});
    }
    await sandbox.close();
    instance.sandbox = undefined;
  }

  private stopInstance(id: string, instance: Instance): Promise<void> {
    if (instance.closing) return instance.closing;
    instance.stopped = true;
    instance.cancelIdle?.();
    instance.cancelIdle = undefined;
    instance.abort.abort();
    let task!: Promise<void>;
    task = (async () => {
      try {
        await this.cleanupFully(instance);
      } catch (error) {
        if (instance.closing === task) instance.closing = undefined;
        if (instance.launchSettled && !instance.doneSettled) {
          instance.doneSettled = true;
          instance.rejectDone(error instanceof Error ? error : new Error('隔离浏览器尚未彻底停止'));
        }
        throw new Error('隔离浏览器尚未彻底停止');
      }
      if (instance.launchSettled) this.completeRetired(id, instance);
    })();
    instance.closing = task;
    return task;
  }

  async stop(id: string): Promise<void> {
    const active = this.running.get(id);
    const retired = [...(this.retiring.get(id) ?? [])];
    const targets: Instance[] = [];
    if (active) targets.push(active);
    for (const instance of retired) if (!targets.includes(instance)) targets.push(instance);
    if (targets.length === 0) return;
    let failure: unknown;
    for (const instance of targets) {
      try {
        await this.stopInstance(id, instance);
      } catch (error) {
        if (!failure) failure = error;
      }
    }
    if (failure) throw failure;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const off of this.off.splice(0)) off();
    this.listeners.clear();
    const ids = new Set([...this.running.keys(), ...this.retiring.keys()]);
    await Promise.all([...ids].map(id => this.stop(id)));
  }
}
