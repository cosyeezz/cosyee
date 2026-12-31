import { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as shared from '@cosyee/shared';
import { Server, Socket } from 'node:net';
import { NamespaceNetworks } from '../egress/network.js';
import { memoryLink } from '../vm/testkit.js';
import { loginSandbox } from './loginSandbox.js';
import { vmAccountRoot } from './isolated.js';
import { fault } from '../engine/contract.js';
import { PI_LOGIN_HELPER_SOURCE } from '../delegate/piLoginHelper.js';
import { piPlacement } from '../engine/host/piPlacement.js';
import { piAccountEnv } from './pi-env.js';
import { StateStore } from '../workspaces.js';
import { accountUseCount } from './account-purge.js';
import { loginDeps, loginFacade, occupyIdentity } from './managerLoginTestHelper.js';
import { createPiAdapter } from './adapters/pi.js';
import { AccountDatabase } from './database.js';
import { LoginTargets } from './loginTargets.js';
import { createAccountFacade, type AccountFacadeDeps } from './facade.js';
import * as staging from './loginStaging.js';
import { PiAccounts } from './pi.js';
import { GuestStore, type GuestRequest } from './guestStore.js';
import { guestRuntimeSite } from './guestSessions.js';
import { readCustomModels, readPiCustomRange } from './pi-status.js';
import { createRouteResolver } from './route.js';
import type { AdapterLoginContext, AdapterLoginOutcome } from './types.js';

const { hasStagingMarker } = staging;
const family = 'pi';
const route = { place: 'host' } as const;
const options = { method: 'apiKey', provider: 'anthropic', apiKey: 'synthetic', label: 'A' };
let teardown: () => Promise<void>;
afterEach(async () => {
  try { await teardown(); } finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
});

function setup(timeout = 5000) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-login-pi-'));
  const root = path.join(tmp, 'accounts');
  const providers = path.join(tmp, 'node_modules/@earendil-works/pi-ai/dist/providers');
  fs.mkdirSync(providers, { recursive: true });
  fs.writeFileSync(path.join(providers, 'anthropic.js'), '');
  const db = new AccountDatabase({ file: ':memory:' });
  const initial = db.snapshot().accounts.length;
  const store = Object.create(StateStore.prototype, {
    accountDb: { value: db }, state: { get: () => db.legacyFields() },
    isAccountDisabled: { value: () => false }, isShownInQuota: { value: () => true },
    getAccountMaxRunsOverride: { value: () => undefined },
  }) as StateStore;
  const changed = vi.fn();
  const children: ReturnType<typeof child>[] = [];
  function child(file: string) {
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null as number | null, signalCode: null, kill: vi.fn(() => close(1)) });
    function close(code: number) { proc.exitCode = code; proc.emit('close', code); }
    const finish = (accountId = 'one') => {
      fs.writeFileSync(file, JSON.stringify({ anthropic: { type: 'oauth', access: `fake-${children.length}`, accountId } }));
      close(0);
    };
    return { proc, finish, close, dir: path.dirname(file) };
  }
  const launches: { argv: string[]; env: NodeJS.ProcessEnv }[] = [];
  const deps = { store, onChanged: changed, accountsRoot: () => root, fetchModels: vi.fn(async () => ['auto']),
    resolvePi: () => ({ pkgRoot: tmp, cliJs: path.join(tmp, 'dist/cli.js'), rawPath: 'fake', installKind: 'npm' as const }),
    spawnHelper: (argv: string[], env: NodeJS.ProcessEnv) => {
      launches.push({ argv, env });
      const c = child(env.COSYEE_PI_LOGIN_AUTH!);
      children.push(c);
      return c.proc as unknown as ChildProcess;
    } };
  const manager = new PiAccounts(deps);
  let prepared: AdapterLoginOutcome | undefined;
  let context!: AdapterLoginContext;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const mapped = loginDeps(family, manager, db);
  const adapter = createPiAdapter({ ...mapped, rootDir: () => root,
    async beginLogin(ctx) {
      context = ctx;
      const h = await mapped.beginLogin(ctx);
      return { ...h, done: h.done.then(async result => { prepared = result; await gate; return result; }) };
    } });
  const acquire = vi.fn();
  const facade = createAccountFacade({ db, loginTargets: new LoginTargets(() => {}), adapters: { pi: adapter } as Record<import('@cosyee/shared').AccountKind, typeof adapter>,
    routeResolver: createRouteResolver({ placeOf: () => 'host', nodeIdOfNamespace: () => null }),
    vmLifecycle: { acquire } as unknown as AccountFacadeDeps['vmLifecycle'], loginTimeoutMs: timeout,
    checkUsage: () => ({ running: 0, boundSessions: 0, isDefault: false, delegateDefault: [] }),
    management: {} as never, updateLimit: vi.fn(), onDelegateDefaultChanged: vi.fn(), purgeAccount: vi.fn(), checkRoute: vi.fn(), readNetworkBinding: vi.fn(), setNetworkBinding: vi.fn(), clearNetworkBinding: vi.fn() });
  teardown = async () => {
    release(); await facade.dispose(); manager.dispose(); db.close();
    expect(acquire).not.toHaveBeenCalled();
    expect(children.every(c => c.proc.exitCode !== null)).toBe(true);
    if (path.dirname(tmp) === os.tmpdir() && path.basename(tmp).startsWith('cosyee-login-pi-')) fs.rmSync(tmp, { recursive: true, force: true });
  };
  const start = (accountId?: string) => facade.startLogin({ kind: family, route, method: 'oauth', provider: 'anthropic', label: 'A', accountId }).flowId;
  const wait = (id: string, status: string) => vi.waitFor(() => expect(facade.getLogin(id)?.status).toBe(status), { interval: 5 });
  return { initial, tmp, root, deps, manager, db, changed, facade, start, wait, children, release, launches, prepared: () => prepared, context: () => context };
}

