import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { MAIN_ENGINES, type AccountKind } from '@cosyee/shared';
import { ChildProcess } from 'node:child_process';
import { Server } from 'node:net';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
import { NamespaceNetworks } from '../egress/network.js';
import { memoryLink, syntheticVm } from '../vm/testkit.js';
import { loginSandbox } from './loginSandbox.js';
import { vmAccountRoot } from './isolated.js';
import { StateStore } from '../workspaces.js';
import { accountUseCount } from './account-purge.js';
import { loginDeps, loginFacade, occupyIdentity } from './managerLoginTestHelper.js';
import { createDshAdapter } from './adapters/dsh.js';
import { AccountDatabase } from './database.js';
import { DshAccounts } from './dsh.js';
import { GuestStore, type GuestRequest } from './guestStore.js';
import { guestRuntimeSite } from './guestSessions.js';
import { DSH_LOGIN_SCRIPT, guestLogin } from './dsh-vm-login.js';
import { DSH_CRED_FILE, readDshAccountMeta } from './dsh-status.js';
import { LoginTargets } from './loginTargets.js';
import { createAccountFacade, type AccountFacadeDeps } from './facade.js';
import { hasStagingMarker } from './loginStaging.js';
import { createRouteResolver } from './route.js';
import type { AdapterLoginContext, AdapterLoginOutcome } from './types.js';

