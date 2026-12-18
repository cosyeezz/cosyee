import { describe, expect, it, vi } from 'vitest';
import type { TopologyChange, TopologyMemberInfo } from '@cosyee/shared';
import { EngineFault } from '../engine/contract.js';
import { plan, type Imports } from './changes.js';
import type { Configuration } from './store.js';
import type { NodeEntry } from './nodes.js';

function proxyNode(id: string, server = '203.0.113.10'): NodeEntry {
  return {
    id, name: '节点' + id, source: 'manual',
    proxy: { type: 'socks5', server, port: 1080, username: 'u', password: 'pw-' + id },
  };
}

function config(overrides: Partial<Configuration> = {}): Configuration {
  return {
    version: 1,
    nodes: [proxyNode('n1'), proxyNode('n2', '203.0.113.20')],
    namespaces: [
      { id: 'ns1', name: '出口一', nodeId: 'n1' },
      { id: 'ns2', name: '出口二', nodeId: 'n2' },
    ],
    subscriptions: [],
    bindings: [],
    ...overrides,
  };
}

function member(id: string, type = 'claude', extra: Partial<TopologyMemberInfo> = {}): TopologyMemberInfo {
  return {
    member: { kind: 'account', type, accountId: id }, label: id, groupLabel: type,
    namespaceId: null, active: 0, ...extra,
  };
}

function linkedPair(ids = ['a1', 'a2']) {
  const first = member(ids[0]);
  const second = member(ids[1], 'kiro-cli');
  first.linked = [second.member];
  second.linked = [first.member];
  return [first, second];
}

const noImports = (): Imports => ({ legacy: [], fetch: (async () => { throw new Error('不应联网'); }) as unknown as typeof fetch });

async function faultOf(fn: () => Promise<unknown> | unknown) {
  try {
    await fn();
  } catch (e) {
    expect(e).toBeInstanceOf(EngineFault);
    return e as EngineFault;
  }
  throw new Error('预期失败但没有抛出');
}

const yaml = (rows: string) => 'proxies:\n' + rows;
const nodeLine = (name: string, server: string, port = 1080, password = 'pw') =>
  `  - {name: ${name}, type: socks5, server: ${server}, port: ${port}, username: u, password: ${password}}\n`;

