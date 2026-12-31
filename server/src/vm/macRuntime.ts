import { randomUUID } from 'node:crypto';
import { fault, type EngineFault } from '../engine/contract.ts';
import { prepareMacAssets } from './macAssets.ts';
import { prepareMacCloud } from './macCloud.ts';
import { prepareMacDisk } from './macDisk.ts';
import { createMacHost, type MacHostPlan } from './macHost.ts';
import type { MacMountPlan } from './macMounts.ts';
import { createMacTransport, type MacTransport } from './macTransport.ts';

export interface MacRuntimeOptions {
  disk: string;
  privateDir: string;
  socketPath: string;
  vsockPort: number;
  readyTimeoutMs?: number;
  guestSource: string;
  onExit?(): void;
  initialize?(transport: MacTransport, assets: Awaited<ReturnType<typeof prepareMacAssets>>, signal: AbortSignal): Promise<void>;
}

/** 一个可能独立迟报的来源对应一张凭证。首个最终结论生效，不设超时。 */
export interface MacCleanupSource {
  /** 全部所属工作和通知均已收尾，之后不再有首次失败。 */
  clean(): void;
  /** 仅确定局限于客体时才传 guest；范围未知按宿主授权未收回处理。 */
  fail(scope?: 'guest' | 'host'): void;
}

export interface MacLease extends Pick<MacTransport, 'exec' | 'spawn'> {
  readonly instanceId: string;
  readonly revision: string;
  /** 替代租约上的 notifyCleanupFailure：必须在发起工作或安装回调之前同步登记。 */
  registerCleanupSource(): MacCleanupSource;
  /** 仅释放使用权，不能替代任何来源的 clean/fail。 */
  release(): void;
}

interface Dependencies {
  assets: typeof prepareMacAssets;
  disk: typeof prepareMacDisk;
  transport: typeof createMacTransport;
  cloud: typeof prepareMacCloud;
  host(options: Parameters<typeof createMacHost>[0]): ReturnType<typeof createMacHost>;
}

const conflict = () => fault('CONFLICT', '虚拟机仍在使用或授权已变更，请等待会话排空后停止并重建');
const blocked = () => fault('TRANSPORT_LOST', '无法确认隔离环境已清理，请停止并重建虚拟机',
  { detail: { cleanupUncertain: true } });

interface Generation {
  token: string;
  key: string;
  controller: AbortController;
  ready: Promise<void>;
  instanceId?: string;
  transport?: MacTransport;
  host?: ReturnType<typeof createMacHost>;
  users: number;
  sources: number;
  commands: number;
  unsafe: boolean;
  stopping?: Promise<void>;
}

