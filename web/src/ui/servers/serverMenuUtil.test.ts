import { describe, it, expect } from 'vitest';
import type { TailnetDevice } from '@cosyee/shared';
import { buildRows, groups, featsFor, linkLabel, matches } from './serverMenuUtil';

const device = (name: string, extra: Partial<TailnetDevice> = {}): TailnetDevice =>
  ({
    id: name,
    nodeId: name,
    name,
    hostName: name,
    dnsName: name + '.example.ts.net',
    online: true,
    addresses: [],
    ...extra,
  }) as TailnetDevice;
const a = device('work', { addresses: ['100.64.1.1'] });
const b = device('office', { addresses: ['100.64.2.1'], self: true });
const peer = { name: 'office', agent: 'office', url: 'http://100.64.2.1', online: true };
const rows = buildRows(
  [b, device('phone', { online: false }), a, device('nas')],
  [{ url: 'https://extra.test', id: 'extra', name: 'extra' }],
  [peer],
  a.addresses,
  peer.url,
  new Map(),
  true,
);
describe('服务器下拉', () => {
  it('按本机、Cosyee、其他设备分组排序，分开手动地址与离线设备', () => {
    const g = groups(rows);
    expect(g.online.map((x) => x.name)).toEqual(['work', 'office', 'nas']);
    expect(g.offline.map((x) => x.name)).toEqual(['phone']);
    expect(g.manual.map((x) => x.name)).toEqual(['extra']);
  });
  it('通过 IP、短名和完整 DNS 匹配，区分 A 与当前服务器', () => {
    expect(['100.64.2.1', 'office', 'OFFICE.example.ts.net.'].every((h) => matches(h, b, false))).toBe(true);
    expect(matches('office.unrelated.test', b, false)).toBe(false);
    expect(rows.filter((r) => r.selected).map((r) => r.name)).toEqual(['office']);
  });
  it('按机器及选中状态给出功能', () => {
    expect(rows.map(featsFor)).toEqual([['android'], [], ['remote'], [], []]);
    expect(featsFor({ ...rows[1], selected: false })).toEqual(['remote', 'android', 'send']);
  });
  it('映射链路且保留未知状态为空', () => {
    expect(['direct', 'derp', 'peer-relay', 'idle', 'unknown'].map(linkLabel)).toEqual([
      '直连',
      '中继',
      '中继',
      '空闲',
      '',
    ]);
  });
});
