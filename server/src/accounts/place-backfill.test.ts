import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_KIND_ENGINE, ACCOUNT_KIND_FAMILY, MAIN_ENGINE_IDS, supportsVm, DIRECT_NAMESPACE_ID, type AccountRef } from '@cosyee/shared';
import { EngineFault } from '../engine/contract.js';
import { AccountDatabase } from './database.js';
import { loginProfileId, loginProfileType } from '../egress/loginProfile.js';
import { AccountSnapshotIndex } from './account-snapshot.js';
import { resolveSupportedPlaces } from './types.js';
import { isolatedAccountsRoot, ownsVmDirectory, vmAccountRoot } from './isolated.js';
import { accountPlacesSource, backfillAccountPlaces, createNodeBindingChecker } from './place-backfill.js';
import { createRouteResolver } from './route.js';

const temps: string[] = [];
const dbs: AccountDatabase[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-place-backfill-'));
  temps.push(dir);
  vi.stubEnv('COSYEE_HOME', dir);
  return dir;
}

function openDb(): AccountDatabase {
  const db = new AccountDatabase({ file: ':memory:' });
  dbs.push(db);
  return db;
}

it('目录核验提交前不等锁，通知监听器重入时恢复正常等待', async () => {
  const dir = makeTempHome(), db = openDb();
  const key = { family: 'claude', id: 'probe' } as const;
  const sql = (db as unknown as { db: import('node:sqlite').DatabaseSync }).db;
  const timeout = () => sql.prepare('PRAGMA busy_timeout').get()?.timeout;
  db.write([{ op: 'add', family: key.family, account: { id: key.id, dir, label: '', createdAt: 1 } }]);
  const waits: unknown[] = [], begins: unknown[] = [];
  const exec = sql.exec.bind(sql);
  const spy = vi.spyOn(sql, 'exec').mockImplementation(statement => {
    if (statement === 'BEGIN IMMEDIATE') begins.push(timeout());
    exec(statement);
  });
  const off = db.subscribe(() => {
    off();
    waits.push(timeout());
    db.setPlace(key, 'vm');
  });
  await db.directoriesReady();
  spy.mockRestore();
  expect(waits).toEqual([5000]);
  expect(begins).toEqual([0, 5000]);
  expect(db.selectedPlace(key)).toBe('vm');
  expect(timeout()).toBe(5000);
});

/** 模拟历史旧库中 place 为 NULL 的未填充行 */
function clearPlacesForBackfill(db: AccountDatabase): void {
  (db as unknown as { db: { exec(sql: string): void } }).db.exec('UPDATE accounts SET place = NULL');
}

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  vi.unstubAllEnvs();
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const engines = [
  ['claude', 'claude'], ['agy', 'agy'], ['kiro', 'kirocli'],
  ['codex', 'codex'], ['pi', 'pi'], ['dsh', 'dsh'], ['codebuddy', 'codebuddy'],
] as const;

it.each(engines)('%s：能力、目录、新增位置、登录身份与拓扑一致', (kind, type) => {
  makeTempHome();
  expect(engines.map(e => e[1]).sort()).toEqual([...MAIN_ENGINE_IDS].sort());
  expect(ACCOUNT_KIND_ENGINE[kind]).toBe(type);
  const enabled = supportsVm(type);
  const caps = resolveSupportedPlaces(kind);
  expect(caps.places.includes('vm')).toBe(enabled);
  const id = 'sample';
  const dir = path.join(isolatedAccountsRoot(type), id);
  expect(ownsVmDirectory(kind, dir)).toBe(enabled);
  expect(ownsVmDirectory(kind, path.join(isolatedAccountsRoot(type === 'claude' ? 'agy' : 'claude'), id))).toBe(false);
  expect(loginProfileType(type)).toBe(enabled);
  if (enabled) {
    expect(vmAccountRoot(kind)).toBe(path.dirname(dir));
    expect(loginProfileId(type, id)).toBe(`login-${type}-${id}`);
  } else {
    expect(caps.vmUnavailableReason).toBeTruthy();
    expect(() => vmAccountRoot(kind)).toThrow();
    expect(() => loginProfileId(type, id)).toThrow();
  }
  const db = openDb();
  const family = ACCOUNT_KIND_FAMILY[kind];
  db.write([{ op: 'add', directoryPlace: enabled ? 'vm' : 'host', family, account: { id, dir, label: '', createdAt: 1,
    ...(kind === 'pi' && { provider: 'openai', authType: 'apiKey' as const }) },
    ...(kind === 'kiro' && { api: { kind: 'kiro' as const } }) }]);
  expect(db.placeOf({ family, id })).toBe(enabled ? 'vm' : 'host');
  const index = new AccountSnapshotIndex(db.snapshot(), { kiroRuntime: () => ({ proxy: 'stopped', credential: 'unknown', kirocliInstalled: true, vm: { loggedIn: true } }) });
  const entry = index.topologyAccounts().find(a => a.ref.accountId === id)!;
  expect(entry.ref.type).toBe(type);
  expect(entry.unsupported).toBeUndefined();
  expect(!!entry.directOnly).toBe(!enabled);
  expect(JSON.stringify(entry)).not.toContain(dir);
});

