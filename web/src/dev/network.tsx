// 网络页调试：http://127.0.0.1:5273/?dev=network（&net=tailscale 切到 Tailscale 子页）
// Tailscale 子页用假数据渲染 NetworkTab：Windows 本机（绕开代理 TUN 已自动关闭）、手机走 DERP 并带两个中继候选。
// 代理子页：&proxy=ok（默认，自定义上游已连通、需重启浏览器）/ down（不可达、端口已变更）/ off（关闭，上次用自定义）
// / blocked（网关起不来，已阻断全部外网）
// / kernel（内置内核：两条订阅、节点延迟）/ kernel-new（还没有订阅，点「内置内核」先展开导入框）。
// 分流规则：&rules=ok（默认，三集已下载）/ empty（从未下载）/ updating（下载中）/ err（上次更新失败）。
// 虚拟机与网络窗口：&net=topology&topo=ok（默认）/ empty / many / loading / err / 404；
//   本机模式：missing / nowsl / restart / installing / partial / fault / native；
//   虚拟机模式：vm-running / vm-stopped / vm-starting / vm-installing / vm-fault / vm-missing。
// 右侧栏小节：&net=section&topo=<同上>，在 340px 宽容器里渲染 NetworkSection，点“打开”可打开独立窗口。
// 泄露监控：&leak=on（默认，有直连事件与上次自检结果）/ none（无事件、无自检）/ err（辅助进程起不来）。
import { useState } from 'react';
import type { NetworkStatus, ProxyKernelView, ProxyMonitorView, ProxyNodeView, ProxyRulesView, ProxySelfCheckResult, ProxySettings, ProxyStatus } from '@cosyee/shared';
import { NetworkTab } from '../ui/evolve/NetworkTab';
import { ProxySection } from '../ui/evolve/ProxySection';
import { NetworkPanel } from '../ui/network/NetworkPanel';
import { NetworkSection } from '../ui/network/NetworkSection';
import { Button, SegmentedControl } from '../ui/kit';
import { NET_TAB, NET_TAB_LABEL, type NetTab } from '../ui/evolve/model';
import { topologyFetch } from './topologyMock';
import '../styles/tokens.css';
import '../ui/kit/kit.css';
import '../ui/context/ContextPanel.css';
import '../ui/evolve/EvolvePanel.css';
import '../ui/evolve/EvolveTabs.css';
import '../ui/files/files.css';
import { ProxyLeakNotice } from '../ui/app/ProxyLeakNotice';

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
const isKernel = proxyCase === 'kernel';
let proxySettings: ProxySettings = {
  mode: proxyCase === 'off' || proxyCase === 'kernel-new' ? 'off' : proxyCase === 'down' || proxyCase === 'blocked' ? 'system' : isKernel ? 'kernel' : 'custom',
  ...(proxyCase === 'off' ? { lastMode: 'custom' as const } : {}),
  customUrl: proxyCase === 'ok' || proxyCase === 'off' ? 'socks5://127.0.0.1:10808' : '',
  directBackends: [],
  gatewayPort: 17890, directCidrs: ['47.110.20.0/24', '203.0.113.8/32'], directDomains: ['corp.example.com', 'gitlab.internal'],
  proxyDomains: ['openai.com'], blockDomains: ['doubleclick.net'],
  rules: { cnDomains: true, cnIp: true, ads: false, autoUpdate: true },
  browserLang: 'zh-CN', monitor: { enabled: true, intervalMs: 2000, etw: false },
  kernel: isKernel
    ? { selected: 'n2', subscriptions: [{ id: 's1', name: '星际机场', kind: 'auto', updatedAt: Date.now() - 3 * 3600_000 }, { id: 's2', name: '自建', kind: 'mihomo', updatedAt: Date.now() - 86400_000 }] }
    : { selected: null, subscriptions: [] },
};

