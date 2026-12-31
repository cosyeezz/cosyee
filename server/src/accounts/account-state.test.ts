import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sanitize, StateStore } from '../workspaces.js';
import { AccountDatabase, mergeAccountRollback } from './database.js';
import { API_FILE, API_GROUPS_FILE } from './api-config.js';

const sqlite = vi.hoisted((): { load?: () => unknown } => ({}));
vi.mock('node:module', async original => {
  const actual = await original<typeof import('node:module')>();
  return {
    ...actual,
    createRequire(url: string | URL) {
      const load = actual.createRequire(url);
      return (id: string) => id === 'node:sqlite' && sqlite.load ? sqlite.load() : load(id);
    },
  };
});

describe('StateStore 账号切库', () => {
  let dir: string;
  let file: string;
  let database: string;
  const stores: StateStore[] = [];
  const rootVars = [
    'COSYEE_ACCOUNTS_DIR', 'COSYEE_AGY_ACCOUNTS_DIR', 'COSYEE_CODEX_ACCOUNTS_DIR',
    'COSYEE_CODEBUDDY_ACCOUNTS_DIR', 'COSYEE_DSH_ACCOUNTS_DIR', 'COSYEE_PI_ACCOUNTS_DIR',
    'COSYEE_SUBAGENT_ACCOUNTS_DIR', 'COSYEE_KIROCLI_DIR',
  ];
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-state-'));
    for (const name of rootVars) vi.stubEnv(name, path.join(dir, 'configured', name));
    file = path.join(dir, 'state.json');
    database = path.join(dir, 'accounts.sqlite');
  });
  afterEach(() => {
    delete sqlite.load;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const store of stores.splice(0)) store.closeAccounts();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function open(stateFile = file, dbFile?: string, groupsFile?: string) {
    const store = new StateStore(stateFile, { file: dbFile, groupsFile });
    stores.push(store);
    return store;
  }
  function disk() { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  function put(value: unknown) { fs.writeFileSync(file, JSON.stringify(value)); }
  function account(id: string, name = id) {
    return { id, label: id, dir: path.join(dir, name), createdAt: 1 };
  }

  async function blocked(groupsFile?: string) {
    const before = fs.existsSync(file) ? fs.readFileSync(file) : undefined;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = open(file, undefined, groupsFile);
    expect(() => store.accountDb).toThrow('未成功加载');
    await expect(store.load()).rejects.toThrow('未成功加载');
    store.save();
    await expect(store.idle()).rejects.toThrow('禁止覆盖');
    if (before) expect(fs.readFileSync(file)).toEqual(before);
    else expect(fs.existsSync(file)).toBe(false);
  }

  it.each(['缺少模块', '导出缺失', '导出不可用', '构造失败'])('sqlite %s 时不留迁移证据，恢复后同目录仍可首次导入', async fault => {
    const raw = { accounts: { list: [account('acc1')], active: 'acc1', sessions: { first: 'acc1' } } };
    put(raw);
    sqlite.load = () => {
      if (fault === '缺少模块') throw new Error('mock-only');
      if (fault === '构造失败') return { DatabaseSync: class { constructor() { throw new Error('mock-only'); } } };
      return fault === '导出缺失' ? {} : { DatabaseSync: {} };
    };
    await blocked();
    const nested = path.join(dir, 'missing', 'accounts.sqlite');
    expect(() => new AccountDatabase({ file: nested, legacy: { raw, sanitized: sanitize(raw), groupsFile: null } }))
      .toThrow(/^账号库打开或迁移失败；已禁止自动重建，请检查迁移标志及备份$/);
    expect(fs.readdirSync(dir)).toEqual(['state.json']);
    delete sqlite.load;
    const store = open();
    await store.load();
    expect(store.accountDb.revision).toBe(1);
    expect(store.state.accounts).toEqual(raw.accounts);
    expect(disk()).toEqual({ migrationId: store.accountDb.migrationId, accounts: { sessions: raw.accounts.sessions } });
    expect(fs.existsSync(database + '.legacy-v1.json')).toBe(true);
    expect(fs.existsSync(database + '.migrated')).toBe(true);
  });

  it('旧 Agy max 回落强度，保留模型并丢弃旧权限模式', async () => {
    const old = { engine: 'agy', model: 'gemini', effort: 'max' };
    put({ engineConfigs: { 'agy:a': old }, sessionConfigs: { sid: { ...old, permissionMode: 'plan' } } });
    const store = open();
    await store.load();
    expect(store.state.engineConfigs?.['agy:a']).toEqual({ ...old, effort: 'medium' });
    expect(store.state.sessionConfigs.sid).toEqual({ ...old, effort: 'medium' });
  });

  it('首次迁移与按 SQLite 账号重开都保留 Pi 动态档，其他引擎不接受 Pi 专属值', async () => {
    const pi = { engine: 'pi', model: 'vendor/model', effort: 'deep.v2-fast' };
    const agy = { engine: 'agy', model: 'gemini', effort: 'high' };
    const codex = { engine: 'codex', model: 'gpt', effort: 'persistent' };
    const claude = { model: 'opus', effort: 'max' };
    const engineConfigs = { 'pi:acc1': pi, 'pi:': { ...pi, effort: 'none' }, 'agy:': agy, 'codex:': codex };
    const sessionConfigs = { pi: { ...pi, effort: 'minimal' }, agy, codex, claude };
    const choice = { account: 'acc1', model: pi.model };
    const target = { ...choice, engine: 'pi', effort: pi.effort };
    const handoffPrefs = {
      'pi:acc1': { target: { ...choice, effort: 'none' } },
      default: { target },
      'pi:default': { target: choice },
    };
    put({
      piAccounts: { list: [{ ...account('acc1'), provider: 'demo', authType: 'oauth' }], active: 'acc1' },
      engineConfigs: { ...engineConfigs, 'pi:bad': { ...pi, effort: 'bad value' } },
      sessionConfigs: {
        ...sessionConfigs, badPi: { ...pi, effort: 'a'.repeat(65) }, badAgy: { ...agy, effort: pi.effort },
        badClaude: { ...claude, effort: pi.effort }, badCodex: { ...codex, effort: pi.effort },
      },
      handoffPrefs: {
        ...handoffPrefs, 'pi:gone': handoffPrefs['pi:acc1'],
        default: { organize: { account: 'gone', ...claude }, target },
        'pi:default': { organize: { ...choice, effort: 'bad/value' }, target: { ...choice, effort: '-bad' } },
      },
    });
    const first = open();
    await first.load();
    const migrationId = first.accountDb.migrationId;
    function check(store: StateStore) {
      expect(store.accountDb.migrationId).toBe(migrationId);
      expect(store.state.piAccounts.active).toBe('acc1');
      expect(store.state.engineConfigs).toEqual(engineConfigs);
      expect(store.state.sessionConfigs).toEqual(sessionConfigs);
      expect(store.state.handoffPrefs).toEqual(handoffPrefs);
      expect(disk()).not.toHaveProperty('piAccounts');
    }
    check(first);
    first.closeAccounts();
    // 直接重开迁移投影，不能靠先保存一次清洗后的内存值绕过重开校验。
    const next = open();
    await next.load();
    check(next);
    next.save();
    await next.idle();
    expect(disk()).toMatchObject({ migrationId, engineConfigs, sessionConfigs });
    expect(disk().handoffPrefs).toEqual(handoffPrefs);
  });

  it('首次切换保留旧会话、pin/once、委派默认和其他引擎，重启在过滤偏好前读取 SQL', async () => {
    const pref = {
      target: { engine: 'pi', account: 'acc1', model: 'vendor/model', effort: 'high' },
    };
    const sessionConfigs = { old: { engine: 'future', model: 'other', effort: 'high' } };
    put({
      current: 'home', unrelated: { keep: true }, sessionConfigs,
      accounts: {
        list: [{ ...account('acc1'), identityHash: 'a'.repeat(64) }], active: 'acc1', subagent: { claude: 'acc1' }, mode: 'old',
        sessions: { old: 'gone', pinned: 'gone', keep: 'gone' },
        pins: {
          pinned: { kind: 'pin', account: 'acc1' }, keep: { kind: 'once', account: 'default' },
          first: { kind: 'once', account: 'acc1' },
        },
      },
      piAccounts: { list: [{ ...account('acc1', 'pi'), provider: 'demo', authType: 'oauth' }], active: 'acc1' },
      delegateDefaultAccounts: { pi: 'acc1' }, handoffPrefs: { acc1: pref },
      disabledAccounts: { agy: ['default'] }, accountMaxRuns: { 'pi:acc1': 3 },
      hiddenLocalAccounts: { codex: 'hidden' }, quotaPanelAccounts: ['pi:acc1'],
    });
    const store = open();
    await store.load();
    const migrationId = store.accountDb.migrationId;
    const sessions = { old: 'gone', pinned: 'acc1', keep: 'gone', first: 'acc1' };
    expect(store.state.accounts.sessions).toEqual(sessions);
    expect(disk()).toEqual({
      migrationId, current: 'home', unrelated: { keep: true }, sessionConfigs, accounts: { sessions }, handoffPrefs: { acc1: pref },
    });
    expect(store.getDelegateDefaultAccounts()).toEqual({ claude: 'acc1', pi: 'acc1' });
    store.state.accounts.sessions.more = 'gone';
    store.state.accounts.list[0].label = '内存变更不可回写';
    store.save();
    await store.idle();
    const saved = disk();
    expect(saved.accounts).toEqual({ sessions: { ...sessions, more: 'gone' } });
    expect(saved.sessionConfigs).toEqual(sessionConfigs);
    expect(saved.migrationId).toBe(migrationId);
    for (const key of Object.keys(store.accountDb.legacyFields())) {
      if (key !== 'accounts') expect(saved).not.toHaveProperty(key);
    }
    store.closeAccounts();
    const next = open();
    expect(next.accountDb.migrationId).toBe(migrationId);
    expect(next.state.handoffPrefs.acc1).toEqual(pref);
    expect(next.state.accounts.list[0].label).toBe('acc1');
    expect(next.state.accounts.list[0].identityHash).toBe('a'.repeat(64));
    expect(next.state.accounts.active).toBe('acc1');
    expect(next.getDelegateDefaultAccounts()).toEqual({ claude: 'acc1', pi: 'acc1' });
    expect(next.state.piAccounts.active).toBe('acc1');
    expect(next.getAccountMaxRuns('pi', 'acc1')).toBe(3);
    expect(next.isAccountDisabled('agy', 'default')).toBe(true);
    expect(next.getHiddenLocalAccount('codex')).toBe('hidden');
    expect(next.state.quotaPanelAccounts).toEqual(['pi:acc1']);
    expect(next.state.accounts.sessions).toEqual(saved.accounts.sessions);
  });

  it('首次切换只发布合法绑定，保留原文未知字段，未另存即可离线回退', () => {
    const sessions = { history: 'gone', local: 'default', fixed: 'acc1' };
    put({
      unrelated: { keep: true },
      accounts: {
        list: [account('acc1')], extra: 42,
        sessions: { ...sessions, fixed: false, 'bad/path': 'acc1', bad: 'no!', object: { token: 'mock-only' } },
        pins: { fixed: { kind: 'once', account: 'acc1' } },
      },
    });
    const store = open();
    expect(store.state.accounts.sessions).toEqual(sessions);
    expect(disk().accounts).toEqual({ extra: 42, sessions });
    const { state } = store.accountDb.prepareRollback(disk());
    expect(state.accounts.sessions).toEqual(sessions);
    expect(state.unrelated).toEqual({ keep: true });
    const backup = fs.readFileSync(database + '.legacy-v1.json', 'utf8');
    expect(backup).not.toContain('mock-only');
    expect(JSON.parse(backup).fields.accounts).not.toHaveProperty('sessions');
  });

  it.each([undefined, 'delegate', 'native'])('旧 kind 与 mode=%s：首次重启保留 API 委派路线和组映射，不把凭据带进状态或备份', mode => {
    const item = account('acc1');
    fs.mkdirSync(item.dir);
    fs.writeFileSync(path.join(item.dir, API_FILE), JSON.stringify({ apiKey: 'mock-only', tag: 'demo' }));
    const groupsFile = path.join(dir, API_GROUPS_FILE);
    fs.writeFileSync(groupsFile, JSON.stringify({ demo: { models: {} } }));
    put({
      accounts: { list: [item], subagent: { claude: item.id } },
      subagents: { kind: 'claude', mode, claude: { model: 'opus', agents: { review: { model: 'sonnet' } } } },
    });
    const main = sanitize(disk());
    expect(main.subagents.delegate.default?.group).toBe('api');
    expect(main.subagents.delegate.default?.model).toBe('opus');
    expect(main.subagents.delegate.agents?.review).toMatchObject({ group: 'api', model: 'sonnet' });
    const store = open(file, undefined, groupsFile);
    expect(store.getDelegateDefaultAccounts()).toEqual({ api: 'acc1' });
    expect(store.state.subagents.delegate.default?.group).toBe('api');
    store.closeAccounts();
    const next = open();
    expect(next.state.subagents.delegate.default?.group).toBe('api');
    expect(next.state.subagents).toEqual(main.subagents);
    expect(next.state.subagents).not.toHaveProperty('mode');
    expect(next.accountDb.groupModels('demo')).toEqual({});
    expect(fs.readFileSync(file, 'utf8')).not.toContain('mock-only');
    expect(fs.readFileSync(database + '.legacy-v1.json', 'utf8')).not.toContain('mock-only');
  });

  it.each([
    { kind: 'api', group: 'api', extra: {} },
    { kind: 'codebuddy', group: 'api', extra: { codebuddy: { accountId: 'code' } } },
    { kind: 'kiro', group: 'kiro', extra: { kiro: { method: 'builderId', keyId: 1, credentialId: 2 } } },
  ] as const)('旧顶层显式 Claude 默认按 $kind 归组，重开保留，清除后不复活', async ({ group, extra }) => {
    const item = account('acc1');
    fs.mkdirSync(item.dir);
    const config = path.join(item.dir, API_FILE);
    const bytes = Buffer.from(JSON.stringify({ apiKey: 'mock-only', ...extra }));
    fs.writeFileSync(config, bytes);
    put({ accounts: { list: [item], sessions: { old: item.id } }, delegateDefaultAccounts: { claude: item.id } });
    const store = open();
    await store.load();
    const expected = { [group]: item.id };
    expect(store.getDelegateDefaultAccounts()).toEqual(expected);
    const migrationId = store.accountDb.migrationId;
    expect(disk()).toEqual({ migrationId, accounts: { sessions: { old: item.id } } });
    const backup = fs.readFileSync(database + '.legacy-v1.json');
    expect(JSON.parse(backup.toString())).toEqual(store.accountDb.exportRollback());
    expect(backup.toString()).not.toContain('mock-only');
    store.state.accounts.sessions.newer = item.id;
    store.save();
    await store.idle();
    store.closeAccounts();
    const next = open();
    expect(next.accountDb.migrationId).toBe(migrationId);
    expect(next.getDelegateDefaultAccounts()).toEqual(expected);
    const { state } = next.accountDb.prepareRollback(disk());
    expect(state).toMatchObject({ delegateDefaultAccounts: expected, accounts: { sessions: { old: item.id, newer: item.id } } });
    next.accountDb.write([{ op: 'delegate', group, id: null }]);
    expect(next.getDelegateDefaultAccounts()).toEqual({});
    next.closeAccounts();
    expect(open().getDelegateDefaultAccounts()).toEqual({});
    expect(fs.readFileSync(config)).toEqual(bytes);
    expect(fs.readFileSync(database + '.legacy-v1.json')).toEqual(backup);
  });

  it.each(['api', 'kiro'])('旧顶层显式 Claude 与 %s 默认冲突时保留原始字节，不留迁移证据', async group => {
    const list = [account('acc1'), account('acc2')];
    for (const item of list) {
      fs.mkdirSync(item.dir);
      fs.writeFileSync(path.join(item.dir, API_FILE), JSON.stringify({ apiKey: 'mock-only',
        ...(group === 'kiro' ? { kiro: { method: 'builderId', keyId: 1, credentialId: 2 } } : {}) }));
    }
    put({ accounts: { list }, delegateDefaultAccounts: { claude: 'acc1', [group]: 'acc2' } });
    await blocked();
    expect(fs.readdirSync(dir).sort()).toEqual(['acc1', 'acc2', 'state.json']);
  });

  it('空目录初始化，独立文件注入不串库，关闭幂等且不能隐式重开', async () => {
    const store = open();
    const id = store.accountDb.migrationId;
    expect(disk().migrationId).toBe(id);
    expect(fs.existsSync(database)).toBe(true);
    const other = path.join(dir, 'other.json');
    fs.writeFileSync(other, JSON.stringify({ current: 'other' }));
    const second = open(other, path.join(dir, 'second.sqlite'));
    expect(second.accountDb.migrationId).not.toBe(id);
    store.setAccountDisabled('claude', 'default', true);
    expect(second.isAccountDisabled('claude', 'default')).toBe(false);
    store.closeAccounts();
    store.closeAccounts();
    expect(() => store.accountDb).toThrow('已关闭');
    await expect(store.load()).rejects.toThrow('已关闭');
    expect(open().isAccountDisabled('claude', 'default')).toBe(true);
  });

  it.each(['标志丢失', '标志错误', '状态丢失', '库全丢', '旁标丢失', '备份损坏', '库损坏', '旧字段混入'])('%s 时停写', async fault => {
    open().closeAccounts();
    if (fault === '标志丢失') put({ current: 'old' });
    if (fault === '标志错误') put({ ...disk(), migrationId: 'wrong' });
    if (fault === '状态丢失') fs.unlinkSync(file);
    if (fault === '库全丢') for (const suffix of ['', '.migrated', '.legacy-v1.json']) fs.unlinkSync(database + suffix);
    if (fault === '旁标丢失') fs.unlinkSync(database + '.migrated');
    if (fault === '备份损坏') fs.writeFileSync(database + '.legacy-v1.json', '{}');
    if (fault === '库损坏') fs.writeFileSync(database, 'broken');
    if (fault === '旧字段混入') put({ ...disk(), disabledAccounts: {} });
    await blocked();
    if (fault === '库全丢') expect(fs.existsSync(database)).toBe(false);
    if (fault === '库损坏') expect(fs.readFileSync(database, 'utf8')).toBe('broken');
  });

  it.each(['null', '[]', '{"accounts":{"list":[{}]}}', '{"accounts":{"sessions":[]}}', '{"accounts":{"sessions":{}}}'])('非法或无法确认来源 %s 不建库', async text => {
    fs.writeFileSync(file, text);
    await blocked();
    expect(fs.existsSync(database)).toBe(false);
  });

  it.each(['.migrated', '.legacy-v1.json', '-wal', '-shm', '-journal'])('仅残留 %s 时不重建', async suffix => {
    put({ current: 'legacy' });
    fs.writeFileSync(database + suffix, 'evidence');
    await blocked();
    expect(fs.existsSync(database)).toBe(false);
    expect(fs.readFileSync(database + suffix, 'utf8')).toBe('evidence');
  });

  it('直接清洗旧状态不打开数据库，也不在状态目录写文件', () => {
    vi.stubEnv('COSYEE_HOME', dir);
    const snapshot = vi.spyOn(AccountDatabase.prototype, 'snapshot');
    const state = sanitize({ accounts: { list: [account('acc1')], pins: { first: { kind: 'once', account: 'acc1' } } } });
    expect(state.accounts.sessions).toEqual({ first: 'acc1' });
    expect(snapshot).not.toHaveBeenCalled();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('新装允许调度、恢复文件和空的预建账号根目录，保存重启不触碰其他文件', async () => {
    const scheduler = path.join(dir, 'scheduler.sqlite');
    const inflight = path.join(dir, 'inflight.json');
    fs.writeFileSync(scheduler, Buffer.from([0, 255, 1]));
    fs.writeFileSync(inflight, '{"job":1}\n');
    for (const name of rootVars) fs.mkdirSync(process.env[name]!, { recursive: true });
    fs.mkdirSync(path.join(dir, 'codex-accounts'));
    const store = open();
    await store.load();
    const migrationId = store.accountDb.migrationId;
    store.save();
    await store.idle();
    store.closeAccounts();
    expect(open().accountDb.migrationId).toBe(migrationId);
    expect(fs.readFileSync(scheduler)).toEqual(Buffer.from([0, 255, 1]));
    expect(fs.readFileSync(inflight, 'utf8')).toBe('{"job":1}\n');
    for (const name of rootVars) expect(fs.readdirSync(process.env[name]!)).toEqual([]);
  });

  it.each(rootVars)('状态缺失但配置的 %s 留有账号目录时停写', async name => {
    const evidence = path.join(process.env[name]!, 'acc1');
    fs.mkdirSync(evidence, { recursive: true });
    await blocked();
    expect(fs.existsSync(database)).toBe(false);
    expect(fs.statSync(evidence).isDirectory()).toBe(true);
  });

  it.each([
    'state.json.bak', 'state.json.1.2.3.tmp', 'accounts.sqlite', 'accounts.sqlite.migrated',
    'accounts.sqlite.legacy-v1.json', 'accounts.sqlite-wal', 'accounts.sqlite.bak',
    'codex-accounts/acc1/auth.json', 'pi-accounts/acc1/auth.json', API_GROUPS_FILE,
  ])('状态缺失且存在 %s 时保留证据，不建新库', async name => {
    const evidence = path.join(dir, name);
    fs.mkdirSync(path.dirname(evidence), { recursive: true });
    fs.writeFileSync(evidence, 'old');
    await blocked();
    expect(fs.readFileSync(evidence, 'utf8')).toBe('old');
    if (evidence !== database) expect(fs.existsSync(database)).toBe(false);
    expect(fs.existsSync(database + '.migrated')).toBe(name === 'accounts.sqlite.migrated');
  });

  it('仅有独立指定的旧组映射时也不新建账号库', async () => {
    const groups = path.join(dir, 'import', API_GROUPS_FILE);
    fs.mkdirSync(path.dirname(groups));
    fs.writeFileSync(groups, '{"demo":{"models":{}}}');
    await blocked(groups);
    expect(fs.readFileSync(groups, 'utf8')).toBe('{"demo":{"models":{}}}');
    expect(fs.existsSync(database)).toBe(false);
  });

  it('预设账号根路径是普通文件时停写并保留原件', async () => {
    const root = process.env.COSYEE_PI_ACCOUNTS_DIR!;
    fs.mkdirSync(path.dirname(root));
    fs.writeFileSync(root, 'wrong type');
    await blocked();
    expect(fs.readFileSync(root, 'utf8')).toBe('wrong type');
    expect(fs.existsSync(database)).toBe(false);
  });

  it('账号根目录读取失败不视为空目录', async () => {
    const root = process.env.COSYEE_CODEX_ACCOUNTS_DIR!;
    fs.mkdirSync(root, { recursive: true });
    const opendir = fs.opendirSync;
    const spy = vi.spyOn(fs, 'opendirSync').mockImplementation((target, options) => {
      if (target === root) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return opendir(target, options);
    });
    await blocked();
    expect(spy.mock.calls.some(([target]) => target === root)).toBe(true);
    expect(fs.existsSync(database)).toBe(false);
  });

  it('状态缺失且存在旧文件时不猜测全新安装', async () => {
    fs.writeFileSync(path.join(dir, 'state.json.corrupt-1'), 'old');
    await blocked();
    expect(fs.existsSync(database)).toBe(false);
  });

  it('SQL 已提交但原状态变化时保留新内容和证据，重启不自动续切', async () => {
    put({ current: 'first' });
    const snapshot = AccountDatabase.prototype.snapshot;
    vi.spyOn(AccountDatabase.prototype, 'snapshot').mockImplementationOnce(function (this: AccountDatabase) {
      put({ current: 'changed' });
      return snapshot.call(this);
    });
    expect(() => open().accountDb).toThrow();
    expect(disk()).toEqual({ current: 'changed' });
    expect(fs.existsSync(database + '.migrated')).toBe(true);
    await blocked();
  });

  it('按提交同步排序、默认、面板和清理，不全量读写，不碰历史绑定，支持离线回退', async () => {
    const store = open();
    const db = store.accountDb;
    const full = vi.spyOn(db, 'snapshot');
    const delta = vi.spyOn(db, 'readCommit');
    const save = vi.spyOn(store, 'save');
    const key = { family: 'claude', id: 'acc1' } as const;
    db.write([
      { op: 'add', family: 'claude', account: account('acc1') },
      { op: 'add', family: 'claude', account: account('acc2') },
      { op: 'add', family: 'codex', account: account('acc1', 'codex') },
      { op: 'active', ...key }, { op: 'delegate', group: 'claude', id: 'acc1' },
    ]);
    expect(store.state.accounts.active).toBe('acc1');
    expect(store.getDelegateDefaultAccounts()).toEqual({ claude: 'acc1' });
    const stable = store.state.accounts.list[1];
    const codex = store.state.codexAccounts;
    store.state.accounts.sessions.history = 'acc1';
    db.write([{ op: 'patch', key, patch: { label: 'updated', position: 3, maxRuns: 5 } }]);
    expect(delta).toHaveBeenCalledTimes(2);
    expect(delta.mock.calls[1][0].keys).toEqual([key]);
    expect(store.state.accounts.list[0]).toBe(stable);
    expect(store.state.accounts.list[1].label).toBe('updated');
    expect(store.getAccountMaxRuns('claude', 'acc1')).toBe(5);
    expect(store.state.codexAccounts).toBe(codex);
    store.setShownInQuota('claude', 'acc1', false, ['claude:acc1', 'codex:acc1']);
    expect(store.state.quotaPanelAccounts).toEqual(['codex:acc1']);
    store.setShownInQuota('claude', 'acc1', true, []);
    expect(store.state.quotaPanelAccounts).toEqual(['claude:acc1', 'codex:acc1']);
    store.setHiddenLocalAccount('codex', 'local');
    expect(store.getHiddenLocalAccount('codex')).toBe('local');
    db.write([{ op: 'remove', key, at: 12 }]);
    expect(store.state.accounts.list).toEqual([stable]);
    expect(store.state.accounts.active).toBeNull();
    expect(store.getDelegateDefaultAccounts()).toEqual({});
    expect(store.state.quotaPanelAccounts).toEqual(['codex:acc1']);
    expect(store.state.accountMaxRuns).toBeUndefined();
    expect(store.state.accounts.sessions.history).toBe('acc1');
    expect(full).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    store.save();
    await store.idle();
    const rollback = db.exportRollback();
    store.closeAccounts();
    const merged = mergeAccountRollback(disk(), rollback);
    expect(merged.accounts.sessions.history).toBe('acc1');
    expect(merged.accounts.list).toEqual([stable]);
    expect(merged.codexAccounts.list).toEqual([account('acc1', 'codex')]);
    expect(open().state.accounts.sessions.history).toBe('acc1');
  });

  it.each([false, true])('移除提交清理同族跨引擎交接两端，保留异族同名和历史（跳版=%s）', async gap => {
    const keep = {
      'codex:acc1': { target: { account: 'acc1', model: 'model' } },
      default: { target: { engine: 'codex', account: 'acc1', model: 'model' } },
    };
    const handoffPrefs = {
      ...keep,
      acc1: { target: { account: 'default', model: 'opus' } },
      'kirocli:acc1': { target: { account: 'default', model: 'model' } },
      'codex:default': { target: { engine: 'kirocli', account: 'acc1', model: 'model' } },
      acc2: { target: { account: 'acc1', model: 'opus' } },
    };
    put({ accounts: { list: [account('acc1'), account('acc2')], sessions: { history: 'acc1' } },
      codexAccounts: { list: [account('acc1', 'codex')] }, handoffPrefs });
    const store = open();
    expect(store.state.handoffPrefs).toEqual(handoffPrefs);
    const db = store.accountDb;
    const save = vi.spyOn(store, 'save');
    const writer = gap ? new AccountDatabase({ file: database, requireMigrated: true, expectedMigrationId: db.migrationId }) : db;
    try {
      writer.write([{ op: 'remove', key: { family: 'claude', id: 'acc1' }, at: 12 }]);
    } finally {
      if (gap) writer.close();
    }
    if (gap) store.setAccountDisabled('codex', 'default', true);
    expect(store.state.handoffPrefs).toEqual(keep);
    expect(save).toHaveBeenCalledTimes(1);
    await store.idle();
    expect(disk().handoffPrefs).toEqual(keep);
    expect(disk().accounts.sessions).toEqual({ history: 'acc1' });
    store.closeAccounts();
    expect(open().state.handoffPrefs).toEqual(keep);
  });

  it('仅跨过版本时重建一次，并保留绑定', () => {
    const store = open();
    const db = store.accountDb;
    const full = vi.spyOn(db, 'snapshot');
    store.state.accounts.sessions.history = 'gone';
    const other = new AccountDatabase({ file: database, requireMigrated: true, expectedMigrationId: db.migrationId });
    try {
      other.write([{ op: 'add', family: 'claude', account: account('acc1') }]);
    } finally {
      other.close();
    }
    store.setAccountDisabled('codex', 'default', true);
    expect(store.state.accounts.list).toEqual([account('acc1')]);
    expect(store.state.accounts.sessions.history).toBe('gone');
    expect(store.clearAccountDisabled('codex', 'default')).toBe(true);
    expect(full).toHaveBeenCalledTimes(1);
  });
});
