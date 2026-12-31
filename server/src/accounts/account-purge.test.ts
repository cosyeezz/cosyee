import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_FAMILIES } from '@cosyee/shared';
import { KiroProxyManager } from '../kiro/proxy.js';
import { KiroAccountAdmin } from '../kiro/service-admin.js';
import { API_FILE, writeApiConfig } from './api-config.js';
import { emptyFields } from './account-migration.js';
import { forceDeleteAccount, preflightForceDeleteAccount } from './forceDelete.js';
import { Accounts } from './index.js';
import { CodexAccounts } from './codex.js';
import { StateStore } from '../workspaces.js';
import { AccountSnapshotIndex } from './account-snapshot.js';
import { AccountDatabase, type AccountKey, type AccountRecord } from './database.js';
import {
  accountUseCount, acquireAccountDiagnosticUse, acquireAccountUse, assertAccountAvailable, createAccountPurge,
  purgeAccount, purgeAccountDirectory, validatePurgeRequest, type AccountPurgeDeps, type PurgeProtection,
} from './account-purge.js';

const request = { family: 'claude', id: 'acct', confirm: 'purge' } as const;
let temp: string, root: string, dir: string, shared: string;
const connections: AccountDatabase[] = [];
function link(target: string, at: string) {
  fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
}
function put(folder: string) {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'keep'), 'sentinel');
}
function intact(folder: string) {
  expect(fs.readFileSync(path.join(folder, 'keep'), 'utf8')).toBe('sentinel');
}

beforeEach(() => {
  temp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'account-purge-'));
  for (const name of [
    'HOME', 'USERPROFILE', 'COSYEE_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'KIRO_HOME', 'AGY_HOME',
    'CODEBUDDY_HOME', 'DSH_HOME', 'PI_CODING_AGENT_DIR', 'COSYEE_ACCOUNTS_DIR', 'COSYEE_SUBAGENT_ACCOUNTS_DIR',
    'COSYEE_AGY_ACCOUNTS_DIR', 'COSYEE_CODEX_ACCOUNTS_DIR', 'COSYEE_CODEBUDDY_ACCOUNTS_DIR',
    'COSYEE_DSH_ACCOUNTS_DIR', 'COSYEE_KIROCLI_DIR', 'COSYEE_PI_ACCOUNTS_DIR',
  ]) vi.stubEnv(name, path.join(temp, name));
  root = path.join(temp, 'accounts');
  dir = path.join(root, request.id);
  shared = path.join(temp, 'shared');
  put(dir);
  put(shared);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of connections.splice(0)) db.close();
  vi.unstubAllEnvs();
  fs.rmSync(temp, { recursive: true, maxRetries: 3 });
});

describe('手动清理请求', () => {
  it('仅接受各族的精确结构，不接受旧 force、默认账号或额外属性', () => {
    for (const family of ACCOUNT_FAMILIES) {
      const raw = { ...request, family };
      expect(validatePurgeRequest(raw)).toEqual(raw);
    }
    for (const raw of [
      null, [], 'purge', {}, { ...request, family: 'kiro' }, { ...request, family: 'CLAUDE' },
      { ...request, confirm: true }, { ...request, confirm: ' purge' }, { ...request, dir },
      { ...request, force: false }, { ...request, force: true }, { ...request, force: undefined },
      Object.create(request), { ...request, [Symbol()]: 1 },
      Object.defineProperty({ ...request }, 'confirm', { enumerable: false }),
      Object.defineProperty({ ...request }, 'id', { get: () => request.id }),
      ...['default', 'ACCT', 'acct ', '../acct', 'abc', 'a'.repeat(33), 1234].map(id => ({ ...request, id })),
    ]) expect(() => validatePurgeRequest(raw)).toThrow();
  });
});

describe('账号目录边界', () => {
  it('仅删除自有目录，嵌套链接、断链和硬链接都不影响共享目标，缺失可重试', () => {
    const sub = path.join(dir, 'nested');
    put(sub);
    link(shared, path.join(sub, 'linked'));
    link(path.join(temp, 'missing'), path.join(dir, 'broken'));
    fs.linkSync(path.join(shared, 'keep'), path.join(dir, 'hard'));
    purgeAccountDirectory(dir, root, [shared, dir + '2']);
    expect(fs.existsSync(dir)).toBe(false);
    intact(shared);
    purgeAccountDirectory(dir, root, [shared]);
  });

  it('拒绝越界、根本身、嵌套、相对、归一化绕行、默认和共享目录，即使不存在', () => {
    for (const target of [
      root, shared, path.join(temp, 'absent'), path.join(dir, 'nested'), 'acct',
      root + path.sep + 'other' + path.sep + '..' + path.sep + 'acct',
      path.join(root, 'DEFAULT'), path.join(root, 'Shared'), path.join(dir, 'keep'),
    ]) expect(() => purgeAccountDirectory(target, root, [])).toThrow();
    expect(() => purgeAccountDirectory(dir, 'accounts', [])).toThrow();
    const file = path.join(root, 'file');
    fs.writeFileSync(file, 'file');
    expect(() => purgeAccountDirectory(file, root, [])).toThrow();
    intact(dir);
    intact(shared);
  });

  it('拒绝目标链接、根链接和祖先链接，不解开顶层链接', () => {
    const alias = path.join(root, 'alias'), via = path.join(temp, 'via');
    const nestedRoot = path.join(root, 'more');
    put(path.join(nestedRoot, 'acct'));
    link(dir, alias);
    link(root, via);
    expect(() => purgeAccountDirectory(alias, root, [])).toThrow();
    expect(() => purgeAccountDirectory(path.join(via, 'acct'), via, [])).toThrow();
    expect(() => purgeAccountDirectory(path.join(via, 'more', 'acct'), path.join(via, 'more'), [])).toThrow();
    expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true);
    intact(dir);
    intact(path.join(nestedRoot, 'acct'));
  });

  it('只解除共享文件软链', ctx => {
    try {
      fs.symlinkSync(path.join(shared, 'keep'), path.join(dir, 'linked'), 'file');
    } catch (error) {
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return ctx.skip();
      throw error;
    }
    purgeAccountDirectory(dir, root, [shared]);
    expect(fs.existsSync(dir)).toBe(false);
    intact(shared);
  });

  it('检查保留目录双向重叠、大小写、真实路径和不存在的尾段，断链不能当缺失', () => {
    const alias = path.join(temp, 'alias'), broken = path.join(temp, 'broken');
    link(dir, alias);
    link(path.join(temp, 'missing'), broken);
    for (const reserved of [dir, dir.toUpperCase(), temp, root, path.join(dir, 'sub'), alias,
      path.join(alias, 'future'), broken, path.join(shared, 'keep'), 'relative', '']) {
      expect(() => purgeAccountDirectory(dir, root, [reserved])).toThrow();
      intact(dir);
    }
    link(dir, path.join(root, 'default'));
    expect(() => purgeAccountDirectory(dir, root, [])).toThrow();
    intact(dir);
  });

  it('遇到读取失败或删除后仍存在就报错', () => {
    vi.spyOn(fs, 'lstatSync').mockImplementationOnce(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
    expect(() => purgeAccountDirectory(dir, root, [])).toThrow('denied');
    intact(dir);
    vi.spyOn(fs, 'rmdirSync').mockImplementationOnce(() => {});
    expect(() => purgeAccountDirectory(dir, root, [])).toThrow();
    expect(fs.existsSync(dir)).toBe(true);
  });
});

