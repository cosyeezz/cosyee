import { emptyFields } from './account-migration.js';
import { GuestStore, type GuestRequest } from './guestStore.js';
import { computeCodexIdentityHash } from './codex-status.js';
import type { AccountRequest } from '../vm/accountProtocol.js';
import { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { Server } from 'node:net';
import { VM_CLI_REQUIRED_MESSAGE } from '@cosyee/shared';
import { fault } from '../engine/contract.js';
import { NamespaceNetworks } from '../egress/network.js';
import { memoryLink, syntheticVm } from '../vm/testkit.js';
import { loginSandbox } from './loginSandbox.js';
import { vmAccountRoot } from './isolated.js';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StateStore } from '../workspaces.js';
import { accountUseCount } from './account-purge.js';
import { loginDeps, loginFacade } from './managerLoginTestHelper.js';
import { createCodexAdapter } from './adapters/codex.js';
import { CodexAccounts } from './codex.js';
import { AccountDatabase, accountFields } from './database.js';
import { LoginTargets } from './loginTargets.js';
import { createAccountFacade, type AccountFacade } from './facade.js';
import { allocateStagingDir, cleanupStagingDirs, hasStagingMarker, writeStagingMarker } from './loginStaging.js';
import { createRouteResolver } from './route.js';
import type { AdapterLoginContext, AdapterLoginOutcome } from './types.js';

function fakeProcess(dir: string, args: string[], guestDone?: (id: string) => void) {
  const proc = new ChildProcess();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  Object.assign(proc, { stdin, stdout, stderr: new PassThrough() });
  const close = (code = 0) => {
    if (proc.exitCode !== null) return;
    Object.assign(proc, { exitCode: code });
    proc.emit('close', code);
  };
  proc.kill = vi.fn(() => { close(1); return true; });
  let received = '';
  const browser = args.includes('app-server');
  stdin.on('data', data => {
    if (!browser) { received += data; return; }
    const request = JSON.parse(data.toString());
    if (request.id === undefined) return;
    const result = request.method === 'initialize' ? {} : { loginId: 'rpc', authUrl: 'https://example.invalid/device' };
    stdout.write(JSON.stringify({ id: request.id, result }) + '\n');
  });
  if (browser) stdin.on('finish', () => queueMicrotask(() => close()));
  const auth = path.join(dir, 'auth.json');
  return {
    dir, auth, proc, close, args,
    display: () => stdout.write('https://example.invalid/device\nABCD-EFGH\n'),
    complete(identity = 'one', revision = 1) {
      const body = args.includes('--with-api-key') ? { OPENAI_API_KEY: received.trim() }
        : { tokens: { account_id: identity, access_token: `synthetic-${revision}` } };
      if (guestDone) guestDone(identity);
      else fs.writeFileSync(auth, JSON.stringify(body));
      if (browser) stdout.write(JSON.stringify({ method: 'account/login/completed', params: { success: true } }) + '\n');
      else close();
    },
  };
}

const family = 'codex' as const;
const unused = (): never => { throw new Error('本机登录不应调用此依赖'); };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  try {
    const errors: unknown[] = [];
    while (cleanup.length) await cleanup.pop()!().catch(err => errors.push(err));
    if (errors.length) throw errors[0];
  } finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
});