it.each(['oauth', 'apiKey', 'custom'])('本机 %s 不改变助手参数和环境', async method => {
  const s = setup(); s.release();
  const flow = s.facade.startLogin({ ...options, kind: family, route, method, baseUrl: 'https://example.invalid/v1' }).flowId;
  if (method === 'oauth') {
    await s.wait(flow, 'waiting');
    const c = s.children[0]!;
    expect(s.launches[0]?.argv).toEqual(['--input-type=module', '-e', PI_LOGIN_HELPER_SOURCE]);
    const expected = { ...piAccountEnv(c.dir, process.env), COSYEE_PI_LOGIN_MODULE: path.join(s.tmp, 'node_modules/@earendil-works/pi-ai/dist/providers/anthropic.js'),
      COSYEE_PI_LOGIN_EXPORT: 'anthropicProvider', COSYEE_PI_LOGIN_PROVIDER: 'anthropic', COSYEE_PI_LOGIN_AUTH: path.join(c.dir, 'auth.json') };
    expect(Object.keys(s.launches[0]!.env).length === Object.keys(expected).length && Object.entries(expected).every(([k, v]) => s.launches[0]!.env[k] === v)).toBe(true);
    c.finish();
  } else expect(s.launches.length).toBe(0);
  await s.wait(flow, 'done');
});

it('OAuth 提问、双向占位、提交前无副作用，重登失败原样恢复', async () => {
  const s = setup();
  const { start, manager, db, changed, facade, wait, children } = s;
  const flow = start();
  await wait(flow, 'waiting');
  await expect(manager.beginAccountLogin(s.context())).rejects.toMatchObject({ error: { code: 'CONFLICT', retryable: true } });
  const c = children[0]!;
  c.proc.stdout.write(JSON.stringify({ t: 'prompt', id: 'q', kind: 'secret', message: '回答' }) + '\n');
  expect(facade.getLogin(flow)?.waiting?.prompt?.id).toBe('q');
  await facade.submitLoginAnswer(flow, { promptId: 'q', value: 'synthetic' });
  expect(JSON.parse(String(c.proc.stdin.read())).id).toBe('q');
  c.finish();
  await vi.waitFor(() => expect(s.prepared()).toBeDefined());
  expect(hasStagingMarker(c.dir)).toBe(true);
  expect(db.snapshot().accounts).toHaveLength(s.initial);
  expect(db.snapshot().active.pi).toBeNull();
  expect(changed).not.toHaveBeenCalled();
  s.release(); await wait(flow, 'done');
  expect(manager.list()).not.toHaveProperty('login');
  expect(facade.listLogins()).toEqual([]);
  const id = facade.getLogin(flow)!.accountId!;
  const key = { family, id } as const;
  expect(manager.reloginProblem(id)).toBeNull();
  expect(db.get(key)).toMatchObject({ label: 'A', provider: 'anthropic', authType: 'oauth', dir: c.dir });
  expect((await manager.inspectAccountDir(c.dir, 'host')).identityHash).toBe(db.get(key)?.identityHash);
  expect(hasStagingMarker(c.dir)).toBe(false);
  const file = path.join(c.dir, 'auth.json');
  const old = fs.readFileSync(file);
  for (const mode of ['failure', 'cancel', 'occupied', 'identity', 'write', 'success']) {
    const release = mode === 'occupied' ? occupyIdentity(db, key) : undefined;
    if (mode === 'identity') db.write([{ op: 'patch', key, patch: { identityHash: null } }]);
    const retry = start(id); await wait(retry, 'waiting');
    const child = children.at(-1)!;
    expect(old.equals(fs.readFileSync(file))).toBe(true);
    const spy = vi.spyOn(db, 'write');
    if (mode === 'write') spy.mockImplementationOnce(() => { throw new Error('写入失败'); });
    // 换入凭据到写库期间账号必须算登录占用，否则引擎会读到半套凭据。
    const held: unknown[] = [];
    const real = AccountDatabase.prototype.write.bind(db);
    if (mode === 'success') spy.mockImplementation(changes => {
      held.push([manager.isLoggingIn(id), accountUseCount(db, key)]);
      return real(changes);
    });
    if (mode === 'cancel') await facade.cancelLogin(retry);
    else if (mode === 'failure') child.close(1);
    else child.finish(mode === 'identity' ? 'other' : 'one');
    await wait(retry, mode === 'success' ? 'done' : 'failed');
    expect(manager.list()).not.toHaveProperty('login');
    expect(facade.listLogins()).toEqual([]);
    spy.mockRestore();
    release?.();
    if (mode === 'success') expect(held[0]).toEqual([true, 1]);
    expect(manager.isLoggingIn(id)).toBe(false);
    expect(old.equals(fs.readFileSync(file))).toBe(mode !== 'success');
    expect(accountUseCount(db, key)).toBe(0);
    expect(fs.existsSync(child.dir)).toBe(false);
    expect(changed).toHaveBeenCalledTimes(mode === 'success' ? 2 : 1);
  }
});

