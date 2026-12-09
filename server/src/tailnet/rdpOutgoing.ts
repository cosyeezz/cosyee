// 远程桌面会话指标路由辅助：
// 1. 本机作为被控端（GET /api/remote/host/sessions）：本机看全部，tailnet 内装了 Cosyee 的对端只看自己发起的会话。
// 2. 本机作为主控端（GET /api/remote/outgoing）：用 netstat 找出本机连向 tailnet 设备 3389 的会话，向对端 Cosyee 拉取实时指标。
import { execFile } from 'node:child_process';
import type { CollabPeer, RemoteHostSessions, RemoteOutgoing, RemoteOutgoingSession, TailnetNode } from '@cosyee/shared';
import { TAILSCALE_MODE, isTailscaleAddr, plainAddr } from '../security.js';
import { splitWinHostPort, type RdpStatsSampler, type SamplerExecOutput } from './rdpStats.js';

/** 拆分 macOS netstat 的 host.port（IPv4 100.1.2.3.3389 / IPv6 fd7a:115c:a1e0::1.3389） */
function splitMacHostPort(endpoint: string): { host: string; port: number } | null {
  const s = endpoint.trim();
  const idx = s.lastIndexOf('.');
  if (idx <= 0) return null;
  const rawHost = s.slice(0, idx).replace(/%[^%]*$/, '');
  const port = Number.parseInt(s.slice(idx + 1), 10);
  if (!rawHost || !Number.isInteger(port) || port < 0 || port > 65535) return null;
  return { host: plainAddr(rawHost), port };
}

/**
 * 解析本机正在进行的远端 3389 RDP 连接（只保留 ESTABLISHED 且远端地址在 Tailscale 网段内，去重）。
 * - Windows: `netstat.exe -an -p TCP`（`TCP 100.1.2.3:51234 100.4.5.6:3389 ESTABLISHED`）
 * - macOS:   `/usr/sbin/netstat -an -p tcp`（`tcp4 0 0 100.1.2.3.51234 100.4.5.6.3389 ESTABLISHED`）
 */
export function parseNetstatOutgoingRdp(stdout: string, platform: NodeJS.Platform): string[] {
  const ips = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const parts = rawLine.trim().split(/\s+/);
    if (platform === 'win32') {
      if (parts.length < 4) continue;
      if (parts[0]!.toUpperCase() !== 'TCP') continue;
      if (parts[3]!.toUpperCase() !== 'ESTABLISHED') continue;
      const remote = splitWinHostPort(parts[2]!);
      if (!remote || remote.port !== 3389) continue;
      if (isTailscaleAddr(remote.host)) ips.add(remote.host);
    } else if (platform === 'darwin') {
      if (parts.length < 6) continue;
      if (!/^tcp/i.test(parts[0]!)) continue;
      if (parts[5]!.toUpperCase() !== 'ESTABLISHED') continue;
      const remote = splitMacHostPort(parts[4]!);
      if (!remote || remote.port !== 3389) continue;
      if (isTailscaleAddr(remote.host)) ips.add(remote.host);
    }
  }
  return [...ips];
}

function extractPeerHost(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.replace(/^\[|\]$/g, '').trim();
    return host ? plainAddr(host).toLowerCase() : null;
  } catch {
    return null;
  }
}

export interface HostSessionsPeerSource {
  list(): CollabPeer[];
  refresh(force?: boolean): Promise<CollabPeer[]>;
}

export interface HostSessionsAccessResult {
  ok: true;
  data: RemoteHostSessions;
}

export interface HostSessionsAccessDenied {
  ok: false;
  status: 403;
  error: string;
}

const PEER_ONLY_ERROR = '只允许 tailnet 里装了 Cosyee 的设备读取';

function hasPeerWithIp(peers: readonly CollabPeer[], remoteIp: string): boolean {
  return peers.some((p) => p.url && extractPeerHost(p.url) === remoteIp);
}

/**
 * GET /api/remote/host/sessions 鉴权与按来源过滤：
 * - 本机页面：返回全部会话；
 * - 其它设备：要求 Tailscale 模式且来源 IP 属于 collabPeers 已发现对端，只返回 clientIp 等于来源 IP 的会话。
 */
export async function resolveHostSessions(opts: {
  local: boolean;
  bindHost: string;
  remoteAddress: string | undefined;
  peers?: HostSessionsPeerSource;
  sampler: Pick<RdpStatsSampler, 'sample'>;
}): Promise<HostSessionsAccessResult | HostSessionsAccessDenied> {
  if (opts.local) {
    return { ok: true, data: await opts.sampler.sample() };
  }
  if (opts.bindHost !== TAILSCALE_MODE || !opts.peers || !opts.remoteAddress) {
    return { ok: false, status: 403, error: PEER_ONLY_ERROR };
  }
  const remoteIp = plainAddr(opts.remoteAddress).toLowerCase();
  if (!remoteIp) {
    return { ok: false, status: 403, error: PEER_ONLY_ERROR };
  }
  let matched = hasPeerWithIp(opts.peers.list(), remoteIp);
  if (!matched) {
    try {
      await opts.peers.refresh();
    } catch {
      /* 刷新失败按未命中处理 */
    }
    matched = hasPeerWithIp(opts.peers.list(), remoteIp);
  }
  if (!matched) {
    return { ok: false, status: 403, error: PEER_ONLY_ERROR };
  }
  const data = await opts.sampler.sample();
  return {
    ok: true,
    data: {
      supported: data.supported,
      sessions: data.sessions.filter((s) => s.clientIp !== null && plainAddr(s.clientIp).toLowerCase() === remoteIp),
    },
  };
}

