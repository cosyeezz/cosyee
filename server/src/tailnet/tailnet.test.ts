import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { NetPeerPath, NetSelfInfo } from '@cosyee/shared';
import { addRelayGrant, removeRelayGrant } from './api.js';
import { NetworkProbe } from './bypassWatch.js';
import { parseNetcheckJson, parseNetcheckText, parsePing, type PingResult } from './cli.js';
import { addrClass, diagnosePeer, machineLanIps, publicIps, stripPort, type DiagnoseInput } from './diagnose.js';
import { buildPaths, matchProxyProcs, pathKind, type Collected } from './paths.js';
import { KEEPALIVE_MS, NetworkService, keepAliveEligible, normalizeExits } from './watch.js';

const self: NetSelfInfo = {
  name: 'mbp', dns: 'mbp.tail.ts.net', ip: '100.64.0.1', os: 'macOS', version: '1.102.3', backendState: 'Running',
  addrs: ['113.88.1.2:41641', '192.168.31.20:41641'], derp: 'volc-gz',
};

function peer(o: Partial<NetPeerPath> & { id: string }): NetPeerPath {
  return {
    name: o.id, dns: `${o.id}.tail.ts.net`, hostName: o.id, os: 'linux', ip: `100.64.1.${o.id.length}`,
    online: true, active: true, path: 'derp', curAddr: '', relay: 'volc-gz', peerRelay: '',
    lastHandshake: null, lastSeen: null, rxBytes: 0, txBytes: 0, keyExpiry: null, expired: false,
    endpoints: [], relayRounds: 0, ...o,
  };
}

const inp = (peers: NetPeerPath[], extra: Partial<DiagnoseInput> = {}): DiagnoseInput => ({
  self, peers, proxyExits: [], proxyProcs: [], now: Date.parse('2026-12-02T00:00:00Z'), ...extra,
});

describe('parsePing', () => {
  it('直连 / DERP / 对端中继 / 超时', () => {
    expect(parsePing('pong from a (100.64.0.2) via DERP(volc-gz) in 40ms\npong from a (100.64.0.2) via 183.15.4.230:41641 in 12ms\n'))
      .toMatchObject({ kind: 'direct', via: '183.15.4.230:41641', latencyMs: 12 });
    expect(parsePing('pong from a (100.64.0.2) via DERP(volc-gz) in 1.5s\ndirect connection not established'))
      .toMatchObject({ kind: 'derp', via: 'volc-gz', latencyMs: 1500 });
    expect(parsePing('pong from a (100.64.0.2) via peer-relay(192.168.3.3:41642:vni:7) in 800µs'))
      .toMatchObject({ kind: 'peer-relay', via: '192.168.3.3:41642:vni:7', latencyMs: 0.8 });
    expect(parsePing('timeout waiting for pong\n')).toMatchObject({ kind: 'timeout', via: '', latencyMs: null });
  });
});

describe('地址分类', () => {
  it('addrClass / stripPort / publicIps / machineLanIps', () => {
    expect(addrClass('192.168.3.3:41641')).toBe('private');
    expect(addrClass('100.100.1.1:1')).toBe('cgnat');
    expect(addrClass('183.15.4.230:54499')).toBe('public');
    expect(addrClass('[2408:8456::1]:41641')).toBe('v6-public');
    expect(addrClass('[fe80::1]:41641')).toBe('v6');
    expect(addrClass('-')).toBe('skip');
    expect(stripPort('[::1]:5')).toBe('::1');
    expect(stripPort('1.2.3.4:5')).toBe('1.2.3.4');
    expect(publicIps(['1.2.3.4:1', '1.2.3.4:2', '10.0.0.2:1'])).toEqual(['1.2.3.4']);
    expect(machineLanIps(['172.17.0.1:1', '192.168.3.3:1', '1.2.3.4:1'])).toEqual(['192.168.3.3']);
  });
});

