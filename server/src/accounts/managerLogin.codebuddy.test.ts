import * as processes from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import * as shared from '@cosyee/shared';
import type { AccountKind } from '@cosyee/shared';
import { Server } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { fault } from '../engine/contract.js';
import { NamespaceNetworks } from '../egress/network.js';
import { memoryLink, syntheticVm } from '../vm/testkit.js';
import { vmAccountRoot } from './isolated.js';
import { loginSandbox } from './loginSandbox.js';
import { StateStore } from '../workspaces.js';
import { accountUseCount } from './account-purge.js';
import { loginDeps, loginFacade, occupyIdentity } from './managerLoginTestHelper.js';
import { createCodebuddyAdapter } from './adapters/codebuddy.js';
import { GuestStore, type GuestRequest } from './guestStore.js';
import { CodeBuddyAccounts, codebuddyAcpSpawnEnv, hashUid } from './codebuddy.js';
import { codebuddyAccountEnv, credFileIn } from './codebuddy-env.js';
import { AccountDatabase } from './database.js';
import { LoginTargets } from './loginTargets.js';
import { createAccountFacade, type AccountFacadeDeps } from './facade.js';
import * as staging from './loginStaging.js';
import { hasStagingMarker } from './loginStaging.js';
import { createRouteResolver } from './route.js';
import type { AdapterLoginContext, AdapterLoginOutcome } from './types.js';

vi.mock('node:child_process', async original => ({ ...await original<typeof processes>(), spawn: vi.fn() }));

const family = 'codebuddy';
const route = { place: 'host' } as const;
const options = { method: 'importLocal', label: 'A' };
let teardown: () => Promise<void>;
afterEach(async () => {
  try { await teardown(); }
  finally { vi.mocked(processes.spawn).mockReset(); vi.restoreAllMocks(); vi.unstubAllEnvs(); }
});

function writeCred(file: string, uid: string, seq: number) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ account: { uid, type: 'personal' }, auth: { accessToken: `fake-${seq}`, refreshToken: 'synthetic' } }));
}

function browser(dir: string, seq: number, save?: (uid: string) => void) {
  const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null as number | null, signalCode: null, kill: vi.fn(() => { proc.exitCode = 1; proc.emit('close', 1); }) });
  const reply = (obj: unknown) => proc.stdout.write(JSON.stringify(obj) + '\n');
  let request = 0;
  proc.stdin.on('data', chunk => {
    const { method, id } = JSON.parse(chunk.toString());
    if (method === 'initialize') reply({ id, result: { authMethods: [{ id: 'internal' }] } });
    if (method === 'authenticate') {
      request = id;
      reply({ method: '_codebuddy.ai/authUrl', params: { authUrl: 'https://codebuddy.cn/synthetic' } });
    }
  });
  return { dir, proc, finish(uid = 'one') {
    if (save) save(uid); else writeCred(credFileIn(dir), uid, seq);
    reply({ id: request, result: {} });
  } };
}