const family = 'dsh';
const route = { place: 'host' } as const;
const options = { method: 'apiKey', label: 'A', apiKey: 'synthetic', baseUrl: 'https://relay.invalid/v1' };
let teardown: () => Promise<void>;
afterEach(async () => { await teardown(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function setup(timeout = 5000) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-login-dsh-'));
  const root = path.join(tmp, 'accounts');
  vi.stubEnv('COSYEE_DSH_ACCOUNTS_DIR', root);
  const db = new AccountDatabase({ file: ':memory:' });
  const before = db.snapshot();
  const store = Object.create(StateStore.prototype, { accountDb: { value: db }, state: { get: () => db.legacyFields() } }) as StateStore;
  const changed = vi.fn();
  const servers = vi.spyOn(http, 'createServer');
  const platformOrigin = 'https://platform.invalid';
  let callback: URL;
  let mode = 'success';
  let n = 0;
  const ok = (biz_data: unknown) => Response.json({ code: 0, data: { biz_code: 0, biz_data } });
  const request = vi.fn(async (raw: string, init: RequestInit) => {
    const pathname = new URL(raw).pathname;
    if (pathname.endsWith('/auth_init')) {
      const body = JSON.parse(String(init.body));
      callback = new URL(body.redirect_uri);
      callback.searchParams.set('state', body.state);
      callback.searchParams.set('code', 'synthetic');
      return ok({ authorize_url: `${platformOrigin}/dsh/authorize`, authorize_id: 'fake' });
    }
    if (pathname.endsWith('/auth_exchange')) return ok(mode === 'failure' ? {} : { token: `synthetic-${++n}` });
    if (pathname.endsWith('/current')) return ok(mode === 'unreadable' ? {} : { id: mode === 'identity' ? 'other' : 'one' });
    if (pathname.endsWith('/auth_cancel')) return ok({});
    return new Response(null, { status: 401 });
  });
  const deps = { store, onChanged: changed, resolveDsh: () => path.join(tmp, 'fake.js'), fetch: request, platformOrigin };
  const manager = new DshAccounts(deps);
  let prepared: AdapterLoginOutcome | undefined;
  let context!: AdapterLoginContext;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const mapped = loginDeps(family, manager, db);
  const adapter = createDshAdapter({ ...mapped, rootDir: () => root,
    async beginLogin(ctx) {
      context = ctx;
      const h = await mapped.beginLogin(ctx);
      return { ...h, done: h.done.then(async result => { prepared = result; await gate; return result; }) };
    } });
  const acquire = vi.fn();
  const facade = createAccountFacade({ db, loginTargets: new LoginTargets(() => {}), adapters: { dsh: adapter } as Record<AccountKind, typeof adapter>,
    routeResolver: createRouteResolver({ placeOf: () => 'host', nodeIdOfNamespace: () => null }),
    vmLifecycle: { acquire } as unknown as AccountFacadeDeps['vmLifecycle'], loginTimeoutMs: timeout,
    checkUsage: () => ({ running: 0, boundSessions: 0, isDefault: false, delegateDefault: [] }),
    management: {} as never, updateLimit: vi.fn(), onDelegateDefaultChanged: vi.fn(), purgeAccount: vi.fn(), checkRoute: vi.fn(), readNetworkBinding: vi.fn(), setNetworkBinding: vi.fn(), clearNetworkBinding: vi.fn() });
  teardown = async () => {
    release(); await facade.dispose(); manager.dispose(); db.close();
    expect(acquire).not.toHaveBeenCalled();
    expect(servers.mock.results.every(r => !r.value.listening)).toBe(true);
    if (path.dirname(tmp) === os.tmpdir() && path.basename(tmp).startsWith('cosyee-login-dsh-')) fs.rmSync(tmp, { recursive: true, force: true });
  };
  const start = async (accountId?: string) => {
    const flow = facade.startLogin({ kind: family, route, method: 'account', label: 'B', accountId }).flowId;
    await vi.waitFor(() => expect(!!facade.getLogin(flow)?.waiting?.url).toBe(true), { interval: 5 });
    return flow;
  };
  const finish = async (next = 'success') => {
    mode = next;
    if (callback.hostname !== '127.0.0.1') throw new Error('不是本机回调');
    const response = await fetch(callback, { redirect: 'manual', headers: { connection: 'close' } });
    await response.text();
  };
  const wait = (id: string, status: string) => vi.waitFor(() => expect(facade.getLogin(id)?.status).toBe(status), { interval: 5 });
  return { tmp, root, before, deps, manager, db, changed, facade, start, wait, finish, request, release, prepared: () => prepared, context: () => context };
}

it('DSH 仓库：配套提交、回执恢复、拒绝半次重登、停机不测试、仅挂载会话', async () => {
  const s = setup();
  vi.stubEnv('COSYEE_HOME', s.tmp);
  const secret = 'sentinel-dsh-key';
  const files: string[] = [];
  let deny = false;
  const unexpected = () => { throw new Error('不应启动登录助手'); };
  const request = async (req: Parameters<GuestRequest>[0], opts: { start: boolean; body?: Uint8Array }) => {
    expect(opts.start).toBe(false);
    expect(JSON.stringify(req)).not.toContain(secret);
    if (req.op === 'put') {
      files.push(req.file.name);
      const body = Buffer.from(opts.body!).toString();
      expect(body.includes(secret)).toBe(req.file.name === DSH_CRED_FILE);
      if (req.file.name === 'cosyee-account.json') {
        expect(JSON.parse(body)).toEqual({ method: 'apiKey', baseUrl: options.baseUrl });
        if (deny) return { ok: false, error: 'busy' };
      }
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
    expect(row).toMatchObject({ dir: null, guest: { generation: 1, engine: 'dsh' } });
    expect(s.manager.accountFor(id)?.guest).toEqual(row.guest);
    const site = await guestRuntimeSite('dsh', id, row.guest!, true, true);
    expect(site.mounts.map(m => m.guest)).toEqual(['/home/self/.dsh/sessions']);
    deny = true;
    await h.wait(h.start({ ...login, accountId: id }), 'failed');
    expect(files).toEqual([DSH_CRED_FILE, 'cosyee-account.json', DSH_CRED_FILE, 'cosyee-account.json']);
    expect(s.db.get(key)).toEqual(row);
    expect(JSON.stringify([s.db.snapshot(), s.db.guestIntents('legacy'), s.request.mock.calls])).not.toContain(secret);
    expect(fs.existsSync(path.join(vmAccountRoot(family), id, DSH_CRED_FILE))).toBe(false);
    await expect(s.manager.testAccount(id)).rejects.toThrow('虚拟机未运行');
  } finally { await h.facade.dispose(); }
});

async function vmSetup(timeout: number) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-dsh-vm-'));
  vi.stubEnv('COSYEE_HOME', tmp);
  vi.stubEnv('COSYEE_DSH_ACCOUNTS_DIR', path.join(tmp, 'host'));
  expect(MAIN_ENGINES.dsh.vm).toBe(true);
  vi.stubEnv('HTTPS_PROXY', 'http://proxy.invalid');
  vi.stubEnv('DEEPSEEK_API_KEY', 'synthetic');
  const vm = await syntheticVm(family);
  const db = new AccountDatabase({ file: ':memory:' });
  const store = Object.create(StateStore.prototype, { accountDb: { value: db }, state: { get: () => db.legacyFields() } }) as StateStore;
  const unused = (): never => { throw new Error('不应使用本机'); };
  const host = vi.fn(unused);
  const network = new NamespaceNetworks({} as never, unused);
  let ports = 0, live = 0, leases = 0, opened = 0, serial = 0;
  let dir = '', mode = 'success', shutdown = () => {};
  let callback!: (variant?: string) => void, status = 0, acknowledged = false;
  const requests: string[] = [];
  const vmUse = { acquire: async () => { leases++; return { release() { leases--; } }; } };
  vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server, ...params: unknown[]) {
    expect(params[0]).toEqual({ host: '127.0.0.1', port: 1455 });
    ports++; (params[1] as () => void)(); return this;
  });
  vi.spyOn(Server.prototype, 'close').mockImplementation(function (this: Server, cb) { ports--; cb?.(); return this; });
  let drained: Promise<unknown> | undefined;
  const sandbox = loginSandbox('local', {
    network, vmUse, paths: { toGuest: unused, toHost: unused },
    host: { open: async ({ site, namespaceId }) => {
      const target = network.loginTarget(namespaceId)!;
      expect(target.dir).toBeFalsy();
      expect(site.guestAccount).toEqual({ txId: target.guest!.txId });
      expect(site.home).toBe('/home/self/.dsh');
      expect(site.mounts).toEqual([]);
      const { a, b } = memoryLink(); opened++;
      shutdown = () => b.close();
      return { link: a, mount: unused, close: async () => { opened--; a.close(); await drained; } };
    } },
    connect: async link => ({ driver: {} as never, spawn: async (command, args, opts) => {
      expect(command).toBe('/usr/local/bin/node'); expect(args[0]).toBe('-e');
      expect(args.join('').includes('synthetic')).toBe(false);
      expect(Object.keys(opts?.env ?? {}).some(k => /proxy|key|token/i.test(k))).toBe(false);
      expect(opts?.env).toBeUndefined();
      return fakeGuest(args[1], link);
    } }),
  }, {} as never, async () => ({ guestInstall: async () => ({}) }) as never);
  function fakeGuest(script: string, link: ReturnType<typeof memoryLink>['a']) {
      const stdin = new PassThrough(), stdout = new PassThrough();
      const child = Object.assign(new ChildProcess(), { stdin, stdout, stderr: new PassThrough() });
      let finish!: (code: number) => void;
      const exited = new Promise<{ code: number; signal: null }>(resolve => {
        live++;
        finish = code => {
          if (child.exitCode !== null) return;
          if (code === 0 && mode === 'nonzero') { acknowledged = true; code = 1; }
          Object.assign(child, { exitCode: code }); stdout.end(); child.emit('close', code);
          setTimeout(() => { live--; resolve({ code, signal: null }); }, 10);
        };
      });
      link.onState(() => finish(-1));
      const platform = 'https://platform.invalid';
      let state = '';
      const request = async (raw: string, init: RequestInit) => {
        const op = new URL(raw).pathname.split('/').pop()!;
        requests.push(op);
        if (op === 'balance') {
          if (mode === 'failure') return new Response(null, { status: 401 });
          if (mode !== 'success') return new Promise(() => {});
          expect((init.headers as Record<string, string>).authorization).toBe('Bearer synthetic');
          return Response.json({ balance_infos: [{ currency: 'CNY', total_balance: '10' }] });
        }
        const ok = (biz_data: unknown) => Response.json({ code: 0, data: { biz_code: 0, biz_data } });
        if (op === 'auth_init') {
          const body = JSON.parse(String(init.body)); state = body.state;
          if (new URL(body.redirect_uri).port !== '1455') throw new Error('回传端口不一致');
          return ok({ authorize_url: platform + '/dsh/authorize', authorize_id: 'fake' });
        }
        if (op === 'auth_exchange') return ok(mode === 'failure' ? {} : { token: `synthetic-${++serial}` });
        return ok({ id: 'one' });
      };
      const createServer = (handler: (req: object, res: object) => void) => {
        const server = Object.assign(new EventEmitter(), {
          listen(o: { port: number }, cb: () => void) { if (o.port === 1455) cb(); },
          close(cb?: () => void) { cb?.(); }, closeAllConnections() {},
        });
        callback = variant => {
          status = 0;
          const query = new URLSearchParams({ state, code: 'fake' });
          if (variant === 'wrong') query.set('state', 'wrong');
          if (variant === 'missing') query.delete('state');
          if (variant === 'duplicate') query.append('state', state);
          const pathname = variant === 'path' ? '/other' : '/oauth/callback';
          handler({ method: variant === 'method' ? 'POST' : 'GET', url: `${pathname}?${query}` }, {
            writeHead(code: number) { status = code; return this; }, end() {},
          });
        };
        return server;
      };
      // 直接执行传给客体的脚本，只提供假回调和假出口。
      const guest = Object.assign(new EventEmitter(), { stdin, stdout, exit: finish, argv: ['node','identity','dsh'] });
      if (script !== DSH_LOGIN_SCRIPT) {
        drained = exited;
        stdout.once('readable', () => finish(0));
        Object.defineProperty(guest, 'exitCode', { set: finish });
      }
      runInNewContext(script, { process: guest,
        require: (id: string) => id === 'node:http' ? { createServer } : id === 'node:os' ? os : id === 'node:fs' ? {
          lstatSync: () => ({ isFile: () => true, nlink: 1, size: 128 }),
          readFileSync: (file: string) => stage.get(path.basename(file))!.toString(),
        } : unused(),
        fetch: request, URL, Buffer, AbortSignal, setTimeout, clearTimeout });
      return { child, pid: 0, exited, stop: async () => { guest.emit('SIGTERM'); await exited; } };
  }
  const manager = new DshAccounts({ store, resolveDsh: host, loginBlocked: host, fetch: host, platformOrigin: 'https://platform.invalid',
    vmLogin: { start: (id, signal) => sandbox.start(family, id, signal) } });
  let stage = new Map<string, Buffer>(), committed = new Map<string, Buffer>(), generation = 0;
  const repository = new GuestStore(db, 'legacy', (async (req: Parameters<GuestRequest>[0], opts: { start: boolean; body?: Uint8Array }) => {
    expect(opts.start).toBe(false);
    expect(JSON.stringify(req)).not.toContain('synthetic');
    if (req.op === 'begin') { stage = new Map(committed); dir = path.join(tmp, req.txId); }
    if (req.op === 'put') stage.set(req.file.name, Buffer.from(opts.body!));
    if (req.op === 'commit') { committed = stage; generation++; }
    if (req.op === 'rollback') stage.clear();
    return { ok: true, result: { generation } };
  }) as GuestRequest);
  const h = loginFacade(family, manager, db, { loginTargets: network.loginTargets, loginTimeoutMs: timeout, vmLifecycle: vmUse as never,
    guest: { store: () => repository, login: () => ({ start: unused, page: unused, profile: id => sandbox.profile(family, id) }) } });
  teardown = async () => {
    await h.facade.dispose(); manager.dispose(); db.close(); await vm.dispose();
    if (path.dirname(tmp) === os.tmpdir() && path.basename(tmp).startsWith('cosyee-dsh-vm-')) fs.rmSync(tmp, { recursive: true, force: true });
    expect(host.mock.calls.length).toBe(0); expect(vm.hostIO).toEqual([]);
  };
  async function run(method: string, next: string, accountId?: string, baseUrl?: string) {
    mode = next; requests.length = 0;
    // 回调协议仅在内存中单测；生产门面不再开放虚拟机网页登录。
    if (method === 'account') {
      const { a, b } = memoryLink();
      const waiting = vi.fn();
      const attempt = guestLogin({ start: async () => fakeGuest(DSH_LOGIN_SCRIPT, a) }, 'synthetic', new AbortController().signal,
        { method: 'account', timeout, platform: 'https://platform.invalid', headers: {} }, waiting);
      await vi.waitFor(() => expect(waiting).toHaveBeenCalledOnce());
      expect(ports).toBe(0);
      if (mode === 'invalidCallbacks') {
        for (const variant of ['wrong', 'missing', 'duplicate', 'path', 'method']) {
          callback(variant);
          expect(status, variant).toBe(400);
          expect(requests, variant).toEqual(['auth_init']);
        }
        mode = 'success';
      }
      callback();
      if (mode === 'nonzero') await expect(attempt).rejects.toThrow('虚拟机网页登录失败');
      else await expect(attempt).resolves.toMatchObject({ profile: { id: 'one' } });
      b.close();
      expect(status).toBe(200);
      expect(acknowledged).toBe(mode === 'nonzero');
      return { dir, id: '' };
    }
    const flow = h.start({ method, accountId, route: { place: 'vm', vmId: 'legacy', via: 'direct' }, apiKey: 'synthetic', baseUrl });
    if (!baseUrl) await vi.waitFor(() => expect(requests.includes('balance')).toBe(true), { interval: 5 });
    if (mode === 'cancel') await h.facade.cancelLogin(flow);
    if (mode === 'stop') shutdown();
    if (mode === 'dispose') { manager.dispose(); await h.facade.dispose(); }
    const view = await h.wait(flow, mode === 'success' ? 'done' : 'failed');
    expect([live, leases, ports, opened]).toEqual([0, 0, 0, 0]);
    expect(view.error?.includes('synthetic') ?? false).toBe(false);
    if (mode === 'success') expect(requests).toEqual(baseUrl ? [] : ['balance']);
    return { dir, id: view.accountId! };
  }
  return { run, db, manager, committed: () => committed };
}