it.each(['failure', 'cancel', 'timeout', 'restart'])('新增 %s 清理目录和进程', async mode => {
  const s = setup(mode === 'timeout' ? 150 : 5000);
  const flow = s.start(); await s.wait(flow, 'waiting');
  const c = s.children[0]!;
  if (mode === 'failure') c.close(1);
  if (mode === 'restart') {
    c.finish(); await vi.waitFor(() => expect(s.prepared()).toBeDefined());
    const fresh = new PiAccounts(s.deps); fresh.init(); fresh.dispose();
    expect(fs.existsSync(c.dir)).toBe(false);
  }
  if (mode === 'cancel') {
    c.proc.kill.mockImplementationOnce(() => {});
    const cancelled = s.facade.cancelLogin(flow);
    await vi.waitFor(() => expect(c.proc.kill).toHaveBeenCalled());
    expect(fs.existsSync(c.dir)).toBe(true);
    await expect(s.manager.beginAccountLogin({ ...s.context(), signal: new AbortController().signal })).rejects.toMatchObject({ error: { code: 'CONFLICT', retryable: true } });
    c.close(1);
    await cancelled;
  }
  if (mode === 'restart') await s.facade.cancelLogin(flow);
  await s.wait(flow, 'failed');
  expect(fs.existsSync(c.dir)).toBe(false);
  expect(s.db.snapshot().accounts).toHaveLength(s.initial);
  expect(s.db.snapshot().active.pi).toBeNull();
  expect(s.changed).not.toHaveBeenCalled();
  expect(s.facade.listLogins()).toHaveLength(0);
});

it.each(['apiKey', 'custom'])('提交后通知一次；%s 相同密钥可独立使用', async method => {
  const s = setup(); s.release();
  const options = { method, provider: 'anthropic', apiKey: 'synthetic', label: 'A',
    ...(method === 'custom' ? { baseUrl: 'https://example.invalid/v1' } : {}) };
  const first = s.facade.startLogin({ ...options, kind: family, route }).flowId;
  await s.wait(first, 'done');
  expect(s.changed).toHaveBeenCalledTimes(1);
  const key = { family, id: s.facade.getLogin(first)!.accountId! } as const;
  expect(s.db.get(key)).toMatchObject({ label: 'A', authType: method });
  if (method === 'apiKey') expect(s.db.get(key)?.provider).toBe('anthropic');
  s.db.write([{ op: 'place', key, place: 'vm', vmId: 'legacy' }, { op: 'patch', key, patch: { maxRuns: 3 } }]);
  const flow = s.facade.startLogin({ ...options, kind: family, route }).flowId;
  await s.wait(flow, 'done');
  const id2 = s.facade.getLogin(flow)!.accountId!;
  expect(id2).not.toBe(key.id);
  expect(s.facade.list(family).map(row => row.authClass)).toEqual(['api', 'api']);
  expect(s.db.get(key)?.dir).not.toBe(s.db.get({ family, id: id2 })?.dir);
  const another = s.start();
  await s.wait(another, 'waiting');
  await expect(s.manager.beginAccountLogin(s.context())).rejects.toMatchObject({ error: { code: 'CONFLICT', retryable: true } });
  s.children[0]!.close(1);
  await s.wait(another, 'failed');
  expect(s.db.get(key)?.maxRuns).toBe(3);
});

it.each(['apiKey', 'custom'])('%s 更换密钥更新身份但保留账号编号，清空默认通知一次', async method => {
  const s = setup(); s.release();
  const login = { ...options, kind: family, route, method, ...(method === 'custom' ? { baseUrl: 'https://example.invalid/v1' } : {}) } as const;
  const first = s.facade.startLogin(login).flowId;
  await s.wait(first, 'done');
  const id = s.facade.getLogin(first)!.accountId!;
  const key = { family, id } as const;
  const old = s.db.get(key)!;
  const retry = s.facade.startLogin({ ...login, accountId: id, apiKey: 'synthetic-next' }).flowId;
  await s.wait(retry, 'done');
  expect(s.facade.getLogin(retry)?.accountId).toBe(id);
  const hash = s.db.get(key)!.identityHash;
  expect(hash).toBeTruthy();
  expect(hash).not.toBe(old.identityHash);
  expect((await s.manager.inspectAccountDir(old.dir!, 'host')).identityHash).toBe(hash);
  s.db.write([{ op: 'active', family, id }]);
  s.changed.mockClear();
  const mapped = loginDeps(family, s.manager, s.db);
  await mapped.setActive(null); await mapped.setActive(null);
  expect(s.db.snapshot().active.pi).toBeNull();
  expect(s.changed).toHaveBeenCalledTimes(1);
});