function setup(timeout = 5000) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-login-codebuddy-'));
  const root = path.join(tmp, 'accounts');
  vi.stubEnv('COSYEE_CODEBUDDY_ACCOUNTS_DIR', root);
  const local = credFileIn(path.join(tmp, 'local'));
  writeCred(local, 'one', 0);
  const db = new AccountDatabase({ file: ':memory:' });
  const before = db.snapshot();
  const store = Object.create(StateStore.prototype, { accountDb: { value: db }, state: { get: () => db.legacyFields() } }) as StateStore;
  const changed = vi.fn();
  const children: ReturnType<typeof browser>[] = [];
  const deps = { store, onChanged: changed, resolveCodeBuddy: () => 'fake', localCredFile: () => local,
    spawnAcp: (_: string, env: NodeJS.ProcessEnv) => {
      const c = browser(path.dirname(env.CODEBUDDY_CONFIG_DIR!), children.length + 1);
      children.push(c);
      return c.proc as unknown as ChildProcess;
    } };
  const manager = new CodeBuddyAccounts(deps);
  let prepared: AdapterLoginOutcome | undefined;
  let context!: AdapterLoginContext;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const mapped = loginDeps(family, manager, db);
  const adapter = createCodebuddyAdapter({ ...mapped, rootDir: () => root,
    async beginLogin(ctx) {
      context = ctx;
      const h = await mapped.beginLogin(ctx);
      return { ...h, done: h.done.then(async result => { prepared = result; await gate; return result; }) };
    } });
  const acquire = vi.fn();
  const facade = createAccountFacade({ db, loginTargets: new LoginTargets(() => {}), adapters: { codebuddy: adapter } as Record<AccountKind, typeof adapter>,
    routeResolver: createRouteResolver({ placeOf: () => 'host', nodeIdOfNamespace: () => null }),
    vmLifecycle: { acquire } as unknown as AccountFacadeDeps['vmLifecycle'], loginTimeoutMs: timeout,
    checkUsage: () => ({ running: 0, boundSessions: 0, isDefault: false, delegateDefault: [] }),
    management: {} as never, updateLimit: vi.fn(), onDelegateDefaultChanged: vi.fn(), purgeAccount: vi.fn(), checkRoute: vi.fn(), readNetworkBinding: vi.fn(), setNetworkBinding: vi.fn(), clearNetworkBinding: vi.fn() });
  teardown = async () => {
    release(); await facade.dispose(); manager.dispose(); db.close();
    expect(acquire).not.toHaveBeenCalled();
    expect(children.every(c => c.proc.exitCode !== null)).toBe(true);
    if (path.dirname(tmp) === os.tmpdir() && path.basename(tmp).startsWith('cosyee-login-codebuddy-')) fs.rmSync(tmp, { recursive: true, force: true });
  };
  const start = async (accountId?: string) => {
    const flow = facade.startLogin({ kind: family, route, method: 'browser', label: 'B', accountId }).flowId;
    await vi.waitFor(() => expect(!!facade.getLogin(flow)?.waiting?.url).toBe(true), { interval: 5 });
    return flow;
  };
  const wait = (id: string, status: string) => vi.waitFor(() => expect(facade.getLogin(id)?.status).toBe(status), { interval: 5 });
  return { tmp, root, before, deps, manager, db, changed, facade, start, wait, children, release, prepared: () => prepared, context: () => context };
}

const vmRoute = { place: 'vm', vmId: 'legacy', via: 'direct' } as const;