it('客体拒绝错误、缺失、重复 state 和错误路径或方法，不消耗随后正确的回调', async () => {
  const s = await vmSetup(5000);
  await s.run('account', 'invalidCallbacks');
});

it('客体结果已确认但非零退出时不交付结果', async () => {
  const s = await vmSetup(5000);
  await s.run('account', 'nonzero');
});

it('虚拟机网页登录在管理器启动客体前拒绝，不展示宿主链接', async () => {
  const s = await vmSetup(5000);
  const onWaiting = vi.fn();
  await expect(s.manager.beginAccountLogin({ kind: family, method: 'account', mode: 'add', flowId: 'blocked',
    accountId: 'synthetic', dir: vmAccountRoot(family), signal: new AbortController().signal, onWaiting,
    route: { place: 'vm', vmId: 'legacy', via: 'direct' } })).rejects.toThrow(/本机浏览器/);
  expect(onWaiting).not.toHaveBeenCalled();
});

it('首次写入同步失败后，即使 stop 已返回也要等客体退出才报告失败', async () => {
  teardown = async () => {};
  const stdin = new PassThrough();
  stdin.write = () => { throw new Error('管道已关闭'); };
  const child = Object.assign(new ChildProcess(), { stdin, stdout: new PassThrough(), stderr: new PassThrough() });
  let exit!: () => void;
  const exited = new Promise<{ code: number; signal: null }>(resolve => { exit = () => resolve({ code: 1, signal: null }); });
  const stop = vi.fn(async () => {});
  const attempt = guestLogin({ start: async () => ({ child, pid: 0, exited, stop }) }, 'guest001', new AbortController().signal,
    { method: 'apiKey', custom: true, api: 'https://custom.invalid', timeout: 5000 });
  const settled = vi.fn();
  void attempt.then(settled, settled);
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(stop).toHaveBeenCalledOnce();
    expect(settled).not.toHaveBeenCalled();
  } finally { exit(); }
  await expect(attempt).rejects.toThrow('虚拟机验证 API Key 失败');
});

