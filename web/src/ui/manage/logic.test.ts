import { describe, expect, it } from 'vitest';
import type { AccountCapabilities, Route, TopologyNode } from '@cosyee/shared';
import { ACCOUNT_KIND_CONTINUITY, ACCOUNT_KINDS } from '@cosyee/shared';
import {
  effectiveRoute,
  kindTitle,
  layoutMap,
  methodsForPlace,
  moveLocalDefaultBlockReason,
  needsRelogin,
  parseProgressRatio,
  relocateContinuityText,
  reloginUnavailableReason,
  routeLabel,
  sameRoute,
  type MapAccountItem,
} from './logic';

const HOST: Route = { place: 'host' };
const VM_DIRECT: Route = { place: 'vm', via: 'direct' };
const VM_UNSET: Route = { place: 'vm', via: 'unset' };
const via = (nodeId: string): Route => ({ place: 'vm', via: 'node', nodeId });

const nodes: TopologyNode[] = [
  { id: 'n1', name: '东京', protocol: 'vless', source: 'manual', state: 'ok', latencyMs: 60 },
  { id: 'n2', name: '洛杉矶', protocol: 'trojan', source: 'manual', state: 'ok', latencyMs: 140 },
];

const mapItem = (id: string, route: Route): MapAccountItem => ({ id, kind: 'claude', title: id, route });

describe('线路与位置工具', () => {
  it('routeLabel 同时写明运行位置和网络方式，包括 unset 与已删节点', () => {
    expect([HOST, VM_DIRECT, VM_UNSET, via('n1'), via('gone')].map((r) => routeLabel(r, nodes))).toEqual([
      '本机',
      '虚拟机 · 直连',
      '虚拟机 · 未选网络',
      '虚拟机 · 东京',
      '虚拟机 · 节点已删除',
    ]);
  });

  it('effectiveRoute 在 route 缺失时按 place 兜底（vm -> unset，host -> host）', () => {
    expect(effectiveRoute({ place: 'vm', route: null })).toEqual({ place: 'vm', via: 'unset' });
    expect(effectiveRoute({ place: 'host', route: null })).toEqual({ place: 'host' });
    expect(effectiveRoute({ place: 'vm', route: via('n1') })).toEqual(via('n1'));
  });

  it('只有本机与虚拟机互换才要重新登录', () => {
    expect(needsRelogin(HOST, VM_DIRECT)).toBe(true);
    expect(needsRelogin(via('n1'), HOST)).toBe(true);
    expect(needsRelogin(VM_DIRECT, via('n1'))).toBe(false);
    expect(needsRelogin(via('n1'), via('n2'))).toBe(false);
  });

  it('sameRoute 精确比较位置、连接方式和节点 ID', () => {
    expect(sameRoute(via('n1'), via('n1'))).toBe(true);
    expect(sameRoute(via('n1'), via('n2'))).toBe(false);
    expect(sameRoute(VM_DIRECT, via('n1'))).toBe(false);
    expect(sameRoute(VM_DIRECT, VM_UNSET)).toBe(false);
    expect(sameRoute(HOST, VM_DIRECT)).toBe(false);
  });

  it('layoutMap 把同一出口的账号排在一起，unset 单独归类', () => {
    const m = layoutMap([
      mapItem('a', via('n1')),
      mapItem('b', HOST),
      mapItem('c', via('n1')),
      mapItem('d', VM_DIRECT),
      mapItem('e', VM_UNSET),
    ], nodes);
    expect(m.accounts.map((r) => r.account.id)).toEqual(['b', 'd', 'a', 'c', 'e']);
    expect(m.places.map((p) => [p.label, p.ids])).toEqual([
      ['本机', ['b']],
      ['虚拟机', ['d', 'a', 'c', 'e']],
    ]);
    expect(m.exits.map((e) => [e.label, e.ids])).toEqual([
      ['本机网络', ['b', 'd']],
      ['东京', ['a', 'c']],
      ['未选网络', ['e']],
    ]);
  });
});

describe('能力与换位置说明', () => {
  const sampleCap: AccountCapabilities = {
    kind: 'claude',
    family: 'claude',
    places: ['host', 'vm'],
    canMoveLocalDefault: false,
    loginMethods: [
      { id: 'oauth', label: '浏览器登录', places: ['host', 'vm'], fields: [] },
      { id: 'importLocal', label: '本机导入', places: ['host'], fields: [] },
    ],
    needsAuthCode: false,
    supportsQuota: true,
    supportsRelogin: false,
    supportsTest: true,
    supportsModels: false,
    actions: [],
  };

  it('methodsForPlace 按位置过滤登录方式', () => {
    expect(methodsForPlace(sampleCap, 'host').map((m) => m.id)).toEqual(['oauth', 'importLocal']);
    expect(methodsForPlace(sampleCap, 'vm').map((m) => m.id)).toEqual(['oauth']);
    expect(methodsForPlace(undefined, 'host')).toEqual([]);
  });

  it('moveLocalDefaultBlockReason 与 reloginUnavailableReason 按能力返回明确说明', () => {
    expect(moveLocalDefaultBlockReason({ id: 'default', place: 'host', capabilities: sampleCap }, 'vm')).toBeTruthy();
    expect(moveLocalDefaultBlockReason({ id: 'other', place: 'host', capabilities: sampleCap }, 'vm')).toBeNull();
    expect(reloginUnavailableReason(sampleCap)).toBeTruthy();
    expect(reloginUnavailableReason({ ...sampleCap, supportsRelogin: true })).toBeNull();
  });

  it('relocateContinuityText 依据 ACCOUNT_KIND_CONTINUITY 区分 native 与 notes', () => {
    const nativeKind = ACCOUNT_KINDS.find((k) => ACCOUNT_KIND_CONTINUITY[k] === 'native')!;
    const notesKind = ACCOUNT_KINDS.find((k) => ACCOUNT_KIND_CONTINUITY[k] === 'notes')!;
    expect(relocateContinuityText(nativeKind)).toContain('直接接着聊');
    expect(relocateContinuityText(notesKind)).toContain('整理好的说明');
  });

  it('kindTitle 覆盖全部 8 种账号类型且 parseProgressRatio 正确解析百分比', () => {
    for (const k of ACCOUNT_KINDS) {
      expect(kindTitle(k).length).toBeGreaterThan(0);
    }
    expect(parseProgressRatio('正在安装 48%')).toBeCloseTo(0.48);
    expect(parseProgressRatio('完成 100%')).toBe(1);
    expect(parseProgressRatio('等待授权')).toBeUndefined();
    expect(parseProgressRatio(null)).toBeUndefined();
  });
});