it('自定义接口收到地址、模型范围和密钥，留空自动读取或保留指定范围', async () => {
  const s = setup(); s.release();
  const custom = { kind: family, route, method: 'custom', baseUrl: 'https://example.invalid/v1', apiKey: 'synthetic', label: 'custom' } as const;
  const flow = s.facade.startLogin({ ...custom, extra: { models: ['only'] } }).flowId;
  await s.wait(flow, 'done');
  const id = s.facade.getLogin(flow)!.accountId!;
  const dir = s.db.get({ family, id })!.dir!;
  expect(readPiCustomRange(dir)).toBe('specified');
  expect(s.deps.fetchModels).not.toHaveBeenCalled();
  await s.wait(s.facade.startLogin({ ...custom, accountId: id }).flowId, 'done');
  expect(readCustomModels(dir)?.models).toEqual(['only']);
  await s.wait(s.facade.startLogin({ ...custom, apiKey: 'another' }).flowId, 'done');
  expect(readPiCustomRange(s.prepared()!.dir)).toBe('auto');
  expect(s.deps.fetchModels).toHaveBeenCalledTimes(2);
});

it('Pi 仓库：API 补丁仅走二进制，回执丢失按代次发布，失败保留旧引用，只挂载 sessions', async () => {
  const s = setup();
  vi.stubEnv('COSYEE_HOME', s.tmp);
  const secret = 'sentinel-pi-key';
  let deny = false, puts = 0;
  const unexpected = () => { throw new Error('不应启动登录助手'); };
  const request = async (req: Parameters<GuestRequest>[0], opts: { start: boolean; body?: Uint8Array }) => {
    expect(opts.start).toBe(false);
    expect(JSON.stringify(req)).not.toContain(secret);
    if (req.op === 'put') {
      expect(req.file.name).toBe('pi-login.json');
      expect(JSON.parse(Buffer.from(opts.body!).toString()).key === secret).toBe(true);
      puts++;
      if (deny) return { ok: false, error: 'busy' };
    }
    if (req.op === 'commit') return { ok: false, error: 'busy' };
    return { ok: true, result: { state: 'committed', generation: 1, txGeneration: 1 } };
  };
  const store = new GuestStore(s.db, 'legacy', request as GuestRequest);
  const h = loginFacade(family, s.manager, s.db, {
    vmLifecycle: { acquire: async () => ({ release() {} }) } as never,
    guest: { store: () => store, login: () => ({ start: unexpected, page: unexpected, profile: async () => ({ loggedIn: true }) }) },
  });
  const login = { ...options, apiKey: secret, route: { place: 'vm', vmId: 'legacy', via: 'direct' } } as const;
  try {
    const id = await h.add(login), key = { family, id } as const;
    const row = s.db.get(key)!;
    expect(row).toMatchObject({ dir: null, provider: 'anthropic', guest: { generation: 1, engine: 'pi' } });
    expect(s.manager.accountFor(id)?.guest).toEqual(row.guest);
    const site = await guestRuntimeSite('pi', id, row.guest!, true, true);
    expect(site.mounts.map(m => m.guest)).toEqual(['/home/self/.pi/agent/sessions']);
    deny = true;
    await h.wait(h.start({ ...login, accountId: id }), 'failed');
    expect(puts).toBe(2);
    expect(s.db.get(key)).toEqual(row);
    expect(JSON.stringify([s.db.snapshot(), s.db.guestIntents('legacy'), s.launches])).not.toContain(secret);
    expect(fs.existsSync(path.join(vmAccountRoot(family), id, 'auth.json'))).toBe(false);
    await expect(s.manager.testAccount(id)).rejects.toThrow('虚拟机未运行');
  } finally { await h.facade.dispose(); }
});

function guestAccounts() {
  const s = setup();
  vi.stubEnv('COSYEE_HOME', s.tmp);
  const root = vmAccountRoot(family);
  expect(root).toBe(path.join(s.tmp, 'engine-isolated', 'accounts', family));
  let running = true;
  const active = new Set<string>();
  const manager = new PiAccounts({ ...s.deps, vmRunning: () => running, activeStagingDirs: () => active });
  const cleanup = teardown;
  teardown = async () => { manager.dispose(); await cleanup(); };
  function add(id: string, dir = path.join(root, id)) {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'auth.json');
    fs.writeFileSync(file, JSON.stringify({ anthropic: { type: 'api_key', key: 'synthetic' } }));
    s.db.write([{ op: 'add', family, place: 'vm', vmId: 'legacy', directoryPlace: path.dirname(dir) === root ? 'vm' : 'host', account: {
      id, dir, label: '', provider: 'anthropic', authType: 'apiKey', createdAt: s.db.revision + 1,
    } }]);
    return { id, dir, file, key: { family, id } as const };
  }
  return { ...s, root, manager, add, active, setRunning: (value: boolean) => { running = value; } };
}

