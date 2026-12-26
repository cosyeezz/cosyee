import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import type { AccountKind, AccountPlace } from '@cosyee/shared';
import { AccountDatabase } from '../accounts/database.js';
import { createAccountFacade } from '../accounts/facade.js';
import { createRouteResolver } from '../accounts/route.js';
import { isolatedAccountsRoot } from '../accounts/isolated.js';
import { createKiroAdapter, type KiroAdapterDeps } from '../accounts/adapters/kiro.js';
import { API_FILE, KIRO_DB_FILE } from '../accounts/api-config.js';
import { cleanupStagingDirs, hasStagingMarker } from '../accounts/loginStaging.js';
import type { AccountAdapter, AdapterLoginContext } from '../accounts/types.js';
import { Accounts } from '../accounts/index.js';
import { StateStore } from '../workspaces.js';
import { KiroService, type KiroServiceAccounts } from './index.js';

let close: () => Promise<void>;
afterEach(async () => { await close(); vi.unstubAllEnvs(); });
function setup(timeout = 5000) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-kiro-login-'));
  vi.stubEnv('COSYEE_HOME', tmp);
  vi.stubEnv('COSYEE_ACCOUNTS_DIR', path.join(tmp, 'accounts'));
  const rootDir = (place: AccountPlace) => place === 'host' ? path.join(tmp, 'accounts') : isolatedAccountsRoot('kirocli');
  const db = new AccountDatabase({ file: ':memory:' });
  const row = (id: string) => db.get({ family: 'claude', id });
  let ctx!: AdapterLoginContext;
  let pages = 0, running = 0, leases = 0, seq = 0;
  let identity = 'one';
  let finish!: (code?: number) => void;
  const changed = vi.fn();
  const store = Object.create(StateStore.prototype, { accountDb: { value: db }, state: { value: { accounts: { sessions: {}, list: [] } } } }) as StateStore;
  const legacy = new Accounts({ store, isolated: true, running: () => 0, stop: async () => {}, onChanged: changed });
  const pending = legacy.createPendingKiro.bind(legacy);
  fs.writeFileSync(path.join(tmp, 'ide'), JSON.stringify({ refreshToken: 'synthetic' }));
  fs.writeFileSync(path.join(tmp, 'cli'), '');
  const accounts = { accountDb: db, loginCommitted: changed, generation: (id: string) => row(id)?.generation,
    existingKiroDir: (id: string) => row(id)!.dir!, running: () => 0, stopAccountProcesses: async () => {},
    listKiroAccounts: () => [], discardDir: vi.fn() } as unknown as KiroServiceAccounts;
  const request = vi.fn(async (url: string, opts: RequestInit) => {
    if (url.endsWith('/oauth/token')) return Response.json({ accessToken: 'fake', refreshToken: 'synthetic', expiresIn: 3600 });
    if (url.endsWith('/register')) return Response.json({ clientId: 'a', clientSecret: 'b' });
    if (url.endsWith('/device_authorization')) return Response.json({ verificationUri: 'synthetic', userCode: 'test', deviceCode: 'fake' });
    return new Promise<Response>(resolve => {
      finish = (code = 0) => resolve(Response.json({ refreshToken: 'synthetic' }, { status: code ? 403 : 200 }));
      const cancel = finish;
      opts.signal!.addEventListener('abort', () => { cancel(1); if (finish === cancel) finish = undefined as never; }, { once: true });
    });
  });
  const cli = vi.fn(async (_id: string, _signal: AbortSignal, args: string[]) => {
    const stdout = new PassThrough();
    running++;
    const exited = new Promise(resolve => {
      const end = (code = 0) => { finish = undefined as never; running--; resolve({ code, signal: null }); };
      setImmediate(() => {
        if (args[0] === 'login') {
          fs.writeFileSync(path.join(ctx.dir, KIRO_DB_FILE), `fake${++seq}`);
          finish = end;
          stdout.write('Open this URL: https://synthetic.invalid/\nCode: TEST-TEST\n');
          return;
        }
        if (args[0] === 'whoami') stdout.write(JSON.stringify({ email: identity + '@example.invalid' }));
        end();
      });
    });
    return { child: { stdout }, exited, stop: async () => finish(1) } as never;
  });
  const service = new KiroService({ accounts, login: { fetch: request as never, callbackPorts: [0], pollDelayMs: () => 1,
    loadSqlite: async () => ({ DatabaseSync: class {
      prepare() { return { all: () => [{ key: 'kirocli:social:token', value: JSON.stringify({ refresh_token: 'synthetic' }) }] }; }
      close() {}
    } }),
    kiroIdeTokenPath: () => path.join(tmp, 'ide'), kiroCliDbPath: () => path.join(tmp, 'cli') },
    vm: { createPending: pending, start: cli, ready: () => true,
      page: () => { pages++; return { url: 'synthetic', end: async () => { pages--; } }; } } });
  vi.spyOn(service.engine, 'isEnabled').mockReturnValue(true);
  vi.spyOn(service.engine, 'binaryPath').mockReturnValue('synthetic');
  const proxy = service.proxy;
  vi.spyOn(proxy, 'ready').mockResolvedValue(undefined as never);
  vi.spyOn(proxy, 'port').mockReturnValue(0);
  vi.spyOn(proxy, 'baseUrl').mockReturnValue('http://127.0.0.1:23456');
  vi.spyOn(proxy, 'isRunning').mockReturnValue(true);
  vi.spyOn(proxy, 'serviceState').mockReturnValue({ proxy: 'ready' } as never);
  const creds: { id: number; groups: string[]; email: string }[] = [];
  const keys: { id: number; group: string; name: string }[] = [];
  const groups: string[] = [];
  const calls = vi.spyOn(proxy, 'request').mockImplementation(async (verb, endpoint, body) => {
    const payload = body as { groups: string[]; name: string; group: string };
    let json: unknown = {};
    if (verb === 'POST' && endpoint === '/groups') groups.push(payload.name);
    if (verb === 'POST' && endpoint === '/credentials') {
      creds.push({ id: ++seq, groups: payload.groups, email: identity + '@example.invalid' });
      json = { credentialId: seq };
    }
    if (verb === 'POST' && endpoint === '/client-keys') {
      keys.push({ id: ++seq, group: payload.group, name: payload.name });
      json = { id: seq, key: 'synthetic' };
    }
    if (verb === 'GET' && endpoint === '/credentials') json = { total: creds.length, credentials: creds };
    if (verb === 'GET' && endpoint === '/client-keys') json = { total: keys.length, keys };
    if (verb === 'GET' && endpoint === '/groups') json = { total: groups.length, groups: groups.map(name => ({ name,
      description: `cosyee ${name}`, clientKeyCount: keys.filter(k => k.group === name).length,
      credentialCount: creds.filter(c => c.groups.includes(name)).length })) };
    if (verb === 'DELETE') {
      const [, kind, id] = endpoint.split('/');
      if (kind === 'credentials') creds.splice(creds.findIndex(c => c.id === Number(id)), 1);
      if (kind === 'client-keys') keys.splice(keys.findIndex(k => k.id === Number(id)), 1);
      if (kind === 'groups') groups.splice(groups.indexOf(id!), 1);
    }
    return { ok: true, status: 200, json } as never;
  });
  const adapter = createKiroAdapter({ rootDir, inspectDir: service.inspectAccountDir.bind(service),
    beginLogin: (value: AdapterLoginContext) => { ctx = value; return service.beginAccountLogin(value); } } as KiroAdapterDeps);
  const facade = createAccountFacade({ db, loginTimeoutMs: timeout, adapters: { kiro: adapter } as Record<AccountKind, AccountAdapter>,
    routeResolver: createRouteResolver({ placeOf: ref => db.placeOf({ family: 'claude', id: ref.accountId }) }),
    vmLifecycle: { acquire: async () => { leases++; return { release: () => { leases--; } }; } } as never,
    checkUsage: () => ({ running: 0, boundSessions: 0, isDefault: false, delegateDefault: [] }),
    onDelegateDefaultChanged: vi.fn(), purgeAccount: vi.fn(), checkRoute: () => ({ ok: true }),
    readNetworkBinding: () => ({ status: 'none' }), setNetworkBinding: vi.fn(), clearNetworkBinding: vi.fn() });
  close = async () => {
    await facade.dispose(); await service.dispose(); vi.restoreAllMocks(); legacy.dispose(); db.close();
    expect([leases, pages, running]).toEqual([0, 0, 0]);
    if (path.dirname(tmp) === os.tmpdir() && path.basename(tmp).startsWith('cosyee-')) fs.rmSync(tmp, { recursive: true, force: true });
  };
  const start = (place: AccountPlace, accountId?: string, method = 'builderId') => facade.startLogin({ kind: 'kiro', method, label: 'note', accountId,
    route: place === 'host' ? { place } : { place, via: 'direct' }, apiKey: method === 'apiKey' ? 'ksk_fake' : undefined,
    extra: { region: 'us-west-2', startUrl: 'https://example.awsapps.com/start' } });
  const wait = async (flowId: string, status: string) => {
    if (status === 'waiting') await vi.waitFor(() => expect(!!facade.getLogin(flowId)?.waiting?.userCode).toBe(true), { interval: 5 });
    await vi.waitFor(() => expect(facade.getLogin(flowId)?.status, facade.getLogin(flowId)?.error ?? status).toBe(status), { interval: 5 });
    return facade.getLogin(flowId)!.accountId!;
  };
  const resources = () => [groups.length, keys.length, creds.length];
  return { start, wait, ready: () => !!finish, row, db, facade, service, changed, cli, request, calls, creds, resources, rootDir, get ctx() { return ctx; },
    async finish(code = 0, who = 'one') { identity = who; await vi.waitFor(() => expect(finish).toBeTypeOf('function'), { interval: 5 });
      finish(code); finish = undefined as never; } };
}

