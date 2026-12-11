// tailnet 直连诊断（从 tailscale-direct 技能的 diag.sh 移植）：给每个 peer 一条结论和处置建议。
// 纯函数，只看本机 tailscaled 给的数据和用户登记的代理出口，不查 IP 归属，不把任何地址发给第三方。
//
// 判定顺序：离线 → key 过期 → 直连不稳定（保活观察到频繁切换）→ 已直连（局域网 / 公网）→ 对端中继 → 闲置未测 → 本机的重复节点 →
// 对端没有公网候选 → 对端候选是代理出口 → 同公网出口对照 → 同机实例出口对照 → 对端对称 NAT → 本机 UDP 被代理接管 → 其他。
import type { NetcheckInfo, NetDiagnosis, NetPeerPath, NetProbeKind, NetRelayCandidate, NetSelfInfo } from '@cosyee/shared';
import { relayGrantText } from '@cosyee/shared';
import { supportsBypassTun } from './cli.js';

export type AddrClass = 'skip' | 'private' | 'cgnat' | 'public' | 'v6' | 'v6-public';

/** ip:port、[v6]:port 或裸 IP 的分类 */
export function addrClass(addr: string): AddrClass {
  const a = addr.trim();
  if (!a || a === '-') return 'skip';
  if (a.startsWith('[') || (a.includes(':') && a.split(':').length > 2)) {
    const ip = a.startsWith('[') ? a.slice(1, a.indexOf(']')) : a;
    // 2000::/3 是全球单播
    return /^[23][0-9a-f]{0,3}:/i.test(ip) ? 'v6-public' : 'v6';
  }
  const ip = stripPort(a);
  const o = ip.split('.').map(Number);
  if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return 'skip';
  const [x, y] = o as [number, number, number, number];
  if (x === 10 || x === 127 || (x === 169 && y === 254) || (x === 192 && y === 168) || (x === 172 && y >= 16 && y <= 31)) return 'private';
  if (x === 100 && y >= 64 && y <= 127) return 'cgnat';
  return 'public';
}

export function stripPort(addr: string): string {
  const a = addr.trim();
  if (a.startsWith('[')) return a.slice(1, a.indexOf(']'));
  const i = a.lastIndexOf(':');
  return i > 0 && a.indexOf(':') === i ? a.slice(0, i) : a;
}

/** 去重后的公网 IPv4 */
export function publicIps(endpoints: string[]): string[] {
  return [...new Set(endpoints.filter((e) => addrClass(e) === 'public').map(stripPort))];
}

/** 检测同一公网 IPv4 出现 ≥2 个不同端口（对称 NAT 特征） */
export function symmetricNatIps(endpoints: string[]): { ip: string; ports: string[] }[] {
  const byIp = new Map<string, Set<string>>();
  for (const raw of endpoints) {
    if (addrClass(raw) !== 'public') continue;
    const a = raw.trim();
    const idx = a.lastIndexOf(':');
    if (idx <= 0 || a.indexOf(':') !== idx) continue;
    const ip = a.slice(0, idx);
    const rawPort = a.slice(idx + 1);
    const port = Number(rawPort);
    if (!/^\d+$/.test(rawPort) || port < 1 || port > 65535) continue;
    let set = byIp.get(ip);
    if (!set) {
      set = new Set<string>();
      byIp.set(ip, set);
    }
    set.add(String(port));
  }
  const out: { ip: string; ports: string[] }[] = [];
  for (const [ip, ports] of byIp) {
    if (ports.size >= 2) out.push({ ip, ports: [...ports] });
  }
  return out;
}

/**
 * 能代表「这台物理机」的内网地址：去掉以 .1 结尾的（docker / 虚拟机网桥、网关，各台机器都一样）。
 * 两个节点共享任何一个这样的地址，就认为是同一台机器上的两个实例。
 */
export function machineLanIps(endpoints: string[]): string[] {
  return [...new Set(endpoints.filter((e) => addrClass(e) === 'private').map(stripPort).filter((ip) => !ip.endsWith('.1')))];
}

export interface DiagnoseInput {
  self: NetSelfInfo;
  peers: NetPeerPath[];
  /** 已知代理出口 IP */
  proxyExits: string[];
  /** 本机正在运行的代理软件进程 */
  proxyProcs: string[];
  /** 正在做 disco ping 的 peer id */
  optimizing?: string[];
  /** 本机最近一次 tailscale netcheck 结果 */
  netcheck?: NetcheckInfo | null;
  /** 7879 可达（可一键开启对端中继）的节点 Tailscale IP 集合 */
  managedPeerIps?: ReadonlySet<string>;
  now?: number;
}