it('登记为虚拟机的账号不能从隔离根外读取凭据或执行', async () => {
  const r = guestAccounts();
  const { id, file } = r.add('outside1', path.join(r.tmp, 'outside1'));
  const reads = vi.spyOn(fs, 'readFileSync');
  expect(r.manager.accountFor(id)).toBeNull();
  expect(r.manager.loggedIn(id)).toBeNull();
  expect(r.manager.list().list).toMatchObject([{ id, loggedIn: false }]);
  await expect(r.manager.testAccount(id)).rejects.toMatchObject({ status: 409 });
  expect(reads.mock.calls.some(([name]) => name === file)).toBe(false);
});

it.each(['开始前', '读取中'])('虚拟机在%s停机，不更新 Pi 登录观测或身份', async when => {
  const r = guestAccounts();
  const { id, key, dir } = r.add('observ01');
  const generation = r.db.get(key)!.generation;
  const revision = r.db.revision;
  const stat = vi.spyOn(fs, 'lstatSync');
  const pendingStat = vi.spyOn(fs.promises, 'lstat');
  const observe = () => r.manager.observeLocalLogin(id, generation, new AbortController().signal);
  r.setRunning(when === '读取中');
  const pending = observe();
  // 首次异步 lstat 发出后、恢复执行前停机。
  r.setRunning(false);
  await pending;
  expect(pendingStat.mock.calls.some(([name]) => name === dir)).toBe(when === '读取中');
  if (when === '开始前') expect(stat.mock.calls.some(([name]) => name === dir)).toBe(false);
  expect(r.db.revision).toBe(revision);
  r.setRunning(true);
  await observe();
  expect(r.db.get(key)?.observation?.login.status).toBe('loggedIn');
});

it('启动清理虚拟机根下的 Pi 遗留暂存，保留进行中和已登记的目录', () => {
  const r = guestAccounts();
  const stage = () => staging.allocateStagingDir({ root: r.root, family, db: r.db, mark: true });
  const stale = stage(), live = stage(), registered = stage();
  r.active.add(live.dir);
  const { file } = r.add(registered.id, registered.dir);
  r.manager.init();
  expect(fs.existsSync(stale.dir)).toBe(false);
  expect(hasStagingMarker(live.dir)).toBe(true);
  expect(fs.existsSync(file)).toBe(true);
});

it('无显式默认和快照候选时，登录未知的虚拟机账号优先于已登出账号', () => {
  const r = guestAccounts();
  const first = r.add('logged01');
  const second = r.add('unknown2');
  r.db.write([{ op: 'observe', key: first.key, generation: r.db.get(first.key)!.generation,
    value: { at: Date.now(), login: { status: 'loggedOut' } } }]);
  expect(r.manager.activeId()).toBe(second.id);
});

