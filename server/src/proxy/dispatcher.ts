// Node 全局 dispatcher：内置 fetch 与 undici 请求按白名单分流，白名单直连，其余经本地网关。
// 网关是本机地址，断网保护由网关负责；代理未生效时全部直连（与原行为一致）。
import { Agent, Dispatcher, ProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { getProxyRuntime, proxyActive, type ProxyRuntime } from './runtime.js';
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
    if (!proxyActive(rt) || !origin) return { via: 'direct', dispatcher: this.directAgent };
    let host: string;
    try {
      host = new URL(String(origin)).hostname;
    } catch {
      return { via: 'direct', dispatcher: this.directAgent };
    }
    const key = `${rt.directCidrs.join(',')}|${rt.directDomains.join(',')}`;
    if (key !== this.matcherKey) {
      this.matcherKey = key;
      this.matcher = createDirectMatcher(rt.directCidrs, rt.directDomains);
    }
    if (this.matcher.match(host)) return { via: 'direct', dispatcher: this.directAgent };
    if (this.proxyPort !== rt.gatewayPort || !this.proxyAgent) {
      const old = this.proxyAgent;
      this.proxyAgent = new ProxyAgent({ uri: `http://127.0.0.1:${rt.gatewayPort}` });
      this.proxyPort = rt.gatewayPort;
      if (old) void old.close().catch(() => {});
    }
    return { via: 'gateway', dispatcher: this.proxyAgent };
  }

  override dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    return this.pick(opts.origin).dispatcher.dispatch(opts, handler);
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
