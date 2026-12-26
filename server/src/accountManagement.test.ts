import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import type { ServerMsg } from '@cosyee/shared';
import { acquireAccountUse } from './accounts/account-purge.js';
import { AccountDatabase } from './accounts/database.js';
import { cleanupStagingDirs, commitStagedAccount, hasStagingMarker } from './accounts/loginStaging.js';
import { LoginTargets } from './accounts/loginTargets.js';
import { createRouteResolver } from './accounts/route.js';
import type { AdapterLoginContext, AdapterLoginHandle } from './accounts/types.js';
import { accountLimiterKey, delegateLimiter } from './delegate/limiter.js';
import { accountNetwork } from './egress/accountNetwork.js';
import type { TopologyService } from './egress/topology.js';
import { assembleAccountManagement, canReceiveGlobal, kiroLoginCommitted } from './accountManagement.js';

const vm = { place: 'vm', via: 'direct' } as const;
const owner = 'x'.repeat(32);
const other = 'y'.repeat(32);
const key = { family: 'claude', id: 'sample01' } as const;
const ref = { machine: 'local', type: 'claude', accountId: key.id };
let close: (() => Promise<void>) | undefined;
afterEach(async () => { await close?.(); close = undefined; vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function setup(online = true) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-wire-'));
  vi.stubEnv('COSYEE_HOME', tmp);
  vi.stubEnv('COSYEE_ACCOUNTS_DIR', path.join(tmp, 'accounts'));
  const db = new AccountDatabase({ file: ':memory:' });
  const expected = { status: 'none' } as const;
  const change = vi.fn();
  const network = { loginTargets: new LoginTargets(change), checkRoute: vi.fn(() => ({ ok: true })),
    readNetworkBinding: vi.fn(() => expected), setNetworkBinding: vi.fn(), clearNetworkBinding: vi.fn() };
  const topology = online ? network as unknown as TopologyService : undefined;
  const cancel = vi.fn(), cleanup = vi.fn(), release = vi.fn();
  const openLogin = vi.fn(async () => ({ profile: 'login', name: 'login', targetId: 'tab' }));
  const runningCount = vi.fn(() => 0);
  const accountUsage = vi.fn(() => ({ running: 0, isDefault: false, delegateDefault: [] }));
  let resolve!: (outcome: Awaited<AdapterLoginHandle['done']>) => void;
  let ctx!: AdapterLoginContext;
  const beginClaudeLogin = vi.fn(async (value: AdapterLoginContext): Promise<AdapterLoginHandle> => {
    ctx = value;
    ctx.onWaiting({ authCode: 'optional', url: 'synthetic', userCode: 'synthetic' });
    return { cancel, cleanup, done: new Promise(done => { resolve = done; }) };
  });
  const finish = () => resolve({ dir: ctx.dir, identityHash: null, canCompareIdentity: false,
    commitAccount: commit => commitStagedAccount(db, { op: 'add', family: key.family, account: {
      id: commit.id, dir: commit.dir, label: '', createdAt: Date.now(),
    } }, [], commit),
  });
  const messages: ServerMsg[] = [];
  const manager = { reloginProblem: () => null };
  const onDelegateDefaultChanged = vi.fn();
  const codebuddy = { ...manager, localImportStatus: () => ({ available: true, added: false, nickname: null }) };
  const kiro = { ...manager, importAvailability: () => ({ kiroIde: true, kiroCli: false }) };
  const { facade, manageRoutes } = assembleAccountManagement({ topology,
    sources: { accounts: { beginClaudeLogin, runningCount, ...manager },
      pi: manager, agy: manager, kiro, codex: manager, dsh: manager, codebuddy,
      accountDb: db, accountSnapshots: { accountUsage } } as never,
    vmLifecycle: { acquire: async () => ({ release }), start: async () => {}, status: () => ({ state: 'running', kind: 'wsl2' }) },
    routeResolver: createRouteResolver({ placeOf: r => db.placeOf({ family: key.family, id: r.accountId }) }),
    boundSessionCount: () => 0, onDelegateDefaultChanged, broadcast: msg => messages.push(msg), openLogin,
  });
  close = async () => {
    await facade.dispose(); db.close();
    if (path.dirname(tmp) === os.tmpdir() && path.basename(tmp).startsWith('cosyee-wire-')) fs.rmSync(tmp, { recursive: true, force: true });
  };
  async function call(endpoint: string, body?: object, ui = owner, auth = 'session') {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      headers: { 'x-cosyee-ui-client': ui }, method: body ? 'POST' : 'GET',
    }) as unknown as IncomingMessage;
    let status = 0, data = '';
    const res = Object.assign(new EventEmitter(), { setHeader: vi.fn(), writeHead: (s: number) => { status = s; },
      end: (s: string) => { data = s; } }) as unknown as ServerResponse;
    await manageRoutes(req, res, new URL(`/api/manage/${endpoint}`, 'http://localhost'), auth);
    return { status, value: JSON.parse(data) };
  }
  const seed = () => db.write([{ op: 'add', family: key.family, place: 'host', account: {
    id: key.id, dir: path.join(tmp, 'accounts', key.id), label: '', createdAt: Date.now(),
  } }]);
  return { facade, db, call, seed, network, topology, change, release, cancel, cleanup, messages, expected, accountUsage,
    runningCount, beginClaudeLogin, finish, openLogin, onDelegateDefaultChanged, get ctx() { return ctx; } };
}

