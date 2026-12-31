import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import type { AccountKind, AccountPlace, Route } from '@cosyee/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { StateStore } from '../workspaces.js';
import { AccountDatabase } from './database.js';
import { AgyAccounts } from './agy.js';
import { loginDeps, occupyIdentity } from './managerLoginTestHelper.js';
import { createAgyAdapter } from './adapters/index.js';
import { LoginTargets } from './loginTargets.js';
import { createAccountFacade } from './facade.js';
import { createRouteResolver } from './route.js';
import { isolatedAccountsRoot } from './isolated.js';
import { cleanupStagingDirs, hasStagingMarker } from './loginStaging.js';
import type { AccountAdapter, AdapterLoginContext } from './types.js';

let close: () => Promise<void>;
afterEach(async () => { await close(); vi.unstubAllEnvs(); });
const token = 'antigravity-oauth-token';
function setup(timeout = 5000) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-agy-login-'));
  const host = path.join(tmp, 'agy');
  vi.stubEnv('COSYEE_HOME', tmp);
  vi.stubEnv('COSYEE_AGY_ACCOUNTS_DIR', host);
  const db = new AccountDatabase({ file: ':memory:' });
  const store = Object.create(StateStore.prototype, { accountDb: { value: db }, isAccountDisabled: { value: () => false },
    state: { get: () => ({ agyAccounts: { active: db.snapshot().active.agy, list: db.snapshot().accounts.filter(a => a.family === 'agy' && !!a.dir && !a.removedAt) } }) } }) as StateStore;
  let ctx!: AdapterLoginContext;
  let proc!: ChildProcess;
  let dir = '';
  let running = 0;
  let pages = 0;
  let leases = 0;
  let seq = 0;
  const spawn = (where: string) => {
    dir = where;
    running++;
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, kill: () => child.emit('close', 1) }) as unknown as ChildProcess;
    child.once('close', code => { Object.assign(child, { exitCode: code }); running--; });
    child.stdin!.once('finish', () => child.kill());
    return proc = child;
  };
  const changed = vi.fn();
  const manager = new AgyAccounts({ store, onChanged: changed, resolveAgy: () => 'fake',
    spawnLogin: (_, args) => spawn(path.join(args[args.indexOf('--gemini-dir') + 1]!, args[args.indexOf('--app-data-dir') + 1]!)),
    vmLogin: { start: async id => {
      const child = spawn(path.join(isolatedAccountsRoot('agy'), id));
      return { child, stop: async () => { child.kill(); }, exited: new Promise(resolve => child.once('close', code => resolve({ code, signal: null }))) } as never;
    }, page: () => { pages++; return { url: 'synthetic', end: async () => { pages--; } }; } } });
  const rootDir = (place: AccountPlace) => place === 'host' ? host : isolatedAccountsRoot('agy');
  const mapped = loginDeps('agy', manager, db);
  const adapter = createAgyAdapter({ ...mapped, rootDir,
    beginLogin: value => { ctx = value; return mapped.beginLogin(value); } });
  const facade = createAccountFacade({ db, loginTargets: new LoginTargets(() => {}), loginTimeoutMs: timeout, adapters: { agy: adapter } as Record<AccountKind, AccountAdapter>,
    routeResolver: createRouteResolver({ placeOf: ref => db.placeOf({ family: 'agy', id: ref.accountId }), vmIdOf: ref => db.vmIdOf({ family: 'agy', id: ref.accountId }) }),
    vmLifecycle: { acquire: async () => { leases++; return { release: () => { leases--; } }; } } as never,
    checkUsage: () => ({ running: 0, boundSessions: 1, isDefault: false, delegateDefault: [] }),
    management: {} as never, updateLimit: vi.fn(), onDelegateDefaultChanged: vi.fn(), purgeAccount: vi.fn(), checkRoute: () => ({ ok: true }),
    readNetworkBinding: () => ({ status: 'none' }), setNetworkBinding: vi.fn(), clearNetworkBinding: vi.fn() });
  close = async () => {
    await facade.dispose(); manager.dispose(); db.close();
    expect([leases, pages, running]).toEqual([0, 0, 0]);
    if (path.dirname(tmp) === os.tmpdir() && path.basename(tmp).startsWith('cosyee-')) fs.rmSync(tmp, { recursive: true, force: true });
  };
  const start = (accountId?: string, route: Route = { place: 'host' }) => facade.startLogin({ kind: 'agy', method: 'oauth', label: 'note', accountId, route });
  const finish = (code = 0, identity = 'one') => {
    fs.writeFileSync(path.join(dir, token), JSON.stringify({ id_token_email: identity && identity + '@example.invalid', token: { refresh_token: `fake${++seq}` } }));
    proc.emit('close', code);
  };
  const wait = async (flowId: string, status: string) => {
    await vi.waitFor(() => expect(facade.getLogin(flowId)?.status).toBe(status), { interval: 5 });
    return facade.getLogin(flowId)!.accountId!;
  };
  return { start, finish, wait, db, facade, manager, changed, host, get ctx() { return ctx; }, get dir() { return dir; }, get proc() { return proc; } };
}

