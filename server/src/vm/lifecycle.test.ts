import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EngineFault, fault, type VmHost, type VmStatus } from '../engine/contract.js';
import { TopologyStore } from '../egress/store.js';
import type { VmPolicy } from '@cosyee/shared';
import { createVmLifecycle, type VmClock } from './lifecycle.js';

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeClock(start = 1_000_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();

  const clock: VmClock = {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { at: now + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout(handle) {
      timers.delete(handle as number);
    },
  };

  async function advance(ms: number) {
    const target = now + ms;
    while (true) {
      let earliestId: number | null = null;
      let earliestAt = Infinity;
      for (const [id, entry] of timers) {
        if (entry.at <= target && entry.at < earliestAt) {
          earliestAt = entry.at;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = timers.get(earliestId)!;
      timers.delete(earliestId);
      now = entry.at;
      entry.fn();
      await flushMicrotasks();
    }
    now = target;
  }

  return {
    clock,
    advance,
    pendingTimers: () => timers.size,
  };
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

interface FakeVmController {
  vm: VmHost;
  statusCalls: number;
  ensureCalls: number;
  installCalls: number;
  stopCalls: number;
  terminatedCalls: number;
  lastEnsureSignal?: AbortSignal;
  lastEnsureInstall?: boolean;
  setStatus(s: VmStatus, emit?: boolean): void;
  setNextEnsure(gate: Deferred<void> | null, opts?: { ignoreAbort?: boolean }): void;
  setNextStop(gate: Deferred<void> | null): void;
  simulateUnexpectedExit(): void;
}

/**
 * 贴合真实 createVmHost 行为的假实现：
 * - 未经 ensure() 时 owned=false，exec() 抛 ENGINE_UNAVAILABLE，stop() 照样关掉在运行的虚拟机；
 * - ensure({ install: false }) 遇到未安装或未完成安装直接报错，不安装且不把状态改成 fault；
 * - 其他 ensure 失败会把状态缓存为 fault，之后 status() 返回该缓存 fault。
 */
function createFakeVm(
  initial: VmStatus = { kind: 'wsl2', state: 'stopped', version: '1-test' },
): FakeVmController {
  let state: VmStatus = { ...initial };
  let installed = initial.state !== 'missing';
  let readyMark = Boolean(initial.version);
  let owned = false;
  let pending: Promise<void> | null = null;
  const listeners = new Set<(s: VmStatus) => void>();
  let nextEnsure: { gate: Deferred<void>; ignoreAbort: boolean } | null = null;
  let nextStop: Deferred<void> | null = null;

  const emitState = (next: VmStatus) => {
    state = { ...next };
    for (const cb of listeners) cb({ ...state });
  };

  const ctrl: FakeVmController = {
    statusCalls: 0,
    ensureCalls: 0,
    installCalls: 0,
    stopCalls: 0,
    terminatedCalls: 0,
    lastEnsureSignal: undefined,
    lastEnsureInstall: undefined,
    setStatus(s, emit = false) {
      state = { ...s };
      if (s.state !== 'running') owned = false;
      if (emit) {
        for (const cb of listeners) cb({ ...state });
      }
    },
    setNextEnsure(gate, opts) {
      nextEnsure = gate ? { gate, ignoreAbort: Boolean(opts?.ignoreAbort) } : null;
    },
    setNextStop(gate) {
      nextStop = gate;
    },
    simulateUnexpectedExit() {
      owned = false;
      emitState({ kind: state.kind, state: 'stopped', version: state.version });
    },
    vm: {
      paths: { toGuest: p => p, toHost: p => p },
      async status() {
        ctrl.statusCalls += 1;
        return { ...state };
      },
      async ensure(o) {
        ctrl.ensureCalls += 1;
        ctrl.lastEnsureSignal = o?.signal;
        ctrl.lastEnsureInstall = o?.install;
        const install = o?.install ?? true;

        if (pending) {
          await pending;
          return;
        }

        const runBoot = (async () => {
          if (o?.signal?.aborted) {
            throw fault('CANCELLED', '虚拟机启动已取消');
          }
          if (!install && (!installed || !readyMark)) {
            throw fault(
              'ENGINE_UNAVAILABLE',
              installed ? '虚拟机安装未完成，请先手动完成安装' : '虚拟机尚未安装，请先手动安装虚拟机',
              { detail: { installRequired: true } },
            );
          }
          if (!installed || !readyMark) {
            ctrl.installCalls += 1;
          }
          const planned = nextEnsure;
          nextEnsure = null;
          try {
            if (planned) {
              emitState({ kind: state.kind, state: !installed ? 'installing' : 'starting', version: state.version });
              await new Promise<void>((resolve, reject) => {
                const onAbort = () => {
                  if (!planned.ignoreAbort) reject(fault('CANCELLED', '虚拟机启动已取消'));
                };
                o?.signal?.addEventListener('abort', onAbort, { once: true });
                planned.gate.promise.then(
                  () => {
                    o?.signal?.removeEventListener('abort', onAbort);
                    resolve();
                  },
                  err => {
                    o?.signal?.removeEventListener('abort', onAbort);
                    reject(err);
                  },
                );
              });
            }
            installed = true;
            readyMark = true;
            owned = true;
            emitState({ kind: state.kind, state: 'running', version: state.version ?? '1-test' });
          } catch (cause) {
            const err = cause instanceof EngineFault ? cause : fault('ENGINE_UNAVAILABLE', String(cause));
            emitState({ kind: state.kind, state: 'fault', reason: err.message });
            throw err;
          }
        })().finally(() => {
          pending = null;
        });

        pending = runBoot;
        await runBoot;
      },
      async exec() {
        if (!owned || state.state !== 'running') {
          throw fault('ENGINE_UNAVAILABLE', '请先启动专用虚拟机');
        }
        return { code: 0, stdout: '', stderr: '' };
      },
      spawn() {
        if (!owned || state.state !== 'running') {
          throw fault('ENGINE_UNAVAILABLE', '请先启动专用虚拟机');
        }
        throw new Error('not used');
      },
      async stop() {
        ctrl.stopCalls += 1;
        if (pending) {
          await pending.catch(() => {});
        }
        const gate = nextStop;
        nextStop = null;
        if (gate) {
          await gate.promise;
        }
        const wasRunning = state.state === 'running';
        if (wasRunning) {
          ctrl.terminatedCalls += 1;
        }
        const shouldPublish = owned || wasRunning;
        owned = false;
        if (shouldPublish) {
          emitState({ kind: state.kind, state: 'stopped', version: state.version ?? '1-test' });
        }
      },
      async drain() {},
      onState(cb) {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    },
  };
  return ctrl;
}

describe('createVmLifecycle', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true });
    }
  });

  it('两机重启后只有休眠机可按需并发唤醒，手动停止优先于后台常驻', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'vm-power-'));
    dirs.push(dir);
    async function open(name: string) {
      const store = new TopologyStore(path.join(dir, name));
      const fake = createFakeVm();
      const lc = createVmLifecycle({ vm: fake.vm, initialPolicy: { resident: true, idleMinutes: 10 },
        wake: { name: () => name, allowed: await store.readWakeAllowed(), save: value => store.writeVmOn(value) } });
      return { lc, fake };
    }
    const a = await open('甲');
    const b = await open('乙');
    await Promise.all([a.lc.start(), b.lc.start()]);
    await Promise.all([a.lc.sleep(), b.lc.stop()]);
    await Promise.all([a.lc.shutdown(), b.lc.shutdown()]);
    const sleeping = await open('甲');
    const stopped = await open('乙');
    const use = { kind: 'session' as const, id: 'job' };
    for (const { lc, fake } of [sleeping, stopped]) {
      await expect(lc.acquire(use, { start: false })).rejects.toMatchObject({ code: 'vm_not_running' });
      expect(fake.ensureCalls).toBe(0);
    }
    await expect(stopped.lc.acquire(use, { start: true })).rejects.toThrow('乙');
    expect(stopped.fake.ensureCalls).toBe(0);
    const leases = await Promise.all([1, 2].map(() => sleeping.lc.acquire(use, { start: true })));
    expect(sleeping.fake.ensureCalls).toBe(1);
    await expect(sleeping.lc.sleep()).rejects.toMatchObject({ code: 'CONFLICT' });
    leases.forEach(l => l.release());
    await stopped.lc.start();
    expect(stopped.lc.manuallyStopped()).toBe(false);
    expect(await new TopologyStore(path.join(dir, '乙')).readWakeAllowed()).toBe(true);
    await Promise.all([sleeping.lc.shutdown(), stopped.lc.shutdown()]);
  });

  it('规则 1：同 kind+id 可多次占用各自释放，重复 release 只算一次', async () => {
    const fake = createFakeVm();
    const { clock, advance } = createFakeClock();
    const lc = createVmLifecycle({ vm: fake.vm, clock, initialPolicy: { idleMinutes: 5, resident: false } });
    await flushMicrotasks();

    const lease1 = await lc.acquire({ kind: 'session', id: 's1' }, { start: true });
    const lease2 = await lc.acquire({ kind: 'session', id: 's1' }, { start: true });
    expect(fake.ensureCalls).toBe(1);
    await expect(fake.vm.exec(['true'])).resolves.toMatchObject({ code: 0 });

    // 重复释放 lease1 不得抵消 lease2 的占用
    lease1.release();
    lease1.release();
    await advance(10 * 60_000);
    expect(fake.stopCalls).toBe(0);
    expect(lc.status().state).toBe('running');

    lease2.release();
    await advance(5 * 60_000);
    expect(fake.stopCalls).toBe(1);
    expect(lc.status().state).toBe('stopped');
  });

  it('规则 2：并发 acquire(start:true) 只启动一次；单个取消不中止他人；全取消才中止；失败后可重试', async () => {
    const fake = createFakeVm();
    const gate1 = deferred<void>();
    fake.setNextEnsure(gate1);
    const lc = createVmLifecycle({ vm: fake.vm });
    await flushMicrotasks();

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = lc.acquire({ kind: 'session', id: 's1' }, { start: true, signal: ac1.signal });
    const p2 = lc.acquire({ kind: 'delegate', id: 'd1' }, { start: true, signal: ac2.signal });
    await flushMicrotasks();
    expect(fake.ensureCalls).toBe(1);

    // 取消第一个等待者，启动不得中止
    ac1.abort();
    await expect(p1).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fake.lastEnsureSignal?.aborted).toBe(false);

    // 放行启动，第二个等待者成功拿到租约
    gate1.resolve();
    const lease2 = await p2;
    expect(lc.status().state).toBe('running');
    lease2.release();

    // 手动停止后再测：最后一个等待者也取消时中止启动
    await lc.stop();
    const gate2 = deferred<void>();
    fake.setNextEnsure(gate2);
    const ac3 = new AbortController();
    const p3 = lc.acquire({ kind: 'login', id: 'l1' }, { start: true, signal: ac3.signal });
    await flushMicrotasks();
    expect(fake.ensureCalls).toBe(2);
    ac3.abort();
    await expect(p3).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fake.lastEnsureSignal?.aborted).toBe(true);
    await flushMicrotasks();

    // 启动失败：所有等待者都得到原因，占用清掉，下次能重试成功
    const gate3 = deferred<void>();
    fake.setNextEnsure(gate3);
    const p4 = lc.acquire({ kind: 'session', id: 's4' }, { start: true });
    const p5 = lc.acquire({ kind: 'session', id: 's5' }, { start: true });
    await flushMicrotasks();
    gate3.reject(fault('ENGINE_UNAVAILABLE', '磁盘满'));
    await expect(p4).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE', message: '磁盘满' });
    await expect(p5).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE', message: '磁盘满' });

    const leaseRetry = await lc.acquire({ kind: 'session', id: 's6' }, { start: true });
    expect(lc.status().state).toBe('running');
    leaseRetry.release();
  });

  it('规则 3：acquire(start:false) 未运行或启动中抛 vm_not_running，不触发也不打断启动', async () => {
    const fake = createFakeVm();
    const lc = createVmLifecycle({ vm: fake.vm });
    await flushMicrotasks();

    await expect(lc.acquire({ kind: 'account-test', id: 'q1' }, { start: false })).rejects.toMatchObject({
      code: 'vm_not_running',
    });
    expect(fake.ensureCalls).toBe(0);

    // 正在启动时按“没在运行”处理，且不打断正在进行的启动
    const gate = deferred<void>();
    fake.setNextEnsure(gate);
    const starting = lc.acquire({ kind: 'session', id: 's1' }, { start: true });
    await flushMicrotasks();
    expect(fake.ensureCalls).toBe(1);

    await expect(lc.acquire({ kind: 'account-test', id: 'q2' }, { start: false })).rejects.toMatchObject({
      code: 'vm_not_running',
    });
    expect(fake.lastEnsureSignal?.aborted).toBe(false);

    gate.resolve();
    const lease = await starting;

    // 运行中时 start:false 可以成功登记占用
    const readLease = await lc.acquire({ kind: 'account-test', id: 'q3' }, { start: false });
    readLease.release();
    lease.release();
  });

  it('规则 4：空闲计时、新占用取消、resident 不关、改策略重算、手动启动计时、启动时认领遗留运行态', async () => {
    // 4a. 启动时发现已经在运行 -> 自动认领并按空闲规则关闭，绝不调 ensure
    const runningVm = createFakeVm({ kind: 'wsl2', state: 'running', version: '1-test' });
    const c1 = createFakeClock();
    const lc1 = createVmLifecycle({
      vm: runningVm.vm,
      clock: c1.clock,
      initialPolicy: { idleMinutes: 5, resident: false },
    });
    await flushMicrotasks();
    expect(lc1.status().state).toBe('running');
    expect(runningVm.ensureCalls).toBe(0);
    await c1.advance(5 * 60_000);
    expect(runningVm.stopCalls).toBe(1);
    expect(runningVm.terminatedCalls).toBe(1);
    expect(lc1.status().state).toBe('stopped');

    // 4b. 手动 start 也计时；改策略立即重算；resident 为真不关
    const fake = createFakeVm();
    const c2 = createFakeClock();
    const lc2 = createVmLifecycle({
      vm: fake.vm,
      clock: c2.clock,
      initialPolicy: { idleMinutes: 10, resident: false },
    });
    await flushMicrotasks();

    await lc2.start();
    expect(lc2.status().state).toBe('running');
    await c2.advance(4 * 60_000);
    expect(fake.stopCalls).toBe(0);

    // 设为常驻 -> 超过 10 分钟也不关
    await lc2.setPolicy({ resident: true });
    await c2.advance(30 * 60_000);
    expect(fake.stopCalls).toBe(0);

    // 取消常驻并把空闲时间改短为 3 分钟 -> 3 分钟后关闭
    await lc2.setPolicy({ resident: false, idleMinutes: 3 });
    await c2.advance(2 * 60_000);
    expect(fake.stopCalls).toBe(0);
    await c2.advance(1 * 60_000);
    expect(fake.stopCalls).toBe(1);

    // 再次启动（先改回 10 分钟），已空闲 4 分钟时把 idleMinutes 改为 3 -> 立即关闭
    await lc2.setPolicy({ idleMinutes: 10 });
    await lc2.start();
    await c2.advance(4 * 60_000);
    expect(fake.stopCalls).toBe(1);
    await lc2.setPolicy({ idleMinutes: 3 });
    await flushMicrotasks();
    expect(fake.stopCalls).toBe(2);
  });

  it('规则 5：关闭进行中来 acquire(start:true) 等关闭结束再启动；计时到点与新占用竞争时不关掉刚占用的虚拟机', async () => {
    const fake = createFakeVm();
    const { clock, advance } = createFakeClock();
    const lc = createVmLifecycle({
      vm: fake.vm,
      clock,
      initialPolicy: { idleMinutes: 2, resident: false },
    });
    await flushMicrotasks();

    await lc.start();
    const stopGate = deferred<void>();
    fake.setNextStop(stopGate);
    const stopPromise = lc.stop();
    await flushMicrotasks();
    expect(fake.stopCalls).toBe(1);

    // 关闭进行中来了 acquire(start:true)，必须等关闭结束再启动
    const acquirePromise = lc.acquire({ kind: 'session', id: 's1' }, { start: true });
    await flushMicrotasks();
    expect(fake.ensureCalls).toBe(1); // 还没开始第二次启动

    stopGate.resolve();
    await stopPromise;
    const lease = await acquirePromise;
    expect(fake.ensureCalls).toBe(2);
    expect(lc.status().state).toBe('running');

    // 释放后计时到点前拿到新占用 -> 不会关掉
    lease.release();
    await advance(1 * 60_000);
    const lease2 = await lc.acquire({ kind: 'browser', id: 'b1' }, { start: true });
    await advance(5 * 60_000);
    expect(fake.stopCalls).toBe(1);
    expect(lc.status().state).toBe('running');
    lease2.release();
  });

  it('规则 6：手动 stop 立即关并清空占用，迟到的 release 无害，之后还能按需启动', async () => {
    const fake = createFakeVm();
    const { clock, advance } = createFakeClock();
    const lc = createVmLifecycle({ vm: fake.vm, clock, initialPolicy: { idleMinutes: 5, resident: false } });
    await flushMicrotasks();

    const lease1 = await lc.acquire({ kind: 'session', id: 's1' }, { start: true });
    await lc.stop();
    expect(fake.stopCalls).toBe(1);
    expect(lc.status().state).toBe('stopped');

    // 迟到的 release 无害
    expect(() => lease1.release()).not.toThrow();

    // 手动关闭后再 acquire 照样按需启动
    const lease2 = await lc.acquire({ kind: 'session', id: 's2' }, { start: true });
    expect(fake.ensureCalls).toBe(2);
    expect(lc.status().state).toBe('running');

    // 之前的迟到 release 不会影响新租约
    lease1.release();
    await advance(10 * 60_000);
    expect(fake.stopCalls).toBe(1);
    lease2.release();
  });

  it('规则 7：shutdown 拒绝后续 acquire/start、等待在途启停、可重复调用；从未启动/认领时不碰 vm.stop', async () => {
    // 7a. 从未启动也没认领 -> shutdown 不调 vm.stop
    const idleVm = createFakeVm({ kind: 'wsl2', state: 'stopped', version: '1-test' });
    const lcIdle = createVmLifecycle({ vm: idleVm.vm });
    await flushMicrotasks();
    await lcIdle.shutdown();
    await lcIdle.shutdown();
    expect(idleVm.stopCalls).toBe(0);
    await expect(lcIdle.acquire({ kind: 'session', id: 's1' }, { start: true })).rejects.toBeInstanceOf(EngineFault);
    await expect(lcIdle.start()).rejects.toBeInstanceOf(EngineFault);

    // 7b. 正在启动时调用 shutdown -> 中止并等启动收尾，再执行 beforeShutdown 与 vm.stop
    const busyVm = createFakeVm();
    const order: string[] = [];
    const lcBusy = createVmLifecycle({
      vm: busyVm.vm,
      beforeShutdown: () => { order.push('beforeShutdown'); },
      beforeStop: () => { order.push('beforeStop'); },
    });
    await flushMicrotasks();

    const ensureGate = deferred<void>();
    busyVm.setNextEnsure(ensureGate);
    const pendingAcquire = lcBusy.acquire({ kind: 'session', id: 's1' }, { start: true });
    await flushMicrotasks();

    const sd1 = lcBusy.shutdown();
    const sd2 = lcBusy.shutdown();
    await expect(pendingAcquire).rejects.toMatchObject({ code: 'CANCELLED' });
    await Promise.all([sd1, sd2]);
    expect(order).toEqual(['beforeShutdown', 'beforeStop']);
    expect(busyVm.stopCalls).toBe(1);
  });

  it('规则 8：acquire 遇到未安装或安装未完成传 install:false 不得自动安装；手动 start 允许安装', async () => {
    const missingVm = createFakeVm({ kind: 'wsl2', state: 'missing' });
    const lcMissing = createVmLifecycle({ vm: missingVm.vm });
    await flushMicrotasks();

    await expect(lcMissing.acquire({ kind: 'session', id: 's1' }, { start: true })).rejects.toMatchObject({
      code: 'ENGINE_UNAVAILABLE',
    });
    expect(missingVm.lastEnsureInstall).toBe(false);
    expect(missingVm.installCalls).toBe(0);
    expect(lcMissing.status().state).toBe('missing');

    // 手动 start 允许走 ensure(install:true) 安装并启动
    await lcMissing.start();
    expect(missingVm.lastEnsureInstall).toBe(true);
    expect(missingVm.installCalls).toBe(1);
    expect(lcMissing.status().state).toBe('running');

    // 安装未完成（stopped 且没有 version）同样拒绝自动安装
    const halfVm = createFakeVm({ kind: 'wsl2', state: 'stopped', reason: '上次安装没有完成' });
    const lcHalf = createVmLifecycle({ vm: halfVm.vm });
    await flushMicrotasks();
    await expect(lcHalf.acquire({ kind: 'session', id: 's2' }, { start: true })).rejects.toMatchObject({
      code: 'ENGINE_UNAVAILABLE',
    });
    expect(halfVm.installCalls).toBe(0);
    expect(lcHalf.status().state).toBe('stopped');
  });

  it('规则 9：status() 同步返回最近已知状态，不调用 VmHost.status()', async () => {
    const fake = createFakeVm({ kind: 'wsl2', state: 'stopped', version: '1-test' });
    const lc = createVmLifecycle({ vm: fake.vm });
    await flushMicrotasks();
    const callsAfterBoot = fake.statusCalls;

    const seen: VmStatus[] = [];
    const off = lc.onStatus(s => seen.push(s));

    expect(lc.status().state).toBe('stopped');
    expect(lc.status().state).toBe('stopped');
    expect(fake.statusCalls).toBe(callsAfterBoot);

    fake.setStatus({ kind: 'wsl2', state: 'running', version: '1-test' }, true);
    expect(lc.status().state).toBe('running');
    expect(seen.at(-1)?.state).toBe('running');
    expect(fake.statusCalls).toBe(callsAfterBoot);
    off();
  });

  it('策略首次读取或后续读取失败都暂停空闲关闭，重新读成功后恢复', async () => {
    const fake = createFakeVm();
    const { clock, advance } = createFakeClock();
    let broken = true;
    let writes = 0;
    const lc = createVmLifecycle({ vm: fake.vm, clock, policyStore: {
      async read() {
        if (broken) throw new Error('EACCES /private/config');
        return { idleMinutes: 1, resident: false };
      },
      async write() { writes++; },
    } });
    await lc.start();
    await advance(15 * 60_000);
    expect(fake.stopCalls).toBe(0);
    await expect(lc.setPolicy({ resident: true })).rejects.toThrow('无法读取');
    expect(writes).toBe(0);
    broken = false;
    await lc.refreshPolicy!();
    expect(lc.policy()).toEqual({ idleMinutes: 1, resident: false });
    broken = true;
    await expect(lc.refreshPolicy!()).rejects.toThrow('无法读取');
    await advance(15 * 60_000);
    expect(fake.stopCalls).toBe(0);
    broken = false;
    await lc.refreshPolicy!();
    await advance(59_999);
    expect(fake.stopCalls).toBe(0);
    await advance(1);
    expect(fake.stopCalls).toBe(1);
    await lc.shutdown();
  });

  it.each(['读取恢复', '刷新关闭常驻', '保存关闭常驻'])('%s时有后台占用，释放后仍重新计满空闲时间', async kind => {
    const fake = createFakeVm();
    const { clock, advance } = createFakeClock();
    let broken = false;
    let policy = { idleMinutes: 1, resident: kind !== '读取恢复' };
    const lc = createVmLifecycle({ vm: fake.vm, clock, policyStore: {
      async read() {
        if (broken) throw new Error('EACCES');
        return policy;
      },
      async write(next) { policy = next; },
    } });
    await lc.start();
    if (kind === '读取恢复') {
      broken = true;
      await expect(lc.refreshPolicy!()).rejects.toThrow('无法读取');
    }
    await advance(15 * 60_000);
    const lease = await lc.acquire({ kind: 'account-test', id: 'q1' }, { start: false });
    broken = false;
    if (kind === '保存关闭常驻') await lc.setPolicy({ resident: false });
    else {
      policy = { idleMinutes: 1, resident: false };
      await lc.refreshPolicy!();
    }
    lease.release();
    await advance(59_999);
    expect(fake.stopCalls).toBe(0);
    await advance(1);
    expect(fake.stopCalls).toBe(1);
    await lc.shutdown();
  });

  it('规则 10：策略存储沿用 engine-vm.json，写入保留 on，非法字段或文件缺失回落默认值', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cosyee-vm-policy-'));
    dirs.push(dir);
    const store = new TopologyStore(dir);

    // 旧文件已有 on: false，写策略必须保留 on: false
    await store.writeVmOn(false);
    const fake = createFakeVm();
    const lc = createVmLifecycle({
      vm: fake.vm,
      policyStore: { read: () => store.readVmPolicy(), write: p => store.writeVmPolicy(p) },
    });
    await flushMicrotasks();
    expect(lc.policy()).toEqual({ idleMinutes: 10, resident: false });

    await lc.setPolicy({ idleMinutes: 25, resident: true });
    expect(await store.readVmOn()).toBe(false);
    expect(await store.readVmPolicy()).toEqual({ idleMinutes: 25, resident: true });

    const raw = JSON.parse(await readFile(path.join(dir, 'engine-vm.json'), 'utf8'));
    expect(raw).toEqual({ on: false, idleMinutes: 25, resident: true });

    // 超范围的值被 setPolicy 拒绝
    await expect(lc.setPolicy({ idleMinutes: 0 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(lc.setPolicy({ idleMinutes: 1441 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(lc.setPolicy({ idleMinutes: 2.5 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    // 单个字段非法时回落默认值
    await writeFile(path.join(dir, 'engine-vm.json'), '{"on":true,"idleMinutes":-5,"resident":"yes"}');
    expect(await store.readVmPolicy()).toEqual({ idleMinutes: 10, resident: false });
  });

  it('评审修复 1：认领到的运行中虚拟机未 ensure 前不可直接用；start:false 抛 vm_not_running，start:true 先 ensure 再可用', async () => {
    const adoptedVm = createFakeVm({ kind: 'wsl2', state: 'running', version: '1-test' });
    const lc = createVmLifecycle({ vm: adoptedVm.vm });
    await flushMicrotasks();

    // 已认领但未在本进程 ensure，exec 会失败，start:false 必须按未运行拒绝
    expect(lc.status().state).toBe('running');
    await expect(adoptedVm.vm.exec(['true'])).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    await expect(lc.acquire({ kind: 'account-test', id: 'q1' }, { start: false })).rejects.toMatchObject({
      code: 'vm_not_running',
    });

    // start:true 必须走 ensure(install:false)，成功后 exec 可用且 start:false 也放行
    const lease = await lc.acquire({ kind: 'session', id: 's1' }, { start: true });
    expect(adoptedVm.ensureCalls).toBe(1);
    expect(adoptedVm.lastEnsureInstall).toBe(false);
    await expect(adoptedVm.vm.exec(['true'])).resolves.toMatchObject({ code: 0 });

    const readLease = await lc.acquire({ kind: 'account-test', id: 'q2' }, { start: false });
    readLease.release();
    lease.release();
  });

  it('评审修复 2：认领到的虚拟机可通过手动 stop 和空闲关闭真正关掉', async () => {
    const adoptedVm = createFakeVm({ kind: 'wsl2', state: 'running', version: '1-test' });
    const lc = createVmLifecycle({ vm: adoptedVm.vm });
    await flushMicrotasks();

    await lc.stop();
    expect(adoptedVm.stopCalls).toBe(1);
    expect(adoptedVm.terminatedCalls).toBe(1);
    expect(lc.status().state).toBe('stopped');
  });

  it('评审修复 3：手动安装失败缓存 fault 后按需启动不得自动安装；可搭上正在进行的手动安装', async () => {
    const missingVm = createFakeVm({ kind: 'wsl2', state: 'missing' });
    const lc = createVmLifecycle({ vm: missingVm.vm });
    await flushMicrotasks();

    // 手动安装失败 -> VmHost.status() 缓存 fault（没有 version）
    const failGate = deferred<void>();
    missingVm.setNextEnsure(failGate);
    const manualInstall = lc.start();
    await flushMicrotasks();
    failGate.reject(fault('ENGINE_UNAVAILABLE', '用户取消了安装'));
    await expect(manualInstall).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    expect((await missingVm.vm.status()).state).toBe('fault');

    // 之后按需启动：必须拒绝且不得触发安装
    await expect(lc.acquire({ kind: 'session', id: 's1' }, { start: true })).rejects.toMatchObject({
      code: 'ENGINE_UNAVAILABLE',
    });
    expect(missingVm.installCalls).toBe(1); // 只有前面那次手动安装，没有新增安装

    // 手动安装进行中时，按需启动可以搭上正在进行的手动安装
    const okGate = deferred<void>();
    missingVm.setNextEnsure(okGate);
    const manual2 = lc.start();
    await flushMicrotasks();
    const riding = lc.acquire({ kind: 'session', id: 's2' }, { start: true });
    await flushMicrotasks();
    okGate.resolve();
    await manual2;
    const lease = await riding;
    expect(lc.status().state).toBe('running');
    lease.release();
  });

  it('评审修复 4：空闲关闭失败不产生未处理拒绝且重新计时；手动 stop 失败抛给调用方且同样重新计时', async () => {
    const fake = createFakeVm();
    const { clock, advance } = createFakeClock();
    const logged: unknown[] = [];
    const lc = createVmLifecycle({
      vm: fake.vm,
      clock,
      initialPolicy: { idleMinutes: 2, resident: false },
      onError: err => logged.push(err),
    });
    await flushMicrotasks();

    await lc.start();
    expect(lc.status().state).toBe('running');

    // 空闲关闭第一次失败 -> 记日志、不抛出、重新计时，下一个周期重试成功
    const failIdle = deferred<void>();
    fake.setNextStop(failIdle);
    await advance(2 * 60_000);
    failIdle.reject(fault('ENGINE_UNAVAILABLE', '临时终止失败'));
    await flushMicrotasks();
    expect(logged).toHaveLength(1);
    expect(lc.status().state).toBe('running');

    await advance(2 * 60_000);
    expect(fake.stopCalls).toBe(2);
    expect(lc.status().state).toBe('stopped');

    // 手动 stop 失败 -> 照常抛给调用方，且仍在运行无占用时重新计时，2 分钟后自动关掉
    await lc.start();
    const failManual = deferred<void>();
    fake.setNextStop(failManual);
    const manualStop = lc.stop();
    await flushMicrotasks();
    failManual.reject(fault('ENGINE_UNAVAILABLE', '手动停止失败'));
    await expect(manualStop).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE', message: '手动停止失败' });
    expect(lc.status().state).toBe('running');

    await advance(2 * 60_000);
    expect(fake.stopCalls).toBe(4);
    expect(lc.status().state).toBe('stopped');
  });

  it('评审修复 5：最后一个等待者取消后，新请求不得搭上已中止的启动，等其收尾后重新启动', async () => {
    const fake = createFakeVm();
    const lc = createVmLifecycle({ vm: fake.vm });
    await flushMicrotasks();

    // 模拟 ensure 收到 abort 后需要一段时间才收尾（ignoreAbort 用来控制它稍后才 reject）
    const drainGate = deferred<void>();
    fake.setNextEnsure(drainGate, { ignoreAbort: true });
    const ac1 = new AbortController();
    const p1 = lc.acquire({ kind: 'session', id: 's1' }, { start: true, signal: ac1.signal });
    await flushMicrotasks();

    ac1.abort();
    await expect(p1).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fake.lastEnsureSignal?.aborted).toBe(true);

    // 在旧启动尚未收尾前来了新请求：不得收到 CANCELLED，必须等旧启动收尾后再启动一次
    const p2 = lc.acquire({ kind: 'session', id: 's2' }, { start: true });
    await flushMicrotasks();
    expect(fake.ensureCalls).toBe(1); // 还在等旧启动收尾

    drainGate.reject(fault('CANCELLED', '旧启动收尾'));
    const lease2 = await p2;
    expect(fake.ensureCalls).toBe(2);
    expect(lc.status().state).toBe('running');
    lease2.release();
  });

  it('评审修复 6：手动 stop 时先前等待中的 acquire 一律取消不再拉起；关闭后新来的请求正常重启；空闲关闭不取消新请求', async () => {
    const fake = createFakeVm();
    const { clock, advance } = createFakeClock();
    const lc = createVmLifecycle({
      vm: fake.vm,
      clock,
      initialPolicy: { idleMinutes: 1, resident: false },
    });
    await flushMicrotasks();

    // 6a. 启动中恰好忽视中止完成了，但之前已经收到手动 stop -> 原等待者必须 CANCELLED，不得重新拉起
    const raceGate = deferred<void>();
    fake.setNextEnsure(raceGate, { ignoreAbort: true });
    const waitingBeforeStop = lc.acquire({ kind: 'session', id: 's-before' }, { start: true });
    await flushMicrotasks();

    const stopGate = deferred<void>();
    fake.setNextStop(stopGate);
    const manualStop = lc.stop();
    await flushMicrotasks();

    // 手动 stop 之后新来的请求：等关完后重启
    const arrivingAfterStop = lc.acquire({ kind: 'session', id: 's-after' }, { start: true });

    // 让旧启动无视中止直接完成，再放行 stop
    raceGate.resolve();
    await flushMicrotasks();
    await expect(waitingBeforeStop).rejects.toMatchObject({ code: 'CANCELLED' });

    stopGate.resolve();
    await manualStop;
    const leaseAfter = await arrivingAfterStop;
    expect(fake.ensureCalls).toBe(2);
    expect(lc.status().state).toBe('running');
    leaseAfter.release();

    // 6b. 空闲关闭进行中来新请求 -> 等关闭结束再重新启动（不被取消）
    const idleStopGate = deferred<void>();
    fake.setNextStop(idleStopGate);
    await advance(1 * 60_000);
    expect(fake.stopCalls).toBe(2);

    const duringIdleStop = lc.acquire({ kind: 'session', id: 's-idle' }, { start: true });
    idleStopGate.resolve();
    const leaseIdle = await duringIdleStop;
    expect(fake.ensureCalls).toBe(3);
    expect(lc.status().state).toBe('running');
    leaseIdle.release();
  });

  it('评审修复 7：虚拟机异常退出后状态回到 stopped 且不可直接用，下次 acquire(start:true) 重新启动', async () => {
    const fake = createFakeVm();
    const lc = createVmLifecycle({ vm: fake.vm });
    await flushMicrotasks();

    const lease1 = await lc.acquire({ kind: 'session', id: 's1' }, { start: true });
    await expect(fake.vm.exec(['true'])).resolves.toMatchObject({ code: 0 });
    lease1.release();

    // 模拟虚拟机自己退出（非主动关闭）
    fake.simulateUnexpectedExit();
    expect(lc.status().state).toBe('stopped');
    await expect(fake.vm.exec(['true'])).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    await expect(lc.acquire({ kind: 'account-test', id: 'q1' }, { start: false })).rejects.toMatchObject({
      code: 'vm_not_running',
    });

    // 下次 acquire(start:true) 能重新启动并恢复 exec
    const lease2 = await lc.acquire({ kind: 'session', id: 's2' }, { start: true });
    expect(fake.ensureCalls).toBe(2);
    expect(lc.status().state).toBe('running');
    await expect(fake.vm.exec(['true'])).resolves.toMatchObject({ code: 0 });
    lease2.release();
  });

  it('复核返工 3：shutdown 与并发 stop() 共用同一次停机不并发跑两遍；shutdown 中调 stop() 等同一次；抛错时清理且错误可见；先前 stop 失败会重试', async () => {
    // 3a. stop() 进行中调用 shutdown() -> 共用同一次停机，beforeStop 和 vm.stop 只跑一次
    const vm1 = createFakeVm();
    let beforeStopCount = 0;
    const lc1 = createVmLifecycle({
      vm: vm1.vm,
      beforeStop: () => { beforeStopCount += 1; },
    });
    await flushMicrotasks();
    await lc1.start();

    const stopGate = deferred<void>();
    vm1.setNextStop(stopGate);
    const pStop = lc1.stop();
    await flushMicrotasks();
    const pShutdown = lc1.shutdown();
    await flushMicrotasks();
    expect(beforeStopCount).toBe(1);
    expect(vm1.stopCalls).toBe(1);
    stopGate.resolve();
    await Promise.all([pStop, pShutdown]);
    expect(beforeStopCount).toBe(1);
    expect(vm1.stopCalls).toBe(1);

    // 3b. shutdown() 已开始后再调用 stop() -> 等待同一次停机，不重复跑 beforeStop/vm.stop
    const vm2 = createFakeVm();
    let beforeStopCount2 = 0;
    const beforeShutdownGate = deferred<void>();
    const lc2 = createVmLifecycle({
      vm: vm2.vm,
      beforeShutdown: () => beforeShutdownGate.promise,
      beforeStop: () => { beforeStopCount2 += 1; },
    });
    await flushMicrotasks();
    await lc2.start();

    const sd2 = lc2.shutdown();
    await flushMicrotasks();
    const concurrentStop = lc2.stop();
    await flushMicrotasks();
    expect(beforeStopCount2).toBe(0);
    expect(vm2.stopCalls).toBe(0);
    beforeShutdownGate.resolve();
    await Promise.all([sd2, concurrentStop]);
    expect(beforeStopCount2).toBe(1);
    expect(vm2.stopCalls).toBe(1);

    // 3c. 先前 stopOp 失败时，shutdown() 不能当成已停完，应再试一次停机并成功
    const vm3 = createFakeVm();
    const lc3 = createVmLifecycle({ vm: vm3.vm });
    await flushMicrotasks();
    await lc3.start();
    const failStop = deferred<void>();
    vm3.setNextStop(failStop);
    const pStop3 = lc3.stop();
    await flushMicrotasks();
    const pShutdown3 = lc3.shutdown();
    failStop.reject(fault('ENGINE_UNAVAILABLE', '首次停机失败'));
    await expect(pStop3).rejects.toMatchObject({ message: '首次停机失败' });
    await expect(pShutdown3).resolves.toBeUndefined();
    expect(vm3.stopCalls).toBe(2);
    expect(lc3.status().state).toBe('stopped');

    // 3d. beforeShutdown / beforeStop / vm.stop 抛错时，unsubVm 必须执行且错误向 shutdown 调用方抛出
    const vm4 = createFakeVm();
    const lc4 = createVmLifecycle({
      vm: vm4.vm,
      beforeShutdown: () => { throw new Error('beforeShutdown boom'); },
    });
    await flushMicrotasks();
    await lc4.start();
    const seenAfter4: VmStatus[] = [];
    lc4.onStatus(s => seenAfter4.push(s));
    await expect(lc4.shutdown()).rejects.toThrow('beforeShutdown boom');
    expect(vm4.stopCalls).toBe(1); // 即使 beforeShutdown 抛错仍会停机
    const countAfterSd4 = seenAfter4.length;
    vm4.setStatus({ kind: 'wsl2', state: 'running', version: '1-test' }, true);
    expect(seenAfter4.length).toBe(countAfterSd4); // unsubVm 已生效，不再收到 vm 事件
  });

  it('复核返工 5 & 6：publishStatus 隔离监听者异常；start() 遇到非“需要安装”错误原样抛出不重试', async () => {
    const fake = createFakeVm();
    const lc = createVmLifecycle({ vm: fake.vm });
    await flushMicrotasks();

    // 5. 一个监听者抛错不影响其他监听者和状态机
    const seen: VmStatus[] = [];
    lc.onStatus(() => { throw new Error('boom'); });
    lc.onStatus(s => seen.push(s));
    await lc.start();
    expect(lc.status().state).toBe('running');
    expect(seen.at(-1)?.state).toBe('running');
    await lc.stop();

    // 6. 按需启动因非“需要安装”错误失败（例如磁盘满），并发 start() 必须原样抛错而不是用 install:true 重试
    const callsBefore = fake.ensureCalls;
    const gate = deferred<void>();
    fake.setNextEnsure(gate);
    const pAcquire = lc.acquire({ kind: 'session', id: 's1' }, { start: true });
    await flushMicrotasks();
    const pStart = lc.start();
    await flushMicrotasks();
    gate.reject(fault('ENGINE_UNAVAILABLE', '磁盘空间不足'));
    await expect(pAcquire).rejects.toMatchObject({ message: '磁盘空间不足' });
    await expect(pStart).rejects.toMatchObject({ message: '磁盘空间不足' });
    expect(fake.ensureCalls).toBe(callsBefore + 1); // 没有用 install:true 重试第二次
  });

  it('返工3-3：setPolicy 等初始策略读完再合并；并发局部修改按序不丢项；写盘失败保持内存原值且不阻塞后续修改', async () => {
    // 3a. policyStore.read() 被阻塞时调用 setPolicy({ idleMinutes: 15 })，放行 read({ resident: true, idleMinutes: 30 }) 后保留 resident: true
    const fake1 = createFakeVm();
    const readGate = deferred<VmPolicy>();
    const written1: VmPolicy[] = [];
    const lc1 = createVmLifecycle({
      vm: fake1.vm,
      policyStore: {
        read: () => readGate.promise,
        write: async p => { written1.push({ ...p }); },
      },
    });
    const pSet = lc1.setPolicy({ idleMinutes: 15 });
    await flushMicrotasks();
    expect(written1).toHaveLength(0);
    readGate.resolve({ resident: true, idleMinutes: 30 });
    await pSet;
    expect(lc1.policy()).toEqual({ resident: true, idleMinutes: 15 });
    expect(written1).toEqual([{ resident: true, idleMinutes: 15 }]);
    await lc1.shutdown();

    // 3b. 两次并发 setPolicy 各改一项，按顺序合并，不丢任何一项
    const fake2 = createFakeVm();
    const firstWriteGate = deferred<void>();
    const written2: VmPolicy[] = [];
    const lc2 = createVmLifecycle({
      vm: fake2.vm,
      policyStore: {
        read: async () => ({ resident: false, idleMinutes: 10 }),
        write: async p => {
          written2.push({ ...p });
          if (written2.length === 1) await firstWriteGate.promise;
        },
      },
    });
    await flushMicrotasks();
    const c1 = lc2.setPolicy({ idleMinutes: 25 });
    const c2 = lc2.setPolicy({ resident: true });
    await flushMicrotasks();
    expect(written2).toEqual([{ resident: false, idleMinutes: 25 }]);
    firstWriteGate.resolve();
    await Promise.all([c1, c2]);
    expect(lc2.policy()).toEqual({ resident: true, idleMinutes: 25 });
    expect(written2).toEqual([
      { resident: false, idleMinutes: 25 },
      { resident: true, idleMinutes: 25 },
    ]);
    await lc2.shutdown();

    // 3c. 写盘失败时内存策略保持原值并抛错，后续修改仍可用
    const fake3 = createFakeVm();
    let failNext = true;
    const lc3 = createVmLifecycle({
      vm: fake3.vm,
      policyStore: {
        read: async () => ({ resident: false, idleMinutes: 10 }),
        write: async () => {
          if (failNext) {
            failNext = false;
            throw new Error('disk full');
          }
        },
      },
    });
    await flushMicrotasks();
    await expect(lc3.setPolicy({ resident: true })).rejects.toThrow('disk full');
    expect(lc3.policy()).toEqual({ resident: false, idleMinutes: 10 });
    await expect(lc3.setPolicy({ idleMinutes: 18 })).resolves.toBeUndefined();
    expect(lc3.policy()).toEqual({ resident: false, idleMinutes: 18 });
    await lc3.shutdown();
  });

  it('返工4：策略未读完前不触发空闲关闭；读完后按 resident 与 idleSince 计时；永不返回不阻塞 shutdown 且退出后不排定时器', async () => {
    // 1. 慢策略读盘（最终 resident: true）：读完前即使推进 15 分钟也不得误关，读完后保持常驻
    const fake1 = createFakeVm();
    const { clock: clock1, advance: advance1 } = createFakeClock();
    const readGate1 = deferred<VmPolicy>();
    const lc1 = createVmLifecycle({
      vm: fake1.vm,
      clock: clock1,
      policyStore: {
        read: () => readGate1.promise,
        write: async () => {},
      },
    });
    await lc1.start();
    await advance1(15 * 60_000);
    expect(fake1.stopCalls).toBe(0);
    expect(lc1.status().state).toBe('running');

    readGate1.resolve({ resident: true, idleMinutes: 1 });
    await flushMicrotasks();
    await advance1(15 * 60_000);
    expect(fake1.stopCalls).toBe(0);
    expect(lc1.status().state).toBe('running');
    await lc1.shutdown();

    // 2. 慢策略读盘（最终 resident: false, idleMinutes: 10）：读完前过了 6 分钟，读完后只需再过 4 分钟即关
    const fake2 = createFakeVm();
    const { clock: clock2, advance: advance2 } = createFakeClock();
    const readGate2 = deferred<VmPolicy>();
    const lc2 = createVmLifecycle({
      vm: fake2.vm,
      clock: clock2,
      policyStore: {
        read: () => readGate2.promise,
        write: async () => {},
      },
    });
    await lc2.start();
    await advance2(6 * 60_000);
    expect(fake2.stopCalls).toBe(0);

    readGate2.resolve({ resident: false, idleMinutes: 10 });
    await flushMicrotasks();
    await advance2(3 * 60_000);
    expect(fake2.stopCalls).toBe(0);
    await advance2(1 * 60_000);
    expect(fake2.stopCalls).toBe(1);
    expect(lc2.status().state).toBe('stopped');
    await lc2.shutdown();

    // 3. policyStore.read() 挂起时 shutdown() 立即完成；之后 read 才返回也不排定时器
    const fake3 = createFakeVm();
    const { clock: clock3, advance: advance3 } = createFakeClock();
    const readGate3 = deferred<VmPolicy>();
    const lc3 = createVmLifecycle({
      vm: fake3.vm,
      clock: clock3,
      policyStore: {
        read: () => readGate3.promise,
        write: async () => {},
      },
    });
    await lc3.start();
    await lc3.shutdown();
    expect(fake3.stopCalls).toBe(1);

    readGate3.resolve({ resident: false, idleMinutes: 1 });
    await flushMicrotasks();
    await advance3(5 * 60_000);
    expect(fake3.stopCalls).toBe(1);
  });
});