it('拓扑账号按用户的位置排列，移除后恢复不会排到末尾', () => {
  const db = openDb();
  const home = makeTempHome();
  const dirs = ['first1', 'second', 'third3'].map(id => path.join(home, id));
  for (const dir of dirs) fs.mkdirSync(dir, { recursive: true });
  db.write(dirs.map((dir, i) => ({ op: 'add' as const, family: 'codex' as const,
    account: { id: path.basename(dir), dir, label: '', createdAt: i + 1 } })));
  const index = new AccountSnapshotIndex(db.snapshot(), { kiroRuntime: () => ({ proxy: 'stopped', credential: 'unknown', kirocliInstalled: false }) });
  const key = { family: 'codex' as const, id: 'first1' };
  db.subscribe(event => { index.apply(event, db.readCommit(event)); });
  db.write([{ op: 'remove', key, at: 5 }]);
  expect(index.topologyAccounts().map(a => a.ref.accountId)).toEqual(['second', 'third3']);
  db.write([{ op: 'restore', key }]);
  expect(index.topologyAccounts().map(a => a.ref.accountId)).toEqual(['first1', 'second', 'third3']);
});

it('未登记的引擎不能解析成本机、虚拟机或隔离目录', () => {
  for (const type of ['unknown', 'constructor']) {
    expect(() => isolatedAccountsRoot(type)).toThrow();
    expect(loginProfileType(type)).toBe(false);
    for (const place of ['host', 'vm'] as const) {
      expect(() => createRouteResolver({ placeOf: () => place }).routeOf({ machine: 'local', type, accountId: 'default' })).toThrow(/未登记/);
    }
  }
});