describe('diagnosePeer', () => {
  // 真实场景：home-server 公网直连；cosyee-desktop 与它同一台物理机，候选是同一公网出口 / 代理出口
  const home = peer({ id: 'home-server', path: 'direct', curAddr: '183.15.4.230:41641', endpoints: ['183.15.4.230:41641', '192.168.3.3:41641'] });

  it('同公网出口另一节点直连 → same_exit，并认出是同一台机器', () => {
    const desk = peer({ id: 'cosyee-desktop-3q5541l', endpoints: ['183.15.4.230:54499', '192.168.3.3:54499'] });
    const d = diagnosePeer(desk, inp([home, desk]));
    expect(d.verdict).toBe('same_exit');
    expect(d.scope).toBe('peer');
    expect(d.sameMachine).toBe('home-server');
  });

  it('候选是登记的代理出口 → proxy_exit', () => {
    const desk = peer({ id: 'cosyee-desktop-3q5541l', endpoints: ['192.255.136.61:30001'] });
    const d = diagnosePeer(desk, inp([home, desk], { proxyExits: ['192.255.136.61'] }));
    expect(d.verdict).toBe('proxy_exit');
    expect(d.title).toBe('对端候选只有代理出口');
  });

  it('同机另一实例从别的公网出口直连 → twin_exit（真实数据：候选只有美国代理出口）', () => {
    const desk = peer({ id: 'cosyee-desktop-3q5541l', endpoints: ['192.255.136.61:25635', '172.18.0.1:52479', '192.168.3.3:52479'] });
    const d = diagnosePeer(desk, inp([home, desk]));
    expect(d).toMatchObject({ verdict: 'twin_exit', scope: 'peer', sameMachine: 'home-server' });
    expect(d.detail).toContain('192.255.136.61');
    // 登记成代理出口后优先判 proxy_exit
    expect(diagnosePeer(desk, inp([home, desk], { proxyExits: ['192.255.136.61'] })).verdict).toBe('proxy_exit');
  });

  it('离线、key 过期、直连、对端中继、闲置', () => {
    expect(diagnosePeer(peer({ id: 'a', online: false }), inp([])).verdict).toBe('offline');
    expect(diagnosePeer(peer({ id: 'hs-hn', expired: true }), inp([])).verdict).toBe('key_expired');
    expect(diagnosePeer(peer({ id: 'b', keyExpiry: '2026-01-01T00:00:00Z' }), inp([])).verdict).toBe('key_expired');
    expect(diagnosePeer(peer({ id: 'c', path: 'direct', curAddr: '192.168.3.3:41641' }), inp([])).verdict).toBe('direct_lan');
    expect(diagnosePeer(home, inp([])).verdict).toBe('direct_wan');
    expect(diagnosePeer(peer({ id: 'd', path: 'peer-relay', peerRelay: 'x' }), inp([])).verdict).toBe('peer_relay');
    const e = peer({ id: 'e', path: 'idle' });
    expect(diagnosePeer(e, inp([])).verdict).toBe('idle');
    expect(diagnosePeer(e, inp([])).title).toBe('闲置未测');
    expect(diagnosePeer(e, inp([], { optimizing: ['e'] })).title).toBe('闲置 · 探测中…');
    const nowMs = Date.parse('2026-12-02T00:00:00Z');
    const eWithLast = diagnosePeer(
      peer({ id: 'e', path: 'idle', lastProbe: { path: 'direct', endpoint: '183.15.4.230:41641', at: nowMs - 15 * 60_000 } }),
      inp([]),
    );
    expect(eWithLast.verdict).toBe('idle');
    expect(eWithLast.title).toBe('闲置 · 上次直连（15 分钟前）');
    expect(eWithLast.detail).toContain('183.15.4.230:41641');
  });

  it('内网候选和本机相同 → duplicate；.1 网桥不算', () => {
    expect(diagnosePeer(peer({ id: 'f', endpoints: ['192.168.31.20:5'] }), inp([])).verdict).toBe('duplicate');
    const g = peer({ id: 'g', endpoints: ['192.168.31.1:5'] });
    expect(diagnosePeer(g, inp([])).verdict).toBe('no_public');
  });

  it('本机侧：本机候选是代理出口或在跑代理 → local；否则 unknown 也是 local；持续中继标记', () => {
    const h = peer({ id: 'h', endpoints: ['8.8.4.4:1'], relayRounds: 3 });
    const a = diagnosePeer(h, inp([], { proxyExits: ['113.88.1.2'] }));
    expect(a).toMatchObject({ verdict: 'local_udp_proxied', scope: 'local', persistent: true });
    expect(diagnosePeer(h, inp([], { proxyProcs: ['verge-mihomo'] })).verdict).toBe('local_udp_proxied');
    expect(diagnosePeer({ ...h, relayRounds: 0 }, inp([]))).toMatchObject({ verdict: 'unknown', scope: 'local' });
    expect(diagnosePeer({ ...h, relayRounds: 0 }, inp([])).persistent).toBeUndefined();
  });

  it('兜底：本机已和别的节点公网直连时问题算对端', () => {
    const h = peer({ id: 'h', endpoints: ['118.1.1.1:41641'] });
    const ok = peer({ id: 'okk', path: 'direct', curAddr: '183.15.12.58:49267' });
    expect(diagnosePeer(h, inp([h, ok]))).toMatchObject({ verdict: 'unknown', scope: 'peer' });
    expect(diagnosePeer(h, inp([h, ok])).advice[0]).toContain('安全组');
    expect(diagnosePeer(h, inp([h, ok], { proxyProcs: ['sing-box', 'v2rayn', 'xray'] })).verdict).toBe('unknown');
    // 只有局域网直连不算对照
    const lan = peer({ id: 'lan', path: 'direct', curAddr: '192.168.31.5:41641' });
    expect(diagnosePeer(h, inp([h, lan])).scope).toBe('local');
  });

  it('手机同一公网 IP 出现多个端口时判为对端对称 NAT，并排除 Android 中继候选', () => {
    const phone = peer({
      id: 'cosyee-android', os: 'android',
      endpoints: ['113.84.130.207:39981', '113.84.130.207:39939', '113.84.130.207:39943', '113.84.130.207:39941',
        '113.84.130.207:39903', '10.7.159.51:49711'],
    });
    const relay = peer({ id: 'hs-hn', path: 'direct', curAddr: '118.145.116.112:41641' });
    const mobile = peer({ id: 'another-android', os: 'Android', path: 'direct', curAddr: '118.1.1.1:41641' });
    const d = diagnosePeer(phone, inp([phone, relay, mobile], {
      self: { ...self, os: 'windows', version: '1.106.1-cosyee1.2.1', bypassTun: true,
        addrs: ['183.16.10.9:33878', '172.18.0.1:41641', '192.168.3.3:41641'] },
      proxyProcs: ['sing-box', 'v2rayn', 'xray'],
      netcheck: { udp: true, ipv4: { ip: '183.16.10.9', port: 33878 }, portMapping: [], at: 0 },
    }));
    expect(d.verdict).toBe('peer_symmetric_nat');
    expect(d.detail).toContain('本机没有端口映射');
    expect(d.advice.join(' ')).toContain('升级');
    expect(d.relayCandidates).toEqual([expect.objectContaining({
      name: 'hs-hn', mode: 'manual', command: 'tailscale set --relay-server-port=41642',
    })]);
    expect(diagnosePeer(phone, inp([phone, relay, mobile], { managedPeerIps: new Set([relay.ip, mobile.ip]) }))
      .relayCandidates).toEqual([expect.objectContaining({ name: 'hs-hn', mode: 'managed' })]);
    expect(diagnosePeer({ ...phone, endpoints: ['113.84.130.207:39981', '113.84.130.207:39981'] }, inp([relay])).verdict)
      .toBe('unknown');
  });

  it('近 1 小时切换 3 次以上判直连不稳定，当前直连也一样', () => {
    const h = peer({ id: 'h', path: 'direct', curAddr: '118.1.1.1:41641', flips: 3 });
    expect(diagnosePeer(h, inp([h]))).toMatchObject({ verdict: 'unstable', scope: 'peer' });
    expect(diagnosePeer({ ...h, flips: 2 }, inp([h])).verdict).toBe('direct_wan');
  });
});