{
  const method = 'apiKey';
  it(`虚拟机 ${method} 管理器退出释放沙箱和暂存`, async () => {
    const s = await vmSetup(5000);
    const before = s.db.snapshot();
    const attempt = await s.run(method, 'dispose');
    expect(fs.existsSync(attempt.dir)).toBe(false);
    expect(s.db.snapshot()).toEqual(before);
  });
  it.each(['success', 'failure', 'cancel', 'timeout', 'stop'])(`虚拟机 ${method} 新增与重登 %s`, async mode => {
    const s = await vmSetup(mode === 'timeout' ? 350 : 5000);
    const before = s.db.snapshot();
    if (mode !== 'success') {
      const failed = await s.run(method, mode);
      expect(fs.existsSync(failed.dir)).toBe(false); expect(s.db.snapshot()).toEqual(before);
    }
    const { dir, id } = await s.run(method, 'success');
    expect(s.manager.reloginProblem(id)).toBeNull();
    expect(s.manager.accountFor(id)?.guest).toMatchObject({ generation: 1 });
    expect(fs.existsSync(dir)).toBe(false);
    const old = Buffer.from(s.committed().get(DSH_CRED_FILE)!);
    const retry = await s.run(method, mode, id);
    expect(retry.dir).not.toBe(dir); expect(fs.existsSync(retry.dir)).toBe(false);
    expect(s.db.get({ family, id })).toMatchObject({ place: 'vm', generation: mode === 'success' ? 2 : 1 });
    if (mode !== 'success') expect(old.equals(s.committed().get(DSH_CRED_FILE)!)).toBe(true);
    expect(accountUseCount(s.db, { family, id })).toBe(0);
  });
}

