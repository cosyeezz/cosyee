// Cosyee 本地网关：127.0.0.1 上的 HTTP 正向代理（absolute-form + CONNECT），服务端全部出网流量的唯一出口。
// 分流拦截返回 403，上游不可达返回 502。
import http from 'node:http';
import type net from 'node:net';
import type { Duplex } from 'node:stream';
import { DEFAULT_DIRECT_CIDRS, DEFAULT_DIRECT_DOMAINS, type ProxyMode, type ProxySettings } from '@cosyee/shared';
import type { DirectMatcher } from './match.js';
import { createDirectMatcher, splitHostPort } from './match.js';
import { connectDirect, connectViaUpstream, type Upstream } from './upstream.js';
import type { RulesManager } from './rules.js';

export interface RouteMatcher extends DirectMatcher {
  decide(host: string): 'direct' | 'proxy' | 'block';
  whitelist: DirectMatcher;
}

export function createRouteMatcher(settings: ProxySettings, rules: Pick<RulesManager, 'match'>): RouteMatcher {
  const defaults = createDirectMatcher(DEFAULT_DIRECT_CIDRS, DEFAULT_DIRECT_DOMAINS);
  const proxy = createDirectMatcher([], settings.proxyDomains);
  const block = createDirectMatcher([], settings.blockDomains);
  const whitelist = createDirectMatcher(settings.directCidrs, settings.directDomains);
  function decide(host: string) {
    if (settings.mode === 'off' || defaults.match(host)) return 'direct';
    if (proxy.match(host)) return 'proxy';
    if (block.match(host) || rules.match('ads', host)) return 'block';
    if (whitelist.match(host) || rules.match('cnDomains', host) || rules.match('cnIp', host)) return 'direct';
    return 'proxy';
  }
  return {
    decide, match: host => decide(host) === 'direct',
    whitelist: { match: host => defaults.match(host) || whitelist.match(host) },
  };
}

class Blocked extends Error {}

export interface GatewayRoute {
  generation?: number;
  mode: ProxyMode;
  matcher: DirectMatcher & Partial<RouteMatcher>;
  /** 当前上游；null 表示没有可用上游（附 upstreamError 说明） */
  upstream: Upstream | null;
  upstreamError?: string;
  waitUpstream?: (retry: boolean) => Promise<boolean>;
}

type DirectTarget = Pick<DirectSocketInfo, 'remoteAddress' | 'remotePort'>;

export interface DirectSocketInfo {
  localAddress: string;
  localPort: number;
  remoteAddress: string;
  remotePort: number;
  host: string;
  /** 直连原因 */
  reason: 'ruleset' | 'whitelist' | 'off';
  since: number;
}

export interface GatewayDeps {
  route: () => GatewayRoute;
  connectDirect?: typeof connectDirect;
  connectViaUpstream?: typeof connectViaUpstream;
  /** 上游失败回调（供健康状态即时更新） */
  onUpstreamError?: (err: Error) => void;
}

export const UNREACHABLE_PREFIX = 'Cosyee 代理不可达';

