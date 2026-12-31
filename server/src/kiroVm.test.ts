// 虚拟机 Kiro 账号：独立目录、已有账号重登、失败恢复原登录。
import { fileAccountSites } from './engine/host/claudeAccounts.js';
import { isolatedAccountsRoot } from './accounts/isolated.js';
import type { AdapterLoginContext } from './accounts/types.js';
import childProcess, { type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_FILE, isVmKiro, KIRO_DB_FILE, readApiConfig, vmKiroLoggedIn, writeApiConfig } from './accounts/api-config.js';
import { Accounts } from './accounts/index.js';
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

interface Opts { isolated?: boolean; startError?: Error; running?: number; placeOf?: (id: string) => 'host' | 'vm' | null }

async function harness(o: Opts = {}) {
  const store = new StateStore(path.join(tmp, 'cosyee', 'state.json'));
  cleanup.push(() => store.closeAccounts());
  await store.load();
  const vmTestKiro = vi.fn(async () => ({ ok: true, model: 'auto', ms: 1 }));
  let kiro: KiroService | undefined;
  const accounts = new Accounts({ store, running: () => 0, processes: () => 0, stop: async () => {}, onChanged: () => {}, vmTestKiro,
    kiroLoggingIn: id => kiro?.isLoggingIn(id) ?? false });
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
      existingKiroDir: id => accounts.existingKiroDir(id),
      generation: id => row(id)?.generation,
      running: () => o.running ?? 0,
      placeOf: o.placeOf,
      stopAccountProcesses: async () => {},
    },
    engine: { fetch: request as never, rootDir: () => path.join(tmp, 'kiro-rs') } as never,
    proxy: { fetch: request as never },
    login: { fetch: request as never } as never,
    vm: {
      start,
      page: l => { expect(l.flowId).toBe('kiro-flow'); pages.push(l.page); return { url: PUBLIC_URL, end }; },
    },
  });
  kiro = service;
  let pending: Promise<unknown> = Promise.resolve();
  cleanup.push(async () => { await service.dispose(); await pending; });
  const add = (label = '工作', login?: string) => {
    const id = `existing${store.accountDb.revision}`;
    const dir = path.join(isolatedAccountsRoot('kirocli'), id);
    fs.mkdirSync(dir, { recursive: true });
    writeApiConfig(dir, { baseUrl: '', apiKey: '', authType: 'apiKey', kiro: { method: 'google', cli: true } });
    accounts.commitNewKiro(id, dir, label, undefined, undefined, 'vm');
    if (login) {
      fs.writeFileSync(path.join(dir, KIRO_DB_FILE), login);
      fs.writeFileSync(path.join(dir, KIRO_DB_FILE + '-wal'), login + '-wal');
      writeApiConfig(dir, { ...readApiConfig(dir)!, kiro: { method: 'google', cli: true, loggedIn: true, email: login + '@x.io' } });
      const key = { family: 'claude', id } as const;
      store.accountDb.write([
        { op: 'api', key, config: { ...row(id)!.api!, kiroEmail: login + '@x.io' } },
        { op: 'observe', key, generation: 2, value: { at: Date.now(), login: { status: 'loggedIn' } } },
      ]);
    }
    return { id, dir };
  };
  const begin = async (id: string, method = 'google', extra?: Record<string, unknown>, onWaiting: AdapterLoginContext['onWaiting'] = () => {}) => {
    const handle = await service.beginAccountLogin({ flowId: 'kiro-flow', kind: 'kiro', mode: 'relogin', accountId: id,
      dir: row(id)!.dir!, route: { place: 'vm', via: 'direct' }, method, extra, signal: new AbortController().signal, onWaiting });
    pending = handle.done.catch(() => {});
    return handle;
  };
  const open = async (id: string, method = 'google') => {
    const waiting = vi.fn<AdapterLoginContext['onWaiting']>();
    const handle = await begin(id, method, undefined, waiting);
    await vi.waitFor(() => expect(procs.at(-1)?.args[0]).toBe('login'), { interval: 5 });
    const proc = procs.at(-1)!;
    proc.stdout.write(PROMPT);
    await vi.waitFor(() => expect(waiting).toHaveBeenCalled(), { interval: 5 });
    return { seen: waiting.mock.calls.at(-1)![0], proc, handle };
  };
  const whoami = async (code: number, out: string) => {
    await vi.waitFor(() => expect(procs.at(-1)!.args[0]).toBe('whoami'), { interval: 5 });
    procs.at(-1)!.stdout.write(out);
    await new Promise(r => setImmediate(r));
    procs.at(-1)!.finish(code);
  };
  const settled = () => pending;
  return { begin, store, accounts, service, procs, pages, end, start, request, vmTestKiro, row, add, open, whoami, settled };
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
  it('不支持的方式直接拒绝', async () => {
    const h = await harness();
    const { id, dir } = h.add('a', 'old');
    for (const method of ['kiroIde', 'kiroCli', 'apiKey']) {
      await expect(h.begin(id, method)).rejects.toThrow(/这个账号在虚拟机里运行.*请选择网页登录方式/);
    }
    await expect(h.begin(id, 'x')).rejects.toThrow();
    expect(h.start).not.toHaveBeenCalled();
    keepsOld(dir);
  });

  it('有会话在执行时拒绝重新登录', async () => {
    const h = await harness({ running: 2 });
    const { id, dir } = h.add('a', 'old');
    await expect(h.begin(id)).rejects.toThrow('2 个会话正在执行');
    keepsOld(dir);
  });

  it('取消必须等进程退出，恢复原凭据前仍独占账号', async () => {
    const h = await harness();
    const { id, dir } = h.add('工作', 'old');
    const { handle, proc } = await h.open(id);
    proc.stop.mockImplementationOnce(async () => {});
    fs.writeFileSync(path.join(dir, KIRO_DB_FILE), 'partial');
    let ended = false;
    const pending = Promise.resolve(handle.cancel()).then(() => { ended = true; });
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(proc.stop).toHaveBeenCalledOnce();
      expect(ended).toBe(false);
      expect(h.service.isLoggingIn(id)).toBe(true);
      expect(fs.readFileSync(path.join(dir, KIRO_DB_FILE), 'utf8')).toBe('partial');
      await expect(h.begin(id)).rejects.toMatchObject({ code: 'CONFLICT' });
    } finally {
      proc.finish(null);
      await pending;
    }
    await expect(handle.done).rejects.toThrow('已取消');
    keepsOld(dir);
    expect(h.service.isLoggingIn(id)).toBe(false);
  });

  it('登录成功：参数正确，真实地址只给虚拟机浏览器，登录页使用门面流程编号', async () => {
    const h = await harness();
    const { id, dir } = h.add('工作', 'old');
    const before = h.row(id)!.generation;
    const { seen, proc, handle } = await h.open(id);
    expect(handle.submitCode).toBeUndefined();
    expect(h.procs.map(p => p.args)).toEqual([
      ['settings', 'telemetry.enabled', 'false'], ['login', '--social', 'google', '--use-device-flow']]);
    expect(seen).toMatchObject({ url: PUBLIC_URL, userCode: 'WXYZ-1234' });
    expect(JSON.stringify([seen, h.service.serviceStatus(), h.accounts.list()])).not.toContain('kiro.dev');
    expect(h.pages[0]!()).toBe(REAL_URL);
    expect(h.accounts.list().list.find(a => a.id === id)).toMatchObject({ loggedIn: false, kiro: { vm: true } });
    expect((await h.accounts.listAsync()).list.find(a => a.id === id)).toMatchObject({ loggedIn: false, kiro: { vm: true } });

    fs.writeFileSync(path.join(dir, KIRO_DB_FILE), 'new');
    proc.finish(0);
    // 门面只允许同身份重登；身份变化由查重流程拒绝。
    await h.whoami(0, '{"account":{"email":"old@x.io"}}');
    const outcome = await handle.done;
    await outcome.swapCredentials!(() => { outcome.commitAccount({ id, dir, place: 'vm', label: '工作', identityHash: outcome.identityHash, replaces: [] }); });
    outcome.afterCommit?.();
    await h.settled();
    expect(h.service.isLoggingIn(id)).toBe(false);
    expect(dbFiles(dir)).toEqual([KIRO_DB_FILE]);
    expect(readApiConfig(dir)?.kiro).toEqual({ method: 'google', cli: true, loggedIn: true, email: 'old@x.io' });
    expect(h.row(id)!.generation).toBe(before + 1);
    expect(h.row(id)!.observation?.login.status).toBe('loggedIn');
    expect(h.accounts.list().list.find(a => a.id === id)).toMatchObject({ loggedIn: true, kiro: { vm: true, email: 'old@x.io' } });
    expect(h.end).toHaveBeenCalledTimes(1);
    expect(h.request).not.toHaveBeenCalled();
  });

  it('企业登录和 Builder ID 用各自的参数，不合法的地址不启动', async () => {
    const h = await harness();
    const { id } = h.add();
    await expect(h.begin(id, 'idc', { startUrl: 'https://evil.example.invalid' })).rejects.toThrow(/Start URL/);
    expect(h.start).not.toHaveBeenCalled();
    const run = async (opts: object) => {
      const handle = await h.begin(id, (opts as { method: string }).method, { ...opts });
      await vi.waitFor(() => expect(h.procs.at(-1)?.args[0]).toBe('login'), { interval: 5 });
      const { args } = h.procs.at(-1)!;
      await handle.cancel();
      await h.settled();
      return args.join(' ');
    };
    expect(await run({ method: 'idc', startUrl: 'https://acme.awsapps.com/start', region: 'eu-west-1' }))
      .toMatch(/^login --license pro --identity-provider https:\/\/acme\.awsapps\.com\/start\/? --region eu-west-1 --use-device-flow$/);
    h.procs.length = 0;
    expect(await run({ method: 'builderId' })).toBe('login --license free --use-device-flow');
  });

  type H = Awaited<ReturnType<typeof harness>>;
  it.each<[string, Opts, (h: H, handle: Awaited<ReturnType<H['begin']>>) => void | Promise<void>, string]>([
    ['取消', {}, (_, handle) => handle.cancel(), '已取消'],
    ['命令失败', {}, h => h.procs.at(-1)!.finish(1), 'Kiro 登录没有完成，请重新登录'],
    ['核实不到身份', {}, h => { h.procs.at(-1)!.finish(0); return h.whoami(1, '{"account":null}'); }, 'Kiro 登录没有完成，请重新登录'],
  ])('%s后恢复原登录，并能再次登录', async (_, o, act, error) => {
    const h = await harness(o);
    const { id, dir } = h.add('a', 'old');
    const config = fs.readFileSync(path.join(dir, API_FILE), 'utf8');
    const { handle } = await h.open(id);
    expect(dbFiles(dir).every(n => n.endsWith('.cosyee-relogin'))).toBe(true);
    fs.writeFileSync(path.join(dir, KIRO_DB_FILE), 'half');
    await act(h, handle);
    await h.settled();
    await expect(handle.done).rejects.toThrow(error);
    expect(h.service.isLoggingIn(id)).toBe(false);
    keepsOld(dir);
    expect(fs.readFileSync(path.join(dir, API_FILE), 'utf8')).toBe(config);
    expect(h.accounts.list().list.find(a => a.id === id)?.loggedIn).toBe(true);
    expect(h.end).toHaveBeenCalledTimes(1);
    await (await h.begin(id)).cancel();
  });

  it.each([
    [fault('ACCOUNT_UNAVAILABLE', '网络没有启动'), '网络没有启动'],
    [new Error(`spawn ${REAL_URL}`), '无法在虚拟机里登录 Kiro'],
  ])('启动失败时恢复原登录，内部错误不外露', async (startError, error) => {
    const h = await harness({ startError });
    const { id, dir } = h.add('a', 'old');
    const handle = await h.begin(id);
    await h.settled();
    await expect(handle.done).rejects.toThrow(error);
    keepsOld(dir);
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
  it('运行位置改为本机但目录仍在虚拟机时，两个列表都保留虚拟机标记', async () => {
    const h = await harness();
    const { id } = h.add();
    h.store.accountDb.write([{ op: 'place', key: { family: 'claude', id }, place: 'host' }]);
    expect(h.row(id)).toMatchObject({ place: 'host', directoryPlace: 'vm' });
    expect(h.accounts.list().list.find(a => a.id === id)?.kiro?.vm).toBe(true);
    expect((await h.accounts.listAsync()).list.find(a => a.id === id)?.kiro?.vm).toBe(true);
  });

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
    await expect(service.probeBalance(id, new AbortController().signal, true, dir)).rejects.toMatchObject({ status: 409 });
    await service.refreshModels(id).catch(() => {});
    service.engine.maybeAutoInstall();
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
    await expect(h.begin(id)).rejects.toThrow('请先选择运行位置');
    expect(h.service.reloginProblem(id)).toBe('请先选择运行位置');
    place = 'host';
    await expect(h.begin(id)).rejects.toThrow('账号目录与运行位置不符');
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
    // 宿主遗留的 DB 即便存在也不能再作为运行凭据。
    expect(source(true, dir).accountFor('aaaa1111')).toBeNull();
    expect(source(true, dir).check('aaaa1111')).toEqual({ usable: false, reason: '虚拟机账号需要重新登录' });
    expect(source(false, dir).check('aaaa1111')).toEqual({ usable: false, reason: '这个账号只能在虚拟机里使用' });
    fs.rmSync(path.join(dir, KIRO_DB_FILE));
    expect(vmKiroLoggedIn(dir, readApiConfig(dir)!.kiro)).toBe(false);
    expect(source(true, dir).check('aaaa1111')).toEqual({ usable: false, reason: '虚拟机账号需要重新登录' });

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
    const sites = new AccountSites({ ...fileAccountSites(), accounts: h.accounts } as never);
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
