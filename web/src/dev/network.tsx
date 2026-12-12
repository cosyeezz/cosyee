// 网络页调试：http://127.0.0.1:5273/?dev=network
// 用假数据渲染 NetworkTab：Windows 本机（绕开代理 TUN 已自动关闭）、手机走 DERP 并带两个中继候选。
// 应用代理区块：&proxy=ok（默认，自定义上游已连通、需重启浏览器）/ down（不可达、端口已变更）/ off（关闭）。
import { useState } from 'react';
import type { NetworkStatus, ProxySettings, ProxyStatus } from '@cosyee/shared';
import { NetworkTab } from '../ui/evolve/NetworkTab';
import '../styles/tokens.css';
import '../ui/kit/kit.css';
import '../ui/evolve/EvolvePanel.css';
import '../ui/files/files.css';

const base = {
  hostName: 'x', active: true, relay: 'volc-gz', peerRelay: '', lastHandshake: null, lastSeen: null,
  rxBytes: 0, txBytes: 0, keyExpiry: null, expired: false, relayRounds: 0,
};

const status: NetworkStatus = {
  available: true, cli: 'tailscale', at: Date.now(), watchedAt: Date.now() - 60_000, watching: true, optimizing: [],
  keepAlive: true, keepAliveSetting: true, proxyExits: [], proxyProcs: ['v2rayN', 'sing-box'],
  netcheck: { udp: true, ipv4: { ip: '183.16.10.9', port: 36340 }, mappingVariesByDestIP: false, portMapping: [], at: Date.now() },
  bypassAutoOff: { at: Date.now() - 600_000, reason: '开启绕开代理 TUN 时 UDP 探测失败' },
  self: {
    name: 'home-server', dns: 'home-server.ts.net', ip: '100.106.9.14', os: 'windows', version: '1.106.1-cosyee1.3.0',
    backendState: 'Running', addrs: ['183.16.10.9:36340', '192.168.3.3:41641'], derp: 'volc-gz', bypassTun: false,
  },
  peers: [
    { ...base, id: 'm', name: 'dane-mac', dns: 'dane-mac.ts.net', ip: '100.64.0.2', os: 'macOS', online: true, path: 'direct',
      curAddr: '183.15.4.230:41641', endpoints: ['183.15.4.230:41641'],
      diagnosis: { verdict: 'direct_wan', title: '已直连（公网）', detail: '', advice: [], scope: 'none' } },
    { ...base, id: 'h', name: 'hs-hn', dns: 'hs-hn.ts.net', ip: '100.88.1.5', os: 'linux', online: true, path: 'direct',
      curAddr: '47.110.20.31:41641', endpoints: ['47.110.20.31:41641'],
      diagnosis: { verdict: 'direct_wan', title: '已直连（公网）', detail: '', advice: [], scope: 'none' } },
    { ...base, id: 'p', name: 'cosyee-android', dns: 'cosyee-android.ts.net', ip: '100.104.35.4', os: 'android', online: true, path: 'derp',
      curAddr: '', endpoints: ['113.84.130.207:39981', '113.84.130.207:39939', '113.84.130.207:39943', '[240e:3b4::1]:41641'],
      probe: { kind: 'derp', via: 'volc-gz', latencyMs: 62, at: Date.now() - 30_000 },
      diagnosis: {
        verdict: 'peer_symmetric_nat', title: '对端处于对称 NAT', scope: 'peer',
        detail: '对端同一公网 IP 出现多个端口（蜂窝网常见），本机路由器也没有端口映射，两端都没有固定入口，打洞失败。',
        advice: ['在路由器开启 UPnP，或把 UDP 41641 转发到本机', '借一台公网直连节点当对端中继'],
        relayCandidates: [
          { id: 'm', name: 'dane-mac', ip: '100.64.0.2', curAddr: '183.15.4.230:41641', os: 'macOS', mode: 'managed',
            grantText: '{"src": ["autogroup:member"], "dst": ["100.64.0.2"], "app": {"tailscale.com/cap/relay": []}}' },
          { id: 'h', name: 'hs-hn', ip: '100.88.1.5', curAddr: '47.110.20.31:41641', os: 'linux', mode: 'manual',
            command: 'tailscale set --relay-server-port=41642', hint: '需放行入站 UDP 41642，且 Tailscale 版本 ≥ 1.86',
            grantText: '{"src": ["autogroup:member"], "dst": ["100.88.1.5"], "app": {"tailscale.com/cap/relay": []}}' },
        ],
      } },
  ],
};

const proxyCase = new URLSearchParams(location.search).get('proxy') ?? 'ok';
let proxySettings: ProxySettings = {
  mode: proxyCase === 'off' ? 'off' : proxyCase === 'down' ? 'system' : 'custom',
  customUrl: proxyCase === 'ok' ? 'socks5://127.0.0.1:10808' : '',
  gatewayPort: 17890, directCidrs: ['47.110.20.0/24', '203.0.113.8/32'], directDomains: ['.corp.example.com', 'gitlab.internal'],
  keepChinese: true, monitor: { enabled: true, intervalMs: 2000, etw: false }, kernel: { selected: null, subscriptions: [] },
};
const proxyStatus = (): ProxyStatus => ({
  mode: proxySettings.mode, gatewayRunning: true, gatewayPort: proxyCase === 'down' ? 51234 : 17890, portChanged: proxyCase === 'down',
  health: proxySettings.mode === 'off'
    ? { upstream: null, reachable: null, tcpCheckedAt: null, httpCheckedAt: null, httpOk: null }
    : proxyCase === 'down'
      ? { upstream: 'http://127.0.0.1:7890', reachable: false, error: 'connect ECONNREFUSED 127.0.0.1:7890', tcpCheckedAt: Date.now(), httpCheckedAt: null, httpOk: null }
      : { upstream: proxySettings.customUrl || 'socks5://127.0.0.1:10808', reachable: true, tcpCheckedAt: Date.now(), httpCheckedAt: Date.now(), httpOk: true },
  exit: proxyCase === 'ok' && proxySettings.mode !== 'off'
    ? { ip: '154.17.22.103', country: 'US', timezone: 'America/Los_Angeles', acceptLanguage: 'en-US,en', source: 'ipinfo.io', at: Date.now() - 120_000 }
    : null,
  chromeNeedsRestart: proxyCase === 'ok', directSockets: 7,
});

const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
  if (url.includes('/api/proxy/settings')) {
    if (init?.method === 'POST') {
      proxySettings = { ...proxySettings, ...(JSON.parse(String(init.body)) as Partial<ProxySettings>) };
      return json({ settings: proxySettings, status: proxyStatus() });
    }
    return json(proxySettings);
  }
  if (url.includes('/api/proxy/')) return json(proxyStatus());
  if (url.includes('/api/evolve/network')) return json(status);
  if (url.includes('/api/tailnet/relay')) return json({ ok: true, relayPort: 41642, grant: 'no_permission', grantText: status.peers[2]!.diagnosis.relayCandidates![0]!.grantText });
  if (url.includes('/api/tailnet/bypass-tun')) return json({ ok: true, bypassTun: true });
  return realFetch(input, init);
};

export default function NetworkDev() {
  const [msg, setMsg] = useState('');
  return (
    <div style={{ padding: 16, maxWidth: 760 }} className="cz-evolve-dev-network">
      <NetworkTab active kick={0} onNotice={setMsg} onFix={() => undefined} />
      {msg && <div style={{ marginTop: 12, fontSize: 12 }}>{msg}</div>}
    </div>
  );
}
