// codexAccounts 持久化 sanitize，以及 paths 辅助函数。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubFixtureHome } from '../test-setup/fixture-home.js';
import { TestStores } from '../test-setup/state-stores.js';
import { baseCodexHome, codexAccountsRoot } from './paths.js';
import { StateStore, parseSubagents, sanitize, sanitizeRoute } from './workspaces.js';

describe('codexAccounts 持久化', () => {
  const stores = new TestStores();
  let tmp: string, file: string, dir1: string, dir2: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-codex-state-'));
    stubFixtureHome(tmp);
    file = path.join(tmp, 'state.json');
    dir1 = path.join(codexAccountsRoot(), 'aaaa1111');
    dir2 = path.join(codexAccountsRoot(), 'bbbb2222');
  });
  afterEach(async () => {
    try { await stores.close(); } finally {
      vi.unstubAllEnvs();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('旧 state.json 无 codexAccounts 正常加载', async () => {
    fs.writeFileSync(file, JSON.stringify({ workspaces: [], current: null }));
    const store = stores.track(new StateStore(file));
    await store.load();
    expect(store.state.codexAccounts).toEqual({ list: [], active: null });
  });

  const validList = () => [
    { id: 'aaaa1111', label: 'A', dir: dir1, createdAt: 10, identityHash: 'a'.repeat(64) },
    { id: 'bbbb2222', label: 'B', dir: dir2, createdAt: 30 },
  ];
  const invalidLegacy = () => ({
    codexAccounts: {
      active: 'bbbb2222',
      list: [
        { id: 'bad/id', label: 'x', dir: dir1, createdAt: 1 },
        { id: 'aaaa1111', label: 'A', dir: 'relative', createdAt: 1 },
        { id: 'aaaa1111', label: 'A', dir: dir1, createdAt: 10, identityHash: 'a'.repeat(64), token: 'secret' },
        { id: 'cccc3333', label: 'dup', dir: dir1, createdAt: 20 },
        { id: 'bbbb2222', label: 'B', dir: dir2, createdAt: 30, identityHash: 'nope' },
      ],
    },
  });

  it('sanitize 过滤非法项，只存白名单字段，丢弃悬空 active', () => {
    const raw = invalidLegacy();
    const s = sanitize(raw).codexAccounts;
    expect(s.active).toBe('bbbb2222');
    expect(s.list).toEqual(validList());
    expect(sanitize({ codexAccounts: { active: 'zzzz', list: raw.codexAccounts.list } }).codexAccounts.active).toBeNull();
  });

  it('迁移拒绝会丢失账号的非法旧状态，停写且原文件不变', async () => {
    const original = JSON.stringify(invalidLegacy());
    fs.writeFileSync(file, original);
    const store = new StateStore(file);
    try {
      await expect(store.load()).rejects.toThrow('账号库未成功加载');
      expect(fs.readFileSync(file, 'utf8')).toBe(original);
      store.save();
      await expect(store.idle()).rejects.toThrow('状态加载失败，禁止覆盖原文件');
      expect(fs.readFileSync(file, 'utf8')).toBe(original);
    } finally {
      store.closeAccounts();
    }
  });

  it('合法旧状态迁移并重开后保留列表和 active', async () => {
    const codexAccounts = { active: 'bbbb2222', list: validList() };
    fs.writeFileSync(file, JSON.stringify({ codexAccounts }));
    const store = stores.track(new StateStore(file));
    expect(store.state.codexAccounts).toEqual(codexAccounts);
    const migrationId = store.accountDb.migrationId;
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).migrationId).toBe(migrationId);
    await stores.close();
    const reopened = stores.track(new StateStore(file));
    expect(reopened.accountDb.migrationId).toBe(migrationId);
    expect(reopened.accountDb.snapshot().active.codex).toBe('bbbb2222');
    expect(reopened.state.codexAccounts).toEqual(codexAccounts);
  });
});

describe('codex paths', () => {
  it('codexAccountsRoot / baseCodexHome 支持环境变量覆盖', () => {
    const keep = { a: process.env.COSYEE_CODEX_ACCOUNTS_DIR, h: process.env.CODEX_HOME, c: process.env.COSYEE_HOME };
    try {
      process.env.COSYEE_CODEX_ACCOUNTS_DIR = path.join(os.tmpdir(), 'x-codex-acc');
      process.env.CODEX_HOME = path.join(os.tmpdir(), 'x-codex-home');
      expect(codexAccountsRoot()).toBe(process.env.COSYEE_CODEX_ACCOUNTS_DIR);
      expect(baseCodexHome()).toBe(process.env.CODEX_HOME);
      delete process.env.COSYEE_CODEX_ACCOUNTS_DIR;
      delete process.env.CODEX_HOME;
      process.env.COSYEE_HOME = path.join(os.tmpdir(), 'x-cosyee');
      expect(codexAccountsRoot()).toBe(path.join(process.env.COSYEE_HOME, 'codex-accounts'));
      expect(baseCodexHome()).toBe(path.join(os.homedir(), '.codex'));
    } finally {
      for (const [k, v] of [['COSYEE_CODEX_ACCOUNTS_DIR', keep.a], ['CODEX_HOME', keep.h], ['COSYEE_HOME', keep.c]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe('DelegateEffort 校验', () => {
  it('codex/agy 路线接受 none/minimal/ultra，claude 路线拒绝并落回 null，native 拒绝 ultra', () => {
    expect(sanitizeRoute({ backend: 'codex', group: 'codex', model: 'gpt-5', effort: 'ultra' })).toEqual({
      backend: 'codex',
      group: 'codex',
      model: 'gpt-5',
      effort: 'ultra',
    });
    expect(sanitizeRoute({ backend: 'codex', group: 'codex', model: null, effort: 'none' })?.effort).toBe('none');
    expect(sanitizeRoute({ backend: 'codex', group: 'codex', model: null, effort: 'minimal' })?.effort).toBe('minimal');
    expect(sanitizeRoute({ backend: 'codex', group: 'codex', model: null, effort: 'persistent' })?.effort).toBe('persistent');
    expect(sanitizeRoute({ backend: 'codex', group: 'codex', model: null, effort: 'default' })?.effort).toBeNull();
    expect(sanitizeRoute({ backend: 'agy', group: 'agy', model: null, effort: 'ultra' })?.effort).toBe('ultra');
    expect(sanitizeRoute({ backend: 'agy', group: 'agy', model: null, effort: 'persistent' })?.effort).toBeNull();
    expect(sanitizeRoute({ backend: 'claude', group: 'claude', model: 'sonnet', effort: 'ultra' })).toEqual({
      backend: 'claude',
      group: 'claude',
      model: 'sonnet',
      effort: null,
    });
    expect(sanitizeRoute({ backend: 'claude', group: 'claude', model: 'sonnet', effort: 'none' })?.effort).toBeNull();
    expect(sanitizeRoute({ backend: 'claude', group: 'claude', model: 'sonnet', effort: 'high' })?.effort).toBe('high');
    // 旧 mode='native' 写请求拒绝；旧 mode='delegate' 与非法 mode 行为
    expect(parseSubagents({ mode: 'native', native: { model: 'sonnet', effort: 'ultra' }, delegate: { default: null } })).toBeNull();
    expect(parseSubagents({ mode: 'other', delegate: { default: null } })).toBeNull();
    // delegate 默认路线支持 codex + ultra
    const parsed = parseSubagents({
      mode: 'delegate',
      delegate: { default: { backend: 'codex', group: 'codex', model: 'gpt-5', effort: 'ultra' } },
    });
    expect(parsed?.delegate.default?.effort).toBe('ultra');
  });
});