const node = (id: string, subId: string, name: string, type: string, kernel: 'mihomo' | 'xray' | null, delayMs: number | null, delayError?: string): ProxyNodeView => ({
  id, subId, name, type, server: `${id}.example.net`, port: 443, kernel, localPort: kernel ? 50000 + Number(id.slice(1)) : null, delayMs,
  ...(delayError ? { delayError } : {}), ...(delayMs !== null || delayError ? { testedAt: Date.now() - 60_000 } : {}),
});
let kernelView: ProxyKernelView = {
  subscriptions: isKernel ? [
    { id: 's1', name: '星际机场', kind: 'auto', detected: 'xray', effective: 'xray', source: 'url', host: 'sub.stellar-example.com', updatedAt: Date.now() - 3 * 3600_000, nodeCount: 5, errors: ['第 7 行：ss 带 plugin 暂不支持', '第 9 行：不认识的协议 ssr://'], fetchedVia: '直连', lastError: '当前代理：订阅拉取失败（HTTP 503）' },
    { id: 's2', name: '自建', kind: 'mihomo', detected: 'mihomo', effective: 'mihomo', source: 'inline', host: null, updatedAt: Date.now() - 86400_000, nodeCount: 2, errors: [] },
  ] : [],
  nodes: isKernel ? [
    node('n1', 's1', '🇭🇰 香港 01 · IPLC', 'vless', 'xray', 86), node('n2', 's1', '🇯🇵 日本 东京 02', 'vless', 'xray', 142),
    node('n3', 's1', '🇺🇸 美国 洛杉矶 03 · 家宽 · 解锁 ChatGPT / Claude', 'vmess', 'xray', 412), node('n4', 's1', '🇸🇬 新加坡 04', 'trojan', 'xray', 1320),
    node('n5', 's1', '🇹🇼 台湾 05', 'ss', 'xray', null, '超时'), node('n6', 's2', 'LA-hy2', 'hysteria2', 'mihomo', 168), node('n7', 's2', 'tuic-test', 'tuic', 'mihomo', null),
  ] : [],
  selected: isKernel ? 'n2' : null,
  kernels: [
    { kind: 'mihomo', installed: isKernel, version: isKernel ? 'v1.19.35' : null, installing: false, running: isKernel, pid: isKernel ? 4120 : null },
    { kind: 'xray', installed: isKernel, version: isKernel ? 'v26.11.9' : null, installing: false, running: isKernel, pid: isKernel ? 4188 : null },
  ],
  storage: 'file', vaultLocked: false,
};
const proxyStatus = (): ProxyStatus => ({
  mode: proxySettings.mode, gatewayRunning: proxyCase !== 'blocked',
  ...(proxyCase === 'blocked' && proxySettings.mode !== 'off' ? { gatewayError: 'listen EADDRINUSE 127.0.0.1:17890' } : {}), gatewayPort: proxyCase === 'down' ? 51234 : 17890, portChanged: proxyCase === 'down',
  health: proxySettings.mode === 'off'
    ? { upstream: null, reachable: null, tcpCheckedAt: null, httpCheckedAt: null, httpOk: null }
    : proxyCase === 'down'
      ? { upstream: 'http://127.0.0.1:7890', reachable: false, error: 'connect ECONNREFUSED 127.0.0.1:7890', tcpCheckedAt: Date.now(), httpCheckedAt: null, httpOk: null }
      : { upstream: proxySettings.mode === 'kernel' ? 'http://127.0.0.1:50002' : proxySettings.customUrl || 'socks5://127.0.0.1:10808', reachable: true, tcpCheckedAt: Date.now(), httpCheckedAt: Date.now(), httpOk: true },
  exit: (proxyCase === 'ok' || isKernel || proxyCase === 'kernel-new') && proxySettings.mode !== 'off'
    ? { ip: '154.17.22.103', country: 'US', timezone: 'America/Los_Angeles', acceptLanguage: 'en-US,en', source: 'ipinfo.io', at: Date.now() - 120_000 }
    : null,
  chromeNeedsRestart: proxyCase === 'ok', directSockets: 7,
  readiness: proxySettings.mode === 'off' ? { state: 'off', since: 0 }
    : proxyCase === 'blocked' ? { state: 'failed', error: 'listen EADDRINUSE 127.0.0.1:17890', since: 0 }
      : proxyCase === 'down' ? { state: 'failed', error: 'connect ECONNREFUSED 127.0.0.1:7890', since: 0 }
        : { state: 'ready', since: 0 },
});

