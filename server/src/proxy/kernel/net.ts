// 内核下载、订阅与分流规则集的出网路径。规则集不允许直连。
// 依次尝试：经网关（上游健康时）→ 系统 HTTP 代理 → 仅显式允许时直连；返回实际经由，界面提示「本次经××获取」。
import { Agent, ProxyAgent, fetch as undiciFetch, type Dispatcher } from 'undici';
import { readSystemProxy } from '../../android/sysproxy.js';
import { parseUpstream } from '../upstream.js';

export type FetchFn = typeof globalThis.fetch;

export interface Route {
  via: string;
  fetch: FetchFn;
  close: () => Promise<void>;
}

function routeOf(via: string, d: Dispatcher): Route {
  const f = ((url: string | URL | Request, init?: RequestInit) =>
    undiciFetch(url as string, { ...(init as object), dispatcher: d } as Parameters<typeof undiciFetch>[1])) as unknown as FetchFn;
  return { via, fetch: f, close: () => d.close().catch(() => undefined) };
}

export interface BootstrapOpts {
  /** 网关端口；仅当上游健康时传 */
  gatewayPort?: number | null;
  /** 只经网关（订阅定时更新：不允许回退直连） */
  allowDirect?: boolean;
  gatewayOnly?: boolean;
  /** 规则下载经本机网关时也禁止直连 */
  upstreamOnly?: boolean;
  readSystemProxy?: () => Promise<string | null>;
}

/** 候选出网路径，按优先级 */
export async function bootstrapRoutes(o: BootstrapOpts): Promise<Route[]> {
  const out: Route[] = [];
  if (o.gatewayPort) out.push(routeOf('当前代理', new ProxyAgent({
    uri: `http://127.0.0.1:${o.gatewayPort}`,
    headers: o.upstreamOnly ? { 'x-upstream-only': '1' } : undefined,
  })));
  if (o.gatewayOnly) return out;
  const raw = await (o.readSystemProxy ?? (() => readSystemProxy(process.platform)))().catch(() => null);
  const up = raw ? parseUpstream(raw) : null;
  if (up?.kind === 'http') {
    const auth = up.user ? `${encodeURIComponent(up.user)}:${encodeURIComponent(up.pass ?? '')}@` : '';
    const host = up.host.includes(':') ? `[${up.host}]` : up.host;
    out.push(routeOf('系统代理', new ProxyAgent(`http://${auth}${host}:${up.port}`)));
  }
  if (o.allowDirect === true) out.push(routeOf('直连', new Agent()));
  return out;
}

/** 依次尝试各路径执行 fn，返回首个成功的结果与经由；全部失败抛最后一个错误（附各路径原因） */
export async function withBootstrap<T>(o: BootstrapOpts, fn: (fetch: FetchFn) => Promise<T>): Promise<{ value: T; via: string }> {
  const routes = await bootstrapRoutes(o);
  const errs: string[] = [];
  try {
    for (const r of routes) {
      try {
        return { value: await fn(r.fetch), via: r.via };
      } catch (e) {
        errs.push(`${r.via}：${(e as Error).message}`);
      }
    }
  } finally {
    for (const r of routes) void r.close();
  }
  throw new Error(errs.join('；') || '没有可用的出网路径');
}
