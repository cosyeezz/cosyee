import { useCallback, useEffect, useRef, useState } from 'react';
import type { VaultAutoLock } from '@cosyee/shared';
import { isVaultLockedError, socket } from '../../../core/api';
import { vaultUnlockClient as client } from '../../../core/vault/memoClient';
import { clearVaultUnlock, onVaultLocked, vaultUnlockToken } from '../../../core/vault/unlockToken';

type Status = Awaited<ReturnType<typeof client.status>>;
const initial: Status = { masterSet: false, unlocked: false, autoLock: { value: 15, unit: 'minute' } };
const cancelled = () => new DOMException('保险箱已上锁', 'AbortError');

function waitForUnlock() {
  let finish!: (ok: boolean) => void;
  const promise = new Promise<boolean>(resolve => { finish = resolve; });
  return { promise, finish };
}

export function useVaultGate(handoffCode?: string) {
  const [state, setState] = useState({ ...initial, loading: true, generation: 0 });
  const current = useRef(state);
  const sequence = useRef(0);
  const pending = useRef<ReturnType<typeof waitForUnlock> | null>(null);
  const active = useRef(false);
  const unlocking = useRef(false);

  const settle = useCallback((ok: boolean) => {
    pending.current?.finish(ok);
    pending.current = null;
  }, []);

  const apply = useCallback((status: Status) => {
    sequence.current++;
    const prev = current.current;
    const unlocked = !status.unavailable && (status.masterSet === false ||
      (status.unlocked && (status.expiresAt == null || status.expiresAt > Date.now())));
    current.current = {
      ...status, loading: false, unlocked, autoLock: status.autoLock ?? prev.autoLock,
      generation: prev.generation + Number(prev.unlocked && !unlocked),
    };
    setState(current.current);
    if (unlocked) settle(true);
  }, [settle]);

  const refresh = useCallback(async () => {
    if (unlocking.current) return;
    const id = ++sequence.current;
    const sent = vaultUnlockToken();
    const status = await client.status().catch(() => ({ ...initial, unavailable: true }));
    if (id !== sequence.current || !active.current) return;
    if (sent !== vaultUnlockToken()) return;
    if (status.unavailable || (status.masterSet && (!status.unlocked || (status.expiresAt ?? Infinity) <= Date.now()))) {
      clearVaultUnlock();
    }
    apply(status);
  }, [apply]);

  useEffect(() => {
    active.current = true;
    const off = onVaultLocked(() => apply({ ...current.current, masterSet: true, unlocked: false, expiresAt: undefined }));
    const unsubscribe = socket.on(m => {
      if (m.t !== 'vault.lock') return;
      if (m.state === 'locked') {
        settle(false);
        clearVaultUnlock();
      } else void refresh();
    });
    void refresh();
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      active.current = false;
      sequence.current++;
      settle(false);
      off();
      unsubscribe();
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [apply, refresh, settle]);

  const redeemed = useRef<string>();
  useEffect(() => {
    if (!handoffCode || redeemed.current === handoffCode) return;
    redeemed.current = handoffCode;
    sequence.current++;
    unlocking.current = true;
    void client.redeem(handoffCode).catch(() => undefined).finally(() => {
      unlocking.current = false;
      if (active.current) void refresh();
    });
  }, [handoffCode, refresh]);

  useEffect(() => {
    if (!state.unlocked || !state.masterSet || !state.expiresAt) return;
    const timer = window.setTimeout(() => clearVaultUnlock(), state.expiresAt - Date.now());
    return () => window.clearTimeout(timer);
  }, [state.unlocked, state.masterSet, state.expiresAt]);

  const unlock = useCallback(async (password: string, autoLock = current.current.autoLock) => {
    if (unlocking.current) return;
    unlocking.current = true;
    const id = ++sequence.current;
    try {
      const { expiresAt } = await client.unlock(password, autoLock);
      if (active.current && sequence.current === id) apply({ masterSet: true, unlocked: true, autoLock, expiresAt });
    } finally {
      unlocking.current = false;
    }
  }, [apply]);

  const lockNow = useCallback(() => {
    settle(false);
    return client.lock();
  }, [settle]);

  const withUnlock = useCallback(async <T>(fn: () => Promise<T>): Promise<T> => {
    const run = async () => {
      const generation = current.current.generation;
      const sent = vaultUnlockToken();
      let result: T;
      try {
        result = await fn();
      } catch (error) {
        if (!isVaultLockedError(error)) throw error;
        if (current.current.unlocked) {
          if (generation !== current.current.generation || sent !== vaultUnlockToken()) throw cancelled();
          clearVaultUnlock(sent);
        }
        throw error;
      }
      if (!active.current || generation !== current.current.generation) throw cancelled();
      return result;
    };
    if (current.current.unlocked) {
      try {
        return await run();
      } catch (error) {
        if (!isVaultLockedError(error)) throw error;
        if (current.current.unlocked) throw cancelled();
      }
    }
    if (!active.current || current.current.unavailable) throw cancelled();
    pending.current ??= waitForUnlock();
    if (!await pending.current.promise || !current.current.unlocked) throw cancelled();
    return run();
  }, []);

  return { ...state, unavailable: !!state.unavailable, locked: !state.unlocked, unlock, lockNow, refresh, withUnlock };
}

export type VaultGate = ReturnType<typeof useVaultGate>;