function protection(): PurgeProtection {
  return {
    running: false, loggingIn: false, shared: false, sourceBound: false, ownsDirectory: true,
    root, protectedDirs: [shared], external: 'owned',
  };
}

function fixture() {
  const row: AccountRecord = {
    family: request.family, id: request.id, dir, generation: 2, removedAt: 10, createdAt: 1, position: 0,
    shown: false, disabled: false, label: 'test',
  };
  const state = protection();
  const lease = { held: vi.fn(() => true), release: vi.fn() };
  let reserved = false;
  const complete = vi.fn((expected: Readonly<AccountRecord>) => {
    expect(fs.existsSync(dir)).toBe(false);
    expect(expected).toEqual(row);
    reserved = true;
    return true;
  });
  const cleanup = vi.fn(async () => 'clean' as const);
  const deps: AccountPurgeDeps = {
    tryAcquire: () => lease, read: () => reserved ? 'reserved' : row, inspect: () => state,
    cleanupExternal: cleanup, completeAndReserveId: complete,
  };
  return { row, state, lease, complete, cleanup, deps };
}

describe('软移除后的清理编排', () => {
  it('先校验确认、独占、墓碑和全部保护状态，再允许任何清理', async () => {
    const { deps, cleanup, complete, lease } = fixture();
    await expect(purgeAccount({ ...request, force: true }, deps)).rejects.toThrow();
    await expect(purgeAccount(request, { ...deps, tryAcquire: () => null })).rejects.toThrow();
    expect(lease.release).not.toHaveBeenCalled();
    await expect(purgeAccount(request, { ...deps, read: () => null })).rejects.toThrow();
    expect(lease.release).toHaveBeenCalledOnce();
    for (const patch of [{ removedAt: null }, { removedAt: NaN }, { generation: 0 }, { dir: null },
      { id: 'different' }, { family: 'codex' }, { dir: shared }]) {
      const f = fixture();
      Object.assign(f.row, patch);
      await expect(purgeAccount(request, f.deps)).rejects.toThrow();
      expect(f.cleanup).not.toHaveBeenCalled();
    }
    for (const patch of [{ running: true }, { loggingIn: true }, { shared: true }, { sourceBound: true },
      { ownsDirectory: false }, { running: undefined }, { external: 'unknown' }, { protectedDirs: [dir] }]) {
      const f = fixture();
      Object.assign(f.state, patch);
      await expect(purgeAccount(request, f.deps)).rejects.toThrow();
      expect(f.cleanup).not.toHaveBeenCalled();
    }
    expect(cleanup).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    intact(dir);
  });

  it('Kiro 和 CodeBuddy 不允许申报无外部资源，缺少可靠清理也拒绝', async () => {
    for (const kind of ['kiro', 'codebuddy', 'native'] as const) {
      const { deps, row, state, complete } = fixture();
      if (kind === 'native') row.family = 'codebuddy';
      else row.api = { kind };
      const raw = { ...request, family: row.family };
      state.external = 'none';
      await expect(purgeAccount(raw, deps)).rejects.toThrow();
      state.external = 'owned';
      await expect(purgeAccount(raw, { ...deps, cleanupExternal: undefined })).rejects.toThrow();
      expect(complete).not.toHaveBeenCalled();
      intact(dir);
    }
  });

  it('外部失败、未明确成功均留墓碑，重试后才完成，历史 ID 不再清理', async () => {
    const { deps, cleanup, complete, lease } = fixture();
    await expect(purgeAccount(request, { ...deps, cleanupExternal: async () => { throw new Error('offline'); } })).rejects.toThrow('offline');
    await expect(purgeAccount(request, { ...deps, cleanupExternal: async () => 'retry' })).rejects.toThrow();
    expect(complete).not.toHaveBeenCalled();
    intact(dir);
    await purgeAccount(request, deps);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledOnce();
    expect(lease.release).toHaveBeenCalledTimes(3);
    put(dir);
    await expect(purgeAccount(request, deps)).rejects.toThrow();
    intact(dir);
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('同一键并发只执行一次，失去独占后中止', async () => {
    const { deps, lease, complete } = fixture();
    let finish!: () => void;
    const gate = new Promise<'clean'>(resolve => { finish = () => resolve('clean'); });
    deps.cleanupExternal = () => gate;
    const pending = purgeAccount(request, deps);
    await expect(purgeAccount(request, deps)).rejects.toThrow('正在清理');
    lease.held.mockReturnValue(false);
    finish();
    await expect(pending).rejects.toThrow();
    expect(complete).not.toHaveBeenCalled();
    expect(lease.release).toHaveBeenCalledOnce();
    intact(dir);
  });

  it('跨异步步骤复核原代次、软移除、保护、绑定和真实目录身份', async () => {
    for (const change of ['generation', 'restored', 'bound', 'protected', 'running', 'replaced', 'step']) {
      const { deps, row, state, complete } = fixture();
      deps.cleanupExternal = async (_, recheck) => {
        await Promise.resolve();
        if (change === 'generation') row.generation++;
        if (change === 'restored') row.removedAt = null;
        if (change === 'bound') state.sourceBound = true;
        if (change === 'protected') state.protectedDirs = [dir];
        if (change === 'running') state.running = true;
        if (change === 'replaced') {
          fs.renameSync(dir, path.join(root, 'old'));
          put(dir);
        }
        if (change === 'step') {
          state.loggingIn = true;
          recheck();
          state.loggingIn = false;
        }
        return 'clean';
      };
      await expect(purgeAccount(request, deps)).rejects.toThrow();
      expect(complete).not.toHaveBeenCalled();
      intact(dir);
    }
  });

  it('本地失败不提交，提交失败可从缺失目录重试，必须能读回历史占位', async () => {
    const { deps, state, complete, cleanup } = fixture();
    state.external = 'none';
    vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => { throw new Error('busy'); });
    await expect(purgeAccount(request, deps)).rejects.toThrow('busy');
    expect(complete).not.toHaveBeenCalled();
    complete.mockReturnValueOnce(false).mockReturnValueOnce(true);
    await expect(purgeAccount(request, deps)).rejects.toThrow('未提交');
    expect(fs.existsSync(dir)).toBe(false);
    await expect(purgeAccount(request, deps)).rejects.toThrow('未保留');
    await purgeAccount(request, deps);
    expect(cleanup).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledTimes(3);
  });

  it('外部和目录已清理后提交失败，重试仍须确认外部资源已不存在', async () => {
    const { row, deps, complete } = fixture();
    row.api = { kind: 'kiro' };
    const attempts: boolean[] = [];
    deps.cleanupExternal = async (record, recheck) => {
      recheck();
      attempts.push(fs.existsSync(record.dir!));
      return 'clean';
    };
    complete.mockReturnValueOnce(false);
    await expect(purgeAccount(request, deps)).rejects.toThrow('未提交');
    await purgeAccount(request, deps);
    expect(attempts).toEqual([true, false]);
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it('目录清理后复核占用，状态变化不提交', async () => {
    const { deps, state, complete, lease } = fixture();
    deps.inspect = () => ({ ...state, running: !fs.existsSync(dir) });
    await expect(purgeAccount(request, deps)).rejects.toThrow('保护');
    expect(complete).not.toHaveBeenCalled();
    expect(lease.release).toHaveBeenCalledOnce();
  });
});

function database(name = 'accounts.sqlite') {
  const db = new AccountDatabase({
    file: path.join(temp, name),
    legacy: { raw: {}, sanitized: emptyFields(), groupsFile: null },
  });
  connections.push(db);
  return db;
}

const key: AccountKey = { family: request.family, id: request.id };
function addAccount(db: AccountDatabase, target = key, folder = dir) {
  const account = { id: target.id, dir: folder, label: 'test', createdAt: 1 };
  db.write([{ op: 'add', family: target.family, account }]);
}

function tombstone(target = key) {
  const db = database();
  addAccount(db, target);
  db.write([{ op: 'remove', key: target, at: 10 }]);
  return db;
}

describe('强删账号', () => {
  const ref = { machine: 'local', type: 'claude', accountId: key.id };
  it('整机预检遇到被引用的源账号时不写入，实际强删仍复核新增占用', async () => {
    const db = database(), vmId = 'test-vm';
    const source = { ...ref, type: 'codebuddy', accountId: 'source' };
    db.write([
      { op: 'add', family: 'codebuddy', place: 'vm', vmId,
        account: { id: source.accountId, dir: path.join(root, 'source'), label: '', createdAt: 1 } },
      { op: 'add', family: key.family, place: 'vm', vmId, account: { id: key.id, dir, label: '', createdAt: 1 },
        api: { kind: 'codebuddy', codebuddyAccountId: source.accountId } },
    ]);
    const write = vi.spyOn(db, 'write');
    expect(() => preflightForceDeleteAccount(ref, { db, vmId: 'other' })).toThrow('绑定');
    preflightForceDeleteAccount(ref, { db, vmId });
    expect(() => preflightForceDeleteAccount(source, { db, vmId })).toThrow('关联的主账号');
    const lease = acquireAccountUse(db, key)!;
    const purgeAccount = vi.fn(async () => {});
    try {
      expect(() => preflightForceDeleteAccount(ref, { db, vmId })).toThrow('仍在使用');
      await expect(forceDeleteAccount(ref, { db, vmId, purgeAccount })).rejects.toThrow('仍在使用');
      expect(write).not.toHaveBeenCalled();
      expect(purgeAccount).not.toHaveBeenCalled();
    } finally {
      lease.release();
    }
  });

  it('最后一个隔离账号即使被设为当前与委派默认也可删除，重开不复活', async () => {
    const db = database();
    const vmId = 'test-vm';
    db.write([
      { op: 'add', family: key.family, account: { id: key.id, dir, label: 'test', createdAt: 1 }, place: 'vm', vmId },
      { op: 'active', family: key.family, id: key.id },
      { op: 'delegate', group: 'claude', id: key.id },
    ]);
    const purgeAccount = createAccountPurge(db, { inspect: () => ({ ...protection(), external: 'none' }) });
    await expect(forceDeleteAccount(ref, { db, purgeAccount, vmId: 'another' })).rejects.toThrow('绑定');
    await expect(forceDeleteAccount({ ...ref, type: 'kirocli' }, { db, purgeAccount })).rejects.toThrow('不存在');
    intact(dir);
    expect(db.snapshot().delegateDefaults.claude).toBe(key.id);
    const lease = acquireAccountUse(db, key, 'collection')!;
    const pending = forceDeleteAccount(ref, { db, purgeAccount, vmId });
    expect(db.get(key)?.removedAt).not.toBeNull();
    lease.release();
    await pending;
    expect(fs.existsSync(dir)).toBe(false);
    intact(shared);
    db.close();
    const reopened = database();
    expect(reopened.get(key)).toBeUndefined();
    expect(reopened.hasReservedId(key)).toBe(true);
    expect(reopened.snapshot().active.claude).toBeNull();
    expect(reopened.snapshot().delegateDefaults.claude).toBeUndefined();
    const index = new AccountSnapshotIndex(reopened.snapshot());
    expect(index.snapshot().rows).toEqual([]);
    expect(index.activeId('claude')).toBeNull();
  });

  it('空库的旧选择器不补 default，未绑定任务提示选择账号', async () => {
    const store = Object.create(StateStore.prototype, {
      accountDb: { value: database() }, state: { value: emptyFields() },
    }) as StateStore;
    const claude = new Accounts({ store, boundAccount: () => null, running: () => 0, stop: async () => {}, onChanged: vi.fn(), resolveClaude: () => null });
    const codex = new CodexAccounts({ store, onChanged: vi.fn(), resolveCodex: () => null });
    try {
      expect(claude.activeId()).toBe('');
      expect(claude.subagentClaudeId()).toBe('');
      expect(claude.resolveForFork('unbound')).toBeNull();
      expect(() => claude.resolve('unbound')).toThrow('添加或选择账号');
      expect(codex.activeId()).toBeNull();
      expect(codex.activeLoggedIn()).toBe(false);
      expect(() => codex.active()).toThrow('添加或选择账号');
    } finally {
      claude.dispose(); codex.dispose();
    }
  });

  it('本机默认只解除引用，不删除共享凭据', async () => {
    const db = database();
    const purgeAccount = vi.fn();
    db.write([{ op: 'delegate', group: 'claude', id: 'default' }]);
    await forceDeleteAccount({ ...ref, accountId: 'default' }, { db, purgeAccount });
    expect(db.get({ family: 'claude', id: 'default' })?.hiddenIdentity).toBe('removed:local');
    expect(db.snapshot().delegateDefaults.claude).toBeUndefined();
    expect(purgeAccount).not.toHaveBeenCalled();
  });
});

describe('临时账号库彻底清理', () => {
  it('仅现有墓碑可清理，正常操作和历史 ID 不枚举目录，成功后保留 ID 并释放目录', async () => {
    const db = database();
    const snapshot = vi.spyOn(db, 'snapshot');
    const inspect = vi.fn(() => ({ ...protection(), external: 'none' as const }));
    const purge = createAccountPurge(db, { inspect });
    assertAccountAvailable(db, key);
    await expect(purge(request)).rejects.toThrow('软移除');
    addAccount(db);
    await expect(purge(request)).rejects.toThrow('软移除');
    expect(inspect).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
    db.write([{ op: 'remove', key, at: 10 }]);
    expect(db.hasReservedDir(dir)).toBe(true);
    const generation = db.get(key)!.generation;
    const write = vi.spyOn(db, 'write');
    await purge(request);
    expect(write).toHaveBeenCalledWith([{ op: 'purge', key, generation }]);
    expect(snapshot).toHaveBeenCalledWith(true);
    expect(db.get(key)).toBeUndefined();
    expect(db.hasReservedId(key)).toBe(true);
    expect(db.hasReservedDir(dir)).toBe(false);
    expect(fs.existsSync(dir)).toBe(false);
    db.close();
    const reopened = database();
    expect(() => addAccount(reopened)).toThrow();
    put(dir);
    const retry = createAccountPurge(reopened, { inspect });
    inspect.mockClear();
    await expect(retry(request)).rejects.toThrow('软移除');
    expect(inspect).not.toHaveBeenCalled();
    intact(dir);
  });

  it('跨族保护同名正常行和墓碑的子目录，包括清理期间新增的引用', async () => {
    const db = tombstone();
    const other: AccountKey = { ...key, family: 'codex' };
    const nested = path.join(dir, 'other');
    put(nested);
    const cleanupExternal = vi.fn(async () => {
      await Promise.resolve();
      addAccount(db, other, nested);
      return 'clean' as const;
    });
    const purge = createAccountPurge(db, { inspect: protection, cleanupExternal });
    await expect(purge(request)).rejects.toThrow('目录');
    await expect(purge(request)).rejects.toThrow('目录');
    db.write([{ op: 'remove', key: other, at: 11 }]);
    await expect(purge(request)).rejects.toThrow('目录');
    expect(cleanupExternal).toHaveBeenCalledOnce();
    intact(dir);
    intact(nested);
  });

  it('默认、本机和共享路径自动保护，缺少可信根或外部能力拒绝', async () => {
    const db = tombstone();
    const state = protection();
    const cleanupExternal = vi.fn(async () => 'clean' as const);
    const purge = createAccountPurge(db, { inspect: () => state, cleanupExternal });
    for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'COSYEE_SUBAGENT_ACCOUNTS_DIR', 'COSYEE_KIROCLI_DIR']) {
      const original = process.env[name];
      vi.stubEnv(name, dir);
      await expect(purge(request)).rejects.toThrow('目录');
      vi.stubEnv(name, original);
    }
    state.root = '';
    await expect(purge(request)).rejects.toThrow('目录');
    state.root = root;
    state.external = 'unknown';
    await expect(purge(request)).rejects.toThrow('保护');
    state.external = 'owned';
    const base = path.join(temp, 'CLAUDE_CONFIG_DIR');
    fs.mkdirSync(base);
    link(dir, path.join(base, 'projects'));
    await expect(purge(request)).rejects.toThrow('目录');
    expect(cleanupExternal).not.toHaveBeenCalled();
    intact(dir);
  });

  it('主账号缺少 CodeBuddy 绑定编号时不能排除引用，源账号拒绝清理', async () => {
    const source = { ...request, family: 'codebuddy' } as const;
    const db = database();
    db.write([{ op: 'add', family: source.family, account: { id: source.id, dir, source: 'importLocal', label: '', createdAt: 1 } }]);
    db.write([{ op: 'add', family: 'claude', account: { id: 'main', dir: path.join(temp, 'claude-accounts', 'main'), label: '', createdAt: 1 },
      api: { kind: 'codebuddy' } }]);
    db.write([{ op: 'remove', key: source, at: 10 }]);
    const purge = createAccountPurge(db, {
      inspect: () => ({ ...protection(), root, external: 'localOnly' }), cleanupExternal: async () => 'clean',
    });
    await expect(purge(source)).rejects.toThrow('引用');
    intact(dir);
  });

  it('CodeBuddy 主账号与其墓碑都阻止清理被引用的源账号', async () => {
    const source = { ...request, family: 'codebuddy' } as const;
    const db = database();
    const main = { ...key, id: 'main' };
    const mainRoot = path.join(temp, 'claude-accounts');
    const mainDir = path.join(mainRoot, main.id);
    put(mainDir);
    link(dir, path.join(mainDir, 'source'));
    db.write([{ op: 'add', family: source.family, account: { id: source.id, dir, source: 'importLocal', label: '', createdAt: 1 } }]);
    db.write([{ op: 'add', family: main.family, account: { id: main.id, dir: mainDir, label: '', createdAt: 1 },
      api: { kind: 'codebuddy', codebuddyAccountId: source.id } }]);
    db.write([{ op: 'remove', key: source, at: 10 }]);
    const cleanupExternal = vi.fn(async () => 'clean' as const);
    const purge = createAccountPurge(db, {
      inspect: row => ({ ...protection(), root: row.family === 'claude' ? mainRoot : root, external: 'localOnly' }),
      cleanupExternal,
    });
    await expect(purge(source)).rejects.toThrow('引用');
    db.write([{ op: 'remove', key: main, at: 12 }]);
    await expect(purge(source)).rejects.toThrow('引用');
    expect(cleanupExternal).not.toHaveBeenCalled();
    intact(dir);
    await purge({ ...main, confirm: 'purge' });
    expect(fs.existsSync(mainDir)).toBe(false);
    expect(db.get(source)?.removedAt).toBe(10);
    intact(dir);
    await purge(source);
    expect(db.get(source)).toBeUndefined();
    expect(fs.existsSync(dir)).toBe(false);
    expect(cleanupExternal).not.toHaveBeenCalled();
    intact(shared);
  });

  it('localOnly 只允许明确自有的 CodeBuddy 源和代理目录，缺绑定、错目录或未证明均拒绝', async () => {
    for (const kind of ['ordinary', 'kiro', 'codebuddy'] as const) {
      const { deps, state, row, cleanup } = fixture();
      if (kind !== 'ordinary') row.api = { kind };
      state.external = 'localOnly';
      await expect(purgeAccount(request, deps)).rejects.toThrow('保护');
      expect(cleanup).not.toHaveBeenCalled();
    }
    const source = { ...request, family: 'codebuddy' } as const;
    const db = tombstone(source);
    const cleanupExternal = vi.fn(async () => 'clean' as const);
    const state = protection();
    const purge = createAccountPurge(db, { inspect: () => state, cleanupExternal });
    for (const external of ['none', 'unknown', 'owned'] as const) {
      state.external = external;
      await expect(purge(source)).rejects.toThrow('保护');
    }
    for (const patch of [{ shared: true }, { sourceBound: true }, { ownsDirectory: false }, { protectedDirs: [dir] }]) {
      Object.assign(state, protection(), { external: 'localOnly' }, patch);
      await expect(purge(source)).rejects.toThrow();
    }
    const other = { ...source, id: 'other' };
    const wrong = path.join(root, 'wrong');
    put(wrong);
    addAccount(db, other, wrong);
    db.write([{ op: 'remove', key: other, at: 11 }]);
    await expect(purge(other)).rejects.toThrow('保护');
    expect(cleanupExternal).not.toHaveBeenCalled();
    intact(wrong);
    intact(dir);
  });

  it('同库多连接互斥，异库与其他族不受影响，切换根后中止并释放', async () => {
    const db = tombstone(), second = database(), independent = database('another.sqlite');
    const state = protection();
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const cleanupExternal = vi.fn(async () => {
      await gate;
      return 'clean' as const;
    });
    const purge = createAccountPurge(db, { inspect: () => state, cleanupExternal });
    const pending = purge(request);
    expect(() => assertAccountAvailable(second, key)).toThrow('正在清理');
    assertAccountAvailable(independent, key);
    assertAccountAvailable(db, { ...key, family: 'codex' });
    await expect(createAccountPurge(second, { inspect: protection, cleanupExternal })(request)).rejects.toThrow('正在清理');
    state.root = shared;
    resume();
    await expect(pending).rejects.toThrow('目录');
    assertAccountAvailable(db, key);
    expect(db.get(key)?.removedAt).toBe(10);
    intact(dir);
    state.root = root;
    await purge(request);
    expect(cleanupExternal).toHaveBeenCalledTimes(2);
  });

  it('异步后重新读取墓碑和根目录身份，同名替换也不能通过', async () => {
    const db = tombstone();
    const write = vi.spyOn(db, 'write');
    const original = db.get(key)!;
    const stale = createAccountPurge(db, {
      inspect: protection,
      async cleanupExternal() {
        vi.spyOn(db, 'get').mockReturnValueOnce({ ...original, generation: original.generation + 1 });
        return 'clean';
      },
    });
    await expect(stale(request)).rejects.toThrow('发生变化');
    intact(dir);
    const oldRoot = path.join(temp, 'old');
    const swapped = createAccountPurge(db, {
      inspect: protection,
      async cleanupExternal() {
        fs.renameSync(root, oldRoot);
        fs.mkdirSync(root);
        fs.renameSync(path.join(oldRoot, key.id), dir);
        return 'clean';
      },
    });
    await expect(swapped(request)).rejects.toThrow('发生变化');
    expect(write).not.toHaveBeenCalled();
    expect(db.get(key)).toEqual(original);
    intact(dir);
  });

  it.each(['读取', '提交'])('目录删除后%s抛错，保留墓碑并从缺失目录重试', async stage => {
    const db = tombstone();
    const cleanupExternal = vi.fn(async () => 'clean' as const);
    const purge = createAccountPurge(db, { inspect: protection, cleanupExternal });
    if (stage === '提交') {
      vi.spyOn(db, 'write').mockImplementationOnce(() => { throw new Error(stage); });
    } else {
      const get = db.get.bind(db);
      const spy = vi.spyOn(db, 'get').mockImplementation(target => {
        if (!fs.existsSync(dir)) {
          spy.mockRestore();
          throw new Error(stage);
        }
        return get(target);
      });
    }
    await expect(purge(request)).rejects.toThrow(stage);
    expect(fs.existsSync(dir)).toBe(false);
    assertAccountAvailable(db, key);
    expect(db.get(key)?.removedAt).toBe(10);
    expect(db.hasReservedDir(dir)).toBe(true);
    await purge(request);
    expect(cleanupExternal).toHaveBeenCalledTimes(2);
    expect(db.get(key)).toBeUndefined();
    expect(db.hasReservedId(key)).toBe(true);
  });

  it('提交已成功但读回失败，重试不能触及复用目录的新账号', async () => {
    const db = tombstone();
    const cleanupExternal = vi.fn(async () => 'clean' as const);
    const purge = createAccountPurge(db, { inspect: protection, cleanupExternal });
    const unsubscribe = db.subscribe(() => {
      vi.spyOn(db, 'get').mockImplementationOnce(() => { throw new Error('读回失败'); });
    });
    await expect(purge(request)).rejects.toThrow('读回失败');
    unsubscribe();
    assertAccountAvailable(db, key);
    expect(db.hasReservedId(key)).toBe(true);
    expect(db.get(key)).toBeUndefined();
    expect(acquireAccountUse(db, key)).toBeNull();
    addAccount(db, { ...key, id: 'next' });
    put(dir);
    await expect(purge(request)).rejects.toThrow('软移除');
    expect(cleanupExternal).toHaveBeenCalledOnce();
    intact(dir);
  });
});

function kiroCleanup() {
  const db = database();
  db.write([{ op: 'add', family: key.family, account: { id: key.id, dir, label: '', createdAt: 1 },
    api: { kind: 'kiro', kiroMethod: 'apiKey' } }, { op: 'remove', key, at: 10 }]);
  writeApiConfig(dir, { baseUrl: '', apiKey: 'synthetic-only', authType: 'apiKey',
    kiro: { method: 'apiKey', credentialId: 5, keyId: 7 } });
  const file = path.join(dir, API_FILE);
  const bytes = fs.readFileSync(file);
  // 仅模拟已清空的三张 Admin 表，保留 cleanupRemoved 对本地配置和归属的真实验证。
  const proxy = new KiroProxyManager({
    dataDir: () => temp, listKiroAccounts: () => [], engine: { binaryPath: () => null, isEnabled: () => false },
  });
  vi.spyOn(proxy, 'serviceState').mockReturnValue({ proxy: 'ready', error: null });
  vi.spyOn(proxy, 'isRunning').mockReturnValue(true);
  const adminRequest = vi.spyOn(proxy, 'request').mockImplementation(async (method, url) => {
    if (method !== 'GET') throw new Error('不应调用外部删除');
    const name = url === '/client-keys' ? 'keys' : url.slice(1);
    return { ok: true, status: 200, json: { total: 0, [name]: [] } };
  });
  const admin = new KiroAccountAdmin(proxy);
  const state = protection();
  const purge = createAccountPurge(db, {
    inspect: () => state,
    cleanupExternal: (row, recheck) => admin.cleanupRemoved(row.id, row.dir!, recheck),
  });
  return { db, purge, file, bytes, adminRequest, state };
}

function busyDirectory(syscall = 'rmdir') {
  return Object.assign(new Error('EBUSY ' + dir), { code: 'EBUSY', path: dir, syscall });
}

describe('Kiro 本地清理重试', () => {
  it('后续文件占用时保留原处 API_FILE，解除占用后同一请求可重试', async () => {
    const { db, purge, file, bytes, adminRequest } = kiroCleanup();
    const held = path.join(dir, 'zzz-hold.sqlite');
    const sqlite: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
    const handle = new sqlite.DatabaseSync(held);
    handle.exec('CREATE TABLE sample(id INTEGER)');
    const unlink = fs.unlinkSync;
    const spy = vi.spyOn(fs, 'unlinkSync').mockImplementation(target => {
      if (target === held && process.platform !== 'win32') throw busyDirectory();
      unlink(target);
    });
    try {
      await expect(purge(request)).rejects.toThrow(/^账号目录清理失败，请重试$/);
      expect(spy).toHaveBeenCalledWith(held);
      expect(spy).not.toHaveBeenCalledWith(file);
      expect(fs.readFileSync(file).equals(bytes)).toBe(true);
      expect(db.get(key)?.removedAt).toBe(10);
      expect(db.hasReservedId(key)).toBe(true);
    } finally {
      handle.close();
      spy.mockRestore();
    }
    await purge(request);
    expect(adminRequest).toHaveBeenCalledTimes(6);
    expect(fs.existsSync(dir)).toBe(false);
    expect(db.get(key)).toBeUndefined();
    expect(db.hasReservedId(key)).toBe(true);
  });

  it.each(['readdir', 'lstat'])('根配置删除后 %s 首次复核 EBUSY，恢复原字节并允许同一请求重试', async syscall => {
    const { db, purge, file, bytes, adminRequest } = kiroCleanup();
    const unlink = fs.unlinkSync;
    const fail = vi.fn(() => { throw busyDirectory(syscall); });
    const remove = vi.spyOn(fs, 'rmdirSync');
    vi.spyOn(fs, 'unlinkSync').mockImplementation(target => {
      unlink(target);
      if (target !== file || fail.mock.calls.length) return;
      if (syscall === 'readdir') vi.spyOn(fs, 'readdirSync').mockImplementationOnce(fail);
      else vi.spyOn(fs, 'lstatSync').mockImplementationOnce(fail);
    });
    await expect(purge(request)).rejects.toThrow(/^账号目录清理失败，请重试$/);
    expect(fail).toHaveBeenCalledOnce();
    expect(remove).not.toHaveBeenCalled();
    expect(fs.readdirSync(dir)).toEqual([API_FILE]);
    expect(fs.readFileSync(file).equals(bytes)).toBe(true);
    expect(db.get(key)?.removedAt).toBe(10);
    expect(db.hasReservedId(key)).toBe(true);
    assertAccountAvailable(db, key);

    await purge(request);
    expect(fail).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledOnce();
    expect(adminRequest).toHaveBeenCalledTimes(6);
    expect(adminRequest.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    expect(fs.existsSync(dir)).toBe(false);
    expect(db.get(key)).toBeUndefined();
    expect(db.hasReservedId(key)).toBe(true);
  });

  it.each(['EACCES', 'EPERM', 'ENOTEMPTY', 'unknown'])('系统错误 %s 只保留白名单类别', async code => {
    const { purge } = kiroCleanup();
    const original = Object.assign(busyDirectory('unlink'), {
      code: code === 'unknown' ? dir : code, cause: new Error(dir),
    });
    vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => { throw original; });
    const error = await purge(request).catch(e => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('账号目录清理失败，请重试');
    expect(error.code).toBe(code === 'unknown' ? undefined : code);
    for (const field of ['path', 'syscall', 'stack', 'cause']) expect(error).not.toHaveProperty(field);
  });

  it('根 rmdir 占用后原位恢复、清空缓存，不保留子目录同名项或旁备', async () => {
    const { db, purge, file, bytes, adminRequest } = kiroCleanup();
    const name = process.platform === 'win32' ? API_FILE.toUpperCase() : API_FILE;
    if (name !== API_FILE) fs.renameSync(file, path.join(dir, name));
    const nested = path.join(dir, 'nested');
    put(nested);
    fs.writeFileSync(path.join(nested, API_FILE), 'nested');
    const rmdir = fs.rmdirSync;
    const spy = vi.spyOn(fs, 'rmdirSync').mockImplementation(target => {
      if (target !== dir) return rmdir(target);
      expect(fs.readdirSync(dir)).toEqual([]);
      throw busyDirectory();
    });
    const writes = vi.spyOn(fs, 'writeFileSync');
    const opens = vi.spyOn(fs, 'openSync');
    const error = await purge(request).catch(e => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('账号目录清理失败，请重试');
    expect(error.code).toBe('EBUSY');
    expect(error.stack).toBeUndefined();
    expect(error.syscall).toBeUndefined();
    expect(error.cause).toBeUndefined();
    expect(error.path).toBeUndefined();
    expect(opens).toHaveBeenCalledWith(path.join(dir, name), 'wx', 0o600);
    const data = writes.mock.calls.find(([target]) => typeof target === 'number')?.[1];
    expect(Buffer.isBuffer(data) && data.every(byte => byte === 0)).toBe(true);
    expect(fs.readdirSync(root)).toEqual([key.id]);
    expect(fs.readdirSync(dir)).toEqual([name]);
    expect(fs.readFileSync(file).equals(bytes)).toBe(true);
    expect(db.get(key)?.removedAt).toBe(10);
    spy.mockRestore();
    await purge(request);
    expect(adminRequest).toHaveBeenCalledTimes(6);
    expect(fs.existsSync(dir)).toBe(false);
    expect(db.hasReservedId(key)).toBe(true);
  });

  it.each(['同名文件', '其他条目', '换入目录', '根链接', '受保护', '代次变化'])('根删除失败时%s，拒绝补偿写入', async change => {
    const { db, purge, file, state } = kiroCleanup();
    const moved = path.join(temp, 'moved');
    const write = vi.spyOn(fs, 'writeFileSync');
    const open = vi.spyOn(fs, 'openSync');
    const remove = vi.spyOn(fs, 'rmdirSync').mockImplementationOnce(() => {
      if (change === '同名文件') fs.writeFileSync(file, 'replacement');
      if (change === '其他条目') put(dir);
      if (change === '换入目录' || change === '根链接') {
        fs.renameSync(dir, moved);
        if (change === '根链接') link(shared, dir);
        else fs.mkdirSync(dir);
      }
      if (change === '受保护') state.shared = true;
      if (change === '代次变化') {
        const original = db.get(key)!;
        vi.spyOn(db, 'get').mockReturnValueOnce({ ...original, generation: original.generation + 1 });
      }
      throw busyDirectory();
    });
    await expect(purge(request)).rejects.toThrow();
    expect(remove).toHaveBeenCalledWith(dir);
    expect(open.mock.calls.some(([, flags]) => flags === 'wx')).toBe(false);
    expect(write.mock.calls.some(([target]) => typeof target === 'number')).toBe(false);
    if (change === '同名文件') expect(fs.readFileSync(file, 'utf8') === 'replacement').toBe(true);
    else expect(fs.existsSync(file)).toBe(false);
    if (change === '其他条目') intact(dir);
    if (fs.existsSync(moved)) expect(fs.readdirSync(moved)).toEqual([]);
    intact(shared);
    expect(db.get(key)?.removedAt).toBe(10);
    expect(db.hasReservedDir(dir)).toBe(true);
    assertAccountAvailable(db, key);
  });

  it('补偿独占创建前同名文件抢先出现，不覆盖也不尝试第二次写入', async () => {
    const { db, purge, file } = kiroCleanup();
    vi.spyOn(fs, 'rmdirSync').mockImplementationOnce(() => { throw busyDirectory(); });
    const open = fs.openSync;
    let attempts = 0;
    vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
      if (target === file && flags === 'wx') {
        attempts++;
        fs.writeFileSync(file, 'replacement');
      }
      return open(target, flags, mode);
    });
    await expect(purge(request)).rejects.toThrow(/^账号目录清理失败，请重试$/);
    expect(attempts).toBe(1);
    expect(fs.readFileSync(file, 'utf8') === 'replacement').toBe(true);
    expect(db.get(key)?.removedAt).toBe(10);
    expect(db.hasReservedId(key)).toBe(true);
    await expect(purge(request)).rejects.toThrow('外部资源');
    expect(fs.readFileSync(file, 'utf8') === 'replacement').toBe(true);
  });

  it('根配置读取句柄与原文件不一致，拒绝删除或补偿', async () => {
    const { db, purge, file, bytes } = kiroCleanup();
    const open = fs.openSync;
    let swapped = false;
    vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
      if (target === file && typeof flags === 'number') {
        swapped = true;
        return open(path.join(shared, 'keep'), 'r');
      }
      return open(target, flags, mode);
    });
    await expect(purge(request)).rejects.toThrow('目录');
    expect(swapped).toBe(true);
    expect(fs.readFileSync(file).equals(bytes)).toBe(true);
    expect(db.get(key)?.removedAt).toBe(10);
    intact(shared);
  });

  it.each(['租约', '代次', '共享', '新增条目', '替换配置'])('清理普通项后%s变化，不能继续删除根配置', async change => {
    const { row, state, lease, deps, complete } = fixture();
    row.api = { kind: 'kiro' };
    const file = path.join(dir, API_FILE);
    fs.writeFileSync(file, 'original');
    const unlink = fs.unlinkSync;
    const spy = vi.spyOn(fs, 'unlinkSync').mockImplementation(target => {
      unlink(target);
      if (target !== path.join(dir, 'keep')) return;
      if (change === '租约') lease.held.mockReturnValue(false);
      if (change === '代次') row.generation++;
      if (change === '共享') state.shared = true;
      if (change === '新增条目') put(dir);
      if (change === '替换配置') {
        fs.renameSync(file, path.join(temp, 'old'));
        fs.writeFileSync(file, 'replacement');
      }
    });
    await expect(purgeAccount(request, deps)).rejects.toThrow();
    expect(spy).toHaveBeenCalledWith(path.join(dir, 'keep'));
    expect(spy).not.toHaveBeenCalledWith(file);
    expect(fs.readFileSync(file, 'utf8')).toBe(change === '替换配置' ? 'replacement' : 'original');
    if (change === '新增条目') intact(dir);
    expect(complete).not.toHaveBeenCalled();
    expect(lease.release).toHaveBeenCalledOnce();
  });

  it('解除配置后仅一次读到不同代次也拒绝补写，不再次读取以绕过拒绝', async () => {
    const { row, lease, deps, complete } = fixture();
    row.api = { kind: 'kiro' };
    const file = path.join(dir, API_FILE);
    fs.writeFileSync(file, 'original');
    const unlink = fs.unlinkSync;
    const read = vi.spyOn(deps, 'read');
    vi.spyOn(fs, 'unlinkSync').mockImplementation(target => {
      unlink(target);
      if (target === file) read.mockReturnValueOnce({ ...row, generation: row.generation + 1 });
    });
    const remove = vi.spyOn(fs, 'rmdirSync');
    const open = vi.spyOn(fs, 'openSync');
    await expect(purgeAccount(request, deps)).rejects.toThrow('清理期间账号或目录发生变化');
    expect(remove).not.toHaveBeenCalled();
    expect(open.mock.calls.some(([, flags]) => flags === 'wx')).toBe(false);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(complete).not.toHaveBeenCalled();
    expect(lease.release).toHaveBeenCalledOnce();
  });

  it('最后一次 rmdir 前复核租约，解除配置后失去独占也不删目录或补写', async () => {
    const { row, lease, deps, complete } = fixture();
    row.api = { kind: 'kiro' };
    const file = path.join(dir, API_FILE);
    fs.writeFileSync(file, 'original');
    const unlink = fs.unlinkSync;
    vi.spyOn(fs, 'unlinkSync').mockImplementation(target => {
      unlink(target);
      if (target === file) lease.held.mockReturnValue(false);
    });
    const remove = vi.spyOn(fs, 'rmdirSync');
    await expect(purgeAccount(request, deps)).rejects.toThrow('失去清理占用');
    expect(remove).not.toHaveBeenCalled();
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(complete).not.toHaveBeenCalled();
    expect(lease.release).toHaveBeenCalledOnce();
  });

  it.each(['缺失', '硬链接', '目录链接', '损坏'])('配置%s时不删任何本地文件', async change => {
    const { db, purge, file, adminRequest } = kiroCleanup();
    if (change === '硬链接') fs.linkSync(file, path.join(shared, 'copy'));
    else {
      fs.unlinkSync(file);
      if (change === '目录链接') link(shared, file);
      if (change === '损坏') fs.writeFileSync(file, '{}');
    }
    await expect(purge(request)).rejects.toThrow();
    expect(adminRequest).not.toHaveBeenCalled();
    expect(db.get(key)?.removedAt).toBe(10);
    intact(dir);
    intact(shared);
  });

  it('外部确认期间原配置被相同字节的新文件替换也拒绝', async () => {
    const { db, file, bytes } = kiroCleanup();
    const purge = createAccountPurge(db, {
      inspect: protection,
      async cleanupExternal() {
        fs.renameSync(file, path.join(temp, 'old'));
        fs.writeFileSync(file, bytes);
        return 'clean';
      },
    });
    await expect(purge(request)).rejects.toThrow('目录');
    intact(dir);
    expect(fs.readFileSync(file).equals(bytes)).toBe(true);
    expect(db.get(key)?.removedAt).toBe(10);
  });
});

