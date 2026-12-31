import { describe, expect, it } from 'vitest';
import { MAIN_ENGINE_IDS, supportsVm, DIRECT_NAMESPACE_ID, type AccountPlace, type AccountRef } from '@cosyee/shared';
import { EngineFault, fault } from '../engine/contract.js';
import {
  createRouteResolver,
  nodeIdFromTopologyConfig,
} from './route.js';

const ref = (type: string, accountId: string): AccountRef => ({ machine: 'local', type, accountId });

describe('createRouteResolver', () => {
  it('规则 1-3：四种 Route 返回（host、vm direct、vm node、vm unset），本机账号有旧绑定也走 host，unset 绝不当直连', () => {
    const places = new Map<string, AccountPlace | null>([
      ['claude:host-with-old-node', 'host'],
      ['claude:vm-direct', 'vm'],
      ['claude:vm-node', 'vm'],
      ['claude:vm-unbound', 'vm'],
      ['claude:vm-empty-ns', 'vm'],
      ['claude:vm-deleted-node', 'vm'],
    ]);
    const nsByAccount = new Map<string, string | null>([
      ['claude:host-with-old-node', 'ns-node'],
      ['claude:vm-direct', DIRECT_NAMESPACE_ID],
      ['claude:vm-node', 'ns-node'],
      ['claude:vm-unbound', null],
      ['claude:vm-empty-ns', 'ns-empty'],
      ['claude:vm-deleted-node', 'ns-deleted'],
    ]);
    const topoConfig = {
      namespaces: [
        { id: DIRECT_NAMESPACE_ID, name: '直连', kind: 'direct' as const, nodeId: null },
        { id: 'ns-node', name: '节点组', kind: 'node' as const, nodeId: 'node-1' },
        { id: 'ns-empty', name: '空组', kind: 'node' as const, nodeId: null },
        { id: 'ns-deleted', name: '删节点组', kind: 'node' as const, nodeId: 'node-gone' },
      ],
      nodes: [
        { id: 'node-1', name: '节点一', source: 'manual' as const, proxy: { type: 'socks5', server: '1.2.3.4', port: 1080 } },
      ],
    };

    const resolver = createRouteResolver({
      placeOf: a => places.get(`${a.type}:${a.accountId}`),
      bindings: {
        namespaceOf: a => nsByAccount.get(`${a.type}:${a.accountId}`) ?? null,
        onChange: () => () => {},
      },
      nodeIdOfNamespace: nsId => nodeIdFromTopologyConfig(topoConfig, nsId),
    });

    // 本机账号留着旧节点绑定也一律返回 host
    expect(resolver.routeOf(ref('claude', 'host-with-old-node'))).toEqual({ place: 'host' });
    // 虚拟机直连
    expect(resolver.routeOf(ref('claude', 'vm-direct'))).toEqual({ place: 'vm', via: 'direct' });
    // 虚拟机节点返回真实 nodeId
    expect(resolver.routeOf(ref('claude', 'vm-node'))).toEqual({ place: 'vm', via: 'node', nodeId: 'node-1' });
    // 没绑定、分组没节点、节点已删都返回 unset，绝不回落 direct
    expect(resolver.routeOf(ref('claude', 'vm-unbound'))).toEqual({ place: 'vm', via: 'unset' });
    expect(resolver.routeOf(ref('claude', 'vm-empty-ns'))).toEqual({ place: 'vm', via: 'unset' });
    expect(resolver.routeOf(ref('claude', 'vm-deleted-node'))).toEqual({ place: 'vm', via: 'unset' });
  });

  it('规则 4：按登记表核对 vm，只能本机的引擎明确报错，不悄悄改到本机', () => {

    const places = new Map<string, AccountPlace>([
      ['codex:a1', 'vm'],
      ...MAIN_ENGINE_IDS.map(type => [`${type}:a2`, 'vm'] as const),
      ['codex:a5', 'host'],
    ]);
    const resolver = createRouteResolver({
      placeOf: a => places.get(`${a.type}:${a.accountId}`),
      bindings: {
        namespaceOf: () => DIRECT_NAMESPACE_ID,
        onChange: () => () => {},
      },
    });

    expect(resolver.routeOf(ref('codex', 'a1'))).toEqual({ place: 'vm', via: 'direct' });
    expect(() => resolver.routeOf(ref('unknown', 'a2'))).toThrow('未登记的引擎类型');
    for (const type of MAIN_ENGINE_IDS) {
      const id = 'a2';
      if (supportsVm(type)) {
        expect(resolver.routeOf(ref(type, id))).toEqual({ place: 'vm', via: 'direct' });
        continue;
      }
      let err: unknown;
      try {
        resolver.routeOf(ref(type, id));
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(EngineFault);
      expect((err as EngineFault).code).toBe('UNSUPPORTED');
    }

    // 同一引擎填 host 正常返回 host
    expect(resolver.routeOf(ref('codex', 'a5'))).toEqual({ place: 'host' });
  });

  it('显式实例贯穿所有 VM 出口；未选实例或不存在的 default 不回落', () => {
    const target = ref('claude', 'sample');
    const resolver = createRouteResolver({
      placeOf: r => r.accountId === 'default' ? undefined : 'vm',
      vmIdOf: r => r.accountId === 'missing' ? undefined : 'vm-west',
      bindings: { namespaceOf: r => r.accountId === 'direct' ? DIRECT_NAMESPACE_ID : r.accountId === 'unset' ? null : 'ns', onChange: () => () => {} },
      nodeIdOfNamespace: () => 'line',
    });
    expect(resolver.routeOf(target)).toEqual({ place: 'vm', vmId: 'vm-west', via: 'node', nodeId: 'line' });
    for (const via of ['direct', 'unset']) expect(resolver.routeOf(ref('claude', via))).toEqual({ place: 'vm', vmId: 'vm-west', via });
    expect(() => resolver.routeOf(ref('claude', 'missing'))).toThrow(/选择虚拟机/);
    expect(() => resolver.routeOf(ref('claude', 'default'))).toThrow(/账号不存在/);
  });

  it('规则 5：账号不存在或 place 未填时明确报错，不猜', () => {
    const places = new Map<string, AccountPlace | null>([
      ['claude:unset-place', null],
    ]);
    const resolver = createRouteResolver({
      placeOf: a => places.get(`${a.type}:${a.accountId}`),
    });

    expect(() => resolver.routeOf(ref('claude', 'not-found'))).toThrowError(EngineFault);
    try {
      resolver.routeOf(ref('claude', 'not-found'));
    } catch (e) {
      expect((e as EngineFault).code).toBe('ACCOUNT_NOT_FOUND');
    }

    try {
      resolver.routeOf(ref('claude', 'unset-place'));
    } catch (e) {
      expect((e as EngineFault).code).toBe('ACCOUNT_UNAVAILABLE');
    }
  });

  it('规则 6：onChange 合并账号位置变化和网络绑定变化两路通知，同一账号一次变动只通知一次', async () => {
    let emitPlace!: (refs: AccountRef[]) => void;
    let emitBinding!: (refs: AccountRef[]) => void;
    const resolver = createRouteResolver({
      placeOf: () => 'host',
      onPlaceChange: cb => { emitPlace = cb; return () => {}; },
      bindings: {
        namespaceOf: () => null,
        onChange: cb => { emitBinding = cb; return () => {}; },
      },
    });

    const batches: AccountRef[][] = [];
    const off = resolver.onChange(refs => batches.push(refs));

    // 同一次变动里两路同时发出同一账号 + 另一账号
    emitPlace([ref('claude', 'a1'), ref('claude', 'a1')]);
    emitBinding([ref('claude', 'a1'), ref('agy', 'b1')]);

    await Promise.resolve();
    expect(batches).toHaveLength(1);
    expect(batches[0]).toEqual([ref('claude', 'a1'), ref('agy', 'b1')]);

    off();
    // 取消订阅后不再收到通知
    emitPlace([ref('claude', 'a2')]);
    await Promise.resolve();
    expect(batches).toHaveLength(1);
  });

  it('规则 7：网络配置损坏时，本机账号照常解析，虚拟机账号报出原因', () => {
    const places = new Map<string, AccountPlace>([
      ['claude:h1', 'host'],
      ['claude:v1', 'vm'],
    ]);

    const resolverWithProblem = createRouteResolver({
      placeOf: a => places.get(`${a.type}:${a.accountId}`),
      networkProblem: () => '虚拟机与网络配置无法读取，已阻止启动',
      bindings: {
        namespaceOf: () => { throw fault('EGRESS_BLOCKED', '不应被本机账号调用'); },
        onChange: () => () => {},
      },
    });

    expect(resolverWithProblem.routeOf(ref('claude', 'h1'))).toEqual({ place: 'host' });
    try {
      resolverWithProblem.routeOf(ref('claude', 'v1'));
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(EngineFault);
      expect((e as EngineFault).code).toBe('EGRESS_BLOCKED');
      expect((e as EngineFault).message).toContain('无法读取');
    }

    // 即使 networkProblem 未传，bindings.namespaceOf 抛错时同样只阻断虚拟机账号
    const resolverThrowing = createRouteResolver({
      placeOf: a => places.get(`${a.type}:${a.accountId}`),
      bindings: {
        namespaceOf: () => { throw new Error('JSON 损坏'); },
        onChange: () => () => {},
      },
    });
    expect(resolverThrowing.routeOf(ref('claude', 'h1'))).toEqual({ place: 'host' });
    try {
      resolverThrowing.routeOf(ref('claude', 'v1'));
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(EngineFault);
      expect((e as EngineFault).code).toBe('EGRESS_BLOCKED');
      expect((e as EngineFault).message).toContain('JSON 损坏');
    }
  });

  it('复核返工 8：onChange 回调中新增监听、部分退订、全退订后重订阅；hostOnly 与 networkProblem 优先级；namespaceOf 抛 EngineFault 原样抛出', async () => {
    let placeSubCount = 0;
    let emitPlace!: (refs: AccountRef[]) => void;
    const resolver = createRouteResolver({
      placeOf: () => 'vm',
      onPlaceChange: cb => {
        placeSubCount += 1;
        emitPlace = cb;
        return () => { placeSubCount -= 1; };
      },
      networkProblem: () => '网络配置损坏',
    });

    // 8a. hostOnly 与 networkProblem 同时命中 -> hostOnly 的 UNSUPPORTED 优先于 EGRESS_BLOCKED
    for (const type of [...MAIN_ENGINE_IDS.filter(t => !supportsVm(t)), 'unknown']) try {
      resolver.routeOf(ref(type, 'c1'));
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(EngineFault);
      expect((e as EngineFault).code).toBe('UNSUPPORTED');
    }

    // 8b. bindings.namespaceOf 抛 EngineFault 时原样抛出
    const resolverFault = createRouteResolver({
      placeOf: () => 'vm',
      bindings: {
        namespaceOf: () => { throw fault('CONFLICT', '拓扑锁定中'); },
        onChange: () => () => {},
      },
    });
    try {
      resolverFault.routeOf(ref('claude', 'a1'));
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(EngineFault);
      expect((e as EngineFault).code).toBe('CONFLICT');
      expect((e as EngineFault).message).toBe('拓扑锁定中');
    }

    // 8c. onChange 回调中新增监听者、部分退订、全部退订后重新订阅
    const seen1: AccountRef[][] = [];
    const seen2: AccountRef[][] = [];
    const seenAdded: AccountRef[][] = [];
    let offAdded: (() => void) | undefined;

    const off1 = resolver.onChange(refs => {
      seen1.push(refs);
      if (!offAdded) {
        offAdded = resolver.onChange(r => seenAdded.push(r));
      }
    });
    const off2 = resolver.onChange(refs => seen2.push(refs));
    expect(placeSubCount).toBe(1);

    emitPlace([ref('claude', 'k1')]);
    await Promise.resolve();
    expect(seen1).toHaveLength(1);
    expect(seen2).toHaveLength(1);
    expect(seenAdded).toHaveLength(0); // 本批次快照不包含回调内刚新增的监听者

    // 部分退订（退订 1，保留 2 和 added）：上游仍保持订阅
    off1();
    expect(placeSubCount).toBe(1);
    emitPlace([ref('claude', 'k2')]);
    await Promise.resolve();
    expect(seen1).toHaveLength(1);
    expect(seen2).toHaveLength(2);
    expect(seenAdded).toHaveLength(1);

    // 全部退订：上游解绑
    off2();
    offAdded?.();
    expect(placeSubCount).toBe(0);

    // 全部退订后再重新订阅：上游重新挂上并正常收到通知
    const seen3: AccountRef[][] = [];
    const off3 = resolver.onChange(refs => seen3.push(refs));
    expect(placeSubCount).toBe(1);
    emitPlace([ref('claude', 'k3')]);
    await Promise.resolve();
    expect(seen3).toEqual([[ref('claude', 'k3')]]);
    off3();
    expect(placeSubCount).toBe(0);
  });
});