const leakCase = new URLSearchParams(location.search).get('leak') ?? 'on';
const leakEvents: ProxyMonitorView['events'] = leakCase === 'on'
  ? [
    { id: 'e1', pid: 18244, name: 'ssh.exe', chain: ['node.exe', 'claude.exe', 'bash.exe', 'ssh.exe'], remote: '140.82.112.4', remotePort: 22, state: 'ESTABLISHED', firstAt: Date.now() - 300_000, lastAt: Date.now() - 20_000, count: 14 },
    { id: 'e2', kind: 'acp', backend: 'codebuddy', cmd: 'node codebuddy.js --acp', pid: 9120, name: 'java.exe', chain: ['node.exe', 'codebuddy.exe', 'cmd.exe', 'gradlew.bat', 'java.exe'], remote: '2606:4700:4400::ac40:9b3a', remotePort: 443, state: 'SYN_SENT', firstAt: Date.now() - 900_000, lastAt: Date.now() - 840_000, count: 1 },
    { id: 'e3', pid: 7316, name: 'some-really-long-tool-name-from-npm-cache.exe', chain: ['node.exe', 'some-really-long-tool-name-from-npm-cache.exe'], remote: '104.16.23.35', remotePort: 443, host: 'registry.npmjs.org', hostSource: 'dns-cache', state: 'ESTABLISHED', firstAt: Date.now() - 3600_000, lastAt: Date.now() - 3500_000, count: 3 },
    { id: 'e4', kind: 'claude-main', cmd: 'claude', pid: 5520, name: 'curl.exe', chain: ['node.exe', 'claude.exe', 'bash.exe', 'curl.exe'], remote: '198.18.0.12', remotePort: 443, state: 'ESTABLISHED', firstAt: Date.now() - 120_000, lastAt: Date.now() - 60_000, count: 2 },
  ]
  : [];
if (leakEvents.length) leakEvents.push({ ...leakEvents[0]!, id: 'e5', handled: 'ignore', handledAt: Date.now() });
let monitorView: ProxyMonitorView = {
  enabled: true, running: leakCase !== 'err', method: 'poll', platform: 'win32', intervalMs: 2000,
  lastScanAt: Date.now() - 1500, scanMs: leakCase === 'err' ? null : 38, trackedPids: 41,
  ...(leakCase === 'err' ? { error: '辅助进程启动失败：powershell.exe 被组策略禁止' } : {}),
  events: leakEvents.filter((e) => !e.handled), recentCount: leakCase === 'on' ? 2 : 0,
};
const selfCheck: ProxySelfCheckResult = {
  at: Date.now() - 600_000, durationMs: 11_400, ok: false,
  items: [
    { id: 'gateway-exit', label: '服务端出口', status: 'pass', detail: '154.17.22.103（US），与上游出口一致' },
    { id: 'child-exit', label: '子进程出口', status: 'pass', detail: 'curl 经 HTTPS_PROXY 得到 154.17.22.103' },
    { id: 'chrome-exit', label: '浏览器出口', status: 'pass', detail: '154.17.22.103' },
    { id: 'webrtc', label: 'WebRTC', status: 'pass', detail: '没有 srflx 候选，未暴露真实公网 IP' },
    { id: 'chrome-args', label: '浏览器代理参数', status: 'warn', detail: '内置浏览器还在用旧设置，需重启内置浏览器生效' },
    { id: 'git-ssh', label: 'ssh 走代理', status: 'warn', detail: '找不到 Git 自带的 connect.exe，git@ 形式的 ssh 会直连' },
    { id: 'leaks', label: '泄露事件', status: 'fail', detail: '近 10 分钟 1 条：ssh.exe → 140.82.112.4:22' },
    { id: 'mail-exceptions', label: '用户例外', status: 'pass', detail: '没有邮件账户设为不走代理' },
    { id: 'claude-env', label: 'Claude 设置覆盖', status: 'skip', detail: '没有 ~/.claude/settings.json' },
  ],
};

const rulesCase = new URLSearchParams(location.search).get('rules') ?? 'ok';
const ruleSet = (id: ProxyRulesView['sets'][number]['id'], count: number): ProxyRulesView['sets'][number] => {
  const has = rulesCase !== 'empty' && rulesCase !== 'updating';
  return { id, enabled: proxySettings.rules[id], count: has ? count : 0, skipped: 0, version: has ? '202612132204' : null, updatedAt: has ? Date.now() - 5 * 3600_000 : null };
};
const rulesView = (): ProxyRulesView => ({
  sets: [ruleSet('cnDomains', 108607), ruleSet('cnIp', 5431), ruleSet('ads', 213157)],
  autoUpdate: proxySettings.rules.autoUpdate,
  updating: rulesCase === 'updating',
  lastCheckAt: rulesCase === 'empty' || rulesCase === 'updating' ? null : Date.now() - 5 * 3600_000,
  ...(rulesCase === 'err' ? { lastError: '经网关下载失败：上游不可达（ECONNREFUSED 127.0.0.1:10808）' } : {}),
  ...(rulesCase === 'ok' || rulesCase === 'err' ? { via: '网关' } : {}),
});

