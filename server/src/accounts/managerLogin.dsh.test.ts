import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import type { AccountKind } from '@cosyee/shared';
import { StateStore } from '../workspaces.js';
import { accountUseCount } from './account-purge.js';
import { loginDeps, occupyIdentity } from './managerLoginTestHelper.js';
import { createDshAdapter } from './adapters/dsh.js';
import { AccountDatabase } from './database.js';
import { DshAccounts } from './dsh.js';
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

it('自定义地址不验证或查余额；重复待确认不占位；原账号优先且整批回滚', async () => {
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
  s.db.write([{ op: 'place', key, place: 'vm' }, { op: 'patch', key, patch: { maxRuns: 3 } }]);
  const flow = s.facade.startLogin({ ...options, kind: family, route }).flowId;
  await s.wait(flow, 'duplicate');
  expect(s.facade.getLogin(flow)?.duplicate).toMatchObject({ existingAccountId: key.id, existingPlace: 'vm' });
  expect(s.request).not.toHaveBeenCalled();
  const concurrent = await s.start();
  await expect(s.manager.beginAccountLogin(s.context())).rejects.toMatchObject({ error: { code: 'CONFLICT', retryable: true } });
  await s.facade.cancelLogin(concurrent);
  await s.wait(concurrent, 'failed');
  const result = s.prepared()!;
  expect(result.label).toBe('A');
  expect(readDshAccountMeta(result.dir)?.baseUrl).toBe(options.baseUrl);
  expect((await s.manager.inspectAccountDir(result.dir, 'host')).identityHash).toBe(result.identityHash);
  const id = path.basename(result.dir);
  const commit = (second: string) => result.commitAccount({ id, dir: result.dir, place: 'host', label: 'B', identityHash: result.identityHash,
    replaces: [{ key }, { key: { family, id: second } }] });
  const before = s.db.snapshot();
  expect(() => commit('missing1')).toThrow(); expect(s.db.snapshot()).toEqual(before);
  s.db.write([{ op: 'add', family, account: { id: 'other001', label: 'C', dir: path.join(s.tmp, 'other001'), createdAt: 1 } }]);
  commit('other001');
  expect(s.db.get({ family, id })?.maxRuns).toBe(3);
});
