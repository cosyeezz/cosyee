import { useCallback, useEffect, useState } from 'react';
import type { EngineType } from '@cosyee/shared';
import { engineApi } from './client';

type Loader<T> = (signal: AbortSignal, fresh: boolean) => Promise<T>;

/** load 由各查询按标量参数 memo；切账号的第一次渲染也不能带出旧列表。 */
export function useEngineQuery<T>(load: Loader<T> | null) {
  const [result, setResult] = useState<{ load: Loader<T>; data?: T; error?: string; refreshing?: boolean }>();
  const [refresh, setRefresh] = useState<{ load: Loader<T> | null }>();
  const fresh = !!load && refresh?.load === load;
  useEffect(() => {
    if (!load) return;
    const controller = new AbortController();
    const { signal } = controller;
    load(signal, fresh).then(
      (data) => { if (!signal.aborted) setResult({ load, data }); },
      (error) => { if (!signal.aborted) setResult({ load, error: error.message || '加载失败' }); },
    );
    return () => controller.abort();
  }, [load, refresh]);

  const current = result?.load === load ? result : undefined;
  return {
    data: current?.data,
    loading: !!load && (!current || !!current.refreshing),
    error: current?.error,
    reload: () => {
      setResult(current && { ...current, refreshing: true, error: undefined });
      setRefresh({ load });
    },
  };
}

export function useEngineCatalog(machine?: string) {
  return useEngineQuery(useCallback((signal: AbortSignal) => engineApi.engines({ machine }, signal), [machine]));
}

export function useEngineAccounts(type: EngineType | undefined, machine?: string) {
  const load = useCallback((signal: AbortSignal) => engineApi.accounts(type!, { machine }, signal), [type, machine]);
  return useEngineQuery(type ? load : null);
}

export function useEngineModels(type: EngineType | undefined, machine?: string, accountId?: string) {
  const load = useCallback((signal: AbortSignal, fresh: boolean) =>
    engineApi.models(type!, { machine, accountId, fresh: fresh || undefined }, signal),
  [type, machine, accountId]);
  return useEngineQuery(type ? load : null);
}

export function useEngineSession(sessionId: string, machine?: string) {
  return useEngineQuery(useCallback((signal: AbortSignal) =>
    engineApi.session(sessionId, { machine }, signal), [sessionId, machine]));
}
