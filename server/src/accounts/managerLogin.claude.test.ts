import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import type { AccountKind, AccountPlace, Route } from '@cosyee/shared';
import { StateStore } from '../workspaces.js';
import { loginDeps, occupyIdentity } from './managerLoginTestHelper.js';
import { createClaudeAdapter } from './adapters/index.js';
import { LoginTargets } from './loginTargets.js';
import { createAccountFacade } from './facade.js';
import { createRouteResolver } from './route.js';
import { AccountDatabase } from './database.js';
import { Accounts } from './index.js';
import { isolatedAccountsRoot } from './isolated.js';
import { hasStagingMarker, cleanupStagingDirs } from './loginStaging.js';
import type { AccountAdapter, AdapterLoginContext } from './types.js';

let close: () => Promise<void>;
afterEach(async () => { await close(); vi.unstubAllEnvs(); });

function setup(timeout = 5000) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-claude-login-'));
  const host = path.join(tmp, 'accounts');
  vi.stubEnv('COSYEE_HOME', tmp);
  vi.stubEnv('COSYEE_ACCOUNTS_DIR', host);
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(tmp, 'base'));
  fs.mkdirSync(path.join(tmp, 'base', 'projects'), { recursive: true });
  const db = new AccountDatabase({ file: ':memory:' });
  const store = Object.create(StateStore.prototype, { accountDb: { value: db }, isAccountDisabled: { value: () => false }, state: { value: { accounts: { sessions: {}, list: [] } } } }) as StateStore;
  const onChanged = vi.fn();
  let ctx!: AdapterLoginContext;
  let proc!: ChildProcess;
  let dir = '';
  let leases = 0;
  let pages = 0;
  let count = 0;
  let running = 0;
  const spawn = (where: string) => {
    dir = where;
    running++;
    proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, kill: () => proc.emit('close', 1) }) as unknown as ChildProcess;
    proc.once('close', () => { running--; });
    return proc;
  };
  const manager = new Accounts({ store, running: () => 0, stop: async () => {}, onChanged,
    spawnLogin: env => spawn(env.CLAUDE_CONFIG_DIR!), vmLogin: {
      profile: async () => ({ accountUuid: 'one' }),
      start: async id => {
        const child = spawn(path.join(isolatedAccountsRoot('claude'), id));
        return { child, stop: async () => { child.kill(); }, exited: new Promise(resolve => child.once('close', code => resolve({ code, signal: null }))) } as never;
      },
      page: () => { pages++; return { url: 'synthetic', end: async () => { pages--; } }; },
    } });
  const rootDir = (place: AccountPlace) => place === 'host' ? host : isolatedAccountsRoot('claude');
  const mapped = loginDeps('claude', manager, db);
  const adapter = createClaudeAdapter({ ...mapped, rootDir,
    beginLogin: value => { ctx = value; return mapped.beginLogin(value); } });
  const setNetworkBinding = vi.fn(), clearNetworkBinding = vi.fn();
  const facade = createAccountFacade({ db, loginTargets: new LoginTargets(() => {}), loginTimeoutMs: timeout, adapters: { claude: adapter } as Record<AccountKind, AccountAdapter>,
    routeResolver: createRouteResolver({ placeOf: ref => db.placeOf({ family: 'claude', id: ref.accountId }), vmIdOf: ref => db.vmIdOf({ family: 'claude', id: ref.accountId }) }),
    vmLifecycle: { acquire: async () => { leases++; return { release: () => { leases--; } }; } } as never,
    checkUsage: () => ({ running: 0, boundSessions: 1, isDefault: false, delegateDefault: [] }),
    management: {} as never, updateLimit: vi.fn(), onDelegateDefaultChanged: vi.fn(), purgeAccount: vi.fn(), checkRoute: () => ({ ok: true }),
    readNetworkBinding: () => ({ status: 'none' }), setNetworkBinding, clearNetworkBinding });
  close = async () => {
    await facade.dispose(); manager.dispose(); db.close();
    expect([leases, pages, running]).toEqual([0, 0, 0]);
    if (path.dirname(tmp) === os.tmpdir() && path.basename(tmp).startsWith('cosyee-')) fs.rmSync(tmp, { recursive: true, force: true });
  };
  const start = (accountId?: string, route: Route = { place: 'host' }) => facade.startLogin({ kind: 'claude', method: 'oauth', label: 'note', accountId, route });
  const finish = (code = 0, accountUuid = 'one', emailAddress?: string) => {
    fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { refreshToken: `fake${++count}` } }));
    fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid, emailAddress } }));
    proc.emit('close', code);
  };
  const wait = async (flowId: string, status: string) => {
    await vi.waitFor(() => expect(facade.getLogin(flowId)?.status, facade.getLogin(flowId)?.error ?? status).toBe(status), { interval: 5 });
    return facade.getLogin(flowId)!.accountId!;
  };
  return { start, finish, wait, db, facade, manager, onChanged, host, setNetworkBinding, clearNetworkBinding, get ctx() { return ctx; }, get dir() { return dir; }, get proc() { return proc; } };
}