export interface OutgoingNodeResolver {
  resolve(target: string): Promise<{ ip: string | null; node: TailnetNode }>;
}

export interface OutgoingPeerResolver {
  resolve(nameOrAgent: string): CollabPeer | undefined;
  refresh(force?: boolean): Promise<CollabPeer[]>;
}

export interface RdpOutgoingOptions {
  tailnetNodes?: OutgoingNodeResolver;
  collabPeers?: OutgoingPeerResolver;
  platform?: NodeJS.Platform;
  now?: () => number;
  execFileFn?: (file: string, args: string[]) => Promise<SamplerExecOutput>;
  fetchFn?: typeof fetch;
  cacheMs?: number;
}

function defaultExecFile(file: string, args: string[]): Promise<SamplerExecOutput> {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 5_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

export class RdpOutgoingMonitor {
  private readonly tailnetNodes?: OutgoingNodeResolver;
  private readonly collabPeers?: OutgoingPeerResolver;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;
  private readonly execFileFn: (file: string, args: string[]) => Promise<SamplerExecOutput>;
  private readonly fetchFn: typeof fetch;
  private readonly cacheMs: number;
  private cache: { at: number; value: RemoteOutgoing } | null = null;

  constructor(opts: RdpOutgoingOptions = {}) {
    this.tailnetNodes = opts.tailnetNodes;
    this.collabPeers = opts.collabPeers;
    this.platform = opts.platform ?? process.platform;
    this.now = opts.now ?? Date.now;
    this.execFileFn = opts.execFileFn ?? defaultExecFile;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.cacheMs = opts.cacheMs ?? 1_500;
  }

  private async outgoingIps(): Promise<string[]> {
    if (this.platform === 'win32') {
      const r = await this.execFileFn('netstat.exe', ['-an', '-p', 'TCP']);
      return r.code === 0 ? parseNetstatOutgoingRdp(r.stdout, 'win32') : [];
    }
    if (this.platform === 'darwin') {
      const r = await this.execFileFn('/usr/sbin/netstat', ['-an', '-p', 'tcp']);
      return r.code === 0 ? parseNetstatOutgoingRdp(r.stdout, 'darwin') : [];
    }
    return [];
  }

  private async fetchPeerSession(ip: string, refreshedPeers: { done: boolean }): Promise<RemoteOutgoingSession> {
    let nodeId: string | null = null;
    let name = ip;
    if (this.tailnetNodes) {
      try {
        const resolved = await this.tailnetNodes.resolve(ip);
        nodeId = resolved.node.id;
        name = resolved.node.name || ip;
      } catch {
        /* tailnet 中未找到该节点，保留 nodeId=null, name=ip */
      }
    }

    let peer: CollabPeer | undefined;
    if (this.collabPeers && nodeId) {
      peer = this.collabPeers.resolve(name);
      if (!peer && !refreshedPeers.done) {
        refreshedPeers.done = true;
        try {
          await this.collabPeers.refresh();
        } catch {
          /* 刷新失败按无对端处理 */
        }
        peer = this.collabPeers.resolve(name);
      }
    }

    if (!peer?.url) {
      return { nodeId, name, host: ip, stats: null, reason: '对方没有安装 Cosyee，看不到指标' };
    }

    let res: Response;
    try {
      res = await this.fetchFn(peer.url + '/api/remote/host/sessions', {
        signal: AbortSignal.timeout(4000),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { nodeId, name, host: ip, stats: null, reason: `读取对方指标失败：${msg}` };
    }

    if (res.status === 403) {
      return { nodeId, name, host: ip, stats: null, reason: '对方开启了访问令牌或不在 Tailscale 模式，看不到指标' };
    }
    if (!res.ok) {
      return { nodeId, name, host: ip, stats: null, reason: `读取对方指标失败：HTTP ${res.status}` };
    }

    let data: Partial<RemoteHostSessions> | null = null;
    try {
      data = (await res.json()) as Partial<RemoteHostSessions>;
    } catch {
      return { nodeId, name, host: ip, stats: null, reason: '读取对方指标失败：返回格式无效' };
    }

    if (data?.supported === false) {
      return { nodeId, name, host: ip, stats: null, reason: '对方不是 Windows，没有远程桌面计数器' };
    }
    if (!Array.isArray(data?.sessions) || data.sessions.length === 0) {
      return { nodeId, name, host: ip, stats: null, reason: '对方没有回报这条会话' };
    }
    return { nodeId, name, host: ip, stats: data.sessions[0]! };
  }

  async list(): Promise<RemoteOutgoing> {
    const now = this.now();
    if (this.cache && now - this.cache.at < this.cacheMs) {
      return this.cache.value;
    }
    const ips = await this.outgoingIps();
    if (ips.length === 0) {
      const empty: RemoteOutgoing = { sessions: [] };
      this.cache = { at: this.now(), value: empty };
      return empty;
    }
    const refreshedPeers = { done: false };
    const sessions = await Promise.all(ips.map((ip) => this.fetchPeerSession(ip, refreshedPeers)));
    const result: RemoteOutgoing = { sessions };
    this.cache = { at: this.now(), value: result };
    return result;
  }
}