const LOCAL_FIX = '点「交给模型修复」，由模型按工具包 tailnet 子技能检查并修改本机代理配置';
/** 近 1 小时切换这么多次算不稳定 */
export const UNSTABLE_FLIPS = 3;
const RELAY_EXCLUDE_OS = new Set(['android', 'ios', 'ipados', 'tvos']);
const MANUAL_RELAY_CMD = 'tailscale set --relay-server-port=41642';
const MANUAL_RELAY_HINT = '需放行入站 UDP 41642，且 Tailscale 版本 ≥ 1.86';

function publicDirect(p: NetPeerPath, now: number): boolean {
  const kind = addrClass(p.curAddr);
  return p.online && p.path === 'direct' && !p.expired
    && (!p.keyExpiry || Date.parse(p.keyExpiry) >= now) && (kind === 'public' || kind === 'v6-public');
}

/** 挑出可作为对端中继的节点：在线、公网直连、非移动端 */
export function buildRelayCandidates(p: NetPeerPath, inp: DiagnoseInput): NetRelayCandidate[] {
  const out: NetRelayCandidate[] = [];
  const now = inp.now ?? Date.now();
  for (const q of inp.peers) {
    if (q.id === p.id || !q.ip || !publicDirect(q, now)) continue;
    if (RELAY_EXCLUDE_OS.has(q.os.trim().toLowerCase())) continue;
    const managed = inp.managedPeerIps?.has(q.ip) ?? false;
    out.push(
      managed
        ? { id: q.id, name: q.name, ip: q.ip, curAddr: q.curAddr, os: q.os, mode: 'managed', grantText: relayGrantText(q.ip) }
        : {
            id: q.id,
            name: q.name,
            ip: q.ip,
            curAddr: q.curAddr,
            os: q.os,
            mode: 'manual',
            command: MANUAL_RELAY_CMD,
            hint: MANUAL_RELAY_HINT,
            grantText: relayGrantText(q.ip),
          },
    );
  }
  return out;
}

const label = (p: NetPeerPath) =>
  p.path === 'direct' ? `直连 ${p.curAddr}` : p.path === 'peer-relay' ? '对端中继' : p.path === 'derp' ? 'DERP 中继' : '闲置';

const PROBE_LABEL: Record<NetProbeKind, string> = {
  direct: '直连',
  'peer-relay': '对端中继',
  derp: 'DERP 中继',
  timeout: '探测超时',
};

