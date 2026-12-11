import type { CollabPeer, TailnetDevice } from '@cosyee/shared';

export interface Server {
  id: string;
  name: string;
  url: string;
}
export interface Machine {
  id: string;
  name: string;
  kind: 'local' | 'cosyee' | 'device' | 'manual';
  online: boolean;
  selected: boolean;
  ip?: string;
  dns?: string;
  url?: string;
  meta?: string;
  lead: string;
  device?: TailnetDevice;
  managed?: boolean;
  canRename?: boolean;
  /** 在桌面客户端的服务器列表里 */
  saved?: boolean;
  /** Tailscale 节点 StableID；缓存行没有 device 时靠它判断能否远程连接 */
  nodeId?: string;
  /** 最近一次 disco ping 延迟与时间 */
  latencyMs?: number;
  latencyAt?: number;
}
export interface Latency {
  ms: number;
  at: number;
}
/** 有已保存服务器列表（桌面客户端）时只列加进列表的机器和当前机器；网页端没有列表，列装了 Cosyee 的机器。 */
export function visibleRows(rows: Machine[], hasSaved: boolean) {
  return rows.filter((m) => m.selected || (hasSaved ? m.saved : m.kind !== 'device'));
}
export function linkLabel(path?: string) {
  return (
    ({ direct: '直连', derp: '中继', 'peer-relay': '中继', idle: '空闲' } as Record<string, string>)[path ?? ''] ?? ''
  );
}
const normalize = (s: string) => s.toLowerCase().replace(/^\[|\]$|\.$/g, '');
function hostname(url: string) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.hostname : '';
  } catch {
    return '';
  }
}
export function matches(host: string, d: TailnetDevice, local: boolean) {
  if (!host) return false;
  if (['localhost', '127.0.0.1', '[::1]'].includes(host)) return local;
  return [...d.addresses, d.dnsName, d.hostName, d.name, d.dnsName.split('.')[0]].some(
    (n) => normalize(n) === normalize(host),
  );
}
export function buildRows(
  devices: TailnetDevice[],
  servers: Server[],
  collab: CollabPeer[],
  localIps: string[] | undefined,
  origin: string,
  paths: Map<string, string>,
  managed: boolean,
  latency?: Map<string, Latency>,
) {
  const used = new Set<Server>();
  const seenPeers = new Set<CollabPeer>();
  const rows: Machine[] = devices.map((d) => {
    const local = localIps ? d.addresses.some((ip) => localIps.includes(ip)) : d.self;
    const saved = servers.filter((s) => matches(hostname(s.url), d, local));
    saved.forEach((s) => used.add(s));
    const peer = collab.find((p) => matches(hostname(p.url), d, local) || matches(p.name, d, local));
    if (peer) seenPeers.add(peer);
    // 本机走回环，算直连
    const lead = !d.online ? '离线' : local ? '直连' : linkLabel(paths.get(d.nodeId));
    const lat = local ? undefined : latency?.get(d.nodeId);
    return {
      id: d.id,
      // 和管理页一致：用保存的服务器名，没保存才用设备名
      name: saved[0]?.name || d.name,
      nodeId: d.nodeId,
      latencyMs: lat?.ms,
      latencyAt: lat?.at,
      online: d.online,
      selected: matches(hostname(origin), d, d.self),
      kind: local ? 'local' : (d.cosyee || peer) && (saved.length || peer?.url) ? 'cosyee' : 'device',
      device: d,
      url: saved[0]?.url || (peer && hostname(peer.url) ? peer.url : undefined),
      ip: d.addresses.find((ip) => /^\d+\./.test(ip)),
      dns: d.dnsName,
      meta: [d.os, lead].filter(Boolean).join(' · '),
      lead,
      managed,
      canRename: managed || d.self,
      saved: saved.length > 0,
    };
  });
  for (const peer of collab) {
    if (seenPeers.has(peer) || !hostname(peer.url)) continue;
    const host = hostname(peer.url);
    const saved = servers.find((s) => hostname(s.url) === host);
    if (saved) continue;
    rows.push({
      id: 'peer:' + peer.name,
      name: peer.name,
      kind: 'cosyee',
      online: peer.online,
      selected: hostname(origin) === host,
      url: peer.url,
      lead: peer.online ? '' : '离线',
      ip: /^\d+\./.test(host) ? host : undefined,
      meta: peer.os,
    });
  }
  for (const s of servers)
    if (!used.has(s) && hostname(s.url))
      rows.push({
        ...s,
        id: 'manual:' + s.id,
        name: s.name || hostname(s.url),
        kind: 'manual',
        online: true,
        saved: true,
        selected: new URL(s.url).origin === origin,
        lead: '',
      });
  const order = { local: 0, cosyee: 1, device: 2, manual: 3 };
  return rows.sort((a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name));
}
export function groups(rows: Machine[]) {
  return {
    online: rows.filter((m) => m.online && m.kind !== 'manual'),
    offline: rows.filter((m) => !m.online),
    manual: rows.filter((m) => m.kind === 'manual'),
  };
}