async function guestSetup(timeout = 5000, missing = false) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-login-codebuddy-vm-'));
  vi.stubEnv('COSYEE_HOME', tmp);
  vi.stubEnv('COSYEE_CODEBUDDY_ACCOUNTS_DIR', path.join(tmp, 'host'));
  vi.stubEnv('CODEBUDDY_API_KEY', 'discard');
  vi.stubEnv('HTTPS_PROXY', 'discard');
  expect(shared.supportsVm(family)).toBe(true);
  const vm = await syntheticVm(family);
  const listen = vi.spyOn(Server.prototype, 'listen').mockImplementation(() => { throw new Error('不应监听端口'); });
  const db = new AccountDatabase({ file: ':memory:' });
  const store = Object.create(StateStore.prototype, { accountDb: { value: db }, state: { get: () => db.legacyFields() } }) as StateStore;
  store.isAccountDisabled = (family, id) => !!db.get({ family, id })?.disabled;
  const unused = vi.fn((): never => { throw new Error('不应使用本机'); });
  const network = new NamespaceNetworks({} as never, unused);
  const jobs: ReturnType<typeof browser>[] = [];
  const staged = new Map<string, string>(), liveTokens = new Map<string, string>();
  const sentinel = 'sentinel-guest-only';
  const events: unknown[] = [];
  for (const level of ['warn','log','error','info'] as const) vi.spyOn(console, level).mockImplementation((...values) => { events.push(values); });
  const options = { lost: false, offline: false };
  const rollback: string[] = [];
  let identity = '', generation = 0;
  const repository = new GuestStore(db, 'legacy', (async (req, o) => {
    expect(o.start).toBe(false);
    events.push(req);
    if (options.offline) return { ok: false, error: 'vm_not_running' };
    if (req.op === 'rollback') { rollback.push(req.txId); staged.delete(req.txId); }
    if (req.op === 'commit') {
      expect(opened).toBe(0);
      liveTokens.set(req.accountId, staged.get(req.txId)!); staged.delete(req.txId); generation++;
      if (options.lost) return { ok: false, error: 'disconnected' };
    }
    return { ok: true, result: { generation, txGeneration: generation, state: 'committed' } };
  }) as GuestRequest);
  let leases = 0, pages = 0, opened = 0, live = 0, dir = '';
  let shutdown = () => {};
  let readPage: () => string | null = () => null;
  const vmUse = { acquire: async () => { leases++; return { release() { leases--; } }; } };
  const sandbox = loginSandbox('local', {
    network, vmUse, paths: { toGuest: unused, toHost: unused },
    host: { open: async ({ site, namespaceId, updateCli }) => {
      if (missing) throw fault('VM_CLI_REQUIRED', shared.VM_CLI_REQUIRED_MESSAGE);
      expect(updateCli).toBe(true);
      const target = network.loginTarget(namespaceId)!;
      expect(target.dir).toBeUndefined();
      dir = target.guest!.txId;
      expect(site.guestAccount).toEqual({ txId: dir });
      expect(site.mounts).toEqual([]);
      expect(site.home).toBe('/home/self');
      const { a, b } = memoryLink();
      shutdown = () => b.close(); opened++;
      return { link: a, mount: unused, close: async () => { opened--; a.close(); } };
    } },
    connect: async link => ({ driver: {} as never, spawn: async (command, args, opts) => {
      expect([command, ...args]).toEqual(['codebuddy', '--acp']);
      events.push([command,args,opts?.env]);
      expect(isDeepStrictEqual(opts?.env, { HOME: '/home/self', CODEBUDDY_CONFIG_DIR: '/home/self/.codebuddy' })).toBe(true);
      const job = browser(dir, jobs.length + 1, uid => { identity = uid; staged.set(dir, sentinel + dir); });
      jobs.push(job); live++;
      const exited = new Promise<{ code: number; signal: null }>(resolve => job.proc.once('close', code => {
        setTimeout(() => { live--; resolve({ code, signal: null }); }, 20);
      }));
      link.onState(() => job.proc.kill());
      return { child: job.proc as unknown as ChildProcess, pid: 0, exited, stop: async () => { job.proc.kill(); await exited; } };
    } }),
  }, {} as never, async () => ({ guestInstall: async () => ({}) }) as never);
  const changed = vi.fn();
  const manager = new CodeBuddyAccounts({ store, onChanged: changed, resolveCodeBuddy: () => null, spawnAcp: unused,
    loginBlocked: unused, localCredFile: unused, vmLogin: {
      start: (id, signal) => sandbox.start(family, id, signal),
      page: login => { pages++; readPage = login.page; return { url: 'local-page', end: async () => { pages--; } }; },
    } });
  db.subscribe(e => { if (e.keys.length) changed(); });
  const h = loginFacade(family, manager, db, { loginTargets: network.loginTargets, loginTimeoutMs: timeout, vmLifecycle: vmUse as never,
    guest: { store: () => repository, login: () => ({
      start: (id, signal) => sandbox.start(family, id, signal), profile: async () => ({ identityHash: hashUid(identity) }),
      page: login => { pages++; readPage = login.page; return { url: 'local-page', end: async () => { pages--; } }; },
    }) },
  });
  teardown = async () => {
    await h.facade.dispose(); manager.dispose();
    expect(JSON.stringify([events, db.snapshot(), db.guestIntents('legacy')]).includes(sentinel)).toBe(false);
    db.close(); await vm.dispose();
    for (const entry of fs.readdirSync(tmp, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) expect(fs.readFileSync(path.join(entry.parentPath, entry.name)).includes(sentinel)).toBe(false);
    }
    if (path.dirname(tmp) === os.tmpdir() && path.basename(tmp).startsWith('cosyee-login-codebuddy-vm-')) fs.rmSync(tmp, { recursive: true, force: true });
    expect(vm.hostIO).toEqual([]);
    expect(vi.mocked(processes.spawn).mock.calls.length).toBe(0);
    expect([unused.mock.calls.length, listen.mock.calls.length, leases, pages, opened, live]).toEqual([0, 0, 0, 0, 0, 0]);
  };
  const start = async (accountId?: string, relocate = false) => {
    let flow: string;
    if (accountId && relocate) {
      const result = await h.facade.setRoute(accountId, vmRoute, family, { login: { method: 'browser' } });
      if (result.status !== 'login-started') throw new Error('需要登录');
      flow = result.flow.flowId;
    } else flow = h.start({ route: vmRoute, method: 'browser', accountId });
    await h.wait(flow, 'waiting');
    const waiting = h.facade.getLogin(flow)!.waiting!;
    expect(!!waiting.openIn && waiting.url === 'local-page' && !!readPage()).toBe(true);
    const job = jobs.at(-1)!;
    expect(fs.existsSync(credFileIn(job.dir))).toBe(false);
    return { ...job, flow, shutdown, async wait(success: boolean) {
      const view = await h.wait(flow, success ? 'done' : 'failed');
      expect([leases, pages, opened, live, h.facade.activeStagingDirs().size]).toEqual([0, 0, 0, 0, 0]);
      return view.accountId!;
    } };
  };
  return { ...h, begin: h.start, start, manager, db, changed, tmp, repository, staged, rollback, liveTokens, options };
}