it('无拓扑仍能通过管理路由在本机登录、写库、列出；虚拟机新增和换入均不写库', async () => {
  const h = setup(false);
  const input = { kind: 'claude', method: 'oauth', route: { place: 'host' } };
  const login = await h.call('logins', input);
  expect(login.status).toBe(200);
  await vi.waitFor(() => expect(h.ctx).toBeDefined());
  h.finish();
  await vi.waitFor(() => expect(h.facade.getLogin(login.value.flowId)?.status).toBe('done'));
  const id = h.ctx.accountId;
  expect(h.db.get({ ...key, id })?.place).toBe('host');
  expect(h.facade.list()).toContainEqual(expect.objectContaining({ id }));
  expect((await h.call('accounts')).value).toContainEqual(expect.objectContaining({ id }));
  const before = h.db.snapshot();
  const attempt = await h.call('logins', { ...input, route: vm });
  await vi.waitFor(() => expect(h.facade.getLogin(attempt.value.flowId)?.status).toBe('node-down'));
  await h.facade.cancelLogin(attempt.value.flowId);
  const move = await h.facade.setRoute(id, vm, 'claude');
  if (move.status !== 'login-started') throw new Error('应先校验登录出口');
  await vi.waitFor(() => expect(h.facade.getLogin(move.flow.flowId)?.status).toBe('node-down'));
  expect(h.beginClaudeLogin).toHaveBeenCalledOnce();
  expect(h.db.snapshot()).toEqual(before);
  const net = accountNetwork(undefined);
  expect(await net.checkRoute({ place: 'host' }, new AbortController().signal)).toEqual({ ok: true });
  expect(await net.readNetworkBinding(ref)).toMatchObject({ status: 'unreadable' });
  expect(() => net.setNetworkBinding(ref, vm, { expected: h.expected })).toThrow(/网络配置不可用/);
  expect(() => net.clearNetworkBinding(ref, { expected: h.expected })).toThrow(/网络配置不可用/);
  expect(() => net.loginTargets.register({ ...ref, route: vm, signal: new AbortController().signal,
    flowId: 'test', generation: 1, dir: h.ctx.dir, attempt: 1 })).toThrow(/网络配置不可用/);
  expect(net.loginTargets.lookup(ref)).toBeUndefined();
});

it('同一门面和路由共享发起者及目标，五项网络依赖同源，写入原始凭据', async () => {
  const h = setup();
  const deps = accountNetwork(h.topology);
  for (const k of Object.keys(h.network) as (keyof typeof h.network)[]) expect(deps[k]).toBe(h.network[k]);
  expect((await h.call('accounts', undefined, owner, 'agent')).status).toBe(403);
  const { value: { flowId } } = await h.call('logins', { kind: 'claude', route: vm, method: 'oauth' });
  await vi.waitFor(() => expect(h.facade.getLogin(flowId)?.status).toBe('waiting'));
  expect(h.network.loginTargets.lookup({ ...ref, accountId: h.ctx.accountId })?.flowId).toBe(flowId);
  expect((await h.call(`logins/${flowId}/open`, undefined, other)).status).toBe(403);
  expect((await h.call(`logins/${flowId}/open`)).status).toBe(200);
  expect(h.openLogin).toHaveBeenCalledOnce();
  expect((await h.call('logins')).value).toContainEqual(expect.objectContaining({ flowId, mine: true }));
  h.finish();
  await vi.waitFor(() => expect(h.facade.getLogin(flowId)?.status).toBe('done'));
  expect(h.network.checkRoute).toHaveBeenCalledOnce();
  expect(h.network.setNetworkBinding.mock.calls[0]?.[2].expected).toBe(h.expected);
  expect(h.messages.length).toBeGreaterThan(0);
  expect(h.messages.filter(msg => canReceiveGlobal(msg, true))).toEqual([]);
  expect(h.messages.filter(msg => canReceiveGlobal(msg, false))).toEqual(h.messages);
  expect(JSON.stringify(h.messages)).not.toContain('synthetic');
});