function formatAgo(ts: number, now: number): string {
  const diff = Math.max(0, now - ts);
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

export function diagnosePeer(p: NetPeerPath, inp: DiagnoseInput): NetDiagnosis {
  const now = inp.now ?? Date.now();
  const exits = new Set(inp.proxyExits);
  const persistent = p.relayRounds >= 3 ? { persistent: true } : {};

  if (!p.online) {
    return {
      verdict: 'offline',
      title: '节点离线',
      detail: p.lastSeen ? `最后在线 ${p.lastSeen}` : '控制面上看不到它在线',
      advice: ['确认那台机器开机且 tailscaled 在运行', '长期不用的旧节点可以在工具箱「Tailscale」里清理'],
      scope: 'peer',
    };
  }
  if (p.expired || (p.keyExpiry && Date.parse(p.keyExpiry) < now)) {
    return {
      verdict: 'key_expired',
      title: 'node key 已过期',
      detail: `过期时间 ${p.keyExpiry ?? '未知'}`,
      advice: ['在那台机器上重新认证：tailscale up', '认证后在工具箱「Tailscale」里关闭它的 key 过期，避免再次过期'],
      scope: 'peer',
    };
  }
  if ((p.flips ?? 0) >= UNSTABLE_FLIPS) {
    return {
      verdict: 'unstable',
      title: '直连不稳定',
      detail: `保活期间近 1 小时路径切换了 ${p.flips} 次，当前${label(p)}。两端一直在心跳仍会掉，多半是对端入站 UDP 只在它自己先发包时才放行，或对端端口在变`,
      advice: [
        '对端是云主机：在云控制台给它的安全组加入站规则 UDP 41641，来源 0.0.0.0/0',
        '对端主机防火墙放行 tailscaled 的 UDP 入站（Linux 看 ufw / firewalld / iptables，Windows 看高级防火墙入站规则）',
        '对端 tailscaled 固定端口：启动参数加 --port 41641，端口随机时每次重启映射都会变',
        '改完在对端跑 tailscale ping --c 10 <本机名> 复测，再看这里的切换次数是否不再增加',
      ],
      scope: 'peer',
      ...persistent,
    };
  }
  if (p.path === 'direct') {
    const lan = addrClass(p.curAddr) === 'private';
    return {
      verdict: lan ? 'direct_lan' : 'direct_wan',
      title: lan ? '已直连（局域网）' : '已直连（公网）',
      detail: lan ? `走局域网地址 ${p.curAddr}，两台机器在同一网段` : `直连地址 ${p.curAddr}`,
      advice: [],
      scope: 'none',
    };
  }
  if (p.path === 'peer-relay') {
    return {
      verdict: 'peer_relay',
      title: '经对端中继',
      detail: `经 tailnet 内的中继节点 ${p.peerRelay} 转发，延迟通常比 DERP 低`,
      advice: ['想要直连可以继续按「优化」重试打洞'],
      scope: 'none',
    };
  }
  if (p.path === 'idle') {
    const probing = inp.optimizing?.includes(p.id) ?? false;
    if (p.lastProbe) {
      const ago = formatAgo(p.lastProbe.at, now);
      const kind = PROBE_LABEL[p.lastProbe.path];
      const ep = p.lastProbe.endpoint ? `${p.lastProbe.endpoint}，` : '';
      return {
        verdict: 'idle',
        title: `闲置 · 上次${kind}（${ago}）`,
        detail: `最近没有流量，当前路径未建立；上次探测为${kind}（${ep}${ago}）${probing ? '，正在后台重新探测' : ''}`,
        advice: ['点「优化」立即重新探测一次'],
        scope: 'none',
      };
    }
    if (probing) {
      return {
        verdict: 'idle',
        title: '闲置 · 探测中…',
        detail: '最近没有流量，正在后台主动探测路径',
        advice: ['稍等几秒自动更新，也可以点「优化」手动复测'],
        scope: 'none',
      };
    }
    return {
      verdict: 'idle',
      title: '闲置未测',
      detail: '最近没有流量，路径还没建立',
      advice: ['点「优化」主动探测一次'],
      scope: 'none',
    };
  }

  // 以下都是走 DERP 中继
  const wanOk = inp.peers.find((q) => q.id !== p.id && publicDirect(q, now));
  const myLan = new Set(machineLanIps(p.endpoints));
  const shares = (eps: string[]) => machineLanIps(eps).some((ip) => myLan.has(ip));
  if (shares(inp.self.addrs)) {
    return {
      verdict: 'duplicate',
      title: '与本机是同一台机器的重复节点',
      detail: `内网候选和本机（${inp.self.name}）相同，同一台机器注册了两个节点`,
      advice: ['一台机器只保留一个节点：在工具箱「Tailscale」里删除这个节点'],
      scope: 'none',
      sameMachine: inp.self.name,
    };
  }
  const twin = inp.peers.find((q) => q.id !== p.id && q.online && shares(q.endpoints));
  const twinPart = twin ? { sameMachine: twin.name } : {};
  const twinAdvice = twin
    ? [`它和 ${twin.name} 是同一台物理机上的两个实例（内网候选相同），最省事的做法是删掉重复节点，只留${twin.path === 'direct' ? '已经直连的' : '其中'}一个`]
    : [];

  const relayCandidates = buildRelayCandidates(p, inp);
  const relayPart = relayCandidates.length > 0 ? { relayCandidates } : {};

  const pubs = publicIps(p.endpoints);
  const v6 = p.endpoints.some((e) => addrClass(e) === 'v6-public');
  if (pubs.length === 0 && !v6) {
    return {
      verdict: 'no_public',
      title: '对端没有公网候选',
      detail: '对端的 STUN 探测全部失败，UDP 出站被阻断',
      advice: [
        '在对端执行 tailscale netcheck，看是否 UDP: false',
        '放开对端的 UDP 出站，至少放开 tailscaled 的端口（内置版固定为 41641）',
        ...twinAdvice,
      ],
      scope: 'peer',
      ...twinPart,
      ...persistent,
      ...relayPart,
    };
  }

  const exitHits = pubs.filter((ip) => exits.has(ip));
  if (exitHits.length > 0) {
    const only = exitHits.length === pubs.length;
    return {
      verdict: 'proxy_exit',
      title: only ? '对端候选只有代理出口' : '对端候选里有代理出口',
      detail: `${exitHits.join('、')} 是已登记的代理出口。对端把 Tailscale 的 UDP 也交给了代理，代理出口上没有反向映射，打洞必败`,
      advice: [
        '在对端的代理软件里让 tailscaled 直连：PROCESS-NAME,tailscaled,DIRECT，或 UDP 41641 直连，TUN 模式下排除 tailscaled 进程',
        '把 *.tailscale.com 和 UDP 3478 也加进直连，否则 STUN 探到的还是代理出口',
        '改完回来点「优化」复测',
        ...twinAdvice,
      ],
      scope: 'peer',
      ...twinPart,
      ...persistent,
      ...relayPart,
    };
  }

  // 同公网出口对照：已有别的 peer 从同一个公网 IP 直连成功，路径本身可用，根因在对端这个实例
  const sameExit = inp.peers.find(
    (q) => q.id !== p.id && q.path === 'direct' && addrClass(q.curAddr) === 'public' && pubs.includes(stripPort(q.curAddr)),
  );
  if (sameExit) {
    return {
      verdict: 'same_exit',
      title: '同一公网出口的另一节点能直连，问题在对端这个实例',
      detail: `${sameExit.name} 从同一出口 ${sameExit.curAddr} 直连成功，排除了本机这侧的 NAT 与代理分流，以及对端的 NAT`,
      advice: [
        '查对端的防火墙入站：Windows 上每个 tailscaled 程序或端口要各自放行（netsh advfirewall firewall show rule name=all | findstr /i tailscale）',
        '确认它没有跑在 userspace-networking 模式',
        '确认两个实例没有共用 state 目录或 socket',
        ...twinAdvice,
      ],
      scope: 'peer',
      ...twinPart,
      ...persistent,
      ...relayPart,
    };
  }

  // 同机对照：同一台机器的另一实例从公网直连，这个实例的公网出口却不同，说明它的 UDP 走了别的出口（多半是代理）
  if (twin && twin.path === 'direct' && addrClass(twin.curAddr) === 'public' && pubs.length > 0 && !pubs.includes(stripPort(twin.curAddr))) {
    return {
      verdict: 'twin_exit',
      title: '同机另一节点能直连，这个实例走了别的出口',
      detail: `它和 ${twin.name} 在同一台机器上，${twin.name} 从 ${stripPort(twin.curAddr)} 直连成功，这个实例的公网候选却是 ${pubs.join('、')}，它的 UDP 被代理或另一条线路接走了`,
      advice: [
        `如果 ${pubs.join('、')} 是代理节点的出口，在下方「代理出口」里登记，以后能直接认出`,
        '在那台机器的代理软件里让这个实例的 tailscaled 直连（规则写法见工具包 tailnet 子技能「代理软件」一节）',
        ...twinAdvice,
      ],
      scope: 'peer',
      ...twinPart,
      ...persistent,
      ...relayPart,
    };
  }

  // 对端对称 NAT：同一公网 IP 出现 ≥2 个不同端口（常见于蜂窝移动网络）
  const symIps = symmetricNatIps(p.endpoints);
  if (symIps.length > 0) {
    const symSummary = symIps.map((s) => `${s.ip}（${s.ports.length} 个端口）`).join('、');
    const nc = inp.netcheck;
    const noPortMap = nc && nc.portMapping.length === 0;
    const detailParts = [
      `对端候选同一公网 IP 出现多个端口：${symSummary}，属于对称 NAT（常见于蜂窝移动网络）`,
    ];
    if (noPortMap) {
      detailParts.push('本机没有端口映射（UPnP/NAT-PMP/PCP），双方无映射时打洞基本必败');
    } else if (nc && nc.portMapping.length > 0) {
      detailParts.push(`本机已有端口映射（${nc.portMapping.join('/')}）`);
    }
    if (nc?.mappingVariesByDestIP) {
      detailParts.push('本机同样处于对称 NAT');
    }
    const advice: string[] = [
      '在路由器开启 UPnP，或给本机做 UDP 41641 静态端口转发；本机拿到端口映射后，对端对称 NAT 也能直连',
    ];
    const isWin = inp.self.os.trim().toLowerCase() === 'windows';
    if (isWin && inp.proxyProcs.length > 0) {
      if (!supportsBypassTun(inp.self.version)) {
        advice.push('本机正在运行代理软件，可升级至 Cosyee 新版 Tailscale 组件并开启「绕开代理 TUN」');
      } else if (inp.self.bypassTun === false) {
        advice.push('本机正在运行代理软件且「绕开代理 TUN」已关闭，可开启该开关以恢复本机 UPnP 与打洞 UDP');
      }
    }
    if (relayCandidates.length > 0) {
      advice.push('打不通时可启用下方推荐的对端中继节点绕过 DERP，降低延迟');
    } else {
      advice.push('也可在 tailnet 内找一台有公网直连的桌面或服务器节点开启对端中继（UDP 41642）');
    }
    advice.push(...twinAdvice);
    return {
      verdict: 'peer_symmetric_nat',
      title: '对端处于对称 NAT',
      detail: detailParts.join('；'),
      advice,
      scope: 'peer',
      ...twinPart,
      ...persistent,
      ...relayPart,
    };
  }

  const selfExitHits = publicIps(inp.self.addrs).filter((ip) => exits.has(ip));
  if (selfExitHits.length > 0 || (inp.proxyProcs.length > 0 && !wanOk)) {
    return {
      verdict: 'local_udp_proxied',
      title: '本机 UDP 可能被代理接管',
      detail:
        selfExitHits.length > 0
          ? `本机候选里有代理出口 ${selfExitHits.join('、')}，tailscaled 的 UDP 被代理接走了`
          : `对端有公网候选 ${pubs.join('、')}，本机正在运行代理软件（${inp.proxyProcs.join('、')}），TUN 模式或 UDP 规则可能把 tailscaled 的流量接走`,
      advice: [LOCAL_FIX, '或在代理软件里手动加 PROCESS-NAME,tailscaled,DIRECT 与 IP-CIDR,100.64.0.0/10,DIRECT,no-resolve', ...twinAdvice],
      scope: 'local',
      ...twinPart,
      ...persistent,
      ...relayPart,
    };
  }

  if (wanOk) {
    return {
      verdict: 'unknown',
      title: '对端有公网候选但没打通',
      detail: `对端候选 ${pubs.join('、') || 'IPv6'}。本机已和 ${wanOk.name}（${wanOk.curAddr}）公网直连，本机侧能打洞，问题多半在对端的 NAT 网关或防火墙`,
      advice: [
        '对端是云主机：在云控制台给它的安全组加入站规则 UDP 41641，来源 0.0.0.0/0',
        '对端主机防火墙放行 tailscaled 的 UDP 入站；对端 tailscaled 最好固定端口 41641',
        '在对端跑 tailscale ping --c 10 <本机名>，从对端反向打洞',
        '对端在海外而本机去海外的 UDP 走代理时只能靠 DERP，本机侧可以用 stun_split.py 确认',
        ...twinAdvice,
      ],
      scope: 'peer',
      ...twinPart,
      ...persistent,
      ...relayPart,
    };
  }

  return {
    verdict: 'unknown',
    title: '对端有公网候选但没打通',
    detail: `对端候选 ${pubs.join('、') || 'IPv6'}，本机侧没发现代理接管，也还没有别的节点公网直连成功作对照`,
    advice: [
      '刚换过网络或重启过代理时候选可能是旧的，等 30 秒再点「优化」',
      '在本机跑工具包 tailnet 子技能的 stun_split.py，区分真对称 NAT 和多出口假象；本机正常就去查对端安全组和防火墙的 UDP 41641 入站',
      '路由器开 UPnP，或给 UDP 41641 做静态端口映射；两端任一端拿到映射，打洞几乎必成',
      '打不通时可在 tailnet 内找一台公网直连的桌面或服务器开启对端中继（UDP 41642）',
      ...twinAdvice,
    ],
    scope: 'local',
    ...twinPart,
    ...persistent,
    ...relayPart,
  };
}

export function diagnoseAll(inp: DiagnoseInput): (NetPeerPath & { diagnosis: NetDiagnosis })[] {
  return inp.peers.map((p) => ({ ...p, diagnosis: diagnosePeer(p, inp) }));
}
