import type { VmPolicy } from '@cosyee/shared';
import { fault, type VmHost, type VmStatus, type VmUseKind, type VmUseLease } from '../engine/contract.js';
import {
  DEFAULT_VM_POLICY,
  VmPolicyReadError,
  isValidIdleMinutes,
  normalizeVmPolicy,
  VM_IDLE_MINUTES_MAX,
  VM_IDLE_MINUTES_MIN,
} from '../egress/store.js';
import { isInstallRequiredError } from './vm.js';

export type { VmUseKind };

export type VmLease = VmUseLease;

/** 虚拟机启停的唯一入口。其他模块不直接调用 VmHost 的 ensure 和 stop */
export interface VmLifecycle {
  /**
   * 登记占用，就绪后返回。
   * start 为 false 时不启动：没在运行就抛 vm_not_running，后台读取额度、模型列表都用它。
   */
  acquire(use: { kind: VmUseKind; id: string }, o: { start: boolean; signal?: AbortSignal }): Promise<VmLease>;
  /** 当前活跃占用数 */
  activeUses(): number;
  status(): VmStatus;
  onStatus(cb: (s: VmStatus) => void): () => void;
  policy(): VmPolicy;
  /** 界面读取时与保存串行，重新确认磁盘策略。 */
  refreshPolicy(): Promise<void>;
  setPolicy(p: Partial<VmPolicy>): Promise<void>;
  /** 用户手动启动和关闭。手动启动的同样会空闲关闭 */
  start(): Promise<void>;
  stop(): Promise<void>;
  /** 退出收尾开始时立刻拒绝新占用并取消在途按需启动（不等待底层收尾完成） */
  beginShutdown(): void;
  /** 退出 Cosyee 时调用：之后不再受理占用，关闭虚拟机 */
  shutdown(): Promise<void>;
}

export interface VmPolicyStore {
  read(): Promise<VmPolicy>;
  write(policy: VmPolicy): Promise<void>;
}

export interface VmClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface VmLifecycleDeps {
  vm: VmHost;
  policyStore?: VmPolicyStore;
  /** 每台实例独立的用户停机意图；未配置时兼容无持久化的测试宿主。 */
  wake?: { name(): string; allowed: boolean; save(allowed: boolean): Promise<void> };
  initialPolicy?: VmPolicy;
  onSessionsChanged?(): void;
  /** 首次同步前的初始状态；默认 { kind: 'wsl2', state: 'stopped' } */
  initialStatus?: VmStatus;
  clock?: VmClock;
  /** 关闭虚拟机前要先清理的外部资源（如沙箱、浏览器、网关）；可返回停机完成后的释放回调 */
  beforeStop?: () => Promise<(() => void) | void> | (() => void) | void;
  /** 退出服务时在关闭虚拟机前调用的回调 */
  beforeShutdown?: () => Promise<void> | void;
  /** 空闲自动关闭失败时的日志回调，默认输出到 console.error */
  onError?: (err: unknown) => void;
}

interface LeaseRecord {
  kind: VmUseKind;
  id: string;
  /** true 表示真实活动（start:true），会重置空闲起点；false 表示只读/后台查询（start:false），不重置空闲起点 */
  activity: boolean;
  released: boolean;
}

interface StartOp {
  allowInstall: boolean;
  controller: AbortController;
  waiters: Map<symbol, (err: unknown) => void>;
  aborted: boolean;
  promise: Promise<void>;
}

const defaultClock: VmClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function sameStatus(a: VmStatus, b: VmStatus): boolean {
  return (
    a.kind === b.kind &&
    a.state === b.state &&
    a.reason === b.reason &&
    a.version === b.version &&
    a.diskBytes === b.diskBytes &&
    a.memoryBytes === b.memoryBytes &&
    a.progress === b.progress &&
    a.needs === b.needs
  );
}

/**
 * 创建虚拟机启停管理器。
 *
 * 状态同步约定：
 * - 构造后 `status()` 同步返回 `initialStatus`（默认 `stopped`），同时后台异步读取一次
 *   `policyStore.read()` 和 `vm.status()`；若发现虚拟机已在运行（例如上次异常退出遗留），
 *   自动认领并按空闲策略计时，绝不主动启动。
 * - 之后通过 `vm.onState`、启动前/后的 `vm.status()` 检查以及 `stop()` 刷新缓存状态，
 *   `status()` 本身始终同步返回缓存，不调用 `vm.status()`。
 */
