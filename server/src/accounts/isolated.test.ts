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
import { runAuthStatus } from '../account.js';
import { AccountSites } from '../engine/adapters/claude/accounts.js';
import { Scheduler } from '../scheduler/engine.js';
import { fault } from '../engine/contract.js';
import { StateStore } from '../workspaces.js';
import { AccountService } from './account-service.js';
import { Accounts, type VmLogin } from './index.js';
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

  async function openAccounts(opts: { isolated?: boolean; spawnLogin?: (env: NodeJS.ProcessEnv) => childProcess.ChildProcess; vmLogin?: VmLogin } = {}) {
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
      vmLogin: opts.vmLogin,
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
      const { store, accounts } = await openAccounts({
        isolated: true,
        spawnLogin: env => {
          spawnCalls.push(env);
          return makeFakeChild();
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

      // 2. 新建登录只登记账号，本机不起登录进程
      const login = accounts.startLogin({ label: '隔离登录' });
      expect(login).toMatchObject({ status: 'failed', url: null, error: expect.stringContaining('虚拟机与网络') });
      expect(spawnCalls).toHaveLength(0);
      expect(isIsolatedDir(accounts.dirFor(login.accountId!), 'claude')).toBe(true);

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

      // 没选节点不能登录，本机也不起进程
      expect(() => accounts.startLogin({ accountId: id })).toThrow(/选择网络/);
      expect(spawnLogin).not.toHaveBeenCalled();

      // 删除
      await accounts.remove(id);
      expect(accounts.has(id)).toBe(false);
    });

    describe('虚拟机登录', () => {
      const realUrl = 'https://claude.example.invalid/oauth/authorize?code=true&state=synthetic';
      const token = (v: string) => JSON.stringify({ claudeAiOauth: { accessToken: v, refreshToken: v, subscriptionType: 'pro' } });

      async function setup(start?: (signal: AbortSignal) => Promise<void>) {
        const child = makeFakeChild();
        let exit!: (code: number | null) => void;
        const stop = vi.fn(async () => { exit(null); });
        const end = vi.fn(async () => {});
        const page = vi.fn((_: Parameters<VmLogin['page']>[0]) => ({ url: '/api/accounts/login/x/open', end }));
        const profile = vi.fn(async (): Promise<Record<string, unknown> | null> => ({ accountUuid: 'iso-uuid', emailAddress: 'iso@example.invalid' }));
        const spawnLogin = vi.fn(() => makeFakeChild());
        const ready = vi.fn(() => true);
        const { accounts } = await openAccounts({ isolated: true, spawnLogin, vmLogin: { ready, profile, page,
          start: async (_id, signal) => {
            await start?.(signal);
            const exited = new Promise<{ code: number | null; signal: null }>(r => { exit = code => r({ code, signal: null }); });
            return { child, pid: 1, exited, stop };
          } } });
        const id = accounts.createPending({ label: '虚拟机账号' });
        return { accounts, id, dir: accounts.dirFor(id)!, child, exit: (code: number | null) => exit(code), stop, end, page, profile, spawnLogin };
      }

      it('真实地址只交给登录页，授权码送达，成功后登记展示信息', async () => {
        const t = await setup();
        const { loginId } = t.accounts.startLogin({ accountId: t.id });
        await vi.waitFor(() => expect(t.page).toHaveBeenCalledOnce());
        t.child.stdout!.emit('data', Buffer.from(`visit: ${realUrl}\n`));
        expect(t.accounts.getLogin(loginId)).toMatchObject({ status: 'waiting', url: '/api/accounts/login/x/open' });
        expect(JSON.stringify(t.accounts.currentLogin())).not.toContain('oauth/authorize');
        expect(t.page.mock.calls[0]![0].page()).toBe(realUrl);
        t.accounts.submitCode(loginId, 'synthetic-code');
        expect(String((t.child.stdin as PassThrough).read())).toBe('synthetic-code\n');
        fs.writeFileSync(path.join(t.dir, '.credentials.json'), token('iso-token'));
        t.exit(0);
        await vi.waitFor(() => expect(t.accounts.getLogin(loginId)).toMatchObject({ status: 'done', accountId: t.id, url: null }));
        expect(t.end).toHaveBeenCalledOnce();
        expect(t.accounts.list().list.find(a => a.id === t.id)).toMatchObject({ loggedIn: true });
        expect(JSON.parse(fs.readFileSync(path.join(t.dir, '.claude.json'), 'utf8')).oauthAccount.accountUuid).toBe('iso-uuid');
        expect(t.spawnLogin).not.toHaveBeenCalled();
      });

      it('等待虚拟机期间取消，进程到手后立即停掉，且结束前不能再次登录', async () => {
        let go!: () => void;
        const t = await setup(() => new Promise<void>(r => { go = r; }));
        const { loginId } = t.accounts.startLogin({ accountId: t.id });
        t.accounts.cancelLogin(loginId);
        expect(() => t.accounts.startLogin({ accountId: t.id })).toThrow(/正在进行/);
        go();
        await vi.waitFor(() => expect(t.stop).toHaveBeenCalled());
        await vi.waitFor(() => expect(t.accounts.isLoggingIn(t.id)).toBe(false));
        expect(t.accounts.getLogin(loginId)).toMatchObject({ status: 'failed', error: '已取消' });
        expect(t.page).not.toHaveBeenCalled();
      });

      it('登录失败恢复原凭据并关掉登录页', async () => {
        const t = await setup();
        fs.writeFileSync(path.join(t.dir, '.credentials.json'), token('old-token'));
        const { loginId } = t.accounts.startLogin({ accountId: t.id });
        await vi.waitFor(() => expect(t.page).toHaveBeenCalledOnce());
        fs.writeFileSync(path.join(t.dir, '.credentials.json'), token('half-written'));
        t.exit(1);
        await vi.waitFor(() => expect(t.accounts.getLogin(loginId).status).toBe('failed'));
        expect(fs.readFileSync(path.join(t.dir, '.credentials.json'), 'utf8')).toContain('old-token');
        expect(t.end).toHaveBeenCalledOnce();
      });

      it('与本机账号同身份不算重复，与另一个虚拟机账号同身份才算', async () => {
        const base = baseClaudeHome();
        fs.mkdirSync(base, { recursive: true });
        fs.writeFileSync(path.join(base, '.credentials.json'), token('host-token'));
        fs.writeFileSync(path.join(base, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'iso-uuid', emailAddress: 'iso@example.invalid' } }));
        const t = await setup();
        expect(t.accounts.list().list.find(a => a.isDefault)).toMatchObject({ loggedIn: true });
        const login = async (id: string) => {
          const calls = t.page.mock.calls.length;
          const { loginId } = t.accounts.startLogin({ accountId: id });
          await vi.waitFor(() => expect(t.page.mock.calls.length).toBe(calls + 1));
          fs.writeFileSync(path.join(t.accounts.dirFor(id)!, '.credentials.json'), token('iso-token'));
          t.exit(0);
          await vi.waitFor(() => expect(['done', 'failed']).toContain(t.accounts.getLogin(loginId).status));
          return t.accounts.getLogin(loginId);
        };
        expect(await login(t.id)).toMatchObject({ status: 'done' });
        const second = t.accounts.createPending({ label: '第二个' });
        expect(await login(second)).toMatchObject({ status: 'failed', error: '该账号已经添加过了' });
      });

      it('虚拟机启动失败时报告原因，不改由本机登录', async () => {
        const t = await setup(async () => { throw fault('EGRESS_BLOCKED', '沙箱或网络出口不可用'); });
        const { loginId } = t.accounts.startLogin({ accountId: t.id });
        await vi.waitFor(() => expect(t.accounts.getLogin(loginId)).toMatchObject({ status: 'failed', error: '沙箱或网络出口不可用' }));
        expect(t.spawnLogin).not.toHaveBeenCalled();
      });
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

    it('runAuthStatus 对独立目录直接返回 null（0 次本机进程启动）', async () => {
      const isoDir = path.join(isolatedAccountsRoot('claude'), 'iso-auth');
      fs.mkdirSync(isoDir, { recursive: true });
      const spy = vi.spyOn(childProcess, 'execFile');
      syncBuiltinESMExports();
      cleanup.push(() => { spy.mockRestore(); syncBuiltinESMExports(); });
      expect(await runAuthStatus(isoDir)).toBeNull();
      expect(spy).not.toHaveBeenCalled();
    });

    it('独立 Claude 账号：prepareSubagent/syncSubagentBack 拒绝、testAccount 走虚拟机、resetProbe 拒绝、modelList/modelMapOptions/apiGroupModelMap/saveModelMap 不发本机请求、桥接账号 409、候选过滤不回落 default', async () => {
      const stateFile = path.join(tmp, 'cosyee', 'state.json');
      const store = new StateStore(stateFile);
      cleanup.push(() => store.closeAccounts());
      await store.load();

      // 准备一个本机账号目录和一个已登录默认目录
      fs.mkdirSync(baseClaudeHome(), { recursive: true });
      fs.writeFileSync(path.join(baseClaudeHome(), '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'local-tok' } }));
      fs.writeFileSync(path.join(baseClaudeHome(), '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'u-default', displayName: 'LocalDefault' } }));

      const fetchSpy = vi.fn(async () => { throw new Error('禁止本机发网络请求'); });
      vi.stubGlobal('fetch', fetchSpy);
      cleanup.push(() => { vi.unstubAllGlobals(); });

      const resolveClaude = vi.fn(() => 'claude');
      const spawnTest = vi.fn();
      const fetchUsageSpy = vi.fn(async () => null);
      const vmTestAccount = vi.fn(async (o: { id: string; model: string | null }) => ({
        ok: true,
        model: o.model || 'claude-haiku-4-5',
        ms: 42,
      }));

      const accounts = new Accounts({
        store,
        isolated: true,
        running: () => 0,
        stop: async () => {},
        onChanged: () => {},
        resolveClaude,
        spawnTest: spawnTest as never,
        fetchUsage: fetchUsageSpy,
        vmTestAccount,
      });
      cleanup.push(() => accounts.dispose());

      // 第 8 条：隔离模式下还没有独立账号时，activeId / subagentClaudeId 返回空串，绝不回落 default
      expect(accounts.activeId()).toBe('');
      expect(accounts.subagentClaudeId()).toBe('');
      const sites = new AccountSites({ machine: 'local', accounts });
      expect(await sites.defaultAccount('main')).toBeNull();
      expect(await sites.defaultAccount('delegate')).toBeNull();

      // 第 7 条：隔离模式下禁止创建 Kiro / CodeBuddy 桥接账号（409）
      expect(() => accounts.allocateKiroDir()).toThrow('桥接账号不能在虚拟机里使用');
      await expect(accounts.addCodeBuddyMain('cb1', 'CB', 'k', { fallback: 'm' })).rejects.toThrow('桥接账号不能在虚拟机里使用');

      // 第 6 条：隔离模式下新加 API 账号拉取模型不发本机请求
      await expect(accounts.modelList({ baseUrl: 'https://api.example.test', apiKey: 'sk-1' }))
        .rejects.toThrow('虚拟机模式下请手动填写模型');
      expect(fetchSpy).not.toHaveBeenCalled();

      // 创建一个独立订阅账号并写入模拟登录态
      const isoSubId = accounts.createPending({ label: 'VM Sub' });
      const isoSubDir = accounts.dirFor(isoSubId)!;
      expect(isIsolatedDir(isoSubDir, 'claude')).toBe(true);
      fs.writeFileSync(path.join(isoSubDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'iso-tok' } }));
      fs.writeFileSync(path.join(isoSubDir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'u-iso', displayName: 'IsoUser' } }));

      // 第 8 条：有了独立账号后，activeId / subagentClaudeId 选中该独立账号
      expect(accounts.activeId()).toBe(isoSubId);
      expect(accounts.subagentClaudeId()).toBe(isoSubId);

      // 第 3 条：prepareSubagent 返回 null，syncSubagentBack 返回 false
      expect(accounts.prepareSubagent(isoSubId)).toBeNull();
      expect(accounts.syncSubagentBack(isoSubId)).toBe(false);

      // 第 5 条：testAccount 走 vmTestAccount，0 次 resolveClaude / spawnTest / fetchUsage
      const testRes = await accounts.testAccount(isoSubId);
      expect(testRes).toEqual({ ok: true, model: expect.any(String), ms: 42 });
      expect(vmTestAccount).toHaveBeenCalledTimes(1);
      expect(resolveClaude).not.toHaveBeenCalled();
      expect(spawnTest).not.toHaveBeenCalled();
      expect(fetchUsageSpy).not.toHaveBeenCalled();

      // 第 5 条：resetProbe 拒绝独立账号
      expect(() => accounts.setResetProbe(isoSubId, true)).toThrow('虚拟机里的账号暂不支持');
      expect(() => accounts.runResetProbe(isoSubId)).toThrow('虚拟机里的账号暂不支持');

      // 第 6 条：独立 API 账号的 modelList / apiGroupModelMap / modelMapOptions / saveModelMap 不发本机请求
      const isoApiId = await accounts.saveApi({
        baseUrl: 'https://api.example.test',
        apiKey: 'sk-iso-1',
        label: 'VM API',
        tag: 'vmgroup',
        models: { default: 'claude-sonnet-4-6' },
      });
      await expect(accounts.modelList({ id: isoApiId })).rejects.toThrow('虚拟机模式下请手动填写模型');
      const groupMap = await accounts.apiGroupModelMap('vmgroup');
      expect(groupMap.options).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();

      // 关掉虚拟机模式（isolated: false）后，库里的独立账号依然不能被本机使用
      const hostAccounts = new Accounts({
        store,
        isolated: false,
        running: () => 0,
        stop: async () => {},
        onChanged: () => {},
        resolveClaude,
        spawnTest: spawnTest as never,
        fetchUsage: fetchUsageSpy,
      });
      cleanup.push(() => hostAccounts.dispose());
      expect(hostAccounts.prepareSubagent(isoSubId)).toBeNull();
      expect(hostAccounts.syncSubagentBack(isoSubId)).toBe(false);
      const offTest = await hostAccounts.testAccount(isoSubId);
      expect(offTest.ok).toBe(false);
      expect(offTest.error).toContain('虚拟机不可用');
      expect(resolveClaude).not.toHaveBeenCalled();
      expect(spawnTest).not.toHaveBeenCalled();
      await expect(hostAccounts.modelList({ id: isoApiId })).rejects.toThrow('虚拟机模式下请手动填写模型');
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('虚拟机模式下本机默认账号和本机目录账号一律不启动本机 Claude、不发请求', async () => {
      const stateFile = path.join(tmp, 'cosyee', 'state.json');
      const store = new StateStore(stateFile);
      cleanup.push(() => store.closeAccounts());
      await store.load();
      const login = (dir: string, uuid: string) => {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'tok-' + uuid } }));
        fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: uuid, displayName: uuid } }));
      };
      login(baseClaudeHome(), 'u-default');
      const hostDir = path.join(accountsRoot(), 'host1');
      login(hostDir, 'u-host');
      const apiDir = path.join(accountsRoot(), 'hostapi');
      fs.mkdirSync(apiDir, { recursive: true });
      const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'm1' }] })));
      vi.stubGlobal('fetch', fetchSpy);
      const resolveClaude = vi.fn(() => 'claude');
      const spawnTest = vi.fn(() => { throw new Error('禁止启动本机 Claude'); });
      const fetchUsage = vi.fn(async () => null);
      const fetchCliModels = vi.fn(async () => null);
      const vmTestAccount = vi.fn();
      const deps = { store, running: () => 0, stop: async () => {}, onChanged: () => {},
        resolveClaude, spawnTest: spawnTest as never, fetchUsage, fetchCliModels, vmTestAccount };

      // 本机模式先登记两个本机账号
      const host = new Accounts({ ...deps, isolated: false });
      store.accountDb.write([{ op: 'add', family: 'claude', account: { id: 'host1', label: 'Host', dir: hostDir, createdAt: 1 } }]);
      const apiId = await host.saveApi({ baseUrl: 'https://api.example.test', apiKey: 'sk-host', label: 'Host API', tag: 'hostgroup',
        models: { default: 'claude-sonnet-4-6' } });
      expect(isIsolatedDir(host.dirFor(apiId), 'claude')).toBe(false);
      host.dispose();
      fetchSpy.mockClear();

      const accounts = new Accounts({ ...deps, isolated: true });
      cleanup.push(() => accounts.dispose());
      for (const id of ['default', 'host1', apiId]) {
        await expect(accounts.testAccount(id), id).rejects.toMatchObject({ status: 409, message: expect.stringContaining('重新添加账号') });
        expect(accounts.prepareSubagent(id), id).toBeNull();
        expect(accounts.syncSubagentBack(id), id).toBe(false);
      }
      for (const id of ['default', 'host1']) {
        expect(() => accounts.setResetProbe(id, true), id).toThrow('重新添加账号');
        expect(() => accounts.runResetProbe(id), id).toThrow('重新添加账号');
      }
      const listed = (await accounts.listAsync()).list;
      expect(listed.filter(a => a.resetProbe)).toEqual([]);
      await expect(accounts.modelList({ id: apiId })).rejects.toThrow('虚拟机模式下请手动填写模型');
      expect((await accounts.apiGroupModelMap('hostgroup')).options).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
      for (const spy of [resolveClaude, spawnTest, fetchUsage, fetchCliModels, vmTestAccount]) expect(spy).not.toHaveBeenCalled();
    });

    it('AccountService 对独立 Claude 账号采不到额度时不写 quotaFailed、不进退避且不调 balance', async () => {
      const stateFile = path.join(tmp, 'cosyee', 'state.json');
      const store = new StateStore(stateFile);
      cleanup.push(() => store.closeAccounts());
      await store.load();

      const accounts = new Accounts({
        store,
        isolated: true,
        running: () => 0,
        stop: async () => {},
        onChanged: () => {},
      });
      cleanup.push(() => accounts.dispose());
      const isoId = accounts.createPending({ label: 'VM Svc' });
      const isoDir = accounts.dirFor(isoId)!;
      fs.writeFileSync(path.join(isoDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'iso-tok' } }));
      fs.writeFileSync(path.join(isoDir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'u-svc', displayName: 'SvcUser' } }));
      const rec = store.accountDb.get({ family: 'claude', id: isoId })!;
      store.accountDb.write([
        { op: 'observe', key: { family: 'claude', id: isoId }, generation: rec.generation, value: { at: Date.now(), login: { status: 'loggedIn' } } },
      ]);

      const usageSpy = vi.fn(async () => null);
      const balanceSpy = vi.fn(async () => null);
      const scheduler = new Scheduler();
      const emptySource = {
        supportsSnapshotRefresh: () => false,
        refreshSnapshot: async () => false,
        isLoggingIn: () => false,
      };
      const families = (): AccountFamilyStates => ({
        claude: { installed: true, duplicates: 0, login: null },
        agy: { installed: false, duplicates: 0, login: null },
        codex: { installed: false, duplicates: 0, login: null },
        codebuddy: { installed: false, duplicates: 0, login: null, localImport: { available: false, nickname: null, added: false } },
        dsh: { installed: false, duplicates: 0, login: null },
        pi: { installed: false, duplicates: 0, login: null },
      });

      const svc = new AccountService({
        db: store.accountDb,
        scheduler,
        broadcast: () => {},
        running: () => 0,
        occupied: () => false,
        families,
        sources: {
          claude: {
            isLoggingIn: () => false,
            observeStatus: async () => true,
          },
          agy: emptySource,
          codex: emptySource,
          codebuddy: emptySource,
          dsh: emptySource,
          pi: emptySource,
        },
        usage: usageSpy,
        balance: balanceSpy,
        record: () => {},
        cleanupKiro: async () => 'clean',
      });
      cleanup.push(() => svc.stop());

      // 手动触发 usage：传入 manual=true，返回 null 且不写 quotaFailed
      expect(await svc.usage(isoId)).toBeNull();
      expect(usageSpy).toHaveBeenCalledWith(isoId, isoDir, expect.any(AbortSignal), true);
      expect(balanceSpy).not.toHaveBeenCalled();
      const row = store.accountDb.get({ family: 'claude', id: isoId });
      expect(row?.observation?.quota.status).not.toBe('failed');
    });

    it('AccountService.onClaudeAccountsChanged 只在增删/登录态/启停变化时触发，额度采样与改名不触发', async () => {
      const stateFile = path.join(tmp, 'cosyee', 'state.json');
      const store = new StateStore(stateFile);
      cleanup.push(() => store.closeAccounts());
      await store.load();

      const accounts = new Accounts({
        store,
        isolated: true,
        running: () => 0,
        stop: async () => {},
        onChanged: () => {},
      });
      cleanup.push(() => accounts.dispose());

      const scheduler = new Scheduler();
      const emptySource = {
        supportsSnapshotRefresh: () => false,
        refreshSnapshot: async () => false,
        isLoggingIn: () => false,
      };
      const families = (): AccountFamilyStates => ({
        claude: { installed: true, duplicates: 0, login: null },
        agy: { installed: false, duplicates: 0, login: null },
        codex: { installed: false, duplicates: 0, login: null },
        codebuddy: { installed: false, duplicates: 0, login: null, localImport: { available: false, nickname: null, added: false } },
        dsh: { installed: false, duplicates: 0, login: null },
        pi: { installed: false, duplicates: 0, login: null },
      });

      const onClaudeAccountsChanged = vi.fn();
      const svc = new AccountService({
        db: store.accountDb,
        scheduler,
        broadcast: () => {},
        onClaudeAccountsChanged,
        running: () => 0,
        occupied: () => false,
        families,
        sources: {
          claude: { isLoggingIn: () => false, observeStatus: async () => true },
          agy: emptySource, codex: emptySource, codebuddy: emptySource, dsh: emptySource, pi: emptySource,
        },
        usage: async () => null,
        balance: async () => null,
        record: () => {},
        cleanupKiro: async () => 'clean',
      });
      cleanup.push(() => svc.stop());
      expect(onClaudeAccountsChanged).not.toHaveBeenCalled();

      // 1. 新增 Claude 账号 → 触发
      const id = accounts.createPending({ label: '新账号' });
      expect(onClaudeAccountsChanged).toHaveBeenCalledTimes(1);

      // 2. 登录成功 → 触发
      const rec1 = store.accountDb.get({ family: 'claude', id })!;
      store.accountDb.write([
        { op: 'observe', key: { family: 'claude', id }, generation: rec1.generation, value: { at: Date.now(), login: { status: 'loggedIn' } } },
      ]);
      expect(onClaudeAccountsChanged).toHaveBeenCalledTimes(2);

      // 3. 高频额度采样（login 不变）与改名 → 不触发
      store.accountDb.write([
        { op: 'observe', key: { family: 'claude', id }, generation: rec1.generation, value: { at: Date.now(), quota: { kind: 'claude', info: { at: Date.now(), limits: [{ kind: 'session', percent: 10, severity: 'normal', resetsAt: null }] } } } },
      ]);
      store.accountDb.write([
        { op: 'observe', key: { family: 'claude', id }, generation: rec1.generation, value: { at: Date.now(), quotaFailed: true } },
      ]);
      accounts.setLabel(id, '改个名字');
      expect(onClaudeAccountsChanged).toHaveBeenCalledTimes(2);

      // 4. 停用 → 触发
      store.setAccountDisabled('claude', id, true);
      expect(onClaudeAccountsChanged).toHaveBeenCalledTimes(3);

      // 5. 启用 → 触发
      store.setAccountDisabled('claude', id, false);
      expect(onClaudeAccountsChanged).toHaveBeenCalledTimes(4);

      // 6. 登录失效 → 触发
      const rec2 = store.accountDb.get({ family: 'claude', id })!;
      store.accountDb.write([
        { op: 'observe', key: { family: 'claude', id }, generation: rec2.generation, value: { at: Date.now(), login: { status: 'loggedOut' } } },
      ]);
      expect(onClaudeAccountsChanged).toHaveBeenCalledTimes(5);

      // 7. 删除 → 触发
      await accounts.remove(id);
      expect(onClaudeAccountsChanged).toHaveBeenCalledTimes(6);
    });
  });
});
