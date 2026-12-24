import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountFamilyStates } from '@cosyee/shared';
import { accountsRoot, baseClaudeHome, setActiveConfigDir } from '../paths.js';
import { Scheduler } from '../scheduler/engine.js';
import { StateStore } from '../workspaces.js';
import { AccountService } from './account-service.js';
import { Accounts } from './index.js';
import { isIsolatedDir, isolatedAccountsRoot } from './isolated.js';

function snapshotTree(root: string): Map<string, Buffer | string> {
  const out = new Map<string, Buffer | string>();
  if (!fs.existsSync(root)) return out;
  const walk = (cur: string, rel: string) => {
    const entries = fs.readdirSync(cur).sort();
    for (const name of entries) {
      const full = path.join(cur, name);
      const key = rel ? `${rel}/${name}` : name;
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        out.set(key, `symlink:${fs.readlinkSync(full)}`);
      } else if (st.isDirectory()) {
        out.set(key, 'dir');
        walk(full, key);
      } else {
        out.set(key, fs.readFileSync(full));
      }
    }
  };
  walk(root, '');
  return out;
}

function assertTreeByteEqual(before: Map<string, Buffer | string>, after: Map<string, Buffer | string>) {
  expect([...after.keys()]).toEqual([...before.keys()]);
  for (const [k, v] of before) {
    const cur = after.get(k);
    if (Buffer.isBuffer(v)) {
      expect(Buffer.isBuffer(cur) && cur.equals(v), `文件内容发生变化: ${k}`).toBe(true);
    } else {
      expect(cur, `目录项发生变化: ${k}`).toBe(v);
    }
  }
}

function listLinks(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(name => fs.lstatSync(path.join(dir, name)).isSymbolicLink());
}

function makeFakeChild() {
  const proc = new EventEmitter() as childProcess.ChildProcess;
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.stdin = new PassThrough();
  proc.kill = vi.fn(() => true);
  return proc;
}