it.each(['失败', '取消', '超时', '重启'])('agy 新增%s不改默认账号', async mode => {
  const h = setup(mode === '超时' ? 120 : 5000);
  const before = h.db.snapshot();
  const { flowId } = h.start();
  await h.wait(flowId, 'waiting');
  expect(hasStagingMarker(h.dir)).toBe(true);
  expect(h.db.snapshot()).toEqual(before);
  await expect(h.manager.beginAccountLogin(h.ctx)).rejects.toThrow(/已有/);
  if (mode === '失败') h.finish(1);
  if (mode === '取消') await h.facade.cancelLogin(flowId);
  if (mode === '重启') {
    h.finish();
    const cleaned = cleanupStagingDirs({ roots: [h.host], family: 'agy', db: h.db });
    expect(cleaned.cleaned).toContain(path.basename(h.dir));
    expect(fs.existsSync(h.dir)).toBe(false);
    await h.facade.cancelLogin(flowId);
  }
  await h.wait(flowId, 'failed');
  expect(fs.existsSync(h.dir)).toBe(false);
  expect(h.db.snapshot()).toEqual(before);
  expect(h.changed).not.toHaveBeenCalled();
  expect(h.facade.activeStagingDirs().size).toBe(0);
});

it('agy 登记身份缺失时仍按当前令牌拒绝重复添加', async () => {
  const h = setup();
  const first = h.start();
  await h.wait(first.flowId, 'waiting'); h.finish();
  const id = await h.wait(first.flowId, 'done');
  h.db.write([{ op: 'patch', key: { family: 'agy', id }, patch: { identityHash: null } }]);
  const next = h.start();
  await h.wait(next.flowId, 'waiting'); h.finish();
  await h.wait(next.flowId, 'failed');
  expect(h.facade.getLogin(next.flowId)?.error).toContain('已经添加');
  expect(fs.existsSync(h.dir)).toBe(false);
});

it('agy 只在提交后设为默认，重登换入失败恢复文件', async () => {
  const h = setup();
  const first = h.start();
  await h.wait(first.flowId, 'waiting');
  expect(h.db.snapshot().active.agy).toBeNull();
  h.proc.stdout!.emit('data', Buffer.from('https://synthetic.invalid/o/oauth2/auth?x=1'));
  expect(h.facade.getLogin(first.flowId)?.waiting?.authCode).toBe('required');
  await h.facade.submitLoginCode(first.flowId, 'synthetic');
  h.finish();
  const id = await h.wait(first.flowId, 'done');
  expect(h.db.get({ family: 'agy', id })?.label).toBe('note');
  expect(h.manager.reloginProblem(id)).toBeNull();
  expect(h.manager.reloginProblem('default')).toMatch(/命令行/);
  expect(h.db.snapshot().active.agy).toBe(id);
  const beforeInspect = h.db.revision;
  expect((await h.manager.inspectAccountDir(h.dir, 'host')).identityHash).toBe(h.db.get({ family: 'agy', id })?.identityHash);
  expect(h.db.revision).toBe(beforeInspect);
  expect(hasStagingMarker(h.dir)).toBe(false);
  const file = path.join(h.dir, token);
  const original = fs.readFileSync(file);
  const key = { family: 'agy', id } as const;
  for (const mode of ['失败', '取消', '占用', '身份不可读', '异号', '写库', '成功']) {
    const release = mode === '占用' ? occupyIdentity(h.db, key) : undefined;
    if (mode === '异号') h.db.write([{ op: 'patch', key, patch: { identityHash: null } }]);
    const { flowId } = h.start(id);
    await h.wait(flowId, 'waiting');
    expect(fs.readFileSync(file).equals(original)).toBe(true);
    if (mode === '写库') vi.spyOn(h.db, 'write').mockImplementationOnce(() => { throw new Error('拒绝'); });
    if (mode === '取消') await h.facade.cancelLogin(flowId);
    else h.finish(mode === '失败' ? 1 : 0, mode === '异号' ? 'other' : mode === '身份不可读' ? '' : 'one');
    await h.wait(flowId, mode === '成功' ? 'done' : 'failed');
    expect(fs.readFileSync(file).equals(original)).toBe(mode !== '成功');
    release?.();
    expect(h.changed).toHaveBeenCalledTimes(mode === '成功' ? 2 : 1);
    expect(fs.existsSync(h.dir)).toBe(false);
  }
  const mapped = loginDeps('agy', h.manager, h.db);
  h.changed.mockClear();
  await mapped.setActive(null); await mapped.setActive(null);
  expect(h.db.snapshot().active.agy).toBeNull();
  expect(h.changed).toHaveBeenCalledTimes(1);
});