export function createVmLifecycle(deps: VmLifecycleDeps): VmLifecycle & {
  activeSessions(): number;
  sleep(): Promise<void>;
  manuallyStopped(): boolean;
  occupants(): { kind: VmUseKind; id: string }[];
} {
  const { vm, policyStore, beforeStop, beforeShutdown } = deps;
  const clock = deps.clock ?? defaultClock;
  const onError = deps.onError ?? ((err: unknown) => {
    console.error('[vm-lifecycle] 空闲关闭虚拟机失败:', err);
  });

  const wake = deps.wake;
  let blocked = wake?.allowed === false;
  let changingPower = false;
  const knownStatus = vm.knownStatus?.() ?? null;
  let currentStatus: VmStatus = { ...(deps.initialStatus ?? knownStatus ?? { kind: 'wsl2', state: 'stopped' }) };
  let currentPolicy: VmPolicy = normalizeVmPolicy(deps.initialPolicy ?? DEFAULT_VM_POLICY);
  let statusEpoch = 0;

  const statusListeners = new Set<(s: VmStatus) => void>();
  const leases = new Set<LeaseRecord>();

  let startOp: StartOp | null = null;
  /** 已中止但尚未收尾的启动，新请求不得加入它，只能等它收尾后重新启动 */
  let drainingStart: Promise<void> | null = null;
  let stopOp: Promise<void> | null = null;
  let idleTimer: unknown | undefined;
  let idleSince: number | null = null;

  /** 本进程是否成功 ensure 过且之后未停机/退出；认领到的虚拟机在 ensure 前此值为 false */
  let prepared = false;
  /** 是否存在尚未被成功 vm.stop() 覆盖的启动或运行实例 */
  let needsStop = currentStatus.state === 'running';
  /** 策略存储是否已完成首次读取；未读完前不启动空闲关闭计时器 */
  let policyLoaded = !policyStore;
  /** 构造时的 vm.status() 探测是否已完成 */
  let vmProbeDone = false;
  /** 用户手动 stop() 递增的代次：之前的等待者一律取消，之后的请求才重新启动 */
  let manualStopEpoch = 0;
  let shuttingDown = false;
  let shutdownPromise: Promise<void> | null = null;

  function publishStatus(next: VmStatus, force = false): void {
    statusEpoch += 1;
    const changed = force || !sameStatus(currentStatus, next);
    currentStatus = { ...next };
    if (next.state === 'running') {
      needsStop = true;
    } else {
      prepared = false;
      clearIdleTimer();
      idleSince = null;
      if (
        !startOp &&
        (next.state === 'stopped' || next.state === 'missing' || next.state === 'unsupported')
      ) {
        // fault 可能是状态查询临时失败而虚拟机仍在运行，绝不清空活动占用，防止恢复 running 后被空闲误关。
        for (const rec of leases) rec.released = true;
        leases.clear();
      }
    }
    if (changed) {
      for (const cb of [...statusListeners]) {
        try {
          cb({ ...currentStatus });
        } catch {
          /* 单个监听者异常不影响其他监听者和状态机 */
        }
      }
    }
  }

  function clearIdleTimer(): void {
    if (idleTimer !== undefined) {
      clock.clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  }

  function hasActivityLease(): boolean {
    for (const rec of leases) {
      if (rec.activity) return true;
    }
    return false;
  }

  function scheduleIdleTimer(resetStart = false): void {
    clearIdleTimer();
    if (shuttingDown || stopOp || startOp || currentStatus.state !== 'running' || leases.size > 0) {
      if (hasActivityLease() || currentStatus.state !== 'running' || stopOp || shuttingDown) {
        idleSince = null;
      }
      return;
    }
    if (resetStart || idleSince === null) {
      idleSince = clock.now();
    }
    if (!policyLoaded || currentPolicy.resident) {
      return;
    }
    const elapsed = Math.max(0, clock.now() - idleSince);
    const remaining = currentPolicy.idleMinutes * 60_000 - elapsed;
    if (remaining <= 0) {
      void triggerIdleStop();
      return;
    }
    idleTimer = clock.setTimeout(() => {
      idleTimer = undefined;
      void triggerIdleStop();
    }, remaining);
  }

  function triggerIdleStop(): Promise<void> {
    // 计时到点时再次核对占用、常驻和并发操作，防止关掉刚被占用的虚拟机。
    if (shuttingDown || stopOp || startOp || leases.size > 0 || !policyLoaded || currentPolicy.resident || currentStatus.state !== 'running') {
      return Promise.resolve();
    }
    return runStop(false).catch(err => {
      onError(err);
    });
  }

  function detachStartOp(op: StartOp): void {
    if (op.aborted) return;
    op.aborted = true;
    op.controller.abort();
    if (startOp === op) {
      startOp = null;
      const drain = op.promise.catch(() => {}).finally(() => {
        if (drainingStart === drain) drainingStart = null;
      });
      drainingStart = drain;
    }
  }

  // 只计 connectSandbox 给驱动会话持有的租约，排除同属 session 的 sandbox-open、site-join。
  function driverSession(rec: LeaseRecord) {
    return (rec.kind === 'session' || rec.kind === 'delegate') && rec.id.startsWith(`${rec.kind}:`);
  }

  function createLease(use: { kind: VmUseKind; id: string }, activity: boolean): VmLease {
    clearIdleTimer();
    if (activity) {
      idleSince = null;
    }
    const rec: LeaseRecord = { kind: use.kind, id: use.id, activity, released: false };
    leases.add(rec);
    if (driverSession(rec)) deps.onSessionsChanged?.();
    return {
      release() {
        if (rec.released) return;
        rec.released = true;
        if (!leases.delete(rec)) return;
        if (driverSession(rec)) deps.onSessionsChanged?.();
        if (rec.activity && !hasActivityLease()) {
          // 混合占用时以最后一个 start:true 占用的释放时刻为空闲起点。
          idleSince = clock.now();
        }
        if (leases.size === 0 && currentStatus.state === 'running' && !shuttingDown && !stopOp && !startOp) {
          scheduleIdleTimer(false);
        }
      },
    };
  }

  const unsubVm = vm.onState(s => {
    publishStatus(s, true);
    if (s.state === 'running' && leases.size === 0 && !startOp && !stopOp && !shuttingDown) {
      scheduleIdleTimer(true);
    }
  });

  // 先异步加载已存策略，供后续 setPolicy 串行合并；不与 vmProbe 或 shutdown 耦合。
  let policyError: VmPolicyReadError | undefined;
  function suspendPolicy(error: VmPolicyReadError) {
    policyError = error;
    policyLoaded = false;
    clearIdleTimer();
  }
  async function loadPolicy() {
    if (!policyStore) return;
    let next: VmPolicy;
    try {
      next = normalizeVmPolicy(await policyStore.read());
    } catch (error) {
      const failure = error instanceof VmPolicyReadError ? error : new VmPolicyReadError(error);
      suspendPolicy(failure);
      throw failure;
    }
    const recovered = !!policyError;
    policyError = undefined;
    policyLoaded = true;
    applyPolicy(next, recovered);
  }
  /** 策略不可读或常驻期间不算空闲时间；只有后台占用时也要重置起点，否则占用一释放就会立即关机。 */
  function applyPolicy(next: VmPolicy, recovered: boolean) {
    const restart = recovered || (currentPolicy.resident && !next.resident);
    currentPolicy = next;
    if (restart && idleSince !== null) idleSince = clock.now();
    if (currentStatus.state === 'running' && leases.size === 0 && !startOp && !stopOp && !shuttingDown) {
      scheduleIdleTimer();
    } else if (next.resident) {
      clearIdleTimer();
    }
  }
  let policyQueue = loadPolicy().catch(() => {});

  // 启动时仅当数据目录下存在本引擎虚拟机的磁盘/标记痕迹时才探测认领；从未装过虚拟机的用户启动阶段 0 次调用 wsl/PowerShell。
  const vmProbe: Promise<void> = knownStatus
    ? Promise.resolve().finally(() => { vmProbeDone = true; })
    : (async () => {
        const startEpoch = statusEpoch;
        const probedStatus = await vm.status().catch(() => null);
        if (probedStatus?.state === 'running') {
          needsStop = true;
        }
        if (shuttingDown) return;
        if (probedStatus && statusEpoch === startEpoch) {
          publishStatus(probedStatus);
        }
        if (currentStatus.state === 'running' && leases.size === 0 && !startOp && !stopOp && !shuttingDown) {
          scheduleIdleTimer(false);
        }
      })().finally(() => {
        vmProbeDone = true;
      });

  async function doStart(allowInstall: boolean, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw fault('CANCELLED', '虚拟机启动已取消');
    const hadNeedsStop = needsStop;
    needsStop = true;
    try {
      await vm.ensure({ signal, install: allowInstall });
    } catch (err) {
      if (isInstallRequiredError(err) && !hadNeedsStop && !prepared && currentStatus.state !== 'running') {
        needsStop = false;
      }
      throw err;
    }
    if (currentStatus.state !== 'running') {
      const after = await vm.status();
      publishStatus(after);
      if (after.state !== 'running') {
        throw fault('ENGINE_UNAVAILABLE', after.reason || '虚拟机启动失败');
      }
    }
    prepared = true;
  }

  function joinStart(allowInstall: boolean, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(fault('CANCELLED', '虚拟机启动已取消'));
    }
    if (!startOp) {
      const controller = new AbortController();
      const op: StartOp = {
        allowInstall,
        controller,
        waiters: new Map(),
        aborted: false,
        promise: Promise.resolve(),
      };
      op.promise = doStart(allowInstall, controller.signal).finally(() => {
        if (startOp === op) startOp = null;
        if (currentStatus.state === 'running' && leases.size === 0 && !stopOp && !shuttingDown) {
          scheduleIdleTimer(true);
        }
      });
      // 防止所有等待者取消后底层 promise 变成未捕获拒绝。
      op.promise.catch(() => {});
      startOp = op;
    }

    const op = startOp;
    const token = Symbol('vm-waiter');

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const failWaiter = (err: unknown) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        op.waiters.delete(token);
        reject(err);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        op.waiters.delete(token);
        if (op.waiters.size === 0) {
          detachStartOp(op);
        }
        reject(fault('CANCELLED', '虚拟机启动已取消'));
      };
      op.waiters.set(token, failWaiter);
      signal?.addEventListener('abort', onAbort, { once: true });

      op.promise.then(
        () => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          op.waiters.delete(token);
          if (signal?.aborted) {
            reject(fault('CANCELLED', '虚拟机启动已取消'));
            return;
          }
          resolve();
        },
        err => {
          failWaiter(err);
        },
      );
    });
  }

  function runStop(manual: boolean): Promise<void> {
    clearIdleTimer();
    idleSince = null;
    if (manual) {
      manualStopEpoch += 1;
      for (const rec of leases) rec.released = true;
      leases.clear();
    }
    if (stopOp) return stopOp;

    const op = (async () => {
      if (startOp) {
        detachStartOp(startOp);
      }
      if (drainingStart) {
        await drainingStart.catch(() => {});
      }
      let beforeErr: unknown;
      let hasBeforeErr = false;
      let releaseBeforeStop: (() => void) | void = undefined;
      try {
        releaseBeforeStop = await beforeStop?.();
      } catch (err) {
        beforeErr = err;
        hasBeforeErr = true;
      }
      try {
        await vm.stop();
        needsStop = false;
        prepared = false;
        if (currentStatus.state !== 'stopped' && currentStatus.state !== 'missing' && currentStatus.state !== 'unsupported') {
          publishStatus({
            kind: currentStatus.kind,
            state: 'stopped',
            ...(currentStatus.version ? { version: currentStatus.version } : {}),
          });
        }
      } finally {
        if (typeof releaseBeforeStop === 'function') {
          try {
            releaseBeforeStop();
          } catch {
            /* 释放回调异常不覆盖停机结果 */
          }
        }
      }
      if (hasBeforeErr) throw beforeErr;
    })().finally(() => {
      if (stopOp === op) stopOp = null;
      if (currentStatus.state === 'running' && leases.size === 0 && policyLoaded && !currentPolicy.resident && !shuttingDown && !startOp) {
        scheduleIdleTimer(true);
      }
    });

    stopOp = op;
    return op;
  }

  function waitWithSignal(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
    if (!signal) return promise.catch(() => {});
    if (signal.aborted) return Promise.reject(fault('CANCELLED', '虚拟机启动已取消'));
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(fault('CANCELLED', '虚拟机启动已取消'));
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
      );
    });
  }

  function beginShutdown(): void {
    shuttingDown = true;
    clearIdleTimer();
    idleSince = null;
    if (!startOp) return;
    const op = startOp;
    detachStartOp(op);
    const err = fault('CANCELLED', '服务正在退出，无法使用虚拟机');
    for (const rejectWaiter of [...op.waiters.values()]) rejectWaiter(err);
    op.waiters.clear();
  }

  function assertWakeAllowed() {
    if (blocked || changingPower) {
      throw fault('vm_not_running', changingPower ? '虚拟机正在切换电源状态，请稍后重试' :
        `虚拟机「${wake?.name()}」已手动停止，请启动并继续`);
    }
  }

  async function power(allow: boolean, operation: () => Promise<void>) {
    if (!wake) return operation();
    if (changingPower) throw fault('CONFLICT', '正在切换虚拟机电源状态');
    changingPower = true;
    try {
      // 停机前先落盘，启动成功后才解除禁止唤醒。关机失败也不能让后台自动重试启动。
      if (!allow) {
        await wake.save(false);
        blocked = true;
      }
      await operation();
      if (allow && blocked) {
        await wake.save(true);
        blocked = false;
      }
    } finally {
      changingPower = false;
      deps.onSessionsChanged?.();
    }
  }

  return {
    manuallyStopped: () => blocked,
    occupants: () => [...leases].map(({ kind, id }) => ({ kind, id })),
    async sleep() {
      if (blocked || changingPower || leases.size || startOp || shuttingDown) throw fault('CONFLICT', '当前状态不允许休眠');
      await runStop(false);
    },
    async acquire(use, o) {
      assertWakeAllowed();
      if (shuttingDown) {
        throw fault('ENGINE_UNAVAILABLE', '服务正在退出，无法使用虚拟机');
      }
      if (o.signal?.aborted) {
        throw fault('CANCELLED', '虚拟机启动已取消');
      }

      if (!o.start) {
        if (stopOp || startOp || !prepared || currentStatus.state !== 'running') {
          throw fault('vm_not_running', '虚拟机未运行');
        }
        return createLease(use, false);
      }

      const entryStopEpoch = manualStopEpoch;

      while (true) {
        assertWakeAllowed();
        if (shuttingDown) {
          throw fault('ENGINE_UNAVAILABLE', '服务正在退出，无法使用虚拟机');
        }
        if (o.signal?.aborted) {
          throw fault('CANCELLED', '虚拟机启动已取消');
        }
        if (manualStopEpoch !== entryStopEpoch) {
          throw fault('CANCELLED', '虚拟机已手动关闭');
        }
        if (stopOp) {
          await waitWithSignal(stopOp, o.signal);
          continue;
        }
        if (drainingStart) {
          await waitWithSignal(drainingStart, o.signal);
          continue;
        }
        if (prepared && currentStatus.state === 'running' && !startOp) {
          return createLease(use, true);
        }

        await joinStart(false, o.signal);
        assertWakeAllowed();

        if (shuttingDown) {
          throw fault('ENGINE_UNAVAILABLE', '服务正在退出，无法使用虚拟机');
        }
        if (o.signal?.aborted) {
          throw fault('CANCELLED', '虚拟机启动已取消');
        }
        if (manualStopEpoch !== entryStopEpoch) {
          throw fault('CANCELLED', '虚拟机已手动关闭');
        }
        if (stopOp || drainingStart) {
          continue;
        }
        if (prepared && currentStatus.state === 'running') {
          return createLease(use, true);
        }
      }
    },

    activeSessions() {
      let count = 0;
      for (const rec of leases) if (driverSession(rec)) count++;
      return count;
    },

    activeUses() {
      return leases.size;
    },

    status() {
      return { ...currentStatus };
    },

    onStatus(cb) {
      statusListeners.add(cb);
      return () => {
        statusListeners.delete(cb);
      };
    },

    policy() {
      if (policyError) throw policyError;
      return { ...currentPolicy };
    },

    refreshPolicy() {
      const run = policyQueue.then(loadPolicy);
      policyQueue = run.catch(() => {});
      return run;
    },

    setPolicy(patch) {
      if (patch.idleMinutes !== undefined && !isValidIdleMinutes(patch.idleMinutes)) {
        return Promise.reject(
          fault('INVALID_ARGUMENT', `空闲关闭时间需为 ${VM_IDLE_MINUTES_MIN} 到 ${VM_IDLE_MINUTES_MAX} 之间的整数分钟`),
        );
      }
      if (patch.resident !== undefined && typeof patch.resident !== 'boolean') {
        return Promise.reject(fault('INVALID_ARGUMENT', '常驻开关必须为布尔值'));
      }
      const run = policyQueue.then(async () => {
        if (policyError) throw policyError;
        const next: VmPolicy = {
          idleMinutes: patch.idleMinutes !== undefined ? patch.idleMinutes : currentPolicy.idleMinutes,
          resident: patch.resident !== undefined ? patch.resident : currentPolicy.resident,
        };
        if (!isValidIdleMinutes(next.idleMinutes)) {
          throw fault('INVALID_ARGUMENT', `空闲关闭时间需为 ${VM_IDLE_MINUTES_MIN} 到 ${VM_IDLE_MINUTES_MAX} 之间的整数分钟`);
        }
        if (typeof next.resident !== 'boolean') {
          throw fault('INVALID_ARGUMENT', '常驻开关必须为布尔值');
        }
        try {
          await policyStore?.write(next);
        } catch (error) {
          if (error instanceof VmPolicyReadError) suspendPolicy(error);
          throw error;
        }
        applyPolicy(next, false);
      });
      // 前一次写盘失败不阻塞后续修改
      policyQueue = run.catch(() => {});
      return run;
    },

    start: () => power(true, async () => {
      if (shuttingDown) {
        throw fault('ENGINE_UNAVAILABLE', '服务正在退出，无法启动虚拟机');
      }
      const entryStopEpoch = manualStopEpoch;
      while (stopOp || drainingStart) {
        await (stopOp ?? drainingStart)!.catch(() => {});
        if (shuttingDown) {
          throw fault('ENGINE_UNAVAILABLE', '服务正在退出，无法启动虚拟机');
        }
        if (manualStopEpoch !== entryStopEpoch) {
          throw fault('CANCELLED', '虚拟机已手动关闭');
        }
      }
      if (prepared && currentStatus.state === 'running' && !startOp) {
        if (leases.size === 0) scheduleIdleTimer(false);
        return;
      }
      if (startOp && !startOp.allowInstall) {
        try {
          await joinStart(false);
          if (manualStopEpoch !== entryStopEpoch) {
            throw fault('CANCELLED', '虚拟机已手动关闭');
          }
          return;
        } catch (err) {
          if (shuttingDown) {
            throw fault('ENGINE_UNAVAILABLE', '服务正在退出，无法启动虚拟机');
          }
          if (manualStopEpoch !== entryStopEpoch) {
            throw fault('CANCELLED', '虚拟机已手动关闭');
          }
          if (!isInstallRequiredError(err)) {
            throw err;
          }
          // 仅当按需启动因“需要安装”失败时，手动 start 才用 install: true 重试。
        }
      }
      await joinStart(true);
      if (manualStopEpoch !== entryStopEpoch) {
        throw fault('CANCELLED', '虚拟机已手动关闭');
      }
    }),

    async stop() {
      if (shuttingDown && shutdownPromise) return shutdownPromise;
      await power(false, () => runStop(true));
    },

    beginShutdown,

    shutdown() {
      beginShutdown();
      if (shutdownPromise) return shutdownPromise;
      shutdownPromise = (async () => {
        clearIdleTimer();
        idleSince = null;
        let firstError: unknown;
        let hasError = false;
        const recordError = (err: unknown) => {
          if (!hasError) {
            firstError = err;
            hasError = true;
          }
        };
        try {
          if (!needsStop && !startOp && !drainingStart && !stopOp && !vmProbeDone) {
            await vmProbe.catch(() => {});
          }
          if (startOp) {
            detachStartOp(startOp);
          }
          if (drainingStart) {
            await drainingStart.catch(() => {});
          }
          if (stopOp) {
            await stopOp.catch(() => {});
          }
          for (const rec of leases) rec.released = true;
          leases.clear();
          try {
            await beforeShutdown?.();
          } catch (err) {
            recordError(err);
          }
          const isActiveState =
            currentStatus.state !== 'stopped'
            && currentStatus.state !== 'missing'
            && currentStatus.state !== 'unsupported';
          if (needsStop || isActiveState) {
            try {
              await runStop(true);
            } catch (err) {
              recordError(err);
            }
          }
          await vm.drain();
          if (!vmProbeDone) {
            await vmProbe.catch(() => {});
          }
        } finally {
          clearIdleTimer();
          idleSince = null;
          for (const rec of leases) rec.released = true;
          leases.clear();
          unsubVm();
        }
        if (hasError) throw firstError;
      })();
      return shutdownPromise;
    },
  };
}
