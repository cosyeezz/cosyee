import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ACCOUNT_KIND_ENGINE, ACCOUNT_KIND_FAMILY, MAIN_ENGINE_IDS, supportsVm, DIRECT_NAMESPACE_ID, type AccountRef } from '@cosyee/shared';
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

function sqlOf(db: AccountDatabase) {
  return (db as unknown as { db: import('node:sqlite').DatabaseSync }).db;
}

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  vi.unstubAllEnvs();
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it('目录核验提交前不等锁，通知监听器重入时恢复正常等待', async () => {
  const dir = makeTempHome(), db = openDb();
  const key = { family: 'claude', id: 'probe' } as const;
  const sql = sqlOf(db);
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
    db.setPlace(key, 'vm', 'vm-a');
  });
  await db.directoriesReady();
  spy.mockRestore();
  expect(waits).toEqual([5000]);
  expect(begins).toEqual([0, 5000]);
  expect(db.selectedPlace(key)).toBe('vm');
  expect(db.placeOf(key)).toBeNull();
  expect(timeout()).toBe(5000);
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
  const place = enabled ? 'vm' : 'host';
  db.write([{ op: 'add', place, vmId: enabled ? 'vm-a' : undefined, directoryPlace: place, family, account: { id, dir, label: '', createdAt: 1,
    ...(kind === 'pi' && { provider: 'openai', authType: 'apiKey' as const }) },
    ...(kind === 'kiro' && { api: { kind: 'kiro' as const } }) }]);
  expect(db.placeOf({ family, id })).toBe(place);
  const source = accountPlacesSource(() => db);
  expect(source.vmIdOf({ machine: 'local', type, accountId: id })).toBe(enabled ? 'vm-a' : undefined);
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
  db.write(dirs.map((dir, i) => ({ op: 'add' as const, family: 'codex' as const, place: 'host' as const,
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

it.each([undefined, 'direct', 'wsl2'] as const)('旧模式 %s：目录核验和网络绑定都不能代选位置', async oldPlacement => {
  const home = makeTempHome(), db = openDb();
  const bindings = { namespaceOf: () => DIRECT_NAMESPACE_ID };
  db.setNodeBindingCheck(createNodeBindingChecker(bindings));
  for (const id of ['normal', 'isolated']) {
    const dir = path.join(id === 'normal' ? home : isolatedAccountsRoot('claude'), id);
    fs.mkdirSync(dir, { recursive: true });
    db.write([{ op: 'add', family: 'claude', account: { id, dir, label: '', createdAt: 1 } }]);
  }
  await db.directoriesReady();
  expect(backfillAccountPlaces({ db, bindings, legacyVmId: 'old', oldPlacement, log: vi.fn() }).updated).toBe(0);
  for (const id of ['normal', 'isolated', 'default']) {
    const key = { family: 'claude', id } as const;
    expect(db.selectedPlace(key)).toBeNull();
    expect(db.placeOf(key)).toBeNull();
    expect(db.readable(key)).toBeUndefined();
  }
});

it('仅旧 VM 的明确绑定补编号；同族冲突、无绑定、读失败、已选和移除均跳过', () => {
  const home = makeTempHome(), db = openDb();
  const key = (id: string) => ({ family: 'claude' as const, id });
  for (const id of ['direct', 'node', 'unbound', 'error', 'conflict', 'chosen', 'removed', 'host']) {
    db.write([{ op: 'add', family: 'claude', account: { id, dir: path.join(home, id), label: '', createdAt: 1 },
      directoryPlace: id === 'host' ? 'host' : 'vm', place: id === 'host' ? 'host' : 'vm', vmId: id === 'host' ? undefined : 'other',
      ...(id === 'conflict' && { api: { kind: 'kiro' as const } }) }]);
  }
  db.write([{ op: 'remove', key: key('removed'), at: 10 }]);
  sqlOf(db).exec("UPDATE accounts SET vm_id=NULL WHERE id!='chosen'");
  const log = vi.fn();
  const bindings = { namespaceOf(ref: AccountRef) {
    if (ref.accountId === 'error') throw new Error('sensitive');
    if (ref.accountId === 'unbound') return null;
    return ref.accountId === 'node' || ref.type === 'kirocli' ? 'line' : DIRECT_NAMESPACE_ID;
  } };
  expect(db.placeOf(key('direct'))).toBeNull();
  expect(db.readable(key('direct'))).toBeUndefined();
  expect(backfillAccountPlaces({ db, bindings, log }).updated).toBe(0);
  expect(backfillAccountPlaces({ db, legacyVmId: 'old', log }).updated).toBe(0);
  const result = backfillAccountPlaces({ db, bindings, legacyVmId: 'old', log });
  expect(result.updated).toBe(2);
  expect(result.byCategory.claude.unreadable).toBe(1);
  expect(JSON.stringify(log.mock.calls)).not.toContain('sensitive');
  for (const id of ['direct', 'node']) {
    expect(db.placeOf(key(id))).toBe('vm');
    expect(db.vmIdOf(key(id))).toBe('old');
  }
  for (const id of ['unbound', 'error', 'conflict', 'removed', 'host']) expect(db.get(key(id))?.vmId).toBeUndefined();
  expect(db.vmIdOf(key('chosen'))).toBe('other');
  expect(backfillAccountPlaces({ db, bindings, legacyVmId: 'different', log }).updated).toBe(0);
  expect(db.vmIdOf(key('direct'))).toBe('old');
});

it('位置数据源：读库失败不回落，延迟订阅可收到 VM 到 VM 的变更', () => {
  const home = makeTempHome();
  let db: AccountDatabase | null = null;
  const source = accountPlacesSource(() => db);
  const ref = { machine: 'local', type: 'claude', accountId: 'probe' };
  const resolver = createRouteResolver(source);
  expect(() => resolver.routeOf({ ...ref, accountId: 'default' })).toThrow('账号位置暂时读不出');
  expect(() => source.vmIdOf(ref)).toThrow('账号位置暂时读不出');
  const received: AccountRef[][] = [];
  const off = source.onPlaceChange(refs => received.push(refs));
  db = openDb();
  db.write([{ op: 'add', family: 'claude', place: 'vm', vmId: 'first', directoryPlace: 'vm',
    account: { id: ref.accountId, dir: home, label: '', createdAt: 1 } }]);
  source.attach();
  db.setPlace({ family: 'claude', id: ref.accountId }, 'vm', 'second');
  expect(received.flat()).toContainEqual(ref);
  expect(source.vmIdOf({ ...ref, machine: 'remote' })).toBeUndefined();
  expect(resolver.routeOf(ref)).toEqual({ place: 'vm', via: 'unset', vmId: 'second' });
  off();
  db.close();
  expect(() => resolver.routeOf(ref)).toThrow('账号位置暂时读不出');
  expect(() => source.vmIdOf(ref)).toThrow('账号位置暂时读不出');
});