// 一个独占的工作盘只创建一个协调器。会话持有租约，命令另计，避免提前释放导致误停。
export function createMacRuntime(options: MacRuntimeOptions, deps: Dependencies = {
  assets: prepareMacAssets, disk: prepareMacDisk, cloud: prepareMacCloud,
  transport: createMacTransport, host: createMacHost,
}) {
  const o = { ...options };
  let current: Generation | undefined;
  // VM 退出只能证明客体清理。宿主授权必须由上层独立核实收回后重建协调器。
  let hostBlocked = false;
  const unreclaimed = () => fault('ENGINE_UNAVAILABLE', '宿主授权回收未确认，请核实后重建隔离环境',
    { detail: { cleanupUncertain: true } });

  function check(g: Generation): MacTransport {
    if (current !== g || g.stopping || g.controller.signal.aborted || g.unsafe ||
        !g.host?.isRunning() || !g.transport || g.transport.cleanupUncertain) throw blocked();
    return g.transport;
  }

  async function boot(g: Generation, plan: MacHostPlan) {
    const { signal } = g.controller;
    const assets = await deps.assets(o.disk, signal);
    signal.throwIfAborted();
    const disk = await deps.disk(o.disk, signal);
    signal.throwIfAborted();
    const cloud = await deps.cloud(o.privateDir, disk.instanceId, o.vsockPort, o.guestSource);
    signal.throwIfAborted();
    g.instanceId = disk.instanceId;
    const transport = g.transport = deps.transport({ socketPath: o.socketPath, port: o.vsockPort });
    const host = g.host = deps.host({
      vfkit: assets.vfkit, kernel: assets.kernel, initrd: assets.initrd, disk: disk.rootDisk,
      cmdline: cloud.cmdline, cloudInit: { userData: cloud.userData, metaData: cloud.metaData },
      privateDir: o.privateDir, socketPath: o.socketPath, nat: !!o.initialize,
      onExit: () => { if (current === g && !g.stopping) o.onExit?.(); },
      vsockPort: o.vsockPort, readyTimeoutMs: o.readyTimeoutMs, probe: transport.probe,
    });
    await host.start(plan);
    check(g);
    await o.initialize?.(transport, assets, signal);
    check(g);
  }

  function busy(g: Generation) {
    return g.users !== 0 || g.commands !== 0 || g.sources !== 0;
  }

  // 一旦开始排空就不再接新命令。即使排空失败也要等待 host.stop 的 close 确认。
  function retire(g: Generation): Promise<void> {
    if (g.stopping) return g.stopping;
    g.unsafe = true;
    g.stopping = Promise.resolve().then(async () => {
      g.controller.abort();
      let uncertain = false;
      try { await g.transport?.drain(); } catch { uncertain = true; }
      uncertain ||= !!g.transport?.cleanupUncertain;
      try {
        await g.host?.stop();
        await g.ready.catch(() => {});
        if (g.host?.isRunning()) throw blocked();
      } catch {
        // 旧进程未确认退出：保留这一代并允许显式 stop 重试，不得另起实例。
        g.stopping = undefined;
        throw blocked();
      }
      // 最后一个 await 之后仍归本代，停止期间的失败必须先于交盘生效。
      // 宿主授权失败不可重试解锁；传输排空失败仅允许显式 stop 重新确认。
      uncertain ||= !!g.transport?.cleanupUncertain;
      if (hostBlocked) throw unreclaimed();
      if (uncertain || current !== g || busy(g)) {
        g.stopping = undefined;
        throw blocked();
      }
      current = undefined;
    });
    return g.stopping;
  }

  // mount-v4 把代际写入 JSON 键，且会脱离 options 调用通知；不得使用持久盘 ID 或授权修订。
  function macGeneration(): string {
    if (!current) throw blocked();
    return current.token;
  }

  function markFailed(owner: string | number, scope: 'guest' | 'host') {
    if (!current || owner !== current.token) return;
    current.unsafe = true;
    if (scope !== 'guest') hostBlocked = true;
  }

  function register(g: Generation): MacCleanupSource {
    check(g);
    g.sources++;
    let settled = false;
    const finish = (failure?: 'guest' | 'host') => {
      if (settled) return;
      settled = true;
      if (failure !== undefined) markFailed(g.token, failure);
      g.sources--;
    };
    return { clean: () => finish(), fail: (scope = 'host') => finish(scope) };
  }

  // Sandbox 已在工作前持有；异步通知只是补充告警，不承担结算职责。
  function holdMacGeneration(owner: string | number) {
    const g = current;
    if (!g || g.token !== owner) throw conflict();
    const source = register(g);
    return (outcome: 'clean' | 'uncertain') => {
      if (outcome === 'clean') source.clean();
      else source.fail();
    };
  }

  function onMacCleanupUncertain(owner: string | number, _error: EngineFault): void {
    // 此事件本身即表示回收未确认，不能仅凭错误字段推断宿主授权已撤销。
    markFailed(owner, 'host');
  }

  function lease(g: Generation, revision: string): MacLease {
    let released = false;
    function channel() {
      if (released) throw conflict();
      return check(g);
    }
    return {
      instanceId: g.instanceId!, revision,
      registerCleanupSource() {
        if (released) throw conflict();
        return register(g);
      },
      release() {
        if (!released) { released = true; g.users--; }
      },
      async exec(argv, opts) {
        const transport = channel();
        g.commands++;
        try { return await transport.exec(argv, opts); }
        finally { g.commands--; }
      },
      spawn(argv) {
        const transport = channel();
        g.commands++;
        try {
          const proc = transport.spawn(argv);
          void proc.exited.then(() => { g.commands--; }, () => { g.commands--; g.unsafe = true; });
          return proc;
        } catch (err) { g.commands--; throw err; }
      },
    };
  }

  async function acquire(plan: Pick<MacMountPlan, 'revision' | 'shares'>, signal?: AbortSignal): Promise<MacLease> {
    signal?.throwIfAborted();
    if (hostBlocked) throw unreclaimed();
    if (typeof plan?.revision !== 'string' || !plan.revision.trim() || !Array.isArray(plan.shares)) throw conflict();
    const { revision } = plan;
    const shares = plan.shares.map(({ tag, hostPath, readOnly }) => ({ tag, hostPath, readOnly }));
    if (shares.some(s => s.readOnly !== false)) throw fault('INVALID_ARGUMENT', '当前 vfkit 不支持只读共享');
    const key = JSON.stringify([revision, shares.map(s => JSON.stringify([s.tag, s.hostPath, s.readOnly])).sort()]);
    if (current?.unsafe || current?.transport?.cleanupUncertain || current?.stopping) throw blocked();
    if (current && current.key !== key) throw conflict();
    if (!current) {
      const next: Generation = { token: randomUUID(), key, controller: new AbortController(), ready: Promise.resolve(),
        users: 0, sources: 0, commands: 0, unsafe: false };
      current = next;
      next.ready = Promise.resolve().then(() => boot(next, { revision, shares }));
    }
    const g = current;
    g.users++;
    let cancel: (() => void) | undefined;
    try {
      if (signal) {
        const cancelled = new Promise<never>((_, reject) => {
          cancel = () => reject(signal.reason);
          signal.addEventListener('abort', cancel, { once: true });
        });
        await Promise.race([g.ready, cancelled]);
        signal.throwIfAborted();
      } else await g.ready;
      check(g);
      return lease(g, revision);
    } catch (err) {
      g.users--;
      if (!busy(g) && current === g) await retire(g);
      throw err;
    } finally {
      if (cancel) signal?.removeEventListener('abort', cancel);
    }
  }

  async function stop() {
    const g = current;
    if (!g) {
      if (hostBlocked) throw unreclaimed();
      return;
    }
    if (busy(g)) throw conflict();
    await retire(g);
  }

  // VmHost.stop 已在上层关闭沙箱入口；先中断本机在途命令，再等 vfkit 退出。
  async function shutdown() {
    const g = current;
    if (!g) return stop();
    if (g.users || g.sources) throw conflict();
    try { await retire(g); }
    catch (err) {
      // 客体命令断线不等于宿主授权泄漏。仅在显式关机已再次确认 close 后交盘。
      if (!g.transport?.cleanupUncertain || hostBlocked || busy(g) || current !== g || !g.host) throw err;
      await g.host.stop();
      if (g.host.isRunning() || hostBlocked || busy(g) || current !== g) throw err;
      current = undefined;
    }
  }

  return { acquire, stop, shutdown, macGeneration, holdMacGeneration, onMacCleanupUncertain,
    isRunning: () => !!current?.host?.isRunning() && !current.unsafe &&
    !current.transport?.cleanupUncertain };
}
