// 工具箱「Tailscale」的节点数据与操作：列表来自本机 tailscaled（status --json），
// 改名 / 重连 / 对端中继经目标机器的 7879 /manage/v1/tailnet/*（client/src-tauri/src/manage.rs）执行。
// 本机优先走 127.0.0.1:7879；本机没有客户端时退回直接调命令行。
// 远程目标只接受当前 tailnet 里存在的节点 IP，不会向任意地址发请求。
import type { TailnetNode, TailnetOverview, TailnetRelayGrantResult, TailnetRemoteStatus } from '@cosyee/shared';
import {
  readStatus as defaultReadStatus,
  readBypassTunState,
  rebindOrRestartTailscale,
  runTailscale,
  tailscaleOut,
  writeBypassTunFile,
  type TsPeerStatus,
  type TsStatus,
} from './cli.js';

export const MANAGE_PORT = 7879;
export const RELAY_PORT = 41642;
const PROBE_TIMEOUT_MS = 1500;
const PROBE_TTL_MS = 30_000;
const CONTROLLER_TTL_MS = 2_000;
const OP_TIMEOUT_MS = 25_000;
/** 7879 只在桌面客户端上有 */
const NO_CLIENT_OS = new Set(['android', 'ios']);

export type TailnetControllerState = 'stopped' | 'starting' | 'running' | 'needs_login' | 'error';

export interface TailnetControllerStatus {
  state: TailnetControllerState;
  connectingSecs: number | null;
  authUrl: string | null;
  error: string | null;
}

export interface TailnetOverviewWithController extends TailnetOverview {
  controller: TailnetControllerStatus | null;
}

const VALID_CONTROLLER_STATES = new Set<string>(['stopped', 'starting', 'running', 'needs_login', 'error']);

function normalizeControllerStatus(raw: unknown): TailnetControllerStatus | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.state !== 'string' || !VALID_CONTROLLER_STATES.has(r.state)) return null;
  const connectingSecs =
    typeof r.connectingSecs === 'number' && Number.isFinite(r.connectingSecs) ? r.connectingSecs : null;
  const authUrl = typeof r.authUrl === 'string' && r.authUrl.trim() ? r.authUrl.trim() : null;
  const error = typeof r.error === 'string' && r.error.trim() ? r.error.trim() : null;
  return {
    state: r.state as TailnetControllerState,
    connectingSecs,
    authUrl,
    error,
  };
}

const ZERO_TIME = /^0001-01-01/;
const time = (s?: string) => (s && !ZERO_TIME.test(s) ? s : null);
const shortName = (dns: string, host: string) => dns.replace(/\.$/, '').split('.')[0] || host;

/** 与 system.rs valid_hostname 一致：DNS 标签，1–63 位字母数字或 -，首尾不能是 - */
export function validHostname(name: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(name);
}

export function toNode(p: TsPeerStatus, self: boolean): TailnetNode {
  const ips = p.TailscaleIPs ?? [];
  return {
    id: p.ID,
    name: shortName(p.DNSName ?? '', p.HostName ?? ''),
    dns: (p.DNSName ?? '').replace(/\.$/, ''),
    hostName: p.HostName ?? '',
    ip: ips.find((x) => !x.includes(':')) ?? ips[0] ?? '',
    ips,
    os: p.OS ?? '',
    self,
    online: self || !!p.Online,
    lastSeen: time(p.LastSeen),
    keyExpiry: time(p.KeyExpiry),
    expired: !!p.Expired,
    cosyee: null,
  };
}

export class ManageCallError extends Error {
  constructor(
    message: string,
    /** 连不上（没装客户端、离线、防火墙） */
    readonly unreachable: boolean,
  ) {
    super(message);
    this.name = 'ManageCallError';
  }
}

export interface TailnetNodesOptions {
  readStatus?: () => Promise<TsStatus>;
  fetch?: typeof fetch;
  /** 测试用：本机 7879 地址 */
  localBase?: string;
  now?: () => number;
  /** 测试用：覆盖本机平台 / 绕开 TUN 开关文件与重绑逻辑 */
  platform?: NodeJS.Platform;
  writeBypassTun?: (enabled: boolean) => void;
  readBypassTun?: () => boolean | null;
  rebind?: () => Promise<void>;
}

export class TailnetNodes {
  private readonly probes = new Map<string, { at: number; value: TailnetRemoteStatus | null }>();
  private readonly probing = new Map<string, Promise<TailnetRemoteStatus | null>>();
  private readonly relayOperations = new Map<string, Promise<unknown>>();
  private controllerCache: { at: number; value: TailnetControllerStatus | null } | null = null;
  private readonly readStatus: () => Promise<TsStatus>;
  private readonly fetch: typeof fetch;
  private readonly localBase: string;
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;
  private readonly writeBypassTun: (enabled: boolean) => void;
  private readonly readBypassTun: () => boolean | null;
  private readonly rebind: () => Promise<void>;