function setup(timeout = 5000) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-codex-login-'));
  const db = new AccountDatabase({ file: ':memory:' });
  const store = Object.create(StateStore.prototype, {
    accountDb: { value: db }, state: { get: () => accountFields(db.snapshot()) },
  }) as StateStore;
  const onChanged = vi.fn();
  const jobs: ReturnType<typeof fakeProcess>[] = [];
  const manager = new CodexAccounts({
    store, onChanged, accountsRoot: () => root, baseHome: () => path.join(root, 'default'),
    resolveCodex: () => ({ execPath: 'fake', rawPath: 'fake', installKind: 'npm' }),
    baseEnv: { LANG: 'C', CLAUDECODE: '1', OPENAI_API_KEY: 'discard' },
    spawnLogin: (bin, args, env) => {
      expect(bin).toBe('fake');
      expect(JSON.stringify(env) === JSON.stringify({ LANG: 'C', CODEX_HOME: env.CODEX_HOME })).toBe(true);
      const job = fakeProcess(env.CODEX_HOME!, args);
      jobs.push(job);
      return job.proc;
    },
  });
  let prepared: AdapterLoginOutcome | undefined;
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const mapped = loginDeps(family, manager, db);
  const adapter = createCodexAdapter({
    ...mapped, rootDir: () => root,
    beginLogin: async ctx => {
      const handle = await mapped.beginLogin(ctx);
      return { ...handle, done: handle.done.then(async outcome => {
        prepared = outcome;
        await gate;
        return outcome;
      }) };
    },
  });
  const acquire = vi.fn(unused);
  const facade: AccountFacade = createAccountFacade({
    loginTargets: new LoginTargets(() => {}),
    db, loginTimeoutMs: timeout, cleanupTimeoutMs: 1000,
    adapters: { codex: adapter, claude: adapter, api: adapter, kiro: adapter, agy: adapter, dsh: adapter, pi: adapter, codebuddy: adapter },
    routeResolver: createRouteResolver({ placeOf: ref => db.placeOf({ family, id: ref.accountId }), vmIdOf: ref => db.vmIdOf({ family, id: ref.accountId }) }),
    vmLifecycle: { acquire, status: unused, policy: unused, onStatus: unused, refreshPolicy: unused, setPolicy: unused, start: unused, stop: unused, activeUses: unused, beginShutdown: unused, shutdown: unused },
    checkUsage: () => ({ running: 0, boundSessions: 0, isDefault: false, delegateDefault: [] }),
    checkRoute: () => ({ ok: true }), purgeAccount: unused, management: {} as never, updateLimit: unused, onDelegateDefaultChanged: unused,
    readNetworkBinding: unused, setNetworkBinding: unused, clearNetworkBinding: unused,
  });
  cleanup.push(async () => {
    resume();
    for (const job of jobs) job.close(1);
    await facade.dispose();
    manager.dispose();
    db.close();
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('cosyee-codex-login-')) throw new Error('测试目录越界');
    fs.rmSync(root, { recursive: true, force: true });
    expect(acquire).not.toHaveBeenCalled();
  });
  const start = async (method = 'deviceAuth', accountId?: string, apiKey = 'synthetic-input') => {
    const index = jobs.length;
    const { flowId } = facade.startLogin({ kind: family, route: { place: 'host' }, method, label: '测试', accountId,
      ...(method === 'apiKey' ? { apiKey } : {}) });
    await vi.waitFor(() => expect(jobs[index]).toBeDefined(), { interval: 5 });
    const job = jobs[index];
    const view = () => facade.getLogin(flowId)!;
    const wait = async (status: string) => {
      await vi.waitFor(() => expect(view().status).toBe(status), { timeout: 3000, interval: 10 });
      expect(job.proc.exitCode).not.toBeNull();
      if (accountId) expect(manager.isLoggingIn(accountId)).toBe(false);
      expect(facade.activeStagingDirs().size).toBe(0);
      return view();
    };
    return { ...job, flowId, view, wait };
  };
  return { facade, manager, db, root, onChanged, jobs, start, resume, prepared: () => prepared };
}

// 绕过门面的登记和清理，分别控制代理关闭与客体退出，直接观察管理器的提交边界。
function directLogin(place: 'host' | 'vm' = 'vm', outside = false) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-codex-direct-'));
  vi.stubEnv('COSYEE_HOME', tmp);
  const root = vmAccountRoot(family);
  const hostRoot = path.join(tmp, 'host');
  const db = new AccountDatabase({ file: ':memory:' });
  const store = Object.create(StateStore.prototype, {
    accountDb: { value: db }, state: { get: () => accountFields(db.snapshot()) },
  }) as StateStore;
  const key = { family, id: 'original' };
  const dir = path.join(place === 'host' || outside ? hostRoot : root, key.id);
  fs.mkdirSync(dir, { recursive: true });
  const auth = path.join(dir, 'auth.json');
  const old = Buffer.from(JSON.stringify({ tokens: { account_id: 'one', access_token: 'synthetic-old' } }));
  fs.writeFileSync(auth, old);
  db.write([{ op: 'add', family, place, vmId: place === 'vm' ? 'legacy' : undefined, directoryPlace: outside ? 'host' : place, account: { id: key.id, dir, label: '原账号', createdAt: 1 } }]);
  const flowId = 'direct-flow';
  const stage = (base = root, mark = true, flow = flowId) => allocateStagingDir({ root: base, family, db, flowId: flow, mark });
  const staged = stage();
  const ctx: AdapterLoginContext = {
    flowId, kind: family, accountId: key.id, dir, mode: 'relogin', method: 'deviceAuth',
    route: { place: 'vm', vmId: 'legacy', via: 'direct' }, vmLogin: { dir: staged.dir, browser: 'vm' },
    signal: new AbortController().signal, onWaiting: vi.fn(),
  };
  const job = fakeProcess(staged.dir, ['app-server']);
  let exit!: () => void, disconnect!: () => void;
  const exited = new Promise<{ code: number; signal: null }>((resolve, reject) => {
    exit = () => resolve({ code: 0, signal: null });
    disconnect = () => reject(new Error('断开'));
  });
  const stop = vi.fn(async () => {});
  const start = vi.fn(async () => ({ child: job.proc, pid: 0, exited, stop }));
  const page = vi.fn(() => ({ url: 'local-page', end: async () => {} }));
  const host = vi.fn(unused);
  const manager = new CodexAccounts({ store, accountsRoot: () => hostRoot,
    resolveCodex: () => ({ execPath: 'fake', rawPath: 'fake', installKind: 'npm' }),
    spawnLogin: host, vmLogin: { start, page } });
  const begin = () => manager.beginAccountLogin(ctx);
  const expectConflict = async (message: string) => {
    start.mockRejectedValueOnce(new Error('不应启动客体'));
    await expect(begin()).rejects.toMatchObject({ status: 409, message });
    expect(start).not.toHaveBeenCalled();
    expect(old.equals(fs.readFileSync(auth))).toBe(true);
  };
  cleanup.push(async () => {
    job.close(1); exit();
    await new Promise(resolve => setImmediate(resolve));
    manager.dispose(); db.close();
    if (path.dirname(tmp) === path.resolve(os.tmpdir()) && path.basename(tmp).startsWith('cosyee-codex-direct-'))
      fs.rmSync(tmp, { recursive: true, force: true });
    expect(host).not.toHaveBeenCalled();
  });
  return { manager, ctx, begin, stage, staged, hostRoot, start, stop, page, job, exit, disconnect, expectConflict,
    unchanged: () => old.equals(fs.readFileSync(auth)), uses: () => accountUseCount(db, key) };
}

