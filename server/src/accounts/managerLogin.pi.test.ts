import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { StateStore } from '../workspaces.js';
import { accountUseCount } from './account-purge.js';
import { loginDeps, occupyIdentity } from './managerLoginTestHelper.js';
import { createPiAdapter } from './adapters/pi.js';
import { AccountDatabase } from './database.js';
import { LoginTargets } from './loginTargets.js';
import { createAccountFacade, type AccountFacadeDeps } from './facade.js';
import { hasStagingMarker } from './loginStaging.js';
import { PiAccounts } from './pi.js';
import { readCustomModels, readPiCustomRange } from './pi-status.js';
import { createRouteResolver } from './route.js';
import type { AdapterLoginContext, AdapterLoginOutcome } from './types.js';

const family = 'pi';
const route = { place: 'host' } as const;
const options = { method: 'apiKey', provider: 'anthropic', apiKey: 'synthetic', label: 'A' };
let teardown: () => Promise<void>;
afterEach(async () => { await teardown(); vi.restoreAllMocks(); });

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
  const deps = { store, onChanged: changed, accountsRoot: () => root, fetchModels: vi.fn(async () => ['auto']),
    resolvePi: () => ({ pkgRoot: tmp, cliJs: path.join(tmp, 'dist/cli.js'), rawPath: 'fake', installKind: 'npm' as const }),
    spawnHelper: (_: string[], env: NodeJS.ProcessEnv) => {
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
  return { initial, tmp, root, deps, manager, db, changed, facade, start, wait, children, release, prepared: () => prepared, context: () => context };
}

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

it('提交后通知一次；重复待确认不占登录位；迁移按原账号优先且整批回滚', async () => {
  const s = setup(); s.release();
  const first = s.facade.startLogin({ ...options, kind: family, route }).flowId;
  await s.wait(first, 'done');
  expect(s.changed).toHaveBeenCalledTimes(1);
  const key = { family, id: s.facade.getLogin(first)!.accountId! } as const;
  expect(s.db.get(key)).toMatchObject({ label: 'A', provider: 'anthropic', authType: 'apiKey' });
  s.db.write([{ op: 'place', key, place: 'vm' }, { op: 'patch', key, patch: { maxRuns: 3 } }]);
  const flow = s.facade.startLogin({ ...options, kind: family, route }).flowId;
  await s.wait(flow, 'duplicate');
  const another = s.start();
  await s.wait(another, 'waiting');
  await expect(s.manager.beginAccountLogin(s.context())).rejects.toMatchObject({ error: { code: 'CONFLICT', retryable: true } });
  s.children[0]!.close(1);
  await s.wait(another, 'failed');
  const result = s.prepared()!;
  const id = path.basename(result.dir);
  const commit = (second: string) => result.commitAccount({ id, dir: result.dir, place: 'host', label: 'B', identityHash: result.identityHash,
    replaces: [{ key }, { key: { family, id: second } }] });
  const before = s.db.snapshot();
  expect(() => commit('missing1')).toThrow(); expect(s.db.snapshot()).toEqual(before);
  s.db.write([{ op: 'add', family, account: { id: 'other001', label: 'C', dir: path.join(s.tmp, 'other001'), createdAt: 1, provider: 'anthropic', authType: 'apiKey' } }]);
  commit('other001');
  expect(s.db.get({ family, id })?.maxRuns).toBe(3);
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
