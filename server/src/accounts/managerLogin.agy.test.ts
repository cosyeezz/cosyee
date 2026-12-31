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
import { quotaSeverity } from '@cosyee/shared';
import { emptyFields } from './account-migration.js';
import { AgyAccounts, hashEmail } from './agy.js';
import { GuestStore, type GuestRequest } from './guestStore.js';
import type { AccountRequest } from '../vm/accountProtocol.js';
import { guestRuntimeSite } from './guestSessions.js';
import { agyGuest } from './guestAgy.js';
import { agyLoginArgs } from '../engine/adapters/codex/common/host.js';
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
  const db = new AccountDatabase({ file: path.join(tmp, 'accounts.sqlite'), legacy: { raw: {}, sanitized: emptyFields(), groupsFile: null } });
  const store = Object.create(StateStore.prototype, { accountDb: { value: db }, isAccountDisabled: { value: () => false },
    state: { get: () => ({ delegateDefaultAccounts: {}, agyAccounts: { active: db.snapshot().active.agy, list: db.snapshot().accounts.filter(a => a.family === 'agy' && !!a.dir && !a.removedAt) } }) } }) as StateStore;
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
    vmRunning: () => !vm.offline,
    guestStatus: async () => ({ loggedIn: true, identityHash: hashEmail(vm.identity) }),
    vmQuota: async () => {
      if (vm.offline) throw new Error('虚拟机未运行');
      return { at: Date.now(), groups: [{ name: 'Gemini', buckets: [{ window: '5h', percent: 10, severity: quotaSeverity(10), resetsAt: null }] }] };
    } });
  const vm = { offline: false, lost: false, failState: false, generation: 0, live: ['', ''], staged: ['', ''], identity: '', args: [] as string[][] };
  const request = async (req: AccountRequest, opts: { start: boolean }) => {
    expect(opts.start).toBe(false);
    if (vm.offline) return { ok: false, error: 'vm_not_running' };
    if (req.op === 'begin') { vm.staged = ['', '']; vm.identity = ''; }
    if (req.op === 'rollback') vm.staged = ['', ''];
    if (req.op === 'commit') {
      if (vm.failState) return { ok: false, error: 'rejected' };
      vm.live = [...vm.staged]; vm.generation++; changed();
      if (vm.lost) return { ok: false, error: 'disconnected' };
    }
    return { ok: true, result: { generation: vm.generation, txGeneration: vm.generation, state: vm.failState ? 'ready' : 'committed' } };
  };
  const repositories = new Map<string, GuestStore>();
  const rootDir = (place: AccountPlace) => place === 'host' ? host : isolatedAccountsRoot('agy');
  const mapped = loginDeps('agy', manager, db);
  const adapter = createAgyAdapter({ ...mapped, rootDir,
    beginLogin: value => { ctx = value; return mapped.beginLogin(value); } });
  const network: import('./loginFlow.js').LoginVm = {
    loginTargets: new LoginTargets(() => {}),
    vmLifecycle: { acquire: async () => { leases++; return { release: () => { leases--; } }; } } as never,
    checkRoute: () => ({ ok: true }), readNetworkBinding: () => ({ status: 'none' }), setNetworkBinding: vi.fn(), clearNetworkBinding: vi.fn(),
  };
  const facade = createAccountFacade({ db, ...network, forVm: () => network, loginTimeoutMs: timeout, adapters: { agy: adapter } as Record<AccountKind, AccountAdapter>,
    guest: { store: id => {
      if (!repositories.has(id)) repositories.set(id, new GuestStore(db, id, request as GuestRequest));
      return repositories.get(id)!;
    }, login: () => ({
      start: async () => {
        const site = agyGuest.site({ txId: 'test' }, false);
        expect(site.mounts).toEqual([]);
        vm.args.push(agyLoginArgs(site.home));
        const child = spawn('');
        setImmediate(() => child.stdout!.emit('data', Buffer.from('https://accounts.google.com/o/oauth2/auth?x=1\n')));
        return { child, stop: async () => { if (child.exitCode === null) child.kill(); }, exited: new Promise(resolve => child.once('close', code => resolve({ code, signal: null }))) } as never;
      },
      profile: async () => ({ identityHash: hashEmail(vm.identity) }),
      page: () => { pages++; return { url: 'synthetic', end: async () => { pages--; } }; },
    }) },
    routeResolver: createRouteResolver({ placeOf: ref => db.placeOf({ family: 'agy', id: ref.accountId }), vmIdOf: ref => db.vmIdOf({ family: 'agy', id: ref.accountId }) }),
    checkUsage: () => ({ running: 0, boundSessions: 1, isDefault: false, delegateDefault: [] }),
    management: {} as never, updateLimit: vi.fn(), onDelegateDefaultChanged: vi.fn(), purgeAccount: vi.fn() });
  close = async () => {
    await facade.dispose(); manager.dispose(); db.close();
    expect([leases, pages, running]).toEqual([0, 0, 0]);
    if (path.dirname(tmp) === os.tmpdir() && path.basename(tmp).startsWith('cosyee-')) fs.rmSync(tmp, { recursive: true, force: true });
  };
  const start = (accountId?: string, route: Route = { place: 'host' }) => facade.startLogin({ kind: 'agy', method: 'oauth', label: 'note', accountId, route });
  const finish = (code = 0, identity = 'one') => {
    if (!dir) { vm.identity = identity + '@example.invalid'; vm.staged = [`sentinel-oauth-${++seq}`, `sentinel-acp-${seq}`]; }
    else fs.writeFileSync(path.join(dir, token), JSON.stringify({ id_token_email: identity && identity + '@example.invalid', token: { refresh_token: `fake${++seq}` } }));
    proc.emit('close', code);
  };
  const wait = async (flowId: string, status: string) => {
    await vi.waitFor(() => expect(facade.getLogin(flowId)?.status).toBe(status), { interval: 5 });
    return facade.getLogin(flowId)!.accountId!;
  };
  return { start, finish, wait, db, facade, manager, changed, host, vm, tmp, repositories, get leases() { return leases; }, get ctx() { return ctx; }, get dir() { return dir; }, get proc() { return proc; } };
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
  expect(() => h.start(undefined, { place: 'vm', via: 'direct' })).toThrow('请明确选择虚拟机和线路或直连');
  expect(h.db.snapshot()).toEqual(before);
});