function subscription(dir: string, accountUuid?: string, emailAddress?: string) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { refreshToken: 'synthetic' } }));
  fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid, emailAddress } }));
}

it.each(['缺失', '过期', '缺编号'])('Claude 登记身份%s时复核当前凭据', async mode => {
  const h = setup();
  const list = vi.spyOn(h.manager, 'list');
  const first = h.start();
  await h.wait(first.flowId, 'waiting'); h.finish();
  const id = await h.wait(first.flowId, 'done');
  const dir = h.dir;
  const email = 'synthetic' + '@example.invalid';
  if (mode === '过期') {
    subscription(dir, 'two');
    const add = h.start();
    await h.wait(add.flowId, 'waiting'); h.finish();
    await h.wait(add.flowId, 'done');
  } else {
    h.db.write([{ op: 'patch', key: { family: 'claude', id }, patch: { identityHash: null } }]);
    if (mode === '缺编号') subscription(dir, undefined, email);
  }
  const next = h.start();
  await h.wait(next.flowId, 'waiting'); h.finish(0, mode === '过期' ? 'two' : 'one', email.toUpperCase());
  await h.wait(next.flowId, 'failed');
  expect(h.facade.getLogin(next.flowId)?.error).toContain('已经添加');
  expect(JSON.stringify(h.facade.getLogin(next.flowId)).toLowerCase()).not.toContain(email);
  expect(fs.existsSync(h.dir)).toBe(false);
  expect(list).not.toHaveBeenCalled();
});

it.each(['缺失', '过期', '确认前登记变化', '确认前凭据变化'])('Claude 跨位置替换本机默认账号：%s', async mode => {
  const h = setup();
  const key = { family: 'claude', id: 'default' } as const;
  const base = process.env.CLAUDE_CONFIG_DIR!;
  subscription(base, 'one');
  h.db.seedPlaces([{ key, place: 'host' }]);
  if (mode === '过期') h.db.write([{ op: 'patch', key, patch: { identityHash: 'a'.repeat(64) } }]);
  const { flowId } = h.start(undefined, { place: 'vm', vmId: 'legacy', via: 'direct' });
  await h.wait(flowId, 'waiting'); h.finish();
  await h.wait(flowId, 'duplicate');
  if (mode === '确认前登记变化') h.db.write([{ op: 'patch', key, patch: { identityHash: 'b'.repeat(64) } }]);
  if (mode === '确认前凭据变化') subscription(base, 'two');
  if (mode.startsWith('确认前')) {
    await expect(h.facade.resolveDuplicate(flowId, 'use-new')).rejects.toThrow(/身份已变更/);
    await h.wait(flowId, 'failed');
    expect(h.db.get(key)?.hiddenIdentity).toBeUndefined();
    expect(fs.existsSync(h.dir)).toBe(false);
    return;
  }
  await h.facade.resolveDuplicate(flowId, 'use-new');
  const id = await h.wait(flowId, 'done');
  expect(h.db.get(key)?.hiddenIdentity).toBe(h.db.get({ ...key, id })!.identityHash);
  expect(h.manager.isDefaultVisible()).toBe(false);
  expect(h.facade.list('claude').some(row => row.id === 'default')).toBe(false);
});