describe('账号使用占用', () => {
  it('常规占用拒绝停用，手工诊断也拒绝缺失、隐藏、已移除或读取失败的账号', () => {
    const db = database();
    assertAccountAvailable(db, key);
    expect(acquireAccountUse(db, key)).toBeNull();
    expect(acquireAccountUse(db, key, 'collection')).toBeNull();
    expect(acquireAccountDiagnosticUse(db, key)).toBeNull();
    const local = { family: 'claude', id: 'default' } as const;
    const lease = acquireAccountUse(db, local);
    expect(lease).not.toBeNull();
    lease!.release();
    db.write([{ op: 'hideLocal', family: 'claude', identity: 'hidden' }]);
    expect(acquireAccountUse(db, local)).toBeNull();
    expect(acquireAccountDiagnosticUse(db, local)).toBeNull();
    addAccount(db);
    const unavailable = () => { throw new Error('unavailable'); };
    vi.spyOn(db, 'get').mockImplementationOnce(unavailable).mockImplementationOnce(unavailable);
    expect(acquireAccountUse(db, key)).toBeNull();
    expect(acquireAccountDiagnosticUse(db, key)).toBeNull();
    db.write([{ op: 'patch', key, patch: { disabled: true } }]);
    expect(acquireAccountUse(db, key)).toBeNull();
    expect(acquireAccountUse(db, key, 'collection')).toBeNull();
    expect(Reflect.apply(acquireAccountUse, undefined, [db, key, 'diagnostic'])).toBeNull();
    db.write([{ op: 'remove', key, at: 12 }]);
    expect(acquireAccountUse(db, key)).toBeNull();
    expect(acquireAccountDiagnosticUse(db, key)).toBeNull();
    expect(accountUseCount(db, key)).toBe(0);
  });

  it('租约保存取得时的代次，停用和恢复只影响该账号后续取得的租约', () => {
    const db = database(), second = database();
    const other = { ...key, family: 'codex' } as const;
    addAccount(db);
    addAccount(db, other, path.join(root, 'codex'));
    const original = db.get(key)!.generation;
    const independent = db.get(other)!.generation;
    const operation = acquireAccountUse(db, key)!;
    const collection = acquireAccountUse(db, key, 'collection')!;

    second.write([{ op: 'patch', key, patch: { disabled: true } }]);
    const disabled = second.get(key)!.generation;
    const diagnostic = acquireAccountDiagnosticUse(db, key)!;
    second.write([{ op: 'patch', key, patch: { disabled: false } }]);
    const restored = second.get(key)!.generation;
    const next = acquireAccountUse(db, key)!;
    const nextDiagnostic = acquireAccountDiagnosticUse(db, key)!;
    const sibling = acquireAccountUse(db, other)!;
    try {
      expect(disabled).toBeGreaterThan(original);
      expect(restored).toBeGreaterThan(disabled);
      const get = vi.spyOn(db, 'get');
      expect(operation.generation).toBe(original);
      expect(collection.generation).toBe(original);
      expect(diagnostic.generation).toBe(disabled);
      expect(next.generation).toBe(restored);
      expect(nextDiagnostic.generation).toBe(restored);
      expect(sibling.generation).toBe(independent);
      expect(get).not.toHaveBeenCalled();
    } finally {
      for (const lease of [operation, collection, diagnostic, next, nextDiagnostic, sibling]) lease.release();
    }
    expect(accountUseCount(second, key)).toBe(0);
    expect(accountUseCount(second, other)).toBe(0);
  });

  it('多个活动独立计数，同库重开可见，跨族和异库隔离，异常与重复释放安全', async () => {
    const db = database(), independent = database('another.sqlite');
    addAccount(db);
    const other = { ...key, family: 'codex' } as const;
    addAccount(db, other, path.join(root, 'codex'));
    addAccount(independent, key, path.join(root, 'another'));
    const first = acquireAccountUse(db, key)!;
    const second = acquireAccountUse(db, key, 'operation')!;
    const sample = acquireAccountUse(db, key, 'collection')!;
    db.close();
    const reopened = database();
    expect(accountUseCount(reopened, key)).toBe(3);
    expect(accountUseCount(reopened, key, 'operation')).toBe(2);
    expect(accountUseCount(reopened, key, 'collection')).toBe(1);
    expect(accountUseCount(reopened, other)).toBe(0);
    expect(accountUseCount(independent, key)).toBe(0);
    first.release();
    first.release();
    expect(accountUseCount(reopened, key, 'operation')).toBe(1);
    await expect((async () => {
      try {
        await Promise.reject(new Error('failed'));
      } finally {
        second.release();
      }
    })()).rejects.toThrow('failed');
    expect(accountUseCount(reopened, key, 'operation')).toBe(0);
    expect(accountUseCount(reopened, key)).toBe(1);
    sample.release();
    const next = acquireAccountUse(reopened, key)!;
    sample.release();
    expect(accountUseCount(reopened, key)).toBe(1);
    next.release();
    expect(accountUseCount(reopened, key)).toBe(0);
  });

  it('停用账号手工诊断跨连接保护目录，直接写入移除后也须等诊断退出', async () => {
    const db = database(), second = database();
    const other = { ...key, family: 'codex' } as const;
    addAccount(db);
    addAccount(db, other, path.join(root, 'codex'));
    db.write([{ op: 'patch', key, patch: { disabled: true } }]);
    const diagnostic = acquireAccountDiagnosticUse(db, key);
    expect(diagnostic).not.toBeNull();
    const cleanupExternal = vi.fn(async () => {
      const get = vi.spyOn(db, 'get');
      expect(acquireAccountDiagnosticUse(db, key)).toBeNull();
      expect(get).not.toHaveBeenCalled();
      return 'clean' as const;
    });
    const purge = createAccountPurge(second, { inspect: protection, cleanupExternal });
    try {
      expect(accountUseCount(second, key, 'operation')).toBe(1);
      expect(accountUseCount(second, key, 'collection')).toBe(0);
      expect(accountUseCount(second, other)).toBe(0);
      const independent = acquireAccountDiagnosticUse(second, other);
      expect(independent).not.toBeNull();
      independent!.release();
      expect(accountUseCount(db, other)).toBe(0);
      expect(acquireAccountUse(second, key)).toBeNull();
      expect(acquireAccountUse(second, key, 'collection')).toBeNull();
      second.write([{ op: 'remove', key, at: 10 }]);
      expect(acquireAccountDiagnosticUse(second, key)).toBeNull();
      await expect(purge(request)).rejects.toThrow('占用');
      expect(cleanupExternal).not.toHaveBeenCalled();
      expect(accountUseCount(second, key)).toBe(1);
      intact(dir);
    } finally {
      diagnostic!.release();
    }
    diagnostic!.release();
    expect(accountUseCount(second, key)).toBe(0);
    await purge(request);
    expect(cleanupExternal).toHaveBeenCalledOnce();
    expect(fs.existsSync(dir)).toBe(false);
    expect(acquireAccountDiagnosticUse(db, key)).toBeNull();
    expect(accountUseCount(db, key)).toBe(0);
  });

  it.each(['operation', 'collection'] as const)('前代 %s 尚未退场时，同库和旧注入入口都不能清理', async kind => {
    const db = database(), second = database();
    addAccount(db);
    const lease = acquireAccountUse(db, key, kind)!;
    expect(accountUseCount(second, key, 'operation')).toBe(kind === 'operation' ? 1 : 0);
    let finish!: () => void;
    const running = new Promise<void>(resolve => { finish = resolve; }).finally(() => lease.release());
    // 直接写库模拟调用方已移除或旧入口漏检。旧代次的占用仍须挡住目录删除。
    db.write([{ op: 'patch', key, patch: { disabled: true } }]);
    expect(acquireAccountUse(second, key, kind)).toBeNull();
    db.write([{ op: 'remove', key, at: 10 }]);
    const inspect = vi.fn(() => ({ ...protection(), external: 'none' as const }));
    const purge = createAccountPurge(second, { inspect });
    try {
      await expect(purge(request)).rejects.toThrow('占用');
      await expect(purgeAccount(request, fixture().deps)).rejects.toThrow('占用');
      expect(inspect).not.toHaveBeenCalled();
      expect(accountUseCount(second, key)).toBe(1);
      intact(dir);
    } finally {
      finish();
      await running;
    }
    await purge(request);
    expect(fs.existsSync(dir)).toBe(false);
    expect(acquireAccountUse(db, key, kind)).toBeNull();
  });

  it('Kiro 独占外部清理期间两类占用都拒绝，清理成功后历史 ID 仍不可用', async () => {
    const db = database(), second = database();
    db.write([{ op: 'add', family: key.family, account: { id: key.id, dir, label: '', createdAt: 1 },
      api: { kind: 'kiro', kiroMethod: 'builderId' } }, { op: 'remove', key, at: 10 }]);
    const get = vi.spyOn(second, 'get');
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const purge = createAccountPurge(db, {
      inspect: protection,
      async cleanupExternal(_, recheck) {
        await gate;
        recheck();
        return 'clean';
      },
    });
    const pending = purge(request);
    try {
      expect(() => assertAccountAvailable(second, key)).toThrow('正在清理');
      expect(acquireAccountUse(second, key)).toBeNull();
      expect(acquireAccountUse(second, key, 'collection')).toBeNull();
      expect(get).not.toHaveBeenCalled();
      intact(dir);
    } finally {
      finish();
      await pending;
    }
    assertAccountAvailable(second, key);
    expect(acquireAccountUse(second, key)).toBeNull();
    expect(second.hasReservedId(key)).toBe(true);
    expect(fs.existsSync(dir)).toBe(false);
  });
});