it('客体启动返回前取消：收到迟到的进程后先停止，真实退出后才完成清理', async () => {
  const s = setup();
  vi.stubEnv('COSYEE_HOME', s.tmp);
  const flowId = 'late-start';
  const { dir } = staging.allocateStagingDir({ root: vmAccountRoot(family), family, db: s.db, flowId, mark: true });
  const child = browser(dir, 1).proc;
  let started!: () => void, exit!: () => void;
  const pending = new Promise<void>(resolve => { started = resolve; });
  const exited = new Promise<{ code: number; signal: null }>(resolve => { exit = () => resolve({ code: 0, signal: null }); });
  // stop 只确认收到停止指令，不能替代 exited。
  const stop = vi.fn(async () => { child.kill(); });
  const start = vi.fn(async () => {
    await pending;
    return { child: child as unknown as ChildProcess, pid: 0, stop, exited };
  });
  const manager = new CodeBuddyAccounts({ ...s.deps, vmLogin: { start, page: vi.fn() } });
  try {
    const handle = await manager.beginAccountLogin({ accountId: path.basename(dir), dir, flowId, kind: family,
      route: vmRoute, method: 'browser', mode: 'add', signal: new AbortController().signal, onWaiting: vi.fn(),
      vmLogin: { dir, browser: 'vm' } });
    expect(start).toHaveBeenCalledOnce();
    const settled = vi.fn();
    const done = handle.done.then(settled, error => { settled(); return error; });
    handle.cancel();
    const cleanup = Promise.resolve(handle.cleanup!()).then(settled);
    started();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(stop).toHaveBeenCalledOnce();
    expect(child.exitCode).not.toBeNull();
    expect(settled).not.toHaveBeenCalled();
    exit();
    expect(await done).toMatchObject({ message: '已取消' });
    await cleanup;
    expect(settled).toHaveBeenCalledTimes(2);
  } finally { started(); exit(); manager.dispose(); }
});

it('客体重登失败只由门面按流程标记清理暂存目录，管理器不提前尝试删除', async () => {
  const r = await guestSetup();
  const first = await r.start();
  first.finish();
  const id = await first.wait(true);
  const job = await r.start(id);
  const discard = vi.spyOn(staging, 'discardStagingDir');
  job.proc.kill();
  await job.wait(false);
  expect(discard).not.toHaveBeenCalled();
  expect(r.rollback).toEqual([job.dir]);
  expect(r.staged.size).toBe(0);
  expect(r.liveTokens.get(id)).toContain(first.dir);
});

it.each(['成功', '失败', '取消', '超时', '虚拟机停止', '应用退出'])('虚拟机网页登录新增和重登：%s', async reason => {
  const r = await guestSetup(reason === '超时' ? 350 : 5000);
  const success = reason === '成功';
  const first = await r.start();
  first.finish();
  const id = await first.wait(true);
  const key = { family, id } as const;
  expect(r.db.get(key)?.place).toBe('vm');
  expect(r.manager.reloginProblem(id)).toBeNull();
  expect(r.db.get(key)).toMatchObject({ dir: null, guest: { generation: 1, engine: family } });
  const old = r.liveTokens.get(id);
  expect(old).toContain(first.dir);
  for (const target of [undefined, id]) {
    if (!target && (success || reason === '应用退出')) continue;
    const before = r.db.snapshot();
    const job = await r.start(target);
    expect(job.dir).not.toBe(first.dir);
    if (success) job.finish();
    if (reason === '失败') job.proc.kill();
    if (reason === '取消') await r.facade.cancelLogin(job.flow);
    if (reason === '虚拟机停止') job.shutdown();
    if (reason === '应用退出') await r.facade.dispose();
    await job.wait(success);
    expect(accountUseCount(r.db, key)).toBe(0);
    expect(fs.existsSync(job.dir)).toBe(false);
    expect(old === r.liveTokens.get(id)).toBe(!success);
    expect(r.changed).toHaveBeenCalledTimes(success ? 2 : 1);
    if (!success) expect(r.db.snapshot()).toEqual(before);
    else expect(r.db.get(key)?.generation).toBe(2);
  }
});