it.each(['取消', '关闭', '同名并发', '移除原账号'])('Claude 核验暂存目录期间%s回滚网络绑定、暂存和登记', async mode => {
  const h = setup();
  const route = { place: 'vm', vmId: 'legacy', via: 'direct' } as const;
  let origin: string | undefined;
  if (mode === '移除原账号') {
    const first = h.start();
    await h.wait(first.flowId, 'waiting'); h.finish();
    origin = await h.wait(first.flowId, 'done');
  }
  const move = origin && await h.facade.setRoute(origin, route, 'claude');
  if (move && move.status !== 'login-started') throw new Error('需要登录');
  const { flowId } = move ? move.flow : h.start(undefined, route);
  await h.wait(flowId, 'waiting');
  const original = fs.promises.realpath;
  let release!: (dir: string) => void;
  const gate = new Promise<string>(resolve => { release = resolve; });
  const entered = vi.fn();
  const spy = vi.spyOn(fs.promises, 'realpath').mockImplementation(async file => {
    if (String(file) !== h.dir) return original(file);
    entered(); return gate;
  });
  try {
    h.finish();
    await vi.waitFor(() => expect(entered).toHaveBeenCalled());
    expect(h.setNetworkBinding).toHaveBeenCalledOnce();
    if (origin) h.db.write([{ op: 'remove', key: { family: 'claude', id: origin }, at: Date.now() }]);
    if (mode === '同名并发') {
      const dir = h.dir + 'other';
      subscription(dir, 'one');
      h.db.write([{ op: 'add', place: 'vm', vmId: 'legacy', directoryPlace: 'vm', family: 'claude',
        account: { id: 'duplicate1', dir, label: 'other', createdAt: 1, identityHash: 'a'.repeat(64) } }]);
    }
    const before = h.db.snapshot();
    const stop = mode === '取消' ? h.facade.cancelLogin(flowId) : mode === '关闭' ? h.facade.dispose() : h.wait(flowId, 'failed');
    release(h.dir);
    await stop;
    expect(h.clearNetworkBinding).toHaveBeenCalledOnce();
    expect(h.db.snapshot()).toEqual(before);
    expect(fs.existsSync(h.dir)).toBe(false);
    expect(h.facade.activeStagingDirs().size).toBe(0);
  } finally { release(h.dir); spy.mockRestore(); }
});

it.each(['失败', '取消', '超时', '重启'])('Claude 新增%s不留账号和占用', async mode => {
  const h = setup(mode === '超时' ? 120 : 5000);
  const before = h.db.snapshot();
  const { flowId } = h.start();
  await h.wait(flowId, 'waiting');
  expect(hasStagingMarker(h.dir)).toBe(true);
  expect(h.db.snapshot()).toEqual(before);
  await expect(h.manager.beginClaudeLogin(h.ctx)).rejects.toMatchObject({ code: 'CONFLICT', error: { retryable: true } });
  if (mode === '失败') h.finish(1);
  if (mode === '取消') await h.facade.cancelLogin(flowId);
  if (mode === '重启') {
    h.finish();
    const cleaned = cleanupStagingDirs({ roots: [h.host], family: 'claude', db: h.db });
    expect(cleaned.cleaned).toContain(path.basename(h.dir));
    expect(fs.existsSync(h.dir)).toBe(false);
    await h.facade.cancelLogin(flowId);
  }
  await h.wait(flowId, 'failed');
  expect(fs.existsSync(h.dir)).toBe(false);
  expect(h.db.snapshot()).toEqual(before);
  expect(h.onChanged).not.toHaveBeenCalled();
  expect(h.facade.activeStagingDirs().size).toBe(0);
});

