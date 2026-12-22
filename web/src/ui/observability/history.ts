import { useCallback, useEffect, useState } from 'react';

export type Incident = { id: string; rule: string; level: string; at: number; acknowledged: boolean; silentUntil?: number; recoveredAt?: number };
export type Persistence = {
  state: 'healthy' | 'degraded' | 'off'; reason?: 'open' | 'full' | 'io' | 'corrupt' | 'newer' | 'worker';
  bytes?: number; limitBytes?: number; lastWriteAt?: number; windowMs?: number; lost?: number; recovered?: boolean;
};
export type Slot = {
  start: number; state: 'data' | 'empty' | 'stopped' | 'unrecorded' | 'removed';
  n?: number; p50?: number; p95?: number; p99?: number; max?: number; error?: number;
};
export type History = {
  from?: number; to?: number; widthMs?: number;
  metrics?: { id: string; metric: string; service: string; name?: string; unit: string }[];
  slots?: Slot[];
  runs?: { startedAt: number; seenAt: number; endedAt?: number; clean?: boolean; current: boolean }[];
  stops?: { clean: number; unclean: number; starts: number };
  alerts?: Incident[]; persistence?: Persistence;
};

export async function post<T>(path: 'overview' | 'action' | 'history', body: object, signal: AbortSignal): Promise<T> {
  const request = new AbortController();
  const abort = () => request.abort();
  signal.addEventListener('abort', abort, { once: true });
  const timer = window.setTimeout(abort, 10000);
  try {
    const response = await fetch(`/api/observability/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: request.signal,
    });
    if (!response.ok) throw new Error(String(response.status));
    return await response.json();
  } finally {
    window.clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

export function usePoll(load: (signal: AbortSignal) => Promise<void>) {
  useEffect(() => {
    let timer: number | undefined;
    let request: AbortController | undefined;
    function stop() {
      window.clearTimeout(timer);
      request?.abort();
    }
    async function poll() {
      stop();
      if (document.hidden) return;
      request = new AbortController();
      const { signal } = request;
      await load(signal);
      if (!signal.aborted) timer = window.setTimeout(poll, 5000);
    }
    void poll();
    document.addEventListener('visibilitychange', poll);
    return () => { stop(); document.removeEventListener('visibilitychange', poll); };
  }, [load]);
}

export const ranges = [
  { value: 'hour', label: '最近一小时' }, { value: 'day', label: '最近一天' },
  { value: 'week', label: '最近一周' }, { value: 'quarter', label: '最近一季度' },
  { value: 'year', label: '最近一年' },
] as const;
export type Range = typeof ranges[number]['value'];

export function useHistory(refresh: number) {
  const [range, setRange] = useState<Range>('hour');
  const [metric, setMetric] = useState<string>();
  const [data, setData] = useState<History>();
  const [error, setError] = useState<string>();
  const unsupported = error === '';
  usePoll(useCallback(async (signal: AbortSignal) => {
    if (unsupported) return;
    try {
      const result = await post<History>('history', { range, metric }, signal);
      if (signal.aborted) return;
      setError(undefined);
      const first = result.metrics?.[0];
      if (first && !result.metrics?.some(item => item.id === metric)) {
        setMetric(first.id);
        setData({ ...result, slots: undefined });
      } else setData(result);
    } catch (e) {
      if (signal.aborted) return;
      const status = e instanceof Error ? e.message : '';
      if (status === '404' || status === '403') setData(undefined);
      setError(status === '404' ? '' : status === '403' ? '无权查看监控历史' :
        status === '400' ? '历史查询参数无效' : '监控历史暂不可用，5 秒后重试。');
    }
  }, [range, metric, refresh, unsupported]));
  function select(nextRange: Range, nextMetric?: string) {
    setRange(nextRange);
    setMetric(nextMetric);
    setError(undefined);
    setData(previous => ({ metrics: previous?.metrics, alerts: previous?.alerts, persistence: previous?.persistence }));
  }
  return { data, error, range, metric, select };
}