describe('backfillAccountPlaces 首次填充（4 来源 × 7 类 × 3 旧全局设置）', () => {
  it.each([undefined, 'direct', 'wsl2'] as const)('oldPlacement=%s：4 来源 × 7 类严格按规则填充', async oldPlacement => {
    const home = makeTempHome();
    const db = openDb();
    const nonIso = (sub: string) => {
      const p = path.join(home, 'normal-accounts', sub);
      fs.mkdirSync(p, { recursive: true });
      return p;
    };
    const iso = (type: string, id: string) => {
      const p = path.join(isolatedAccountsRoot(type), id);
      fs.mkdirSync(p, { recursive: true });
      return p;
    };

    const bindingsMap = new Map<string, string | null>();
    const setBinding = (type: string, id: string, ns: string | null) => bindingsMap.set(`${type}:${id}`, ns);

    // 1. Claude（非 kiro）4 种来源
    db.write([
      { op: 'add', family: 'claude', account: { id: 'cliso', dir: iso('claude', 'cliso'), label: 'cliso', createdAt: 1 } },
      { op: 'add', family: 'claude', account: { id: 'clnone', dir: nonIso('clnone'), label: 'clnone', createdAt: 2 } },
      { op: 'add', family: 'claude', account: { id: 'cldirect', dir: nonIso('cldirect'), label: 'cldirect', createdAt: 3 } },
      { op: 'add', family: 'claude', account: { id: 'clnode', dir: nonIso('clnode'), label: 'clnode', createdAt: 4 } },
    ]);
    setBinding('claude', 'cldirect', DIRECT_NAMESPACE_ID);
    setBinding('claude', 'clnode', 'ns-proxy');

    // 2. Kiro（family=claude, api.kind='kiro'）4 种来源
    db.write([
      { op: 'add', family: 'claude', account: { id: 'kriso', dir: iso('kirocli', 'kriso'), label: 'kriso', createdAt: 1 }, api: { kind: 'kiro' } },
      { op: 'add', family: 'claude', account: { id: 'krnone', dir: nonIso('krnone'), label: 'krnone', createdAt: 2 }, api: { kind: 'kiro' } },
      { op: 'add', family: 'claude', account: { id: 'krdirect', dir: nonIso('krdirect'), label: 'krdirect', createdAt: 3 }, api: { kind: 'kiro' } },
      { op: 'add', family: 'claude', account: { id: 'krnode', dir: nonIso('krnode'), label: 'krnode', createdAt: 4 }, api: { kind: 'kiro' } },
    ]);
    setBinding('kirocli', 'krdirect', DIRECT_NAMESPACE_ID);
    setBinding('kirocli', 'krnode', 'ns-proxy');

    // 3. Agy 4 种来源
    db.write([
      { op: 'add', family: 'agy', account: { id: 'agiso', dir: iso('agy', 'agiso'), label: 'agiso', createdAt: 1 } },
      { op: 'add', family: 'agy', account: { id: 'agnone', dir: nonIso('agnone'), label: 'agnone', createdAt: 2 } },
      { op: 'add', family: 'agy', account: { id: 'agdirect', dir: nonIso('agdirect'), label: 'agdirect', createdAt: 3 } },
      { op: 'add', family: 'agy', account: { id: 'agnode', dir: nonIso('agnode'), label: 'agnode', createdAt: 4 } },
    ]);
    setBinding('agy', 'agdirect', DIRECT_NAMESPACE_ID);
    setBinding('agy', 'agnode', 'ns-proxy');

    // 4-7. Codex 和三类本机引擎，各 4 种来源
    for (const fam of ['codex', 'pi', 'dsh', 'codebuddy'] as const) {
      const extra = fam === 'pi' ? { provider: 'openai', authType: 'apiKey' as const } : {};
      db.write([
        { op: 'add', family: fam, account: { id: `${fam}iso`, dir: iso(fam, `${fam}iso`), label: 'iso', createdAt: 1, ...extra } },
        { op: 'add', family: fam, account: { id: `${fam}none`, dir: nonIso(`${fam}none`), label: 'none', createdAt: 2, ...extra } },
        { op: 'add', family: fam, account: { id: `${fam}direct`, dir: nonIso(`${fam}direct`), label: 'direct', createdAt: 3, ...extra } },
        { op: 'add', family: fam, account: { id: `${fam}node`, dir: nonIso(`${fam}node`), label: 'node', createdAt: 4, ...extra } },
      ]);
      setBinding(fam, `${fam}direct`, DIRECT_NAMESPACE_ID);
      setBinding(fam, `${fam}node`, 'ns-proxy');
    }
    await db.directoriesReady();
    clearPlacesForBackfill(db);

    const logs: string[] = [];
    const bindings = { namespaceOf: (ref: AccountRef) => bindingsMap.get(`${ref.type}:${ref.accountId}`) ?? null };
    backfillAccountPlaces({ db, bindings, oldPlacement, log: line => logs.push(line) });

    // 日志只写一行，按类型和数量统计，不含任何账号编号
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('claude(');
    expect(logs[0]).toContain('kiro(');
    expect(logs[0]).not.toContain('clnode');
    expect(logs[0]).not.toContain('kriso');

    const expectUnbound = oldPlacement === 'wsl2' ? null : 'host';

    // 默认 Claude 账号始终为 host
    expect(db.placeOf({ family: 'claude', id: 'default' })).toBe('host');

    // 只有登记支持虚拟机的引擎才把隔离目录回填为 vm。
    for (const [kind, type] of engines) {
      const family = ACCOUNT_KIND_FAMILY[kind];
      const prefix = kind === 'claude' ? 'cl' : kind === 'kiro' ? 'kr' : kind === 'agy' ? 'ag' : kind;
      expect(db.placeOf({ family, id: `${prefix}iso` })).toBe(supportsVm(type) ? 'vm' : expectUnbound);
      expect(db.placeOf({ family, id: `${prefix}direct` })).toBe('host');
      expect(db.placeOf({ family, id: `${prefix}node` })).toBeNull();
      expect(db.placeOf({ family, id: `${prefix}none` })).toBe(expectUnbound);
    }

    // 绑着节点的账号经 RouteResolver 报“请先选择运行位置”，其他账号不受影响
    const places = accountPlacesSource(() => db);
    const resolver = createRouteResolver({
      placeOf: places.placeOf,
      onPlaceChange: places.onPlaceChange,
      bindings: { namespaceOf: bindings.namespaceOf, onChange: () => () => {} },
    });
    expect(resolver.routeOf({ machine: 'local', type: 'claude', accountId: 'default' })).toEqual({ place: 'host' });
    expect(resolver.routeOf({ machine: 'local', type: 'claude', accountId: 'cldirect' })).toEqual({ place: 'host' });
    let nodeErr: unknown;
    try {
      resolver.routeOf({ machine: 'local', type: 'claude', accountId: 'clnode' });
    } catch (e) { nodeErr = e; }
    expect(nodeErr).toBeInstanceOf(EngineFault);
    expect((nodeErr as EngineFault).code).toBe('ACCOUNT_UNAVAILABLE');
    expect((nodeErr as EngineFault).message).toBe('请先选择运行位置');
  });

  it('可重复执行且不改用户后来选的值；默认 Claude 无行时也不报“账号不存在”', () => {
    const home = makeTempHome();
    const db = openDb();
    const normalDir = path.join(home, 'normal', 'acc1');
    fs.mkdirSync(normalDir, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', account: { id: 'acc1', dir: normalDir, label: 'acc1', createdAt: 1 } },
    ]);
    clearPlacesForBackfill(db);

    const bindings = { namespaceOf: () => null };
    const first = backfillAccountPlaces({ db, bindings, oldPlacement: 'direct', log: () => {} });
    expect(first.updated).toBeGreaterThan(0);
    expect(db.selectedPlace({ family: 'claude', id: 'acc1' })).toBe('host');

    // 用户手动把 acc1 改成 vm 后，再次执行首次填充不得改回 host
    db.setPlace({ family: 'claude', id: 'acc1' }, 'vm');
    const second = backfillAccountPlaces({ db, bindings, oldPlacement: 'direct', log: () => {} });
    expect(second.updated).toBe(0);
    expect(db.selectedPlace({ family: 'claude', id: 'acc1' })).toBe('vm');

    // 即使 placeOf 返回 undefined，默认 Claude 账号也不报“账号不存在”
    const noRowResolver = createRouteResolver({ placeOf: () => undefined });
    expect(noRowResolver.routeOf({ machine: 'local', type: 'claude', accountId: 'default' })).toEqual({ place: 'host' });
    expect(() => noRowResolver.routeOf({ machine: 'local', type: 'claude', accountId: 'missingid' })).toThrow(/账号不存在/);
  });

  it('网络配置损坏无法读取绑定时，非隔离账号全部留空（绝不悄悄填 host），隔离账号仍填 vm', async () => {
    const home = makeTempHome();
    const db = openDb();
    const isoDir = path.join(isolatedAccountsRoot('claude'), 'iso1');
    const normalDir = path.join(home, 'normal', 'norm1');
    fs.mkdirSync(isoDir, { recursive: true });
    fs.mkdirSync(normalDir, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', account: { id: 'iso1', dir: isoDir, label: 'iso', createdAt: 1 } },
      { op: 'add', family: 'claude', account: { id: 'norm1', dir: normalDir, label: 'normal', createdAt: 2 } },
    ]);
    await db.directoriesReady();
    clearPlacesForBackfill(db);

    backfillAccountPlaces({ db, bindings: undefined, oldPlacement: 'direct', log: () => {} });
    expect(db.placeOf({ family: 'claude', id: 'iso1' })).toBe('vm');
    expect(db.placeOf({ family: 'claude', id: 'norm1' })).toBeNull();
  });
});