it.each(['失败', '取消', '超时', '重启'])('Kiro 新增%s不登记', async mode => {
  const h = setup(mode === '超时' ? 120 : 5000);
  const before = h.db.snapshot();
  const { flowId } = h.start('host');
  await h.wait(flowId, 'waiting');
  expect(hasStagingMarker(h.ctx.dir)).toBe(true);
  expect(h.db.snapshot()).toEqual(before);
  expect(() => h.service.startLogin({ method: 'google' })).toThrow(/已有/);
  if (mode === '失败') await h.finish(1);
  if (mode === '重启') {
    const cleaned = cleanupStagingDirs({ roots: [h.rootDir('host')], family: 'claude', db: h.db });
    expect(cleaned.cleaned).toContain(path.basename(h.ctx.dir));
    expect(fs.existsSync(h.ctx.dir)).toBe(false);
  }
  if (mode === '取消' || mode === '重启') await h.facade.cancelLogin(flowId);
  await h.wait(flowId, 'failed');
  expect(fs.existsSync(h.ctx.dir)).toBe(false);
  expect(h.db.snapshot()).toEqual(before);
  expect(h.changed).not.toHaveBeenCalled();
  expect(h.facade.activeStagingDirs().size).toBe(0);
});

it.each(['kiroCli', 'kiroIde', 'apiKey', 'google', 'github'])('Kiro 方法 %s 与备注', async method => {
  const h = setup();
  const vm = method === 'google' || method === 'github';
  const { flowId } = h.start(vm ? 'vm' : 'host', undefined, method);
  if (vm) {
    await h.wait(flowId, 'waiting');
    expect(h.cli.mock.calls.some(call => call[2].includes(method))).toBe(true);
    await h.finish();
  }
  const id = await h.wait(flowId, 'done');
  expect(h.row(id)).toMatchObject({ label: 'note', api: { kiroMethod: method } });
  if (method === 'apiKey') expect(h.calls.mock.calls.some(call => JSON.stringify(call[2] ?? {}).includes('ksk_fake'))).toBe(true);
});