it('Claude 重登先等登记目录核验，核验完成才启动登录句柄', async () => {
  const h = setup();
  const first = h.start();
  await h.wait(first.flowId, 'waiting'); h.finish();
  const id = await h.wait(first.flowId, 'done');
  const key = { family: 'claude', id } as const;
  const previous = h.ctx;
  let release!: (dir: string) => void;
  const gate = new Promise<string>(resolve => { release = resolve; });
  const spy = vi.spyOn(fs.promises, 'realpath').mockImplementationOnce(() => gate);
  try {
    h.db.write([{ op: 'remove', key, at: Date.now() }]);
    h.db.write([{ op: 'restore', key, place: 'host' }]);
    const { flowId } = h.start(id);
    await new Promise(resolve => setImmediate(resolve));
    expect(h.db.get(key)?.directoryPlace).toBe('pending');
    expect(h.ctx === previous).toBe(true);
    release(h.dir);
    await h.wait(flowId, 'waiting');
    expect(h.ctx === previous).toBe(false);
    await h.facade.cancelLogin(flowId);
  } finally { release(h.dir); spy.mockRestore(); }
});

it('Claude 重登退出后才恢复；写库失败、身份变化与取消不覆盖旧登录', async () => {
  const h = setup();
  const first = h.start();
  await h.wait(first.flowId, 'waiting');
  h.proc.stdout!.emit('data', Buffer.from('https://synthetic.invalid/oauth/authorize?x=1'));
  expect(h.facade.getLogin(first.flowId)?.waiting?.authCode).toBe('optional');
  await h.facade.submitLoginCode(first.flowId, 'synthetic');
  h.finish();
  const id = await h.wait(first.flowId, 'done');
  expect(h.db.get({ family: 'claude', id })?.label).toBe('note');
  expect(h.manager.reloginProblem(id)).toBeNull();
  expect(h.manager.reloginProblem('missing1')).toMatch(/不存在/);
  const beforeInspect = h.db.revision;
  expect((await h.manager.inspectClaudeDir(h.dir, 'host')).identityHash).toBe(h.db.get({ family: 'claude', id })?.identityHash);
  expect(h.db.revision).toBe(beforeInspect);
  expect(hasStagingMarker(h.dir)).toBe(false);
  const file = path.join(h.dir, '.credentials.json');
  const original = fs.readFileSync(file);
  const info = path.join(h.dir, '.claude.json');
  const before = fs.readFileSync(info);
  const key = { family: 'claude', id } as const;
  for (const mode of ['失败', '取消', '占用', '身份不可读', '异号', '写库', '成功']) {
    const release = mode === '占用' ? occupyIdentity(h.db, key) : undefined;
    if (release) subscription(h.db.get({ ...key, id: 'occupied1' })!.dir!, 'one');
    if (mode === '异号') h.db.write([{ op: 'patch', key, patch: { identityHash: null } }]);
    const { flowId } = h.start(id);
    await h.wait(flowId, 'waiting');
    if (mode === '写库') vi.spyOn(h.db, 'write').mockImplementationOnce(() => { throw new Error('拒绝'); });
    if (mode === '取消') {
      fs.writeFileSync(file, '{');
      await h.facade.cancelLogin(flowId);
    } else h.finish(mode === '失败' ? 1 : 0, mode === '异号' ? 'other' : mode === '身份不可读' ? '' : 'one');
    await h.wait(flowId, mode === '成功' ? 'done' : 'failed');
    expect(fs.readFileSync(file).equals(original)).toBe(mode !== '成功');
    release?.();
    if (mode !== '成功') expect(fs.readFileSync(info).equals(before)).toBe(true);
    expect(h.onChanged).toHaveBeenCalledTimes(mode === '成功' ? 2 : 1);
  }
});

it('Claude 虚拟机重登取消和写库失败都恢复原件', async () => {
  const h = setup();
  const route = { place: 'vm', vmId: 'legacy', via: 'direct' } as const;
  const first = h.start(undefined, route);
  await h.wait(first.flowId, 'waiting'); h.finish();
  const id = await h.wait(first.flowId, 'done');
  const file = path.join(h.dir, '.credentials.json');
  const original = fs.readFileSync(file);
  for (const mode of ['取消', '写库', '成功']) {
    const { flowId } = h.start(id, route);
    await h.wait(flowId, 'waiting');
    if (mode === '写库') vi.spyOn(h.db, 'write').mockImplementationOnce(() => { throw new Error('拒绝'); });
    if (mode === '取消') { fs.writeFileSync(file, '{'); await h.facade.cancelLogin(flowId); }
    else h.finish();
    await h.wait(flowId, mode === '成功' ? 'done' : 'failed');
    expect(fs.readFileSync(file).equals(original)).toBe(mode !== '成功');
  }
});

