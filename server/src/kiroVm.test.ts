// 虚拟机 Kiro 账号：独立目录、先登记再登录、失败恢复原登录。
import childProcess, { type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { kiroLoginOutput, kiroLoginStatusOutput } from './accountProbeOutput.js';
import { API_FILE, isVmKiro, KIRO_DB_FILE, readApiConfig, vmKiroLoggedIn, writeApiConfig } from './accounts/api-config.js';
import { Accounts } from './accounts/index.js';
import { isolatedAccountsRoot } from './accounts/isolated.js';
import { KirocliAccountSource } from './accounts/kirocli-env.js';
import { claudeEnv } from './claude/bin.js';
import { AccountSites } from './engine/adapters/claude/accounts.js';
import { fault } from './engine/contract.js';
import { KiroService } from './kiro/index.js';
import { parseDevicePrompt, parseWhoami } from './kiro/vmLogin.js';
import { setActiveConfigDir } from './paths.js';
import { StateStore } from './workspaces.js';

const REAL_URL = 'https://app.kiro.dev/device?user_code=WXYZ-1234';
const PUBLIC_URL = '/api/login-page/abc';
const PROMPT = `\u001b[1mOpen this URL:\u001b[0m ${REAL_URL}\nCode: WXYZ-1234\n`;
const NETWORK = '账号已添加，还没有登录。请到「虚拟机与网络」给它选择网络，再点重新登录';

let tmp: string;
const cleanup: Array<() => void | Promise<void>> = [];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-kiro-vm-'));
  for (const [k, v] of Object.entries({
    HOME: 'home', USERPROFILE: 'home', COSYEE_HOME: 'cosyee', CLAUDE_CONFIG_DIR: 'base-claude',
    COSYEE_ACCOUNTS_DIR: 'local-accounts', COSYEE_KIROCLI_DIR: 'kirocli',
  })) vi.stubEnv(k, path.join(tmp, v));
  setActiveConfigDir(null);
});
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  setActiveConfigDir(null);
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

class FakeProc extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  finish!: (code: number | null) => void;
  exited = new Promise<{ code: number | null; signal: null }>(r => { this.finish = code => r({ code, signal: null }); });
  stop = vi.fn(async () => { this.finish(null); });
  constructor(readonly args: string[]) { super(); }
  get driver() { return { child: this as unknown as ChildProcess, pid: 1, exited: this.exited, stop: this.stop }; }
}

interface Opts { isolated?: boolean; ready?: boolean; startError?: Error; startTimeoutMs?: number; loginTimeoutMs?: number; running?: number; placeOf?: (id: string) => 'host' | 'vm' | null }

