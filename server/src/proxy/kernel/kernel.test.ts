import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { mihomoConfig, xrayConfig } from './config.js';
import { parseShareLink, parseSubscription, specToMihomo, specToXray } from './subscription.js';

const UUID = '11111111-2222-3333-4444-555555555555';
const VLESS_REALITY = `vless://${UUID}@example.com:443?encryption=none&security=reality&sni=www.apple.com&fp=chrome&pbk=PUBKEY&sid=ab12&type=tcp&flow=xtls-rprx-vision#%E9%A6%99%E6%B8%AF%2001`;
const VMESS = 'vmess://' + Buffer.from(JSON.stringify({ v: '2', ps: 'JP 01', add: 'jp.example.com', port: '8443', id: UUID, aid: '0', scy: 'auto', net: 'ws', host: 'cdn.example.com', path: '/ws', tls: 'tls', sni: 'cdn.example.com' })).toString('base64');
const TROJAN = 'trojan://p%40ss@tr.example.com:443?sni=tr.example.com&type=grpc&serviceName=svc#US';
const SS_SIP002 = 'ss://' + Buffer.from('aes-256-gcm:secret').toString('base64url') + '@1.2.3.4:8388#SS';
const SS_LEGACY = 'ss://' + Buffer.from('chacha20-ietf-poly1305:pw@[2001:db8::1]:8388').toString('base64') + '#v6';
const HY2 = 'hy2://hypass@hy.example.com:443?sni=hy.example.com&obfs=salamander&obfs-password=ob#HY2';

describe('share links', () => {
  it('vless reality', () => {
    const s = parseShareLink(VLESS_REALITY);
    expect(s).toMatchObject({ type: 'vless', name: '香港 01', server: 'example.com', port: 443, uuid: UUID, flow: 'xtls-rprx-vision', tls: true, reality: { publicKey: 'PUBKEY', shortId: 'ab12' } });
    const m = specToMihomo(s);
    expect(m).toMatchObject({ type: 'vless', tls: true, servername: 'www.apple.com', 'client-fingerprint': 'chrome', 'reality-opts': { 'public-key': 'PUBKEY', 'short-id': 'ab12' } });
    const x = specToXray(s)!;
    expect(x.protocol).toBe('vless');
    expect(x.streamSettings).toMatchObject({ network: 'tcp', security: 'reality', realitySettings: { serverName: 'www.apple.com', publicKey: 'PUBKEY', shortId: 'ab12' } });
  });

  it('vmess ws tls', () => {
    const s = parseShareLink(VMESS);
    expect(s).toMatchObject({ type: 'vmess', name: 'JP 01', server: 'jp.example.com', port: 8443, net: 'ws', host: 'cdn.example.com', path: '/ws', tls: true });
    expect(specToMihomo(s)).toMatchObject({ network: 'ws', 'ws-opts': { path: '/ws', headers: { Host: 'cdn.example.com' } }, servername: 'cdn.example.com' });
    expect(specToXray(s)!.streamSettings).toMatchObject({ network: 'ws', security: 'tls', wsSettings: { path: '/ws', host: 'cdn.example.com' } });
  });

  it('trojan grpc decodes password', () => {
    const s = parseShareLink(TROJAN);
    expect(s).toMatchObject({ type: 'trojan', password: 'p@ss', net: 'grpc', serviceName: 'svc', tls: true });
    expect(specToMihomo(s)).toMatchObject({ sni: 'tr.example.com', 'grpc-opts': { 'grpc-service-name': 'svc' } });
  });

  it('ss sip002 and legacy with ipv6', () => {
    expect(parseShareLink(SS_SIP002)).toMatchObject({ type: 'ss', cipher: 'aes-256-gcm', password: 'secret', server: '1.2.3.4', port: 8388 });
    expect(parseShareLink(SS_LEGACY)).toMatchObject({ cipher: 'chacha20-ietf-poly1305', password: 'pw', server: '2001:db8::1', name: 'v6' });
    expect(specToXray(parseShareLink(SS_SIP002))).toMatchObject({ protocol: 'shadowsocks', settings: { servers: [{ method: 'aes-256-gcm', password: 'secret' }] } });
  });

  it('hysteria2 is mihomo-only', () => {
    const s = parseShareLink(HY2);
    expect(specToMihomo(s)).toMatchObject({ type: 'hysteria2', password: 'hypass', obfs: 'salamander', 'obfs-password': 'ob' });
    expect(specToXray(s)).toBeNull();
  });

  it('rejects unknown scheme', () => {
    expect(() => parseShareLink('foo://x@y:1')).toThrow(/不支持的协议/);
  });
});