const HOP_HEADERS = new Set([
  'proxy-authorization',
  'proxy-connection',
  'proxy-authenticate',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

export class ProxyGateway {
  private server: http.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  private readonly direct = new Map<net.Socket, DirectSocketInfo>();
  private readonly pendingDirect = new Map<AbortController, { host: string; attempts: DirectTarget[] }>();
  private readonly pendingProxy = new Set<AbortController>();
  private readonly proxied = new Set<net.Socket>();
  private boundPort: number | null = null;

  constructor(private readonly deps: GatewayDeps) {}

  get port(): number | null {
    return this.boundPort;
  }

  get running(): boolean {
    return this.server !== null && this.boundPort !== null;
  }

  /** 当前登记的合法直连 socket（供泄露监控排除） */
  directSockets(): DirectSocketInfo[] {
    return [...this.direct.values()];
  }

  pendingDirectTargets(): DirectTarget[] {
    return [...this.pendingDirect.values()].flatMap(entry => entry.attempts);
  }

  revokeUpstream(): void {
    for (const controller of this.pendingProxy) controller.abort();
    for (const sock of this.proxied) sock.destroy();
    this.proxied.clear();
  }

  /** 重新开启代理或移除直连项后，旧 CONNECT 隧道也必须服从新策略。 */
  revokeDisallowedDirect(): void {
    const { mode, matcher } = this.deps.route();
    if (mode === 'off') return;
    for (const [controller, { host }] of this.pendingDirect) {
      if (!matcher.match(host)) controller.abort();
    }
    for (const [sock, info] of this.direct) {
      if (!matcher.match(info.host)) {
        this.direct.delete(sock);
        sock.destroy();
      }
    }
  }

  /** 监听 127.0.0.1:port（0 = 随机）；端口被占用时抛 EADDRINUSE */
  async listen(port: number): Promise<number> {
    if (this.server) return this.boundPort!;
    const server = http.createServer((req, res) => void this.onRequest(req, res));
    server.on('connect', (req: http.IncomingMessage, sock: Duplex, head: Buffer) => void this.onConnect(req, sock as net.Socket, head));
    server.on('connection', (s: net.Socket) => {
      this.sockets.add(s);
      s.once('close', () => this.sockets.delete(s));
    });
    server.on('clientError', (_e, s) => {
      try {
        s.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      } catch {
        /* ignore */
      }
    });
    // 长连接隧道不受请求超时限制
    server.requestTimeout = 0;
    server.headersTimeout = 30_000;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: '127.0.0.1', port }, () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', (e) => console.warn('[proxy] 网关出错:', e));
    this.server = server;
    this.boundPort = (server.address() as net.AddressInfo).port;
    return this.boundPort;
  }

  async close(): Promise<void> {
    const s = this.server;
    this.server = null;
    this.boundPort = null;
    if (!s) return;
    this.revokeUpstream();
    for (const sock of this.sockets) sock.destroy();
    for (const controller of this.pendingDirect.keys()) controller.abort();
    for (const sock of this.direct.keys()) sock.destroy();
    this.direct.clear();
    await new Promise<void>((r) => s.close(() => r()));
  }

  /** 决定 host 的去向 */
  private decide(rt: GatewayRoute, host: string, upstreamOnly: boolean): { direct: DirectSocketInfo['reason'] } | { upstream: Upstream } | { error: string } {
    if (rt.mode === 'off') return upstreamOnly ? { error: '代理已关闭' } : { direct: 'off' };
    const action = rt.matcher.decide?.(host) ?? (rt.matcher.match(host) ? 'direct' : 'proxy');
    if (action === 'block') throw new Blocked('被分流规则拦截');
    if (!upstreamOnly && action === 'direct') {
      return { direct: rt.matcher.whitelist?.match(host) === false ? 'ruleset' : 'whitelist' };
    }
    if (!rt.upstream) return { error: rt.upstreamError || '没有可用的上游代理' };
    return { upstream: rt.upstream };
  }

  private async open(host: string, port: number, upstreamOnly = false, controller = new AbortController(), probeGeneration?: string): Promise<net.Socket> {
    controller.signal.throwIfAborted();
    const rt = this.deps.route();
    if (probeGeneration !== undefined && probeGeneration !== String(rt.generation)) throw new Error('探测已过期');
    const wait = rt.mode === 'kernel' ? rt.waitUpstream : undefined;
    const d = this.decide(rt, host, upstreamOnly);
    if ('error' in d) {
      if (wait && await wait(false)) return this.open(host, port, upstreamOnly, controller, probeGeneration);
      throw new Error(d.error);
    }
    if ('direct' in d) {
      const attempts: DirectTarget[] = [];
      this.pendingDirect.set(controller, { host, attempts });
      let sock: net.Socket;
      try {
        sock = await (this.deps.connectDirect ?? connectDirect)(host, port, undefined, controller.signal,
          (remoteAddress, remotePort) => { attempts.push({ remoteAddress, remotePort }); });
      } finally {
        this.pendingDirect.delete(controller);
      }
      if (controller.signal.aborted) {
        sock.destroy();
        throw new Error('直连已取消');
      }
      const info: DirectSocketInfo = {
        localAddress: sock.localAddress ?? '',
        localPort: sock.localPort ?? 0,
        remoteAddress: sock.remoteAddress ?? '',
        remotePort: sock.remotePort ?? port,
        host,
        reason: d.direct,
        since: Date.now(),
      };
      this.direct.set(sock, info);
      sock.once('close', () => this.direct.delete(sock));
      return sock;
    }
    this.pendingProxy.add(controller);
    try {
      const sock = await (this.deps.connectViaUpstream ?? connectViaUpstream)(d.upstream, host, port, undefined, controller.signal);
      if (controller.signal.aborted) {
        sock.destroy();
        throw new Error('上游已切换');
      }
      // 握手期间规则可能变化。只复核拦截，不改道或重放。
      try {
        this.decide(this.deps.route(), host, upstreamOnly);
      } catch (e) {
        sock.destroy();
        throw e;
      }
      this.proxied.add(sock);
      sock.once('close', () => this.proxied.delete(sock));
      return sock;
    } catch (e) {
      if (controller.signal.aborted) throw e;
      const err = e as NodeJS.ErrnoException;
      if (wait && d.upstream.host === '127.0.0.1' &&
          ((err.cause as NodeJS.ErrnoException)?.code ?? err.code) === 'ECONNREFUSED' && await wait(true)) {
        return this.open(host, port, upstreamOnly, controller, probeGeneration);
      }
      if (controller.signal.aborted) throw e;
      if (err.code === 'upstream_unreachable' || err.code === 'timeout') this.deps.onUpstreamError?.(err);
      throw err;
    } finally {
      this.pendingProxy.delete(controller);
    }
  }

  private async onConnect(req: http.IncomingMessage, client: net.Socket, head: Buffer): Promise<void> {
    client.on('error', () => client.destroy());
    const target = splitHostPort(req.url ?? '', 443);
    if (!target) {
      client.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    client.once('close', cancel);
    // HTTP 升级后的 socket 允许半关闭，握手期间收到 FIN 时也要回收。
    const onEnd = () => client.destroy();
    client.once('end', onEnd);
    let up: net.Socket;
    try {
      const generation = req.headers['x-probe-generation'];
      up = await this.open(target.host, target.port, req.headers['x-upstream-only'] === '1', controller, generation?.toString());
    } catch (e) {
      if (client.destroyed) return;
      const status = e instanceof Blocked ? '403 Forbidden' : '502 Bad Gateway';
      const body = e instanceof Blocked ? e.message : `${UNREACHABLE_PREFIX}: ${(e as Error).message}\n`;
      client.end(
        `HTTP/1.1 ${status}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
      return;
    } finally {
      client.off('close', cancel);
      client.off('end', onEnd);
    }
    if (client.destroyed || up.destroyed) {
      client.destroy();
      up.destroy();
      return;
    }
    up.on('error', () => client.destroy());
    client.on('close', () => up.destroy());
    up.on('close', () => client.destroy());
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) up.write(head);
    up.pipe(client);
    client.pipe(up);
    up.resume();
  }

  private async onRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const fail = (code: number, msg: string) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
      res.end(`${msg}\n`);
    };
    let url: URL;
    try {
      url = new URL(req.url ?? '');
    } catch {
      return fail(400, 'Cosyee 网关只接受代理请求（absolute-form）');
    }
    if (url.protocol !== 'http:') return fail(400, `Cosyee 网关不支持 ${url.protocol} 的 absolute-form 请求，请用 CONNECT`);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const port = Number(url.port || 80);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    res.once('close', cancel);
    let sock: net.Socket;
    try {
      sock = await this.open(host, port, false, controller);
    } catch (e) {
      // 切换上游或撤销直连也会取消拨号，在线客户端仍需收到响应。
      if (res.destroyed || req.socket.destroyed) return;
      if (e instanceof Blocked) return fail(403, e.message);
      return fail(502, `${UNREACHABLE_PREFIX}: ${(e as Error).message}`);
    } finally {
      res.off('close', cancel);
    }
    if (res.destroyed || req.socket.destroyed || controller.signal.aborted) {
      sock.destroy();
      return;
    }
    if (sock.destroyed) return fail(502, UNREACHABLE_PREFIX);
    const headers: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || HOP_HEADERS.has(k.toLowerCase())) continue;
      headers[k] = v;
    }
    headers.connection = 'close';
    headers.host = url.host;
    const out = http.request({
      method: req.method,
      host,
      port,
      path: `${url.pathname}${url.search}`,
      headers,
      // 不传 agent：Node 只在没有 agent 时使用 createConnection（agent: false 会新建 Agent 并忽略它）
      createConnection: () => {
        sock.resume();
        return sock;
      },
    });
    out.on('response', (r) => {
      const h: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(r.headers)) {
        if (v === undefined || HOP_HEADERS.has(k.toLowerCase())) continue;
        h[k] = v;
      }
      res.writeHead(r.statusCode ?? 502, r.statusMessage, h);
      r.on('aborted', () => res.destroy());
      r.pipe(res);
    });
    out.on('error', (e) => {
      sock.destroy();
      fail(502, `${UNREACHABLE_PREFIX}: ${e.message}`);
    });
    res.on('close', () => {
      out.destroy();
      sock.destroy();
    });
    req.pipe(out);
  }
}