it('管理器提供本机导入状态；并发上限写库后再改限额和通知', () => {
  const h = setup(false); h.seed();
  expect(h.facade.localImports('codebuddy')).toEqual([{ method: 'importLocal', available: true, added: false }]);
  expect(h.facade.localImports('kiro')).toEqual([
    { method: 'kiroIde', available: true, added: false }, { method: 'kiroCli', available: false, added: false },
  ]);
  const observed: unknown[] = [];
  const limit = vi.spyOn(delegateLimiter, 'updateLimit').mockImplementation(() => { observed.push(h.db.get(key)?.maxRuns); });
  h.facade.setMaxRuns(key.id, 3, 'claude');
  expect(observed).toEqual([3]);
  expect(limit).toHaveBeenCalledWith(accountLimiterKey(key.family, key.id), 3);
  expect(h.onDelegateDefaultChanged.mock.calls).toEqual([[key.family]]);
});

it.each(['快照', '运行池', '租约', '读取失败', '无效计数'])('%s阻止停用、移除、换位置', async source => {
  const h = setup(); h.seed();
  const before = h.db.snapshot();
  const lease = source === '租约' ? acquireAccountUse(h.db, key) : null;
  if (source === '快照') h.accountUsage.mockReturnValue({ running: 1, isDefault: false, delegateDefault: [] });
  if (source === '运行池') h.runningCount.mockReturnValue(2);
  if (source === '读取失败') h.accountUsage.mockImplementation(() => { throw new Error(); });
  if (source === '无效计数') h.runningCount.mockReturnValue(NaN);
  try {
    expect(() => h.facade.setDisabled(key.id, true, 'claude')).toThrow();
    await expect(h.facade.remove(key.id, 'claude')).rejects.toThrow();
    await expect(h.facade.setRoute(key.id, vm, 'claude')).rejects.toThrow();
    expect(h.db.snapshot()).toEqual(before);
    expect(h.beginClaudeLogin).not.toHaveBeenCalled();
  } finally { lease?.release(); }
});

it('启动清理保护活跃暂存；关停时取消、关闭登录目标、清理句柄并归还虚拟机', async () => {
  const h = setup();
  h.facade.startLogin({ kind: 'claude', method: 'oauth', route: vm });
  await vi.waitFor(() => expect(h.ctx).toBeDefined());
  const { dir, accountId } = h.ctx;
  const target = h.network.loginTargets.lookup({ ...ref, accountId });
  cleanupStagingDirs({ roots: [path.dirname(dir)], db: h.db, family: 'claude', activeDirs: h.facade.activeStagingDirs() });
  expect(hasStagingMarker(dir)).toBe(true);
  await h.facade.dispose();
  expect(target?.lifetime.aborted).toBe(true);
  expect(h.cancel).toHaveBeenCalledOnce(); expect(h.cleanup).toHaveBeenCalledOnce();
  expect(h.release).toHaveBeenCalledOnce(); expect(h.change.mock.calls.map(c => c[1])).toEqual([true, false]);
});

it.each([false, true])('Kiro 提交后刷新一次，重登时由代次变更负责提供方失效：%s', relogin => {
  const hooks = { project: vi.fn(), invalidate: vi.fn(), resetProviders: vi.fn(), reset: vi.fn(),
    notifyAccount: vi.fn(), notifySubagentAccounts: vi.fn() };
  kiroLoginCommitted(hooks)(key.id, relogin);
  for (const f of [hooks.project, hooks.invalidate, hooks.notifyAccount, hooks.notifySubagentAccounts]) expect(f).toHaveBeenCalledOnce();
  expect(hooks.notifyAccount).toHaveBeenCalledWith(false);
  expect(hooks.resetProviders).toHaveBeenCalledTimes(relogin ? 0 : 1);
  expect(hooks.reset.mock.calls).toEqual(relogin ? [['kirocli', key.id], ['claude', key.id]] : []);
});