describe('netcheck', () => {
  it('解析文本、JSON、无映射与未知状态', () => {
    const expected = { udp: true, ipv4: { ip: '183.16.10.9', port: 33878 }, mappingVariesByDestIP: false, portMapping: ['UPnP', 'PCP'], at: 42 };
    expect(parseNetcheckText('Report:\r\n * UDP: true\r\n * IPv4: yes, 183.16.10.9:33878\r\n * MappingVariesByDestIP: false\r\n * PortMapping: UPnP, PCP', 42)).toEqual(expected);
    expect(parseNetcheckJson('# Warning\n{"UDP":true,"GlobalV4":"183.16.10.9:33878","MappingVariesByDestIP":false,"UPnP":true,"PCP":true}', 42)).toEqual(expected);
    expect(parseNetcheckJson('{"UDP":false,"MappingVariesByDestIP":null,"GlobalV4":""}', 42))
      .toEqual({ udp: false, portMapping: [], at: 42 });
    expect(parseNetcheckText(' * UDP: false\n * IPv4: no\n * PortMapping:', 42))
      .toEqual({ udp: false, portMapping: [], at: 42 });
  });
});

describe('HuJSON 中继 grant', () => {
  const ip = '100.64.1.2';
  it('忽略注释和嵌套键，保留 CRLF、行内注释与原有规则，增删幂等', () => {
    const policy = '// { 说明\r\n{"hosts": {"grants": ["dummy"]}, /* "grants": [ */\r\n "grants": [/* keep */ {"src":["group:other"],"dst":["100.64.1.2"],"app":{"tailscale.com/cap/relay":[]}},],\r\n}';
    const added = addRelayGrant(policy, ip);
    expect(added.status).toBe('added');
    expect(added.policy).toContain('// cosyee-relay\r\n/* keep */');
    expect(addRelayGrant(added.policy, ip)).toEqual({ policy: added.policy, status: 'exists' });
    const second = addRelayGrant(added.policy, '100.64.1.3').policy;
    expect(removeRelayGrant(removeRelayGrant(second, ip).policy, '100.64.1.3').policy).toBe(policy);
    expect(removeRelayGrant(policy, ip)).toEqual({ policy, status: 'removed' });
  });

  it('无 grants 时新建，已有手写的多行规则时原样返回', () => {
    const added = addRelayGrant('/* keep */ {}', ip);
    expect(addRelayGrant(added.policy, ip).status).toBe('exists');
    expect(removeRelayGrant(added.policy, ip).policy).toContain('/* keep */');
    const policy = '{"grants":[{\n"src":["autogroup:member"],\n"dst":["100.64.1.2"],\n"app":{"tailscale.com/cap/relay":[]}}]}';
    expect(addRelayGrant(policy, ip)).toEqual({ policy, status: 'exists' });
    expect(removeRelayGrant(policy, ip).policy).toBe(policy);
  });
});