it.each(['google', 'github'])('Kiro 本机 %s 授权完成后关闭回调端口', async method => {
  const h = setup();
  const { flowId } = h.start('host', undefined, method);
  await vi.waitFor(() => expect(!!h.facade.getLogin(flowId)?.waiting?.url).toBe(true));
  const page = new URL(h.facade.getLogin(flowId)!.waiting!.url!);
  const callback = new URL('/oauth/callback', page.searchParams.get('redirect_uri')!);
  expect(callback.hostname).toBe('127.0.0.1');
  callback.search = new URLSearchParams({ code: 'synthetic', state: page.searchParams.get('state')!, login_option: method }).toString();
  expect((await fetch(callback)).status).toBe(200);
  const id = await h.wait(flowId, 'done');
  expect(h.row(id)?.api?.kiroMethod).toBe(method);
  expect(await fetch(callback.origin).then(() => false, () => true)).toBe(true);
});

it('Kiro 本机放弃重复登录后回收新建的服务凭据', async () => {
  const h = setup();
  const first = h.start('vm');
  await h.wait(first.flowId, 'waiting'); await h.finish();
  await h.wait(first.flowId, 'done');
  const before = h.db.snapshot();
  const { flowId } = h.start('host');
  await h.wait(flowId, 'waiting'); await h.finish();
  await h.wait(flowId, 'duplicate');
  expect(h.creds.length).toBe(1);
  expect(h.db.snapshot()).toEqual(before);
  await h.facade.resolveDuplicate(flowId, 'discard');
  await vi.waitFor(() => expect(h.resources()).toEqual([0, 0, 0]));
  expect(h.changed).toHaveBeenCalledTimes(1);
  expect(fs.existsSync(h.ctx.dir)).toBe(false);
});

it('Kiro 旧入口预登记未登录行，并在旧登录期间拒绝门面', async () => {
  const h = setup();
  const old = h.service.startLogin({ method: 'google', label: 'note' });
  expect(old.status).toBe('failed');
  const id = old.accountId!;
  expect(h.service.reloginProblem(id)).toBeNull();
  expect(h.service.reloginProblem('missing1')).toMatch(/不可用/);
  expect(h.row(id)).toMatchObject({ label: 'note', api: { kiroMethod: 'google' }, observation: { login: { status: 'loggedOut' } } });
  expect(h.changed).toHaveBeenCalledTimes(1);
  const first = h.start('vm');
  await h.wait(first.flowId, 'waiting');
  await h.facade.cancelLogin(first.flowId);
  const login = h.service.startLogin({ accountId: id, method: 'google' });
  await expect(h.service.beginAccountLogin({ ...h.ctx, signal: new AbortController().signal })).rejects.toMatchObject({ code: 'CONFLICT', error: { retryable: true } });
  h.service.cancelLogin(login.loginId);
  await vi.waitFor(() => expect(h.service.isLoggingIn(id)).toBe(false));
});