describe('Codex 管理器直接登录边界', () => {
  it.each(['非隔离目录', '没有标记', '其他流程标记', '重登登记正式目录', '新增登记不同目录'])('%s：409 且不启动客体', async reason => {
    const r = directLogin();
    const ctx = r.ctx;
    if (reason === '重登登记正式目录') {
      writeStagingMarker(ctx.dir, family, { flowId: ctx.flowId });
      ctx.vmLogin!.dir = ctx.dir;
    } else {
      const target = reason === '非隔离目录' ? r.stage(r.hostRoot) : reason === '没有标记' ? r.stage(undefined, false)
        : reason === '其他流程标记' ? r.stage(undefined, true, 'another-flow') : r.staged;
      ctx.mode = 'add'; ctx.accountId = target.id; ctx.dir = target.dir;
      ctx.vmLogin!.dir = reason === '新增登记不同目录' ? r.stage().dir : target.dir;
    }
    await r.expectConflict('虚拟机登录目录不可用');
  });

  it.each(['host', 'vm'] as const)('%s 账号跨位置重登：409 且两边都不启动', async place => {
    const r = directLogin(place);
    if (place === 'vm') { r.ctx.route = { place: 'host' }; delete r.ctx.vmLogin; }
    await r.expectConflict('账号位置已变化');
  });

  it('虚拟机正式目录越界：说明原因并拒绝重登', async () => {
    const r = directLogin('vm', true);
    const message = '账号目录不在虚拟机隔离区';
    expect(r.manager.reloginProblem(r.ctx.accountId)).toBe(message);
    await r.expectConflict(message);
  });

  it.each(['chatgpt', 'deviceAuth'])('虚拟机 %s 拒绝本机浏览器', async method => {
    const r = directLogin();
    r.ctx.method = method; r.ctx.vmLogin!.browser = 'host';
    await r.expectConflict('虚拟机登录不能使用本机浏览器，请选择虚拟机设备码或 API Key');
    expect(r.page).not.toHaveBeenCalled();
  });

  it('设备码等客体退出才读凭据、交付结果和换入', async () => {
    const r = directLogin();
    const handle = await r.begin();
    const settled = vi.fn();
    void handle.done.then(settled, settled);
    expect(r.page).toHaveBeenCalledOnce();
    const reads = vi.spyOn(fs, 'readFileSync');
    r.job.complete('one', 2);
    r.job.close();
    await new Promise(resolve => setImmediate(resolve));
    expect(reads.mock.calls.some(([file]) => file === r.job.auth || file === path.join(r.ctx.dir, 'auth.json'))).toBe(false);
    reads.mockRestore();
    expect(settled).not.toHaveBeenCalled();
    expect(r.uses()).toBe(1);
    expect(r.unchanged()).toBe(true);
    await expect(r.begin()).rejects.toMatchObject({ code: 'CONFLICT' });
    r.exit();
    const outcome = await handle.done;
    expect(r.unchanged()).toBe(true);
    await outcome.swapCredentials!(() => {});
    expect(r.unchanged()).toBe(false);
    expect(r.uses()).toBe(0);
  });

  it('登录页启动失败：停客体并等退出才报错、释放和允许重试', async () => {
    const r = directLogin();
    r.page.mockImplementationOnce(() => { throw new Error('模拟页面启动失败'); });
    const settled = vi.fn();
    const pending = r.begin();
    void pending.then(settled, settled);
    await new Promise(resolve => setImmediate(resolve));
    expect(r.stop).toHaveBeenCalledTimes(1);
    expect(settled).not.toHaveBeenCalled();
    expect(r.uses()).toBe(1);
    await expect(r.begin()).rejects.toMatchObject({ code: 'CONFLICT' });
    r.job.close(1); r.exit();
    await expect(pending).rejects.toMatchObject({ status: 500, message: '无法启动 Codex 登录进程' });
    expect(r.uses()).toBe(0);
    expect(r.unchanged()).toBe(true);
    const next = fakeProcess(r.staged.dir, ['login', '--device-auth']);
    const exited = new Promise<{ code: number; signal: null }>(resolve => {
      next.proc.once('close', code => resolve({ code: code ?? -1, signal: null }));
    });
    r.start.mockResolvedValueOnce({ child: next.proc, pid: 0, exited, stop: vi.fn(async () => next.close(1)) });
    const retry = await r.begin();
    expect(r.start).toHaveBeenCalledTimes(2);
    expect(r.uses()).toBe(1);
    next.complete('one', 2);
    await (await retry.done).swapCredentials!(() => {});
    expect(r.unchanged()).toBe(false);
    expect(r.uses()).toBe(0);
  });

  it('客体断开：等代理 close 才报错和释放占用', async () => {
    const r = directLogin();
    const handle = await r.begin();
    const settled = vi.fn();
    void handle.done.then(settled, settled);
    r.disconnect();
    await new Promise(resolve => setImmediate(resolve));
    expect(r.stop).toHaveBeenCalledTimes(1);
    expect(settled).not.toHaveBeenCalled();
    expect(r.uses()).toBe(1);
    await expect(r.begin()).rejects.toMatchObject({ code: 'CONFLICT' });
    r.job.close(1);
    await expect(handle.done).rejects.toThrow(/^虚拟机登录进程已断开$/);
    expect(r.uses()).toBe(0);
    expect(r.unchanged()).toBe(true);
  });
});