it('agy 虚拟机重登取消和写库失败都恢复原件', async () => {
  const h = setup();
  const route = { place: 'vm', vmId: 'legacy', via: 'direct' } as const;
  const first = h.start(undefined, route);
  await h.wait(first.flowId, 'waiting'); h.finish();
  const id = await h.wait(first.flowId, 'done');
  const original = [...h.vm.live];
  for (const mode of ['取消', '写库', '成功']) {
    const { flowId } = h.start(id, route);
    await h.wait(flowId, 'waiting');
    if (mode === '写库') vi.spyOn(h.db, 'prepareGuest').mockImplementationOnce(() => { throw new Error('拒绝'); });
    if (mode === '取消') { h.vm.staged[0] = '{'; await h.facade.cancelLogin(flowId); }
    else h.finish();
    await h.wait(flowId, mode === '成功' ? 'done' : 'failed');
    for (const [i, value] of original.entries()) expect(h.vm.live[i] === value).toBe(mode !== '成功');
  }
});

it('agy 虚拟机备份第二个文件失败时，两个原件均保留', async () => {
  const h = setup();
  const route = { place: 'vm', vmId: 'legacy', via: 'direct' } as const;
  const first = h.start(undefined, route);
  await h.wait(first.flowId, 'waiting'); h.finish();
  const id = await h.wait(first.flowId, 'done');
  const before = [...h.vm.live];
  h.vm.failState = true;
  const retry = h.start(id, route);
  await h.wait(retry.flowId, 'waiting'); h.finish();
  await h.wait(retry.flowId, 'failed');
  expect(h.vm.live).toEqual(before);
  expect(h.vm.staged).toEqual(['', '']);
  expect(h.changed).toHaveBeenCalledTimes(1);
});

const direct = { place: 'vm', vmId: 'legacy', via: 'direct' } as const;