const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  const topo = topologyFetch(url, init);
  if (topo) return topo;
  const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
  if (url.includes('/api/proxy/settings')) {
    if (init?.method === 'POST') {
      const prev = proxySettings;
      proxySettings = { ...proxySettings, ...(JSON.parse(String(init.body)) as Partial<ProxySettings>) };
      if (proxySettings.mode !== 'off') proxySettings.lastMode = proxySettings.mode;
      const s = proxySettings;
      monitorView = { ...monitorView, events: monitorView.events.filter((e) => !(e.host && s.directDomains.includes(e.host)) && !s.directCidrs.some((c) => c.split('/')[0] === e.remote)) };
      return json({ settings: proxySettings, status: proxyStatus(), restartRequired: prev.mode !== proxySettings.mode });
    }
    return json(proxySettings);
  }
  if (url.includes('/api/proxy/rules')) {
    if (init?.method === 'POST') await new Promise((r) => setTimeout(r, 900));
    return json(rulesView());
  }
  const kv = (patch: Partial<ProxyKernelView>) => { kernelView = { ...kernelView, ...patch }; return json(kernelView); };
  if (url.includes('/api/proxy/kernel')) return init?.method === 'POST' ? kv({ kernels: kernelView.kernels.map((k) => ({ ...k, installing: true })) }) : json(kernelView);
  if (url.includes('/api/proxy/nodes/select')) {
    const id = (JSON.parse(String(init?.body)) as { id: string }).id;
    proxySettings = { ...proxySettings, kernel: { ...proxySettings.kernel, selected: id } };
    return kv({ selected: id });
  }
  if (url.includes('/api/proxy/nodes/test')) {
    await new Promise((r) => setTimeout(r, 600));
    return kv({ nodes: kernelView.nodes.map((n) => (n.kernel ? { ...n, delayMs: 60 + Math.round(Math.random() * 900), testedAt: Date.now() } : n)) });
  }
  const subM = /\/api\/proxy\/subscriptions(?:\/([^/]+))?/.exec(url);
  if (subM) {
    await new Promise((r) => setTimeout(r, 500));
    const id = subM[1];
    if (!id) {
      const n = kernelView.subscriptions.length + 1;
      const sub = { id: `s${n}9`, name: '新订阅', kind: 'auto' as const, detected: 'xray' as const, effective: 'xray' as const, source: 'url' as const, host: 'new.example.com', updatedAt: Date.now(), nodeCount: 2, errors: [], fetchedVia: '系统代理' };
      proxySettings = { ...proxySettings, kernel: { selected: proxySettings.kernel.selected ?? `x${n}1`, subscriptions: [...proxySettings.kernel.subscriptions, { id: sub.id, name: sub.name, kind: 'auto', updatedAt: sub.updatedAt }] } };
      return kv({
        subscriptions: [...kernelView.subscriptions, sub],
        nodes: [...kernelView.nodes, node(`x${n}1`, sub.id, '🇩🇪 德国 01', 'vless', 'xray', null), node(`x${n}2`, sub.id, '🇬🇧 英国 02', 'vless', 'xray', null)],
        selected: kernelView.selected ?? `x${n}1`,
        kernels: kernelView.kernels.map((k) => (k.kind === 'xray' ? { ...k, installed: true, running: true, version: 'v26.11.9' } : k)),
      });
    }
    if (init?.method === 'DELETE') return kv({ subscriptions: kernelView.subscriptions.filter((s) => s.id !== id), nodes: kernelView.nodes.filter((x) => x.subId !== id) });
    if (init?.method === 'PATCH') {
      const kind = (JSON.parse(String(init.body)) as { kind: 'auto' | 'mihomo' | 'xray' }).kind;
      return kv({ subscriptions: kernelView.subscriptions.map((s) => (s.id === id ? { ...s, kind, effective: kind === 'auto' ? s.detected : kind } : s)) });
    }
    return kv({ subscriptions: kernelView.subscriptions.map((s) => (s.id === id ? { ...s, updatedAt: Date.now(), lastError: undefined, fetchedVia: '当前代理' } : s)) });
  }
  if (url.includes('/api/proxy/monitor/handle') && init?.method === 'POST') {
    const { id, action } = JSON.parse(String(init.body));
    const event = leakEvents.find((e) => e.id === id);
    if (event) {
      event.handled = action;
      event.handledAt = Date.now();
    }
    monitorView.events = monitorView.events.filter((e) => !e.handled);
    monitorView.recentCount = monitorView.events.filter((e) => e.lastAt >= Date.now() - 600_000).length;
    return json(monitorView);
  }
  if (url.includes('/api/proxy/monitor/clear')) { monitorView = { ...monitorView, events: [], recentCount: 0 }; return json(monitorView); }
  if (url.includes('/api/proxy/monitor')) return json({ ...monitorView, enabled: proxySettings.monitor.enabled, running: proxySettings.monitor.enabled && proxySettings.mode !== 'off' && leakCase !== 'err' });
  if (url.includes('/api/proxy/selfcheck')) {
    if (init?.method === 'POST') { await new Promise((r) => setTimeout(r, 1200)); return json({ ...selfCheck, at: Date.now() }); }
    return json(leakCase === 'on' ? selfCheck : null);
  }
  if (url.includes('/api/proxy/')) return json(proxyStatus());
  if (url.includes('/api/evolve/network')) return json(status);
  if (url.includes('/api/tailnet/relay')) return json({ ok: true, relayPort: 41642, grant: 'no_permission', grantText: status.peers[2]!.diagnosis.relayCandidates![0]!.grantText });
  if (url.includes('/api/tailnet/bypass-tun')) return json({ ok: true, bypassTun: true });
  return realFetch(input, init);
};

