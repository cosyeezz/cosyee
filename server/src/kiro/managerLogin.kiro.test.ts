import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import type { AccountKind, AccountPlace } from '@cosyee/shared';
import { AccountDatabase } from '../accounts/database.js';
import { LoginTargets } from '../accounts/loginTargets.js';
import { createAccountFacade } from '../accounts/facade.js';
import { createRouteResolver } from '../accounts/route.js';
import { isolatedAccountsRoot } from '../accounts/isolated.js';
import { loginDeps, occupyIdentity } from '../accounts/managerLoginTestHelper.js';
import { createKiroAdapter } from '../accounts/adapters/kiro.js';
import { API_FILE } from '../accounts/api-config.js';
import { GuestStore, type GuestRequest } from '../accounts/guestStore.js';
import { guestSessionRoot } from '../accounts/guestSessions.js';
import { hashEmail } from '../accounts/fs.js';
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
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(tmp, 'base'));
  vi.stubEnv('COSYEE_KIROCLI_DIR', path.join(tmp, 'cli'));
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
  fs.writeFileSync(path.join(tmp, 'ide'), JSON.stringify({ refreshToken: 'synthetic' }));
  fs.writeFileSync(path.join(tmp, 'cli'), '');
  const accounts = { accountDb: db, loginCommitted: changed, generation: (id: string) => row(id)?.generation,
    existingKiroDir: (id: string) => row(id)!.dir!, running: () => 0, stopAccountProcesses: async () => {},
    listKiroAccounts: () => [] } as unknown as KiroServiceAccounts;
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
          staged = Buffer.from(`fake${++seq}`);
          finish = end;
          stdout.write('Open this URL: https://synthetic.invalid/\nCode: TEST-TEST\n');
          return;
        }
        if (args[0] === 'whoami') stdout.write(JSON.stringify(identity ? { email: identity + '@example.invalid' } : { account: true }));
        end();
      });
    });
    return { child: { stdout }, exited, stop: async () => { finish?.(1); await exited; } } as never;
  });
  const service = new KiroService({ accounts, login: { fetch: request as never, callbackPorts: [0], pollDelayMs: () => 1,
    loadSqlite: async () => ({ DatabaseSync: class {
      prepare() { return { all: () => [{ key: 'kirocli:social:token', value: JSON.stringify({ refresh_token: 'synthetic' }) }] }; }
      close() {}
    } }),
    kiroIdeTokenPath: () => path.join(tmp, 'ide'), kiroCliDbPath: () => path.join(tmp, 'cli') },
    vm: { start: cli,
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
      creds.push({ id: ++seq, groups: payload.groups, email: identity ? identity + '@example.invalid' : '' });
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
  const mapped = loginDeps('kiro', service, db);
  const adapter = createKiroAdapter({ ...mapped, isDirProtected: () => false,
    beginLogin: value => { ctx = value; return mapped.beginLogin(value); } });
  for (const place of ['host', 'vm'] as const) expect(adapter.rootDir(place)).toBe(rootDir(place));
  let staged = Buffer.alloc(0), live = Buffer.alloc(0), generation = 0;
  const guest = new GuestStore(db, 'legacy', (async req => {
    if (req.op === 'commit') { live = staged; generation++; }
    return { ok: true, result: { generation, txId: 'txId' in req ? req.txId : '', state: 'committed' } };
  }) as GuestRequest);
  db.subscribe(event => {
    for (const key of event.keys) {
      const current = db.get(key);
      if (current?.guest && current.guest.generation > changed.mock.calls.length) changed(key.id);
    }
  });
  const facade = createAccountFacade({ db, guest: { store: () => guest, login: () => ({
    start: (id, signal, args) => cli(id, signal, args!),
    profile: async () => ({ identityHash: identity && hashEmail(identity + '@example.invalid') }),
    page: () => { pages++; return { url: 'synthetic', end: async () => { pages--; } }; },
  }) }, loginTargets: new LoginTargets(() => {}), loginTimeoutMs: timeout, adapters: { kiro: adapter } as Record<AccountKind, AccountAdapter>,
    routeResolver: createRouteResolver({ placeOf: ref => db.placeOf({ family: 'claude', id: ref.accountId }) }),
    vmLifecycle: { acquire: async () => { leases++; return { release: () => { leases--; } }; } } as never,
    checkUsage: () => ({ running: 0, boundSessions: 1, isDefault: false, delegateDefault: [] }),
    management: {} as never, updateLimit: vi.fn(), onDelegateDefaultChanged: vi.fn(), purgeAccount: vi.fn(), checkRoute: () => ({ ok: true }),
    readNetworkBinding: () => ({ status: 'none' }), setNetworkBinding: vi.fn(), clearNetworkBinding: vi.fn() });
  close = async () => {
    await facade.dispose(); await service.dispose(); vi.restoreAllMocks(); db.close();
    expect([leases, pages, running]).toEqual([0, 0, 0]);
    if (path.dirname(tmp) === os.tmpdir() && path.basename(tmp).startsWith('cosyee-')) fs.rmSync(tmp, { recursive: true, force: true });
  };
  const start = (place: AccountPlace, accountId?: string, method = 'builderId') => facade.startLogin({ kind: 'kiro', method, label: '\tnote\n', accountId,
    route: place === 'host' ? { place } : { place, vmId: 'legacy', via: 'direct' }, apiKey: method === 'apiKey' ? 'ksk_fake' : undefined,
    extra: { region: 'us-west-2', startUrl: 'https://example.awsapps.com/start' } });
  const wait = async (flowId: string, status: string) => {
    if (status === 'waiting') await vi.waitFor(() => expect(!!facade.getLogin(flowId)?.waiting?.userCode).toBe(true), { interval: 5 });
    await vi.waitFor(() => expect(facade.getLogin(flowId)?.status, facade.getLogin(flowId)?.error ?? status).toBe(status), { interval: 5 });
    return facade.getLogin(flowId)!.accountId!;
  };
  const resources = () => [groups.length, keys.length, creds.length];
  return { accounts, store, adapter, start, wait, live: () => live,  ready: () => !!finish, row, db, facade, service, changed, cli, request, calls, creds, resources, rootDir, get ctx() { return ctx; },
    async finish(code = 0, who = 'one') { identity = who; await vi.waitFor(() => expect(finish).toBeTypeOf('function'), { interval: 5 });
      finish(code); finish = undefined as never; } };
}

it('Kiro 适配器根目录与管理器实际分配、登记目录一致，不用 CLI 会话目录', async () => {
  const h = setup();
  const host = new Accounts({ store: h.store, running: () => 0, stop: async () => {}, onChanged: h.changed });
  try {
    const allocated = host.allocateKiroDir();
    expect(path.dirname(allocated.dir)).toBe(h.adapter.rootDir('host'));
    const { flowId } = h.start('vm');
    await h.wait(flowId, 'waiting');
    await h.finish();
    const id = await h.wait(flowId, 'done');
    expect(h.row(id)!.dir).toBeNull();
    expect(path.dirname(guestSessionRoot(h.row(id)!.guest!))).toBe(h.adapter.rootDir('vm'));
  } finally { host.dispose(); }
});

it.each(['失败', '取消', '超时', '重启'])('Kiro 新增%s不登记', async mode => {
  const h = setup(mode === '超时' ? 120 : 5000);
  const before = h.db.snapshot();
  const { flowId } = h.start('host');
  await h.wait(flowId, 'waiting');
  expect(hasStagingMarker(h.ctx.dir)).toBe(true);
  expect(h.db.snapshot()).toEqual(before);
  await expect(h.service.beginAccountLogin({ ...h.ctx, method: 'google' })).rejects.toThrow(/已有/);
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

it.each(['google', 'github'])('Kiro 本机 %s 通过门面提交回调地址', async method => {
  const h = setup();
  const { flowId } = h.start('host', undefined, method);
  await vi.waitFor(() => expect(h.facade.getLogin(flowId)?.waiting?.input).toBe('callback'));
  const page = new URL(h.facade.getLogin(flowId)!.waiting!.url!);
  const callback = new URL('/oauth/callback', page.searchParams.get('redirect_uri')!);
  callback.search = new URLSearchParams({ code: 'synthetic', state: page.searchParams.get('state')!, login_option: method }).toString();
  await h.facade.submitLoginCode(flowId, callback.href);
  const id = await h.wait(flowId, 'done');
  expect(h.row(id)?.api?.kiroMethod).toBe(method);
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
  await expect(h.facade.setRoute(id, { place: 'vm', vmId: 'legacy', via: 'direct' }, 'kiro')).rejects.toMatchObject({ code: 'ACCOUNT_ROUTE_FIXED' });
});

it('Kiro 同一密钥可添加多个独立账号', async () => {
  const h = setup();
  const add = () => h.wait(h.start('host', undefined, 'apiKey').flowId, 'done');
  const first = await add(), second = await add();
  expect(first).not.toBe(second);
  expect(h.row(first)?.dir).not.toBe(h.row(second)?.dir);
  expect(h.facade.list('kiro').map(row => row.authClass)).toEqual(['api', 'api']);
});

it('Kiro 从虚拟机换到本机密钥登录也被拒绝', async () => {
  const h = setup();
  const first = h.start('vm'); await h.wait(first.flowId, 'waiting'); await h.finish();
  const id = await h.wait(first.flowId, 'done');
  await expect(h.facade.setRoute(id, { place: 'host' }, 'kiro', { login: { method: 'apiKey' } })).rejects.toMatchObject({ code: 'ACCOUNT_ROUTE_FIXED' });
});

it.each([
  ['accountDb', 'Kiro 登录未接入账号库'],
  ['loginCommitted', 'Kiro 登录未接入提交通知'],
] as const)('Kiro 门面登录缺少 %s 时直接报错，不退回旧通知', async (hook, message) => {
  const h = setup();
  const runtimeChanged = vi.fn();
  Object.assign(h.accounts, { [hook]: undefined, runtimeChanged });
  const ctx = { mode: 'add', accountId: 'missing1', route: { place: 'host' }, method: 'apiKey', apiKey: 'ksk_fake',
    dir: '', signal: new AbortController().signal } as unknown as AdapterLoginContext;
  await expect(h.service.beginAccountLogin(ctx)).rejects.toThrow(message);
  expect(runtimeChanged).not.toHaveBeenCalled();
  expect(h.changed).not.toHaveBeenCalled();
});

it('Kiro 密钥重登允许变更身份', async () => {
  const h = setup();
  const first = h.start('host'); await h.wait(first.flowId, 'waiting'); await h.finish(0, 'other');
  const id = await h.wait(first.flowId, 'done');
  const retry = h.start('host', id, 'apiKey');
  expect(await h.wait(retry.flowId, 'done')).toBe(id);
  expect(h.row(id)?.api?.kiroMethod).toBe('apiKey');
});

it.each(['host', 'vm'] as const)('Kiro %s 设备授权读不到邮箱时本机允许换凭据、虚拟机拒绝发布', async place => {
  const h = setup();
  const first = h.start(place); await h.wait(first.flowId, 'waiting'); await h.finish();
  const id = await h.wait(first.flowId, 'done');
  expect(h.row(id)?.identityHash).toBeTruthy();
  const retry = h.start(place, id); await h.wait(retry.flowId, 'waiting'); await h.finish(0, '');
  if (place === 'vm') {
    await h.wait(retry.flowId, 'failed');
    expect(h.row(id)?.identityHash).toBe(hashEmail('one@example.invalid'));
    expect(h.row(id)?.guest?.generation).toBe(1);
  } else {
    expect(await h.wait(retry.flowId, 'done')).toBe(id);
    expect(h.row(id)?.identityHash).toBeFalsy();
  }
});

it('Kiro 本机拒绝重复登录后回收新建的服务凭据', async () => {
  const h = setup();
  const first = h.start('vm');
  await h.wait(first.flowId, 'waiting'); await h.finish();
  await h.wait(first.flowId, 'done');
  const before = h.db.snapshot();
  const { flowId } = h.start('host');
  await h.wait(flowId, 'waiting'); await h.finish();
  await h.wait(flowId, 'failed');
  expect(h.facade.getLogin(flowId)?.code).toBe('ACCOUNT_ALREADY_AUTHORIZED');
  expect(h.db.snapshot()).toEqual(before);
  await vi.waitFor(() => expect(h.resources()).toEqual([0, 0, 0]));
  expect(h.changed).toHaveBeenCalledTimes(1);
  expect(fs.existsSync(h.ctx.dir)).toBe(false);
});

it('Kiro 门面登录期间拒绝第二个登录', async () => {
  const h = setup();
  const { flowId } = h.start('vm', undefined, 'google');
  await h.wait(flowId, 'waiting');
  await h.finish();
  const id = await h.wait(flowId, 'done');
  expect(h.service.reloginProblem(id)).toBeNull();
  expect(h.service.reloginProblem('missing1')).toMatch(/不可用/);
  const first = h.start('vm', id);
  await h.wait(first.flowId, 'waiting');
  expect(() => h.start('vm', id)).toThrow(/正在登录/);
  await h.facade.cancelLogin(first.flowId);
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
    if (place === 'vm') {
      expect(h.row(id)).toMatchObject({ dir: null, guest: { engine: 'kiro', generation: 1 }, identityHash: hashEmail('one@example.invalid') });
      expect(h.facade.activeStagingDirs().size).toBe(0);
    } else {
      expect((await h.service.inspectAccountDir(h.ctx.dir, place)).identityHash).toBe(h.row(id)?.identityHash);
      expect(hasStagingMarker(h.ctx.dir)).toBe(false);
    }
    expect(h.db.revision).toBe(beforeInspect);
    const fields = place === 'vm' ? h.cli.mock.calls.flatMap(call => call[2]).join(' ') : JSON.stringify(h.request.mock.calls);
    expect(fields.includes('us-west-2') && fields.includes('example.awsapps.com')).toBe(true);
    const read = () => place === 'vm' ? [h.live()] : [fs.readFileSync(path.join(h.ctx.dir, API_FILE))];
    const original = read();
    for (const mode of ['失败', '取消', '占用', '异号', '写库', '成功']) {
      const release = mode !== '占用' ? undefined : place === 'host' ? occupyIdentity(h.db, { family: 'claude', id }) : (() => {
        const key = { family: 'claude', id: 'occupied1' } as const;
        h.db.write([{ op: 'add', family: key.family, place: 'vm', vmId: 'legacy', directoryPlace: 'vm', api: h.row(id)!.api,
          account: { id: key.id, dir: path.join(h.rootDir('vm'), key.id), label: 'other', createdAt: 1, identityHash: h.row(id)!.identityHash } }]);
        return () => h.db.write([{ op: 'remove', at: 2, key }]);
      })();
      if (release && place === 'host') {
        const dir = h.row('occupied1')!.dir!;
        fs.mkdirSync(dir, { recursive: true });
        fs.copyFileSync(path.join(h.row(id)!.dir!, API_FILE), path.join(dir, API_FILE));
      }
      if (mode === '异号' && place === 'host') h.db.write([{ op: 'patch', key: { family: 'claude', id }, patch: { identityHash: null } }]);
      const { flowId } = h.start(place, id);
      await h.wait(flowId, 'waiting');
      if (mode === '写库') vi.spyOn(h.db, place === 'vm' ? 'prepareGuest' : 'write').mockImplementationOnce(() => { throw new Error('拒绝'); });
      if (mode === '取消') {
        await vi.waitFor(() => expect(h.ready()).toBe(true), { interval: 5 });
        await h.facade.cancelLogin(flowId);
      } else await h.finish(mode === '失败' ? 1 : 0, mode === '异号' ? 'other' : 'one');
      await h.wait(flowId, mode === '成功' ? 'done' : 'failed');
      release?.();
      expect(read().every((bytes, i) => bytes.equals(original[i]!))).toBe(mode !== '成功');
      expect(h.changed).toHaveBeenCalledTimes(mode === '成功' ? 2 : 1);
    }
  });
  it('Kiro 从 ' + place + ' 换位置被拒绝', async () => {
    const h = setup();
    const first = h.start(place, undefined, 'idc');
    await h.wait(first.flowId, 'waiting'); await h.finish();
    const id = await h.wait(first.flowId, 'done');
    const key = { family: 'claude', id } as const;
    h.db.write([{ op: 'patch', key, patch: { maxRuns: 3 } }]);
    const to = place === 'vm' ? 'host' : 'vm';
    expect(h.facade.previewRemove(id, 'kiro').usage.boundSessions).toBe(1);
    const original = h.db.snapshot();
    await expect(h.facade.setRoute(id, to === 'vm' ? { place: to, vmId: 'legacy', via: 'direct' } : { place: to }, 'kiro')).rejects.toMatchObject({ code: 'ACCOUNT_ROUTE_FIXED' });
    expect(h.db.snapshot()).toEqual(original);
  });
}
