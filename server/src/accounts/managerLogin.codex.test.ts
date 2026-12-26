import { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StateStore } from '../workspaces.js';
import { accountUseCount } from './account-purge.js';
import { loginDeps } from './managerLoginTestHelper.js';
import { createCodexAdapter } from './adapters/codex.js';
import { CodexAccounts } from './codex.js';
import { AccountDatabase, accountFields } from './database.js';
import { LoginTargets } from './loginTargets.js';
import { createAccountFacade, type AccountFacade } from './facade.js';
import { cleanupStagingDirs, hasStagingMarker } from './loginStaging.js';
import { createRouteResolver } from './route.js';
import type { AdapterLoginOutcome } from './types.js';

function fakeProcess(dir: string, args: string[]) {
  const proc = new ChildProcess();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  Object.assign(proc, { stdin, stdout, stderr: new PassThrough() });
  const close = (code = 0) => {
    if (proc.exitCode !== null) return;
    Object.assign(proc, { exitCode: code });
    proc.emit('close', code);
  };
  proc.kill = vi.fn(() => { close(1); return true; });
  let received = '';
  const browser = args.includes('app-server');
  stdin.on('data', data => {
    if (!browser) { received += data; return; }
    const request = JSON.parse(data.toString());
    if (request.id === undefined) return;
    const result = request.method === 'initialize' ? {} : { loginId: 'rpc', authUrl: 'https://example.invalid/device' };
    stdout.write(JSON.stringify({ id: request.id, result }) + '\n');
  });
  if (browser) stdin.on('finish', () => queueMicrotask(() => close()));
  const auth = path.join(dir, 'auth.json');
  return {
    dir, auth, proc, close, args,
    display: () => stdout.write('https://example.invalid/device\nABCD-EFGH\n'),
    complete(identity = 'one', revision = 1) {
      const body = args.includes('--with-api-key') ? { OPENAI_API_KEY: received.trim() }
        : { tokens: { account_id: identity, access_token: `synthetic-${revision}` } };
      fs.writeFileSync(auth, JSON.stringify(body));
      if (browser) stdout.write(JSON.stringify({ method: 'account/login/completed', params: { success: true } }) + '\n');
      else close();
    },
  };
}

const family = 'codex' as const;
const unused = (): never => { throw new Error('本机登录不应调用此依赖'); };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanup.length) await cleanup.pop()!();
});

function setup(timeout = 5000) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-codex-login-'));
  const db = new AccountDatabase({ file: ':memory:' });
  const store = Object.create(StateStore.prototype, {
    accountDb: { value: db }, state: { get: () => accountFields(db.snapshot()) },
  }) as StateStore;
  const onChanged = vi.fn();
  const jobs: ReturnType<typeof fakeProcess>[] = [];
  const manager = new CodexAccounts({
    store, onChanged, accountsRoot: () => root, baseHome: () => path.join(root, 'default'),
    resolveCodex: () => ({ execPath: 'fake', rawPath: 'fake', installKind: 'npm' }),
    spawnLogin: (_bin, args, env) => {
      const job = fakeProcess(env.CODEX_HOME!, args);
      jobs.push(job);
      return job.proc;
    },
  });
  let prepared: AdapterLoginOutcome | undefined;
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const mapped = loginDeps(family, manager, db);
  const adapter = createCodexAdapter({
    ...mapped, rootDir: () => root,
    beginLogin: async ctx => {
      const handle = await mapped.beginLogin(ctx);
      return { ...handle, done: handle.done.then(async outcome => {
        prepared = outcome;
        await gate;
        return outcome;
      }) };
    },
  });
  const acquire = vi.fn(unused);
  const facade: AccountFacade = createAccountFacade({
    loginTargets: new LoginTargets(() => {}),
    db, loginTimeoutMs: timeout, cleanupTimeoutMs: 1000,
    adapters: { codex: adapter, claude: adapter, api: adapter, kiro: adapter, agy: adapter, dsh: adapter, pi: adapter, codebuddy: adapter },
    routeResolver: createRouteResolver({ placeOf: ref => db.placeOf({ family, id: ref.accountId }) }),
    vmLifecycle: { acquire, status: unused, policy: unused, onStatus: unused, refreshPolicy: unused, setPolicy: unused, start: unused, stop: unused, activeUses: unused, beginShutdown: unused, shutdown: unused },
    checkUsage: () => ({ running: 0, boundSessions: 0, isDefault: false, delegateDefault: [] }),
    checkRoute: () => ({ ok: true }), purgeAccount: unused, management: {} as never, updateLimit: unused, onDelegateDefaultChanged: unused,
    readNetworkBinding: unused, setNetworkBinding: unused, clearNetworkBinding: unused,
  });
  cleanup.push(async () => {
    resume();
    for (const job of jobs) job.close(1);
    await facade.dispose();
    manager.dispose();
    db.close();
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('cosyee-codex-login-')) throw new Error('测试目录越界');
    fs.rmSync(root, { recursive: true, force: true });
    expect(acquire).not.toHaveBeenCalled();
  });
  const start = async (method = 'deviceAuth', accountId?: string, apiKey = 'synthetic-input') => {
    const index = jobs.length;
    const { flowId } = facade.startLogin({ kind: family, route: { place: 'host' }, method, label: '测试', accountId,
      ...(method === 'apiKey' ? { apiKey } : {}) });
    await vi.waitFor(() => expect(jobs[index]).toBeDefined(), { interval: 5 });
    const job = jobs[index];
    const view = () => facade.getLogin(flowId)!;
    const wait = async (status: string) => {
      await vi.waitFor(() => expect(view().status).toBe(status), { timeout: 3000, interval: 10 });
      expect(job.proc.exitCode).not.toBeNull();
      expect(manager.currentLogin()).toBeNull();
      if (status !== 'duplicate') expect(facade.activeStagingDirs().size).toBe(0);
      return view();
    };
    return { ...job, flowId, view, wait };
  };
  return { facade, manager, db, root, onChanged, jobs, start, resume, prepared: () => prepared };
}