function TopologyPreview() {
  const [open, setOpen] = useState(true);
  return (
    <div style={{ padding: 16 }}>
      <Button size="sm" onClick={() => setOpen(true)}>重新打开</Button>
      {open && <NetworkPanel onClose={() => setOpen(false)} />}
    </div>
  );
}

function SectionPreview() {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ width: 340, padding: 12, background: 'var(--bg-sidebar)', minHeight: '100dvh' }}>
      <div className="cz-ctx__fgroup cz-ctx__fgroup--global" role="group" aria-label="全局设置">
        <p className="cz-ctx__fgroup-label" aria-hidden="true">全局设置</p>
        <div className="cz-ctx__prefs">
          <NetworkSection onOpen={() => setOpen(true)} />
        </div>
      </div>
      {open && <NetworkPanel onClose={() => setOpen(false)} />}
    </div>
  );
}

export default function NetworkDev() {
  const net = new URLSearchParams(location.search).get('net');
  if (net === 'topology') return <TopologyPreview />;
  if (net === 'section') return <SectionPreview />;
  return <Sections />;
}

function Sections() {
  const [msg, setMsg] = useState('');
  const [tab, setTab] = useState<NetTab>(() => NET_TAB.find((t) => t === new URLSearchParams(location.search).get('net')) ?? 'proxy');
  return (
    <div style={{ padding: 16, maxWidth: 760 }} className="cz-evolve-dev-network">
      <div className="cz-evolve-subbar">
        <SegmentedControl size="sm" aria-label="网络子页" value={tab} onChange={setTab} items={NET_TAB.map((t) => ({ value: t, label: NET_TAB_LABEL[t] }))} />
      </div>
      {tab === 'proxy'
        ? <ProxySection active kick={0} onNotice={setMsg} onOptimize={(t) => setMsg(`优化：${t.split('\n')[0]}`)} />
        : <NetworkTab active kick={0} onNotice={setMsg} onFix={() => undefined} />}
      {msg && <div style={{ marginTop: 12, fontSize: 12 }}>{msg}</div>}
      {tab === 'proxy' && <ProxyLeakNotice onOptimize={(t) => setMsg(`AI：${t.split('\n')[0]}`)} onOpen={() => setMsg('查看代理页')} onNotice={setMsg} />}
    </div>
  );
}