it('Claude 取消后可再登录，执行中阻止并发句柄' , async () => {
  const h = setup();
  const first = h.start();
  await h.wait(first.flowId, 'waiting');
  await h.facade.cancelLogin(first.flowId);
  const next = h.start();
  await h.wait(next.flowId, 'waiting');
  await expect(h.manager.beginClaudeLogin({ ...h.ctx, signal: new AbortController().signal })).rejects.toMatchObject({ code: 'CONFLICT', error: { retryable: true } });
  h.finish();
  const id = path.basename(h.dir);
  expect(await h.wait(next.flowId, 'done')).toBe(id);
  expect(h.db.get({ family: 'claude', id })).toMatchObject({ label: 'note', dir: h.dir });
  expect(h.onChanged).toHaveBeenCalledWith({ notify: 'refresh' });
});

for (const place of ['host', 'vm'] as const) it.each(['空', '重复', '回滚'])('Claude 从 ' + place + ' 换位置：%s', async mode => {
  const h = setup();
  const to = place === 'host' ? 'vm' : 'host';
  const first = h.start(undefined, place === 'host' ? { place } : { place, vmId: 'legacy', via: 'direct' });
  await h.wait(first.flowId, 'waiting'); h.finish();
  const id = await h.wait(first.flowId, 'done');
  const key = { family: 'claude', id } as const;
  expect(h.db.get(key)?.directoryPlace).toBeUndefined();
  expect(h.db.directoryReady(key)).toBeUndefined();
  expect(h.db.placeOf(key)).toBe(place);
  h.db.write([{ op: 'patch', key, patch: { maxRuns: 3 } }]);
  expect(h.facade.previewRemove(id, 'claude').usage.boundSessions).toBe(1);
  const result = await h.facade.setRoute(id, to === 'vm' ? { place: to, vmId: 'legacy', via: 'direct' } : { place: to }, 'claude');
  if (result.status !== 'login-started') throw new Error('需要登录');
  const { flowId } = result.flow;
  await h.wait(flowId, 'waiting');
  expect((await h.manager.inspectClaudeDir(h.db.get(key)!.dir!, place)).loggedIn).toBe(true);
  if (mode !== '空') {
    subscription(h.dir + 'other', 'one');
    h.db.write([{ op: 'add', place: to, vmId: to === 'vm' ? 'legacy' : undefined, directoryPlace: to, family: 'claude', account: { id: 'duplicate1', dir: h.dir + 'other',
      label: 'other', createdAt: 1, identityHash: 'a'.repeat(64) } }]);
  }
  const before = h.db.snapshot();
  h.finish();
  if (mode !== '空') {
    await h.wait(flowId, 'duplicate');
    const other = h.start();
    await h.wait(other.flowId, 'waiting');
    await h.facade.cancelLogin(other.flowId);
    if (mode === '回滚') {
      const write = h.db.write.bind(h.db);
      vi.spyOn(h.db, 'write').mockImplementationOnce(changes => write([...changes, { op: 'invalidate', key: { ...key, id: 'missing1' } }]));
    }
    await h.facade.resolveDuplicate(flowId, 'use-new').catch(() => {});
  }
  const next = await h.wait(flowId, mode === '回滚' ? 'failed' : 'done');
  if (mode === '回滚') {
    expect(h.db.snapshot()).toEqual(before);
    expect(h.db.resolveMovedTo(key).id).toBe(id);
  } else {
    expect(h.db.get(key)?.movedTo).toBe(next);
    expect(h.db.resolveMovedTo(key).id).toBe(next);
    expect(h.facade.list('claude').filter(row => row.id !== 'default').map(row => row.id)).toEqual([next]);
    expect(h.db.get({ ...key, id: next })?.maxRuns).toBe(3);
    if (mode === '重复') expect(h.db.get({ ...key, id: 'duplicate1' })?.movedTo).toBe(next);
  }
});