it('虚拟机自定义接口只检查沙箱，不向官方验证密钥', async () => {
  const s = await vmSetup(5000);
  const { dir } = await s.run('apiKey', 'success', undefined, options.baseUrl);
  expect(fs.existsSync(dir)).toBe(false);
  expect(JSON.parse(s.committed().get('cosyee-account.json')!.toString()).baseUrl).toBe(options.baseUrl);
});

it('更换密钥更新身份但保留账号编号，清空默认通知一次', async () => {
  const s = setup(); s.release();
  const login = { ...options, kind: family, route } as const;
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
  expect(s.db.snapshot().active.dsh).toBeNull();
  expect(s.changed).toHaveBeenCalledTimes(1);
});

it('登录回调与重登使用同一协议；提交前无通知，失败不改变原凭据', async () => {
  const s = setup();
  const { start, manager, db, changed, facade, wait } = s;
  const flow = await start();
  await expect(manager.beginAccountLogin(s.context())).rejects.toThrow(/已有一个登录/);
  await s.finish(); await vi.waitFor(() => expect(s.prepared()).toBeDefined());
  const dir = s.prepared()!.dir;
  expect(hasStagingMarker(dir)).toBe(true);
  expect(db.snapshot()).toEqual(s.before);
  expect(changed).not.toHaveBeenCalled();
  s.release(); await wait(flow, 'done');
  const id = facade.getLogin(flow)!.accountId!;
  const key = { family, id } as const;
  expect(manager.reloginProblem(id)).toBeNull();
  expect(db.get(key)).toMatchObject({ label: 'B', dir, observation: { authMode: 'account' } });
  expect(await manager.inspectAccountDir(dir, 'host')).toEqual({ loggedIn: true, identityHash: null });
  expect(hasStagingMarker(dir)).toBe(false);
  const file = path.join(dir, DSH_CRED_FILE);
  const old = fs.readFileSync(file);
  for (const mode of ['failure', 'cancel', 'identity', 'unreadable', 'occupied', 'write', 'success']) {
    const release = mode === 'occupied' ? occupyIdentity(db, key) : undefined;
    const retry = await start(id);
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
    else await s.finish(mode);
    await wait(retry, mode === 'success' ? 'done' : 'failed');
    spy.mockRestore();
    release?.();
    if (mode === 'success') expect(held[0]).toEqual([true, 1]);
    expect(manager.isLoggingIn(id)).toBe(false);
    expect(old.equals(fs.readFileSync(file))).toBe(mode !== 'success');
    expect(accountUseCount(db, key)).toBe(0);
    expect(fs.readdirSync(s.root)).toEqual([id]);
    expect(db.get(key)?.generation).toBe(mode === 'success' ? 2 : 1);
    expect(changed).toHaveBeenCalledTimes(mode === 'success' ? 2 : 1);
  }
});