async function harness(o: Opts = {}) {
  const { ready = true } = o;
  const store = new StateStore(path.join(tmp, 'cosyee', 'state.json'));
  cleanup.push(() => store.closeAccounts());
  await store.load();
  const vmTestKiro = vi.fn(async () => ({ ok: true, model: 'auto', ms: 1 }));
  const accounts = new Accounts({ store, running: () => 0, processes: () => 0, stop: async () => {}, onChanged: () => {}, vmTestKiro });
  cleanup.push(() => accounts.dispose());
  const procs: FakeProc[] = [];
  const pages: Array<() => string | null> = [];
  const end = vi.fn(async () => {});
  const start = vi.fn(async (_id: string, _signal: AbortSignal, args: string[]) => {
    if (o.startError) throw o.startError;
    const p = new FakeProc(args);
    procs.push(p);
    // 除登录外的命令默认立即成功
    if (args[0] === 'settings') p.finish(0);
    return p.driver;
  });
  const request = vi.fn(async () => { throw new Error('不该发请求'); });
  const row = (id: string) => store.accountDb.get({ family: 'claude', id });
  const service = new KiroService({
    accounts: {
      accountDb: store.accountDb, loginCommitted: vi.fn(),
      listKiroAccounts: () => accounts.listKiroAccounts(),
      allocateNewDir: () => accounts.allocateKiroDir(),
      existingKiroDir: id => accounts.existingKiroDir(id),
      generation: id => row(id)?.generation,
      kiroEmailTaken: (email, except) => accounts.kiroEmailTaken(email, except),
      running: () => o.running ?? 0,
      placeOf: o.placeOf,
      stopAccountProcesses: async () => {},
      commitNew: (id, dir, label, models) => accounts.commitNewKiro(id, dir, label, models),
      commitRelogin: (id, label, models, generation) => accounts.commitReloginKiro(id, label, models, generation),
      discardDir: dir => accounts.discardKiroDir(dir),
    },
    engine: { fetch: request as never, rootDir: () => path.join(tmp, 'kiro-rs') } as never,
    proxy: { fetch: request as never },
    login: { fetch: request as never } as never,
    vm: {
      ready: () => ready, start, createPending: (m, l) => accounts.createPendingKiro(m, l),
      page: l => { pages.push(l.page); return { url: PUBLIC_URL, end }; },
      startTimeoutMs: o.startTimeoutMs, loginTimeoutMs: o.loginTimeoutMs,
    },
  });
  cleanup.push(async () => { service['vmLogin']!.dispose(); await service['vmLogin']!.waitForLogin(); await service.dispose(); });
  const add = (label = '工作', login?: string) => {
    const id = accounts.createPendingKiro('google', label);
    const dir = accounts.existingKiroDir(id);
    if (login) {
      fs.writeFileSync(path.join(dir, KIRO_DB_FILE), login);
      fs.writeFileSync(path.join(dir, KIRO_DB_FILE + '-wal'), login + '-wal');
      writeApiConfig(dir, { ...readApiConfig(dir)!, kiro: { method: 'google', cli: true, loggedIn: true, email: login + '@x.io' } });
      accounts.commitReloginKiro(id);
    }
    return { id, dir };
  };
  /** 走到登录页已打开 */
  const open = async (id: string, method = 'google') => {
    const login = service.startLogin({ accountId: id, method });
    await vi.waitFor(() => expect(procs.at(-1)?.args[0]).toBe('login'), { interval: 5 });
    const proc = procs.at(-1)!;
    proc.stdout.write(PROMPT);
    await vi.waitFor(() => expect(service.getLogin(login.loginId).status).toBe('waiting'), { interval: 5 });
    return { login, proc };
  };
  const whoami = async (code: number, out: string) => {
    await vi.waitFor(() => expect(procs.at(-1)!.args[0]).toBe('whoami'), { interval: 5 });
    procs.at(-1)!.stdout.write(out);
    await new Promise(r => setImmediate(r));
    procs.at(-1)!.finish(code);
  };
  const settled = () => service['vmLogin']!.waitForLogin();
  return { store, accounts, service, procs, pages, end, start, request, vmTestKiro, row, add, open, whoami, settled };
}

const dbFiles = (dir: string) => fs.readdirSync(dir).filter(n => n.startsWith(KIRO_DB_FILE)).sort();
const keepsOld = (dir: string, mark = 'old') => {
  expect(dbFiles(dir)).toEqual([KIRO_DB_FILE, KIRO_DB_FILE + '-wal']);
  expect(fs.readFileSync(path.join(dir, KIRO_DB_FILE), 'utf8')).toBe(mark);
  expect(fs.readFileSync(path.join(dir, KIRO_DB_FILE + '-wal'), 'utf8')).toBe(mark + '-wal');
};

describe('输出解析', () => {
  it('登录地址只认完整一行，whoami 只在有身份时算已登录', () => {
    expect(parseDevicePrompt(PROMPT)).toEqual({ url: REAL_URL, code: 'WXYZ-1234' });
    expect(parseDevicePrompt('Open this URL: https://app.kiro.dev/dev')).toEqual({ url: null, code: null });
    expect(parseDevicePrompt('Open this URL: http://app.kiro.dev/x\n').url).toBeNull();
    for (const bad of ['', 'error', '{"account":null}', '{}', '{"a":']) expect(parseWhoami(bad)).toBeNull();
    expect(parseWhoami('{"account":{"email":"a@x.io"}}')).toEqual({ email: 'a@x.io' });
    expect(parseWhoami('{"accountType":"Social","email":"b@x.io"}')).toEqual({ email: 'b@x.io' });
    expect(parseWhoami('{"account":{"type":"idc"}}')).toEqual({ email: null });
  });
});