it('客体回执丢失、停机保留样本和离线删除', async () => {
  const r = await guestSetup();
  r.options.lost = true;
  const job = await r.start(); job.finish();
  const id = await job.wait(true), key = { family, id } as const;
  expect(r.db.guestIntents('legacy')).toEqual([]);
  expect(r.manager.accountFor(id)?.guest?.accountId).toBe(id);
  r.manager.setLabel(id, '新名字');
  r.manager.noteQuota(id, { model: 'one', percent: 10, resetAt: null }, 1);
  const sample = r.db.get(key)?.observation;
  expect(sample?.quota.value).toBeTruthy();
  r.options.offline = true;
  await expect(r.manager.testAccount(id)).rejects.toThrow('虚拟机未运行');
  expect(await r.manager.refreshSnapshot(id, 1, new AbortController().signal)).toBe(false);
  expect(r.db.get(key)?.observation).toEqual(sample);
  await r.manager.remove(id);
  await expect(r.repository.recover()).rejects.toThrow('虚拟机未运行');
  expect(r.db.guestIntents('legacy')).toMatchObject([{ operation: 'purge', accountId: id }]);
});

it.each(['host','vm'] as const)('拒绝 %s 位置已授权的身份', async place => {
  const r = await guestSetup();
  if (place === 'host') {
    const dir = path.join(r.tmp, 'host', 'original');
    writeCred(credFileIn(dir), 'one', 1);
    r.db.write([{ op: 'add', family, place, directoryPlace: place, account: { id: 'original', dir, label: '原账号', createdAt: 1 } }]);
  } else {
    const store = new GuestStore(r.db, 'other', (async () => ({ ok: true, result: { generation: 1, state: 'committed', txId: 'test' } })) as GuestRequest);
    await (await store.begin('original', family)).commit({ label: '原账号', identityHash: hashUid('one')! });
  }
  const job = await r.start(); job.finish(); await job.wait(false);
  expect(r.rollback).toEqual([job.dir]);
  expect(r.db.listFamily(family)).toHaveLength(1);
});

it('旧账号拒绝运行，重登发布后只清理认证与登出标记', async () => {
  const r = await guestSetup(), id = 'original', dir = path.join(vmAccountRoot(family), id);
  const file = credFileIn(dir);
  writeCred(file, 'old', 1);
  const files = [file, file+'.logged-out', file+'.logout-origin.json'];
  for (const marker of files.slice(1)) fs.writeFileSync(marker, 'old');
  const keep = path.join(dir, '.codebuddy', 'projects', 'keep');
  fs.mkdirSync(path.dirname(keep), { recursive: true }); fs.writeFileSync(keep, 'keep');
  r.db.write([{ op: 'add', family, place: 'vm', vmId: 'legacy', directoryPlace: 'vm', account: { id, dir, label: '', createdAt: 1 } }]);
  expect(r.manager.accountFor(id)).toBeNull();
  await expect(r.manager.testAccount(id)).rejects.toThrow('重新登录');
  const job = await r.start(id); job.finish(); await job.wait(true);
  expect(files.some(f => fs.existsSync(f))).toBe(false);
  expect(fs.readFileSync(keep, 'utf8')).toBe('keep');
});

it('本机账号拒绝换到虚拟机', async () => {
  const r = await guestSetup();
  const id = 'original';
  const dir = path.join(r.tmp, 'host', id);
  writeCred(credFileIn(dir), 'one', 1);
  const identityHash = (await r.manager.inspectAccountDir(dir, 'host')).identityHash!;
  r.db.write([{ op: 'add', family, place: 'host', directoryPlace: 'host', account: { id, dir, label: '', createdAt: 1, source: 'browser', identityHash } }]);
  const before = r.db.snapshot();
  await expect(r.start(id, true)).rejects.toMatchObject({ code: 'ACCOUNT_ROUTE_FIXED' });
  expect(r.db.snapshot()).toEqual(before);
});