it('agy 丢提交回执后按代次恢复，宿主只存摘要和会话挂载', async () => {
  const logs = (['log', 'warn', 'error', 'info', 'debug'] as const).map(k => vi.spyOn(console, k));
  try {
    const h = setup();
    h.vm.lost = true;
    const job = h.start(undefined, direct);
    await h.wait(job.flowId, 'waiting'); h.finish();
    const id = await h.wait(job.flowId, 'done');
    expect(h.db.guestIntents('legacy')).toEqual([]);
    const ref = h.manager.accountFor(id)!;
    expect(ref).toMatchObject({ dir: null, guest: { accountId: id, engine: 'agy', generation: 1 } });
    expect(h.manager.list().list).toMatchObject([{ id, loggedIn: true }]);
    const site = await guestRuntimeSite('agy', id, ref.guest!, false, true);
    expect(site.guestAccount).toEqual({ accountId: id, engine: 'agy' });
    expect(site.mounts).toEqual(['conversations', 'brain', 'annotations'].map(name => ({
      host: path.join(isolatedAccountsRoot('agy'), id, name), guest: `${site.home}/${name}`, mode: 'rw', create: true,
    })));
    expect(site.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');
    await expect(guestRuntimeSite('agy', id, ref.guest!, false, false)).rejects.toThrow();
    for (const file of fs.readdirSync(h.tmp, { recursive: true, withFileTypes: true })) {
      if (!file.isFile()) continue;
      const bytes = fs.readFileSync(path.join(file.parentPath, file.name));
      for (const value of h.vm.live) expect(bytes.includes(value)).toBe(false);
    }
    for (const value of h.vm.live) expect(JSON.stringify([h.db.snapshot(), h.vm.args, logs.map(l => l.mock.calls), site])).not.toContain(value);
  } finally { for (const log of logs) log.mockRestore(); }
});

it.each(['host', 'vm'])('agy 与 %s 已有 OAuth 身份冲突时拒绝并回滚', async place => {
  const h = setup();
  const first = h.start(undefined, place === 'host' ? { place } : direct);
  await h.wait(first.flowId, 'waiting'); h.finish();
  await h.wait(first.flowId, 'done');
  const job = h.start(undefined, { ...direct, vmId: 'second' });
  await h.wait(job.flowId, 'waiting'); h.finish();
  await h.wait(job.flowId, 'failed');
  expect(h.facade.getLogin(job.flowId)?.code).toBe('ACCOUNT_ALREADY_AUTHORIZED');
  expect(h.vm.staged).toEqual(['', '']);
  expect(h.db.listFamily('agy').filter(a => a.id !== 'default')).toHaveLength(1);
});

it('agy 离线不启动、不覆盖样本，删除保留清理意图', async () => {
  const h = setup();
  const job = h.start(undefined, direct);
  await h.wait(job.flowId, 'waiting'); h.finish();
  const id = await h.wait(job.flowId, 'done');
  const row = () => h.db.get({ family: 'agy', id })!;
  const refresh = () => h.manager.refreshSnapshot(id, row().generation, new AbortController().signal, true);
  expect(await refresh()).toBe(true);
  const before = row().observation;
  expect(before?.quota.value).toBeTruthy();
  h.vm.offline = true;
  await expect(refresh()).rejects.toThrow('虚拟机未运行');
  await expect(h.manager.testAccount(id)).rejects.toThrow('虚拟机未运行');
  expect(row().observation).toEqual(before);
  h.manager.setLabel(id, '新备注');
  expect(row().label).toBe('新备注');
  await h.manager.remove(id);
  await expect(h.repositories.get('legacy')!.recover()).rejects.toThrow('虚拟机未运行');
  expect(h.db.guestIntents('legacy')).toMatchObject([{ operation: 'purge', accountId: id }]);
  expect(h.leases).toBe(0);
});

it('agy 旧虚拟机目录不能作为登录证据，发布后只清理凭据', async () => {
  const h = setup();
  const id = 'legacy123', dir = path.join(isolatedAccountsRoot('agy'), id);
  fs.mkdirSync(path.join(dir, 'conversations'), { recursive: true });
  for (const name of [token, 'acp-auth-state.json', 'conversations/session.db']) fs.writeFileSync(path.join(dir, name), 'old');
  h.db.write([{ op: 'add', family: 'agy', place: 'vm', directoryPlace: 'vm', vmId: 'legacy', account: { id, dir, label: '旧', createdAt: 1 } }]);
  expect(h.manager.accountFor(id)).toBeNull();
  expect(h.manager.list().list).toMatchObject([{ id, loggedIn: false }]);
  await expect(h.manager.testAccount(id)).rejects.toThrow('请重新登录');
  const job = h.start(id, direct);
  await h.wait(job.flowId, 'waiting'); h.finish();
  await h.wait(job.flowId, 'done');
  expect(fs.readdirSync(dir)).toEqual(['conversations']);
  expect(fs.readFileSync(path.join(dir, 'conversations/session.db'), 'utf8')).toBe('old');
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

for (const place of ['host', 'vm'] as const) it('agy 从 ' + place + ' 换位置被拒绝', async () => {
  const h = setup();
  const to = place === 'host' ? 'vm' : 'host';
  const first = h.start(undefined, place === 'host' ? { place } : { place, vmId: 'legacy', via: 'direct' });
  await h.wait(first.flowId, 'waiting'); h.finish();
  const id = await h.wait(first.flowId, 'done');
  const key = { family: 'agy', id } as const;
  h.db.write([{ op: 'patch', key, patch: { maxRuns: 3 } }]);
  expect(h.facade.previewRemove(id, 'agy').usage.boundSessions).toBe(1);
  const original = h.db.snapshot();
  await expect(h.facade.setRoute(id, to === 'vm' ? { place: to, vmId: 'legacy', via: 'direct' } : { place: to }, 'agy')).rejects.toMatchObject({ code: 'ACCOUNT_ROUTE_FIXED' });
  expect(h.db.snapshot()).toEqual(original);
});