function guestSetup(timeout = 5000, missing = false) {
  const s = setup();
  const cleanup = teardown;
  vi.stubEnv('COSYEE_HOME', s.tmp);
  expect(shared.supportsVm(family)).toBe(true);
  const unexpected = (): never => { throw new Error('不应从本机执行'); };
  const host = vi.fn(unexpected);
  vi.spyOn(globalThis, 'fetch').mockImplementation(host);
  vi.spyOn(ChildProcess.prototype as ChildProcess & { spawn(options: unknown): number }, 'spawn').mockImplementation(host);
  vi.spyOn(Socket.prototype, 'connect').mockImplementation(host);
  vi.spyOn(Server.prototype, 'listen').mockImplementation(host);
  const declarations = createPiAdapter(loginDeps(family, s.manager, s.db));
  for (const method of ['oauth', 'apiKey', 'custom']) expect(declarations.vmLogin(method)?.port).toBeNull();
  const network = new NamespaceNetworks({} as never, unexpected);
  let leases = 0, pages = 0, live = 0, boxes = 0;
  let dir = '', shutdown = () => {}, page: () => string | null = () => null;
  const requests: string[] = [];
  const pendingSignals: (AbortSignal | null | undefined)[] = [];
  let deny = false, stall = false, stopped = false;
  const vmUse = { acquire: async () => { leases++; return { release() { leases--; } }; } };
  const jobs: ReturnType<typeof child>[] = [];
  function child(target: string) {
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null as number | null, signalCode: null, kill: host });
    live++;
    const exited = new Promise<{ code: number; signal: null }>(resolve => proc.once('close', code => {
      setTimeout(() => { live--; resolve({ code, signal: null }); }, 15);
    }));
    function close(code: number) {
      if (proc.exitCode !== null) return;
      proc.exitCode = code; proc.emit('close', code);
    }
    function complete() {
      const value = proc.stdin.read();
      const data = value ? JSON.parse(String(value)) : null;
      const cred = data ? { [data.provider]: { type: 'api_key', key: data.apiKey } }
        : { anthropic: { type: 'oauth', access: `fake-${jobs.length}`, accountId: 'one' } };
      fs.writeFileSync(path.join(target, 'auth.json'), JSON.stringify(cred));
      proc.stdout.write('{"t":"done"}\n'); close(0);
    }
    return { proc, exited, close, complete, dir: target };
  }
  const sandbox = loginSandbox('local', {
    network, vmUse, paths: { toGuest: unexpected, toHost: unexpected },
    host: { open: async spec => {
      if (missing) throw fault('VM_CLI_REQUIRED', shared.VM_CLI_REQUIRED_MESSAGE);
      dir = network.loginTarget(spec.namespaceId)!.dir!;
      expect(spec.site.mounts).toEqual([{ host: dir, guest: '/home/engine/.pi/agent', mode: 'rw', create: false }]);
      expect(spec.updateCli).toBe(true);
      const { a, b } = memoryLink(); shutdown = () => b.close(); boxes++;
      return { link: a, mount: unexpected, close: async () => { boxes--; a.close(); } };
    } },
    connect: async link => ({ driver: {} as never,
      fetch: async (url, init) => {
        expect(init?.redirect).toBe('error');
        expect(new Headers(init?.headers).has('authorization')).toBe(true);
        requests.push(new URL(String(url)).search);
        if (deny) return new Response(null, { status: 401 });
        if (stall) return new Promise<Response>((_, reject) => {
          const stop = () => { stopped = true; reject(new Error('断开')); };
          pendingSignals.push(init?.signal);
          link.onState(stop);
          init?.signal?.addEventListener('abort', stop, { once: true });
        });
        return Response.json({ data: [{ id: 'auto' }] });
      },
      spawn: async (command, argv, opts) => {
        expect(command).toBe('node');
        expect(argv.slice(0, 2)).toEqual(['--input-type=module', '-e']);
        expect(argv.join(' ').includes(s.tmp) || argv.join(' ').includes('synthetic')).toBe(false);
        if (argv[2]?.includes(PI_LOGIN_HELPER_SOURCE)) {
          expect(argv[2].includes('/cli/lib/node_modules/@earendil-works/') && argv[2].includes('anthropic.js')).toBe(true);
        } else expect(argv[2]?.includes('process.stdin')).toBe(true);
        expect(JSON.stringify(opts?.env) === JSON.stringify({ PI_CODING_AGENT_DIR: '/home/engine/.pi/agent', PI_SKIP_VERSION_CHECK: '1', PI_TELEMETRY: '0' })).toBe(true);
        const job = child(dir); jobs.push(job);
        link.onState(() => job.close(-1));
        opts?.signal?.addEventListener('abort', () => job.close(1), { once: true });
        return { child: job.proc as unknown as ChildProcess, pid: 0, exited: job.exited, stop: async () => { job.close(1); await job.exited; } };
      } }),
  }, {} as never, async () => ({ guestInstall: async () => ({}) }) as never);
  let running = true;
  const modelCalls: string[] = [];
  const manager = new PiAccounts({ ...s.deps, resolvePi: () => null, spawnHelper: host, fetchModels: host, loginBlocked: host,
    vmRunning: () => running, hostBlocked: host,
    vmFetch: async (_, url, init) => {
      modelCalls.push(new URL(url).search);
      expect(new Headers(init.headers).has('authorization')).toBe(true);
      return Response.json({ data: [{ id: 'next' }] });
    },
    baseEnv: { HTTPS_PROXY: 'discard', OPENAI_API_KEY: 'discard' },
    vmLogin: { start: (id, signal, argv) => sandbox.start(family, id, signal, argv),
      fetch: (id, url, init) => sandbox.fetch(family, id, url, init),
      page: login => { pages++; page = login.page; return { url: 'local-page', end: async () => { pages--; } }; } } });
  const h = loginFacade(family, manager, s.db, { loginTargets: network.loginTargets, loginTimeoutMs: timeout, vmLifecycle: vmUse as never });
  teardown = async () => {
    for (const job of jobs) job.close(1);
    await h.facade.dispose(); manager.dispose(); await cleanup();
    expect(host.mock.calls.length).toBe(0);
  };
  const begin = (method: string, accountId?: string, models?: string[]) => h.start({ method, accountId,
    route: { place: 'vm', vmId: 'legacy', via: 'direct' }, provider: 'anthropic', apiKey: accountId ? 'synthetic-next' : 'synthetic',
    baseUrl: 'https://example.invalid/v1', extra: { models } });
  const start = async (method: string, accountId?: string, models?: string[]) => {
    const index = jobs.length;
    const flow = begin(method, accountId, models);
    const view = () => h.facade.getLogin(flow)!;
    await vi.waitFor(() => { expect(view().status).not.toBe('failed'); expect(!!jobs[index]).toBe(true); }, { interval: 5 });
    const job = jobs[index]!;
    expect(path.dirname(job.dir)).toBe(vmAccountRoot(family));
    expect(hasStagingMarker(job.dir)).toBe(true);
    if (method === 'oauth') {
      expect(pages).toBe(1);
      job.proc.stdout.write('{"t":"prompt","id":"1","kind":"secret","message":"确认"}\n');
      expect(view().waiting?.prompt?.id).toBe('1');
      job.proc.stdout.write(JSON.stringify({ t: 'url', url: 'https://example.invalid' }) + '\n');
      expect(page() === 'https://example.invalid' && view().waiting?.url === 'local-page' && !!view().waiting?.openIn).toBe(true);
    } else expect(job.proc.stdin.readableLength).toBeGreaterThan(0);
    const wait = async (status: string) => {
      await vi.waitFor(() => expect(view().status).toBe(status), { interval: 5 });
      expect([leases, pages, live, boxes, h.facade.activeStagingDirs().size]).toEqual([0, 0, 0, 0, 0]);
      return view().accountId!;
    };
    return { ...job, flow, wait, shutdown };
  };
  return { ...h, start, begin, sandbox, pendingSignals, requests, host, modelCalls, stop: () => { running = false; }, stall: () => { stall = true; }, stopped: () => stopped, deny: () => { deny = true; }, db: s.db, manager };
}

