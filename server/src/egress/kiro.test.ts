import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountRef, EgressInfo } from '@cosyee/shared';
import { EngineFault, fault, type NamespaceNetwork } from '../engine/contract.js';
import { KiroPool, kiroDirectory, type KiroDriver, type KiroLaunch } from './kiro.js';
import { currentLockIdentity } from './lock.js';

const ref = (accountId: string): AccountRef => ({ machine: 'local', type: 'claude', accountId });

function fakeNetwork(initial: Record<string, EgressInfo['state']> = {}) {
  const states = new Map(Object.entries(initial));
  const ensured: string[] = [];
  const network: NamespaceNetwork = {
    async ensure(id) {
      ensured.push(id);
      if (states.get(id) === 'blocked') throw fault('EGRESS_BLOCKED', '网络出口不可用');
      if (!states.has(id)) states.set(id, 'ok');
      return { netns: 'netns-' + id };
    },
    state(id) {
      return states.get(id) ?? 'ok';
    },
    onState() {
      return () => {};
    },
  };
  return { network, states, ensured };
}

interface DriverOptions {
  onReady?(spec: KiroLaunch): Promise<{ port: number; credentials: unknown }>;
  onStop?(spec: KiroLaunch): Promise<void> | void;
  onStart?(spec: KiroLaunch): void;
}

function fakeDriver(options: DriverOptions = {}) {
  const starts: KiroLaunch[] = [];
  const stops: KiroLaunch[] = [];
  const events: string[] = [];
  let port = 4100;
  const driver: KiroDriver = {
    start(spec) {
      starts.push(spec);
      events.push('start:' + String(spec.namespaceId));
      options.onStart?.(spec);
      let resolveExit!: (value: { code: number | null; signal: NodeJS.Signals | null }) => void;
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => { resolveExit = resolve; });
      const process = {
        stop: vi.fn(async () => {
          stops.push(spec);
          events.push('stop:' + String(spec.namespaceId));
          await options.onStop?.(spec);
          resolveExit({ code: 0, signal: null });
        }),
        exited,
      };
      return {
        process,
        async ready() {
          if (options.onReady) return options.onReady(spec);
          const rows = JSON.parse(await readFile(path.join(spec.directory, 'credentials.json'), 'utf8'));
          return { port: port++, credentials: rows };
        },
      };
    },
  };
  return { driver, starts, stops, events };
}

function locator(map: Record<string, { id: string; namespaceId: string | null }>) {
  return async (account: AccountRef) => {
    const value = map[account.accountId];
    if (!value) throw fault('ACCOUNT_NOT_FOUND', '账号不存在');
    return value;
  };
}

async function writeRows(home: string, space: string | null, rows: unknown) {
  const dir = kiroDirectory(home, space);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'credentials.json');
  await writeFile(file, JSON.stringify(rows));
  return file;
}