async function vmSetup(timeout: number, missingCli = false) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-codex-vm-'));
  vi.stubEnv('COSYEE_HOME', tmp);
  vi.stubEnv('COSYEE_CODEX_ACCOUNTS_DIR', path.join(tmp, 'host'));
  cleanup.push(async () => {
    if (path.dirname(tmp) === path.resolve(os.tmpdir()) && path.basename(tmp).startsWith('cosyee-codex-vm-'))
      fs.rmSync(tmp, { recursive: true, force: true });
  });
  const vm = await syntheticVm(family);
  cleanup.push(vm.dispose);
  const db = new AccountDatabase({ file: path.join(tmp, 'accounts.sqlite'), legacy: { raw: {}, sanitized: emptyFields(), groupsFile: null } });
  const store = Object.create(StateStore.prototype, {
    accountDb: { value: db }, state: { get: () => accountFields(db.snapshot()) },
    data: { get: () => accountFields(db.snapshot()) },
  }) as StateStore;
  const network = new NamespaceNetworks({} as never, unused);
  const jobs: ReturnType<typeof fakeProcess>[] = [];
  let leases = 0, pages = 0, ports = 0, sandboxes = 0, live = 0;
  let dir = '', guest = '', identity = '', puts = 0;
  const generations = new Map<string, number>();
  const request = async (req: AccountRequest, opts: { body?: Uint8Array; start: boolean }) => {
    expect(opts.start).toBe(false);
    expect(JSON.stringify(req)).not.toContain('synthetic-input');
    if (req.op === 'recover') return { ok: true, result: {} };
    expect(req.engine).toBe('codex');
    if (req.op === 'begin') { dir = req.txId; identity = ''; }
    if (req.op === 'put') {
      puts++;
      if (req.file.name === 'auth.json') {
        expect(JSON.parse(Buffer.from(opts.body!).toString()).OPENAI_API_KEY === 'synthetic-input').toBe(true);
        const gate = fakeProcess(dir, [], () => {});
        jobs.push(gate);
        shutdown = () => gate.close(1);
        const code = await new Promise(resolve => gate.proc.once('close', resolve));
        if (code !== 0) return { ok: false, error: 'disconnected' };
      }
    }
    if (req.op === 'rollback') jobs.find(job => job.dir === req.txId)?.close(1);
    if (req.op === 'commit') generations.set(req.accountId, (generations.get(req.accountId) ?? 0) + 1);
    return { ok: true, result: { generation: generations.get(req.accountId) ?? 0 } };
  };
  const repository = new GuestStore(db, 'legacy', request as GuestRequest);
  let shutdown = () => {};
  const vmUse = { acquire: async () => { leases++; return { release() { leases--; } }; } };
  vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server, ...params: unknown[]) {
    expect(params[0]).toEqual({ host: '127.0.0.1', port: 1455 });
    ports++;
    (params[1] as () => void)();
    return this;
  });
  vi.spyOn(Server.prototype, 'close').mockImplementation(function (this: Server, callback) {
    ports--; callback?.(); return this;
  });
  const sandbox = loginSandbox('local', {
    network, vmUse, paths: { toGuest: unused, toHost: unused },
    host: { open: async ({ site, namespaceId }) => {
      if (missingCli) throw fault('VM_CLI_REQUIRED', VM_CLI_REQUIRED_MESSAGE);
      const target = network.loginTarget(namespaceId)!;
      expect(target.dir).toBeUndefined(); guest = site.home;
      expect(site.guestAccount).toEqual({ txId: dir });
      expect(site.mounts).toEqual([]);
      expect(guest).toBe('/home/self/.codex');
      const { a, b } = memoryLink();
      shutdown = () => b.close();
      sandboxes++;
      return { link: a, mount: unused, close: async () => { sandboxes--; a.close(); } };
    } },
    connect: async link => ({ driver: {} as never, spawn: async (command, args, options) => {
      expect(command).toBe('codex');
      expect(Object.entries(options?.env ?? {}).filter(([, v]) => v !== undefined).every(([k, v]) => k === 'CODEX_HOME' && v === guest)).toBe(true);
      expect(options?.env?.CODEX_HOME === guest).toBe(true);
      expect(args.includes('synthetic-input')).toBe(false);
      const job = fakeProcess(dir, [...args], value => { identity = value; });
      jobs.push(job); live++;
      link.onState(() => job.close(-1));
      const exited = new Promise<{ code: number | null; signal: null }>(resolve => job.proc.once('close', code => {
        setTimeout(() => { live--; resolve({ code, signal: null }); }, 15);
      }));
      return { child: job.proc, pid: 0, exited, stop: async () => { job.close(1); await exited; } };
    } }),
  }, {} as never, async () => ({ guestInstall: async () => ({}) }) as never);
  const host = vi.fn(unused);
  const changed = vi.fn();
  const manager = new CodexAccounts({ store, onChanged: changed, resolveCodex: () => null, spawnLogin: host,
    loginBlocked: unused, baseEnv: { HTTPS_PROXY: 'discard', OPENAI_API_KEY: 'discard' },
    vmLogin: { start: (id, signal) => sandbox.start(family, id, signal), page: () => {
      pages++; return { url: 'local-page', end: async () => { pages--; } };
    } },
  });
  const h = loginFacade(family, manager, db, { loginTargets: network.loginTargets, loginTimeoutMs: timeout, vmLifecycle: vmUse as never,
    guest: { store: () => repository, login: () => ({
      start: (id, signal) => sandbox.start(family, id, signal),
      profile: async () => ({ identityHash: computeCodexIdentityHash({ accountId: identity }) }),
      page: () => { pages++; return { url: 'local-page', end: async () => { pages--; } }; },
    }) },
  });
  cleanup.push(async () => {
    for (const job of jobs) job.close(1);
    await h.facade.dispose(); manager.dispose(); db.close();
    expect(vm.hostIO).toEqual([]);
    expect(host.mock.calls.length).toBe(0);
  });
  const start = async (method: string, accountId?: string, relocate = false) => {
    const index = jobs.length;
    const route = { place: 'vm', vmId: 'legacy', via: 'direct' } as const;
    let flow: string;
    if (relocate && accountId) {
      const result = await h.facade.setRoute(accountId, route, family, { login: { method } });
      if (result.status !== 'login-started') throw new Error('需要登录');
      flow = result.flow.flowId;
    } else {
      flow = h.start({ route, method, accountId, label: '测试', ...(method === 'apiKey' && { apiKey: 'synthetic-input' }) });
    }
    const view = () => h.facade.getLogin(flow)!;
    await vi.waitFor(() => { expect(view().status).not.toBe('failed'); expect(!!jobs[index]).toBe(true); }, { interval: 5 });
    const job = jobs[index];
    expect(path.isAbsolute(job.dir)).toBe(false);
    expect(ports).toBe(0);
    expect(pages).toBe(method === 'apiKey' ? 0 : 1);
    if (method === 'deviceAuth') job.display();
    if (method !== 'apiKey') {
      await vi.waitFor(() => expect(!!view().waiting?.url).toBe(true));
      const waiting = view().waiting!;
      expect(!!waiting.userCode).toBe(method === 'deviceAuth');
      expect(!!waiting.openIn).toBe(true);
      expect(waiting.url).toBe('local-page');
    }
    const wait = async (status: string) => {
      await vi.waitFor(() => expect(view().status).toBe(status), { interval: 5 });
      expect([leases, pages, ports, sandboxes, live]).toEqual([0, 0, 0, 0, 0]);
      expect(h.facade.activeStagingDirs().size).toBe(0);
      return view().accountId!;
    };
    return { ...job, flow, wait, shutdown };
  };
  return { begin: h.start, facade: h.facade, start, changed, db, manager, tmp, repository, puts: () => puts };
}