it('登录结束撤销沙箱在途请求，不依赖调用方取消；结束后不再发送', async () => {
  const r = guestSetup();
  const first = await r.start('apiKey'); first.complete();
  const id = await first.wait('done');
  const job = await r.start('apiKey', id);
  r.stall();
  const caller = new AbortController();
  const send = (signal?: AbortSignal) => r.sandbox.fetch(family, id, 'https://example.invalid/models', {
    signal, redirect: 'error', headers: { authorization: 'synthetic' },
  });
  const pending = Promise.allSettled([send(caller.signal), send()]);
  await vi.waitFor(() => expect(r.pendingSignals).toHaveLength(2));
  expect(r.pendingSignals.map(s => s?.aborted)).toEqual([false, false]);
  job.complete();
  await job.wait('done');
  expect(caller.signal.aborted).toBe(false);
  // 断开 Link 也能使请求失败，因此单独核对传给客体的信号。
  expect(r.pendingSignals.map(s => s?.aborted)).toEqual([true, true]);
  expect((await pending).map(p => p.status)).toEqual(['rejected', 'rejected']);
  await expect(send(caller.signal)).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
  expect(r.requests).toHaveLength(2);
});

it('客体重登取目标后只换位置，不换入凭据或修改账号行', async () => {
  const r = guestSetup();
  const first = await r.start('apiKey'); first.complete();
  const id = await first.wait('done');
  const key = { family, id } as const;
  const file = path.join(first.dir, 'auth.json');
  const old = fs.readFileSync(file);
  const job = await r.start('apiKey', id);
  const before = r.db.get(key)!;
  r.db.setPlace(key, 'host');
  job.complete();
  await job.wait('failed');
  expect(old.equals(fs.readFileSync(file))).toBe(true);
  expect(before.vmId).toBe('legacy');
  expect(r.db.get(key)).toEqual({ ...before, place: 'host', vmId: undefined, directoryPlace: 'vm' });
  expect(r.db.placeOf(key)).toBeNull();
});

it('客体重登写库失败，凭据回滚后仅门面按流程标记清理暂存目录', async () => {
  const r = guestSetup();
  const first = await r.start('apiKey'); first.complete();
  const id = await first.wait('done');
  const file = path.join(first.dir, 'auth.json');
  const old = fs.readFileSync(file);
  const job = await r.start('apiKey', id);
  const calls: [string | undefined, boolean, boolean][] = [];
  const discard = staging.discardStagingDir;
  vi.spyOn(staging, 'discardStagingDir').mockImplementation(opts => {
    if (opts.dir === job.dir) calls.push([opts.requireFlowId, hasStagingMarker(opts.dir), old.equals(fs.readFileSync(file))]);
    return discard(opts);
  });
  let swapped = false;
  vi.spyOn(r.db, 'write').mockImplementationOnce(() => {
    swapped = !old.equals(fs.readFileSync(file)) && hasStagingMarker(job.dir);
    throw new Error('写入失败');
  });
  job.complete();
  await job.wait('failed');
  expect(swapped).toBe(true);
  expect(calls).toEqual([[job.flow, true, true]]);
  expect(fs.existsSync(job.dir)).toBe(false);
  expect(old.equals(fs.readFileSync(file))).toBe(true);
});