it('agy 未指定虚拟机时阻断登录，不写账号', () => {
  const h = setup();
  const before = h.db.snapshot();
  expect(() => h.start(undefined, { place: 'vm', via: 'direct' })).toThrow('请先指定虚拟机');
  expect(h.db.snapshot()).toEqual(before);
});

it('agy 虚拟机重登取消和写库失败都恢复原件', async () => {
  const h = setup();
  const route = { place: 'vm', vmId: 'legacy', via: 'direct' } as const;
  const first = h.start(undefined, route);
  await h.wait(first.flowId, 'waiting'); h.finish();
  const id = await h.wait(first.flowId, 'done');
  const file = path.join(h.dir, token);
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

it('agy 虚拟机备份第二个文件失败时，两个原件均保留', async () => {
  const h = setup();
  const route = { place: 'vm', vmId: 'legacy', via: 'direct' } as const;
  const first = h.start(undefined, route);
  await h.wait(first.flowId, 'waiting'); h.finish();
  const id = await h.wait(first.flowId, 'done');
  const state = path.join(h.dir, 'acp-auth-state.json');
  fs.writeFileSync(state, '{}');
  const read = () => [state, path.join(h.dir, token)].map(file => fs.readFileSync(file));
  const before = read();
  const rename = fs.renameSync;
  const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (from === state) throw new Error('文件占用');
    rename(from, to);
  });
  try { await h.wait(h.start(id, route).flowId, 'failed'); }
  finally { spy.mockRestore(); }
  expect(read().every((bytes, i) => bytes.equals(before[i]!))).toBe(true);
  expect(h.changed).toHaveBeenCalledTimes(1);
});

it('agy 取消后可再登录，新句柄仍拒绝并发启动', async () => {
  const h = setup();
  const first = h.start();
  await h.wait(first.flowId, 'waiting');
  expect(h.facade.listLogins()).toMatchObject([{ flowId: first.flowId, status: 'waiting' }]);
  await h.facade.cancelLogin(first.flowId);
  expect(h.facade.listLogins()).toEqual([]);
  const next = h.start();
  expect(next.status).toBe('preparing');
  expect(h.facade.listLogins()).toMatchObject([{ flowId: next.flowId, status: 'preparing' }]);
  await h.wait(next.flowId, 'waiting');
  await expect(h.manager.beginAccountLogin({ ...h.ctx, signal: new AbortController().signal })).rejects.toMatchObject({ code: 'CONFLICT', error: { retryable: true } });
  h.finish();
  const id = path.basename(h.dir);
  expect(await h.wait(next.flowId, 'done')).toBe(id);
  expect(h.facade.listLogins()).toEqual([]);
  expect(h.db.get({ family: 'agy', id })).toMatchObject({ label: 'note', dir: h.dir });
  expect(h.changed).toHaveBeenCalledTimes(1);
});

for (const place of ['host', 'vm'] as const) it.each(['空', '重复', '回滚'])('agy 从 ' + place + ' 换位置：%s', async mode => {
  const h = setup();
  const to = place === 'host' ? 'vm' : 'host';
  const first = h.start(undefined, place === 'host' ? { place } : { place, vmId: 'legacy', via: 'direct' });
  await h.wait(first.flowId, 'waiting'); h.finish();
  const id = await h.wait(first.flowId, 'done');
  const key = { family: 'agy', id } as const;
  h.db.write([{ op: 'patch', key, patch: { maxRuns: 3 } }]);
  expect(h.facade.previewRemove(id, 'agy').usage.boundSessions).toBe(1);
  const result = await h.facade.setRoute(id, to === 'vm' ? { place: to, vmId: 'legacy', via: 'direct' } : { place: to }, 'agy');
  if (result.status !== 'login-started') throw new Error('需要登录');
  const { flowId } = result.flow;
  await h.wait(flowId, 'waiting');
  expect((await h.manager.inspectAccountDir(h.db.get(key)!.dir!, place)).loggedIn).toBe(true);
  if (mode !== '空') h.db.write([{ op: 'add', place: to, vmId: to === 'vm' ? 'legacy' : undefined, directoryPlace: to, family: 'agy', account: { id: 'duplicate1', dir: h.dir + 'other',
    label: 'other', createdAt: 1, identityHash: h.db.get(key)!.identityHash } }]);
  const before = h.db.snapshot();
  h.finish();
  if (mode !== '空') {
    await h.wait(flowId, 'duplicate');
    const other = h.start();
    await h.wait(other.flowId, 'waiting');
    await h.facade.cancelLogin(other.flowId);
    await new Promise(resolve => setImmediate(resolve));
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
    expect(h.facade.list('agy').filter(row => row.id !== 'default').map(row => row.id)).toEqual([next]);
    expect(h.db.get({ ...key, id: next })?.maxRuns).toBe(3);
    if (mode === '重复') expect(h.db.get({ ...key, id: 'duplicate1' })?.movedTo).toBe(next);
  }
});