  constructor(o: TailnetNodesOptions = {}) {
    this.readStatus = o.readStatus ?? defaultReadStatus;
    this.fetch = o.fetch ?? fetch;
    this.localBase = o.localBase ?? `http://127.0.0.1:${MANAGE_PORT}`;
    this.now = o.now ?? Date.now;
    this.platform = o.platform ?? process.platform;
    this.writeBypassTun = o.writeBypassTun ?? ((enabled) => writeBypassTunFile(enabled));
    this.readBypassTun = o.readBypassTun ?? (() => readBypassTunState(this.platform));
    this.rebind = o.rebind ?? rebindOrRestartTailscale;
  }

  private baseFor(ip: string | null): string {
    if (!ip) return this.localBase;
    return ip.includes(':') ? `http://[${ip}]:${MANAGE_PORT}` : `http://${ip}:${MANAGE_PORT}`;
  }

  /** 调目标机器的 /manage/v1/tailnet/*；ip 为 null 表示本机 */
  async call<T>(ip: string | null, method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = OP_TIMEOUT_MS): Promise<T> {
    let res: Response;
    try {
      res = await this.fetch(`${this.baseFor(ip)}/manage/v1${path}`, {
        method,
        headers: method === 'POST' ? { 'Content-Type': 'application/json' } : undefined,
        body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const timeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      throw new ManageCallError(timeout ? '对方客户端没有响应' : '连不上对方的 Cosyee 客户端（没有安装、离线或被防火墙拦截）', true);
    }
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* 非 JSON */
    }
    if (!res.ok) {
      const msg = json && typeof json === 'object' && typeof (json as { error?: unknown }).error === 'string' ? (json as { error: string }).error : `HTTP ${res.status}`;
      // 老版本客户端没有 /tailnet/* 路由
      throw new ManageCallError(res.status === 404 ? '对方的 Cosyee 客户端版本太旧，不支持节点管理' : msg, false);
    }
    return json as T;
  }

  private async probe(ip: string | null, force: boolean): Promise<TailnetRemoteStatus | null> {
    const key = ip ?? 'self';
    const hit = this.probes.get(key);
    if (!force && hit && this.now() - hit.at < PROBE_TTL_MS) return hit.value;
    const pending = this.probing.get(key);
    if (pending) return pending;
    const probe = this.call<TailnetRemoteStatus>(ip, 'GET', '/tailnet/status', undefined, PROBE_TIMEOUT_MS)
      .catch(() => null).then((value) => {
        if (this.probing.get(key) === probe) {
          this.probes.set(key, { at: this.now(), value });
          this.probing.delete(key);
        }
        return value;
      });
    this.probing.set(key, probe);
    return probe;
  }

  async controllerStatus(force = false): Promise<TailnetControllerStatus | null> {
    if (!force && this.controllerCache && this.now() - this.controllerCache.at < CONTROLLER_TTL_MS) {
      return this.controllerCache.value;
    }
    let value: TailnetControllerStatus | null = null;
    try {
      const raw = await this.call<unknown>(null, 'GET', '/tailnet/controller/status', undefined, PROBE_TIMEOUT_MS);
      value = normalizeControllerStatus(raw);
    } catch {
      value = null;
    }
    this.controllerCache = { at: this.now(), value };
    return value;
  }

  async overview(force = false): Promise<TailnetOverviewWithController> {
    const controllerPromise = this.controllerStatus(force);
    let st: TsStatus;
    try {
      st = await this.readStatus();
    } catch (e) {
      const controller = await controllerPromise;
      return {
        backendState: '',
        version: '',
        tailnet: '',
        self: null,
        peers: [],
        controller,
        error: e instanceof Error ? e.message : String(e),
      };
    }
    const self = st.Self ? toNode(st.Self, true) : null;
    const peers = Object.values(st.Peer ?? {}).map((p) => toNode(p, false));
    peers.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
    const running = st.BackendState === 'Running';
    const [controller] = await Promise.all([
      controllerPromise,
      self ? this.probe(null, force).then((v) => void (self.cosyee = v)) : Promise.resolve(),
      ...peers
        .filter((n) => running && n.online && n.ip && !NO_CLIENT_OS.has(n.os.toLowerCase()))
        .map((n) => this.probe(n.ip, force).then((v) => void (n.cosyee = v))),
    ]);
    return {
      backendState: st.BackendState ?? '',
      version: st.Version ?? '',
      tailnet: (st.MagicDNSSuffix ?? '').replace(/\.$/, ''),
      self,
      peers,
      controller,
    };
  }

  /** 'self' → null；对端 IP 必须是当前 tailnet 里的节点 */
  async resolve(target: string): Promise<{ ip: string | null; node: TailnetNode }> {
    const st = await this.readStatus();
    if (target === 'self') {
      if (!st.Self) throw new Error('本机 Tailscale 没有运行');
      return { ip: null, node: toNode(st.Self, true) };
    }
    for (const p of Object.values(st.Peer ?? {})) {
      if ((p.TailscaleIPs ?? []).includes(target)) return { ip: target, node: toNode(p, false) };
    }
    throw new Error('tailnet 里没有这个节点');
  }

  /** 按 tailscaled 节点 ID 找节点（远程连接用）；'self' 或本机 ID 返回本机，找不到返回 null */
  async findById(id: string): Promise<TailnetNode | null> {
    const st = await this.readStatus();
    if (st.Self && (id === 'self' || st.Self.ID === id)) return toNode(st.Self, true);
    for (const p of Object.values(st.Peer ?? {})) {
      if (p.ID === id) return toNode(p, false);
    }
    return null;
  }

  private forget(ip: string | null): void {
    this.probes.delete(ip ?? 'self');
    this.probing.delete(ip ?? 'self');
  }

  /** 本机没有客户端时直接调命令行；对端只能经 7879 */
  private async viaClient<T>(ip: string | null, path: string, body: unknown, local: () => Promise<T>): Promise<T> {
    try {
      return await this.call<T>(ip, 'POST', path, body);
    } catch (e) {
      if (ip === null && e instanceof ManageCallError && e.unreachable) return local();
      throw e;
    } finally {
      this.forget(ip);
    }
  }

  async rename(target: string, name: string): Promise<void> {
    if (!validHostname(name)) throw new Error('名称只能用字母、数字和 -，1 到 63 位，首尾不能是 -');
    const { ip } = await this.resolve(target);
    await this.viaClient(ip, '/tailnet/rename', { name }, async () => {
      await tailscaleOut(['set', `--hostname=${name}`]);
    });
  }

  /** 先返回，再在后台 down + up，避免切断承载这个请求的连接 */
  async restart(target: string): Promise<void> {
    const { ip } = await this.resolve(target);
    await this.viaClient(ip, '/tailnet/restart', {}, async () => {
      setTimeout(() => {
        void runTailscale(['down'])
          .then(() => new Promise((r) => setTimeout(r, 1000)))
          .then(() => runTailscale(['up']))
          .catch(() => {});
      }, 800).unref();
    });
  }

  /** 探测给定节点 IP 的 7879 可达性（复用 30s 缓存，只探指定候选，不扫全网） */
  async probeReachable(ips: string[]): Promise<Set<string>> {
    const uniq = [...new Set(ips.filter(Boolean))];
    const reachable = new Set<string>();
    await Promise.all(
      uniq.map(async (ip) => {
        const res = await this.probe(ip, false);
        if (res) reachable.add(ip);
      }),
    );
    return reachable;
  }

  /** 返回生效后的中继端口（关闭时为 null） */
  async relay(
    target: string,
    enabled: boolean,
    updateGrant?: (ip: string, enabled: boolean) => Promise<TailnetRelayGrantResult>,
  ): Promise<{ relayPort: number | null; node: TailnetNode; policy?: TailnetRelayGrantResult }> {
    const { ip, node } = await this.resolve(target);
    if (updateGrant && !node.ip) throw new Error('节点没有 Tailscale IP，无法配置中继策略');
    const operation = (this.relayOperations.get(node.id) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      const r = await this.viaClient<{ relayPort: number | null }>(ip, '/tailnet/relay', { enabled }, async () => {
        await tailscaleOut(['set', `--relay-server-port=${enabled ? RELAY_PORT : ''}`]);
        return { relayPort: enabled ? RELAY_PORT : null };
      });
      const policy = await updateGrant?.(node.ip, enabled);
      return { relayPort: r?.relayPort ?? null, node, policy };
    });
    this.relayOperations.set(node.id, operation);
    try {
      return await operation;
    } finally {
      if (this.relayOperations.get(node.id) === operation) this.relayOperations.delete(node.id);
    }
  }

  /** 开关 Windows「绕开代理 TUN」；优先走 7879，本机不可达时直接写/删开关文件并 rebind */
  async bypassTun(target: string, enabled: boolean): Promise<{ bypassTun: boolean | null; node: TailnetNode }> {
    const { ip, node } = await this.resolve(target);
    if (ip === null) {
      if (this.platform !== 'win32') throw new Error('绕开代理 TUN 仅支持 Windows');
    } else if (node.os && node.os.trim().toLowerCase() !== 'windows') {
      throw new Error('绕开代理 TUN 仅支持 Windows 节点');
    }
    const r = await this.viaClient<{ bypassTun?: boolean | null }>(ip, '/tailnet/bypass-tun', { enabled }, async () => {
      const previous = this.readBypassTun();
      this.writeBypassTun(enabled);
      try {
        await this.rebind();
      } catch (error) {
        if (previous !== null && previous !== enabled) this.writeBypassTun(previous);
        throw error;
      }
      return { bypassTun: enabled };
    });
    return { bypassTun: r?.bypassTun !== undefined ? r.bypassTun : enabled, node };
  }
}