describe.each(['oauth', 'apiKey', 'custom'])('Pi 虚拟机 %s', method => {
  it.each(['成功', '失败', '取消', '超时', '虚拟机停止', '应用退出'])('%s 等客体退出，失败不改旧登录', async reason => {
    const r = guestSetup(reason === '超时' ? 300 : 5000);
    const first = await r.start(method); first.complete();
    const id = await first.wait('done');
    expect(r.db.get({ family, id })?.place).toBe('vm');
    expect(r.manager.reloginProblem(id)).toBeNull();
    expect((await r.manager.inspectAccountDir(first.dir, 'vm')).loggedIn).toBe(true);
    if (method === 'custom') {
      expect(r.requests).toEqual(['', '?client_version=1']);
      expect(readCustomModels(first.dir)?.models).toEqual(['auto']);
    }
    const old = fs.readFileSync(path.join(first.dir, 'auth.json'));
    const before = r.db.snapshot();
    const job = await r.start(method, id);
    expect(job.dir).not.toBe(first.dir);
    if (reason === '成功') job.complete();
    if (reason === '失败') job.close(1);
    if (reason === '取消') await r.facade.cancelLogin(job.flow);
    if (reason === '虚拟机停止') job.shutdown();
    if (reason === '应用退出') await r.facade.dispose();
    await job.wait(reason === '成功' ? 'done' : 'failed');
    expect(fs.existsSync(job.dir)).toBe(false);
    expect(accountUseCount(r.db, { family, id })).toBe(0);
    expect(old.equals(fs.readFileSync(path.join(first.dir, 'auth.json')))).toBe(reason !== '成功');
    if (reason !== '成功') expect(r.db.snapshot()).toEqual(before);
  });
  it.each(['失败', '取消', '超时', '虚拟机停止'])('新增%s不留空账号', async reason => {
    const r = guestSetup(reason === '超时' ? 300 : 5000);
    const before = r.db.snapshot();
    const job = await r.start(method);
    if (reason === '失败') job.close(1);
    if (reason === '取消') await r.facade.cancelLogin(job.flow);
    if (reason === '虚拟机停止') job.shutdown();
    await job.wait('failed');
    expect(fs.existsSync(job.dir)).toBe(false);
    expect(r.db.snapshot()).toEqual(before);
  });
});

it.each(['取消', '断线'])('自定义接口拉取中%s，不回落本机或沿用旧列表提交', async reason => {
  const r = guestSetup();
  const first = await r.start('custom'); first.complete();
  const id = await first.wait('done');
  const before = r.db.snapshot();
  r.stall();
  const job = await r.start('custom', id); job.complete();
  await vi.waitFor(() => expect(r.requests.length).toBe(3));
  if (reason === '取消') await r.facade.cancelLogin(job.flow);
  else job.shutdown();
  await job.wait('failed');
  expect(r.stopped()).toBe(true);
  expect(r.db.snapshot()).toEqual(before);
});

it('Pi 未装本机：虚拟机账号可用，模型预览、保存和启动强刷仅走客体，停机保留旧值', async () => {
  const r = guestSetup();
  const job = await r.start('custom'); job.complete();
  const id = await job.wait('done');
  expect(r.manager.activeId()).toBe(id);
  expect(r.manager.list().list.map(a => a.id)).toEqual([id]);
  expect((await r.manager.manageModels(id, { action: 'save', range: 'specified', models: ['manual'] })).models).toEqual(['manual']);
  expect(r.modelCalls).toEqual([]);
  expect((await r.manager.manageModels(id, { action: 'preview' })).models).toEqual(['next']);
  expect((await r.manager.manageModels(id, { action: 'save', range: 'auto' })).models).toEqual(['next']);
  const { piAdapter } = piPlacement('local', () => r.manager, r.host, r.host, () => true);
  const refresh = () => piAdapter.hostCall!('prepare', { refresh: true }, { accountId: id } as never);
  await refresh();
  expect(r.modelCalls.sort()).toEqual(['', '', '', '?client_version=1']);
  r.stop();
  await refresh();
  expect((await r.manager.manageModels(id, { action: 'preview' })).models).toEqual(['next']);
  await expect(r.manager.manageModels(id, { action: 'save', range: 'auto' })).rejects.toThrow('虚拟机未运行');
  expect(r.modelCalls.length).toBe(4);
  expect(readCustomModels(job.dir)?.models).toEqual(['next']);
});

it('客体凭据不是普通文件时拒绝提交', async () => {
  const r = guestSetup();
  const job = await r.start('apiKey');
  job.complete();
  fs.linkSync(path.join(job.dir, 'auth.json'), path.join(job.dir, 'linked'));
  await job.wait('failed');
  expect(fs.existsSync(job.dir)).toBe(false);
});

it('虚拟机未安装时提示安装，不启动本机助手', async () => {
  const r = guestSetup(5000, true);
  const flow = r.begin('oauth');
  await vi.waitFor(() => expect(r.facade.getLogin(flow)?.status).toBe('failed'));
  expect(r.facade.getLogin(flow)?.error === shared.VM_CLI_REQUIRED_MESSAGE).toBe(true);
});

it('指定模型也须在虚拟机验证密钥，拒绝时不写入', async () => {
  const r = guestSetup(); r.deny();
  const before = r.db.snapshot();
  const job = await r.start('custom', undefined, ['only']); job.complete();
  await job.wait('failed');
  expect(r.requests).toEqual(['']);
  expect(r.db.snapshot()).toEqual(before);
  expect(fs.existsSync(job.dir)).toBe(false);
});
