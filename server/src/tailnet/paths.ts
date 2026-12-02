// 采集本机 tailscaled 看到的每个 peer 的路径：status --json（在线、CurAddr、Relay、PeerRelay、流量、key 到期）
// 加 debug netmap（对端上报的候选端点），统一成 NetPeerPath。另外检测本机正在运行的代理软件。
import { execFile } from 'node:child_process';
import type { NetPathKind, NetPeerPath, NetSelfInfo } from '@cosyee/shared';
import { readNetmap, readStatus, type TsNetmap, type TsPeerStatus, type TsStatus } from './cli.js';

const ZERO_TIME = /^0001-01-01/;
const time = (s?: string) => (s && !ZERO_TIME.test(s) ? s : null);
const shortName = (dns: string, host: string) => dns.replace(/\.$/, '').split('.')[0] || host;

/** status 里的路径；ping 之前闲置节点的 CurAddr / Relay 也会有值，所以要配合 Active 看 */
export function pathKind(p: TsPeerStatus): NetPathKind {
  if (!p.Online) return 'offline';
  if (p.CurAddr) return 'direct';
  if (p.PeerRelay) return 'peer-relay';
  if (p.Active) return 'derp';
  return 'idle';
}

export interface Collected {
  self: NetSelfInfo;
  peers: NetPeerPath[];
}

export function buildPaths(st: TsStatus, nm: TsNetmap): Collected {
  const eps = new Map<string, string[]>();
  for (const n of nm.Peers ?? []) if (n.StableID) eps.set(n.StableID, n.Endpoints ?? []);
  const s = st.Self;
  const self: NetSelfInfo = {
    name: s ? shortName(s.DNSName ?? '', s.HostName ?? '') : '',
    dns: (s?.DNSName ?? '').replace(/\.$/, ''),
    ip: s?.TailscaleIPs?.[0] ?? '',
    os: s?.OS ?? '',
    version: st.Version ?? '',
    backendState: st.BackendState ?? '',
    // netmap 的 SelfNode.Endpoints 比 status 的 Addrs 全（多出口时两个国内 IP 都在）
    addrs: nm.SelfNode?.Endpoints?.length ? nm.SelfNode.Endpoints : (s?.Addrs ?? []),
    derp: s?.Relay ?? '',
  };
  const peers: NetPeerPath[] = Object.values(st.Peer ?? {}).map((p) => ({
    id: p.ID,
    name: shortName(p.DNSName ?? '', p.HostName ?? ''),
    dns: (p.DNSName ?? '').replace(/\.$/, ''),
    hostName: p.HostName ?? '',
    os: p.OS ?? '',
    ip: p.TailscaleIPs?.[0] ?? '',
    online: !!p.Online,
    active: !!p.Active,
    path: pathKind(p),
    curAddr: p.CurAddr ?? '',
    relay: p.Relay ?? '',
    peerRelay: p.PeerRelay ?? '',
    lastHandshake: time(p.LastHandshake),
    lastSeen: time(p.LastSeen),
    rxBytes: p.RxBytes ?? 0,
    txBytes: p.TxBytes ?? 0,
    keyExpiry: time(p.KeyExpiry),
    expired: !!p.Expired,
    endpoints: eps.get(p.ID) ?? [],
    relayRounds: 0,
  }));
  peers.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  return { self, peers };
}

export async function collectPaths(): Promise<Collected> {
  const [st, nm] = await Promise.all([readStatus(), readNetmap()]);
  if (st.BackendState && st.BackendState !== 'Running') {
    throw new Error(st.BackendState === 'NeedsLogin' ? '本机 Tailscale 没有登录' : `本机 Tailscale 状态为 ${st.BackendState}`);
  }
  return buildPaths(st, nm);
}

/** 常见代理软件的进程名（小写，去掉 .exe） */
const PROXY_PROCS = [
  'mihomo', 'verge-mihomo', 'verge-mihomo-alpha', 'clash', 'clash-meta', 'clash-verge', 'clashx', 'clashx pro', 'clash for windows',
  'sing-box', 'v2rayn', 'v2ray', 'xray', 'surge', 'shadowrocket', 'nekoray', 'hiddify', 'flclash', 'stash', 'quantumult x',
];

export function matchProxyProcs(names: string[]): string[] {
  const set = new Set<string>();
  for (const raw of names) {
    const base = raw.trim().split(/[\\/]/).pop()!.replace(/\.exe$/i, '').toLowerCase();
    if (PROXY_PROCS.includes(base)) set.add(base);
  }
  return [...set].sort();
}

/** 本机正在运行的代理软件；读进程表失败时返回空 */
export function detectProxyProcs(platform: NodeJS.Platform = process.platform): Promise<string[]> {
  const [cmd, args] = platform === 'win32' ? ['tasklist', ['/fo', 'csv', '/nh']] : ['ps', ['-axo', 'comm=']];
  return new Promise((resolve) => {
    execFile(cmd, args as string[], { windowsHide: true, timeout: 5000, maxBuffer: 4 * 1024 * 1024 }, (err, out) => {
      if (err) return resolve([]);
      const names = String(out)
        .split('\n')
        .map((l) => (platform === 'win32' ? (/^"([^"]+)"/.exec(l)?.[1] ?? '') : l));
      resolve(matchProxyProcs(names));
    });
  });
}