it('缺命令行时只提示当前位置的安装要求，既不安装也不换位置', async () => {
  const r = await vmSetup(5000, true);
  const before = r.db.snapshot();
  for (const route of [{ place: 'host' }, { place: 'vm', vmId: 'legacy', via: 'direct' }] as const) {
    const flow = r.begin({ route, method: route.place === 'host' ? 'chatgpt' : 'deviceAuth' });
    await vi.waitFor(() => expect(r.facade.getLogin(flow)?.status).toBe('failed'));
    const message = route.place === 'vm' ? VM_CLI_REQUIRED_MESSAGE : '没有安装 Codex CLI';
    expect(r.facade.getLogin(flow)?.error === message).toBe(true);
    expect(r.facade.activeStagingDirs().size).toBe(0);
    expect(r.db.snapshot()).toEqual(before);
  }
});

it('本机账号拒绝换到虚拟机', async () => {
  const r = await vmSetup(5000);
  const id = 'original';
  const dir = path.join(r.tmp, 'host', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ tokens: { account_id: 'one', access_token: 'synthetic' } }));
  const identityHash = (await r.manager.inspectAccountDir(dir, 'host')).identityHash!;
  r.db.write([{ op: 'add', family, place: 'host', directoryPlace: 'host', account: { id, dir, label: '原名', createdAt: 1, identityHash } }]);
  const before = r.db.snapshot();
  await expect(r.start('deviceAuth', id, true)).rejects.toMatchObject({ code: 'ACCOUNT_ROUTE_FIXED' });
  expect(r.db.snapshot()).toEqual(before);
});

