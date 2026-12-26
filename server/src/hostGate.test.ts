import { DIRECT_NAMESPACE_ID } from '@cosyee/shared';
import { expect, it } from 'vitest';
import { createRouteResolver } from './accounts/route.js';
import type { EgressBindings } from './engine/contract.js';
import { routeBindings } from './engine/host/virtualPlacement.js';
import { createBrowserGate, createCanRun, createHostGate } from './hostGate.js';

const live = (bound: Record<string, string>) => ({
  namespaceOf: (ref: { type: string }) => bound[ref.type] ?? null,
  info: () => ({ mode: 'proxy', state: 'ok' }), onChange: () => () => {},
}) as unknown as EgressBindings;
const fixed = (id: string | null, reason?: string) => ({
  namespaceOf: () => id, info: () => ({ mode: 'proxy', state: 'blocked', ...(reason && { reason }) }), onChange: () => () => {},
}) as unknown as EgressBindings;

it('没有绑定信息时不限制', () => {
  expect(createHostGate(undefined)('claude', 'a')).toBeUndefined();
  expect(createCanRun(undefined)('claude', 'a')).toBe(true);
  expect(createBrowserGate(undefined)('default')).toBeUndefined();
});

it('RouteResolver 位置路由：已选本机的放行，未选位置的拒绝并说明请先选择运行位置；改位置后立即生效', () => {
  const places: Record<string, 'host' | 'vm' | null> = { claude: 'host', pi: 'host', codex: null };
  const route = createRouteResolver({ placeOf: ref => places[ref.type] ?? null, bindings: live({}) });
  const bindings = routeBindings(route);
  const gate = createHostGate(bindings);
  const canRun = createCanRun(bindings);
  expect(gate('claude', 'a')).toBeUndefined();
  expect(gate('pi', 'a')).toBeUndefined();
  expect(gate('codex', 'a')).toContain('请先选择运行位置');
  expect([canRun('claude', 'a'), canRun('codex', 'a')]).toEqual([true, false]);
  places.codex = 'host';
  expect(gate('codex', 'a')).toBeUndefined();
  expect(canRun('codex', 'a')).toBe(true);
});

it('虚拟机运行：本机不联网，但账号可以运行；放在本机的照常', () => {
  expect(createHostGate(fixed('node1'))('codex', 'a')).toBe('这个账号在虚拟机里运行，不能从本机联网');
  expect(createCanRun(fixed('node1'))('codex', 'a')).toBe(true);
  expect(createHostGate(fixed(null))('dsh', 'a')).toBeUndefined();
});

it('引擎打不开或没选网络：两边都不能用，原因照抄引擎给的', () => {
  const blocked = fixed('', '另一个 Cosyee 正在使用这台虚拟机');
  expect(createHostGate(blocked)('claude', 'a')).toBe('另一个 Cosyee 正在使用这台虚拟机');
  expect(createCanRun(blocked)('claude', 'a')).toBe(false);
});

it('读取绑定抛错时拒绝，不会当成可以从本机联网', () => {
  const broken = { namespaceOf() { throw new Error('private'); }, info() { throw new Error('private'); }, onChange: () => () => {} } as unknown as EgressBindings;
  expect(createHostGate(broken)('claude', 'a')).toBe('读不出这个账号的网络设置，已拒绝从本机联网');
  expect(createCanRun(broken)('claude', 'a')).toBe(false);
  expect(createBrowserGate(broken as never)('p1')).toBe('读不出这个浏览器身份的网络设置，已拒绝打开');
});

it('浏览器身份：没绑能打开，虚拟机直连和节点都不走本机；网络配置读不出时全部拒绝', () => {
  const bound: Record<string, string> = { p1: 'node1', p2: DIRECT_NAMESPACE_ID };
  const egress = { namespaceOf: (id: string) => bound[id] ?? null };
  const gate = createBrowserGate(egress);
  expect(gate('default')).toBeUndefined();
  expect(gate('p1')).toContain('不能从本机打开');
  expect(gate('p2')).toContain('不能从本机打开');
  expect(createBrowserGate(egress, '网络配置已损坏')('default')).toBe('网络配置已损坏');
});