describe('独立账号目录（isolated）', () => {
  let tmp: string;
  const cleanup: Array<() => void | Promise<void>> = [];

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-iso-test-'));
    for (const [k, v] of Object.entries({
      HOME: path.join(tmp, 'home'),
      USERPROFILE: path.join(tmp, 'home'),
      COSYEE_HOME: path.join(tmp, 'cosyee'),
      CLAUDE_CONFIG_DIR: path.join(tmp, 'base-claude'),
      COSYEE_ACCOUNTS_DIR: path.join(tmp, 'local-accounts'),
      COSYEE_SUBAGENT_ACCOUNTS_DIR: path.join(tmp, 'subagent-accounts'),
      COSYEE_AGY_ACCOUNTS_DIR: path.join(tmp, 'agy'),
      COSYEE_CODEX_ACCOUNTS_DIR: path.join(tmp, 'codex'),
      COSYEE_CODEBUDDY_ACCOUNTS_DIR: path.join(tmp, 'codebuddy'),
      COSYEE_DSH_ACCOUNTS_DIR: path.join(tmp, 'dsh'),
      COSYEE_PI_ACCOUNTS_DIR: path.join(tmp, 'pi'),
      COSYEE_KIROCLI_DIR: path.join(tmp, 'kirocli'),
    })) {
      vi.stubEnv(k, v);
    }
    setActiveConfigDir(null);
  });

  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
    setActiveConfigDir(null);
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function openAccounts(opts: { isolated?: boolean; spawnLogin?: (env: NodeJS.ProcessEnv) => childProcess.ChildProcess } = {}) {
    const stateFile = path.join(tmp, 'cosyee', 'state.json');
    const store = new StateStore(stateFile);
    cleanup.push(() => store.closeAccounts());
    await store.load();
    const accounts = new Accounts({
      store,
      running: () => 0,
      processes: () => 0,
      stop: async () => {},
      onChanged: () => {},
      isolated: opts.isolated,
      spawnLogin: opts.spawnLogin,
    });
    cleanup.push(() => accounts.dispose());
    return { store, accounts };
  }

  describe('isolatedAccountsRoot 与 isIsolatedDir', () => {
    it('规范化路径、兼容大小写与斜杠差异，并拒绝越界与非法名', () => {
      const root = isolatedAccountsRoot('claude');
      expect(root).toBe(path.join(tmp, 'cosyee', 'engine-isolated', 'accounts', 'claude'));
      expect(() => isolatedAccountsRoot('../claude')).toThrow();
      expect(() => isolatedAccountsRoot('')).toThrow();

      const valid = path.join(root, 'acc1234');
      fs.mkdirSync(valid, { recursive: true });
      expect(isIsolatedDir(valid, 'claude')).toBe(true);
      expect(isIsolatedDir(valid + path.sep, 'claude')).toBe(true);
      expect(isIsolatedDir(valid.replace(/\\/g, '/'), 'claude')).toBe(true);
      if (process.platform === 'win32') {
        expect(isIsolatedDir(valid.toUpperCase(), 'claude')).toBe(true);
        expect(isIsolatedDir(valid.toLowerCase(), 'claude')).toBe(true);
      }

      // 越界与非法情况
      expect(isIsolatedDir(root, 'claude')).toBe(false);
      expect(isIsolatedDir(path.join(root, 'acc1234', 'nested'), 'claude')).toBe(false);
      expect(isIsolatedDir(`${root}${path.sep}acc1234${path.sep}..${path.sep}other`, 'claude')).toBe(false);
      expect(isIsolatedDir(`${root}${path.sep}..${path.sep}other`, 'claude')).toBe(false);
      expect(isIsolatedDir(path.join(accountsRoot(), 'acc1234'), 'claude')).toBe(false);
      expect(isIsolatedDir('acc1234', 'claude')).toBe(false);
      expect(isIsolatedDir(path.join(root, 'default'), 'claude')).toBe(false);
      expect(isIsolatedDir(path.join(root, 'shared'), 'claude')).toBe(false);
      expect(isIsolatedDir(path.join(root, 'con'), 'claude')).toBe(false);
      expect(isIsolatedDir(valid + '\0', 'claude')).toBe(false);
      expect(isIsolatedDir(valid, 'codex')).toBe(false);
      expect(isIsolatedDir(null, 'claude')).toBe(false);

      // 账号位置是普通文件而非目录
      const filePath = path.join(root, 'notadir');
      fs.writeFileSync(filePath, 'x');
      expect(isIsolatedDir(filePath, 'claude')).toBe(false);
    });

    it('拒绝独立根或账号目录本身是符号链接 / junction', () => {
      const outside = path.join(tmp, 'outside-target');
      fs.mkdirSync(outside, { recursive: true });
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';

      // 账号目录本身是 junction/symlink
      const root = isolatedAccountsRoot('claude');
      fs.mkdirSync(root, { recursive: true });
      const linkedAcc = path.join(root, 'linked1');
      fs.symlinkSync(outside, linkedAcc, linkType);
      expect(isIsolatedDir(linkedAcc, 'claude')).toBe(false);

      // 独立根本身是 junction/symlink
      const linkedTypeRoot = isolatedAccountsRoot('codex');
      fs.mkdirSync(path.dirname(linkedTypeRoot), { recursive: true });
      fs.symlinkSync(outside, linkedTypeRoot, linkType);
      const childUnderLinkedRoot = path.join(linkedTypeRoot, 'acc9999');
      fs.mkdirSync(childUnderLinkedRoot, { recursive: true });
      expect(isIsolatedDir(childUnderLinkedRoot, 'codex')).toBe(false);
    });
  });

  describe('Accounts 隔离模式与本机模式行为', () => {
    function seedSyntheticLocalEnv() {
      const base = baseClaudeHome();
      fs.mkdirSync(path.join(base, 'projects'), { recursive: true });
      fs.writeFileSync(path.join(base, '.claude.json'), JSON.stringify({
        oauthAccount: { accountUuid: 'local-uuid', emailAddress: 'local@example.invalid', displayName: 'Local' },
        mcpServers: { demo: { command: 'echo', args: ['hi'] } },
      }));
      fs.writeFileSync(path.join(base, '.credentials.json'), JSON.stringify({
        claudeAiOauth: { accessToken: 'local-token-synthetic', subscriptionType: 'pro' },
      }));
      fs.writeFileSync(path.join(base, 'settings.json'), JSON.stringify({ theme: 'dark' }));

      const localAccDir = path.join(accountsRoot(), 'loc1234');
      fs.mkdirSync(localAccDir, { recursive: true });
      fs.writeFileSync(path.join(localAccDir, '.credentials.json'), JSON.stringify({
        claudeAiOauth: { accessToken: 'other-local-synthetic', subscriptionType: 'max' },
      }));
      fs.writeFileSync(path.join(localAccDir, 'custom.bin'), Buffer.from([1, 2, 3, 4, 5]));
      return { base, localAccDir };
    }

    it('开关关闭时行为与原逻辑一致，且拒绝 createPending', async () => {
      const { accounts } = await openAccounts({ isolated: false });
      seedSyntheticLocalEnv();

      expect(() => accounts.createPending({ label: '待登录' })).toThrow(/仅隔离模式/);

      const apiId = await accounts.saveApi({
        label: '本机API',
        baseUrl: 'https://api.example.invalid',
        apiKey: 'sk-synthetic-local-1234',
      });
      const dir = accounts.dirFor(apiId)!;
      expect(path.dirname(dir)).toBe(accountsRoot());
      expect(isIsolatedDir(dir, 'claude')).toBe(false);
      expect(listLinks(dir)).toContain('projects');
      expect(fs.existsSync(path.join(dir, '.claude.json'))).toBe(true);
    });

    it('开关打开时新建账号在独立根、无共享链接、不同步 MCP，且本机目录逐字节不变', async () => {
      const spawnCalls: NodeJS.ProcessEnv[] = [];
      let currentProc: childProcess.ChildProcess | null = null;
      const { store, accounts } = await openAccounts({
        isolated: true,
        spawnLogin: env => {
          spawnCalls.push(env);
          currentProc = makeFakeChild();
          return currentProc;
        },
      });
      const { base, localAccDir } = seedSyntheticLocalEnv();
      const baseBefore = snapshotTree(base);
      const localBefore = snapshotTree(accountsRoot());

      // 1. 新建 API 账号：落在独立根，无共享链接，不同步本机 MCP
      const apiId = await accounts.saveApi({
        label: '隔离API',
        baseUrl: 'https://iso.example.invalid',
        apiKey: 'sk-synthetic-iso-5678',
      });
      const apiDir = accounts.dirFor(apiId)!;
      expect(isIsolatedDir(apiDir, 'claude')).toBe(true);
      expect(listLinks(apiDir)).toEqual([]);
      expect(fs.existsSync(path.join(apiDir, '.claude.json'))).toBe(false);

      // 2. 新建登录失败时，目录建在独立根且无链接，失败后自动清理独立目录
      const login = accounts.startLogin({ label: '隔离登录' });
      expect(spawnCalls).toHaveLength(1);
      const loginDir = spawnCalls[0]!.CLAUDE_CONFIG_DIR!;
      expect(isIsolatedDir(loginDir, 'claude')).toBe(true);
      expect(listLinks(loginDir)).toEqual([]);
      expect(fs.existsSync(path.join(loginDir, '.claude.json'))).toBe(false);
      accounts.cancelLogin(login.loginId);
      currentProc!.emit('close', 1);
      expect(fs.existsSync(loginDir)).toBe(false);

      // 3. 隔离模式下 discardDir 不得删除本机账号目录
      (accounts as unknown as { discardDir(d: string): void }).discardDir(localAccDir);
      expect(fs.existsSync(localAccDir)).toBe(true);

      // 4. 软删除并 purge 独立账号，只删独立目录，不动本机目录
      await accounts.remove(apiId);
      const scheduler = new Scheduler();
      cleanup.push(async () => { await scheduler.shutdown(); });
      const emptyState = { installed: false, duplicates: 0, login: null };
      const families: AccountFamilyStates = {
        claude: emptyState, agy: emptyState, codex: emptyState, dsh: emptyState, pi: emptyState,
        codebuddy: { ...emptyState, localImport: { available: false, added: false, nickname: null } },
      };
      const emptySource = () => ({
        supportsSnapshotRefresh: () => false,
        refreshSnapshot: async () => false,
        isLoggingIn: () => false,
      });
      const service = new AccountService({
        db: store.accountDb,
        scheduler,
        broadcast: () => {},
        running: () => 0,
        occupied: () => false,
        families: () => families,
        sources: {
          claude: { isLoggingIn: () => false, observeStatus: async () => false },
          agy: emptySource(), codex: emptySource(), dsh: emptySource(), pi: emptySource(), codebuddy: emptySource(),
        },
        usage: async () => null,
        balance: async () => null,
        record: () => {},
        cleanupKiro: async () => 'retry',
      });
      cleanup.push(() => service.stop());
      await service.purge({ family: 'claude', id: apiId, confirm: 'purge' });
      expect(fs.existsSync(apiDir)).toBe(false);

      // 逐字节比对本机 ~/.claude 与 accountsRoot()
      assertTreeByteEqual(baseBefore, snapshotTree(base));
      assertTreeByteEqual(localBefore, snapshotTree(accountsRoot()));
    });

    it('createPending 不起进程、不发请求，列表显示未登录，支持改名/重登/删除，且独立目录在关开关后也不建共享链接', async () => {
      const spawnLogin = vi.fn(() => makeFakeChild());
      const { store, accounts } = await openAccounts({ isolated: true, spawnLogin });
      seedSyntheticLocalEnv();
      const rejectExternal = (): never => { throw new Error('禁止启动进程或发请求'); };
      for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'] as const) {
        vi.spyOn(childProcess, name).mockImplementation(rejectExternal);
      }
      syncBuiltinESMExports();
      const fetchSpy = vi.fn(rejectExternal);
      vi.stubGlobal('fetch', fetchSpy);

      const id = accounts.createPending({ label: '待选节点' });
      const dir = accounts.dirFor(id)!;
      expect(isIsolatedDir(dir, 'claude')).toBe(true);
      expect(fs.existsSync(dir)).toBe(true);
      expect(fs.readdirSync(dir)).toEqual([]);
      expect(spawnLogin).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();

      // 列表与快照里均为未登录
      const entry = accounts.list().list.find(a => a.id === id);
      expect(entry).toMatchObject({
        id,
        label: '待选节点',
        name: null,
        plan: null,
        loggedIn: false,
        active: false,
        isDefault: false,
      });
      const asyncEntry = (await accounts.listAsync()).list.find(a => a.id === id);
      expect(asyncEntry).toMatchObject({ id, label: '待选节点', loggedIn: false });
      expect(store.accountDb.get({ family: 'claude', id })?.observation?.login.status).toBe('loggedOut');

      // 改名
      accounts.setLabel(id, '已改名');
      expect(accounts.list().list.find(a => a.id === id)?.label).toBe('已改名');

      // 即使 isolated 开关关闭，对已在独立根内的目录调用 prepare 也不得建共享链接
      const hostAccounts = new Accounts({
        store,
        running: () => 0,
        processes: () => 0,
        stop: async () => {},
        onChanged: () => {},
        isolated: false,
      });
      cleanup.push(() => hostAccounts.dispose());
      hostAccounts.prepare(id);
      expect(listLinks(dir)).toEqual([]);
      expect(fs.existsSync(path.join(dir, '.claude.json'))).toBe(false);

      // 可以走现有重新登录
      const login = accounts.startLogin({ accountId: id });
      expect(login.accountId).toBe(id);
      expect(spawnLogin).toHaveBeenCalledOnce();
      accounts.cancelLogin(login.loginId);
      spawnLogin.mock.results[0]!.value.emit('close', 1);

      // 删除
      await accounts.remove(id);
      expect(accounts.has(id)).toBe(false);
    });

    it('account-state 新装检测认得独立根（独立根非空时拒绝缺失 state 的新装）', async () => {
      const isoAcc = path.join(isolatedAccountsRoot('claude'), 'existing1');
      fs.mkdirSync(isoAcc, { recursive: true });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const stateFile = path.join(tmp, 'cosyee', 'state.json');
      const store = new StateStore(stateFile);
      cleanup.push(() => store.closeAccounts());
      await expect(store.load()).rejects.toThrow('未成功加载');
    });
  });
});