describe('拓扑变更规划 plan', () => {
  it('绑定成员时带上共用登录态的成员，并标记 linked', async () => {
    const [a1, a2] = linkedPair();
    const { next, moves, blocked } = await plan(config(), [
      { op: 'bind', member: a1.member, namespaceId: 'ns1' },
    ], [a1, a2], noImports());
    expect(blocked).toBeUndefined();
    expect(next.bindings).toEqual(expect.arrayContaining([
      { kind: 'account', type: 'claude', accountId: 'a1', namespaceId: 'ns1' },
      { kind: 'account', type: 'kiro-cli', accountId: 'a2', namespaceId: 'ns1' },
    ]));
    expect(next.bindings).toHaveLength(2);
    expect(moves).toEqual([
      { member: a1.member, label: 'a1', from: null, to: 'ns1', linked: false },
      { member: a2.member, label: 'a2', from: null, to: 'ns1', linked: true },
    ]);

    const before = config({ bindings: next.bindings });
    const removed = await plan(before, [{ op: 'bind', member: a2.member, namespaceId: null }], [a1, a2], noImports());
    expect(removed.next.bindings).toEqual([]);
    expect(removed.moves).toEqual([
      { member: a1.member, label: 'a1', from: 'ns1', to: null, linked: true },
      { member: a2.member, label: 'a2', from: 'ns1', to: null, linked: false },
    ]);
  });

  it('共用登录态成员被拆到不同出口，或有锁定成员时标记 blocked', async () => {
    const [a1, a2] = linkedPair();
    const split = config({ bindings: [{ kind: 'account', type: 'claude', accountId: 'a1', namespaceId: 'ns1' }] });
    const splitResult = await plan(split, [{ op: 'namespace.rename', id: 'ns1', name: '改名' }], [a1, a2], noImports());
    expect(splitResult.blocked).toBe('共用登录态的成员必须使用同一出口');

    const locked = { ...member('b1'), locked: '本机不支持虚拟机' };
    const lockedResult = await plan(config(), [
      { op: 'bind', member: locked.member, namespaceId: 'ns1' },
    ], [locked], noImports());
    expect(lockedResult.blocked).toBe('本机不支持虚拟机');
    expect(lockedResult.next.bindings).toEqual([
      { kind: 'account', type: 'claude', accountId: 'b1', namespaceId: 'ns1' },
    ]);
  });

  it('Namespace 新建、改名、换节点、删除时会移出成员', async () => {
    const before = config({
      bindings: [
        { kind: 'account', type: 'claude', accountId: 'a1', namespaceId: 'ns1' },
        { kind: 'browser', profileId: 'p1', namespaceId: 'ns2' },
      ],
    });
    const a1 = member('a1');
    const p1: TopologyMemberInfo = { member: { kind: 'browser', profileId: 'p1' }, label: '浏览器', groupLabel: '浏览器', namespaceId: 'ns2', active: 0 };
    const { next, moves } = await plan(before, [
      { op: 'namespace.create', id: 'ns3', name: '新出口', nodeId: 'n1' },
      { op: 'namespace.rename', id: 'ns1', name: '改名' },
      { op: 'namespace.node', id: 'ns2', nodeId: 'n1' },
      { op: 'namespace.remove', id: 'ns1' },
    ], [a1, p1], noImports());
    expect(next.namespaces).toEqual([
      { id: 'ns2', name: '出口二', nodeId: 'n1' },
      { id: 'ns3', name: '新出口', nodeId: 'n1' },
    ]);
    expect(next.bindings).toEqual([{ kind: 'browser', profileId: 'p1', namespaceId: 'ns2' }]);
    expect(moves).toEqual([{ member: a1.member, label: 'a1', from: 'ns1', to: null, linked: false }]);
  });

  it('删除节点或订阅前必须先指定替换节点或明确断开', async () => {
    const members = [member('a1')];
    const needReplace = await faultOf(() => plan(config(), [{ op: 'node.remove', id: 'n1' }], members, noImports()));
    expect(needReplace.code).toBe('INVALID_ARGUMENT');
    expect(needReplace.message).toContain('替换节点');
    const missing = await faultOf(() => plan(config(), [{ op: 'node.remove', id: 'n1', replaceWith: 'nope' }], members, noImports()));
    expect(missing.code).toBe('INVALID_ARGUMENT');
    const same = await faultOf(() => plan(config(), [{ op: 'node.remove', id: 'n1', replaceWith: 'n1' }], members, noImports()));
    expect(same.message).toContain('替换节点也将被删除');

    const replaced = await plan(config(), [{ op: 'node.remove', id: 'n1', replaceWith: 'n2' }], members, noImports());
    expect(replaced.next.nodes.map(n => n.id)).toEqual(['n2']);
    expect(replaced.next.namespaces.find(n => n.id === 'ns1')!.nodeId).toBe('n2');
    const disconnected = await plan(config(), [{ op: 'node.remove', id: 'n1', replaceWith: null }], members, noImports());
    expect(disconnected.next.namespaces.find(n => n.id === 'ns1')!.nodeId).toBeNull();
    const unused = await plan(config({ namespaces: [{ id: 'ns2', name: '出口二', nodeId: 'n2' }] }), [
      { op: 'node.remove', id: 'n1' },
    ], members, noImports());
    expect(unused.next.nodes.map(n => n.id)).toEqual(['n2']);

    const sub = { id: 's1', name: '订阅', nodeCount: 1 };
    const subBefore = config({
      subscriptions: [sub],
      nodes: [{ ...proxyNode('x1'), source: 'subscription', subscriptionId: 's1' }, proxyNode('n2')],
      namespaces: [{ id: 'ns1', name: '出口', nodeId: 'x1' }],
    });
    const subNeed = await faultOf(() => plan(subBefore, [{ op: 'subscription.remove', id: 's1' }], members, noImports()));
    expect(subNeed.code).toBe('INVALID_ARGUMENT');
    const subRemoved = await plan(subBefore, [{ op: 'subscription.remove', id: 's1', replaceWith: 'n2' }], members, noImports());
    expect(subRemoved.next.subscriptions).toEqual([]);
    expect(subRemoved.next.nodes.map(n => n.id)).toEqual(['n2']);
    expect(subRemoved.next.namespaces[0].nodeId).toBe('n2');
  });

  it('订阅新增与刷新解析节点、保留改名并删掉消失的节点', async () => {
    const responses = [
      yaml(nodeLine('A', '198.51.100.1') + nodeLine('B', '198.51.100.2')),
      yaml(nodeLine('A', '198.51.100.1') + nodeLine('C', '198.51.100.3')),
      yaml(nodeLine('C', '198.51.100.3')),
    ];
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(responses.shift()!, {
      headers: { 'subscription-userinfo': 'upload=10; download=20; total=100; expire=1900000000' },
    }));
    const imports: Imports = { legacy: [], fetch: fetchMock as unknown as typeof fetch };
    const added = await plan(config(), [
      { op: 'subscription.add', id: 's1', url: 'https://sub.example/a', name: '订阅一' },
    ], [], imports);
    const sub = added.next.subscriptions[0];
    expect(sub).toMatchObject({
      id: 's1', name: '订阅一', url: 'https://sub.example/a', nodeCount: 2,
      totalBytes: 100, usedBytes: 30, expiresAt: 1900000000000,
    });
    expect(typeof sub.updatedAt).toBe('number');
    const nodesA = added.next.nodes.filter(n => n.subscriptionId === 's1');
    expect(nodesA.map(n => n.name).sort()).toEqual(['A', 'B']);
    expect(nodesA.every(n => n.source === 'subscription')).toBe(true);
    const nodeA = nodesA.find(n => n.name === 'A')!;
    expect(nodeA.proxy).toMatchObject({ server: '198.51.100.1', port: 1080 });

    const renamed = await plan(added.next, [
      { op: 'node.rename', id: nodeA.id, name: '自定义名' },
      { op: 'namespace.create', id: 'ns3', name: '新出口', nodeId: nodeA.id },
      { op: 'namespace.node', id: 'ns1', nodeId: nodeA.id },
    ], [], imports);
    expect(renamed.next.nodes.find(n => n.id === nodeA.id)!.name).toBe('自定义名');

    const refreshed = await plan(renamed.next, [{ op: 'subscription.refresh', id: 's1' }], [], imports);
    expect(refreshed.next.subscriptions[0].nodeCount).toBe(2);
    const kept = refreshed.next.nodes.find(n => n.id === nodeA.id)!;
    expect(kept.name).toBe('自定义名');
    expect(refreshed.next.nodes.some(n => n.name === 'B')).toBe(false);
    expect(refreshed.next.nodes.some(n => n.name === 'C')).toBe(true);

    const dropped = await plan(refreshed.next, [{ op: 'subscription.refresh', id: 's1' }], [], imports);
    expect(dropped.next.nodes.some(n => n.id === nodeA.id)).toBe(false);
    expect(dropped.next.namespaces.find(n => n.id === 'ns1')!.nodeId).toBeNull();
    expect(dropped.next.namespaces.find(n => n.id === 'ns3')!.nodeId).toBeNull();
    expect(dropped.next.subscriptions[0].nodeCount).toBe(1);
  });

  it('订阅地址必填可刷新，重复或不存在时报错', async () => {
    const paste = config({
      subscriptions: [{ id: 's-paste', name: '粘贴', nodeCount: 0 }],
      nodes: [proxyNode('n1')],
      namespaces: [{ id: 'ns1', name: '出口', nodeId: 'n1' }],
    });
    const noUrl = await faultOf(() => plan(paste, [{ op: 'subscription.refresh', id: 's-paste' }], [], noImports()));
    expect(noUrl.code).toBe('INVALID_ARGUMENT');
    expect(noUrl.message).toContain('无法刷新');

    const duplicate = await faultOf(() => plan(paste, [
      { op: 'subscription.add', id: 's-paste', url: 'https://sub.example/x' },
    ], [], noImports()));
    expect(duplicate.code).toBe('INVALID_ARGUMENT');
    const badUrl = await faultOf(() => plan(paste, [
      { op: 'subscription.add', id: 's2', url: 'ftp://secret/path' },
    ], [], noImports()));
    expect(badUrl.code).toBe('INVALID_ARGUMENT');
    expect(badUrl.message).not.toContain('secret');
    const missing = await faultOf(() => plan(paste, [{ op: 'subscription.refresh', id: 'nope' }], [], noImports()));
    expect(missing.code).toBe('INVALID_ARGUMENT');
    const unknown = await faultOf(() => plan(paste, [{ op: 'unknown' } as unknown as TopologyChange], [], noImports()));
    expect(unknown.code).toBe('INVALID_ARGUMENT');
  });

  it('旧代理导入只读复制，重复导入不产生副本', async () => {
    const importedNode: NodeEntry = {
      id: 'abcdef1234567890abcdef12', name: '旧节点', source: 'imported', subscriptionId: 'legacy-old',
      proxy: { type: 'socks5', server: '198.51.100.8', port: 1080, username: 'u', password: 'secret' },
    };
    const legacy: Imports['legacy'] = [{
      subscription: { id: 'legacy-old', legacyId: 'legacy-old', name: '旧订阅', url: 'https://sub.example/old', nodeCount: 1 },
      nodes: [importedNode],
    }];
    const first = await plan(config(), [{ op: 'legacy.import' }], [], { legacy, fetch: noImports().fetch });
    expect(first.next.subscriptions).toEqual([
      { id: 'legacy-old', legacyId: 'legacy-old', name: '旧订阅', url: 'https://sub.example/old', nodeCount: 1 },
    ]);
    expect(first.next.nodes).toContainEqual(importedNode);
    const again = await plan(first.next, [{ op: 'legacy.import' }], [], { legacy, fetch: noImports().fetch });
    expect(again.next.subscriptions).toHaveLength(1);
    expect(again.next.nodes.filter(n => n.id === importedNode.id)).toHaveLength(1);
  });

  it('绑定未知成员或无效拓扑对象时报错', async () => {
    const a1 = member('a1');
    const unknown = await faultOf(() => plan(config(), [
      { op: 'bind', member: { kind: 'account', type: 'claude', accountId: 'ghost' }, namespaceId: 'ns1' },
    ], [a1], noImports()));
    expect(unknown.message).toContain('不存在');
    const missingNs = await faultOf(() => plan(config(), [
      { op: 'bind', member: a1.member, namespaceId: 'nope' },
    ], [a1], noImports()));
    expect(missingNs.message).toContain('不存在');
    const badId = await faultOf(() => plan(config(), [
      { op: 'namespace.create', id: 'bad id!', name: 'x' },
    ], [a1], noImports()));
    expect(badId.code).toBe('INVALID_ARGUMENT');
    const badNode = await faultOf(() => plan(config(), [
      { op: 'node.add', id: 'nx', uri: 'not-a-node' },
    ], [a1], noImports()));
    expect(badNode.code).toBe('INVALID_ARGUMENT');
  });
});
