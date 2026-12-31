// 虚拟机 Kiro 账号：登录参数、旧目录隔离、与本机账号互不通用。
import { fileAccountSites } from './engine/host/claudeAccounts.js';
import { isolatedAccountsRoot } from './accounts/isolated.js';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_FILE, isVmKiro, KIRO_DB_FILE, readApiConfig, vmKiroLoggedIn, writeApiConfig } from './accounts/api-config.js';
import { Accounts } from './accounts/index.js';
import { KirocliAccountSource } from './accounts/kirocli-env.js';
import { claudeEnv } from './claude/bin.js';
import { AccountSites } from './engine/adapters/claude/accounts.js';
import { fault } from './engine/contract.js';
import { KiroService } from './kiro/index.js';
import { loginArgs, parseDevicePrompt, parseWhoami } from './kiro/vmLogin.js';
import { setActiveConfigDir } from './paths.js';
import { StateStore } from './workspaces.js';


const REAL_URL = 'https://app.kiro.dev/device?user_code=WXYZ-1234';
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

interface Opts { placeOf?: (id: string) => 'host' | 'vm' | null }

async function harness(o: Opts = {}) {
  const store = new StateStore(path.join(tmp, 'cosyee', 'state.json'));
  cleanup.push(() => store.closeAccounts());
  await store.load();
  const vmTestKiro = vi.fn(async () => ({ ok: true, model: 'auto', ms: 1 }));
  let kiro: KiroService | undefined;
  const accounts = new Accounts({ store, running: () => 0, processes: () => 0, stop: async () => {}, onChanged: () => {}, vmTestKiro,
    kiroLoggingIn: id => kiro?.isLoggingIn(id) ?? false });
  cleanup.push(() => accounts.dispose());
  const request = vi.fn(async () => { throw new Error('不该发请求'); });
  const row = (id: string) => store.accountDb.get({ family: 'claude', id });
  const service = new KiroService({
    accounts: {
      accountDb: store.accountDb, loginCommitted: vi.fn(),
      listKiroAccounts: () => accounts.listKiroAccounts(),
      existingKiroDir: id => accounts.existingKiroDir(id),
      generation: id => row(id)?.generation,
      running: () => 0,
      placeOf: o.placeOf,
      stopAccountProcesses: async () => {},
    },
    engine: { fetch: request as never, rootDir: () => path.join(tmp, 'kiro-rs') } as never,
    proxy: { fetch: request as never },
    login: { fetch: request as never } as never,
  });
  kiro = service;
  cleanup.push(() => service.dispose());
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
  return { store, accounts, service, request, vmTestKiro, row, add };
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

describe('虚拟机登录参数', () => {
  it('企业登录、Builder ID 和社交登录用各自的参数', () => {
    expect(loginArgs({ method: 'google' }).args.join(' ')).toBe('login --social google --use-device-flow');
    expect(loginArgs({ method: 'builderId' }).args.join(' ')).toBe('login --license free --use-device-flow');
    expect(loginArgs({ method: 'idc', startUrl: 'https://acme.awsapps.com/start', region: 'eu-west-1' }).args.join(' '))
      .toMatch(/^login --license pro --identity-provider https:\/\/acme\.awsapps\.com\/start\/? --region eu-west-1 --use-device-flow$/);
  });

  it('不合法的地址和区域、不支持的方式直接拒绝', () => {
    expect(() => loginArgs({ method: 'idc', startUrl: 'https://evil.example.invalid' })).toThrow(/Start URL/);
    expect(() => loginArgs({ method: 'idc', startUrl: 'https://acme.awsapps.com/start', region: '; rm' })).toThrow(/region/);
    for (const method of ['kiroIde', 'kiroCli', 'apiKey'] as const)
      expect(() => loginArgs({ method })).toThrow(/这个账号在虚拟机里运行.*请选择网页登录方式/);
  });

  it('不经客体账号仓库的登录入口一律拒绝，原登录不动', async () => {
    const h = await harness();
    const { id, dir } = h.add('a', 'old');
    await expect(h.service.beginAccountLogin({ flowId: 'kiro-flow', kind: 'kiro', mode: 'relogin', accountId: id, dir,
      route: { place: 'vm', via: 'direct' }, method: 'google', signal: new AbortController().signal, onWaiting: () => {} }))
      .rejects.toThrow('请通过管理界面使用虚拟机账号仓库登录');
    keepsOld(dir);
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

  it('旧虚拟机账号没有客体登录信息，不做连通性测试', async () => {
    const h = await harness();
    const { id } = h.add('a', 'old');
    h.store.accountDb.write([{ op: 'place', key: { family: 'claude', id }, place: 'vm', vmId: 'legacy' }]);
    await expect(h.accounts.testAccount(id)).rejects.toThrow('需要重新登录');
    expect(h.vmTestKiro).not.toHaveBeenCalled();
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
    h.store.accountDb.write([{ op: 'place', key: { family: 'claude', id }, place: 'vm', vmId: 'legacy' }]);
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
