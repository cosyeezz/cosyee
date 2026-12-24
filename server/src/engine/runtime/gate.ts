import type { AccountRef } from '@cosyee/shared';
import { fault, type AccountGate } from '../contract.js';
import { accountKey, asFault } from './common.js';

type Holder = Parameters<AccountGate['enter']>[1];

export class RuntimeGate implements AccountGate {
  private readonly active = new Map<string, Set<Holder>>();
  private readonly barriers = new Map<string, Promise<void>>();
  private readonly waiters = new WeakMap<Promise<void>, Set<() => void>>();
  private readonly drained = new Set<(account: AccountRef) => Promise<void>>();

  // 常驻驱动最后释放，避免和正在关闭的会话、探测进程争用同一条链路。
  afterDrain(fn: (account: AccountRef) => Promise<void>) {
    this.drained.add(fn);
    return () => { this.drained.delete(fn); };
  }

  async enter(account: AccountRef, holder: Holder, signal?: AbortSignal) {
    const key = accountKey(account);
    for (;;) {
      if (signal?.aborted) throw fault('CANCELLED', '账号操作已取消');
      const barrier = this.barriers.get(key);
      if (!barrier) break;
      if (!signal) {
        await barrier;
        continue;
      }
      let waiters = this.waiters.get(barrier);
      if (!waiters) {
        waiters = new Set();
        this.waiters.set(barrier, waiters);
      }
      let wake!: () => void;
      const ready = new Promise<void>((resolve) => { wake = () => resolve(); });
      waiters.add(wake);
      try {
        signal.addEventListener('abort', wake, { once: true });
        await ready;
      } finally {
        waiters.delete(wake);
        signal.removeEventListener('abort', wake);
      }
    }
    const group = this.active.get(key) ?? new Set<Holder>();
    const entry = { ...holder, stop: () => holder.stop() };
    group.add(entry);
    this.active.set(key, group);
    return () => {
      if (group.delete(entry) && !group.size && this.active.get(key) === group) this.active.delete(key);
    };
  }

  holders(account: AccountRef) {
    return Array.from(this.active.get(accountKey(account)) ?? [], ({ label, sessionId }) => ({ label, sessionId }));
  }

  async exclusive<T>(account: AccountRef, _reason: string, fn: () => Promise<T>) {
    const key = accountKey(account);
    const previous = this.barriers.get(key);
    let release!: () => void;
    const done = new Promise<void>((resolve) => { release = resolve; });
    this.barriers.set(key, done);
    try {
      await previous;
      const group = this.active.get(key);
      if (group) {
        const results = await Promise.allSettled([...group].map(async (holder) => {
          await holder.stop();
          group.delete(holder);
        }));
        if (!group.size) this.active.delete(key);
        for (const r of results) if (r.status === 'rejected') throw r.reason;
      }
      for (const releaseSite of this.drained) await releaseSite(account);
      return await fn();
    } catch (e) {
      throw asFault(e);
    } finally {
      if (this.barriers.get(key) === done) this.barriers.delete(key);
      release();
      // 在独占结束时统一唤醒，避免长时间排空时累积已取消等待者的 Promise 回调。
      const waiters = this.waiters.get(done);
      if (waiters) {
        this.waiters.delete(done);
        for (const wake of waiters) wake();
        waiters.clear();
      }
    }
  }
}

export function bindGate(gate: AccountGate, release: (account: AccountRef) => Promise<void>) {
  if (gate instanceof RuntimeGate) return { gate, off: gate.afterDrain(release) };
  const wrapper: AccountGate = {
    enter: (ref, holder, signal) => gate.enter(ref, holder, signal),
    holders: (ref) => gate.holders(ref),
    exclusive: (ref, reason, fn) => gate.exclusive(ref, reason, async () => {
      await release(ref);
      return fn();
    }),
  };
  return { gate: wrapper, off() {} };
}

export async function withAccount<T>(gate: AccountGate, ref: AccountRef, label: string, fn: () => Promise<T>, signal?: AbortSignal) {
  let done!: () => void;
  const stopped = new Promise<void>((resolve) => { done = resolve; });
  const leave = await gate.enter(ref, { label, stop: () => stopped }, signal);
  try {
    return await fn();
  } catch (e) {
    throw asFault(e);
  } finally {
    leave();
    done();
  }
}

/** 尚在等第二个账号时若第一个开始排空，取消迁移，避免两个独占操作相互等待。 */
export async function migrateWithGate<T>(gate: AccountGate, from: AccountRef, to: AccountRef, fn: () => Promise<T>) {
  let entered = false;
  let cancelled = false;
  let done!: () => void;
  const stopped = new Promise<void>((resolve) => { done = resolve; });
  const holder = {
    label: '迁移会话',
    async stop() {
      if (entered) await stopped;
      else cancelled = true;
    },
  };
  const leave = await gate.enter(from, holder);
  let leaveTarget: (() => void) | undefined;
  try {
    leaveTarget = await gate.enter(to, holder);
    if (cancelled) throw fault('ACCOUNT_UNAVAILABLE', '迁移期间账号正在切换');
    entered = true;
    return await fn();
  } finally {
    leaveTarget?.();
    leave();
    done();
  }
}