describe('虚拟机里的登录', () => {
  it('新账号只登记独立目录，提示能原样显示，不启动任何进程', async () => {
    const h = await harness();
    const login = h.service.startLogin({ place: 'vm', method: 'google', label: '工作' });
    expect(kiroLoginOutput(login)).toMatchObject({ status: 'failed', url: null, error: NETWORK });
    const dir = h.row(login.accountId!)!.dir!;
    expect(path.dirname(dir)).toBe(isolatedAccountsRoot('kirocli'));
    expect(readApiConfig(dir)).toMatchObject({ apiKey: '', kiro: { method: 'google', cli: true } });
    expect(h.accounts.list().list.find(a => a.id === login.accountId)).toMatchObject({ label: '工作', loggedIn: false, kiro: { vm: true } });
    expect(h.start).not.toHaveBeenCalled();
  });

  it('不支持的方式、没选网络、本机账号和正在使用的账号都直接拒绝', async () => {
    const h = await harness({ ready: false });
    const { id, dir } = h.add('a', 'old');
    for (const method of ['kiroIde', 'kiroCli', 'apiKey']) {
      expect(() => h.service.startLogin({ accountId: id, method })).toThrow(/这个账号在虚拟机里运行.*请选择网页登录方式/);
    }
    expect(() => h.service.startLogin({ accountId: id, method: 'x' })).toThrow();
    expect(() => h.service.startLogin({ accountId: id, method: 'google' })).toThrow(/选择网络/);
    expect(() => h.service.submitLoginCallback('x', 'y')).toThrow(/登录已结束/);
    expect(h.start).not.toHaveBeenCalled();
    keepsOld(dir);
  });

  it('有会话在执行时拒绝重新登录', async () => {
    const h = await harness({ running: 2 });
    const { id, dir } = h.add('a', 'old');
    expect(() => h.service.startLogin({ accountId: id, method: 'google' })).toThrow('2 个会话正在执行');
    keepsOld(dir);
  });

  it('登录成功：参数正确，真实地址只给虚拟机浏览器，登录编号能过接口规则', async () => {
    const h = await harness();
    const { id, dir } = h.add('工作', 'old');
    const before = h.row(id)!.generation;
    const { login, proc } = await h.open(id);
    expect(login.loginId).toMatch(/^[a-z0-9]{1,32}$/);
    expect(h.procs.map(p => p.args)).toEqual([
      ['settings', 'telemetry.enabled', 'false'], ['login', '--social', 'google', '--use-device-flow']]);
    const seen = kiroLoginOutput(h.service.getLogin(login.loginId));
    expect(seen).toMatchObject({ url: PUBLIC_URL, userCode: 'WXYZ-1234' });
    expect(JSON.stringify([seen, h.service.loginStatus(), h.service.status(), h.accounts.list()])).not.toContain('kiro.dev');
    expect(h.pages[0]!()).toBe(REAL_URL);
    expect(h.accounts.list().list.find(a => a.id === id)?.loggedIn).toBe(false);

    fs.writeFileSync(path.join(dir, KIRO_DB_FILE), 'new');
    proc.finish(0);
    await h.whoami(0, '{"account":{"email":"n@x.io"}}');
    await h.settled();
    expect(h.service.getLogin(login.loginId)).toMatchObject({ status: 'done', url: null, error: null });
    expect(dbFiles(dir)).toEqual([KIRO_DB_FILE]);
    expect(readApiConfig(dir)?.kiro).toEqual({ method: 'google', cli: true, loggedIn: true, email: 'n@x.io' });
    expect(h.row(id)!.generation).toBe(before + 1);
    expect(h.row(id)!.observation?.login.status).toBe('loggedIn');
    expect(h.accounts.list().list.find(a => a.id === id)).toMatchObject({ loggedIn: true, kiro: { vm: true, email: 'n@x.io' } });
    expect(h.end).toHaveBeenCalledTimes(1);
    expect(h.request).not.toHaveBeenCalled();
  });

  it('企业登录和 Builder ID 用各自的参数，不合法的地址不启动', async () => {
    const h = await harness();
    const { id } = h.add();
    expect(() => h.service.startLogin({ accountId: id, method: 'idc', startUrl: 'https://evil.example.invalid' })).toThrow(/Start URL/);
    expect(h.start).not.toHaveBeenCalled();
    const run = async (opts: object) => {
      const login = h.service.startLogin({ accountId: id, ...opts } as never);
      await vi.waitFor(() => expect(h.procs.at(-1)?.args[0]).toBe('login'), { interval: 5 });
      const { args } = h.procs.at(-1)!;
      h.service.cancelLogin(login.loginId);
      await h.settled();
      return args.join(' ');
    };
    expect(await run({ method: 'idc', startUrl: 'https://acme.awsapps.com/start', region: 'eu-west-1' }))
      .toMatch(/^login --license pro --identity-provider https:\/\/acme\.awsapps\.com\/start\/? --region eu-west-1 --use-device-flow$/);
    h.procs.length = 0;
    expect(await run({ method: 'builderId' })).toBe('login --license free --use-device-flow');
  });

  type H = Awaited<ReturnType<typeof harness>>;
  it.each<[string, Opts, (h: H, id: string) => void | Promise<void>, string]>([
    ['取消', {}, (h, id) => h.service.cancelLogin(id), '已取消'],
    ['超时', { loginTimeoutMs: 80 }, () => {}, '登录超时'],
    ['命令失败', {}, h => h.procs.at(-1)!.finish(1), 'Kiro 登录没有完成，请重新登录'],
    ['核实不到身份', {}, h => { h.procs.at(-1)!.finish(0); return h.whoami(1, '{"account":null}'); }, 'Kiro 登录没有完成，请重新登录'],
  ])('%s后恢复原登录，并能再次登录', async (_, o, act, error) => {
    const h = await harness(o);
    const { id, dir } = h.add('a', 'old');
    const config = fs.readFileSync(path.join(dir, API_FILE), 'utf8');
    const { login } = await h.open(id);
    expect(dbFiles(dir).every(n => n.endsWith('.cosyee-relogin'))).toBe(true);
    fs.writeFileSync(path.join(dir, KIRO_DB_FILE), 'half');
    await act(h, login.loginId);
    await h.settled();
    expect(kiroLoginOutput(h.service.getLogin(login.loginId))).toMatchObject({ status: 'failed', url: null, error });
    keepsOld(dir);
    expect(fs.readFileSync(path.join(dir, API_FILE), 'utf8')).toBe(config);
    expect(h.accounts.list().list.find(a => a.id === id)?.loggedIn).toBe(true);
    expect(h.end).toHaveBeenCalledTimes(1);
    expect(h.service.startLogin({ accountId: id, method: 'google' }).status).toBe('starting');
  });

  it.each([
    [fault('ACCOUNT_UNAVAILABLE', '网络没有启动'), '网络没有启动'],
    [new Error(`spawn ${REAL_URL}`), '无法在虚拟机里登录 Kiro'],
  ])('启动失败时恢复原登录，内部错误不外露', async (startError, error) => {
    const h = await harness({ startError });
    const { id, dir } = h.add('a', 'old');
    const login = h.service.startLogin({ accountId: id, method: 'google' });
    await h.settled();
    expect(h.service.getLogin(login.loginId)).toMatchObject({ status: 'failed', error });
    keepsOld(dir);
  });

  it('首次登录失败不留下半成品；同邮箱的另一个虚拟机账号算重复', async () => {
    const h = await harness();
    h.add('a', 'old');
    const { id, dir } = h.add('b');
    const { login, proc } = await h.open(id);
    fs.writeFileSync(path.join(dir, KIRO_DB_FILE), 'new');
    proc.finish(0);
    await h.whoami(0, '{"account":{"email":"OLD@x.io"}}');
    await h.settled();
    expect(kiroLoginOutput(h.service.getLogin(login.loginId))).toMatchObject({ status: 'failed', error: '这个账号已经添加过了' });
    expect(dbFiles(dir)).toEqual([]);
    expect(readApiConfig(dir)?.kiro).not.toHaveProperty('loggedIn');
  });

  it('服务在登录任何一步退出，下次启动都换回原登录', async () => {
    const h = await harness();
    const stash = '.cosyee-relogin';
    const cases: Array<(f: (n: string) => string) => void> = [
      // 只移开了附属文件
      f => fs.renameSync(f('-wal'), f('-wal' + stash)),
      // 全部移开，还没写新登录
      f => { fs.renameSync(f('-wal'), f('-wal' + stash)); fs.renameSync(f(''), f(stash)); },
      // 新登录写了一半
      f => { fs.renameSync(f('-wal'), f('-wal' + stash)); fs.renameSync(f(''), f(stash)); fs.writeFileSync(f(''), 'new'); fs.writeFileSync(f('-wal'), 'new'); fs.writeFileSync(f('-shm'), 'new'); },
      // 上次还原到一半
      f => { fs.renameSync(f(''), f(stash)); },
    ];
    for (const [i, make] of cases.entries()) {
      const { dir } = h.add('n' + i, 'old' + i);
      make(n => path.join(dir, KIRO_DB_FILE + n));
      h.service.init();
      keepsOld(dir, 'old' + i);
    }
    expect(h.start).not.toHaveBeenCalled();
  });
});