describe('返工项 3 & 5：新插入账号默认 place、不绕过已有节点绑定、读库异常不吞成不存在/本机、订阅迟挂', () => {
  it('七类账号经 op=add 新增后不重启即可解析位置；已有节点绑定则留空；restore/replaceMoved 不改已有 place', async () => {
    const home = makeTempHome();
    const db = openDb();
    const boundNodes = new Set<string>(['claude:clbound', 'codex:cxbound']);
    db.setNodeBindingCheck((family, id) => (boundNodes.has(`${family}:${id}`) ? 'node' : 'none'));

    const nonIso = (sub: string) => {
      const p = path.join(home, 'live-accounts', sub);
      fs.mkdirSync(p, { recursive: true });
      return p;
    };
    const iso = (type: string, id: string) => {
      const p = path.join(isolatedAccountsRoot(type), id);
      fs.mkdirSync(p, { recursive: true });
      return p;
    };

    // 新增七类账号（不传 place），无需重启或再次 backfill
    db.write([
      { op: 'add', family: 'claude', account: { id: 'clvm', dir: iso('claude', 'clvm'), label: 'clvm', createdAt: 1 } },
      { op: 'add', family: 'claude', account: { id: 'clhost', dir: nonIso('clhost'), label: 'clhost', createdAt: 2 } },
      { op: 'add', family: 'claude', account: { id: 'clbound', dir: nonIso('clbound'), label: 'clbound', createdAt: 3 } },
      { op: 'add', family: 'claude', account: { id: 'krvm', dir: iso('kirocli', 'krvm'), label: 'krvm', createdAt: 4 }, api: { kind: 'kiro' } },
      { op: 'add', family: 'agy', account: { id: 'agvm', dir: iso('agy', 'agvm'), label: 'agvm', createdAt: 5 } },
      { op: 'add', family: 'agy', account: { id: 'aghost', dir: nonIso('aghost'), label: 'aghost', createdAt: 6 } },
      { op: 'add', family: 'codex', account: { id: 'cxhost', dir: nonIso('cxhost'), label: 'cxhost', createdAt: 7 } },
      { op: 'add', family: 'codex', account: { id: 'cxbound', dir: nonIso('cxbound'), label: 'cxbound', createdAt: 8 } },
      { op: 'add', family: 'pi', account: { id: 'pihost', dir: nonIso('pihost'), label: 'pihost', createdAt: 9, provider: 'openai', authType: 'apiKey' } },
      { op: 'add', family: 'dsh', account: { id: 'dshhost', dir: nonIso('dshhost'), label: 'dshhost', createdAt: 10 } },
      { op: 'add', family: 'codebuddy', account: { id: 'cbhost', dir: nonIso('cbhost'), label: 'cbhost', createdAt: 11 } },
    ]);

    const places = accountPlacesSource(() => db);
    const resolver = createRouteResolver({
      placeOf: places.placeOf,
      onPlaceChange: places.onPlaceChange,
      bindings: { namespaceOf: () => DIRECT_NAMESPACE_ID, onChange: () => () => {} },
    });

    await db.directoriesReady();
    // 隔离目录（Claude / Kiro / Agy）→ vm
    expect(resolver.routeOf({ machine: 'local', type: 'claude', accountId: 'clvm' })).toEqual({ place: 'vm', via: 'direct' });
    expect(resolver.routeOf({ machine: 'local', type: 'kirocli', accountId: 'krvm' })).toEqual({ place: 'vm', via: 'direct' });
    expect(resolver.routeOf({ machine: 'local', type: 'agy', accountId: 'agvm' })).toEqual({ place: 'vm', via: 'direct' });
    // 非隔离目录（无节点绑定）→ host
    for (const [type, id] of [
      ['claude', 'clhost'], ['agy', 'aghost'], ['codex', 'cxhost'], ['pi', 'pihost'], ['dsh', 'dshhost'], ['codebuddy', 'cbhost'],
    ] as const) {
      expect(resolver.routeOf({ machine: 'local', type, accountId: id })).toEqual({ place: 'host' });
    }
    // 同编号已有节点绑定 → 留空，绝不悄悄绕过节点
    expect(db.placeOf({ family: 'claude', id: 'clbound' })).toBeNull();
    expect(db.placeOf({ family: 'codex', id: 'cxbound' })).toBeNull();
    expect(() => resolver.routeOf({ machine: 'local', type: 'claude', accountId: 'clbound' })).toThrow(/请先选择运行位置/);
    expect(() => resolver.routeOf({ machine: 'local', type: 'codex', accountId: 'cxbound' })).toThrow(/请先选择运行位置/);

    // 软移除再 restore 不改已有 place
    db.write([{ op: 'remove', key: { family: 'claude', id: 'clvm' }, at: 100 }]);
    db.write([{ op: 'restore', key: { family: 'claude', id: 'clvm' } }]);
    expect(db.selectedPlace({ family: 'claude', id: 'clvm' })).toBe('vm');
  });

  it('accountPlacesSource：账号库未打开或读库抛错显式报“账号位置暂时读不出”（连默认 Claude 也不落本机）；开库前订阅经 attach() 补挂生效', async () => {
    makeTempHome();
    let currentDb: AccountDatabase | null = null;
    const places = accountPlacesSource(() => currentDb);
    const resolver = createRouteResolver({ placeOf: places.placeOf, onPlaceChange: places.onPlaceChange });

    // 1. 库未打开时：包括 default Claude 在内一律报“账号位置暂时读不出”，不得当成不存在或本机
    let err: unknown;
    try { resolver.routeOf({ machine: 'local', type: 'claude', accountId: 'default' }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(EngineFault);
    expect((err as EngineFault).code).toBe('ACCOUNT_UNAVAILABLE');
    expect((err as EngineFault).message).toBe('账号位置暂时读不出');

    // 2. 在库打开之前注册 onPlaceChange，打开并 attach() 后变更通知不得丢失
    const received: AccountRef[][] = [];
    const off = places.onPlaceChange(refs => received.push(refs));
    currentDb = openDb();
    places.attach();
    currentDb.setPlace({ family: 'claude', id: 'default' }, 'host');
    expect(received.flat()).toContainEqual({ machine: 'local', type: 'claude', accountId: 'default' });
    off();

    // 3. 读库抛错（例如库已关闭）时同样报“账号位置暂时读不出”，不得吞成 undefined
    currentDb.close();
    let closedErr: unknown;
    try { resolver.routeOf({ machine: 'local', type: 'claude', accountId: 'default' }); } catch (e) { closedErr = e; }
    expect(closedErr).toBeInstanceOf(EngineFault);
    expect((closedErr as EngineFault).code).toBe('ACCOUNT_UNAVAILABLE');
    expect((closedErr as EngineFault).message).toBe('账号位置暂时读不出');
  });

  it('返工项 5 & 9：网络配置读不出时新账号留空（显式 place 不受影响）且恢复后可补填；单账号读绑定抛错记可区分日志，首次填充将读不出与未设置分开计数', () => {
    const home = makeTempHome();
    const db = openDb();
    const nonIso = (sub: string) => {
      const p = path.join(home, 'unreadable-accounts', sub);
      fs.mkdirSync(p, { recursive: true });
      return p;
    };
    const iso = (type: string, id: string) => {
      const p = path.join(isolatedAccountsRoot(type), id);
      fs.mkdirSync(p, { recursive: true });
      return p;
    };

    // 1) 网络配置完全读不出（!topology -> bindings 为 undefined）：
    // 非隔离新增账号必须留空，隔离目录仍为 vm，显式传入 place 不受影响
    const checkerMissing = createNodeBindingChecker(undefined);
    expect(checkerMissing('claude', 'c1')).toBe('unreadable');
    db.setNodeBindingCheck(checkerMissing);
    db.write([
      { op: 'add', family: 'claude', account: { id: 'cnew1', dir: nonIso('cnew1'), label: 'n1', createdAt: 1 } },
      { op: 'add', family: 'claude', account: { id: 'cexplicit', dir: nonIso('cexplicit'), label: 'e1', createdAt: 2 }, place: 'host' },
      { op: 'add', family: 'claude', account: { id: 'ciso', dir: iso('claude', 'ciso'), label: 'i1', createdAt: 3 } },
    ]);
    expect(db.placeOf({ family: 'claude', id: 'cnew1' })).toBeNull();
    expect(db.selectedPlace({ family: 'claude', id: 'cexplicit' })).toBe('host');
    expect(db.selectedPlace({ family: 'claude', id: 'ciso' })).toBe('vm');

    // 2) 单个账号读绑定抛错（新增账号）：返回 'unreadable'、留空、并记一条仅含类型与账号编号的可区分日志
    const addLogs: string[] = [];
    const checkerThrow = createNodeBindingChecker({
      namespaceOf(ref) {
        if (ref.accountId === 'cthrow') throw new Error('secret-token-should-not-leak / user@example.com');
        if (ref.accountId === 'cbound') return 'ns-proxy';
        return null;
      },
    }, line => addLogs.push(line));
    expect(checkerThrow('claude', 'cbound')).toBe('node');
    expect(checkerThrow('claude', 'cgood')).toBe('none');
    expect(checkerThrow('claude', 'cthrow')).toBe('unreadable');
    expect(addLogs).toHaveLength(1);
    expect(addLogs[0]).toContain('新增账号读取网络绑定失败');
    expect(addLogs[0]).toContain('type=claude');
    expect(addLogs[0]).toContain('id=cthrow');
    expect(addLogs[0]).not.toContain('secret-token');
    expect(addLogs[0]).not.toContain('user@example.com');

    addLogs.length = 0;
    db.setNodeBindingCheck(checkerThrow);
    db.write([
      { op: 'add', family: 'claude', account: { id: 'cthrow', dir: nonIso('cthrow'), label: 't1', createdAt: 4 } },
      { op: 'add', family: 'claude', account: { id: 'cbound', dir: nonIso('cbound'), label: 'b1', createdAt: 5 } },
      { op: 'add', family: 'claude', account: { id: 'cgood', dir: nonIso('cgood'), label: 'ok1', createdAt: 6 } },
    ]);
    expect(db.placeOf({ family: 'claude', id: 'cthrow' })).toBeNull();
    expect(db.placeOf({ family: 'claude', id: 'cbound' })).toBeNull();
    expect(db.selectedPlace({ family: 'claude', id: 'cgood' })).toBe('host');
    expect(addLogs).toHaveLength(1);
    expect(addLogs[0]).toContain('type=claude');
    expect(addLogs[0]).toContain('id=cthrow');

    // 3) 首次填充把“读不出”和“未设置”分开计数，单账号读绑定抛错时记一条可区分日志（仅含类型与编号）
    const bfLogs: string[] = [];
    const summary = backfillAccountPlaces({
      db,
      bindings: {
        namespaceOf(ref) {
          if (ref.accountId === 'cthrow') throw new Error('boom-secret@mail.test');
          if (ref.accountId === 'cbound') return 'ns-proxy';
          return null;
        },
      },
      oldPlacement: 'direct',
      log: line => bfLogs.push(line),
    });
    // cnew1 恢复后被补成 host；cbound 绑了节点记 unset=1；cthrow 读绑定抛错记 unreadable=1
    expect(db.selectedPlace({ family: 'claude', id: 'cnew1' })).toBe('host');
    expect(db.placeOf({ family: 'claude', id: 'cbound' })).toBeNull();
    expect(db.placeOf({ family: 'claude', id: 'cthrow' })).toBeNull();
    expect(summary.byCategory.claude.unset).toBe(1);
    expect(summary.byCategory.claude.unreadable).toBe(1);
    expect(bfLogs.some(l => l.includes('首次填充读取网络绑定失败') && l.includes('type=claude') && l.includes('id=cthrow') && !l.includes('boom-secret'))).toBe(true);
    expect(bfLogs.some(l => l.includes('首次运行位置填充') && l.includes('unset=1,unreadable=1'))).toBe(true);
  });
});