describe('paths', () => {
  it('pathKind 与 buildPaths：合并 netmap 候选、零时间置空、在线优先排序', () => {
    expect(pathKind({ ID: 'x', Online: false } as never)).toBe('offline');
    expect(pathKind({ ID: 'x', Online: true, CurAddr: '1.2.3.4:1' } as never)).toBe('direct');
    expect(pathKind({ ID: 'x', Online: true, PeerRelay: 'r' } as never)).toBe('peer-relay');
    expect(pathKind({ ID: 'x', Online: true, Active: true } as never)).toBe('derp');
    expect(pathKind({ ID: 'x', Online: true } as never)).toBe('idle');
    const c = buildPaths(
      {
        BackendState: 'Running', Version: '1.102.3',
        Self: { ID: 's', DNSName: 'mbp.tail.ts.net.', HostName: 'MBP', TailscaleIPs: ['100.64.0.1'], Addrs: ['1.1.1.1:1'], Relay: 'volc-gz' },
        Peer: {
          k1: { ID: 'p1', DNSName: 'zeta.tail.ts.net.', Online: true, CurAddr: '1.2.3.4:1', LastSeen: '0001-01-01T00:00:00Z' },
          k2: { ID: 'p2', DNSName: 'alpha.tail.ts.net.', Online: false, KeyExpiry: '2027-01-01T00:00:00Z' },
        },
      } as never,
      { SelfNode: { Endpoints: ['1.1.1.1:1', '2.2.2.2:1'] }, Peers: [{ StableID: 'p1', Endpoints: ['1.2.3.4:1'] }, { StableID: 'p2' }] } as never,
    );
    expect(c.self).toMatchObject({ name: 'mbp', dns: 'mbp.tail.ts.net', addrs: ['1.1.1.1:1', '2.2.2.2:1'], derp: 'volc-gz' });
    expect(c.peers.map((p) => p.id)).toEqual(['p1', 'p2']);
    expect(c.peers[0]).toMatchObject({ name: 'zeta', path: 'direct', endpoints: ['1.2.3.4:1'], lastSeen: null });
    expect(c.peers[1]).toMatchObject({ path: 'offline', endpoints: [], keyExpiry: '2027-01-01T00:00:00Z' });
  });

  it('matchProxyProcs 认路径和 .exe', () => {
    expect(matchProxyProcs(['/Applications/Clash Verge.app/Contents/MacOS/verge-mihomo', 'C:\\x\\sing-box.exe', 'zsh'])).toEqual(['sing-box', 'verge-mihomo']);
  });
});