describe('Codex 管理器与门面', () => {
  it('登记身份缺失时仍按当前凭据拒绝重复添加', async () => {
    const r = setup();
    r.resume();
    const first = await r.start();
    first.complete();
    const id = (await first.wait('done')).accountId!;
    r.db.write([{ op: 'patch', key: { family, id }, patch: { identityHash: null } }]);
    const next = await r.start();
    next.complete();
    expect((await next.wait('failed')).error).toContain('已经添加');
    expect(fs.existsSync(next.dir)).toBe(false);
  });

  it.each(['deviceAuth', 'chatgpt', 'apiKey'])('%s 的等待信息、凭据与提交边界', async method => {
    const r = setup();
    const before = r.db.snapshot();
    const job = await r.start(method);
    if (method === 'deviceAuth') job.display();
    if (method !== 'apiKey') {
      await vi.waitFor(() => expect(!!job.view().waiting?.url).toBe(true));
      expect(!!job.view().waiting?.userCode).toBe(method === 'deviceAuth');
    } else expect(job.args.includes('synthetic-input')).toBe(false);
    job.complete();
    await vi.waitFor(() => expect(!!r.prepared()).toBe(true));
    expect(r.db.snapshot()).toEqual(before);
    expect(r.onChanged).not.toHaveBeenCalled();
    expect(hasStagingMarker(job.dir)).toBe(true);
    expect((await r.manager.inspectAccountDir(job.dir, 'host')).identityHash).toBe(r.prepared()?.identityHash);
    r.resume();
    const id = (await job.wait('done')).accountId!;
    expect(r.db.get({ family, id })).toMatchObject({ label: '测试', dir: job.dir, place: 'host', observation: { login: { status: 'loggedIn' } } });
    expect(hasStagingMarker(job.dir)).toBe(false);
    expect(r.onChanged).toHaveBeenCalledTimes(1);
    expect(r.manager.reloginProblem(id)).toBeNull();
    r.db.write([{ op: 'patch', key: { family, id }, patch: { disabled: true } }]);
    expect(r.facade.list(family).find(row => row.id === id)?.reloginProblem).toContain('停用');
  });

  it.each(['失败', '取消', '超时', '重启'])('新增%s不留下账号或占用', async reason => {
    const r = setup(reason === '超时' ? 150 : 5000);
    const before = r.db.snapshot();
    const job = await r.start();
    expect(hasStagingMarker(job.dir)).toBe(true);
    if (reason === '失败') job.close(1);
    if (reason === '取消') await r.facade.cancelLogin(job.flowId);
    if (reason === '重启') {
      job.complete();
      await vi.waitFor(() => expect(!!r.prepared()).toBe(true));
      expect(r.db.snapshot()).toEqual(before);
      expect(cleanupStagingDirs({ roots: [r.root], family, db: r.db }).cleaned).toContain(path.basename(job.dir));
      await r.facade.dispose();
      r.resume();
    }
    await job.wait('failed');
    expect(r.db.snapshot()).toEqual(before);
    expect(fs.existsSync(job.dir)).toBe(false);
    expect(r.onChanged).not.toHaveBeenCalled();
  });

  it.each([['apiKey', 'apiKey'], ['apiKey', 'deviceAuth'], ['deviceAuth', 'apiKey']])('%s 换成 %s 更新身份但保留账号编号', async (from, to) => {
    const r = setup(); r.resume();
    const first = await r.start(from); first.complete();
    const id = (await first.wait('done')).accountId!;
    const key = { family, id };
    const old = r.db.get(key)!.identityHash;
    const retry = await r.start(to, id, 'synthetic-next'); retry.complete();
    expect((await retry.wait('done')).accountId).toBe(id);
    const hash = r.db.get(key)!.identityHash;
    expect(hash).toBeTruthy();
    expect(hash).not.toBe(old);
    expect((await r.manager.inspectAccountDir(first.dir, 'host')).identityHash).toBe(hash);
  });

  it.each(['host', 'vm'] as const)('重登拒绝 %s 已占用的密钥与网页身份，旧文件逐字节不变', async place => {
    const r = setup(); r.resume();
    const first = await r.start('apiKey'); first.complete();
    const id = (await first.wait('done')).accountId!;
    const old = fs.readFileSync(first.auth);
    for (const method of ['apiKey', 'deviceAuth']) {
      const other = await r.start(method, undefined, 'synthetic-other'); other.complete();
      const otherId = (await other.wait('done')).accountId!;
      if (place === 'vm') r.db.write([{ op: 'place', key: { family, id: otherId }, place }]);
      const before = r.db.snapshot();
      const retry = await r.start(method, id, 'synthetic-other'); retry.complete();
      expect((await retry.wait('failed')).error).toContain('已经添加');
      expect(old.equals(fs.readFileSync(first.auth))).toBe(true);
      expect(r.db.snapshot()).toEqual(before);
    }
  });

  it.each(['成功', '失败', '取消', '不同身份', '旧行缺身份', '新身份不可读', '写库失败'])('重登%s：凭据、占用、观测和通知', async reason => {
    const r = setup();
    const id = 'original';
    const dir = path.join(r.root, id);
    fs.mkdirSync(dir);
    const file = path.join(dir, 'auth.json');
    const old = Buffer.from(JSON.stringify({ tokens: { account_id: 'one', access_token: 'synthetic-old' } }));
    fs.writeFileSync(file, old);
    const key = { family, id };
    const identityHash = (await r.manager.inspectAccountDir(dir, 'host')).identityHash!;
    r.db.write([{ op: 'add', family, place: 'host', account: { id, dir, label: '原名', createdAt: 1, identityHash: reason === '旧行缺身份' ? undefined : identityHash } }]);
    const before = r.db.snapshot();
    const job = await r.start('deviceAuth', id);
    expect(job.dir).not.toBe(dir);
    expect(accountUseCount(r.db, key)).toBe(1);
    if (reason === '取消') await r.facade.cancelLogin(job.flowId);
    else if (reason === '失败') job.close(1);
    else if (reason === '新身份不可读') job.complete('', 2);
    else {
      job.complete(reason === '不同身份' || reason === '旧行缺身份' ? 'two' : 'one', 2);
      await vi.waitFor(() => expect(!!r.prepared()).toBe(true));
      expect(old.equals(fs.readFileSync(file))).toBe(true);
      expect(r.onChanged).not.toHaveBeenCalled();
      if (reason === '写库失败') vi.spyOn(r.db, 'write').mockImplementationOnce(() => { throw new Error('写库失败'); });
      r.resume();
    }
    await job.wait(reason === '成功' ? 'done' : 'failed');
    expect(accountUseCount(r.db, key)).toBe(0);
    expect(old.equals(fs.readFileSync(file))).toBe(reason !== '成功');
    if (reason !== '成功') expect(r.db.snapshot()).toEqual(before);
    expect(r.onChanged).toHaveBeenCalledTimes(reason === '成功' ? 1 : 0);
    await vi.waitFor(() => expect(fs.existsSync(job.dir)).toBe(false));
  });

  it('新旧入口互斥，旧入口立即提交一次，同位置重复拒绝，另一位置待确认不占位', async () => {
    const r = setup();
    const old = () => r.manager.startLogin({ method: 'deviceAuth', label: '测试' });
    const first = old();
    expect(first.status).toBe('starting');
    const blocked = r.facade.startLogin({ kind: family, route: { place: 'host' }, method: 'deviceAuth' });
    await vi.waitFor(() => expect(r.facade.getLogin(blocked.flowId)?.status).toBe('failed'));
    expect(r.jobs).toHaveLength(1);
    r.jobs[0].complete();
    const result = r.manager.getLogin(first.loginId);
    expect(result.status).toBe('done');
    const key = { family, id: result.accountId! };
    expect(r.db.get(key)).toMatchObject({ label: '测试', dir: r.jobs[0].dir, generation: 1 });
    expect(r.onChanged).toHaveBeenCalledTimes(1);
    r.resume();
    const same = await r.start();
    expect(old).toThrow(expect.objectContaining({ status: 409, message: '已有一个登录正在进行' }));
    same.complete();
    expect((await same.wait('failed')).error).toContain('已经添加');
    r.db.write([{ op: 'place', key, place: 'vm' }]);
    const dup = await r.start();
    dup.complete();
    await dup.wait('duplicate');
    expect(old().status).toBe('starting');
    r.jobs.at(-1)!.close(1);
    await r.facade.resolveDuplicate(dup.flowId, 'discard');
    expect(fs.existsSync(dup.dir)).toBe(false);
    expect(r.onChanged).toHaveBeenCalledTimes(1);
  });
});