it('API 留空复用原件，地址变化要求密钥；宿主没有凭据', async () => {
  const r = await vmSetup(5000);
  const first = await r.start('apiKey');
  first.complete();
  const id = await first.wait('done');
  const route = { place: 'vm', vmId: 'legacy', via: 'direct' } as const;
  for (const baseUrl of ['', 'https://example.invalid/v1']) {
    const flow = r.begin({ route, accountId: id, method: 'apiKey', apiKey: '', baseUrl });
    await vi.waitFor(() => expect(r.facade.getLogin(flow)?.status).toBe(baseUrl ? 'failed' : 'done'));
  }
  expect(r.puts()).toBe(2);
  expect(r.db.get({ family, id })?.guest?.generation).toBe(2);
  expect(r.manager.accountFor(id)?.guest?.engine).toBe('codex');
  expect(r.manager.list().list.find(a => a.id === id)?.authMode).toBe('apiKey');
  for (const f of fs.readdirSync(r.tmp, { recursive: true, withFileTypes: true })) {
    if (f.isFile()) expect(fs.readFileSync(path.join(f.parentPath, f.name)).includes('synthetic-input')).toBe(false);
  }
});

it('旧虚拟机不读取宿主认证；清理失败保留登记，恢复仅删除清单普通文件', async () => {
  const r = await vmSetup(5000);
  const id = 'oldguest', dir = path.join(vmAccountRoot(family), id);
  const auth = path.join(dir, 'auth.json'), session = path.join(dir, 'sessions', 'keep.jsonl');
  fs.mkdirSync(path.dirname(session), { recursive: true });
  fs.mkdirSync(auth);
  fs.writeFileSync(session, 'keep');
  r.db.write([{ op: 'add', family, place: 'vm', vmId: 'legacy', directoryPlace: 'vm', account: { id, dir, label: '旧账号', createdAt: 1 } }]);
  expect(r.manager.accountFor(id)).toBeNull();
  await expect(r.manager.testAccount(id)).rejects.toThrow('重新登录');
  const tx = await r.repository.begin(id, family);
  await tx.commit({ label: '旧账号', identityHash: 'a'.repeat(64) });
  expect(r.db.guestCleanup()).toMatchObject([{ engine: 'codex', id, dir }]);
  fs.renameSync(auth, path.join(dir, 'kept'));
  fs.writeFileSync(auth, 'obsolete');
  await r.repository.recover();
  expect(r.db.guestCleanup()).toEqual([]);
  expect(fs.existsSync(auth)).toBe(false);
  expect(fs.existsSync(path.join(dir, 'kept'))).toBe(true);
  expect(fs.readFileSync(session, 'utf8')).toBe('keep');
});

it('同一授权不能从本机重复添加到客体', async () => {
  const r = await vmSetup(5000);
  const dir = path.join(r.tmp, 'host', 'original');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ tokens: { account_id: 'one', access_token: 'synthetic' } }));
  r.db.write([{ op: 'add', family, place: 'host', directoryPlace: 'host', account: { id: 'original', dir, label: '原名', createdAt: 1 } }]);
  const job = await r.start('deviceAuth');
  job.complete();
  await job.wait('failed');
  expect(r.facade.getLogin(job.flow)?.error).toContain('已经添加');
});

describe.each(['deviceAuth', 'apiKey'])('Codex 虚拟机 %s', method => {
  it.each(['失败', '取消', '超时', '虚拟机停止'])('新增%s不留空账号', async reason => {
    const r = await vmSetup(reason === '超时' ? 250 : 5000);
    const before = r.db.snapshot();
    const job = await r.start(method);
    if (reason === '失败') job.close(1);
    if (reason === '取消') await r.facade.cancelLogin(job.flow);
    if (reason === '虚拟机停止') job.shutdown();
    await job.wait('failed');
    expect(fs.existsSync(job.dir)).toBe(false);
    expect(r.db.snapshot()).toEqual(before);
    expect(r.changed).not.toHaveBeenCalled();
  });

  it.each(['成功', '失败', '取消', '超时', '虚拟机停止', '应用退出'])('%s 后释放进程、登录页、回传和暂存', async reason => {
    const r = await vmSetup(reason === '超时' ? 250 : 5000);
    const first = await r.start(method);
    first.complete();
    const id = await first.wait('done');
    expect(r.db.get({ family, id })?.place).toBe('vm');
    expect(r.manager.reloginProblem(id)).toBeNull();
    expect(r.db.get({ family, id })).toMatchObject({ dir: null, guest: { engine: 'codex', generation: 1 } });
    const before = r.db.snapshot();
    const job = await r.start(method, id);
    expect(job.dir).not.toBe(first.dir);
    if (reason === '成功') job.complete('one', 2);
    if (reason === '失败') job.close(1);
    if (reason === '虚拟机停止') job.shutdown();
    if (reason === '取消') await r.facade.cancelLogin(job.flow);
    if (reason === '应用退出') await r.facade.dispose();
    await job.wait(reason === '成功' ? 'done' : 'failed');
    expect(fs.existsSync(job.dir)).toBe(false);
    expect(accountUseCount(r.db, { family, id })).toBe(0);
    expect(r.changed).not.toHaveBeenCalled(); // SQL publication notifies subscribers directly.
    if (reason === '成功') {
      expect(r.db.get({ family, id })?.generation).toBe(2);
      expect(r.db.get({ family, id })?.guest?.generation).toBe(2);
    } else {
      expect(r.db.get({ family, id })?.guest?.generation).toBe(1);
      expect(r.db.snapshot()).toEqual(before);
    }
  });
});