describe('本机 kiro.rs 与虚拟机账号隔离', () => {
  it('没有账号时不自动安装或启动，仍能手动管理服务', async () => {
    const { service } = await harness();
    const build = vi.spyOn(service.engine, 'startBuild');
    const start = vi.spyOn(service.proxy, 'start').mockResolvedValue();
    const stop = vi.spyOn(service.proxy, 'stop').mockResolvedValue();
    service.init();
    service.engine.maybeAutoInstall();
    expect(build).not.toHaveBeenCalled();
    vi.spyOn(service.engine, 'binaryPath').mockReturnValue('kiro-rs');
    service.init();
    expect(start).not.toHaveBeenCalled();
    await service.startService();
    await service.restartService(false);
    await service.stopService(false);
    expect(start).toHaveBeenCalledTimes(2);
    expect(stop).toHaveBeenCalledTimes(2);
    expect(service.engine.isEnabled()).toBe(false);
  });

  it('只有虚拟机账号时不自动安装或启动本机服务，余额和模型不代发请求', async () => {
    const h = await harness();
    const { id, dir } = h.add('a', 'old');
    const spawn = vi.spyOn(childProcess, 'spawn').mockImplementation(() => { throw new Error('不该启动进程'); });
    syncBuiltinESMExports();
    const fetch = vi.fn(async () => { throw new Error('不该发请求'); });
    vi.stubGlobal('fetch', fetch);
    h.service.init();
    const { service } = h;
    await expect(service.balance(id)).rejects.toMatchObject({ status: 409 });
    await service.refreshModels(id).catch(() => {});
    service.engine.maybeAutoInstall();
    expect(kiroLoginStatusOutput(service.loginStatus('vm'), null)).toMatchObject({ vm: true, installed: true, imports: { kiroIde: false, kiroCli: false } });
    expect(await service.cleanupRemoved(id, dir, () => {})).toBe('clean');
    expect(spawn).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(h.request).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(tmp, 'kiro-rs'))).toBe(false);
  });

  it('没选位置或位置与目录不符时不能重新登录', async () => {
    let place: 'host' | null = null;
    const h = await harness({ placeOf: () => place });
    const { id, dir } = h.add('a', 'old');
    const login = () => h.service.startLogin({ accountId: id, method: 'google' });
    expect(login).toThrow('请先选择运行位置');
    expect(h.service.reloginProblem(id)).toBe('请先选择运行位置');
    place = 'host';
    expect(login).toThrow('账号目录与运行位置不符');
    expect(h.start).not.toHaveBeenCalled();
    keepsOld(dir);
  });

  it('没选位置的本机目录账号不算本机账号，选了才自动安装', async () => {
    let place: 'host' | null = null;
    const { service, accounts } = await harness({ placeOf: () => place });
    vi.spyOn(accounts, 'listKiroAccounts').mockReturnValue([{ id: 'aaaa1111', dir: path.join(tmp, 'local-accounts', 'aaaa1111'), label: 'A' }]);
    const build = vi.spyOn(service.engine, 'startBuild').mockImplementation(() => { throw new Error('不真的下载'); });
    service.init();
    expect(service.serviceStatus().accounts).toBe(0);
    expect(build).not.toHaveBeenCalled();
    place = 'host';
    service.init();
    expect(service.serviceStatus().accounts).toBe(1);
    expect(build).toHaveBeenCalledOnce();
  });

  it('连通性测试走虚拟机，没登录时不测', async () => {
    const h = await harness();
    const { id } = h.add('a', 'old');
    expect(await h.accounts.testAccount(id)).toMatchObject({ ok: true });
    expect(h.vmTestKiro).toHaveBeenCalledWith(id, expect.any(Number), undefined);
    await expect(h.accounts.testAccount(h.add('b').id)).rejects.toThrow('还没有登录');
    expect(h.vmTestKiro).toHaveBeenCalledTimes(1);
  });
});

