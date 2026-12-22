import { useCallback, useEffect, useState } from 'react';
import type { EngineDescriptor, EngineError, EngineSessionView } from '@cosyee/shared';
import { engineApi, EngineHttpError } from './client';

type Loader<T> = (signal: AbortSignal, fresh: boolean) => Promise<T>;

/** load 由各查询按标量参数 memo；切账号的第一次渲染也不能带出旧列表。 */
export function useEngineQuery<T>(load: Loader<T> | null) {
  const [result, setResult] = useState<{
    load: Loader<T>; data?: T; error?: string; code?: EngineError['code']; missing?: boolean; refreshing?: boolean;
  }>();
  const [refresh, setRefresh] = useState<{ load: Loader<T> | null }>();
  const fresh = !!load && refresh?.load === load;
  useEffect(() => {
    if (!load) return;
    const controller = new AbortController();
    const { signal } = controller;
    load(signal, fresh).then(
      (data) => { if (!signal.aborted) setResult({ load, data }); },
      (error) => {
        if (signal.aborted) return;
        const http = error instanceof EngineHttpError ? error : undefined;
        setResult({ load, error: error.message || '加载失败', code: http?.error.code, missing: http?.status === 404 });
      },
    );
    return () => controller.abort();
  }, [load, refresh]);

  const current = result?.load === load ? result : undefined;
  const reload = useCallback(() => {
    setResult((old) => old && { ...old, refreshing: true, error: undefined, code: undefined, missing: undefined });
    setRefresh({ load });
  }, [load]);
  return {
    data: current?.data,
    loading: !!load && (!current || !!current.refreshing),
    error: current?.error,
    /** 会话尚未登记或已结束：服务端对两者返回同一个错误码，不当作故障 */
    closed: current?.code === 'SESSION_CLOSED',
    /** HTTP 404：服务端没有这个接口或对象，不等于加载故障 */
    missing: !!current?.missing,
    reload,
  };
}

/** 旧服务端在同一路径返回另一种格式，按没有目录处理。 */
function catalog(data: unknown): EngineDescriptor[] | undefined {
  const valid = Array.isArray(data) && data.every((item) =>
    typeof item?.type === 'string' && typeof item.available === 'boolean');
  return valid ? data : undefined;
}

export function useEngineCatalog(enabled: boolean, machine?: string) {
  const load = useCallback(async (signal: AbortSignal) =>
    catalog(await engineApi.engines({ machine }, signal)), [machine]);
  return useEngineQuery(enabled ? load : null);
}

/** 没有会话或未启用新引擎时传 undefined，不发请求。 */
export function useEngineSession(sessionId?: string, machine?: string) {
  const load = useCallback(async (signal: AbortSignal): Promise<EngineSessionView | undefined> => {
    const view = await engineApi.session(sessionId!, { machine }, signal);
    return view?.info?.account && Array.isArray(view.capabilities) ? view : undefined;
  }, [sessionId, machine]);
  return useEngineQuery(sessionId ? load : null);
}
