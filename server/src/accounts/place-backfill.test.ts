import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DIRECT_NAMESPACE_ID, type AccountRef } from '@cosyee/shared';
import { EngineFault } from '../engine/contract.js';
import { AccountDatabase } from './database.js';
import { isolatedAccountsRoot } from './isolated.js';
import { accountPlacesSource, backfillAccountPlaces } from './place-backfill.js';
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

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  vi.unstubAllEnvs();
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('backfillAccountPlaces 首次填充（4 来源 × 7 类 × 3 旧全局设置）', () => {
  it.each([undefined, 'direct', 'wsl2'] as const)('oldPlacement=%s：4 来源 × 7 类严格按规则填充', oldPlacement => {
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

    // 4-7. 只能本机的四类（codex / pi / dsh / codebuddy）各 4 种来源，绝不填 vm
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

    // Claude / Kiro / Agy：隔离目录 → vm；直连 → host；节点 → null；无绑定按 oldPlacement
    for (const [family, prefix] of [['claude', 'cl'], ['claude', 'kr'], ['agy', 'ag']] as const) {
      expect(db.placeOf({ family, id: `${prefix}iso` })).toBe('vm');
      expect(db.placeOf({ family, id: `${prefix}direct` })).toBe('host');
      expect(db.placeOf({ family, id: `${prefix}node` })).toBeNull();
      expect(db.placeOf({ family, id: `${prefix}none` })).toBe(expectUnbound);
    }

    // Codex / Pi / DSH / CodeBuddy：绝不填 vm；直连 → host；节点 → null；无绑定按 oldPlacement
    for (const fam of ['codex', 'pi', 'dsh', 'codebuddy'] as const) {
      expect(db.placeOf({ family: fam, id: `${fam}iso` })).toBe(expectUnbound);
      expect(db.placeOf({ family: fam, id: `${fam}direct` })).toBe('host');
      expect(db.placeOf({ family: fam, id: `${fam}node` })).toBeNull();
      expect(db.placeOf({ family: fam, id: `${fam}none` })).toBe(expectUnbound);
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

    const bindings = { namespaceOf: () => null };
    const first = backfillAccountPlaces({ db, bindings, oldPlacement: 'direct', log: () => {} });
    expect(first.updated).toBeGreaterThan(0);
    expect(db.placeOf({ family: 'claude', id: 'acc1' })).toBe('host');

    // 用户手动把 acc1 改成 vm 后，再次执行首次填充不得改回 host
    db.setPlace({ family: 'claude', id: 'acc1' }, 'vm');
    const second = backfillAccountPlaces({ db, bindings, oldPlacement: 'direct', log: () => {} });
    expect(second.updated).toBe(0);
    expect(db.placeOf({ family: 'claude', id: 'acc1' })).toBe('vm');

    // 即使 placeOf 返回 undefined，默认 Claude 账号也不报“账号不存在”
    const noRowResolver = createRouteResolver({ placeOf: () => undefined });
    expect(noRowResolver.routeOf({ machine: 'local', type: 'claude', accountId: 'default' })).toEqual({ place: 'host' });
    expect(() => noRowResolver.routeOf({ machine: 'local', type: 'claude', accountId: 'missingid' })).toThrow(/账号不存在/);
  });

  it('网络配置损坏无法读取绑定时，非隔离账号全部留空（绝不悄悄填 host），隔离账号仍填 vm', () => {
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

    backfillAccountPlaces({ db, bindings: undefined, oldPlacement: 'direct', log: () => {} });
    expect(db.placeOf({ family: 'claude', id: 'iso1' })).toBe('vm');
    expect(db.placeOf({ family: 'claude', id: 'norm1' })).toBeNull();
  });
});