for (const place of ['host', 'vm'] as const) {
  it('Kiro ' + place + ' 重登回滚与通知', async () => {
    const h = setup();
    const first = h.start(place, undefined, 'idc');
    await h.wait(first.flowId, 'waiting');
    await h.finish();
    const id = await h.wait(first.flowId, 'done');
    expect(h.row(id)?.label).toBe('note');
    expect(h.row(id)?.api?.kiroMethod).toBe('idc');
    const beforeInspect = h.db.revision;
    expect((await h.service.inspectAccountDir(h.ctx.dir, place)).identityHash).toBe(h.row(id)?.identityHash);
    expect(h.db.revision).toBe(beforeInspect);
    expect(hasStagingMarker(h.ctx.dir)).toBe(false);
    const fields = place === 'vm' ? h.cli.mock.calls.flatMap(call => call[2]).join(' ') : JSON.stringify(h.request.mock.calls);
    expect(fields.includes('us-west-2') && fields.includes('example.awsapps.com')).toBe(true);
    const read = () => [API_FILE, ...(place === 'vm' ? [KIRO_DB_FILE] : [])].map(name => fs.readFileSync(path.join(h.ctx.dir, name)));
    const original = read();
    for (const mode of ['失败', '取消', '异号', '写库', '成功']) {
      const { flowId } = h.start(place, id);
      await h.wait(flowId, 'waiting');
      if (mode === '写库') vi.spyOn(h.db, 'write').mockImplementationOnce(() => { throw new Error('拒绝'); });
      if (mode === '取消') {
        await vi.waitFor(() => expect(h.ready()).toBe(true), { interval: 5 });
        await h.facade.cancelLogin(flowId);
      } else await h.finish(mode === '失败' ? 1 : 0, mode === '异号' ? 'other' : 'one');
      await h.wait(flowId, mode === '成功' ? 'done' : 'failed');
      expect(read().every((bytes, i) => bytes.equals(original[i]!))).toBe(mode !== '成功');
      expect(h.changed).toHaveBeenCalledTimes(mode === '成功' ? 2 : 1);
    }
  });
  it.each(['空', '重复', '回滚'])('Kiro 从 ' + place + ' 换位置：%s', async mode => {
    const h = setup();
    const first = h.start(place);
    await h.wait(first.flowId, 'waiting'); await h.finish();
    const id = await h.wait(first.flowId, 'done');
    const key = { family: 'claude', id } as const;
    h.db.write([{ op: 'patch', key, patch: { maxRuns: 3 } }]);
    const to = place === 'vm' ? 'host' : 'vm';
    const result = await h.facade.setRoute(id, to === 'vm' ? { place: to, via: 'direct' } : { place: to }, 'kiro');
    if (result.status !== 'login-started') throw new Error('需要登录');
    const { flowId } = result.flow;
    await h.wait(flowId, 'waiting');
    if (mode !== '空') h.db.write([{ op: 'add', place: to, family: 'claude', api: h.row(id)!.api!, account: { id: 'duplicate1', dir: h.ctx.dir + 'other',
      label: 'other', createdAt: 1, identityHash: h.row(id)!.identityHash } }]);
    const before = h.db.snapshot();
    await h.finish();
    if (mode !== '空') {
      await h.wait(flowId, 'duplicate');
      const probe = h.start('host');
      await h.wait(probe.flowId, 'waiting');
      await h.facade.cancelLogin(probe.flowId);
      if (mode === '回滚') {
        const write = h.db.write.bind(h.db);
        vi.spyOn(h.db, 'write').mockImplementationOnce(changes => write([...changes, { op: 'invalidate', key: { ...key, id: 'missing1' } }]));
      }
      await h.facade.resolveDuplicate(flowId, 'use-new').catch(() => {});
    }
    const next = await h.wait(flowId, mode === '回滚' ? 'failed' : 'done');
    if (mode === '回滚') {
      expect(h.db.snapshot()).toEqual(before);
      if (to === 'host') await vi.waitFor(() => expect(h.resources()).toEqual([0, 0, 0]));
    } else {
      expect(h.row(id)?.movedTo).toBe(next);
      expect(h.row(next)?.maxRuns).toBe(3);
      if (mode === '重复') expect(h.row('duplicate1')?.movedTo).toBe(next);
    }
  });
}