it.each(['failure', 'cancel', 'timeout', 'restart'])('新增 %s 清理目录和回调端口', async mode => {
  const s = setup(mode === 'timeout' ? 200 : 5000);
  const flow = await s.start();
  const dir = s.context().dir;
  if (mode === 'failure') await s.finish(mode);
  if (mode === 'restart') {
    await s.finish(); await vi.waitFor(() => expect(s.prepared()).toBeDefined());
    const fresh = new DshAccounts(s.deps); fresh.init(); fresh.dispose();
    expect(fs.existsSync(dir)).toBe(false);
  }
  if (mode === 'cancel' || mode === 'restart') await s.facade.cancelLogin(flow);
  await s.wait(flow, 'failed');
  expect(fs.existsSync(dir)).toBe(false);
  expect(s.db.snapshot()).toEqual(s.before);
  expect(s.changed).not.toHaveBeenCalled();
  expect(s.facade.listLogins()).toEqual([]);
});

it('官方地址校验失败不写账号、观测、默认或通知', async () => {
  const s = setup();
  const flow = s.facade.startLogin({ ...options, baseUrl: undefined, kind: family, route }).flowId;
  await s.wait(flow, 'failed');
  expect(s.request).toHaveBeenCalledTimes(1);
  expect(s.db.snapshot()).toEqual(s.before);
  expect(s.changed).not.toHaveBeenCalled();
  expect(fs.existsSync(s.context().dir)).toBe(false);
});