describe('本机和虚拟机账号的登录互不通用', () => {
  const source = (isolated: boolean, dir: string) => new KirocliAccountSource({
    placeOf: () => isolated ? 'vm' : 'host', listKiroAccounts: () => [{ id: 'aaaa1111', dir, label: 'A' }], credentialState: () => 'ok' });

  it('账号来源按模式和目录判断，登录状态看文件', async () => {
    const h = await harness();
    const { dir } = h.add('a', 'old');
    expect(source(true, dir).accountFor('aaaa1111')).toMatchObject({ dir: path.resolve(dir) });
    expect(source(false, dir).check('aaaa1111')).toEqual({ usable: false, reason: '这个账号只能在虚拟机里使用' });
    fs.rmSync(path.join(dir, KIRO_DB_FILE));
    expect(vmKiroLoggedIn(dir, readApiConfig(dir)!.kiro)).toBe(false);
    expect(source(true, dir).check('aaaa1111')).toEqual({ usable: false, reason: '还没有登录' });

    const host = path.join(tmp, 'local-accounts', 'bbbb2222');
    fs.mkdirSync(host, { recursive: true });
    writeApiConfig(host, { baseUrl: 'http://127.0.0.1:1', apiKey: 'k', authType: 'apiKey', kiro: { method: 'google', credentialId: 1, keyId: 2 } });
    expect(isVmKiro(readApiConfig(host)!.kiro!)).toBe(false);
    expect(source(false, host).check('aaaa1111').usable).toBe(true);
    expect(source(true, host).check('aaaa1111')).toEqual({ usable: false, reason: '请重新添加账号，在虚拟机里登录' });
  });

  it('不能用于 Claude 会话，本机环境变量也不接受独立目录', async () => {
    const h = await harness();
    const { id, dir } = h.add('a', 'old');
    const sites = new AccountSites({ accounts: h.accounts } as never);
    expect((await sites.list()).map(a => a.ref.accountId)).not.toContain(id);
    expect(() => claudeEnv(dir)).toThrow();
    expect(h.accounts.validateTarget(id)).toMatchObject({ ok: false, error: '这个账号只能用于 Kiro' });
    expect(() => h.accounts.setDefaultAccount(id)).toThrow();
  });

  it('没有客户端 Key 的配置只有虚拟机账号能读', () => {
    const dir = path.join(tmp, 'x');
    fs.mkdirSync(dir);
    const read = (j: object) => { fs.writeFileSync(path.join(dir, API_FILE), JSON.stringify(j)); return readApiConfig(dir); };
    expect(read({ apiKey: '', kiro: { method: 'google', cli: true } })?.kiro).toEqual({ method: 'google', cli: true });
    expect(read({ apiKey: '' })).toBeNull();
    expect(read({ apiKey: '', kiro: { method: 'google', credentialId: 1, keyId: 1 } })).toBeNull();
  });
});
