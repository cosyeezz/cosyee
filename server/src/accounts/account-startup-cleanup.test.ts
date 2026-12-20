import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StateStore } from '../workspaces.js';
import { AgyAccounts } from './agy.js';
import { CodeBuddyAccounts } from './codebuddy.js';
import { credFileIn } from './codebuddy-env.js';
import { CodexAccounts } from './codex.js';
import { DshAccounts } from './dsh.js';
import { DSH_CRED_FILE } from './dsh-status.js';
import { PiAccounts } from './pi.js';

const families = ['agy', 'codex', 'codebuddy', 'dsh', 'pi'] as const;
type Family = typeof families[number];
const hour = 3_600_000;
const now = 1_750_000_000_000;
const linkType = process.platform === 'win32' ? 'junction' : 'dir';

function manager(family: Family, store: StateStore) {
  const deps = { store, now: () => now };
  switch (family) {
    case 'agy': return new AgyAccounts({ ...deps, resolveAgy: () => null });
    case 'codex': return new CodexAccounts({ ...deps, resolveCodex: () => null });
    case 'codebuddy': return new CodeBuddyAccounts({ ...deps, resolveCodeBuddy: () => null });
    case 'dsh': return new DshAccounts({ ...deps, resolveDsh: () => null });
    case 'pi': return new PiAccounts({ ...deps, resolvePi: () => null });
  }
}

function age(dir: string, elapsed = 2 * hour) {
  const time = new Date(now - elapsed);
  fs.utimesSync(dir, time, time);
}

function oldDir(root: string, name: string) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  age(dir);
  return dir;
}

describe.each(families)('%s 账号启动清理', (family) => {
  let tmp: string;
  let root: string;
  let store: StateStore;
  let accounts: ReturnType<typeof manager>;

  beforeEach(async () => {
    tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'startup-accounts-')));
    root = path.join(tmp, 'parent', 'accounts');
    vi.stubEnv('COSYEE_HOME', path.join(tmp, 'home'));
    vi.stubEnv(`COSYEE_${family.toUpperCase()}_ACCOUNTS_DIR`, root);
    store = new StateStore(path.join(tmp, 'state.json'));
    await store.load();
    accounts = manager(family, store);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    accounts.dispose();
    await store.idle();
    store.closeAccounts();
    vi.unstubAllEnvs();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('无根凭据也保留普通数据和登录回退备份，只删除合格的旧空目录', async () => {
    // 先完成新装，再模拟带遗留目录的第二次启动。无 state 的非空根不能当作新装。
    accounts.dispose();
    await store.idle();
    store.closeAccounts();
    const empty = oldDir(root, 'empty001');
    const data = oldDir(root, 'data0001');
    const backup = oldDir(root, 'backup01');
    const stage = path.join(backup, '.login-mock');
    fs.mkdirSync(stage);
    const files = [path.join(data, 'data.txt'), path.join(stage, 'old-auth.json')];
    const original = Buffer.from([1, 2, 3, 4]);
    for (const file of files) fs.writeFileSync(file, original);
    age(data);
    age(backup);
    store = new StateStore(path.join(tmp, 'state.json'));
    await store.load();
    accounts = manager(family, store);
    accounts.init();
    expect(fs.existsSync(empty)).toBe(false);
    for (const file of files) {
      expect.soft(fs.existsSync(file) && fs.readFileSync(file).equals(original)).toBe(true);
    }
  });

  it('保留凭据、未满或恰满一小时、非账号名、默认目录及 SQL 登记和墓碑', () => {
    const authed = oldDir(root, 'authed01');
    const file = family === 'codebuddy' ? credFileIn(authed) : path.join(authed,
      family === 'agy' ? 'antigravity-oauth-token' : family === 'dsh' ? DSH_CRED_FILE : 'auth.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}');
    age(authed);
    const fresh = oldDir(root, 'fresh001');
    const boundary = oldDir(root, 'boundary');
    age(fresh, hour / 2);
    age(boundary, hour);
    const keep = [oldDir(root, 'not_an_id'), oldDir(root, 'default'), oldDir(root, 'shared'), fresh, boundary];
    for (const id of ['active01', 'removed1']) {
      const dir = oldDir(root, id);
      const account = { id, dir, createdAt: 1, label: '' };
      store.accountDb.write([{ op: 'add', family, account: family === 'pi'
        ? { ...account, provider: 'anthropic', authType: 'apiKey' } : account }]);
      if (id === 'removed1') store.accountDb.write([{ op: 'remove', key: { family, id }, at: now }]);
      keep.push(dir);
    }
    accounts.init();
    for (const dir of keep) expect(fs.existsSync(dir)).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('{}');
    expect(store.accountDb.get({ family, id: 'removed1' })?.removedAt).toBe(now);
  });

  it('单独保护已占用的目录、已保留的 ID 和登录中的目录', () => {
    const dir = oldDir(root, 'reserved');
    const sameId = oldDir(root, 'other001');
    const loginDir = oldDir(root, 'inlogin1');
    const account = { id: 'other001', dir, createdAt: 1, label: '' };
    store.accountDb.write([{ op: 'add', family, account: family === 'pi'
      ? { ...account, provider: 'anthropic', authType: 'apiKey' } : account }]);
    // 只模拟已有登录目录，绝不发起授权。
    Object.assign(accounts, { login: { loginDir } });
    try { accounts.init(); } finally { Object.assign(accounts, { login: null }); }
    for (const kept of [dir, sameId, loginDir]) expect(fs.existsSync(kept)).toBe(true);
  });

  it.each(['root', 'ancestor', 'child'])('不穿过或解除 %s 上的目录链接', (position) => {
    const outside = path.join(tmp, 'outside');
    const link = position === 'root' ? root : position === 'ancestor' ? path.dirname(root) : path.join(root, 'linked01');
    const actualRoot = position === 'ancestor' ? path.join(outside, 'accounts') : outside;
    const target = position === 'child' ? outside : path.join(actualRoot, 'empty001');
    fs.mkdirSync(target, { recursive: true });
    age(target);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(outside, link, linkType);
    accounts.init();
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(target)).toBe(true);
  });

  it('检查过程中被替换的同名旧目录和无法确认保留关系的目录都跳过', () => {
    const changed = oldDir(root, 'changed1');
    const uncertain = oldDir(root, 'unknown1');
    const lookup = vi.spyOn(store.accountDb, 'hasReservedDir').mockImplementation((dir) => {
      if (dir === uncertain) throw new Error('lookup unavailable');
      if (dir === changed) {
        fs.renameSync(dir, path.join(tmp, 'original'));
        oldDir(root, 'changed1');
      }
      return false;
    });
    accounts.init();
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(path.join(tmp, 'original'))).toBe(true);
    expect(fs.existsSync(changed)).toBe(true);
    expect(fs.existsSync(uncertain)).toBe(true);
  });

  it('删除瞬间写入数据时只尝试一次空目录删除', () => {
    const dir = oldDir(root, 'racing01');
    const file = path.join(dir, 'data.txt');
    const remove = fs.rmdirSync;
    const calls = vi.spyOn(fs, 'rmdirSync').mockImplementation((p, options) => {
      if (p === dir && !fs.existsSync(file)) fs.writeFileSync(file, 'keep');
      remove(p, options);
    });
    accounts.init();
    expect(calls.mock.calls).toEqual([[dir]]);
    expect(fs.readFileSync(file, 'utf8')).toBe('keep');
  });
});
