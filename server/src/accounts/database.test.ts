import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sanitize, StateStore } from '../workspaces.js';
import { stateForDisk, subscribeAccounts } from './account-state.js';
import { AccountModelCatalog } from './modelCatalog.js';
import { AccountDatabase, mergeAccountRollback, type AccountCommit, type AccountDatabaseOptions, type AccountLegacy } from './database.js';

let root: string, file: string;
const connections: Array<{ close(): void }> = [];
const key = { family: 'claude', id: 'same' } as const;
const other = { family: 'codex', id: 'same' } as const;
const secret = 'private-SENTINEL-87654';
function put(name: string, value: unknown) {
  fs.mkdirSync(path.dirname(name), { recursive: true });
  fs.writeFileSync(name, JSON.stringify(value));
}
function open(options: AccountDatabaseOptions = { file }) {
  const db = new AccountDatabase(options);
  connections.push(db);
  return db;
}
function inspect() {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(file);
  connections.push(db);
  return db;
}
function account(id: string, folder = id) { return { id, label: '测试', dir: path.join(root, folder), createdAt: 1 }; }
function sample(): AccountLegacy {
  const api = account('same');
  const apiFile = path.join(api.dir, 'cosyee-api.json');
  put(apiFile, { apiKey: secret, baseUrl: `https://name:${secret}@example.org`, kiro: { method: 'builderId', keyId: 3, credentialId: 4 },
    models: { alias: { sonnet: { id: 'model', m1: true, apiKey: secret } } }, raw: secret });
  const normal = account('norm');
  put(path.join(normal.dir, 'cosyee-api.json'), { apiKey: secret, tag: '', models: {}, modelsCustom: false });
  const groupsFile = path.join(root, 'cosyee-api-groups.json');
  put(groupsFile, { kiro: { models: { fallback: 'a', secret }, response: secret } });
  const raw = {
    accounts: { list: [api, normal], active: 'same', sessions: { bound: 'norm' }, subagent: { claude: 'same' },
      pins: { bound: { kind: 'once', account: 'same' }, later: { kind: 'pin', account: 'same' } } },
    agyAccounts: { list: [account('test')] },
    codexAccounts: { list: [{ ...account('same', 'other'), identityHash: 'a'.repeat(64) }] },
    codebuddyAccounts: { list: [{ ...account('code'), source: 'browser' }] },
    dshAccounts: { list: [account('dsha')] },
    piAccounts: { list: [{ ...account('pipi'), provider: 'foo', authType: 'custom',
      baseUrl: `https://user:${secret}@example.org/${secret}?token=${secret}#${secret}` }] },
    disabledAccounts: { agy: ['test'] }, accountMaxRuns: { 'codex:same': 3 }, quotaPanelAccounts: [],
    delegateDefaultAccounts: { codex: 'default', claude: 'default' }, hiddenLocalAccounts: { codex: 'local-id' },
    lastDraftAccount: secret, sessionConfigs: { a: { token: secret } }, vault: { password: secret },
  };
  const sanitized = sanitize(raw);
  return { raw, sanitized, groupsFile, defaultDirs: { claude: path.join(root, 'local') } };
}
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'accounts-db-'));
  file = path.join(root, 'db', 'accounts.sqlite');
});
afterEach(() => {
  for (const db of connections.splice(0)) db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('账号模型持久目录', () => {
  it('合并同账号并发刷新，空结果不更新时间，普通读取不重复探测', async () => {
    const db = open({ file, legacy: sample() });
    const changed = vi.fn();
    const catalog = new AccountModelCatalog(db, changed);
    const probe = vi.fn(async () => ({ at: 99, current: null, models: [{ value: 'p/a', displayName: 'a', efforts: [] }] }));
    const load = (fresh: boolean) => catalog.load(key.family, key.id, fresh, probe);
    const [one, two] = await Promise.all([load(true), load(true)]);
    expect(two).toEqual(one);
    await expect(catalog.load(key.family, key.id, true, async () => ({ at: 101, current: null, models: [] }))).rejects.toThrow('未获取到模型');
    expect(await load(false)).toEqual(one);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledTimes(1);
  });
  it('隔离引擎、事务回滚、清空别名和下架重现后重启', () => {
    const db = open({ file, legacy: sample() });
    const generation = db.get(key)!.generation;
    const list = { at: 42, current: null, models: ['p/a','p/b'].map(value => ({ value, displayName: '原始名', efforts: [] })) };
    expect(db.saveModelCatalog(key, list, generation).models.map(m => m.displayName)).toEqual(['a','b']);
    db.saveModelCatalog(key, list, generation, 'kirocli');
    db.setModelAlias(key,'p/a','');
    db.setModelAlias(key,'p/b','常用');
    expect(db.modelAliases(key,'kirocli')['p/a']).toBe('a');
    expect(db.modelCatalog(other)).toBeNull();
    expect(() => db.saveModelCatalog(key, list, generation+1)).toThrow();
    expect(() => db.saveModelCatalog(key, { ...list, models: [] }, generation)).toThrow();
    expect(db.modelCatalog(key)?.models).toHaveLength(2);
    db.saveModelCatalog(key, { ...list, models: list.models.slice(1) }, generation);
    expect(db.modelCatalog(key)?.models).toHaveLength(1);
    db.saveModelCatalog(key, list, generation);
    db.close();
    const reopened = open();
    expect(reopened.modelAliases(key)).toEqual({ 'p/a': '', 'p/b': '常用' });
    expect(reopened.modelCatalog(key)?.models.map(m => m.displayName)).toEqual(['p/a','常用']);
  });
});

describe('AccountDatabase migration', () => {
  it('projects all six families and old defaults, leaves sessions/pins and credentials outside the db', () => {
    const legacy = sample();
    const db = open({ file, legacy });
    const fields = db.legacyFields();
    expect(fields.accounts).toEqual({ list: [account('same'), account('norm')], active: 'same' });
    expect(legacy.sanitized.accounts).toMatchObject({ sessions: { bound: 'norm', later: 'same' } });
    expect(fields.delegateDefaultAccounts).toEqual({ claude: 'default', codex: 'default', kiro: 'same' });
    expect(fields.disabledAccounts).toEqual({ agy: ['test'] });
    expect(fields.quotaPanelAccounts).toEqual([]);
    expect(fields.accountMaxRuns).toEqual({ 'codex:same': 3 });
    expect(fields.piAccounts.list[0].baseUrl).toBe('https://example.org');
    expect(db.byIdentity('codex', 'a'.repeat(64))).toEqual([other]);
    expect(db.get({ family: 'claude', id: 'default' })?.dir).toBe(path.join(root, 'local'));
    expect(db.get({ family: 'codex', id: 'default' })?.hiddenIdentity).toBe('local-id');
    expect(db.get(key)?.api).toEqual({ kind: 'kiro', authType: 'apiKey', kiroMethod: 'builderId', origin: 'https://example.org',
      models: { alias: { sonnet: { id: 'model', m1: true } } } });
    expect(db.get({ ...key, id: 'norm' })?.api).toEqual({ kind: 'api', authType: 'apiKey', tag: '', models: {}, modelsCustom: false });
    expect(db.snapshot().groups).toEqual({ kiro: { models: { fallback: 'a' } } });
    expect(db.snapshot().accounts).toHaveLength(10);
    const backup = JSON.parse(fs.readFileSync(`${file}.legacy-v1.json`, 'utf8'));
    expect(backup).toEqual(db.exportRollback());
    expect(JSON.stringify(backup)).not.toMatch(/pins|sessions|draft|credentialId|"apiKey":|keyHint|token|response/i);
    expect(fs.readFileSync(path.join(root, 'same', 'cosyee-api.json'), 'utf8')).toContain(secret);
    const events: AccountCommit[] = [];
    db.subscribe(e => events.push(e));
    const extras = { token: secret, response: secret, error: secret };
    db.write([
      { op: 'observe', key, generation: 1, value: { at: 3, login: { status: 'loggedIn', ...extras }, ...extras } },
      { op: 'observe', key, generation: 1, value: { at: 2, quota: { kind: 'kiro', info: { subscription: null, used: 5, limit: 7, resetsAt: null, ...extras } }, ...extras } },
    ]);
    expect(JSON.stringify([db.snapshot(), events])).not.toContain(secret);
    for (const name of fs.readdirSync(path.dirname(file))) {
      expect(fs.readFileSync(path.join(path.dirname(file), name)).includes(Buffer.from(secret))).toBe(false);
    }
  });
  it('does not re-open legacy files on restart or resurrect cleared lists; retains tombstones and dirs', () => {
    const legacy = sample();
    const db = open({ file, legacy });
    const backup = fs.readFileSync(`${file}.legacy-v1.json`);
    const keys = db.snapshot().accounts.filter(a => a.id !== 'default');
    db.write(keys.map(a => ({ op: 'remove', key: a, at: 42 })));
    db.close();
    fs.writeFileSync(legacy.groupsFile!, 'invalid');
    const again = open({ file, legacy });
    expect(again.revision).toBe(2);
    expect(again.snapshot().accounts).toHaveLength(3);
    expect(again.snapshot(true).accounts).toHaveLength(10);
    expect(again.get(key)).toMatchObject({ generation: 2, removedAt: 42, dir: account('same').dir });
    expect(again.legacyFields().accounts).toEqual({ list: [], active: null });
    expect(again.byTag('kiro')).toEqual([]);
    expect(() => again.write([{ op: 'add', family: key.family, account: account(key.id) }])).toThrow();
    expect(fs.readFileSync(`${file}.legacy-v1.json`)).toEqual(backup);
  });
  it.each(['profile', 'route', 'kind', 'fallback', 'registered'])(
    'loads and reopens legacy %s without inventing a default or losing session bindings', async mode => {
      const stateFile = path.join(root, 'state.json');
      const options = { file, groupsFile: null, defaultDirs: {} };
      const profile = mode === 'profile';
      const registered = mode === 'registered';
      const api = account('api1'), kiro = account('kiro1');
      put(path.join(api.dir, 'cosyee-api.json'), { apiKey: secret });
      put(path.join(kiro.dir, 'cosyee-api.json'), { apiKey: secret, kiro: { method: 'builderId', credentialId: 1, keyId: 2 } });
      const route = { backend: 'agy', accountId: 'agy1', model: 'gemini-4-pro', effort: 'low' };
      const delegated = { mode: 'delegate', delegate: {
        default: { backend: 'claude', accountId: 'api1' }, agents: { Explore: route },
      } };
      const raw = {
        accounts: { list: [account('sub1'), api, kiro], active: 'sub1',
          sessions: { later: 'sub1', keep: 'removed1', untouched: 'api1', rawOnly: 'invalid!' },
          pins: { later: { kind: 'pin', account: 'api1' }, keep: { kind: 'once', account: 'sub1' }, fresh: { kind: 'once', account: 'sub1' } },
          subagent: { claude: profile || registered ? 'sub1' : 'ghost99' } },
        agyAccounts: { list: registered ? [account('agy2'), account('agy1')] : [account('agy2')] },
        delegateDefaultAccounts: { codex: 'default' },
        ...(profile ? { currentProfile: 'p2', toolProfiles: {
          p1: { subagents: { mode: 'delegate', delegate: { default: { backend: 'claude', accountId: 'kiro1' } } } },
          p2: { subagents: delegated },
        } } : mode === 'kind' ? { subagents: { kind: 'claude' } } : mode === 'fallback' ? {} : { subagents: delegated }),
      };
      put(stateFile, raw);
      const bindings = { later: 'api1', keep: 'removed1', untouched: 'api1', fresh: 'sub1' };
      const defaults = { codex: 'default', ...(profile || registered ? { claude: 'sub1' } : {}),
        ...(profile ? { kiro: 'kiro1' } : {}), ...(profile || registered || mode === 'route' ? { api: 'api1' } : {}),
        ...(registered ? { agy: 'agy1' } : {}) };
      let backup: Buffer | undefined;
      for (let pass = 0; pass < 2; pass++) {
        const store = new StateStore(stateFile, options);
        try {
          await store.load();
          expect(store.accountDb.revision).toBe(1);
          expect(store.state.accounts.list).toEqual(raw.accounts.list);
          expect(store.state.agyAccounts.list).toEqual(raw.agyAccounts.list);
          expect(store.state.delegateDefaultAccounts).toEqual(defaults);
          expect(store.accountDb.legacyFields().delegateDefaultAccounts).toEqual(defaults);
          expect(store.state.accounts.sessions).toEqual(bindings);
          if (profile || registered || mode === 'route') {
            expect(store.state.subagents.delegate.agents?.Explore).toEqual({ backend: 'agy', group: 'agy', model: route.model, effort: 'low' });
            expect(store.state.subagents.delegate.default?.group).toBe('api');
          }
          if (profile) expect(store.state.toolProfiles.p1.subagents.delegate.default?.group).toBe('kiro');
          if (mode === 'kind') expect(store.state.subagents.delegate.default?.group).toBe('claude');
          const disk = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
          expect(disk.migrationId).toBe(store.accountDb.migrationId);
          expect(disk.accounts.sessions).toEqual(bindings);
          expect(store.accountDb.prepareRollback(disk).state.accounts.sessions).toEqual(bindings);
          const bytes = fs.readFileSync(`${file}.legacy-v1.json`);
          expect(JSON.parse(bytes.toString())).toEqual(store.accountDb.exportRollback());
          expect(bytes.toString()).not.toMatch(/sessions|pins|ghost99|rawOnly|accountId/);
          expect(bytes.toString()).not.toContain(secret);
          if (backup) expect(bytes).toEqual(backup);
          backup = bytes;
        } finally { store.closeAccounts(); }
      }
    });
  it.each([
    { kind: 'claude', mode: 'native' },
    { kind: 'claude', mode: 'delegate' },
    { kind: 'claude', delegate: { default: { backend: 'agy', accountId: 'gone2' } } },
  ])('follows main legacy route precedence for $kind with $mode and $delegate', subagents => {
    const raw = { accounts: { subagent: { claude: 'gone1' } }, subagents };
    const sanitized = sanitize(raw);
    const delegated = 'delegate' in subagents;
    expect(sanitized.subagents.delegate.default?.group).toBe(delegated ? 'agy' : 'claude');
    expect(sanitized.delegateDefaultAccounts).toEqual(delegated ? { agy: 'gone2' } : { claude: 'gone1' });
    const db = open({ file, legacy: { raw, sanitized, groupsFile: null } });
    expect(db.legacyFields().delegateDefaultAccounts).toEqual({});
  });
  it.each(['unproven', 'explicit', 'other-family', 'delegate-wins'])('rejects %s defaults even with native mode and kind', fault => {
    const raw = {
      accounts: { subagent: { claude: 'gone1' } },
      subagents: { kind: 'claude', mode: 'native', ...(fault === 'delegate-wins' ? { delegate: { default: null } } : {}) },
      ...(fault === 'explicit' ? { delegateDefaultAccounts: { claude: 'gone1' } } : {}),
      ...(fault === 'other-family' ? { agyAccounts: { list: [account('gone1')] } } : {}),
    };
    const sanitized = sanitize(raw);
    if (fault === 'unproven') sanitized.delegateDefaultAccounts.claude = 'gone2';
    if (fault === 'delegate-wins') {
      expect(sanitized.subagents.delegate.default).toBeNull();
      expect(sanitized.delegateDefaultAccounts).toEqual({});
      sanitized.delegateDefaultAccounts.claude = 'gone1';
    }
    expect(() => open({ file, legacy: { raw, sanitized, groupsFile: null } })).toThrow(/^账号库打开或迁移失败/);
    expect(fs.existsSync(path.dirname(file))).toBe(false);
  });
  it('keeps explicit and registered defaults ahead of stale routes, without mutating either input', () => {
    const raw = {
      accounts: { list: [account('sub1'), account('sub2')], subagent: { claude: 'sub2' } },
      agyAccounts: { list: [account('agy2')] },
      delegateDefaultAccounts: { agy: 'agy2', claude: 'sub1' },
      subagents: { mode: 'delegate', delegate: { default: { backend: 'agy', accountId: 'agy1' },
        agents: { Explore: { backend: 'kirocli', accountId: 'gone1' } } } },
    };
    const sanitized = sanitize(raw);
    expect(sanitized.delegateDefaultAccounts).toEqual({ ...raw.delegateDefaultAccounts, kirocli: 'gone1' });
    expect(sanitized.subagents.delegate.agents?.Explore?.group).toBe('kirocli');
    const original = structuredClone({ raw, sanitized });
    const db = open({ file, legacy: { raw, sanitized, groupsFile: null } });
    expect(db.legacyFields().delegateDefaultAccounts).toEqual(raw.delegateDefaultAccounts);
    expect({ raw, sanitized }).toEqual(original);
  });
  it.each(['explicit', 'wrong-family', 'wrong-fallback', 'wrong-type', 'bad-id', 'bad-fallback', 'bad-group', 'unproven'])(
    'rejects %s instead of treating it as a stale derived route', mode => {
      const raw = {
        accounts: { list: [account('sub1')], subagent: { claude: mode === 'bad-fallback' ? '!' : mode === 'wrong-fallback' ? 'cod1' : 'sub1' } },
        codexAccounts: { list: [account('cod1')] },
        delegateDefaultAccounts: mode === 'explicit' ? { agy: 'agy1' } : mode === 'wrong-type' ? { api: 'sub1' } : {},
        subagents: { mode: 'delegate', delegate: { default: { backend: 'agy',
          ...(mode === 'bad-group' ? { group: 'unknown' } : {}),
          accountId: mode === 'wrong-family' ? 'cod1' : mode === 'bad-id' ? 'BAD' : 'agy1' } } },
      };
      const sanitized = sanitize(raw);
      if (mode === 'unproven') sanitized.delegateDefaultAccounts.agy = 'agy2';
      const original = structuredClone({ raw, sanitized });
      expect(() => open({ file, legacy: { raw, sanitized, groupsFile: null } })).toThrow();
      expect({ raw, sanitized }).toEqual(original);
      expect(fs.existsSync(file)).toBe(false);
      expect(fs.existsSync(`${file}.legacy-v1.json`)).toBe(false);
    });
  it.each([
    { kind: 'api', group: 'api', extra: {} },
    { kind: 'codebuddy', group: 'api', extra: { codebuddy: { accountId: 'code' } } },
    { kind: 'kiro', group: 'kiro', extra: { kiro: { method: 'builderId', keyId: 1, credentialId: 2 } } },
  ])('moves the legacy explicit Claude default for $kind only during import', ({ kind, group, extra }) => {
    const item = account(key.id);
    put(path.join(item.dir, 'cosyee-api.json'), { apiKey: secret, ...extra });
    const raw = {
      accounts: { list: [item] }, codexAccounts: { list: [account(key.id, 'other')] },
      delegateDefaultAccounts: { claude: key.id, codex: key.id },
    };
    const sanitized = sanitize(raw);
    const before = structuredClone({ raw, sanitized });
    const db = open({ file, legacy: { raw, sanitized, groupsFile: null } });
    const expected = { [group]: key.id, codex: key.id };
    expect({ raw, sanitized }).toEqual(before);
    expect(db.get(key)?.api?.kind).toBe(kind);
    expect(db.snapshot().delegateDefaults).toEqual(expected);
    expect(() => db.write([{ op: 'delegate', group: 'claude', id: key.id }])).toThrow(/^账号事务失败，未提交$/);
    expect(db.revision).toBe(1);
    const rollback = db.exportRollback();
    expect(rollback.fields.delegateDefaultAccounts).toEqual(expected);
    expect(JSON.parse(fs.readFileSync(`${file}.legacy-v1.json`, 'utf8'))).toEqual(rollback);
    const current = { migrationId: db.migrationId, accounts: { sessions: { newer: key.id } } };
    const forged = structuredClone(rollback);
    forged.fields.delegateDefaultAccounts = raw.delegateDefaultAccounts;
    expect(() => db.prepareRollback(current, forged)).toThrow(/^账号回退校验失败$/);
    expect(db.prepareRollback(current, rollback).state).toMatchObject({ ...current, delegateDefaultAccounts: expected });
    db.close();
    for (const name of fs.readdirSync(path.dirname(file))) {
      expect(fs.readFileSync(path.join(path.dirname(file), name)).includes(Buffer.from(secret))).toBe(false);
    }
  });
  it.each(['fallback', 'route', 'profile', 'same'])('prioritizes a legacy explicit Claude default over %s', source => {
    const list = [account('api1'), account('api2'), account('api3')];
    for (const a of list) put(path.join(a.dir, 'cosyee-api.json'), { apiKey: secret });
    const subagents = { delegate: { default: { backend: 'claude', accountId: 'api2' } } };
    const raw = {
      accounts: { list, subagent: { claude: 'api3' } },
      delegateDefaultAccounts: { claude: 'api1', ...(source === 'same' ? { api: 'api1' } : {}) },
      ...(source === 'route' ? { subagents } : {}),
      ...(source === 'profile' ? { currentProfile: 'home', toolProfiles: { home: { subagents } } } : {}),
    };
    const sanitized = sanitize(raw);
    expect(sanitized.delegateDefaultAccounts.api).toBe(source === 'same' ? 'api1' : source === 'fallback' ? 'api3' : 'api2');
    const db = open({ file, legacy: { raw, sanitized, groupsFile: null } });
    expect(db.legacyFields().delegateDefaultAccounts).toEqual({ api: 'api1' });
  });
  it.each(['conflict', 'other-family', 'missing', 'invalid', 'unproven', 'wrong-type', 'malformed', 'changed'])(
    'rejects %s for a legacy explicit Claude default before creating migration evidence', fault => {
      const first = account('api1'), second = account('api2');
      put(path.join(first.dir, 'cosyee-api.json'), fault === 'malformed' ? {} : { apiKey: secret });
      put(path.join(second.dir, 'cosyee-api.json'), { apiKey: secret });
      const raw = {
        accounts: { list: fault === 'other-family' ? [second] : [first, second] },
        codexAccounts: { list: [account(first.id, 'other')] },
        delegateDefaultAccounts: {
          claude: fault === 'missing' ? 'gone' : fault === 'invalid' ? '!' : first.id,
          ...(fault === 'conflict' ? { api: second.id } : {}),
          ...(fault === 'wrong-type' ? { kiro: second.id } : {}),
        },
      };
      const sanitized = sanitize(raw);
      if (fault === 'unproven') sanitized.delegateDefaultAccounts.api = second.id;
      if (fault === 'changed') sanitized.delegateDefaultAccounts.claude = second.id;
      const before = structuredClone({ raw, sanitized });
      expect(() => open({ file, legacy: { raw, sanitized, groupsFile: null } })).toThrow(/^账号库打开或迁移失败/);
      expect({ raw, sanitized }).toEqual(before);
      expect(fs.existsSync(path.dirname(file))).toBe(false);
    });
  it('rejects Kiro defaults pointing at local Claude but retains both routes to a registered Kiro account', () => {
    const legacy = sample();
    const raw = legacy.raw as { delegateDefaultAccounts: Record<string, string> };
    const defaults = { ...raw.delegateDefaultAccounts, kiro: key.id, kirocli: key.id };
    for (const group of ['kiro', 'kirocli'] as const) {
      raw.delegateDefaultAccounts = { ...defaults, [group]: 'default' };
      legacy.sanitized = sanitize(raw);
      expect(legacy.sanitized.delegateDefaultAccounts[group]).toBe('default');
      expect(() => open({ file, legacy })).toThrow(/^账号库打开或迁移失败/);
      expect(fs.existsSync(file)).toBe(false);
      expect(fs.existsSync(`${file}.legacy-v1.json`)).toBe(false);
    }
    raw.delegateDefaultAccounts = defaults;
    legacy.sanitized = sanitize(raw);
    const db = open({ file, legacy });
    expect(db.legacyFields().delegateDefaultAccounts).toEqual(defaults);
    for (const group of ['kiro', 'kirocli'] as const) {
      expect(() => db.write([{ op: 'delegate', group, id: 'default' }])).toThrow(/^账号事务失败，未提交$/);
    }
    const expectedMigrationId = db.migrationId;
    db.close();
    const reopened = open({ file, requireMigrated: true, expectedMigrationId });
    expect(reopened.revision).toBe(1);
    expect(reopened.snapshot().delegateDefaults).toEqual(defaults);
  });
  it('fails load and blocks saves without replacing state for an explicit dangling default', async () => {
    const stateFile = path.join(root, 'state.json');
    put(stateFile, { accounts: { list: [account('sub1')], sessions: { bound: 'sub1' } }, delegateDefaultAccounts: { agy: 'agy1' } });
    const original = fs.readFileSync(stateFile);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const store = new StateStore(stateFile, { file, groupsFile: null, defaultDirs: {} });
      try {
        await expect(store.load()).rejects.toThrow();
        store.save();
        await expect(store.idle()).rejects.toThrow(/禁止覆盖/);
        expect(fs.readFileSync(stateFile)).toEqual(original);
        expect(fs.existsSync(`${file}.migrated`)).toBe(false);
      } finally { store.closeAccounts(); }
    } finally { log.mockRestore(); }
  });
  it('rejects silent sanitize drops, missing legacy input, malformed mappings and duplicates before creation', () => {
    const legacy = sample();
    expect(() => open()).toThrow();
    expect(() => open({ file, legacy, requireMigrated: true })).toThrow();
    expect(() => open({ file, legacy: { ...legacy, raw: null } })).toThrow();
    const raw = legacy.raw as { accounts: { list: unknown[] } };
    raw.accounts.list.push(account('same'));
    expect(() => open({ file, legacy })).toThrow();
    raw.accounts.list.pop();
    legacy.sanitized.accounts.list.reverse();
    expect(() => open({ file, legacy })).toThrow();
    legacy.sanitized.accounts.list.reverse();
    fs.writeFileSync(legacy.groupsFile!, `not-json-${secret}`);
    expect(() => open({ file, legacy })).toThrow(/^账号库打开或迁移失败/);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(`${file}.legacy-v1.json`)).toBe(false);
  });
  it('backs up before SQL writes, rolls schema back on constraint failure, never silently retries', () => {
    const legacy = sample();
    legacy.defaultDirs = { claude: account('same').dir };
    expect(() => open({ file, legacy })).toThrow();
    expect(fs.existsSync(`${file}.legacy-v1.json`)).toBe(true);
    expect(fs.existsSync(`${file}.migrated`)).toBe(false);
    expect(inspect().prepare('SELECT name FROM sqlite_master').all()).toEqual([]);
    delete legacy.defaultDirs;
    expect(() => open({ file, legacy })).toThrow();
  });
  it('validates current bindings before once and folds residual pins without clobbering later sessions', () => {
    const legacy = sample();
    const raw = legacy.raw as { accounts: { sessions: Record<string, string> } };
    raw.accounts.sessions.bound = 'BAD!';
    raw.accounts.sessions.later = 'norm';
    legacy.sanitized = sanitize(raw);
    expect(legacy.sanitized.accounts).toMatchObject({ sessions: { bound: 'same', later: 'same' } });
    const rollback = open({ file, legacy }).exportRollback();
    const output = mergeAccountRollback(raw, rollback);
    expect(output.accounts.sessions).toEqual({ bound: 'same', later: 'norm' });
    expect(output.accounts).not.toHaveProperty('pins');
    expect(raw.accounts).toHaveProperty('pins');
    expect(() => mergeAccountRollback({ accounts: { pins: { sid: { kind: 'pin', account: '!' } } } }, rollback)).toThrow();
  });
  it('imports nullable tags and models, and only safe display metadata for Kiro and CodeBuddy', () => {
    const legacy = sample();
    put(path.join(root, 'same', 'cosyee-api.json'), { apiKey: secret, tag: null, models: null, modelsCustom: null,
      kiro: { method: 'idc', email: 'a@example.org', keyId: 1, credentialId: 2 } });
    put(path.join(root, 'norm', 'cosyee-api.json'), { apiKey: secret, keyHint: secret, authType: 'authToken',
      baseUrl: `https://user:${secret}@example.org:1234/${secret}?key=${secret}`, codebuddy: { accountId: 'code' } });
    const db = open({ file, legacy });
    expect(db.get(key)?.api).toEqual({ kind: 'kiro', authType: 'apiKey', tag: '', kiroEmail: 'a@example.org', kiroMethod: 'idc' });
    expect(db.get({ ...key, id: 'norm' })?.api).toEqual({ kind: 'codebuddy', authType: 'authToken', origin: 'https://example.org:1234', codebuddyAccountId: 'code' });
    expect(JSON.stringify(db.exportRollback())).not.toContain(secret);
  });
  it('binds the backup bytes and independently stored migration ID to the database', () => {
    const legacy = sample();
    const db = open({ file, legacy });
    const expectedMigrationId = db.migrationId;
    db.close();
    expect(() => open({ file, legacy, expectedMigrationId: 'different' })).toThrow();
    expect(() => open({ file: `${file}.absent`, legacy, expectedMigrationId })).toThrow();
    const backup = `${file}.legacy-v1.json`;
    const original = fs.readFileSync(backup);
    const before = fs.readFileSync(file);
    fs.unlinkSync(backup);
    expect(() => open({ file, legacy })).toThrow();
    fs.writeFileSync(backup, 'not json');
    expect(() => open({ file, legacy })).toThrow();
    const second = open({ file: `${file}.second`, legacy });
    put(backup, second.exportRollback());
    expect(() => open({ file, expectedMigrationId })).toThrow();
    expect(fs.readFileSync(file)).toEqual(before);
    fs.writeFileSync(backup, original);
    expect(open({ file, expectedMigrationId }).revision).toBe(1);
  });
  it.each(['lost', 'zero', 'corrupt', 'marker', 'bad-version', 'missing-table'])('fails closed on %s', mode => {
    const legacy = sample();
    open({ file, legacy }).close();
    if (mode === 'lost') fs.unlinkSync(file);
    if (mode === 'zero') fs.truncateSync(file);
    if (mode === 'corrupt') fs.writeFileSync(file, 'not a db');
    if (mode === 'marker') fs.unlinkSync(`${file}.migrated`);
    if (mode === 'bad-version') inspect().exec('PRAGMA user_version=2');
    if (mode === 'missing-table') inspect().exec('DROP TABLE observations');
    expect(() => open({ file, legacy })).toThrow();
    if (mode === 'lost') expect(fs.existsSync(file)).toBe(false);
  });
  it('adds only missing v1 lookup indexes after binding and uses them for the actual candidate queries', () => {
    const legacy = sample();
    const db = open({ file, legacy });
    const origin = 'https://example.org';
    const normal = { ...key, id: 'norm' };
    db.write([{ op: 'api', key: normal, config: { kind: 'api', origin } },
      { op: 'patch', key: normal, patch: { disabled: true } }]);
    const before = db.snapshot(true);
    const rollback = db.exportRollback();
    const options = { file, requireMigrated: true, expectedMigrationId: db.migrationId };
    db.close();
    const sql = inspect();
    const lookup = () => sql.prepare(`SELECT name,sql FROM sqlite_schema WHERE type='index' AND tbl_name='accounts'
      AND name IN ('account_api_official','account_api_origin','account_claude_kind','account_codebuddy_ref') ORDER BY name`).all();
    const initial = lookup();
    expect(initial.map(r => r.name)).toEqual(['account_api_official', 'account_api_origin', 'account_claude_kind', 'account_codebuddy_ref']);
    const evidence = () => ['.legacy-v1.json', '.migrated'].map(s => fs.readFileSync(file + s));
    const original = evidence();
    sql.exec('DROP INDEX account_api_official; DROP INDEX account_api_origin; DROP INDEX account_claude_kind');
    const version = () => sql.prepare('PRAGMA data_version').get();
    const missing = version();
    expect(() => open()).toThrow();
    fs.appendFileSync(`${file}.legacy-v1.json`, ' ');
    expect(() => open(options)).toThrow();
    expect(version()).toEqual(missing);
    expect(lookup()).toEqual(initial.slice(3));
    fs.writeFileSync(`${file}.legacy-v1.json`, original[0]);
    const repaired = open(options);
    expect(lookup()).toEqual(initial);
    expect(repaired.snapshot(true)).toEqual(before);
    expect(repaired.exportRollback()).toEqual(rollback);
    repaired.close();
    sql.exec('DROP INDEX account_api_official');
    const schema = () => Number(sql.prepare('PRAGMA schema_version').get()?.schema_version);
    const previous = schema();
    open(options).close();
    expect(schema()).toBe(previous + 1);
    expect(lookup()).toEqual(initial);
    const current = version();
    const again = open(options);
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare');
    let queries: string[];
    try {
      expect(again.byApiOrigin(origin)).toEqual([normal]);
      expect(again.byApiOrigin(null)).toEqual([]);
      expect(again.byClaudeKind('kiro')).toEqual([key]);
      expect(again.byClaudeKind(null)).toEqual([{ ...key, id: 'default' }]);
      expect(again.byCodeBuddyReference('code')).toEqual([]);
      expect(again.byDir(account('norm').dir)).toEqual([normal]);
      queries = prepare.mock.calls.map(([query]) => query);
    } finally { prepare.mockRestore(); }
    const indexes = ['account_api_origin', 'account_api_official', 'account_claude_kind', 'account_claude_kind',
      'account_codebuddy_ref', 'account_dirs'];
    expect(queries).toHaveLength(indexes.length);
    queries.forEach((query, i) => {
      expect(query).toMatch(/^SELECT family,id FROM accounts(?: INDEXED BY account_codebuddy_ref)?\s+WHERE/);
      const plans = sql.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...(query.includes('?') ? ['test'] : []));
      expect(plans.map(p => p.detail).join(' ')).toMatch(new RegExp(`SEARCH .*${indexes[i]}\\b`));
    });
    expect(again.snapshot(true)).toEqual(before);
    expect(evidence()).toEqual(original);
    expect(version()).toEqual(current);
  });
  it('repairs only the missing v1 CodeBuddy index after state binding, once and including tombstones', () => {
    const legacy = sample();
    put(path.join(root, 'norm', 'cosyee-api.json'), { apiKey: secret, codebuddy: { accountId: 'code' } });
    const db = open({ file, legacy });
    db.write([{ op: 'remove', key: { family: 'claude', id: 'norm' }, at: 15 },
      { op: 'api', key, config: { kind: 'codebuddy', codebuddyAccountId: 'live' } }]);
    const before = db.snapshot(true);
    const options = { file, requireMigrated: true, expectedMigrationId: db.migrationId };
    db.close();
    const evidence = () => ['.legacy-v1.json', '.migrated'].map(s => fs.readFileSync(file + s));
    const original = evidence();
    const sql = inspect();
    sql.exec('DROP INDEX account_codebuddy_ref');
    const index = () => sql.prepare("SELECT name FROM pragma_index_list('accounts') WHERE name='account_codebuddy_ref'").all();
    expect(index()).toEqual([]);
    const repaired = open(options);
    expect(index()).toEqual([{ name: 'account_codebuddy_ref' }]);
    expect(sql.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM accounts WHERE family='claude' AND codebuddy_id=? LIMIT 1").get('code')?.detail)
      .toMatch(/SEARCH .*account_codebuddy_ref/);
    expect(repaired.hasCodeBuddyReference('code')).toBe(true);
    expect(repaired.hasCodeBuddyReference('live')).toBe(true);
    expect(repaired.hasCodeBuddyReference('missing')).toBe(false);
    expect(repaired.snapshot(true)).toEqual(before);
    repaired.close();
    const version = sql.prepare('PRAGMA data_version').get();
    const again = open(options);
    expect(again.snapshot(true)).toEqual(before);
    expect(again.migrationId).toBe(options.expectedMigrationId);
    expect(sql.prepare('PRAGMA data_version').get()).toEqual(version);
    expect(sql.prepare('PRAGMA user_version').get()?.user_version).toBe(1);
    expect(evidence()).toEqual(original);
  });
  it.each(['unbound', 'wrong-state', 'marker', 'backup', 'digest', 'migration', 'version', 'table', 'foreign-key'])(
    'does not write a missing v1 index before validating %s', mode => {
      const db = open({ file, legacy: sample() });
      const expectedMigrationId = db.migrationId;
      db.close();
      const sql = inspect();
      sql.exec('DROP INDEX account_codebuddy_ref');
      if (mode === 'marker') fs.unlinkSync(`${file}.migrated`);
      if (mode === 'backup') fs.unlinkSync(`${file}.legacy-v1.json`);
      if (mode === 'digest') fs.appendFileSync(`${file}.legacy-v1.json`, ' ');
      if (mode === 'migration') sql.exec("UPDATE metadata SET migration='unrelated'");
      if (mode === 'version') sql.exec('PRAGMA user_version=2');
      if (mode === 'table') sql.exec('DROP TABLE observations');
      if (mode === 'foreign-key') sql.exec("PRAGMA foreign_keys=OFF; UPDATE active SET id='gone' WHERE family='claude'");
      const version = sql.prepare('PRAGMA data_version').get();
      expect(() => open({ file, requireMigrated: true, expectedMigrationId:
        mode === 'unbound' ? undefined : mode === 'wrong-state' ? 'different' : expectedMigrationId })).toThrow();
      expect(sql.prepare('PRAGMA data_version').get()).toEqual(version);
      expect(sql.prepare("SELECT 1 FROM sqlite_schema WHERE name='account_codebuddy_ref'").get()).toBeUndefined();
    });
  it('prepares only the current v1 export in one read, preserving later preferences, mappings and historical bindings', () => {
    const db = open({ file, legacy: sample() });
    const stateFile = path.join(root, 'state.json');
    const sessions = { bound: 'norm', later: 'same', 'next-1': 'same', NEXT_2: 'same', local: 'default', history: 'gone' };
    const prefs = { model: 'recent', aliases: { work: 'same' } };
    put(stateFile, stateForDisk({ accounts: { more: true }, prefs, lastDraftAccount: 'norm' }, db.migrationId, sessions));
    const current = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const evidence = () => [stateFile, `${file}.legacy-v1.json`, `${file}.migrated`].map(name => fs.readFileSync(name));
    const bytes = evidence();
    const first = JSON.parse(bytes[1].toString());
    expect(first).toEqual(db.exportRollback());
    expect(() => mergeAccountRollback(current, first)).toThrow(/^账号回退校验失败$/);
    expect(db.prepareRollback(current, first).rollback).toEqual(first); // 内容仍完全一致时无旧值可恢复
    db.write([{ op: 'patch', key, patch: { label: '最新' } },
      { op: 'groupModels', tag: 'kiro', models: { alias: { opus: { id: 'latest' } } } }]);
    const earlier = db.exportRollback();
    expect(db.prepareRollback(current, JSON.parse(JSON.stringify(earlier))).rollback).toEqual(earlier);
    const normal = { ...key, id: 'norm' };
    db.write([{ op: 'remove', key: normal, at: 12 }, { op: 'purge', key: normal, generation: 2 }]);
    expect(db.get(normal)).toBeUndefined();
    const revision = db.revision;
    const sql = inspect();
    const versions = () => ['user_version', 'schema_version', 'data_version'].map(name => sql.prepare(`PRAGMA ${name}`).get());
    const before = versions();
    const seen: AccountCommit[] = [];
    db.subscribe(event => seen.push(event));
    for (const stale of [first, earlier, JSON.parse(JSON.stringify(earlier))]) {
      expect(stale.migrationId).toBe(db.migrationId);
      expect(() => db.prepareRollback(current, stale)).toThrow(/^账号回退校验失败$/);
    }
    const latest = db.exportRollback();
    const candidate = JSON.parse(JSON.stringify(latest));
    expect(() => mergeAccountRollback(current, candidate)).toThrow(/^账号回退校验失败$/);
    const reordered = { groups: candidate.groups, api: candidate.api, fields: { ...candidate.fields,
      accounts: { active: candidate.fields.accounts.active, list: candidate.fields.accounts.list } },
      migrationId: candidate.migrationId, version: candidate.version };
    const inputs = JSON.stringify([current, reordered]);
    const snapshot = vi.spyOn(db, 'snapshot');
    const exported = vi.spyOn(db, 'exportRollback');
    const { state, rollback } = db.prepareRollback(current, reordered);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(exported).toHaveBeenCalledTimes(1);
    expect(rollback).toBe(exported.mock.results[0].value);
    expect(rollback).not.toBe(reordered);
    snapshot.mockRestore(); exported.mockRestore();
    expect(db.prepareRollback(current)).toEqual({ state, rollback });
    expect(rollback).toEqual(latest);
    expect(rollback.api).toMatchObject([{ id: 'same', config: { models: { alias: { sonnet: { id: 'model', m1: true } } } } }]);
    expect(rollback.groups).toEqual({ kiro: { models: { alias: { opus: { id: 'latest' } } } } });
    expect(state.accounts).toEqual({ list: [{ ...account('same'), label: '最新' }], active: 'same', more: true, sessions });
    expect(state).toMatchObject({ prefs, migrationId: db.migrationId, lastDraftAccount: 'norm' });
    expect(state.accounts).not.toHaveProperty('pins');
    expect(JSON.stringify([current, reordered])).toBe(inputs);
    expect(versions()).toEqual(before);
    expect(db.revision).toBe(revision);
    expect(seen).toEqual([]);
    db.close();
    expect(() => db.prepareRollback(current, candidate)).toThrow(/^账号回退校验失败$/);
    expect(mergeAccountRollback(current, latest)).toEqual(state);
    expect(evidence()).toEqual(bytes);
  });
  it('rejects unbound, mixed and invalid migrated state without filtering or silently repairing sessions', () => {
    const db = open({ file, legacy: sample() });
    const rollback = db.exportRollback();
    const current = { migrationId: db.migrationId, accounts: { sessions: { kept: 'same' } } };
    expect(() => db.prepareRollback({ accounts: current.accounts })).toThrow(/^账号回退校验失败$/);
    for (const bad of [undefined, null, '', secret, 42, open({ file: ':memory:' }).migrationId]) {
      const input = { ...current, migrationId: bad };
      expect(() => db.prepareRollback(input)).toThrow(/^账号回退校验失败$/);
      expect(() => mergeAccountRollback(input, rollback)).toThrow(/^账号回退校验失败$/);
    }
    for (const accounts of [undefined, null, [], {}, { sessions: null }, { sessions: [] }, { sessions: new Date() },
      { sessions: { kept: 'same', bad: secret } }, { sessions: { 'bad/sid': 'same' } }, { sessions: { bad: 1 } },
      ...['list', 'active', 'pins', 'mode', 'subagent'].map(k => ({ ...current.accounts, [k]: {} }))]) {
      expect(() => db.prepareRollback({ ...current, accounts })).toThrow(/^账号回退校验失败$/);
    }
    for (const name of Object.keys(rollback.fields).filter(name => name !== 'accounts')) {
      expect(() => db.prepareRollback({ ...current, [name]: {} })).toThrow(/^账号回退校验失败$/);
    }
    expect(db.revision).toBe(1);
  });
  it('rejects foreign, incomplete, forged and non-JSON candidates, and mutated direct exports including maps', () => {
    const db = open({ file, legacy: sample() });
    const current = { migrationId: db.migrationId, accounts: { sessions: {} } };
    const latest = db.exportRollback();
    const foreign = open({ file: ':memory:', legacy: sample() }).exportRollback();
    expect(() => mergeAccountRollback(current, foreign)).toThrow(/^账号回退校验失败$/);
    const getter = vi.fn(() => latest.fields);
    const forged = Object.defineProperty({ ...latest }, 'fields', { enumerable: true, get: getter });
    for (const bad of [null, false, {}, JSON.stringify(latest), foreign, forged,
      { ...latest, version: 2 }, { ...latest, migrationId: secret }, { ...latest, extra: undefined },
      { ...latest, fields: { ...latest.fields, accounts: { list: [] } } }, { ...latest, api: latest.api.slice().reverse() },
      { ...latest, groups: { ...latest.groups, extra: secret } }, { ...latest, api: [], toJSON: () => latest },
      Object.defineProperty({ ...latest }, 'extra', { value: secret }),
      ...Object.keys(latest).map(missing => Object.fromEntries(Object.entries(latest).filter(([k]) => k !== missing)))]) {
      expect(() => db.prepareRollback(current, bad)).toThrow(/^账号回退校验失败$/);
    }
    expect(getter).not.toHaveBeenCalled();
    const fields = db.exportRollback(), api = db.exportRollback(), groups = db.exportRollback(), identity = db.exportRollback();
    fields.fields.accounts.list[0].label = 'changed';
    api.api[0].config.models = {};
    groups.groups.kiro.models.fallback = 'changed';
    identity.migrationId = foreign.migrationId;
    for (const bad of [fields, api, groups, identity]) {
      expect(() => db.prepareRollback(current, JSON.parse(JSON.stringify(bad)))).toThrow(/^账号回退校验失败$/);
    }
    for (const bad of [fields, api, groups, identity, { ...latest }, structuredClone(latest)]) {
      expect(() => mergeAccountRollback(current, bad)).toThrow(/^账号回退校验失败$/);
      expect(() => mergeAccountRollback({}, bad)).toThrow(/^账号回退校验失败$/);
    }
    expect(db.exportRollback()).toEqual(latest);
    expect(db.revision).toBe(1);
  });
  it('invalidates all prior direct exports on same-instance edits, removal and purge without reviving history', () => {
    const db = open({ file, legacy: sample() });
    const current = { migrationId: db.migrationId, accounts: { sessions: { history: 'norm' } } };
    const normal = { ...key, id: 'norm' };
    const first = db.exportRollback();
    const second = db.exportRollback();
    expect(first).not.toBe(second);
    expect(db.write([{ op: 'patch', key, patch: { label: 'changed' } }])).not.toBeNull();
    for (const old of [first, second]) expect(() => mergeAccountRollback(current, old)).toThrow(/^账号回退校验失败$/);
    const edited = db.exportRollback();
    expect(mergeAccountRollback(current, edited).accounts.list[0].label).toBe('changed');
    expect(db.write([{ op: 'remove', key: normal, at: 12 }])).not.toBeNull();
    expect(() => mergeAccountRollback(current, edited)).toThrow(/^账号回退校验失败$/);
    const removed = db.exportRollback();
    expect(db.write([{ op: 'purge', key: normal, generation: 2 }])).not.toBeNull();
    expect(db.get(normal)).toBeUndefined();
    const latest = db.exportRollback();
    expect(latest).toEqual(removed); // purge 本身不改变 v1 内容，仍是一次真实提交
    for (const old of [first, second, edited, removed]) {
      expect(() => mergeAccountRollback(current, old)).toThrow(/^账号回退校验失败$/);
    }
    const result = mergeAccountRollback(current, latest);
    expect(result.accounts.list.map(a => a.id)).toEqual(['same']);
    expect(result.accounts.sessions).toEqual({ history: 'norm' });
    expect(db.prepareRollback(current).state).toEqual(result);
  });
  it('preserves direct exports through empty writes, idempotent changes, rolled-back edits and close', () => {
    const db = open({ file, legacy: sample() });
    const current = { migrationId: db.migrationId, accounts: { sessions: {} } };
    const original = db.exportRollback();
    const before = mergeAccountRollback(current, original);
    const revision = db.revision;
    expect(db.write([])).toBeNull();
    expect(db.write([{ op: 'patch', key, patch: { label: before.accounts.list[0].label } }])).toBeNull();
    expect(() => db.write([{ op: 'patch', key, patch: { label: 'rolled back' } },
      { op: 'purge', key, generation: 1 }])).toThrow();
    expect(db.revision).toBe(revision);
    expect(db.exportRollback()).toEqual(original);
    db.close();
    expect(mergeAccountRollback(current, original)).toEqual(before);
  });
  it('expires old exports before projection listeners run and keeps their fresh exports valid', () => {
    const db = open({ file, legacy: sample() });
    const current = { migrationId: db.migrationId, accounts: { sessions: {} } };
    const old = db.exportRollback();
    const listener = vi.fn(() => {
      expect(() => mergeAccountRollback(current, old)).toThrow(/^账号回退校验失败$/);
      const fresh = db.exportRollback();
      return { fresh, state: mergeAccountRollback(current, fresh) };
    });
    db.subscribe(listener);
    const event = db.write([{ op: 'invalidateProjection', families: ['pi'] }]);
    expect(event?.projectionFamilies).toEqual(['pi']);
    expect(listener).toHaveBeenCalledTimes(1);
    // write 隔离订阅异常，必须在回调外断言回调成功返回。
    expect(listener.mock.results[0].type).toBe('return');
    const { fresh, state } = listener.mock.results[0].value;
    expect(fresh).toEqual(old);
    expect(() => mergeAccountRollback(current, old)).toThrow(/^账号回退校验失败$/);
    expect(mergeAccountRollback(current, fresh)).toEqual(state);
  });
  it('exports current fields without overwriting later sessions or draft settings', () => {
    const db = open({ file, legacy: sample() });
    db.write([{ op: 'patch', key, patch: { label: '后来' } }, { op: 'patch', key: other, patch: { maxRuns: null } }]);
    const latest = { accounts: { sessions: { latest: 'same' }, subagent: { claude: 'same' } }, lastDraftAccount: 'norm', accountMaxRuns: { 'codex:same': 9 } };
    const result = mergeAccountRollback(latest, db.exportRollback());
    expect(result.accounts.sessions).toEqual(latest.accounts.sessions);
    expect(result.accounts.list[0].label).toBe('后来');
    expect(result.lastDraftAccount).toBe('norm');
    expect(result.accountMaxRuns).toBeUndefined();
    expect(result.accounts).not.toHaveProperty('subagent');
    expect(latest.accounts).toHaveProperty('subagent');
  });
});