describe('parseSubscription', () => {
  it('base64 link list → xray, bad line reported not fatal', () => {
    const body = Buffer.from([VLESS_REALITY, VMESS, 'vless://@bad', TROJAN, SS_SIP002].join('\n')).toString('base64');
    const r = parseSubscription('s1', body);
    expect(r.detected).toBe('xray');
    expect(r.nodes.map((n) => n.name)).toEqual(['香港 01', 'JP 01', 'US', 'SS']);
    expect(r.errors).toHaveLength(1);
    expect(new Set(r.nodes.map((n) => n.id)).size).toBe(4);
  });

  it('links containing hy2 → mihomo', () => {
    const r = parseSubscription('s1', [VLESS_REALITY, HY2].join('\n'));
    expect(r.detected).toBe('mihomo');
    expect(r.nodes[1]!.xray).toBeNull();
  });

  it('clash yaml → mihomo, keeps raw proxy and converts xray-capable ones', () => {
    const yaml = `port: 7890\nproxies:\n  - {name: A, type: vmess, server: a.com, port: 443, uuid: ${UUID}, alterId: 0, cipher: auto, tls: true, network: ws, ws-opts: {path: /p, headers: {Host: h.com}}}\n  - {name: B, type: hysteria2, server: b.com, port: 443, password: x}\n  - {name: C, type: ss}\nproxy-groups: []\n`;
    const r = parseSubscription('s2', yaml);
    expect(r.detected).toBe('mihomo');
    expect(r.nodes).toHaveLength(2);
    expect(r.errors).toEqual(['C：缺少类型、地址或端口']);
    expect(r.nodes[0]!.mihomo).toMatchObject({ name: 'A', 'ws-opts': { path: '/p' } });
    expect(r.nodes[0]!.xray).toMatchObject({ protocol: 'vmess', streamSettings: { wsSettings: { path: '/p', host: 'h.com' } } });
    expect(r.nodes[1]!.xray).toBeNull();
  });

  it('xray json (single config and v2rayN array)', () => {
    const ob = { tag: 'proxy', protocol: 'vless', settings: { vnext: [{ address: 'x.com', port: 443, users: [{ id: UUID }] }] } };
    const single = parseSubscription('s3', JSON.stringify({ outbounds: [ob, { protocol: 'freedom', tag: 'direct' }] }));
    expect(single.detected).toBe('xray');
    expect(single.nodes).toHaveLength(1);
    expect(single.nodes[0]).toMatchObject({ name: 'proxy', server: 'x.com', port: 443, mihomo: null });
    expect(single.nodes[0]!.xray).not.toHaveProperty('tag');
    const arr = parseSubscription('s3', JSON.stringify([{ remarks: 'N1', outbounds: [ob] }, { remarks: 'N2', outbounds: [{ ...ob, settings: { vnext: [{ address: 'y.com', port: 1, users: [] }] } }] }]));
    expect(arr.nodes.map((n) => n.name)).toEqual(['N1', 'N2']);
  });

  it('empty / garbage', () => {
    expect(parseSubscription('s', '   ').errors).toEqual(['订阅内容为空']);
    expect(parseSubscription('s', 'hello world').errors[0]).toMatch(/没有识别出任何节点/);
  });
});

describe('kernel config', () => {
  const r = parseSubscription('s1', [VLESS_REALITY, VMESS].join('\n'));
  const ported = r.nodes.map((node, i) => ({ node, port: 20000 + i }));

  it('mihomo: one listener per node, no controller, no lan', () => {
    const cfg = parseYaml(mihomoConfig(ported)) as Record<string, any>;
    expect(cfg['allow-lan']).toBe(false);
    expect(cfg).not.toHaveProperty('external-controller');
    expect(cfg).not.toHaveProperty('tun');
    expect(cfg.proxies.map((p: any) => p.name)).toEqual(['p0', 'p1']);
    expect(cfg.listeners).toEqual([
      { name: 'in0', type: 'http', listen: '127.0.0.1', port: 20000, proxy: 'p0' },
      { name: 'in1', type: 'http', listen: '127.0.0.1', port: 20001, proxy: 'p1' },
    ]);
    expect(cfg.rules).toEqual(['MATCH,REJECT']);
  });

  it('xray: inbound i routes to outbound i, default blackhole', () => {
    const cfg = JSON.parse(xrayConfig(ported));
    expect(cfg.outbounds[0]).toEqual({ tag: 'block', protocol: 'blackhole' });
    expect(cfg.inbounds.map((i: any) => [i.tag, i.listen, i.port])).toEqual([['in-0', '127.0.0.1', 20000], ['in-1', '127.0.0.1', 20001]]);
    expect(cfg.routing.rules[1]).toEqual({ type: 'field', inboundTag: ['in-1'], outboundTag: 'out-1' });
    expect(cfg.outbounds[2]).toMatchObject({ tag: 'out-1', protocol: 'vmess' });
  });
});
