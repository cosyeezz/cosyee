// 环境变量开关的事件循环延迟与慢 HTTP handler 诊断日志（默认关闭）。
// 启用方式：COSYEE_PERF_LOG=1（默认慢请求阈值 50ms），或 COSYEE_PERF_LOG=30（自定义阈值 ms）。
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import { scheduler } from './scheduler/index.js';

export interface PerfLogConfig {
  enabled: boolean;
  slowMs: number;
  reportIntervalMs: number;
}

export interface EventLoopSnapshot {
  minMs: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  count: number;
}

export interface EventLoopMonitorHandle {
  snapshot(): EventLoopSnapshot;
  reset(): void;
  stop(): void;
}

const NS_TO_MS = 1e-6;
let nextMonitorId = 0;

export function parsePerfLogConfig(env: NodeJS.ProcessEnv = process.env): PerfLogConfig {
  const raw = env.COSYEE_PERF_LOG?.trim();
  if (!raw || raw === '0' || raw.toLowerCase() === 'false') {
    return { enabled: false, slowMs: 50, reportIntervalMs: 10_000 };
  }
  const num = Number(raw);
  const slowMs = Number.isFinite(num) && num > 0 ? num : 50;
  const intervalRaw = Number(env.COSYEE_PERF_INTERVAL_MS);
  const reportIntervalMs = Number.isFinite(intervalRaw) && intervalRaw >= 1000 ? intervalRaw : 10_000;
  return { enabled: true, slowMs, reportIntervalMs };
}

function readHistogram(h: IntervalHistogram): EventLoopSnapshot {
  const count = h.count;
  if (count === 0) {
    return { minMs: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, count: 0 };
  }
  return {
    minMs: Math.max(0, h.min * NS_TO_MS),
    meanMs: Math.max(0, h.mean * NS_TO_MS),
    p50Ms: Math.max(0, h.percentile(50) * NS_TO_MS),
    p95Ms: Math.max(0, h.percentile(95) * NS_TO_MS),
    p99Ms: Math.max(0, h.percentile(99) * NS_TO_MS),
    maxMs: Math.max(0, h.max * NS_TO_MS),
    count,
  };
}

export function startEventLoopMonitor(opts?: {
  resolution?: number;
  reportIntervalMs?: number;
  slowMs?: number;
  logger?: (line: string) => void;
}): EventLoopMonitorHandle {
  const h = monitorEventLoopDelay({ resolution: opts?.resolution ?? 10 });
  h.enable();
  const logger = opts?.logger ?? ((line: string) => console.warn(line));
  const slowMs = opts?.slowMs ?? 50;
  const intervalMs = opts?.reportIntervalMs ?? 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  const observeId = intervalMs > 0 ? `perf.event-loop:${++nextMonitorId}` : null;
  if (observeId !== null) {
    timer = setInterval(() => {
      const snap = readHistogram(h);
      h.reset();
      if (snap.maxMs >= slowMs) {
        logger(
          `[perf] event-loop p50=${snap.p50Ms.toFixed(1)}ms p95=${snap.p95Ms.toFixed(1)}ms p99=${snap.p99Ms.toFixed(1)}ms max=${snap.maxMs.toFixed(1)}ms (n=${snap.count})`,
        );
      }
    }, intervalMs);
    timer.unref?.();
    scheduler.observe({
      id: observeId,
      owner: 'perfLog',
      title: '事件循环延迟监控',
      group: 'infra',
      intervalMs,
      note: '使用原生定时器独立上报，避免调度器影响观测频率',
    });
  }
  return {
    snapshot: () => readHistogram(h),
    reset: () => h.reset(),
    stop: () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
        if (observeId !== null) scheduler.unobserve(observeId);
      }
      h.disable();
    },
  };
}

export function logSlowHttp(
  method: string,
  pathname: string,
  status: number,
  durationMs: number,
  logger: (line: string) => void = (line) => console.warn(line),
): void {
  logger(`[perf] slow-http ${method} ${pathname} ${status} ${durationMs.toFixed(1)}ms`);
}
