import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DIRECT_NAMESPACE_ID } from '@cosyee/shared';
import type { AccountDeltaMessage, AccountFamilyStates, AccountKey } from '@cosyee/shared';
import { isolatedAccountsRoot } from './isolated.js';
import { AccountDatabase } from './database.js';
import { AccountService } from './account-service.js';
import { createRouteResolver } from './route.js';
import { EngineFault } from '../engine/contract.js';
import { Scheduler } from '../scheduler/engine.js';

describe('AccountService place APIs', () => {
  let root: string;
  const cleanups: Array<() => void | Promise<void>> = [];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-account-place-'));
    vi.stubEnv('COSYEE_HOME', root);
  });

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function createService() {
    const db = new AccountDatabase({ file: ':memory:' });
    cleanups.push(() => db.close());
    const scheduler = new Scheduler();
    cleanups.push(async () => { await scheduler.shutdown(); });
    const source = () => ({
      supportsSnapshotRefresh: () => false,
      refreshSnapshot: async () => false,
      isLoggingIn: () => false,
    });
    const state = { installed: false, duplicates: 0 };
    const families: AccountFamilyStates = {
      claude: state, agy: state, codex: state, dsh: state, pi: state,
      codebuddy: { ...state, localImport: { available: false, added: false, nickname: null } },
    };
    const messages: AccountDeltaMessage[] = [];
    const service = new AccountService({
      db,
      scheduler,
      sources: {
        claude: { isLoggingIn: () => false, currentUsageGeneration: () => undefined, observeStatus: async () => false },
        agy: source(), codex: source(), dsh: source(), pi: source(), codebuddy: source(),
      },
      families: () => families,
      running: () => 0,
      occupied: () => false,
      broadcast: msg => messages.push(msg),
      usage: async () => null,
      balance: async () => null,
      record: () => {},
      cleanupKiro: async () => 'retry',
    });
    cleanups.push(() => service.stop());
    return { db, service, messages };
  }

  it('reads, updates, seeds places and notifies onPlaceChange subscribers', async () => {
    const { db, service } = createService();
    const a1: AccountKey = { family: 'claude', id: 'acct1' };
    const a2: AccountKey = { family: 'claude', id: 'acct2' };
    for (const id of [a1.id, a2.id]) fs.mkdirSync(path.join(root, id));
    db.setNodeBindingCheck(() => 'node');
    db.write([
      { op: 'add', family: 'claude', account: { id: 'acct1', label: 'A1', dir: path.join(root, 'acct1'), createdAt: 1 } },
      { op: 'add', family: 'claude', account: { id: 'acct2', label: 'A2', dir: path.join(root, 'acct2'), createdAt: 2 } },
    ]);
    await db.directoriesReady();
    db.setNodeBindingCheck(undefined);

    const notified: AccountKey[][] = [];
    const off = service.onPlaceChange(keys => notified.push([...keys]));

    expect(service.placeOf({ family: 'claude', id: 'nonexistent' })).toBeUndefined();
    expect(service.placeOf(a1)).toBeNull();
    service.setPlace(a1, 'vm');
    expect(db.selectedPlace(a1)).toBe('vm');
    expect(service.placeOf(a1)).toBeNull(); // 本机目录不能按虚拟机位置路由
    expect(notified).toEqual([[a1]]);

    // 相同值不重复通知
    service.setPlace(a1, 'vm');
    expect(notified).toHaveLength(1);

    // seedPlaces 只补 NULL 并通知被补齐的键
    service.seedPlaces([{ key: a1, place: 'host' }, { key: a2, place: 'host' }]);
    expect(db.selectedPlace(a1)).toBe('vm');
    expect(service.placeOf(a1)).toBeNull();
    expect(service.placeOf(a2)).toBe('host');
    expect(notified).toEqual([[a1], [a2]]);

    // 取消订阅后不再收到通知
    off();
    service.setPlace(a2, 'vm');
    expect(db.selectedPlace(a2)).toBe('vm');
    expect(service.placeOf(a2)).toBeNull();
    expect(notified).toHaveLength(2);

    // 停机后拒绝操作
    const onAfterStop = vi.fn();
    service.onPlaceChange(onAfterStop);
    service.stop();
    expect(() => service.placeOf(a1)).toThrow();
    expect(() => service.setPlace(a1, 'host')).toThrow();
    expect(onAfterStop).not.toHaveBeenCalled();
  });

  it('复核返工 4：真实 AccountDatabase.placeOf 直接接 createRouteResolver，区分 ACCOUNT_NOT_FOUND、ACCOUNT_UNAVAILABLE 和正常路线', async () => {
    const db = new AccountDatabase({ file: ':memory:' });
    cleanups.push(() => db.close());

    const unsetKey: AccountKey = { family: 'claude', id: 'acctunset' };
    const hostKey: AccountKey = { family: 'claude', id: 'accthost' };
    const vmKey: AccountKey = { family: 'claude', id: 'acctvm' };
    const removedKey: AccountKey = { family: 'claude', id: 'acctremoved' };

    const vmDir = path.join(isolatedAccountsRoot('claude'), vmKey.id);
    fs.mkdirSync(vmDir, { recursive: true });
    for (const name of ['u', 'h', 'r']) fs.mkdirSync(path.join(root, name));
    db.setNodeBindingCheck((_f, id) => (id === unsetKey.id ? 'node' : 'none'));
    db.write([
      { op: 'add', family: 'claude', account: { id: unsetKey.id, label: 'Unset', dir: path.join(root, 'u'), createdAt: 1 } },
      { op: 'add', family: 'claude', account: { id: hostKey.id, label: 'Host', dir: path.join(root, 'h'), createdAt: 2 } },
      { op: 'add', family: 'claude', account: { id: vmKey.id, label: 'VM', dir: vmDir, createdAt: 3 } },
      { op: 'add', family: 'claude', account: { id: removedKey.id, label: 'Removed', dir: path.join(root, 'r'), createdAt: 4 } },
    ]);
    await db.directoriesReady();
    db.setNodeBindingCheck(undefined);
    db.setPlace(hostKey, 'host');
    db.setPlace(vmKey, 'vm');
    db.setPlace(removedKey, 'host');
    db.write([{ op: 'remove', key: removedKey, at: 10 }]);

    const resolver = createRouteResolver({
      placeOf: ref => db.placeOf({ family: ref.type as AccountKey['family'], id: ref.accountId }),
      bindings: {
        namespaceOf: ref => (ref.accountId === vmKey.id ? DIRECT_NAMESPACE_ID : null),
        onChange: () => () => {},
      },
    });

    // 不存在或已移除 -> ACCOUNT_NOT_FOUND
    for (const id of ['neverexisted', removedKey.id]) {
      try {
        resolver.routeOf({ machine: 'local', type: 'claude', accountId: id });
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(EngineFault);
        expect((err as EngineFault).code).toBe('ACCOUNT_NOT_FOUND');
      }
    }

    // 存在但未填位置 -> ACCOUNT_UNAVAILABLE
    try {
      resolver.routeOf({ machine: 'local', type: 'claude', accountId: unsetKey.id });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(EngineFault);
      expect((err as EngineFault).code).toBe('ACCOUNT_UNAVAILABLE');
    }

    // 正常路线
    expect(resolver.routeOf({ machine: 'local', type: 'claude', accountId: hostKey.id })).toEqual({ place: 'host' });
    expect(resolver.routeOf({ machine: 'local', type: 'claude', accountId: vmKey.id })).toEqual({ place: 'vm', via: 'direct' });
  });
});
