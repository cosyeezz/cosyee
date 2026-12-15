import { useEffect, useState } from 'react';
import { socket } from '../../../core/api';
import { copyText } from '../../../core/browser';
import {
  defaultVaultMemoClient,
  isVaultLockedError,
  type VaultMemoClient,
} from '../../../core/vault/memoClient';
import type { SyncedPinOtp } from '../../../core/vault/memoTypes';
import { onVaultLocked } from '../../../core/vault/unlockToken';

const DEFAULT_PERIOD = 30;

function normalizePeriod(period: number): number {
  return Number.isInteger(period) && period > 0 ? period : DEFAULT_PERIOD;
}

function msUntilNextPeriod(periodSec: number, now = Date.now()): number {
  const ms = normalizePeriod(periodSec) * 1000;
  return ms - (now % ms);
}

export function usePinOtp(
  client: VaultMemoClient,
  itemId: string,
  id: string,
  period: number,
): { code: string; error: string } {
  const [state, setState] = useState({ code: '', error: '' });

  useEffect(() => {
    setState({ code: '', error: '' });
    if (!client.pinCode) return;

    let alive = true;
    let seq = 0;
    let activePeriod = normalizePeriod(period);
    let timer: ReturnType<typeof setTimeout> | undefined;

    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const schedule = () => {
      clearTimer();
      if (!alive || document.visibilityState === 'hidden') return;
      timer = setTimeout(() => {
        timer = undefined;
        void fetchCode();
      }, msUntilNextPeriod(activePeriod));
    };

    const fetchCode = async () => {
      if (!alive || document.visibilityState === 'hidden') return;
      const my = ++seq;
      schedule();
      try {
        const res = await client.pinCode!(itemId, id);
        if (!alive || my !== seq) return;
        const nextPeriod = normalizePeriod(res.period ?? activePeriod);
        if (nextPeriod !== activePeriod) {
          activePeriod = nextPeriod;
          schedule();
        }
        setState({ code: res.code, error: '' });
      } catch (e) {
        if (!alive || my !== seq) return;
        if (isVaultLockedError(e)) clearTimer();
        setState({ code: '', error: e instanceof Error ? e.message : String(e) });
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        clearTimer();
      } else {
        void fetchCode();
      }
    };

    document.addEventListener('visibilitychange', onVisibility);
    if (document.visibilityState !== 'hidden') {
      void fetchCode();
    }

    return () => {
      alive = false;
      seq++;
      clearTimer();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [client, itemId, id, period]);

  return state;
}

export async function copyPinOtp(
  client: VaultMemoClient,
  itemId: string,
  id: string,
): Promise<boolean> {
  if (!client.pinCode) throw new Error('当前环境不支持获取动态验证码');
  const { code } = await client.pinCode(itemId, id);
  if (!code) throw new Error('获取动态验证码失败');
  const ok = await copyText(code);
  if (!ok) throw new Error('复制失败，请手动复制');
  return true;
}

export function useSyncedPinOtps(enabled: boolean): { pins: SyncedPinOtp[]; error: string } {
  const [state, setState] = useState<{ pins: SyncedPinOtp[]; error: string }>({ pins: [], error: '' });

  useEffect(() => {
    if (!enabled) {
      setState({ pins: [], error: '' });
      return;
    }

    let alive = true;
    let seq = 0;

    const refresh = async () => {
      if (!alive || !defaultVaultMemoClient.listPinOtps) return;
      const my = ++seq;
      try {
        const pins = await defaultVaultMemoClient.listPinOtps();
        if (!alive || my !== seq) return;
        setState({ pins, error: '' });
      } catch (e) {
        if (!alive || my !== seq) return;
        if (isVaultLockedError(e)) {
          setState({ pins: [], error: '' });
          return;
        }
        setState({ pins: [], error: e instanceof Error ? e.message : String(e) });
      }
    };

    void refresh();
    const offSocket = socket.on((m) => {
      if (m.t === 'vault.changed') {
        void refresh();
      } else if (m.t === 'vault.lock') {
        if (m.state === 'locked') {
          seq++;
          setState({ pins: [], error: '' });
        } else {
          void refresh();
        }
      }
    });
    const offReconnect = socket.onReconnect(() => {
      void refresh();
    });
    const offLocked = onVaultLocked(() => {
      seq++;
      setState({ pins: [], error: '' });
    });

    return () => {
      alive = false;
      seq++;
      offSocket();
      offReconnect();
      offLocked();
    };
  }, [enabled]);

  return state;
}
