import { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as shared from '@cosyee/shared';
import { Server, Socket } from 'node:net';
import { createGuestDriver } from './guestTestDriver.js';
import { runInNewContext } from 'node:vm';
import { piGuest } from './guestPi.js';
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

it('客体合并提供方：指定模型也验证密钥，拒绝非普通文件，刷新不回传凭据或请求头', async () => {
  const root = '/home/self/.pi/agent/', key = 'sentinel-pi-custom';
  const files = new Map([
    ['auth.json', JSON.stringify({ anthropic: { key: 'other-key' } })],
    ['models.json', JSON.stringify({ providers: { anthropic: { headers: { token: 'other-key' } } } })],
    ['pi-login.json', JSON.stringify({ provider: 'cosyee-custom', key, models: ['manual'], baseUrl: 'https://example.invalid/v1' })],
  ]);
  const name = (p: string) => p.slice(root.length);
  let regular = false;
  const fs = {
    lstatSync(p: string) {
      if (!files.has(name(p))) throw Object.assign(Error(), { code: 'ENOENT' });
      return { nlink: 1, size: files.get(name(p))!.length, isFile: () => regular || name(p) !== 'auth.json' };
    },
    readFileSync: (p: string) => files.get(name(p)),
    writeFileSync: (p: string, body: string) => files.set(name(p), body),
    renameSync(from: string, to: string) { files.set(name(to), files.get(name(from))!); files.delete(name(from)); },
    unlinkSync: (p: string) => files.delete(name(p)),
  };
  const request = vi.fn(async () => Response.json({ data: [{ id: 'manual', contextWindow: 8192 }, { id: key }] }));
  const run = async (action?: string) => {
    const write = vi.fn();
    const proc = { argv: ['node', action ? 'models' : 'identity', 'pi', JSON.stringify({ action })], stdout: { write }, exitCode: 0 };
    await runInNewContext(piGuest.probe, { process: proc, Buffer, AbortSignal, fetch: request,
      require: (id: string) => id === 'node:fs' ? fs : { randomUUID: () => 'tmp' } });
    if (proc.exitCode) { expect(write).not.toHaveBeenCalled(); return null; }
    return JSON.parse(write.mock.calls[0][0]);
  };
  const seeded = new Map(files);
  expect(await run()).toBeNull();
  expect(request).not.toHaveBeenCalled();
  regular = true;
  request.mockResolvedValueOnce(new Response(null, { status: 401 }));
  expect(await run()).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
  files.clear(); for (const [name, data] of seeded) files.set(name, data); // 失败暂存不复用
  expect(await run()).toEqual({ loggedIn: true });
  expect(files.has('pi-login.json')).toBe(false);
  expect(JSON.parse(files.get('auth.json')!).anthropic).toEqual({ key: 'other-key' });
  expect(JSON.parse(files.get('models.json')!).providers.anthropic.headers).toEqual({ token: 'other-key' });
  expect(await run('refresh')).toEqual({ range: 'specified', models: ['manual'] });
  expect(await run('preview')).toEqual({ range: 'auto', models: ['manual'] });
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

function guestSetup(timeout = 5000) {
  const s = setup(), cleanup = teardown;
  vi.stubEnv('COSYEE_HOME', s.tmp);
  const driver = createGuestDriver(s.db);
  const host = vi.fn((): never => { throw Error('不能回落到本机'); });
  vi.spyOn(globalThis, 'fetch').mockImplementation(host);
  vi.spyOn(Socket.prototype, 'connect').mockImplementation(host);
  vi.spyOn(Server.prototype, 'listen').mockImplementation(host);
  let running = true, leases = 0;
  const probe = vi.fn(async (): Promise<Record<string, unknown>> => ({ loggedIn: true }));
  const manager = new PiAccounts({ ...s.deps, resolvePi: () => null, vmRunning: () => running,
    spawnHelper: host, fetchModels: host, guestProbe: probe, hostBlocked: host });
  const h = loginFacade(family, manager, s.db, { guest: driver.guest, loginTimeoutMs: timeout,
    vmLifecycle: { acquire: async () => { leases++; return { release() { leases--; } }; } } as never });
  teardown = async () => {
    await h.facade.dispose(); manager.dispose(); await cleanup();
    expect(host).not.toHaveBeenCalled();
    expect(leases).toBe(0);
    expect(driver.staged.size).toBe(0);
  };
  const begin = (method: string, accountId?: string) => h.start({ method, accountId,
    route: { place: 'vm', vmId: 'legacy', via: 'direct' }, provider: 'anthropic', apiKey: 'synthetic', baseUrl: 'https://example.invalid/v1' });
  const start = async (method: string, accountId?: string) => {
    const index = driver.logins.length;
    let finish!: (code?: number) => void;
    if (method !== 'oauth') driver.login.profile = async () => new Promise(resolve => {
      finish = code => resolve({ loggedIn: !code });
    });
    const flow = begin(method, accountId);
    await vi.waitFor(() => {
      if (method === 'oauth') {
        expect(h.facade.getLogin(flow)?.waiting?.url).toBe('https://example.invalid/login');
        finish = driver.logins[index].finish;
      }
      expect(finish).toBeTypeOf('function');
    }, { interval: 5 });
    return { flow, finish };
  };
  return { ...h, driver, db: s.db, manager, probe, begin, start, host, stop: () => { running = false; } };
}

it.each(['开始前', '读取中'])('虚拟机在%s停机，不更新 Pi 登录观测或身份', async when => {
  const r = guestSetup();
  const id = 'observ01', key = { family, id } as const;
  const tx = await r.driver.store.begin(id, family);
  await tx.commit({ label: 'Pi', piProvider: 'anthropic', api: { kind: 'api', authType: 'apiKey' } });
  const before = r.db.get(key)!;
  if (when === '开始前') r.stop();
  const pending = r.manager.observeLocalLogin(id, before.generation, new AbortController().signal);
  r.stop(); await pending;
  expect(r.probe).toHaveBeenCalledTimes(when === '开始前' ? 0 : 1);
  expect(r.db.get(key)).toEqual(before);
});

describe.each(['oauth', 'apiKey', 'custom'])('Pi 虚拟机 %s', method => {
  it.each(['成功', '失败', '取消', '超时', '虚拟机停止', '应用退出'])('%s 不泄漏租约或暂存，失败不改旧登录', async reason => {
    const r = guestSetup(reason === '超时' ? 300 : 5000);
    const first = await r.start(method); first.finish();
    const id = (await r.wait(first.flow, 'done')).accountId!, key = { family, id } as const;
    expect(r.db.get(key)).toMatchObject({ place: 'vm', dir: null, guest: { generation: 1 } });
    expect(r.manager.reloginProblem(id)).toBeNull();
    const before = r.db.snapshot(), receipt = r.driver.committed.get(id);
    const job = await r.start(method, id);
    if (reason === '成功') job.finish();
    if (reason === '失败' || reason === '虚拟机停止') job.finish(reason === '失败' ? 1 : -1);
    if (reason === '取消') await r.facade.cancelLogin(job.flow);
    if (reason === '应用退出') await r.facade.dispose();
    await r.wait(job.flow, reason === '成功' ? 'done' : 'failed');
    expect(accountUseCount(r.db, key)).toBe(0);
    if (reason === '成功') expect(r.db.get(key)?.guest?.generation).toBe(2);
    else {
      job.finish();
      expect(r.driver.committed.get(id)).toEqual(receipt);
      expect(r.db.snapshot()).toEqual(before);
    }
  });
  it.each(['失败', '取消', '超时', '虚拟机停止'])('新增%s不留空账号', async reason => {
    const r = guestSetup(reason === '超时' ? 300 : 5000);
    const before = r.db.snapshot();
    const job = await r.start(method);
    if (reason === '失败' || reason === '虚拟机停止') job.finish(reason === '失败' ? 1 : -1);
    if (reason === '取消') await r.facade.cancelLogin(job.flow);
    await r.wait(job.flow, 'failed');
    job.finish();
    expect(r.driver.committed.size).toBe(0);
    expect(r.db.snapshot()).toEqual(before);
  });
});

it('Pi 未装本机：模型管理与强刷仅走客体，停机保留最近提交的范围', async () => {
  const r = guestSetup();
  const job = await r.start('custom'); job.finish();
  const id = (await r.wait(job.flow, 'done')).accountId!;
  expect(r.manager.activeId()).toBe(id);
  expect(r.manager.list().list.map(a => a.id)).toEqual([id]);
  r.probe.mockResolvedValueOnce({ range: 'specified', models: ['manual'] }).mockResolvedValue({ range: 'auto', models: ['next'] });
  expect((await r.manager.manageModels(id, { action: 'save', range: 'specified', models: ['manual'] })).models).toEqual(['manual']);
  expect((await r.manager.manageModels(id, { action: 'preview' })).models).toEqual(['next']);
  expect((await r.manager.manageModels(id, { action: 'save', range: 'auto' })).models).toEqual(['next']);
  const { piAdapter } = piPlacement('local', () => r.manager, r.host, r.host, () => true);
  const refresh = () => piAdapter.hostCall!('prepare', { refresh: true }, { accountId: id } as never);
  await refresh();
  expect(r.probe).toHaveBeenLastCalledWith(id, { action: 'refresh' });
  r.stop(); await refresh();
  expect((await r.manager.manageModels(id, { action: 'preview' })).models).toEqual(['next']);
  await expect(r.manager.manageModels(id, { action: 'save', range: 'auto' })).rejects.toThrow('虚拟机未运行');
  expect(r.probe).toHaveBeenCalledTimes(4);
});

it('虚拟机未安装时提示安装，不启动本机助手', async () => {
  const r = guestSetup();
  r.driver.hooks.start = async () => { throw fault('VM_CLI_REQUIRED', shared.VM_CLI_REQUIRED_MESSAGE); };
  const failed = await r.wait(r.begin('oauth'), 'failed');
  expect(failed.error).toBe(shared.VM_CLI_REQUIRED_MESSAGE);
});