describe('AccountDatabase keyed transactions', () => {
  it('commits before notification, scopes writes, rolls back batches, detects stale revisions across connections', () => {
    const db = open({ file, legacy: sample() });
    const peer = open({ file, requireMigrated: true });
    const sql = inspect();
    sql.exec(`CREATE TRIGGER protect BEFORE UPDATE ON accounts WHEN OLD.family!='claude' OR OLD.id!='same'
      BEGIN SELECT RAISE(ABORT,'unexpected write'); END`);
    const seen: unknown[] = [];
    db.subscribe(() => { throw new Error(secret); });
    const off = db.subscribe(event => seen.push([event.revision, peer.snapshot().revision, peer.get(key)?.label, event.keys]));
    const patch = { op: 'patch', key, patch: { label: '修改' } } as const;
    expect(db.write([patch], 1)?.revision).toBe(2);
    expect(db.write([patch])).toBeNull();
    expect(() => peer.write([patch], 1)).toThrow();
    expect(() => db.write([{ op: 'active', family: 'claude', id: null }, { op: 'patch', key, patch: { displayGroup: 'none' } }])).toThrow();
    expect(peer.snapshot().active.claude).toBe('same');
    expect(seen).toEqual([[2, 2, '修改', [key]]]);
    off();
    sql.exec('BEGIN');
    const readRev = () => sql.prepare('SELECT revision FROM metadata').get()?.revision;
    expect(readRev()).toBe(2);
    peer.write([{ op: 'patch', key, patch: { maxRuns: 4 } }]);
    expect(readRev()).toBe(2);
    sql.exec('COMMIT');
    expect(db.revision).toBe(3);
    expect(peer.get(other)?.label).toBe('测试');
  });
  it('commits only the projection revision without changing observations, credentials, migration evidence or the mirror', () => {
    const legacy = sample();
    const db = open({ file, legacy });
    const sql = inspect();
    db.write([{ op: 'observe', key, generation: 1, value: { at: 90,
      login: { status: 'loggedIn', lastLoginAt: 70 }, quota: { kind: 'kiro', info: { subscription: null, used: 1, limit: 10, resetsAt: 500 } } } }]);
    expect(db.get(key)?.observation).toMatchObject({ login: { checkedAt: 90, lastLoginAt: 70 }, quota: { checkedAt: 90, fetchedAt: 90 } });
    const before = db.snapshot(true);
    const rollback = db.exportRollback();
    const evidence = () => [sql.prepare('PRAGMA user_version').get(), sql.prepare('PRAGMA schema_version').get(),
      sql.prepare('SELECT migration,backup_digest,panel FROM metadata').get(), fs.readFileSync(`${file}.migrated`),
      fs.readFileSync(`${file}.legacy-v1.json`), fs.readFileSync(path.join(account(key.id).dir, 'cosyee-api.json'))];
    const original = evidence();
    const state = sanitize(legacy.raw, rollback.fields);
    const mirror = structuredClone(state);
    const onError = vi.fn();
    const off = subscribeAccounts(db, state, before, onError);
    const seen: AccountCommit[] = [];
    db.subscribe(event => seen.push(event));
    const snapshot = vi.spyOn(db, 'snapshot');
    const reads = vi.spyOn(fs, 'readFileSync');
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare');
    try {
      const change = { op: 'invalidateProjection', key, generation: 1 } as const;
      const event = db.write([change], before.revision)!;
      expect(event).toStrictEqual({ revision: before.revision + 1, keys: [], projectionKeys: [key],
        active: [], delegates: [], tags: [], displayGroups: [], panelInitialized: false });
      expect(seen).toEqual([event]);
      expect(db.readCommit(event)).toMatchObject({ revision: event.revision, accounts: [], displayGroups: [], groups: {} });
      expect(prepare.mock.calls.map(([query]) => query).filter(query => /^(UPDATE|INSERT|DELETE)/i.test(query)))
        .toEqual(['UPDATE metadata SET revision=? WHERE singleton=1']);
      expect(snapshot).not.toHaveBeenCalled();
      expect(reads).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      expect(state).toEqual(mirror);
    } finally { prepare.mockRestore(); reads.mockRestore(); snapshot.mockRestore(); off(); }
    expect(evidence()).toEqual(original);
    expect(db.exportRollback()).toEqual(rollback);
    db.close();
    const again = open({ file, requireMigrated: true, expectedMigrationId: db.migrationId });
    expect(again.snapshot(true)).toEqual({ ...before, revision: before.revision + 1 });
  });
  it('accepts disabled current rows but ignores missing, malformed, stale, future and removed projection targets', () => {
    const db = open({ file, legacy: sample() });
    const removed = { ...key, id: 'norm' };
    db.write([{ op: 'observe', key: other, generation: 1, value: { at: 5, login: { status: 'loggedIn', lastLoginAt: 3 } } },
      { op: 'patch', key: other, patch: { disabled: true } }, { op: 'remove', key: removed, at: 10 }]);
    const before = db.snapshot(true);
    const seen: AccountCommit[] = [];
    db.subscribe(event => seen.push(event));
    const current = { op: 'invalidateProjection', key: other, generation: 2 } as const;
    expect(db.get(other)).toMatchObject({ disabled: true, generation: 2, observation: { login: { lastLoginAt: 3 } } });
    expect(db.write([{ ...current, generation: 1 }, { ...current, generation: 3 }, { ...current, generation: NaN },
      { ...current, key: { ...key, id: 'none' }, generation: 1 }, { ...current, key: { ...key, id: '!' } },
      { ...current, key: removed }, { op: 'invalidateProjection', families: [] }])).toBeNull();
    expect(seen).toEqual([]);
    expect(db.revision).toBe(before.revision);
    const event = db.write([current, { ...current, key, generation: 1 }, current])!;
    expect(event).toMatchObject({ keys: [], projectionKeys: [other, key], revision: before.revision + 1 });
    expect(seen).toEqual([event]);
    expect(db.readCommit(event).accounts).toEqual([]);
    expect(db.snapshot(true)).toEqual({ ...before, revision: event.revision });
  });
  it('publishes only deduplicated CLI family hints even without registered accounts', () => {
    const db = open({ file: ':memory:' });
    const before = db.snapshot();
    expect(before.accounts.some(a => a.family === 'pi')).toBe(false);
    const families = ['pi', 'dsh', 'codebuddy', 'claude', 'agy', 'codex'] as const;
    const seen: AccountCommit[] = [];
    db.subscribe(event => seen.push(event));
    expect(db.write([{ op: 'invalidateProjection', families: [] }])).toBeNull();
    const empty = db.write([{ op: 'invalidateProjection', families: ['pi'] }])!;
    expect(empty).toStrictEqual({ revision: before.revision + 1, projectionFamilies: ['pi'], keys: [],
      active: [], delegates: [], tags: [], displayGroups: [], panelInitialized: false });
    expect(db.readCommit(empty).accounts).toEqual([]);
    const event = db.write([{ op: 'invalidateProjection', families }, { op: 'invalidateProjection', families: ['pi', 'pi'] }])!;
    expect(event).toStrictEqual({ ...empty, revision: before.revision + 2, projectionFamilies: families });
    expect(seen).toEqual([empty, event]);
    expect(db.readCommit(event).accounts).toEqual([]);
    expect(db.snapshot()).toEqual({ ...before, revision: event.revision });
  });
  it('keeps mixed business deltas separate and validates projection generations against the committed rows', () => {
    const db = open({ file, legacy: sample() });
    const project = { op: 'invalidateProjection', key, generation: 1 } as const;
    const family = { op: 'invalidateProjection', families: ['dsh'] } as const;
    const patch = { op: 'patch', key: other, patch: { label: '更新' } } as const;
    const seen: AccountCommit[] = [];
    db.subscribe(event => seen.push(event));
    const before = db.snapshot();
    expect(() => db.write([project, family, patch, { op: 'patch', key, patch: { displayGroup: 'none' } }])).toThrow();
    expect(db.snapshot()).toEqual(before);
    expect(seen).toEqual([]);
    const event = db.write([project, family, patch, { op: 'observe', key: other, generation: 1, value: { at: 50, name: 'updated' } },
      { ...project, key: other }, { op: 'active', family: 'codex', id: other.id }])!;
    expect(event).toMatchObject({ revision: before.revision + 1, projectionFamilies: ['dsh'], projectionKeys: [key, other],
      keys: [other, { family: 'codex', id: 'default' }], active: ['codex'] });
    expect(seen).toEqual([event]);
    const delta = db.readCommit(event);
    expect(delta.accounts.map(a => a.family)).toEqual(['codex', 'codex']);
    expect(delta.accounts[0]).toMatchObject({ label: '更新', observation: { name: 'updated' } });
    expect(delta.active.codex).toBe(other.id);
    const removed = db.write([project, { op: 'remove', key, at: 1 }])!;
    expect(removed).not.toHaveProperty('projectionKeys');
    expect(removed).not.toHaveProperty('projectionFamilies');
    expect(removed.keys).toContainEqual(key);
    const invalidated = db.write([{ ...project, key: other }, { op: 'invalidate', key: other }])!;
    expect(invalidated).not.toHaveProperty('projectionKeys');
    expect(db.get(other)?.observation).toBeUndefined();
  });
  it.each(['只变邮箱', '只变身份', '两者都变', '都没变', '清成 null', '非 Kiro', '未传', '非法哈希'])('Kiro 配置与身份原子换代：%s', mode => {
    const db = open({ file, legacy: sample() });
    const old = 'a'.repeat(64);
    db.write([{ op: 'patch', key, patch: { identityHash: old } }]);
    const before = db.get(key)!;
    const email = ['只变邮箱', '两者都变', '未传'].includes(mode) ? 'new@example.test' : undefined;
    const next = mode === '清成 null' ? null : mode === '非法哈希' ? 'bad' : ['只变身份', '两者都变'].includes(mode) ? 'b'.repeat(64) : old;
    const api = { op: 'api', key, config: mode === '非 Kiro' ? { kind: 'api' as const } : { ...before.api!, kiroEmail: email },
      ...(mode !== '未传' && { identityHash: next }) } as const;
    if (mode === '非 Kiro' || mode === '非法哈希') {
      expect(() => db.write([api])).toThrow();
      expect(db.get(key)).toEqual(before);
      return;
    }
    const generation = before.generation + (mode === '都没变' ? 0 : 1);
    db.write([api, { op: 'observe', key, generation, value: { at: 90, login: { status: 'loggedIn' } } }]);
    const after = db.get(key)!;
    expect(after.generation).toBe(generation);
    expect(after.identityHash).toBe(next ?? undefined);
    expect(after.api?.kiroEmail).toBe(email);
    expect(after.observation?.login).toMatchObject({ checkedAt: 90, status: 'loggedIn' });
  });
  it('fills and corrects only the bound Kiro display email without changing observation clocks or generation', () => {
    const db = open({ file, legacy: sample() });
    const sql = inspect();
    sql.exec(`CREATE TRIGGER protect BEFORE UPDATE ON accounts WHEN OLD.family!='claude' OR OLD.id!='same'
      BEGIN SELECT RAISE(ABORT,'unexpected write'); END`);
    db.write([{ op: 'observe', key, generation: 1, value: { at: 90, login: { status: 'loggedIn', lastLoginAt: 70 } } },
      { op: 'observe', key, generation: 1, value: { at: 80,
        quota: { kind: 'kiro', info: { subscription: null, used: 2, limit: 10, resetsAt: 500 } } } }]);
    const before = db.get(key)!;
    expect(before.observation).toMatchObject({ login: { checkedAt: 90, lastLoginAt: 70 }, quota: { checkedAt: 80, fetchedAt: 80 } });
    expect(before.api?.kiroEmail).toBeUndefined();
    const peer = db.get(other);
    const evidence = () => [sql.prepare('PRAGMA user_version').get(), sql.prepare('PRAGMA schema_version').get(),
      sql.prepare('SELECT migration,backup_digest,panel FROM metadata').get(), sql.prepare('SELECT * FROM observations').all(),
      fs.readFileSync(`${file}.migrated`), fs.readFileSync(`${file}.legacy-v1.json`), fs.readFileSync(path.join(before.dir!, 'cosyee-api.json'))];
    const original = evidence();
    const seen: AccountCommit[] = [];
    db.subscribe(event => seen.push(event));
    const change = { op: 'kiroEmail', key, generation: before.generation, email: 'first@example.test' } as const;
    const revision = db.revision;
    const snapshot = vi.spyOn(db, 'snapshot');
    const reads = vi.spyOn(fs, 'readFileSync');
    try {
      const event = db.write([change, change])!;
      expect(event).toStrictEqual({ revision: revision + 1, keys: [key], active: [], delegates: [], tags: [],
        displayGroups: [], panelInitialized: false });
      expect(db.readCommit(event).accounts).toEqual([{ ...before, api: { ...before.api, kiroEmail: change.email } }]);
      expect(db.write([{ ...change, email: ` ${change.email} ` }])).toBeNull();
      const corrected = db.write([{ ...change, email: ' corrected@example.test ' }])!;
      expect(corrected).toEqual({ ...event, revision: revision + 2 });
      expect(seen).toEqual([event, corrected]);
      expect(snapshot).not.toHaveBeenCalled();
      expect(reads).not.toHaveBeenCalled();
    } finally { reads.mockRestore(); snapshot.mockRestore(); }
    expect(evidence()).toEqual(original);
    db.close();
    const again = open({ file, requireMigrated: true, expectedMigrationId: db.migrationId });
    expect(again.get(key)).toEqual({ ...before, api: { ...before.api, kiroEmail: 'corrected@example.test' } });
    expect(again.get(other)).toEqual(peer);
  });
  it('rejects invalid Kiro email targets and values without a revision, notification or partial write', () => {
    const db = open({ file, legacy: sample() });
    const change = { op: 'kiroEmail', key, generation: 1, email: 'new@example.test' } as const;
    db.write([{ ...change, email: 'old@example.test' },
      { op: 'add', family: 'claude', account: account('main'), api: { kind: 'codebuddy', codebuddyAccountId: 'code' } }]);
    const before = db.snapshot(true);
    const seen: AccountCommit[] = [];
    db.subscribe(event => seen.push(event));
    for (const email of ['', '  ', 'missing', 'a@@b', 'a b@c', 'a\0b@c', 'https://u@host', 'token=x@host', `${'a'.repeat(200)}@b`]) {
      expect(db.write([{ ...change, email }])).toBeNull();
    }
    for (const id of ['', '!', 'none', 'default', 'norm', 'main']) {
      expect(db.write([{ ...change, key: { ...key, id } }])).toBeNull();
    }
    expect(db.write([{ ...change, key: other }, { ...change, generation: 2 }, { ...change, generation: NaN }])).toBeNull();
    expect(() => db.write([change, { op: 'patch', key, patch: { displayGroup: 'none' } }])).toThrow();
    expect(seen).toEqual([]);
    expect(db.snapshot(true)).toEqual(before);
  });
  it('rejects Kiro email writes while hidden, disabled, removed or purged, including current tombstone generations', () => {
    const db = open({ file, legacy: sample() });
    const sql = inspect();
    const change = { op: 'kiroEmail', key, generation: 1, email: 'new@example.test' } as const;
    const rejectCurrent = () => {
      const before = db.snapshot(true);
      expect(db.write([{ ...change, generation: db.get(key)!.generation }])).toBeNull();
      expect(db.snapshot(true)).toEqual(before);
    };
    sql.exec("UPDATE accounts SET hidden='hidden' WHERE family='claude' AND id='same'");
    rejectCurrent();
    sql.exec("UPDATE accounts SET hidden=NULL WHERE family='claude' AND id='same'");
    db.write([{ op: 'active', family: 'claude', id: null }, { op: 'patch', key, patch: { disabled: true } }]);
    rejectCurrent();
    db.write([{ op: 'patch', key, patch: { disabled: false } }, change]);
    expect(db.get(key)?.api?.kiroEmail).toBeUndefined();
    db.write([{ op: 'remove', key, at: 7 }]);
    rejectCurrent();
    const generation = db.get(key)!.generation;
    db.write([{ op: 'purge', key, generation }]);
    const revision = db.revision;
    expect(db.write([{ ...change, generation }])).toBeNull();
    expect(db.get(key)).toBeUndefined();
    expect(db.revision).toBe(revision);
  });
  it('merges observations atomically, guards generations and preserves valid data through disable/enable', () => {
    const db = open({ file, legacy: sample() });
    const login = { op: 'observe', key, generation: 1, value: { at: 10, login: { status: 'loggedIn' }, email: 'a@example.org' } } as const;
    const quota = { op: 'observe', key, generation: 1, value: { at: 5,
      quota: { kind: 'kiro', info: { subscription: null, used: 10, limit: 50, resetsAt: 500 } } } } as const;
    const event = db.write([login, quota])!;
    const old = db.readCommit(event).accounts[0].observation;
    expect(old).toMatchObject({ login: { checkedAt: 10 }, quota: { checkedAt: 5, value: quota.value.quota } });
    expect(db.write([login, { ...quota, value: { ...quota.value, at: 4 } }])).toBeNull();
    expect(db.write([{ ...login, value: { at: 11, plan: `Bearer ${secret}` } }])).toBeNull();
    expect(() => db.write([{ ...quota, value: { at: 6, quotaFailed: true } },
      { op: 'patch', key, patch: { label: `https://u:${secret}@t` } }])).toThrow();
    db.close();
    const again = open();
    expect(again.get(key)?.observation).toEqual(old);
    again.write([{ op: 'active', family: 'claude', id: null }, { op: 'patch', key, patch: { disabled: true } }]);
    const fresh = { ...login, generation: 2, value: { at: 15, name: 'after' } };
    expect(again.write([fresh])).toBeNull();
    again.write([{ op: 'patch', key, patch: { disabled: false } }]);
    expect(again.get(key)).toMatchObject({ generation: 3, observation: old });
    expect(again.write([fresh])).toBeNull();
    again.write([{ ...fresh, generation: 3 }]);
    expect(again.get(key)?.observation?.name).toBe('after');
    again.write([{ op: 'invalidate', key }]);
    expect(again.get(key)?.observation).toBeUndefined();
    again.write([{ ...quota, generation: 4 }, { op: 'remove', key, at: 55 }]);
    expect(again.write([{ ...quota, generation: 4 }])).toBeNull();
    expect(again.get(key)?.observation).toBeUndefined();
  });
  it('unhides and registers the new local identity once, discarding stale profile, quota and late results', () => {
    const db = open({ file, legacy: sample() });
    const local = { family: 'claude', id: 'default' } as const;
    const peer = { family: 'codex', id: 'default' } as const;
    const oldHash = 'a'.repeat(64), identityHash = 'b'.repeat(64);
    const previous = { at: 100, name: 'previous', plan: 'old', login: { status: 'loggedIn' as const },
      quota: { kind: 'claude' as const, info: { at: 100, limits: [
        { kind: 'session' as const, severity: 'normal' as const, percent: 25, resetsAt: 500 },
      ] } } };
    db.write([{ op: 'patch', key: local, patch: { identityHash: oldHash } },
      { op: 'observe', key: local, generation: 2, value: previous }]);
    // 构造留有旧观测的隐藏行，避免普通 hide 已清空观测导致解除隐藏的断言空过。
    inspect().exec("UPDATE accounts SET hidden='legacy' WHERE family='claude' AND id='default'");
    expect(db.get(local)).toMatchObject({ hiddenIdentity: 'legacy', identityHash: oldHash, generation: 2,
      observation: { name: 'previous', login: { checkedAt: 100 }, quota: { checkedAt: 100, value: previous.quota } } });
    const untouched = db.get(peer);
    expect(untouched?.hiddenIdentity).toBe('local-id');
    const before = db.revision;
    const events: AccountCommit[] = [];
    db.subscribe(event => events.push(event));
    const unhide = { op: 'hideLocal', family: local.family, identity: null, identityHash } as const;
    const fresh = { op: 'observe', key: local, generation: 3, value: { at: 20, login: { status: 'loggedIn' } } } as const;
    const event = db.write([unhide, fresh])!;
    expect(event).toMatchObject({ revision: before + 1, keys: [local] });
    const row = db.readCommit(event).accounts[0];
    expect(row).toMatchObject({ identityHash, generation: 3, observation: {
      login: { checkedAt: 20 }, quota: { status: 'unknown', value: null, checkedAt: null, fetchedAt: null },
    } });
    expect(row.hiddenIdentity).toBeUndefined();
    expect(row.observation?.name).toBeUndefined();
    expect(row.observation?.plan).toBeUndefined();
    expect(row.observation?.profileAt).toBeUndefined();
    expect(db.write([unhide, fresh])).toBeNull();
    expect(db.write([{ ...unhide, identityHash: oldHash },
      { op: 'observe', key: local, generation: 2, value: { ...previous, at: 200 } }])).toBeNull();
    expect(events).toEqual([event]);
    expect(db.revision).toBe(before + 1);
    expect(db.get(peer)).toEqual(untouched);
    db.close();
    const reopened = open();
    expect(reopened.get(local)).toEqual(row);
    expect(reopened.get(peer)).toEqual(untouched);
  });
  it('keeps legacy hide markers and hash-less unhide compatible, including the same registered hash', () => {
    const db = open({ file, legacy: sample() });
    const local = { family: 'codex', id: 'default' } as const;
    const identityHash = 'c'.repeat(64);
    const show = { op: 'hideLocal', family: local.family, identity: null } as const;
    const hide = { ...show, identity: 'old-local-marker' };
    db.write([{ ...show, identityHash }, { op: 'observe', key: local, generation: 2, value: { at: 5, name: 'new' } }]);
    expect(db.get(local)).toMatchObject({ generation: 2, identityHash, observation: { name: 'new' } });
    db.write([hide]);
    expect(db.get(local)).toMatchObject({ generation: 3, hiddenIdentity: hide.identity, identityHash });
    expect(db.get(local)?.observation).toBeUndefined();
    expect(db.write([hide])).toBeNull();
    db.write([show]);
    expect(db.get(local)).toMatchObject({ generation: 4, identityHash });
    expect(db.get(local)?.hiddenIdentity).toBeUndefined();
    db.write([hide, { ...show, identityHash }]);
    expect(db.get(local)).toMatchObject({ generation: 6, identityHash });
    expect(db.get(local)?.hiddenIdentity).toBeUndefined();
  });
  it('rolls back invalid local identity hashes and forbids hash registration while hiding', () => {
    const db = open({ file, legacy: sample() });
    const local = { family: 'codex', id: 'default' } as const;
    const show = { op: 'hideLocal', family: local.family, identity: null, identityHash: 'a'.repeat(64) } as const;
    const before = db.snapshot(true);
    const events: AccountCommit[] = [];
    db.subscribe(event => events.push(event));
    for (const identityHash of ['', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64), null, 42]) {
      expect(() => db.write([{ op: 'patch', key, patch: { maxRuns: 4 } }, { ...show, identityHash: identityHash as string }]))
        .toThrow(/^账号事务失败，未提交$/);
    }
    expect(() => db.write([show, { op: 'observe', key: local, generation: 2, value: { at: 10, name: 'temporary' } },
      { ...show, identity: 'hidden' }])).toThrow(/^账号事务失败，未提交$/);
    expect(db.snapshot(true)).toEqual(before);
    expect(events).toEqual([]);
  });
  it('keeps Kiro API identity changes and same-email relogins at exactly one generation step, rejecting late balances', () => {
    const db = open({ file, legacy: sample() });
    const initial = db.get(key)!;
    const change = { op: 'kiroEmail', key, generation: initial.generation, email: 'first@example.test' } as const;
    const login = { op: 'observe', key, generation: initial.generation, value: { at: 50, login: { status: 'loggedIn' } } } as const;
    db.write([change, login]);
    expect(db.get(key)?.observation?.login.checkedAt).toBe(50);
    const api = { op: 'api', key, config: { ...initial.api!, kiroEmail: 'second@example.test' } } as const;
    db.write([api, change]);
    const changed = db.get(key)!;
    expect(changed.generation).toBe(initial.generation + 1);
    expect(changed.api).toEqual(api.config);
    expect(changed.observation).toBeUndefined();
    expect(db.write([change, login])).toBeNull();
    const fresh = { ...login, generation: changed.generation };
    db.write([fresh]);
    expect(db.get(key)?.observation?.login.checkedAt).toBe(50);
    const late = { ...change, generation: changed.generation };
    db.write([api, { op: 'invalidate', key }, late]);
    const relogged = db.get(key)!;
    expect(relogged.generation).toBe(changed.generation + 1);
    expect(relogged.api).toEqual(api.config);
    expect(relogged.observation).toBeUndefined();
    expect(db.write([late, fresh])).toBeNull();
    expect(db.write([{ ...change, generation: relogged.generation }])?.keys).toEqual([key]);
    expect(db.get(key)).toMatchObject({ generation: relogged.generation, api: { kiroEmail: change.email } });
    expect(db.get(key)?.observation).toBeUndefined();
  });
  it('commits relogin metadata and fresh observations with exactly one generation change per account', () => {
    const db = open({ file, legacy: sample() });
    const code = { family: 'codebuddy', id: 'code' } as const;
    const pi = { family: 'pi', id: 'pipi' } as const;
    const old = { at: 50, name: 'previous' };
    const value = { at: 60, login: { status: 'loggedIn' } } as const;
    db.write([code, pi].map(key => ({ op: 'observe', key, generation: 1, value: old })));
    expect(db.get(pi)?.observation?.name).toBe('previous');
    const before = db.revision;
    const event = db.write([
      { op: 'patch', key: code, patch: { source: 'importLocal' } },
      { op: 'invalidate', key: code },
      { op: 'observe', key: code, generation: 2, value },
      { op: 'patch', key: pi, patch: { identityHash: 'b'.repeat(64), authType: 'apiKey', baseUrl: 'https://EXAMPLE.org:8443/' } },
      { op: 'observe', key: pi, generation: 2, value },
    ])!;
    expect(event).toMatchObject({ revision: before + 1, keys: [code, pi] });
    for (const a of db.readCommit(event).accounts) {
      expect(a).toMatchObject({ generation: 2, dir: account(a.id).dir, observation: { login: { checkedAt: 60 } } });
      expect(a.observation?.name).toBeUndefined();
    }
    expect(db.write([{ op: 'patch', key: code, patch: { source: 'importLocal' } },
      { op: 'patch', key: pi, patch: { authType: 'apiKey', baseUrl: 'https://example.org:8443' } },
      { op: 'observe', key: pi, generation: 1, value: { at: 70, name: 'stale' } }])).toBeNull();
    db.close();
    const again = open();
    expect(again.get(code)).toMatchObject({ source: 'importLocal', generation: 2 });
    expect(again.get(pi)).toMatchObject({ provider: 'foo', authType: 'apiKey', baseUrl: 'https://example.org:8443', generation: 2 });
    again.write([{ op: 'patch', key: pi, patch: { authType: 'oauth', baseUrl: null } }, { op: 'invalidate', key: pi }]);
    expect(again.get(pi)).toMatchObject({ authType: 'oauth', generation: 3 });
    expect(again.get(pi)?.baseUrl).toBeUndefined();
    expect(again.get(pi)?.observation).toBeUndefined();
  });
  it('rejects cross-family login metadata and non-origin Pi URLs without committing the batch', () => {
    const db = open({ file, legacy: sample() });
    const pi = { family: 'pi', id: 'pipi' } as const;
    const code = { family: 'codebuddy', id: 'code' } as const;
    const before = db.snapshot();
    expect(() => db.write([{ op: 'patch', key: pi, patch: { source: 'browser' } }])).toThrow();
    expect(() => db.write([{ op: 'patch', key: code, patch: { authType: 'oauth' } }])).toThrow();
    expect(() => db.write([{ op: 'patch', key, patch: { baseUrl: null } }])).toThrow();
    for (const baseUrl of [`https://user:${secret}@host`, `https://host/${secret}`, `https://host?key=${secret}`,
      `https://host#${secret}`, 'file://host', 'http://host:99999']) {
      expect(() => db.write([{ op: 'invalidate', key: pi }, { op: 'patch', key: pi, patch: { authType: 'oauth', baseUrl } }]))
        .toThrow(/^账号事务失败，未提交$/);
    }
    expect(db.snapshot()).toEqual(before);
  });
  it('narrows same-origin API and source candidates without private reads or snapshots during commits', () => {
    const legacy = sample();
    const origin = 'https://example.org';
    const normal = { ...key, id: 'norm' }, second = { ...key, id: 'api2' }, main = { ...key, id: 'main' };
    const configFile = path.join(account('norm').dir, 'cosyee-api.json');
    put(configFile, { apiKey: secret, baseUrl: `${origin}/first` });
    const db = open({ file, legacy });
    fs.writeFileSync(configFile, 'invalid');
    const snapshot = vi.spyOn(db, 'snapshot');
    const reads = vi.spyOn(fs, 'readFileSync');
    const events: AccountCommit[] = [];
    db.subscribe(event => events.push(event));
    try {
      const event = db.write([
        { op: 'add', family: 'claude', account: account(second.id), api: { kind: 'api', origin: `${origin}/second` } },
        { op: 'add', family: 'claude', account: account(main.id), api: { kind: 'codebuddy', origin, codebuddyAccountId: 'code' } },
        { op: 'patch', key: normal, patch: { disabled: true } },
        { op: 'patch', key: main, patch: { disabled: true, position: 1 } },
      ])!;
      expect(db.readCommit(event).accounts.map(a => a.id)).toEqual([second.id, main.id, normal.id]);
      expect(db.byApiOrigin(origin)).toEqual([normal, second]);
      expect(db.byApiOrigin(null)).toEqual([]);
      expect(db.byApiOrigin('http://example.org')).toEqual([]);
      expect(db.byApiOrigin('https://example.org:8443')).toEqual([]);
      expect(db.byCodeBuddyReference('code')).toEqual([main]);
      expect(db.byCodeBuddyReference('norm')).toEqual([]);
      expect(db.byClaudeKind('kiro')).toEqual([key]);
      expect(db.byDir(account('norm').dir)).toEqual([normal]);
      expect(db.byIdentity('codex', 'a'.repeat(64))).toEqual([other]);
      expect(events).toEqual([event]);
      const changed = db.write([{ op: 'api', key: second, config: { kind: 'codebuddy', codebuddyAccountId: 'code', origin } },
        { op: 'remove', key: normal, at: 1 }])!;
      expect(db.readCommit(changed).accounts.map(a => a.id)).toEqual([second.id, normal.id]);
      expect(db.byApiOrigin(origin)).toEqual([]);
      expect(db.byCodeBuddyReference('code')).toEqual([main, second]);
      db.write([{ op: 'remove', key: main, at: 2 }, { op: 'api', key: second, config: null }]);
      expect(db.byCodeBuddyReference('code')).toEqual([]);
      expect(db.hasCodeBuddyReference('code')).toBe(true);
      expect(db.byClaudeKind(null)).toEqual([{ ...key, id: 'default' }, second]);
      expect(events).toHaveLength(3);
      expect(db.revision).toBe(4);
      expect(snapshot).not.toHaveBeenCalled();
      expect(reads).not.toHaveBeenCalled();
    } finally { reads.mockRestore(); snapshot.mockRestore(); }
    expect(JSON.stringify(db.exportRollback())).not.toMatch(/\/first|\/second/);
  });
  it('matches only live official empty API addresses, distinct from the explicit domain and dynamic proxies', () => {
    const db = open({ file, legacy: sample() });
    const missing = { ...key, id: 'norm' }, empty = { ...key, id: 'empty' }, explicit = { ...key, id: 'domain' };
    const origin = 'https://api.anthropic.com';
    expect(db.byApiOrigin(null)).toEqual([missing]);
    db.write([
      { op: 'add', family: 'claude', account: account(empty.id), api: { kind: 'api', origin: '' } },
      { op: 'add', family: 'claude', account: account(explicit.id), api: { kind: 'api', origin } },
      { op: 'add', family: 'claude', account: account('main'), api: { kind: 'codebuddy', codebuddyAccountId: 'code' } },
      { op: 'api', key, config: { kind: 'kiro' } },
      { op: 'patch', key: empty, patch: { disabled: true, position: 0 } },
    ]);
    expect(db.byApiOrigin(null)).toEqual([empty, missing]);
    expect(db.byApiOrigin(origin)).toEqual([explicit]);
    db.write([{ op: 'remove', key: missing, at: 1 }]);
    expect(db.byApiOrigin(null)).toEqual([empty]);
    expect(db.byApiOrigin(origin)).toEqual([explicit]);
  });
  it('orders native and Kiro candidates by position and ID, isolating names, default and reserved dirs', () => {
    const db = open({ file, legacy: sample() });
    const local = { ...key, id: 'default' }, sub1 = { ...key, id: 'sub1' }, sub2 = { ...key, id: 'sub2' };
    const kiro = { ...key, id: 'kiro2' };
    db.write([{ op: 'add', family: 'claude', account: account(sub2.id) },
      { op: 'add', family: 'claude', account: account(sub1.id) },
      { op: 'add', family: 'claude', account: account(kiro.id), api: { kind: 'kiro' } },
      { op: 'patch', key: kiro, patch: { position: 0, disabled: true } },
      { op: 'patch', key: sub1, patch: { position: 3, disabled: true } }]);
    expect(db.byClaudeKind(null)).toEqual([local, sub1, sub2]);
    expect(db.byClaudeKind('kiro')).toEqual([kiro, key]);
    expect(db.byDir(path.join(root, 'local'))).toEqual([local]);
    expect(db.byDir(`${root}/unused/../same/`)).toEqual([key]);
    expect(db.byDir(account('other').dir)).toEqual([other]);
    expect(db.byDir(account('none').dir)).toEqual([]);
    db.write([{ op: 'remove', key, at: 7 }, { op: 'remove', key: sub1, at: 8 }]);
    expect(db.byClaudeKind('kiro')).toEqual([kiro]);
    expect(db.byClaudeKind(null)).toEqual([local, sub2]);
    expect(db.byDir(account('same').dir)).toEqual([]);
    expect(db.hasReservedDir(account('same').dir)).toBe(true);
    expect(db.byDir(account('other').dir)).toEqual([other]);
  });
  it('rejects invalid lookup keys and rolls back malformed candidate metadata without broadening queries', () => {
    const db = open({ file, legacy: sample() });
    const before = db.snapshot(true);
    expect(db.byApiOrigin.bind(db)).toThrow(/^账号元数据校验失败$/); // 缺参为 undefined，不是官方空地址。
    for (const origin of ['', 'invalid', 'file://host', 'https://a:99999', 'https://u:p@host', 'https://host/path',
      'https://host?query', 'https://host#part']) expect(() => db.byApiOrigin(origin)).toThrow(/^账号元数据校验失败$/);
    for (const source of ['', '!', 'a'.repeat(33)]) expect(() => db.byCodeBuddyReference(source)).toThrow();
    for (const dir of ['', 'relative', `${root}\0`]) expect(() => db.byDir(dir)).toThrow();
    expect(() => db.write([{ op: 'api', key, config: { kind: 'api', origin: 'https://example.org' } },
      { op: 'api', key, config: { kind: 'codebuddy', codebuddyAccountId: '!' } }])).toThrow();
    expect(db.snapshot(true)).toEqual(before);
    expect(db.byApiOrigin('https://example.org')).toEqual([]);
    expect(db.byClaudeKind('kiro')).toEqual([key]);
  });
  it('protects a CodeBuddy source through soft removal until the last Claude reference is purged', () => {
    const legacy = sample();
    put(path.join(root, 'norm', 'cosyee-api.json'), { apiKey: secret, codebuddy: { accountId: 'code' } });
    const db = open({ file, legacy });
    const main = { family: 'claude', id: 'norm' } as const;
    const plan = inspect().prepare("EXPLAIN QUERY PLAN SELECT 1 FROM accounts WHERE family='claude' AND codebuddy_id=? LIMIT 1").get('code');
    expect(plan?.detail).toMatch(/SEARCH .*account_codebuddy_ref/);
    expect(db.hasCodeBuddyReference('code')).toBe(true);
    expect(db.hasCodeBuddyReference('norm')).toBe(false);
    expect(db.revision).toBe(1);
    db.write([{ op: 'remove', key: main, at: 15 }]);
    db.close();
    const again = open();
    expect(again.hasCodeBuddyReference('code')).toBe(true);
    fs.rmSync(account('norm').dir, { recursive: true });
    again.write([{ op: 'purge', key: main, generation: 2 }]);
    expect(again.hasCodeBuddyReference('code')).toBe(false);
    expect(again.get({ family: 'codebuddy', id: 'code' })).toBeDefined();
  });
  it('notifies fallback pointers; guards directory until purge and permanently reserves purged IDs', () => {
    const db = open({ file, legacy: sample() });
    const purge = { op: 'purge', key, generation: 1 } as const;
    expect(() => db.write([purge])).toThrow();
    const event = db.write([{ op: 'remove', key, at: 15 }])!;
    expect(event.keys).toEqual([key, { family: 'claude', id: 'default' }]);
    expect(event.active).toEqual(['claude']);
    expect(event.delegates).toEqual(['kiro']);
    expect(db.hasReservedDir(account('same').dir)).toBe(true);
    const add = { op: 'add', family: 'codex', account: account('next', 'same') } as const;
    expect(() => db.write([add])).toThrow();
    expect(() => db.write([purge])).toThrow();
    fs.rmSync(account('same').dir, { recursive: true });
    const done = db.write([{ ...purge, generation: 2 }])!;
    expect(db.readCommit(done).accounts).toEqual([]);
    expect(db.get(key)).toBeUndefined();
    expect(db.snapshot(true).accounts.some(a => a.family === key.family && a.id === key.id)).toBe(false);
    expect(db.hasReservedDir(account('same').dir)).toBe(false);
    db.write([add]);
    db.close();
    const again = open();
    expect(again.hasReservedId(key)).toBe(true);
    expect(() => again.write([{ op: 'add', family: 'claude', account: account('same', 'newdir') }])).toThrow();
    expect(again.get(other)).toBeDefined();
  });
  it('isolates same-name groups by family and reads only event keys and related mappings', () => {
    const db = open({ file, legacy: sample() });
    const group = { id: 'team', name: '展示', position: 0, family: 'claude' } as const;
    db.write([{ op: 'displayGroup', value: group }, { op: 'patch', key, patch: { displayGroup: group.id } }]);
    expect(() => db.write([{ op: 'patch', key: other, patch: { displayGroup: group.id } }])).toThrow();
    db.write([{ op: 'displayGroup', value: { ...group, family: 'codex' } }, { op: 'patch', key: other, patch: { displayGroup: group.id } },
      { op: 'groupModels', tag: 'else', models: { fallback: 'extra' } }]);
    const event = db.write([{ op: 'patch', key, patch: { label: 'edit' } }])!;
    const part = db.readCommit(event);
    expect(part.accounts).toEqual([db.get(key)]);
    expect(part.displayGroups).toEqual([group]);
    expect(part.groups).toEqual({ kiro: { models: db.groupModels('kiro') } });
    expect(part.active).toEqual(db.snapshot().active);
    expect(part.quotaPanelAccounts).toBeUndefined();
    const removed = db.write([{ op: 'deleteGroup', family: 'claude', id: 'team' }])!;
    expect(removed.displayGroups).toEqual([{ family: 'claude', id: 'team' }]);
    expect(db.readCommit(removed).displayGroups).toEqual([]);
    expect(db.readCommit(event).revision).toBe(removed.revision);
    expect(db.byDisplayGroup('codex', group.id)).toEqual([other]);
    expect(db.displayGroup('codex', group.id)).toEqual({ ...group, family: 'codex' });
  });
  it('initializes the panel with SQL and returns the full key set only on initialization', () => {
    const db = open({ file: ':memory:' });
    db.write([{ op: 'add', family: 'claude', account: account(key.id) }]);
    const init = db.write([{ op: 'shown', key, shown: false }])!;
    expect(db.readCommit(init).quotaPanelAccounts).toEqual(['agy:default', 'claude:default', 'codex:default']);
    const update = db.write([{ op: 'shown', key, shown: true }])!;
    expect(db.readCommit(update).quotaPanelAccounts).toBeUndefined();
    expect(db.readCommit(update).accounts[0].shown).toBe(true);
  });
  it('separates display groups, API tags, overrides and indirect delegate changes', () => {
    const db = open({ file, legacy: sample() });
    const group = { op: 'groupModels', tag: 'kiro', models: { fallback: 'new' } } as const;
    expect(db.write([group])?.keys).toEqual([key]);
    db.write([
      { op: 'displayGroup', value: { family: 'claude', id: 'g', name: '展示', position: 1 } },
      { op: 'patch', key, patch: { displayGroup: 'g' } },
      { op: 'api', key, config: { kind: 'kiro', modelsCustom: true, models: {} } },
      { op: 'delegate', group: 'kirocli', id: key.id },
    ]);
    expect(db.byTag('kiro')).toEqual([key]);
    expect(db.byTag('kiro', true)).toEqual([]);
    expect(db.byDisplayGroup('claude', 'g')).toEqual([key]);
    expect(db.write([{ ...group, models: null }])?.keys).toEqual([]);
    expect(db.write([{ op: 'deleteGroup', family: 'claude', id: 'g' }])?.keys).toEqual([key]);
    expect(db.get(key)?.displayGroup).toBeUndefined();
    expect(() => db.write([{ op: 'patch', key, patch: { disabled: true } }])).toThrow();
    const event = db.write([{ op: 'active', family: 'claude', id: null }, { op: 'patch', key, patch: { disabled: true } }]);
    expect(event?.delegates.sort()).toEqual(['kiro', 'kirocli']);
    expect(db.snapshot().delegateDefaults.codex).toBe('default');
    db.write([{ op: 'api', key, config: { kind: 'kiro', tag: '' } }]);
    expect(db.byTag('kiro')).toEqual([]);
  });
  it('distinguishes implicit from explicit empty panel and accepts independent in-memory instances', () => {
    const db = open({ file: ':memory:' });
    db.write([{ op: 'add', family: 'claude', account: account(key.id) }]);
    expect(db.get(key)?.shown).toBe(true);
    expect(db.legacyFields().quotaPanelAccounts).toBeUndefined();
    const event = db.write([{ op: 'shown', key, shown: false, allKeys: ['claude:same'] }]);
    expect(event?.panelInitialized).toBe(true);
    expect(db.legacyFields().quotaPanelAccounts).toEqual([]);
    expect(db.get(key)?.shown).toBe(false);
    expect(open({ file: ':memory:' }).get(key)).toBeUndefined();
  });

  it('reads, writes, seeds, and validates account place without overwriting existing values', () => {
    const db = open({ file: ':memory:' });
    // 绑着节点的账号新增时留空，等用户选位置
    db.setNodeBindingCheck(() => 'node');
    const other = { family: 'claude' as const, id: 'other' };
    const def = { family: 'claude' as const, id: 'default' };
    db.write([
      { op: 'add', family: 'claude', account: account(key.id) },
      { op: 'add', family: 'claude', account: account(other.id) },
    ]);
    expect(db.placeOf(key)).toBeNull();
    expect(db.placeOf(def)).toBeNull();
    expect(db.get(key)?.place).toBeUndefined();

    const events: AccountCommit[] = [];
    db.subscribe(e => events.push(e));

    expect(() => db.setPlace(key, 'vm')).toThrow();
    expect(() => db.setPlace(key, 'vm', '   ')).toThrow();
    expect(() => db.setPlace(key, 'host', 'vm-a')).toThrow();
    const c1 = db.setPlace(key, 'vm', 'vm-a');
    expect(c1?.places).toEqual([key]);
    expect(db.selectedPlace(key)).toBe('vm');
    expect(db.get(key)?.place).toBe('vm');
    expect(events).toHaveLength(1);
    expect(events[0].places).toEqual([key]);

    // 写相同值不产生新版本和通知
    expect(db.setPlace(key, 'vm', 'vm-a')).toBeNull();
    expect(events).toHaveLength(1);

    // seedPlaces 只补 NULL，不覆盖已有值，再次执行幂等
    const c2 = db.seedPlaces([
      { key, place: 'host' },
      { key: other, place: 'host' },
      { key: def, place: 'host' },
    ]);
    expect(c2?.places).toEqual([other, def]);
    expect(db.selectedPlace(key)).toBe('vm');
    expect(db.selectedPlace(other)).toBe('host');
    expect(db.placeOf(def)).toBe('host');
    expect(db.seedPlaces([{ key: other, place: 'vm', vmId: 'vm-a' }, { key: def, place: 'vm', vmId: 'vm-a' }])).toBeNull();

    // 非法值被拒绝
    expect(() => db.setPlace(key, 'cloud' as never)).toThrow();
    expect(() => db.seedPlaces([{ key: other, place: '' as never }])).toThrow();

    // patch.place 也能改位并触发 places 通知
    const c3 = db.write([{ op: 'patch', key: other, patch: { place: 'vm', vmId: 'vm-a' } }]);
    expect(c3?.places).toEqual([other]);
    expect(db.selectedPlace(other)).toBe('vm');
    expect(db.vmIdOf(other)).toBe('vm-a');
    expect(db.setPlace(other, 'vm', 'vm-b')?.places).toEqual([other]);
    expect(db.get(other)?.vmId).toBe('vm-b');
    db.setPlace(key, 'host');
    expect(db.get(key)?.vmId).toBeUndefined();

    // 不存在或移除后 placeOf 返回 undefined（与存在但未填位置的 null 区分）
    expect(db.placeOf({ family: 'claude', id: 'nonexistent' })).toBeUndefined();
    db.write([{ op: 'remove', key: other, at: 99 }]);
    expect(db.placeOf(other)).toBeUndefined();
    expect(db.vmIdOf(other)).toBeUndefined();
    db.write([{ op: 'restore', key: other, place: 'vm', vmId: 'vm-c', directoryPlace: 'vm' }]);
    expect(db.vmIdOf(other)).toBe('vm-c');
  });

  it('keeps v1 schema compatible with old open-check and repairs missing place column once', () => {
    const legacy = sample();
    const db = open({ file, legacy });
    db.setPlace(key, 'vm', 'vm-a');
    db.setPlace({ family: 'claude', id: 'default' }, 'host');
    const expectedMigrationId = db.migrationId;
    db.close();

    // 模拟旧版只读启动校验 + 旧版按名 SELECT 与显式列 INSERT
    const sql = inspect();
    expect(sql.prepare('PRAGMA user_version').get()?.user_version).toBe(1);
    expect(sql.prepare('PRAGMA quick_check(1)').get()?.quick_check).toBe('ok');
    expect(sql.prepare('PRAGMA foreign_key_check').get()).toBeUndefined();
    for (const tbl of ['accounts', 'reserved_ids', 'active', 'delegates', 'display_groups', 'panel', 'group_models', 'observations']) {
      sql.prepare(`SELECT 1 FROM ${tbl} LIMIT 1`).get();
    }
    expect(sql.prepare("SELECT count(*) AS n FROM accounts WHERE id='default' AND removed IS NULL").get()?.n).toBe(3);
    const oldRow = sql.prepare('SELECT a.* FROM accounts a WHERE a.family=? AND a.id=?').get('claude', key.id) as Record<string, unknown>;
    expect(oldRow.label).toBe('测试');
    expect(oldRow.place).toBe('vm');
    // 旧版显式列 INSERT 不写 place，应能写入且 place 为 NULL
    sql.prepare(`INSERT INTO accounts(family,id,dir,dir_key,label,created,position) VALUES('claude','oldins',?,?,'old',1,99)`)
      .run(path.join(root, 'oldins'), path.join(root, 'oldins').toLowerCase());
    expect(sql.prepare("SELECT place FROM accounts WHERE family='claude' AND id='oldins'").get()?.place).toBeNull();
    sql.prepare("DELETE FROM accounts WHERE family='claude' AND id='oldins'").run();

    // 模拟旧版 v1：还原目录约束后才能删除位置列，同时验证 guest_generation 迁移。
    const schema = String(sql.prepare("SELECT sql FROM sqlite_schema WHERE name='accounts'").get()?.sql);
    const fields = sql.prepare('PRAGMA table_info(accounts)').all().map(c => c.name).filter(n => n !== 'guest_generation').join(',');
    const oldSchema = schema.replace('CREATE TABLE accounts', 'CREATE TABLE old_accounts').replace('guest_generation INTEGER,', '')
      .replace(/PRIMARY KEY\(family,id\), CHECK\([\s\S]+$/, "PRIMARY KEY(family,id), CHECK(id='default' OR dir IS NOT NULL)) STRICT");
    sql.exec(`PRAGMA foreign_keys=OFF; ${oldSchema}; INSERT INTO old_accounts(${fields}) SELECT ${fields} FROM accounts;
      DROP TABLE accounts; ALTER TABLE old_accounts RENAME TO accounts; DROP TABLE guest_intents;
      ALTER TABLE accounts DROP COLUMN place; ALTER TABLE accounts DROP COLUMN vm_id; PRAGMA foreign_keys=ON`);
    const hasPlace = () => (sql.prepare('PRAGMA table_info(accounts)').all() as Array<{ name: string }>).some(c => c.name === 'place');
    expect(hasPlace()).toBe(false);
    // 无 expectedMigrationId 时拒绝升级写库
    expect(() => open({ file })).toThrow();
    expect(hasPlace()).toBe(false);
    // 带 expectedMigrationId 重开后自动补齐 place 列
    const repaired = open({ file, requireMigrated: true, expectedMigrationId });
    expect(hasPlace()).toBe(true);
    expect(repaired.placeOf(key)).toBeNull();
    repaired.setPlace(key, 'vm', 'vm-a');
    expect(repaired.selectedPlace(key)).toBe('vm');
    repaired.close();
    // 再次重开不再改动 schema_version
    const beforeSchema = Number(sql.prepare('PRAGMA schema_version').get()?.schema_version);
    const again = open({ file, requireMigrated: true, expectedMigrationId });
    expect(Number(sql.prepare('PRAGMA schema_version').get()?.schema_version)).toBe(beforeSchema);
    expect(again.selectedPlace(key)).toBe('vm');
    expect(again.vmIdOf(key)).toBe('vm-a');
  });

  it('includes places in backup/restore only when present and leaves old backups unset', () => {
    // 旧备份不含 places：导入后 place 均为 null，且 exportRollback 不带 places
    const legacy = sample();
    const db1 = open({ file, legacy });
    expect(db1.placeOf(key)).toBeNull();
    expect(db1.exportRollback().places).toBeUndefined();

    // 写入 place 后 exportRollback 携带 places，并可作为备份恢复到新库
    db1.setPlace(key, 'vm', 'vm-west');
    db1.setPlace({ family: 'claude', id: 'default' }, 'host');
    const exported = db1.exportRollback();
    expect(exported.places).toEqual({ 'claude:default': 'host', 'claude:same': 'vm' });
    db1.close();

    const file2 = path.join(root, 'restored.sqlite');
    const db2 = open({
      file: file2,
      legacy: {
        ...legacy,
        places: exported.places,
        vmIds: exported.vmIds,
      },
    });
    expect(db2.selectedPlace(key)).toBe('vm');
    expect(db2.vmIdOf(key)).toBe('vm-west');
    expect(db2.placeOf({ family: 'claude', id: 'default' })).toBe('host');
    expect(db2.placeOf({ family: 'claude', id: 'norm' })).toBeNull();
    expect(db2.exportRollback().places).toEqual({ 'claude:default': 'host', 'claude:same': 'vm' });
  });
});