describe('Codex 管理器与门面', () => {
  it('登记身份缺失时仍按当前凭据拒绝重复添加', async () => {
    const r = setup();
    r.resume();
    const first = await r.start();
    first.complete();
    const id = (await first.wait('done')).accountId!;
    r.db.write([{ op: 'patch', key: { family, id }, patch: { identityHash: null } }]);
    const next = await r.start();
    next.complete();
    expect((await next.wait('failed')).error).toContain('已经添加');
    expect(fs.existsSync(next.dir)).toBe(false);
  });

  it.each(['deviceAuth', 'chatgpt', 'apiKey'])('%s 的等待信息、凭据与提交边界', async method => {
    const r = setup();
    const before = r.db.snapshot();
    const job = await r.start(method);
    expect(job.args).toEqual(['-c', 'cli_auth_credentials_store="file"', ...method === 'chatgpt'
      ? ['app-server', '--listen', 'stdio://'] : ['login', method === 'apiKey' ? '--with-api-key' : '--device-auth']]);
    if (method === 'deviceAuth') job.display();
    if (method !== 'apiKey') {
      await vi.waitFor(() => expect(!!job.view().waiting?.url).toBe(true));
      expect(!!job.view().waiting?.userCode).toBe(method === 'deviceAuth');
    } else expect(job.args.includes('synthetic-input')).toBe(false);
    job.complete();
    await vi.waitFor(() => expect(!!r.prepared()).toBe(true));
    expect(r.db.snapshot()).toEqual(before);
    expect(r.onChanged).not.toHaveBeenCalled();
    expect(hasStagingMarker(job.dir)).toBe(true);
    expect((await r.manager.inspectAccountDir(job.dir, 'host')).identityHash).toBe(r.prepared()?.identityHash);
    r.resume();
    const id = (await job.wait('done')).accountId!;
    expect(r.db.get({ family, id })).toMatchObject({ label: '测试', dir: job.dir, place: 'host', observation: { login: { status: 'loggedIn' } } });
    expect(hasStagingMarker(job.dir)).toBe(false);
    expect(r.onChanged).toHaveBeenCalledTimes(1);
    expect(r.manager.reloginProblem(id)).toBeNull();
    r.db.write([{ op: 'patch', key: { family, id }, patch: { disabled: true } }]);
    expect(r.facade.list(family).find(row => row.id === id)?.reloginProblem).toContain('停用');
  });

  it.each(['失败', '取消', '超时', '重启'])('新增%s不留下账号或占用', async reason => {
    const r = setup(reason === '超时' ? 150 : 5000);
    const before = r.db.snapshot();
    const job = await r.start();
    expect(hasStagingMarker(job.dir)).toBe(true);
    if (reason === '失败') job.close(1);
    if (reason === '取消') await r.facade.cancelLogin(job.flowId);
    if (reason === '重启') {
      job.complete();
      await vi.waitFor(() => expect(!!r.prepared()).toBe(true));
      expect(r.db.snapshot()).toEqual(before);
      expect(cleanupStagingDirs({ roots: [r.root], family, db: r.db }).cleaned).toContain(path.basename(job.dir));
      await r.facade.dispose();
      r.resume();
    }
    await job.wait('failed');
    expect(r.db.snapshot()).toEqual(before);
    expect(fs.existsSync(job.dir)).toBe(false);
    expect(r.onChanged).not.toHaveBeenCalled();
  });

  it.each([['apiKey', 'apiKey'], ['apiKey', 'deviceAuth'], ['deviceAuth', 'apiKey']])('%s 换成 %s 更新身份但保留账号编号', async (from, to) => {
    const r = setup(); r.resume();
    const first = await r.start(from); first.complete();
    const id = (await first.wait('done')).accountId!;
    const key = { family, id };
    const old = r.db.get(key)!.identityHash;
    const retry = await r.start(to, id, 'synthetic-next'); retry.complete();
    expect((await retry.wait('done')).accountId).toBe(id);
    const hash = r.db.get(key)!.identityHash;
    expect(hash).toBeTruthy();
    expect(hash).not.toBe(old);
    expect((await r.manager.inspectAccountDir(first.dir, 'host')).identityHash).toBe(hash);
  });

  it.each(['host', 'vm'] as const)('重登允许 %s 相同密钥，拒绝相同网页身份且保留原凭据', async place => {
    const r = setup(); r.resume();
    const first = await r.start('apiKey'); first.complete();
    const id = (await first.wait('done')).accountId!;

    for (const method of ['apiKey', 'deviceAuth']) {
      const other = await r.start(method, undefined, 'synthetic-other'); other.complete();
      const otherId = (await other.wait('done')).accountId!;
      if (place === 'vm') r.db.write([{ op: 'place', key: { family, id: otherId }, place, vmId: 'legacy' }]);
      const old = fs.readFileSync(first.auth);
      const before = r.db.snapshot();
      const retry = await r.start(method, id, 'synthetic-other'); retry.complete();
      if (method === 'apiKey') {
        expect(await retry.wait('done')).toMatchObject({ accountId: id, authClass: 'api' });
        expect(r.facade.list(family).map(a => a.id)).toEqual(expect.arrayContaining([id, otherId]));
        continue;
      }
      expect(await retry.wait('failed')).toMatchObject({ code: 'ACCOUNT_ALREADY_AUTHORIZED', details: { accountId: otherId } });
      expect(old.equals(fs.readFileSync(first.auth))).toBe(true);
      expect(r.db.snapshot()).toEqual(before);
    }
  });

  it.each(['成功', '失败', '取消', '不同身份', '旧行缺身份', '新身份不可读', '写库失败'])('重登%s：凭据、占用、观测和通知', async reason => {
    const r = setup();
    const id = 'original';
    const dir = path.join(r.root, id);
    fs.mkdirSync(dir);
    const file = path.join(dir, 'auth.json');
    const old = Buffer.from(JSON.stringify({ tokens: { account_id: 'one', access_token: 'synthetic-old' } }));
    fs.writeFileSync(file, old);
    const key = { family, id };
    const identityHash = (await r.manager.inspectAccountDir(dir, 'host')).identityHash!;
    r.db.write([{ op: 'add', family, place: 'host', directoryPlace: 'host', account: { id, dir, label: '原名', createdAt: 1, identityHash: reason === '旧行缺身份' ? undefined : identityHash } }]);
    const before = r.db.snapshot();
    const job = await r.start('deviceAuth', id);
    expect(job.dir).not.toBe(dir);
    expect(accountUseCount(r.db, key)).toBe(1);
    if (reason === '取消') await r.facade.cancelLogin(job.flowId);
    else if (reason === '失败') job.close(1);
    else if (reason === '新身份不可读') job.complete('', 2);
    else {
      job.complete(reason === '不同身份' || reason === '旧行缺身份' ? 'two' : 'one', 2);
      await vi.waitFor(() => expect(!!r.prepared()).toBe(true));
      expect(old.equals(fs.readFileSync(file))).toBe(true);
      expect(r.onChanged).not.toHaveBeenCalled();
      if (reason === '写库失败') vi.spyOn(r.db, 'write').mockImplementationOnce(() => { throw new Error('写库失败'); });
      r.resume();
    }
    await job.wait(reason === '成功' ? 'done' : 'failed');
    expect(accountUseCount(r.db, key)).toBe(0);
    expect(old.equals(fs.readFileSync(file))).toBe(reason !== '成功');
    if (reason !== '成功') expect(r.db.snapshot()).toEqual(before);
    expect(r.onChanged).toHaveBeenCalledTimes(reason === '成功' ? 1 : 0);
    await vi.waitFor(() => expect(fs.existsSync(job.dir)).toBe(false));
  });

  it('同族登录互斥，门面提交一次，同位置重复拒绝，另一位置也拒绝', async () => {
    const r = setup(); r.resume();
    const first = await r.start();
    expect(first.view().status).toBe('waiting');
    const blocked = r.facade.startLogin({ kind: family, route: { place: 'host' }, method: 'deviceAuth' });
    await vi.waitFor(() => expect(r.facade.getLogin(blocked.flowId)?.status).toBe('failed'));
    expect(r.jobs).toHaveLength(1);
    r.jobs[0].complete();
    const result = await first.wait('done');
    expect(result.status).toBe('done');
    const key = { family, id: result.accountId! };
    expect(r.db.get(key)).toMatchObject({ label: '测试', dir: r.jobs[0].dir, generation: 1 });
    expect(r.onChanged).toHaveBeenCalledTimes(1);
    const same = await r.start();
    expect(r.facade.getLogin(blocked.flowId)?.error).toContain('已有一个登录正在进行');
    same.complete();
    expect((await same.wait('failed')).error).toContain('已经添加');
    r.db.write([{ op: 'place', key, place: 'vm', vmId: 'legacy' }]);
    const dup = await r.start();
    dup.complete();
    expect((await dup.wait('failed')).code).toBe('ACCOUNT_ALREADY_AUTHORIZED');
    const next = await r.start();
    expect(next.view().status).toBe('waiting');

    next.close(1);
    await next.wait('failed');
    expect(fs.existsSync(dup.dir)).toBe(false);
    expect(r.onChanged).toHaveBeenCalledTimes(1);
  });
});