it('自定义地址不验证或查余额；跨位置登录不覆盖原账号', async () => {
  const s = setup();
  s.release();
  const first = s.facade.startLogin({ ...options, kind: family, route }).flowId;
  await s.wait(first, 'done');
  const old = s.facade.getLogin(first)!;
  expect(old.error).toBeNull();
  expect(old.waiting).toBeUndefined();
  expect(s.changed).toHaveBeenCalledTimes(1);
  const key = { family, id: old.accountId! } as const;
  expect(s.db.get(key)).toMatchObject({ label: 'A', observation: { authMode: 'apiKey' } });
  s.db.write([{ op: 'place', key, place: 'vm', vmId: 'legacy' }, { op: 'patch', key, patch: { maxRuns: 3 } }]);
  const flow = s.facade.startLogin({ ...options, kind: family, route }).flowId;
  await s.wait(flow, 'done');
  const id2 = s.facade.getLogin(flow)!.accountId!;
  expect(id2).not.toBe(key.id);
  expect(s.facade.list(family).map(row => row.authClass)).toEqual(['api', 'api']);
  expect(s.db.get(key)?.dir).not.toBe(s.db.get({ family, id: id2 })?.dir);
  expect(s.request).not.toHaveBeenCalled();
  const concurrent = await s.start();
  await expect(s.manager.beginAccountLogin(s.context())).rejects.toMatchObject({ error: { code: 'CONFLICT', retryable: true } });
  await s.facade.cancelLogin(concurrent);
  await s.wait(concurrent, 'failed');
  const result = s.prepared()!;
  expect(result.label).toBe('A');
  expect(readDshAccountMeta(result.dir)?.baseUrl).toBe(options.baseUrl);
  expect((await s.manager.inspectAccountDir(result.dir, 'host')).identityHash).toBe(result.identityHash);
  expect(s.db.get(key)?.maxRuns).toBe(3);
});
