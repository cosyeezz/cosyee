import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EngineFault } from '../engine/contract.js';
import { currentLockIdentity } from './lock.js';
import { TopologyStore, validate, type Configuration } from './store.js';

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, readFile: vi.fn(fs.readFile) };
});

const node = {
  id: 'n1', name: '节点一', source: 'manual' as const,
  proxy: { type: 'socks5', server: '203.0.113.1', port: 1080, username: 'user', password: 'secret-pw' },
};

function config(overrides: Partial<Configuration> = {}): Configuration {
  return {
    version: 0, nodes: [node], namespaces: [{ id: 'ns1', name: '出口', nodeId: 'n1' }], subscriptions: [],
    bindings: [{ kind: 'account', type: 'claude', accountId: 'a1', namespaceId: 'ns1' }],
    ...overrides,
  };
}

async function faultOf(fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (e) {
    expect(e).toBeInstanceOf(EngineFault);
    return e as EngineFault;
  }
  throw new Error('预期失败但没有抛出');
}

describe('TopologyStore', () => {
  let home = '';
  let store: TopologyStore;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'ce-egress-store-'));
    store = new TopologyStore(home);
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('没有配置文件时读取为空拓扑，不是阻断错误', async () => {
    expect(await store.read()).toEqual({ version: 0, namespaces: [], nodes: [], subscriptions: [], bindings: [] });
  });

  it('虚拟机开关：没设过或文件损坏按开处理，写入后不留临时文件，也不影响拓扑', async () => {
    expect(await store.readVmOn()).toBe(true);
    await store.writeVmOn(false);
    expect(await new TopologyStore(home).readVmOn()).toBe(false);
    expect(await readdir(home)).toEqual(['engine-vm.json']);
    await store.write(config({ version: 1 }));
    expect(await store.readVmOn()).toBe(false);
    for (const bad of ['', '{bad', 'null', '[]', '{}', '{"on":"no"}']) {
      await writeFile(path.join(home, 'engine-vm.json'), bad);
      expect(await store.readVmOn(), bad).toBe(true);
    }
    await store.writeVmOn(true);
    expect(await store.readVmOn()).toBe(true);
  });

  it('虚拟机策略：保留 on 字段，非法值回落默认，越界写入拒绝', async () => {
    expect(await store.readVmPolicy()).toEqual({ idleMinutes: 10, resident: false });
    await store.writeVmOn(false);
    await store.writeVmPolicy({ idleMinutes: 30, resident: true });
    expect(await store.readVmOn()).toBe(false);
    expect(await store.readVmPolicy()).toEqual({ idleMinutes: 30, resident: true });
    await store.writeVmOn(true);
    expect(await store.readVmPolicy()).toEqual({ idleMinutes: 30, resident: true });
    await writeFile(path.join(home, 'engine-vm.json'), '{"on":false,"idleMinutes":99999,"resident":1}');
    expect(await store.readVmPolicy()).toEqual({ idleMinutes: 10, resident: false });
    const bad = await faultOf(() => store.writeVmPolicy({ idleMinutes: 0, resident: false }));
    expect(bad.code).toBe('INVALID_ARGUMENT');
  });

  it.each(['', '{broken json!!!', 'null', '[]', '42', '"text"'])('策略损坏时拒绝覆盖，修复后恢复读写：%j', async bad => {
    const file = path.join(home, 'engine-vm.json');
    await writeFile(file, bad);
    const policy = { idleMinutes: 15, resident: false };
    expect(await store.readVmOn()).toBe(true);
    await expect(store.readVmPolicy()).rejects.toThrow('无法读取虚拟机策略');
    await expect(store.writeVmPolicy(policy)).rejects.toThrow('无法读取虚拟机策略');
    await expect(store.writeVmOn(false)).rejects.toThrow('无法读取虚拟机策略');
    expect(await readFile(file)).toEqual(Buffer.from(bad));
    await writeFile(file, '{"resident":true,"idleMinutes":0}');
    expect(await store.readVmPolicy()).toEqual({ resident: true, idleMinutes: 10 });
    await store.writeVmPolicy(policy);
    await store.writeVmOn(false);
    expect(await store.readVmPolicy()).toEqual(policy);
    expect(await store.readVmOn()).toBe(false);
  });

  it('无读取权限不当作文件缺失，错误不带路径', async () => {
    const denied = Object.assign(new Error(`EACCES ${home}`), { code: 'EACCES' });
    await vi.mocked(readFile).withImplementation(async () => { throw denied; }, async () => {
      await expect(store.readVmPolicy()).rejects.toMatchObject({ message: expect.stringMatching(/^无法读取虚拟机策略/) });
      await expect(store.readVmPolicy()).rejects.not.toThrow(home);
      expect(await store.readVmOn()).toBe(true);
      await expect(store.writeVmOn(false)).rejects.toThrow('无法读取');
      await expect(store.writeVmPolicy({ resident: true, idleMinutes: 20 })).rejects.toThrow('无法读取');
    });
    expect(await readdir(home)).toEqual([]);
    expect(await store.readVmPolicy()).toEqual({ resident: false, idleMinutes: 10 });
  });

  it('跨实例并发写开关与策略串行不丢字段、保留未知字段、前次失败不卡后续', async () => {
    // 写入含未知字段的初始内容
    await writeFile(path.join(home, 'engine-vm.json'), JSON.stringify({ on: true, customField: 'keep-me', extra: { n: 1 } }));

    // 两个不同的 TopologyStore 实例并发交替写开关与策略
    const storeA = new TopologyStore(home);
    const storeB = new TopologyStore(home);
    await Promise.all([
      storeA.writeVmOn(false),
      storeB.writeVmPolicy({ idleMinutes: 25, resident: true }),
      storeA.writeVmOn(false),
      storeB.writeVmPolicy({ idleMinutes: 40, resident: true }),
    ]);

    const raw = JSON.parse(await readFile(path.join(home, 'engine-vm.json'), 'utf8'));
    expect(raw).toEqual({
      on: false,
      idleMinutes: 40,
      resident: true,
      customField: 'keep-me',
      extra: { n: 1 },
    });

    // 前一个写入失败（例如目录名被文件占住或非法参数）不得卡住后续写入
    const blockedHome = path.join(home, 'not-a-dir');
    await writeFile(blockedHome, 'file-blocking-mkdir');
    const badStore = new TopologyStore(blockedHome);
    await expect(badStore.writeVmOn(false)).rejects.toThrow();
    await rm(blockedHome);
    await expect(badStore.writeVmOn(false)).resolves.toBeUndefined();
    expect(await badStore.readVmOn()).toBe(false);
  });

  it('写入按版本递增并原子落盘，不残留锁和临时文件', async () => {
    const first = config({ version: 1 });
    await store.write(first);
    expect(await store.read()).toEqual(first);
    const second = { ...first, version: 2, namespaces: [{ id: 'ns1', name: '出口二', nodeId: 'n1' }] };
    await store.write(second);
    expect(await store.read()).toEqual(second);
    expect((await readdir(home)).sort()).toEqual(['network-topology.json']);
  });

  it('持锁后只清理标准 UUID 命名的旧数据 .tmp，保留锁/守卫临时文件和无关文件', async () => {
    const oldTmp = store.file + '.' + randomUUID() + '.tmp';
    const lockTmp = store.file + '.lock.' + randomUUID() + '.tmp';
    const guardTmp = store.file + '.lock.reclaim.' + randomUUID() + '.tmp';
    const fakeTmp = store.file + '.dead.tmp';
    const unrelated = path.join(home, 'other.tmp');
    await writeFile(oldTmp, 'stale');
    await writeFile(lockTmp, 'lock-tmp');
    await writeFile(guardTmp, 'guard-tmp');
    await writeFile(fakeTmp, 'not-uuid');
    await writeFile(unrelated, 'keep');
    await store.write(config({ version: 1 }));
    expect((await readdir(home)).sort()).toEqual([
      'network-topology.json', path.basename(guardTmp), path.basename(lockTmp), path.basename(fakeTmp), 'other.tmp',
    ].sort());
  });

  it('版本过期或与磁盘不一致时拒绝写入，保留原配置', async () => {
    const first = config({ version: 1 });
    await store.write(first);
    const stale = faultOf(() => store.write(config({ version: 1, namespaces: [{ id: 'ns1', name: '变', nodeId: 'n1' }] })));
    expect((await stale).code).toBe('CONFLICT');
    const gap = faultOf(() => store.write(config({ version: 3, namespaces: [{ id: 'ns1', name: '变', nodeId: 'n1' }] })));
    expect((await gap).code).toBe('CONFLICT');
    expect(await store.read()).toEqual(first);
    expect((await readdir(home)).sort()).toEqual(['network-topology.json']);
  });

  it('已有写锁时拒绝并保持文件不变', async () => {
    const lock = store.file + '.lock';
    await writeFile(lock, '');
    const e = await faultOf(() => store.write(config({ version: 1 })));
    expect(e.code).toBe('CONFLICT');
    await expect(readFile(lock, 'utf8')).resolves.toBe('');
    await rm(lock);
    await store.write(config({ version: 1 }));
    expect((await store.read()).version).toBe(1);
  });

  it('回收死 pid 残留写锁，活进程、跨机和损坏锁不回收', async () => {
    const identity = await currentLockIdentity();
    const lock = store.file + '.lock';
    let dead = 1_000_000;
    for (; dead > 1; dead--) {
      try { process.kill(dead, 0); }
      catch (e) { if ((e as NodeJS.ErrnoException).code === 'ESRCH') break; }
    }
    const base = { ...identity, kind: 'topology', nonce: 'stale' };
    const stale = { ...base, pid: dead };

    await writeFile(lock, JSON.stringify(stale));
    await store.write(config({ version: 1 }));
    expect((await store.read()).version).toBe(1);
    expect((await readdir(home)).sort()).toEqual(['network-topology.json']);

    const cases = [
      { ...stale, pid: identity.pid, nonce: 'live' },
      { ...stale, host: 'other-host', nonce: 'cross' },
      { ...stale, damaged: true, nonce: 'damaged' },
    ];
    for (const record of cases) {
      const raw = JSON.stringify(record);
      await writeFile(lock, raw);
      const error = await faultOf(() => store.write(config({ version: 2 })));
      expect(error.code).toBe('CONFLICT');
      expect(await readFile(lock, 'utf8')).toBe(raw);
      expect((await store.read()).version).toBe(1);
    }
    await rm(lock);
  });

  it('排空回调在提交前失败时不改文件，并清理锁和临时文件', async () => {
    const first = config({ version: 1 });
    await store.write(first);
    let error: unknown;
    try {
      await store.write(config({ version: 2, namespaces: [{ id: 'ns1', name: '改', nodeId: 'n1' }] }), async () => {
        throw new Error('占用者没停下');
      });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('占用者没停下');
    expect(await store.read()).toEqual(first);
    expect((await readdir(home)).sort()).toEqual(['network-topology.json']);
    const next = config({ version: 2, namespaces: [{ id: 'ns1', name: '改', nodeId: 'n1' }] });
    await store.write(next);
    expect(await store.read()).toEqual(next);
  });

  it('排空回调决定提交时机', async () => {
    const next = config({ version: 1 });
    await store.write(next, async (commit) => {
      expect((await readdir(home)).filter(name => name === 'network-topology.json')).toEqual([]);
      await commit();
      expect(await store.read()).toEqual(next);
    });
  });

  it('配置损坏或不符合约束时阻止读取，不当作空拓扑', async () => {
    await writeFile(store.file, '{bad json');
    expect((await faultOf(() => store.read())).code).toBe('EGRESS_BLOCKED');
    await writeFile(store.file, JSON.stringify({ ...config(), bindings: [{ kind: 'account', type: 'claude', accountId: 'a1', namespaceId: 'missing' }] }));
    expect((await faultOf(() => store.read())).code).toBe('EGRESS_BLOCKED');
    await writeFile(store.file, JSON.stringify({ ...config(), version: -1 }));
    expect((await faultOf(() => store.read())).code).toBe('EGRESS_BLOCKED');
  });

  it('写入前校验拓扑字段', async () => {
    const bad: [string, Configuration][] = [
      ['版本非法', config({ version: Number.NaN })],
      ['节点标识重复', config({ nodes: [node, { ...node, name: '另一个' }] })],
      ['Namespace 引用不存在的节点', config({ namespaces: [{ id: 'ns1', name: '出口', nodeId: 'nope' }] })],
      ['绑定引用不存在的 Namespace', config({ bindings: [{ kind: 'browser', profileId: 'p1', namespaceId: 'nope' }] })],
      ['成员重复绑定', config({ bindings: [
        { kind: 'account', type: 'claude', accountId: 'a1', namespaceId: 'ns1' },
        { kind: 'account', type: 'claude', accountId: 'a1', namespaceId: 'ns1' },
      ] })],
      ['节点协议不支持', config({ nodes: [{ ...node, proxy: { ...node.proxy, type: 'openvpn' } }] })],
      ['节点端口非法', config({ nodes: [{ ...node, proxy: { ...node.proxy, port: 0 } }] })],
      ['节点服务器非法', config({ nodes: [{ ...node, proxy: { ...node.proxy, server: 'bad host' } }] })],
      ['节点来源非法', config({ nodes: [{ ...node, source: 'other' as 'manual' }] })],
      ['节点名称含控制字符', config({ nodes: [{ ...node, name: 'a\nb' }] })],
      ['节点绑定不存在的订阅', config({ nodes: [{ ...node, subscriptionId: 's1' }] })],
      ['订阅地址非 http', config({ subscriptions: [{ id: 's1', name: '订阅', nodeCount: 0, url: 'file:///secret' }] })],
      ['订阅统计为负', config({ subscriptions: [{ id: 's1', name: '订阅', nodeCount: -1 }] })],
    ];
    for (const [name, value] of bad) {
      let error: unknown;
      try {
        validate(value);
      } catch (e) {
        error = e;
      }
      expect(error, name).toBeInstanceOf(EngineFault);
      expect((error as EngineFault).code, name).toBe('INVALID_ARGUMENT');
    }
    expect(() => validate(config())).not.toThrow();
  });

  it('拒绝超过大小上限的配置', async () => {
    const nodes = Array.from({ length: 4096 }, (_, i) => ({
      ...node, id: 'n' + i, name: '节点' + i,
      proxy: { ...node.proxy, password: 'x'.repeat(9000) },
    }));
    const e = await faultOf(() => store.write(config({ version: 1, nodes, namespaces: [], bindings: [] })));
    expect(e.code).toBe('INVALID_ARGUMENT');
    expect(e.message).toContain('过大');
  });
});