describe('NetworkService', () => {
  let tmp: string;
  let now: number;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-tailnet-'));
    now = Date.parse('2026-12-02T00:00:00Z');
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const make = (c: () => Collected, ping: (ip: string) => PingResult, procs: string[] = []) => {
    const pinged: string[] = [];
    const svc = new NetworkService({
      dataHome: tmp, skillPath: '/x/tailnet/SKILL.md', now: () => now,
      collect: async () => c(),
      ping: async (ip) => { pinged.push(ip); return ping(ip); },
      proxyProcs: async () => procs,
      netcheck: async () => null, networkKey: () => '',
    });
    return { svc, pinged };
  };
  const derp: PingResult = { kind: 'derp', via: 'volc-gz', latencyMs: 40, tail: '' };

  it('自动关闭后 UDP 恢复，换网尝试恢复开启；手动关闭落盘并禁止自动重开', async () => {
    let network = 'wifi-1';
    let enabled = true;
    const changes: boolean[] = [];
    const opts = {
      networkKey: () => network, readBypassTun: () => enabled,
      netcheck: async () => parseNetcheckText(!enabled || network === 'wifi-2'
        ? 'UDP: true\nIPv4: yes, 183.16.10.9:33878' : 'UDP: false', now),
      applyBypassTun: async (next: boolean) => { changes.push(next); enabled = next; },
    };
    const version = '1.106.1-cosyee1.3.0';
    let probe = new NetworkProbe(tmp, () => now, opts);
    expect((await probe.observe(version)).bypassTun).toBe(true);
    expect(changes).toEqual([]);
    expect(await probe.observe(version, true)).toMatchObject({
      netcheck: { udp: true }, bypassTun: false, bypassAutoOff: { at: now, reason: expect.stringContaining('UDP') },
    });
    probe = new NetworkProbe(tmp, () => now, opts);
    await probe.observe(version, true);
    expect(changes).toEqual([false]);
    network = 'wifi-2';
    expect(await probe.observe(version, true)).toMatchObject({ bypassTun: true, bypassAutoOff: null });
    expect(changes).toEqual([false, true]);
    await probe.setManual(false, () => opts.applyBypassTun(false));
    network = 'wifi-3';
    probe = new NetworkProbe(tmp, () => now, opts);
    expect(await probe.observe(version, true)).toMatchObject({ bypassTun: false, bypassAutoOff: null });
    expect(changes).toEqual([false, true, false]);
  });

  it('关闭后仍无 IPv4 映射则重新开启，同一网络失败时只试一次', async () => {
    let enabled = true;
    let calls = 0;
    const changes: boolean[] = [];
    const probe = new NetworkProbe(tmp, () => now, {
      networkKey: () => 'wifi', readBypassTun: () => enabled,
      netcheck: async () => { calls++; return parseNetcheckText('UDP: true\nIPv4: no', now); },
      applyBypassTun: async (next) => { changes.push(next); enabled = next; },
    });
    const version = '1.106.1-cosyee1.3.0';
    expect(await probe.observe(version, true)).toMatchObject({ bypassTun: true, bypassAutoOff: null });
    expect(changes).toEqual([false, true]);
    await probe.observe(version, true);
    expect(calls).toBe(2);
    now += 5 * 60_000;
    await probe.observe(version, true);
    expect(calls).toBe(3);
    expect(changes).toEqual([false, true]);
  });

  it('normalizeExits 校验、去重、排序', () => {
    expect(normalizeExits([' 9.9.9.9', '1.1.1.1', '9.9.9.9'])).toEqual(['1.1.1.1', '9.9.9.9']);
    expect(() => normalizeExits(['300.1.1.1'])).toThrow('不是 IPv4');
    expect(() => normalizeExits('1.1.1.1')).toThrow();
  });

  it('设置持久化，文件被外部改动时重新读', () => {
    const { svc } = make(() => ({ self, peers: [] }), () => derp);
    svc.setProxyExits(['192.255.136.61']);
    const file = path.join(tmp, 'tailnet', 'network.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ proxyExits: ['192.255.136.61'], keepAlive: true });
    fs.writeFileSync(file, JSON.stringify({ proxyExits: ['1.1.1.1'] }));
    expect(svc.proxyExits).toEqual(['1.1.1.1']);
    svc.setKeepAlive(false);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ proxyExits: ['1.1.1.1'], keepAlive: false });
    expect(() => svc.setKeepAlive('no')).toThrow('布尔');
  });

  it('保活：只 ping 在线、未过期的非手机节点，--c 1', () => {
    expect(keepAliveEligible(peer({ id: 'a' }), now)).toBe(true);
    expect(keepAliveEligible(peer({ id: 'a', os: 'android' }), now)).toBe(false);
    expect(keepAliveEligible(peer({ id: 'a', os: 'iOS' }), now)).toBe(false);
    expect(keepAliveEligible(peer({ id: 'a', online: false }), now)).toBe(false);
    expect(keepAliveEligible(peer({ id: 'a', keyExpiry: '2026-11-01T00:00:00Z' }), now)).toBe(false);
  });

  it('保活：记录路径切换，超时不算，1 小时后清出窗口；开关随 start/stop 与设置', async () => {
    const counts: number[] = [];
    let res: PingResult = { kind: 'direct', via: '118.1.1.1:41641', latencyMs: 9, tail: '' };
    const svc = new NetworkService({
      dataHome: tmp, skillPath: '/x', now: () => now,
      collect: async () => ({ self, peers: [peer({ id: 'h', ip: '100.64.1.9', path: 'direct', curAddr: '118.1.1.1:41641' }), peer({ id: 'ph', os: 'android' })] }),
      ping: async (_ip, c) => { counts.push(c); return res; },
      proxyProcs: async () => [],
      netcheck: async () => null, networkKey: () => '',
    });
    const seq: PingResult['kind'][] = ['direct', 'derp', 'timeout', 'direct', 'derp'];
    for (const k of seq) {
      res = { ...res, kind: k, via: k === 'direct' ? '118.1.1.1:41641' : k === 'derp' ? 'volc-gz' : '' };
      await svc.keepAliveTick();
      now += KEEPALIVE_MS;
    }
    expect(counts).toEqual([1, 1, 1, 1, 1]);
    let h = (await svc.status()).peers.find((p) => p.id === 'h')!;
    expect(h.flips).toBe(3);
    expect(h.pathSince).toBe(now - KEEPALIVE_MS);
    expect(h.diagnosis.verdict).toBe('unstable');
    now += 61 * 60_000;
    h = (await svc.status()).peers.find((p) => p.id === 'h')!;
    expect(h.flips).toBe(0);

    expect((await svc.status()).keepAlive).toBe(false);
    svc.start();
    expect((await svc.status())).toMatchObject({ keepAlive: true, keepAliveSetting: true });
    svc.setKeepAlive(false);
    expect((await svc.status())).toMatchObject({ keepAlive: false, keepAliveSetting: false });
    svc.setKeepAlive(true);
    expect((await svc.status()).keepAlive).toBe(true);
    svc.stop();
    expect((await svc.status()).keepAlive).toBe(false);
  });

  it('巡检：探测 DERP 与 idle 节点（跳过离线/过期/直连/无 IP），连续 3 轮中继标持续中继，直连后清零', async () => {
    let path_: NetPeerPath['path'] = 'derp';
    const peers = () => [
      peer({ id: 'r', ip: '100.64.1.9', path: path_, endpoints: ['8.8.4.4:1'] }),
      peer({ id: 'idle1', ip: '100.64.1.6', path: 'idle' }),
      peer({ id: 'exp', ip: '100.64.1.5', path: 'idle', expired: true }),
      peer({ id: 'noip', ip: '', path: 'idle' }),
      peer({ id: 'ok', ip: '100.64.1.8', path: 'direct', curAddr: '1.2.3.4:1' }),
      peer({ id: 'old', ip: '100.64.1.7', online: false }),
    ];
    let res = derp;
    const { svc, pinged } = make(() => ({ self, peers: peers() }), (ip) =>
      ip === '100.64.1.6' ? { kind: 'direct', via: '5.6.7.8:41641', latencyMs: 11, tail: '' } : res,
    );
    for (let i = 0; i < 3; i++) await svc.tick();
    expect(pinged.filter((ip) => ip === '100.64.1.9')).toHaveLength(3);
    expect(pinged.filter((ip) => ip === '100.64.1.6')).toHaveLength(3);
    expect(pinged).not.toContain('100.64.1.5');
    expect(pinged).not.toContain('100.64.1.8');
    expect(pinged).not.toContain('100.64.1.7');
    let st = await svc.status();
    const r = st.peers.find((p) => p.id === 'r')!;
    expect(r.relayRounds).toBe(3);
    expect(r.diagnosis.persistent).toBe(true);
    expect(st.peers.find((p) => p.id === 'idle1')).toMatchObject({ path: 'direct', curAddr: '5.6.7.8:41641' });
    expect(st.watchedAt).toBe(now);
    res = { kind: 'direct', via: '8.8.4.4:1', latencyMs: 9, tail: '' };
    await svc.tick();
    st = await svc.status();
    expect(st.peers.find((p) => p.id === 'r')!.relayRounds).toBe(0);
    path_ = 'direct';
    const before = pinged.length;
    await svc.tick();
    // 只再探测 idle1，不再探测已直连的 r
    expect(pinged.slice(before)).toEqual(['100.64.1.6']);
  });

  it('status() 对无新鲜结果的 idle 节点后台触发探测，不阻塞返回，单飞 + 最小间隔去重', async () => {
    const peers = [peer({ id: 'idle1', ip: '100.64.1.1', path: 'idle' })];
    let resolvePing!: (r: PingResult) => void;
    let rejectNext = false;
    const pinged: string[] = [];
    const svc = new NetworkService({
      dataHome: tmp, skillPath: '/x/tailnet/SKILL.md', now: () => now,
      collect: async () => ({ self, peers }),
      ping: async (ip) => {
        pinged.push(ip);
        if (rejectNext) throw new Error('ping failed');
        return new Promise<PingResult>((r) => { resolvePing = r; });
      },
      proxyProcs: async () => [],
      netcheck: async () => null, networkKey: () => '',
    });

    // 首次 status 立即返回，且后台探测已启动
    const st1 = await svc.status();
    expect(pinged).toEqual(['100.64.1.1']);
    expect(st1.optimizing).toEqual(['idle1']);
    expect(st1.peers[0]).toMatchObject({ path: 'idle', diagnosis: { title: '闲置 · 探测中…' } });

    // 探测进行中再次 status：单飞去重，不重复 ping
    await svc.status();
    expect(pinged).toEqual(['100.64.1.1']);

    // 后台探测完成后：status 用新鲜结果覆盖，不再触发后台探测
    resolvePing({ kind: 'direct', via: '5.6.7.8:41641', latencyMs: 12, tail: '' });
    await Promise.resolve();
    await Promise.resolve();
    const st2 = await svc.status();
    expect(st2.optimizing).toEqual([]);
    expect(st2.peers[0]).toMatchObject({ path: 'direct', curAddr: '5.6.7.8:41641' });
    expect(pinged).toEqual(['100.64.1.1']);

    // 超过 10 分钟后再次触发，若失败则在 2 分钟最小间隔内不重复触发
    now += 11 * 60_000;
    rejectNext = true;
    await svc.status();
    await Promise.resolve();
    await Promise.resolve();
    expect(pinged).toHaveLength(2);

    now += 60_000; // 仅过 1 分钟：被最小间隔拦截
    await svc.status();
    expect(pinged).toHaveLength(2);

    now += 60_000; // 满 2 分钟：允许再次触发
    await svc.status();
    expect(pinged).toHaveLength(3);
  });

  it('探测结果持久化到 probes.json，重启后加载；10 分钟内覆盖 idle，超过 10 分钟作为 lastProbe', async () => {
    const peers = [peer({ id: 'idle1', ip: '100.64.1.1', path: 'idle' })];
    const t0 = now;
    const { svc: svc1 } = make(() => ({ self, peers }), () => ({ kind: 'direct', via: '5.6.7.8:41641', latencyMs: 18, tail: '' }));
    await svc1.tick();
    const probesFile = path.join(tmp, 'tailnet', 'probes.json');
    expect(JSON.parse(fs.readFileSync(probesFile, 'utf8'))).toMatchObject({
      idle1: { path: 'direct', endpoint: '5.6.7.8:41641', at: t0 },
    });

    // 重启（新建实例），5 分钟后：仍在 10 分钟内，直接覆盖路径且不触发后台探测
    now = t0 + 5 * 60_000;
    const { svc: svc2, pinged: pinged2 } = make(() => ({ self, peers }), () => derp);
    const stFresh = await svc2.status();
    expect(stFresh.peers[0]).toMatchObject({
      path: 'direct',
      curAddr: '5.6.7.8:41641',
      lastProbe: { path: 'direct', endpoint: '5.6.7.8:41641', at: t0 },
    });
    expect(pinged2).toEqual([]);

    // 重启（新建实例），15 分钟后：超过 10 分钟，不再覆盖 path，但带 lastProbe 且诊断显示上次直连
    now = t0 + 15 * 60_000;
    const { svc: svc3 } = make(() => ({ self, peers }), () => derp);
    const stStale = await svc3.status();
    expect(stStale.peers[0]).toMatchObject({
      path: 'idle',
      lastProbe: { path: 'direct', endpoint: '5.6.7.8:41641', at: t0 },
      diagnosis: { verdict: 'idle', title: '闲置 · 上次直连（15 分钟前）' },
    });
    expect(stStale.peers[0]!.diagnosis.detail).toContain('5.6.7.8:41641');
  });

  it('optimize：不传 peer 时探测所有在线未直连未过期的节点；闲置节点用探测结果覆盖路径', async () => {
    const peers = [
      peer({ id: 'idle1', ip: '100.64.1.1', path: 'idle' }),
      peer({ id: 'exp', ip: '100.64.1.2', expired: true }),
      peer({ id: 'dir', ip: '100.64.1.3', path: 'direct', curAddr: '1.2.3.4:1' }),
      peer({ id: 'off', ip: '100.64.1.4', online: false }),
    ];
    const { svc, pinged } = make(() => ({ self, peers }), () => ({ kind: 'direct', via: '5.6.7.8:41641', latencyMs: 20, tail: '' }));
    const st = await svc.optimize();
    expect(pinged).toEqual(['100.64.1.1']);
    expect(st.peers.find((p) => p.id === 'idle1')).toMatchObject({ path: 'direct', curAddr: '5.6.7.8:41641', probe: { kind: 'direct' } });
    await expect(svc.optimize('nope')).rejects.toThrow('找不到节点');
    await svc.optimize('exp');
    expect(pinged).toEqual(['100.64.1.1', '100.64.1.2']);
    now += 11 * 60_000;
    expect((await svc.status()).peers.find((p) => p.id === 'idle1')!.path).toBe('idle');
  });

  it('采集失败时 available=false 带原因；fixPrompt 带本机结论和技能路径', async () => {
    const bad = new NetworkService({ dataHome: tmp, skillPath: '/x', collect: async () => { throw new Error('本机 Tailscale 没有登录'); } });
    expect(await bad.status()).toMatchObject({ available: false, reason: '本机 Tailscale 没有登录', peers: [] });
    await expect(bad.fixPrompt()).rejects.toThrow('没有登录');

    const { svc } = make(() => ({ self, peers: [peer({ id: 'far', endpoints: ['8.8.4.4:1'] })] }), () => derp, ['verge-mihomo']);
    const { text } = await svc.fixPrompt();
    expect(text).toContain('/x/tailnet/SKILL.md');
    expect(text).toContain('far（100.64.1.3）：本机 UDP 可能被代理接管');
    expect(text).toContain('检测到的代理进程：verge-mihomo');
    expect(text).toContain('先备份');
  });
});
