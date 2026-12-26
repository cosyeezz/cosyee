import { expect, it } from 'vitest';
import { nsenterArgs, serveNamespaceTunnel } from '../../../../engine-host/egress-guest.ts';
import { transportPair } from '../../vm/testkit.ts';
import { parseTunnelTarget, parseUpstream, validNetnsPath } from './protocol.js';

it('隧道目标只接受合法的命名空间编号，不允许附带地址', () => {
  expect(parseTunnelTarget({ namespaceId: 'ns-1_a' })).toEqual({ namespaceId: 'ns-1_a' });
  expect(parseTunnelTarget({ namespaceId: 'ns1', host: '127.0.0.1' })).toBeNull();
  expect(parseTunnelTarget([])).toBeNull();
  for (const namespaceId of ['', '../etc', 'a'.repeat(129), 1]) expect(parseTunnelTarget({ namespaceId })).toBeNull();
});

it('上游只允许回环地址、合法端口和绝对命名空间路径', () => {
  for (const port of [1, 7890, 65535]) expect(parseUpstream({ port })).toEqual({ host: '127.0.0.1', port });
  for (const port of [0, 65536, 1.5, '7890']) expect(parseUpstream({ port })).toBeNull();
  expect(parseUpstream({ host: '10.0.0.1', port: 7890 })).toBeNull();
  expect(parseUpstream({ port: 7890, extra: true })).toBeNull();
  for (const netns of ['/run/netns/ce-abc', '/proc/12/ns/net']) {
    expect(validNetnsPath(netns)).toBe(true);
    expect(parseUpstream({ port: 7890, netns })).toEqual({ host: '127.0.0.1', port: 7890, netns });
  }
  for (const netns of ['/run/netns/../etc', 'netns/ce-abc', '/run/netns/.', '/run/netns/..']) {
    expect(validNetnsPath(netns)).toBe(false);
    expect(parseUpstream({ port: 7890, netns })).toBeNull();
  }
  const argv = nsenterArgs({ netns: '/run/netns/ce-1', host: '127.0.0.1', port: 7890 });
  expect(argv.slice(0, 5)).toEqual(['--net=/run/netns/ce-1', '--', process.execPath, '-e', expect.any(String)]);
  expect(argv.slice(-2)).toEqual(['127.0.0.1', '7890']);
  expect(argv[4]!.length).toBeGreaterThan(100);
  expect(() => nsenterArgs({ host: '127.0.0.1', port: 7890 })).toThrowError(/netns/);
});

it('白名单配置非法时拒绝启动', () => {
  const pair = transportPair();
  try {
    expect(() => serveNamespaceTunnel(pair.server, {
      namespaces: { ns1: { host: '10.1.2.3' as '127.0.0.1', port: 7890 } },
    })).toThrowError(/白名单/);
    expect(() => serveNamespaceTunnel(pair.server, { namespaces: { 'bad id': { host: '127.0.0.1', port: 7890 } } }))
      .toThrowError(/白名单/);
    expect(() => serveNamespaceTunnel(pair.server, { namespaces: {}, maxStreams: 0 })).toThrowError(/并发/);
  } finally { pair.close(); }
});
