// 内置 fetch 与 undici 仅对默认域名和允许网段直拨。用户域名交给网关判定并登记连接。
// 代理关闭时全部直连，未就绪时除回环外先等候，再按最新设置分流。
import { Agent, Dispatcher, ProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { isProxyLoopback, proxyPending, waitProxyReady, getProxyRuntime, proxyActive, type ProxyRuntime } from './runtime.js';
import { DEFAULT_DIRECT_DOMAINS } from '@cosyee/shared';
import { createDirectMatcher, type DirectMatcher } from './match.js';

export class CosyeeDispatcher extends Dispatcher {
  private readonly directAgent: Dispatcher;
  private proxyAgent: ProxyAgent | null = null;
  private proxyPort: number | null = null;
  private matcherKey = '';
  private matcher: DirectMatcher = createDirectMatcher([], []);

  constructor(
    private readonly runtime: () => ProxyRuntime = getProxyRuntime,
    direct?: Dispatcher,
  ) {
    super();
    this.directAgent = direct ?? new Agent();
  }

  /** 按当前运行时选 dispatcher；导出供测试 */
  pick(origin: string | URL | undefined): { via: 'direct' | 'gateway'; dispatcher: Dispatcher } {
    const rt = this.runtime();
    if (rt.mode === 'off') return { via: 'direct', dispatcher: this.directAgent };
    const host = new URL(String(origin)).hostname;
    const key = JSON.stringify(rt.directCidrs);
    if (key !== this.matcherKey) {
      this.matcherKey = key;
      this.matcher = createDirectMatcher(rt.directCidrs, DEFAULT_DIRECT_DOMAINS);
    }
    if (this.matcher.match(host)) return { via: 'direct', dispatcher: this.directAgent };
    if (!proxyActive(rt)) throw new Error(rt.gatewayError || '网关未启动，已阻断外网');
    if (this.proxyPort !== rt.gatewayPort || !this.proxyAgent) {
      const old = this.proxyAgent;
      this.proxyAgent = new ProxyAgent({ uri: `http://127.0.0.1:${rt.gatewayPort}` });
      this.proxyPort = rt.gatewayPort;
      if (old) void old.close().catch(() => {});
    }
    return { via: 'gateway', dispatcher: this.proxyAgent };
  }

  override dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    const dispatch = () => this.pick(opts.origin).dispatcher.dispatch(opts, handler);
    if (!proxyPending()) return dispatch();
    const host = new URL(String(opts.origin)).hostname;
    if (isProxyLoopback(host)) return dispatch();
    void waitProxyReady({ host }).then(dispatch).catch((error: Error) => {
      // 与 undici UnwrapHandler 一致，onConnect 前还没有 controller。
      if (handler.onResponseError) handler.onResponseError(undefined!, error);
      else handler.onError?.(error);
    });
    return true;
  }

  override async close(): Promise<void> {
    await Promise.allSettled([this.directAgent.close(), this.proxyAgent?.close()]);
  }

  override async destroy(): Promise<void> {
    await Promise.allSettled([this.directAgent.destroy(), this.proxyAgent?.destroy()]);
  }
}

let installed: CosyeeDispatcher | null = null;

/** 安装为全局 dispatcher（内置 fetch 共用同一个全局槽位）；重复调用无副作用 */
export function installGlobalDispatcher(): CosyeeDispatcher {
  if (installed && getGlobalDispatcher() === installed) return installed;
  installed = new CosyeeDispatcher();
  setGlobalDispatcher(installed);
  return installed;
}
