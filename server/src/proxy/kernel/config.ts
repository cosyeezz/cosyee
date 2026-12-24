// 内核配置生成：每个节点一个 127.0.0.1 本地 HTTP 入站，入站直接绑定该节点（两个内核统一），网关按所选节点选端口。
// 不开 TUN、不监听局域网、mihomo 不开 external-controller；DNS 用 DoH。
import { stringify as toYaml } from 'yaml';
import { withReality, type KernelNode } from '../../egress/subscription.js';

export const DEFAULT_DOH = ['https://1.1.1.1/dns-query', 'https://1.0.0.1/dns-query'];

export interface PortedNode {
  node: KernelNode;
  port: number;
}

export function mihomoConfig(nodes: PortedNode[], doh: string[] = DEFAULT_DOH): string {
  const proxies = nodes.map(({ node }, i) => ({ ...withReality(node.mihomo ?? {}), name: `p${i}` }));
  const listeners = nodes.map(({ port }, i) => ({ name: `in${i}`, type: 'http', listen: '127.0.0.1', port, proxy: `p${i}` }));
  const cfg = {
    'allow-lan': false,
    'bind-address': '127.0.0.1',
    mode: 'rule',
    'log-level': 'warning',
    ipv6: true,
    'unified-delay': true,
    'geo-auto-update': false,
    profile: { 'store-selected': false, 'store-fake-ip': false },
    dns: {
      enable: true,
      ipv6: true,
      'enhanced-mode': 'redir-host',
      nameserver: doh,
      'proxy-server-nameserver': doh,
    },
    proxies,
    listeners,
    // 入站都绑定了节点，规则只兜底：未绑定流量一律拒绝
    rules: ['MATCH,REJECT'],
  };
  return toYaml(cfg, { lineWidth: 0 });
}

export function xrayConfig(nodes: PortedNode[], doh: string[] = DEFAULT_DOH): string {
  const inbounds = nodes.map(({ port }, i) => ({ tag: `in-${i}`, listen: '127.0.0.1', port, protocol: 'http', settings: {} }));
  const outbounds = [
    // 第一个 outbound 是默认出口：未匹配路由的流量直接丢弃
    { tag: 'block', protocol: 'blackhole' },
    ...nodes.map(({ node }, i) => ({ ...node.xray, tag: `out-${i}` })),
  ];
  const cfg = {
    log: { loglevel: 'warning' },
    dns: { servers: doh },
    inbounds,
    outbounds,
    routing: {
      domainStrategy: 'AsIs',
      rules: nodes.map((_, i) => ({ type: 'field', inboundTag: [`in-${i}`], outboundTag: `out-${i}` })),
    },
  };
  return JSON.stringify(cfg);
}
