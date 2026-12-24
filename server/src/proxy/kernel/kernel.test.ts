import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { mihomoConfig, xrayConfig } from './config.js';
import { parseSubscription } from '../../egress/subscription.js';

const UUID = '11111111-2222-3333-4444-555555555555';
const VLESS_REALITY = `vless://${UUID}@example.com:443?encryption=none&security=reality&sni=www.apple.com&fp=chrome&pbk=PUBKEY&sid=ab12&type=tcp&flow=xtls-rprx-vision#%E9%A6%99%E6%B8%AF%2001`;
const VMESS = 'vmess://' + Buffer.from(JSON.stringify({ v: '2', ps: 'JP 01', add: 'jp.example.com', port: '8443', id: UUID, aid: '0', scy: 'auto', net: 'ws', host: 'cdn.example.com', path: '/ws', tls: 'tls', sni: 'cdn.example.com' })).toString('base64');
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
    expect(cfg.proxies[0]['reality-opts']).toMatchObject({ 'public-key': 'PUBKEY', 'support-x25519mlkem768': true });
  });

  it('xray: inbound i routes to outbound i, default blackhole', () => {
    const cfg = JSON.parse(xrayConfig(ported));
    expect(cfg.outbounds[0]).toEqual({ tag: 'block', protocol: 'blackhole' });
    expect(cfg.inbounds.map((i: any) => [i.tag, i.listen, i.port])).toEqual([['in-0', '127.0.0.1', 20000], ['in-1', '127.0.0.1', 20001]]);
    expect(cfg.routing.rules[1]).toEqual({ type: 'field', inboundTag: ['in-1'], outboundTag: 'out-1' });
    expect(cfg.outbounds[2]).toMatchObject({ tag: 'out-1', protocol: 'vmess' });
  });
});