async function readRows(home: string, space: string | null) {
  return JSON.parse(await readFile(path.join(kiroDirectory(home, space), 'credentials.json'), 'utf8')) as
    { id: number; groups: string[]; [key: string]: unknown }[];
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

async function lockPath(file: string) {
  if (process.platform === 'win32') await chmod(file, 0o444);
  else await chmod(path.dirname(file), 0o555);
}

async function unlockPath(file: string) {
  if (process.platform === 'win32') await chmod(file, 0o666);
  else await chmod(path.dirname(file), 0o700);
}

describe('KiroPool', () => {
  let home = '';

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'ce-egress-kiro-'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('按 Namespace 复用同一实例，直接账号不建网络命名空间', async () => {
    await writeRows(home, 'ns1', [
      { id: 1, groups: ['g1'], accessToken: 'one' },
      { id: 2, groups: ['g2'], accessToken: 'two' },
    ]);
    await writeRows(home, null, [{ id: 3, groups: ['gd'], accessToken: 'direct' }]);
    const { driver, starts } = fakeDriver();
    const { network, ensured } = fakeNetwork();
    const pool = new KiroPool(home, driver, network, locator({
      a1: { id: 'g1', namespaceId: 'ns1' },
      a2: { id: 'g2', namespaceId: 'ns1' },
      d1: { id: 'gd', namespaceId: null },
    }));
    try {
      const first = await pool.resolve(ref('a1'));
      expect(first).toEqual({ namespaceId: 'ns1', group: 'g1', credentialId: 1, baseUrl: 'http://127.0.0.1:4100' });
      expect(starts).toHaveLength(1);
      expect(starts[0]).toMatchObject({ namespaceId: 'ns1', netns: 'netns-ns1', directory: kiroDirectory(home, 'ns1') });
      expect(starts[0].account).toEqual(ref('a1'));

      const second = await pool.resolve(ref('a2'));
      expect(second).toEqual({ namespaceId: 'ns1', group: 'g2', credentialId: 2, baseUrl: 'http://127.0.0.1:4100' });
      expect(starts).toHaveLength(1);
      expect(ensured).toEqual(['ns1', 'ns1']);

      const direct = await pool.resolve(ref('d1'));
      expect(direct).toEqual({ namespaceId: null, group: 'gd', credentialId: 3, baseUrl: 'http://127.0.0.1:4101' });
      expect(starts).toHaveLength(2);
      expect(starts[1]).toMatchObject({ namespaceId: null, netns: undefined, directory: kiroDirectory(home, null) });
      expect(ensured).toEqual(['ns1', 'ns1']);
    } finally {
      await pool.close();
    }
    expect(await readdir(path.join(home, 'kiro-instances'))).not.toContain('owner.lock');
  });

  it('启动前清洗代理字段，每账号一组恰好一条凭据', async () => {
    const file = await writeRows(home, 'ns1', [{
      id: 7, groups: ['g1'], accessToken: 'token',
      proxyUrl: 'http://127.0.0.1:7890', proxyUsername: 'u', proxyPassword: 'p', proxyTemporaryDirect: true, direct: true,
    }]);
    const { driver } = fakeDriver();
    const { network } = fakeNetwork();
    const pool = new KiroPool(home, driver, network, locator({ a1: { id: 'g1', namespaceId: 'ns1' } }));
    try {
      const endpoint = await pool.resolve(ref('a1'));
      expect(endpoint.credentialId).toBe(7);
      expect(await readRows(home, 'ns1')).toEqual([{ id: 7, groups: ['g1'], accessToken: 'token' }]);
      expect(await readdir(path.dirname(file))).toEqual(['credentials.json']);
    } finally {
      await pool.close();
    }
  });

  it('拒绝缺组、跨组、重复分组和未知账号的凭据', async () => {
    const cases: { name: string; rows: unknown; group: string }[] = [
      { name: '重复分组', rows: [{ id: 1, groups: ['g1'] }, { id: 2, groups: ['g1'] }], group: 'g1' },
      { name: '两个分组', rows: [{ id: 1, groups: ['g1', 'g2'] }], group: 'g1' },
      { name: '没有分组', rows: [{ id: 1, groups: [] }], group: 'g1' },
      { name: '缺少目标组', rows: [{ id: 1, groups: ['other'] }], group: 'g1' },
      { name: '凭据 ID 重复', rows: [{ id: 1, groups: ['g1'] }, { id: 1, groups: ['g2'] }], group: 'g1' },
      { name: '非数组', rows: { id: 1 }, group: 'g1' },
    ];
    for (const item of cases) {
      const sub = await mkdtemp(path.join(home, 'case-'));
      const { driver, starts } = fakeDriver();
      const pool = new KiroPool(sub, driver, fakeNetwork().network, locator({ a1: { id: 'g1', namespaceId: null } }));
      // 把 locator 指向的 direct 目录也放同一份文件
      const direct = kiroDirectory(sub, null);
      await mkdir(direct, { recursive: true });
      await writeFile(path.join(direct, 'credentials.json'), JSON.stringify(item.rows));
      const e = await faultOf(() => pool.resolve(ref('a1')));
      expect(e.code, item.name).toBe('ACCOUNT_UNAVAILABLE');
      expect(starts, item.name).toHaveLength(0);
      await pool.close();
    }

    const missingPool = new KiroPool(home, fakeDriver().driver, fakeNetwork().network,
      locator({ a1: { id: 'g1', namespaceId: 'ns1' } }));
    expect((await faultOf(() => missingPool.resolve(ref('a1')))).code).toBe('ACCOUNT_UNAVAILABLE');
    await missingPool.close();
    await writeRows(home, 'ns1', []);
    await writeFile(path.join(kiroDirectory(home, 'ns1'), 'credentials.json'), '{bad');
    const corrupt = new KiroPool(home, fakeDriver().driver, fakeNetwork().network,
      locator({ a1: { id: 'g1', namespaceId: 'ns1' } }));
    expect((await faultOf(() => corrupt.resolve(ref('a1')))).code).toBe('ACCOUNT_UNAVAILABLE');
    await corrupt.close();
  });

  it('服务就绪后的凭据表与文件不一致或端口异常时停止进程', async () => {
    await writeRows(home, null, [{ id: 1, groups: ['g1'] }]);
    const changed = fakeDriver({ onReady: async () => ({ port: 5000, credentials: [{ id: 2, groups: ['g1'] }] }) });
    const pool = new KiroPool(home, changed.driver, fakeNetwork().network, locator({ a1: { id: 'g1', namespaceId: null } }));
    const mismatch = await faultOf(() => pool.resolve(ref('a1')));
    expect(mismatch.code).toBe('ACCOUNT_UNAVAILABLE');
    expect(changed.stops).toHaveLength(1);
    await pool.close();

    const badPort = fakeDriver({ onReady: async () => ({ port: 0, credentials: [{ id: 1, groups: ['g1'] }] }) });
    const pool2 = new KiroPool(home, badPort.driver, fakeNetwork().network, locator({ a1: { id: 'g1', namespaceId: null } }));
    const portError = await faultOf(() => pool2.resolve(ref('a1')));
    expect(portError.code).toBe('ENGINE_UNAVAILABLE');
    expect(badPort.stops).toHaveLength(1);
    await pool2.close();

    const crash = fakeDriver({ onReady: async () => { throw new Error('ready crashed'); } });
    const pool3 = new KiroPool(home, crash.driver, fakeNetwork().network, locator({ a1: { id: 'g1', namespaceId: null } }));
    const crashError = await faultOf(() => pool3.resolve(ref('a1')));
    expect(crashError.code).toBe('ENGINE_UNAVAILABLE');
    expect(crash.stops).toHaveLength(1);
    await pool3.close();
  });

  it('出口断开或 ensure 失败时返回 EGRESS_BLOCKED', async () => {
    await writeRows(home, 'ns1', [{ id: 1, groups: ['g1'] }]);
    const { driver, starts } = fakeDriver();
    const harness = fakeNetwork({ ns1: 'blocked' });
    const pool = new KiroPool(home, driver, harness.network, locator({ a1: { id: 'g1', namespaceId: 'ns1' } }));
    const blocked = await faultOf(() => pool.resolve(ref('a1')));
    expect(blocked.code).toBe('EGRESS_BLOCKED');
    expect(starts).toHaveLength(0);
    await pool.close();

    const ok = fakeNetwork();
    const pool2 = new KiroPool(home, driver, ok.network, locator({ a1: { id: 'g1', namespaceId: 'ns1' } }));
    await pool2.resolve(ref('a1'));
    ok.states.set('ns1', 'fault');
    const faulted = await faultOf(() => pool2.resolve(ref('a1')));
    expect(faulted.code).toBe('EGRESS_BLOCKED');
    await pool2.close();
  });

  it('迁移先停旧实例并等待最后一次写回，再移动凭据到目标 Namespace', async () => {
    await writeRows(home, 'ns1', [
      { id: 1, groups: ['g1'], accessToken: 'old', proxyUrl: 'http://stale' },
      { id: 2, groups: ['g2'], accessToken: 'keep' },
    ]);
    await writeRows(home, 'ns2', [{ id: 1, groups: ['g3'], accessToken: 'other' }]);
    const map: Record<string, { id: string; namespaceId: string | null }> = {
      a1: { id: 'g1', namespaceId: 'ns1' },
      a2: { id: 'g2', namespaceId: 'ns1' },
    };
    const { driver, starts, events } = fakeDriver({
      onStop: async (spec) => {
        if (spec.namespaceId !== 'ns1') return;
        const file = path.join(spec.directory, 'credentials.json');
        const rows = JSON.parse(await readFile(file, 'utf8')) as { id: number; groups: string[]; accessToken?: string }[];
        const row = rows.find(r => r.groups[0] === 'g1');
        if (!row) return;
        row.accessToken = 'latest';
        await writeFile(file, JSON.stringify(rows));
      },
    });
    const network = fakeNetwork().network;
    const pool = new KiroPool(home, driver, network, locator(map));
    try {
      const first = await pool.resolve(ref('a1'));
      expect(first.namespaceId).toBe('ns1');
      expect(starts).toHaveLength(1);

      let duringPublish: { source: unknown; dest: unknown } | undefined;
      await pool.transfer([{ id: 'g1', from: 'ns1', to: 'ns2' }], async () => {
        duringPublish = { source: await readRows(home, 'ns1'), dest: await readRows(home, 'ns2') };
        events.push('publish');
      });
      expect(events).toEqual(['start:ns1', 'stop:ns1', 'publish']);
      expect(starts).toHaveLength(1);
      expect(duringPublish?.source).toEqual([{ id: 2, groups: ['g2'], accessToken: 'keep' }]);
      expect(duringPublish?.dest).toEqual([
        { id: 1, groups: ['g3'], accessToken: 'other' },
        { id: 2, groups: ['g1'], accessToken: 'latest' },
      ]);
      expect(await readRows(home, 'ns1')).toEqual([{ id: 2, groups: ['g2'], accessToken: 'keep' }]);
      expect(await readRows(home, 'ns2')).toEqual([
        { id: 1, groups: ['g3'], accessToken: 'other' },
        { id: 2, groups: ['g1'], accessToken: 'latest' },
      ]);

      map.a1.namespaceId = 'ns2';
      const moved = await pool.resolve(ref('a1'));
      expect(moved).toEqual({ namespaceId: 'ns2', group: 'g1', credentialId: 2, baseUrl: 'http://127.0.0.1:4101' });
      expect(starts).toHaveLength(2);
      expect(starts[1]).toMatchObject({ namespaceId: 'ns2', netns: 'netns-ns2' });
      const back = await pool.resolve(ref('a2'));
      expect(back).toMatchObject({ namespaceId: 'ns1', group: 'g2', credentialId: 2 });
      expect(starts).toHaveLength(3);
    } finally {
      await pool.close();
    }
  });

  it('支持同时迁移多个账号与直连空间', async () => {
    await writeRows(home, 'ns1', [
      { id: 1, groups: ['g1'] },
      { id: 2, groups: ['g2'] },
    ]);
    await writeRows(home, 'ns2', [{ id: 5, groups: ['g3'] }]);
    await writeRows(home, null, [{ id: 9, groups: ['gd'] }]);
    const { driver } = fakeDriver();
    const pool = new KiroPool(home, driver, fakeNetwork().network, locator({}));
    try {
      await pool.transfer([
        { id: 'g1', from: 'ns1', to: 'ns2' },
        { id: 'g2', from: 'ns1', to: null },
      ], async () => {});
      expect(await readRows(home, 'ns1')).toEqual([]);
      expect(await readRows(home, 'ns2')).toEqual([
        { id: 5, groups: ['g3'] },
        { id: 1, groups: ['g1'] },
      ]);
      expect(await readRows(home, null)).toEqual([
        { id: 9, groups: ['gd'] },
        { id: 2, groups: ['g2'] },
      ]);
    } finally {
      await pool.close();
    }
  });

  it('拒绝重复分组、错误来源或空迁移', async () => {
    await writeRows(home, 'ns1', [{ id: 1, groups: ['g1'] }]);
    await writeRows(home, 'ns2', [{ id: 2, groups: ['g1'] }]);
    const { driver } = fakeDriver();
    const pool = new KiroPool(home, driver, fakeNetwork().network, locator({}));
    try {
      expect((await faultOf(() => pool.transfer([], async () => {}))).code).toBe('CONFLICT');
      const duplicate = await faultOf(() => pool.transfer([{ id: 'g1', from: 'ns1', to: 'ns2' }], async () => {}));
      expect(duplicate.code).toBe('ACCOUNT_UNAVAILABLE');
      const wrongFrom = await faultOf(() => pool.transfer([{ id: 'gX', from: 'ns1', to: 'ns2' }], async () => {}));
      expect(wrongFrom.code).toBe('ACCOUNT_UNAVAILABLE');
      const same = await faultOf(() => pool.transfer([{ id: 'g1', from: 'ns1', to: 'ns1' }], async () => {}));
      expect(same.code).toBe('ACCOUNT_UNAVAILABLE');
      expect(await readRows(home, 'ns1')).toEqual([{ id: 1, groups: ['g1'] }]);
    } finally {
      await pool.close();
    }
  });

  it('迁移写入失败时回滚已写文件，恢复后仍可继续使用', async () => {
    await writeRows(home, 'ns1', [{ id: 1, groups: ['g1'], accessToken: 'a' }]);
    const destFile = await writeRows(home, 'ns2', [{ id: 2, groups: ['g3'], accessToken: 'b' }]);
    const { driver } = fakeDriver();
    const network = fakeNetwork();
    const map = { a1: { id: 'g1', namespaceId: 'ns1' as string | null } };
    const pool = new KiroPool(home, driver, network.network, locator(map));
    try {
      await pool.resolve(ref('a1'));
      await lockPath(destFile);
      let failure: EngineFault;
      try {
        failure = await faultOf(() => pool.transfer([{ id: 'g1', from: 'ns1', to: 'ns2' }], async () => {}));
      } finally {
        await unlockPath(destFile);
      }
      expect(failure.code).toBe('ENGINE_UNAVAILABLE');
      expect(await readRows(home, 'ns1')).toEqual([{ id: 1, groups: ['g1'], accessToken: 'a' }]);
      expect(await readRows(home, 'ns2')).toEqual([{ id: 2, groups: ['g3'], accessToken: 'b' }]);
      const retried = await pool.resolve(ref('a1'));
      expect(retried).toMatchObject({ namespaceId: 'ns1', group: 'g1', credentialId: 1 });
    } finally {
      await pool.close();
    }
  });

  it('回滚也失败时标记损坏，保留独占锁并拒绝后续启停', async () => {
    await writeRows(home, 'ns1', [{ id: 1, groups: ['g1'], accessToken: 'a' }]);
    const destFile = await writeRows(home, 'ns2', [{ id: 2, groups: ['g3'], accessToken: 'b' }]);
    const { driver, starts } = fakeDriver();
    const pool = new KiroPool(home, driver, fakeNetwork().network, locator({ a1: { id: 'g1', namespaceId: 'ns1' } }));
    try {
      await pool.resolve(ref('a1'));
      const failure = await faultOf(() => pool.transfer([{ id: 'g1', from: 'ns1', to: 'ns2' }], async () => {
        await lockPath(destFile);
        throw new Error('commit failed');
      }));
      expect(failure.code).toBe('ENGINE_UNAVAILABLE');
      await unlockPath(destFile);
      expect(await readRows(home, 'ns1')).toEqual([{ id: 1, groups: ['g1'], accessToken: 'a' }]);
      expect(await readRows(home, 'ns2')).toEqual([
        { id: 2, groups: ['g3'], accessToken: 'b' },
        { id: 1, groups: ['g1'], accessToken: 'a' },
      ]);
      const after = await faultOf(() => pool.resolve(ref('a1')));
      expect(after.code).toBe('ENGINE_UNAVAILABLE');
      expect(starts).toHaveLength(1);
    } finally {
      await pool.close();
    }
    expect(JSON.parse(await readFile(path.join(home, 'kiro-instances', 'owner.lock'), 'utf8'))).toMatchObject({ damaged: true });
    expect((await readdir(path.join(home, 'kiro-instances'))).includes('owner.lock')).toBe(true);
  });

  it('回收死 pid 残留 owner 锁，跨机、损坏内容和 damaged 锁不回收', async () => {
    await writeRows(home, 'ns1', [{ id: 1, groups: ['g1'] }]);
    const identity = await currentLockIdentity();
    const dir = path.join(home, 'kiro-instances');
    await mkdir(dir, { recursive: true });
    const lock = path.join(dir, 'owner.lock');
    let dead = 1_000_000;
    for (; dead > 1; dead--) {
      try { process.kill(dead, 0); }
      catch (e) { if ((e as NodeJS.ErrnoException).code === 'ESRCH') break; }
    }
    const loc = locator({ a1: { id: 'g1', namespaceId: 'ns1' } });
    const base = { ...identity, kind: 'kiro', nonce: 'stale' };

    await writeFile(lock, JSON.stringify({ ...base, pid: dead }));
    const first = new KiroPool(home, fakeDriver().driver, fakeNetwork().network, loc);
    try {
      expect((await first.resolve(ref('a1'))).credentialId).toBe(1);
    } finally {
      await first.close();
    }
    expect((await readdir(dir)).includes('owner.lock')).toBe(false);

    const cases: [string, Record<string, unknown>, string][] = [
      ['跨机', { ...base, pid: dead, nonce: 'cross', host: 'other-host' }, 'CONFLICT'],
      ['不同 boot', { ...base, pid: dead, nonce: 'boot', boot: 'other-boot' }, 'CONFLICT'],
    ];
    for (const [name, record, code] of cases) {
      const raw = JSON.stringify(record);
      await writeFile(lock, raw);
      const pool = new KiroPool(home, fakeDriver().driver, fakeNetwork().network, loc);
      try {
        const error = await faultOf(() => pool.resolve(ref('a1')));
        expect(error.code, name).toBe(code);
        expect(await readFile(lock, 'utf8'), name).toBe(raw);
      } finally {
        await pool.close().catch(() => {});
      }
    }

    const damaged = { ...base, pid: dead, nonce: 'damaged', damaged: true };
    await writeFile(lock, JSON.stringify(damaged));
    const broken = new KiroPool(home, fakeDriver().driver, fakeNetwork().network, loc);
    try {
      expect((await faultOf(() => broken.resolve(ref('a1')))).code).toBe('ENGINE_UNAVAILABLE');
      expect(await readFile(lock, 'utf8')).toBe(JSON.stringify(damaged));
    } finally {
      await broken.close().catch(() => {});
    }

    for (const raw of ['', '{bad']) {
      await writeFile(lock, raw);
      const old = new KiroPool(home, fakeDriver().driver, fakeNetwork().network, loc);
      try {
        expect((await faultOf(() => old.resolve(ref('a1')))).code).toBe('CONFLICT');
        expect(await readFile(lock, 'utf8')).toBe(raw);
      } finally {
        await old.close().catch(() => {});
      }
    }
    await rm(lock);
  });

  it('交接期间拒绝迁移和并发获取地址，结束后可重新获取', async () => {
    await writeRows(home, 'ns1', [{ id: 1, groups: ['g1'] }]);
    await writeRows(home, 'ns2', [{ id: 2, groups: ['g3'] }]);
    const { driver } = fakeDriver();
    const map: Record<string, { id: string; namespaceId: string | null }> = { a1: { id: 'g1', namespaceId: 'ns1' } };
    const pool = new KiroPool(home, driver, fakeNetwork().network, locator(map));
    try {
      await pool.resolve(ref('a1'));
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let entered!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      const transfer = pool.transfer([{ id: 'g1', from: 'ns1', to: 'ns2' }], async () => {
        entered();
        await gate;
      });
      await started;
      const during = await faultOf(() => pool.resolve(ref('a1')));
      expect(during.code).toBe('CONFLICT');
      expect(during.error.retryable).toBe(true);
      const concurrent = await faultOf(() => pool.transfer([{ id: 'g1', from: 'ns1', to: 'ns2' }], async () => {}));
      expect(concurrent.code).toBe('CONFLICT');
      expect((await faultOf(() => pool.close())).code).toBe('CONFLICT');
      release();
      await transfer;
      map.a1.namespaceId = 'ns2';
      const endpoint = await pool.resolve(ref('a1'));
      expect(endpoint.namespaceId).toBe('ns2');
      expect(endpoint.group).toBe('g1');
    } finally {
      await pool.close();
    }
  });

  it('一个宿主只有一个写入者，关闭后释放锁', async () => {
    await writeRows(home, 'ns1', [{ id: 1, groups: ['g1'] }]);
    const one = fakeDriver();
    const two = fakeDriver();
    const loc = locator({ a1: { id: 'g1', namespaceId: 'ns1' } });
    const first = new KiroPool(home, one.driver, fakeNetwork().network, loc);
    const second = new KiroPool(home, two.driver, fakeNetwork().network, loc);
    try {
      await first.resolve(ref('a1'));
      const conflict = await faultOf(() => second.resolve(ref('a1')));
      expect(conflict.code).toBe('CONFLICT');
      expect(conflict.error.retryable).toBe(true);
      expect(two.starts).toHaveLength(0);
      await first.close();
      const endpoint = await second.resolve(ref('a1'));
      expect(endpoint.group).toBe('g1');
      expect(two.starts).toHaveLength(1);
    } finally {
      await first.close().catch(() => {});
      await second.close();
    }
    expect((await readdir(path.join(home, 'kiro-instances'))).includes('owner.lock')).toBe(false);
  });

  it('Namespace 目录使用哈希名，避免大小写不敏感碰撞', () => {
    const a = kiroDirectory(home, 'Space');
    const b = kiroDirectory(home, 'space');
    expect(a).not.toBe(b);
    expect(path.basename(a)).not.toContain('Space');
    expect(kiroDirectory(home, null)).toBe(path.join(home, 'kiro-instances', 'direct'));
    expect(kiroDirectory(home, 'space')).toBe(b);
  });
});