it('虚拟机不提供导入，手工请求也拒绝；缺命令行只提示安装', async () => {
  const r = await guestSetup(5000, true);
  const methods = r.facade.capabilities(family).loginMethods;
  expect(methods.filter(m => m.places.includes('vm')).map(m => m.id)).toEqual(['browser']);
  const before = r.db.snapshot();
  const denied = await r.wait(r.begin({ route: vmRoute, method: 'importLocal' }), 'failed');
  expect(denied.error?.includes('不能导入')).toBe(true);
  const host = await r.wait(r.begin({ method: 'browser' }), 'failed');
  expect(host.error?.includes('没有安装 CodeBuddy Code')).toBe(true);
  const missing = await r.wait(r.begin({ route: vmRoute, method: 'browser' }), 'failed');
  expect(missing.error === shared.VM_CLI_REQUIRED_MESSAGE).toBe(true);
  expect(r.db.snapshot()).toEqual(before);
});

it('未装配虚拟机登录、登记位置不符或暂存标记不符时不启动进程', async () => {
  const s = setup();
  const dir = path.join(s.tmp, 'outside');
  const ctx: AdapterLoginContext = { accountId: 'original', dir, flowId: 'flow', kind: family, route: vmRoute,
    method: 'browser', mode: 'add', signal: new AbortController().signal, onWaiting: vi.fn(), vmLogin: { dir, browser: 'vm' } };
  await expect(s.manager.beginAccountLogin(ctx)).rejects.toThrow('虚拟机登录不可用');
  const start = vi.fn();
  const manager = new CodeBuddyAccounts({ ...s.deps, vmLogin: { start, page: vi.fn() } });
  try {
    await expect(manager.beginAccountLogin(ctx)).rejects.toThrow('虚拟机登录目录不可用');
    vi.stubEnv('COSYEE_HOME', s.tmp);
    const isolated = path.join(s.tmp, 'engine-isolated', 'accounts', family, ctx.accountId);
    fs.mkdirSync(isolated, { recursive: true });
    await expect(manager.beginAccountLogin({ ...ctx, dir: isolated, vmLogin: { dir: isolated, browser: 'vm' } })).rejects.toThrow('虚拟机登录目录不可用');
    expect(start).not.toHaveBeenCalled();
    expect(s.children).toHaveLength(0);
  } finally { manager.dispose(); }
});

it('本机仍以原命令、参数、环境启动网页登录', async () => {
  const s = setup();
  const child = browser(path.join(s.tmp, 'host'), 1);
  const spawn = vi.mocked(processes.spawn).mockReturnValueOnce(child.proc as unknown as ChildProcess);
  const manager = new CodeBuddyAccounts({ ...s.deps, spawnAcp: undefined, resolveCodeBuddy: () => 'fake.exe' });
  const h = loginFacade(family, manager, s.db);
  try {
    const flow = h.start({ method: 'browser' });
    await h.wait(flow, 'waiting');
    const [command, args, options] = spawn.mock.calls[0]!;
    expect([command, args, options?.cwd]).toEqual(['fake.exe', ['--acp'], os.tmpdir()]);
    const home = path.dirname(options!.env!.CODEBUDDY_CONFIG_DIR!);
    expect(path.dirname(home)).toBe(s.root);
    expect(isDeepStrictEqual(options!.env, codebuddyAcpSpawnEnv(codebuddyAccountEnv(home)))).toBe(true);
    await h.facade.cancelLogin(flow);
  } finally { await h.facade.dispose(); manager.dispose(); }
});

