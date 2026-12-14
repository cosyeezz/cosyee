// 代理运行时快照：网关/设置模块写入，注入点（子进程环境、Chrome、邮件、视频、模拟器）只读。
// 只依赖 shared，避免注入点反向依赖网关实现；测试可直接 setProxyRuntime 注入状态。
import { isIPv4 } from 'node:net';
import { DEFAULT_BROWSER_LANG, type DelegateBackendId, type BrowserLang, type ProxyExitInfo, type ProxyReadiness, type ProxyMode } from '@cosyee/shared';

export interface ProxyRuntime {
  mode: ProxyMode;
  /** 网关正在监听的端口；未运行为 null */
  gatewayPort: number | null;
  gatewayError?: string;
  /** 生效的直连白名单（默认 + 用户），CIDR */
  directCidrs: string[];
  /** 生效的直连白名单（默认 + 用户），域名后缀 */
  directDomains: string[];
  directBackends: DelegateBackendId[];
  browserLang: BrowserLang;
  /** 最近一次出口探测；未知为 null */
  exit: ProxyExitInfo | null;
}

export const PROXY_WAIT_MS = 30_000;
let readiness: ProxyReadiness = { state: 'off', since: Date.now() };
const changes = new Set<(r: ProxyReadiness) => void>();

export function getProxyReadiness(): ProxyReadiness {
  return readiness;
}

export function setProxyReadiness(r: ProxyReadiness): void {
  if (readiness === r) return;
  readiness = r;
  for (const fn of changes) {
    try {
      fn(r);
    } catch (e) {
      console.warn('[proxy] readiness listener 出错:', e);
    }
  }
}

export function onProxyReadinessChange(fn: (r: ProxyReadiness) => void): () => void {
  changes.add(fn);
  return () => changes.delete(fn);
}

export function isProxyLoopback(host = ''): boolean {
  return /^(localhost|::1|\[::1\])$/i.test(host) ||
    (host.startsWith('127.') && isIPv4(host));
}

export function proxyPending(): boolean {
  return readiness.state === 'connecting' || readiness.state === 'failed';
}

function readinessError(): Error {
  return new Error(`代理未就绪（${readiness.error || current.gatewayError || '网关或上游连接中'}），请到「网络 → 代理」页处理`);
}

export async function waitProxyReady({ timeoutMs = PROXY_WAIT_MS, signal, host }: {
  timeoutMs?: number; signal?: AbortSignal; host?: string;
} = {}): Promise<void> {
  signal?.throwIfAborted();
  if (!proxyPending() || isProxyLoopback(host)) return;
  await new Promise<void>((resolve, reject) => {
    const unsubscribe = onProxyReadinessChange(() => {
      if (!proxyPending()) finish();
    });
    const abort = () => finish(signal?.reason);
    const timer = Number.isFinite(timeoutMs) ? setTimeout(() => finish(readinessError()), timeoutMs) : undefined;
    signal?.addEventListener('abort', abort, { once: true });
    function finish(error?: unknown) {
      clearTimeout(timer);
      unsubscribe();
      signal?.removeEventListener('abort', abort);
      if (error !== undefined) reject(error);
      else resolve();
    }
  });
}

const OFF: ProxyRuntime = {
  mode: 'off',
  gatewayPort: null,
  directCidrs: [],
  directDomains: [],
  directBackends: [],
  browserLang: DEFAULT_BROWSER_LANG,
  exit: null,
};

let current: ProxyRuntime = OFF;
const listeners = new Set<(rt: ProxyRuntime, prev: ProxyRuntime) => void>();

export function getProxyRuntime(): ProxyRuntime {
  return current;
}

/** mode=off 允许直连；开启但网关无端口为阻断态；有端口为可转发态。 */
export function proxyActive(rt: ProxyRuntime = current): rt is ProxyRuntime & { gatewayPort: number } {
  return rt.mode !== 'off' && typeof rt.gatewayPort === 'number' && rt.gatewayPort > 0;
}

/** 在实际 spawn 前检查。只注入不可达端口无法阻止 CLI 重试直连。 */
export function assertProxyReady(rt: ProxyRuntime = current): void {
  if (rt.mode !== 'off' && (proxyPending() || !proxyActive(rt))) throw readinessError();
}

/** 网关 URL（http://127.0.0.1:<port>）；关闭为 null，阻断时抛错 */
export function gatewayUrl(rt: ProxyRuntime = current): string | null {
  assertProxyReady(rt);
  return proxyActive(rt) ? `http://127.0.0.1:${rt.gatewayPort}` : null;
}

export function setProxyRuntime(next: Partial<ProxyRuntime>): void {
  const prev = current;
  current = { ...current, ...next };
  for (const fn of listeners) {
    try {
      fn(current, prev);
    } catch (e) {
      console.warn('[proxy] runtime listener 出错:', e);
    }
  }
}

/** 订阅快照变化；返回取消函数 */
export function onProxyRuntimeChange(fn: (rt: ProxyRuntime, prev: ProxyRuntime) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// 浏览器模块登记「运行中的 Chrome 启动参数是否与当前代理设置不一致」的查询函数，状态接口读取。
let chromeRestartProbe: (() => boolean) | null = null;

export function setChromeRestartProbe(fn: (() => boolean) | null): void {
  chromeRestartProbe = fn;
}

export function chromeNeedsRestart(): boolean {
  try {
    return chromeRestartProbe ? chromeRestartProbe() : false;
  } catch {
    return false;
  }
}

/** 测试用：恢复为 off */
export function resetProxyRuntimeForTest(): void {
  current = OFF;
  setProxyReadiness({ state: 'off', since: Date.now() });
  changes.clear();
  listeners.clear();
  chromeRestartProbe = null;
}