it('网页协议关闭进程后才交付；重登失败不改变原文件和账号行', async () => {
  const s = setup();
  const { start, manager, db, changed, facade, wait, children } = s;
  const flow = await start();
  const busy = async () => {
    const blocked = facade.startLogin({ ...options, kind: family, route }).flowId;
    await wait(blocked, 'failed');
    expect(facade.getLogin(blocked)?.error).toMatch(/已有一个登录/);
  };
  await busy();
  const c = children[0]!;
  c.proc.kill.mockImplementationOnce(() => {});
  c.finish(); await vi.waitFor(() => expect(c.proc.kill).toHaveBeenCalled());
  expect(s.prepared()).toBeUndefined();
  await busy();
  c.proc.kill(); await vi.waitFor(() => expect(s.prepared()).toBeDefined());
  expect(c.proc.exitCode).not.toBeNull();
  expect(hasStagingMarker(c.dir)).toBe(true);
  expect(db.snapshot()).toEqual(s.before);
  expect(changed).not.toHaveBeenCalled();
  s.release(); await wait(flow, 'done');
  const id = facade.getLogin(flow)!.accountId!;
  const key = { family, id } as const;
  expect(manager.reloginProblem(id)).toBeNull();
  expect(db.get(key)).toMatchObject({ label: 'B', source: 'browser', dir: c.dir });
  expect((await manager.inspectAccountDir(c.dir, 'host')).identityHash).toBe(db.get(key)?.identityHash);
  expect(hasStagingMarker(c.dir)).toBe(false);
  const file = credFileIn(c.dir);
  const old = fs.readFileSync(file);
  for (const mode of ['failure', 'cancel', 'identity', 'occupied', 'write', 'success']) {
    const release = mode === 'occupied' ? occupyIdentity(db, key) : undefined;
    const retry = await start(id);
    const child = children.at(-1)!;
    expect(old.equals(fs.readFileSync(file))).toBe(true);
    const spy = vi.spyOn(db, 'write');
    if (mode === 'write') spy.mockImplementationOnce(() => { throw new Error('写入失败'); });
    if (mode === 'cancel') await facade.cancelLogin(retry);
    else if (mode === 'failure') child.proc.kill();
    else child.finish(mode === 'identity' ? 'other' : 'one');
    await wait(retry, mode === 'success' ? 'done' : 'failed');
    spy.mockRestore();
    release?.();
    expect(old.equals(fs.readFileSync(file))).toBe(mode !== 'success');
    expect(accountUseCount(db, key)).toBe(0);
    expect(fs.existsSync(child.dir)).toBe(false);
    expect(db.get(key)?.generation).toBe(mode === 'success' ? 2 : 1);
    expect(changed).toHaveBeenCalledTimes(mode === 'success' ? 2 : 1);
  }
  db.write([{ op: 'active', family, id }]);
  changed.mockClear();
  const mapped = loginDeps(family, manager, db);
  await mapped.setActive(null); await mapped.setActive(null);
  expect(db.snapshot().active.codebuddy).toBeNull();
  expect(changed).toHaveBeenCalledTimes(1);
});

it.each(['failure', 'cancel', 'timeout', 'restart'])('新增 %s 清理目录和进程', async mode => {
  const s = setup(mode === 'timeout' ? 200 : 5000);
  const flow = await s.start();
  const c = s.children[0]!;
  if (mode === 'failure') c.proc.kill();
  if (mode === 'restart') {
    c.finish(); await vi.waitFor(() => expect(s.prepared()).toBeDefined());
    const fresh = new CodeBuddyAccounts(s.deps); fresh.init(); fresh.dispose();
    expect(fs.existsSync(c.dir)).toBe(false);
  }
  if (mode === 'cancel' || mode === 'restart') await s.facade.cancelLogin(flow);
  await s.wait(flow, 'failed');
  expect(fs.existsSync(c.dir)).toBe(false);
  expect(s.db.snapshot()).toEqual(s.before);
  expect(s.changed).not.toHaveBeenCalled();
  expect(s.facade.listLogins()).toEqual([]);
});

it('门面导入一次通知；跨位置登录不覆盖原账号', async () => {
  const s = setup();
  s.release();
  const first = s.facade.startLogin({ ...options, kind: family, route }).flowId;
  await s.wait(first, 'done');
  const old = s.facade.getLogin(first)!;
  expect(old).toMatchObject({ status: 'done', error: null });
  expect(old.waiting).toBeUndefined();
  expect(s.changed).toHaveBeenCalledTimes(1);
  const key = { family, id: old.accountId! } as const;
  expect(s.db.get(key)).toMatchObject({ label: 'A', source: 'importLocal' });
  s.db.write([{ op: 'place', key, place: 'vm', vmId: 'legacy' }, { op: 'patch', key, patch: { maxRuns: 3 } }]);
  const flow = s.facade.startLogin({ ...options, kind: family, route }).flowId;
  await s.wait(flow, 'failed');
  expect(s.facade.getLogin(flow)?.code).toBe('ACCOUNT_ALREADY_AUTHORIZED');
  const next = await s.start();
  await expect(s.manager.beginAccountLogin(s.context())).rejects.toMatchObject({ error: { code: 'CONFLICT', retryable: true } });
  await s.facade.cancelLogin(next);
  await s.wait(next, 'failed');
  const result = s.prepared()!;
  expect(result.label).toBe('A');
  expect(s.db.get(key)?.maxRuns).toBe(3);
  expect(fs.existsSync(result.dir)).toBe(false);
});
