import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PI_CUSTOM_PROVIDER } from '@cosyee/shared';
import { StateStore } from '../workspaces.js';
import { DshAccounts, type DshFetch } from './dsh.js';
import { accountUseCount, acquireAccountUse, createAccountPurge } from './account-purge.js';
import { CodeBuddyAccounts, hashUid } from './codebuddy.js';
import { credFileIn } from './codebuddy-env.js';
import { DSH_ACCOUNT_META_FILE, DSH_CRED_FILE, renderAccountCredentials, renderApiKeyCredentials } from './dsh-status.js';
import { replaceAuthFiles } from './fs.js';
import { loginFacade } from './managerLoginTestHelper.js';
import { PiAccounts } from './pi.js';
import { parseCredential, piIdentity, readCustomModels } from './pi-status.js';

const mockSpawn = vi.hoisted(() => vi.fn((): EventEmitter => { throw new Error('禁止启动真实进程'); }));
vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(), spawn: mockSpawn,
}));

let tmp: string;
let store: StateStore;
let now: number;
const dispose: (() => void | Promise<void>)[] = [];

function flows(acc: DshAccounts | PiAccounts | CodeBuddyAccounts) {
  const kind = acc instanceof DshAccounts ? 'dsh' : acc instanceof PiAccounts ? 'pi' : 'codebuddy';
  const login = loginFacade(kind, acc, store.accountDb);
  dispose.push(() => login.facade.dispose());
  return login;
}

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'other-accounts-'));
  vi.stubEnv('COSYEE_DSH_ACCOUNTS_DIR', path.join(tmp, 'dsh'));
  vi.stubEnv('COSYEE_PI_ACCOUNTS_DIR', path.join(tmp, 'pi'));
  store = new StateStore(path.join(tmp, 'state.json'));
  await store.load();
  now = Date.now();
});

afterEach(async () => {
  for (const close of dispose.splice(0).reverse()) await close();
  store.closeAccounts();
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function dshAccounts(fetch: DshFetch, running = () => 0) {
  const acc = new DshAccounts({
    store, fetch, running, now: () => now, resolveDsh: () => path.join(tmp, 'bin', 'mock.js'),
    platformOrigin: 'https://mock.invalid', apiOrigin: 'https://mock.invalid',
  });
  acc.bindQuotaRunner((_id, _generation, _manual, run) => run(new AbortController().signal));
  dispose.push(() => acc.dispose());
  return acc;
}

function balance(total: number) {
  return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: String(total) }] });
}

describe('重登代次保护', () => {
  it.each(['dsh', 'pi'] as const)('迟到重登 %s 网页授权在换入前就拒绝已停用再启用的目标', async (family) => {
    const db = store.accountDb;
    const id = 'weblogin';
    const key = { family, id };
    const dir = path.join(tmp, family, id);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, family === 'pi' ? 'auth.json' : DSH_CRED_FILE);
    const account = { id, label: '', dir, createdAt: now };
    if (family === 'pi') {
      db.write([{ op: 'add', family, place: 'host', directoryPlace: 'host', account: { ...account, provider: 'anthropic', authType: 'apiKey' } }]);
      fs.writeFileSync(file, JSON.stringify({ anthropic: { type: 'api_key', key: 'first' } }));
    } else {
      db.write([{ op: 'add', family, place: 'host', directoryPlace: 'host', account }]);
      fs.writeFileSync(file, renderAccountCredentials('first', 'mock-device', 'https://mock.invalid'));
    }
    const original = fs.readFileSync(file);
    const providers = path.join(tmp, 'pi-ai', 'dist', 'providers');
    fs.mkdirSync(providers, { recursive: true });
    fs.writeFileSync(path.join(providers, 'anthropic.js'), '');
    const proc = new EventEmitter();
    let finish!: () => Promise<void>;
    const acc = family === 'pi' ? new PiAccounts({
      store, now: () => now,
      resolvePi: () => ({ rawPath: path.join(tmp, 'mock'), cliJs: null, pkgRoot: path.join(tmp, 'pkg'), installKind: 'custom' }),
      spawnHelper: (_args, env) => {
        finish = async () => {
          fs.writeFileSync(env.COSYEE_PI_LOGIN_AUTH!, JSON.stringify({ anthropic: { type: 'oauth', access: 'second' } }));
          proc.emit('close', 0);
        };
        return proc as ChildProcess;
      },
    }) : dshAccounts(async (url, init) => {
      if (url.endsWith('/auth_init')) {
        const { state, redirect_uri } = JSON.parse(String(init.body));
        const callback = new URL(redirect_uri);
        if (callback.hostname !== '127.0.0.1') throw new Error('非隔离回调');
        callback.searchParams.set('state', state);
        callback.searchParams.set('code', 'mock');
        finish = async () => {
          const response = await fetch(callback, { redirect: 'error' });
          expect(response.status).toBe(200);
          await response.text();
        };
        return Response.json({ code: 0, data: { biz_data: {
          authorize_id: 'mock', authorize_url: 'https://mock.invalid/dsh/authorize',
        } } });
      }
      return Response.json({ code: 0, data: { biz_data: url.endsWith('/auth_exchange') ? { token: 'second' } : {} } });
    });
    if (acc instanceof PiAccounts) dispose.push(() => acc.dispose());
    const retry = { method: family === 'pi' ? 'oauth' : 'account', accountId: id };
    const createServer = vi.spyOn(http, 'createServer');
    const rename = vi.spyOn(fs.promises, 'rename');
    try {
      const login = flows(acc);
      const job = login.start(retry);
      if (family === 'dsh') await vi.waitFor(() => expect(login.facade.getLogin(job)?.waiting?.url).toBeTruthy());
      else await vi.waitFor(() => expect(finish).toBeDefined());
      expect(acc.isLoggingIn(id)).toBe(true);
      expect(db.get(key)?.generation).toBe(1);
      db.write([{ op: 'patch', key, patch: { disabled: true } }]);
      expect(db.get(key)?.generation).toBe(2);
      db.write([{ op: 'patch', key, patch: { disabled: false } }]);
      const revision = db.revision;
      await finish();
      await login.wait(job, 'failed');
      expect(login.facade.listLogins()).toEqual([]);
      expect(rename.mock.calls.some(([, to]) => to === file)).toBe(false);
      expect(db.revision).toBe(revision);
      expect(db.get(key)?.generation).toBe(3);
      expect(fs.readFileSync(file)).toEqual(original);
      db.write([{ op: 'patch', key, patch: { disabled: true } }]);
      expect((await login.wait(login.start(retry), 'failed')).error).toMatch(family === 'dsh' ? /已停用/ : /状态已变化/);
      expect(fs.readFileSync(file)).toEqual(original);
    } finally {
      const server = createServer.mock.results[0]?.value as http.Server | undefined;
      createServer.mockRestore();
      rename.mockRestore();
      if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each([
    ['dsh', 'apiKey'], ['pi', 'custom'], ['pi', 'apiKey'],
  ] as const)('迟到重登 %s %s 在停用再启用后不能改写原文件或 SQL', async (family, method) => {
    const db = store.accountDb;
    const fetchModels = vi.fn(async () => ['sample']);
    let running = 0;
    const acc = family === 'pi' ? new PiAccounts({
      store, fetchModels, now: () => now,
      resolvePi: () => ({ rawPath: path.join(tmp, 'mock'), cliJs: null, pkgRoot: null, installKind: 'custom' }),
    }) : dshAccounts(vi.fn<DshFetch>(), () => running);
    if (acc instanceof PiAccounts) dispose.push(() => acc.dispose());
    const login = { method, provider: 'anthropic', baseUrl: 'https://mock.invalid/first', apiKey: 'first' };
    const { start, wait, add } = flows(acc);
    const id = await add(login);
    const key = { family, id };
    const dir = db.get(key)!.dir!;
    const files = family === 'dsh' ? [DSH_CRED_FILE, DSH_ACCOUNT_META_FILE]
      : method === 'custom' ? ['auth.json', 'models.json'] : ['auth.json'];
    const bytes = () => files.map((name) => fs.readFileSync(path.join(dir, name)));
    const original = bytes();
    const retry = { ...login, accountId: id, apiKey: 'second', baseUrl: 'https://second.invalid/path' };
    const realRename = fs.promises.rename;
    let revision = 0;
    expect(db.get(key)?.generation).toBe(1);
    const rename = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      await realRename(from, to);
      if (to !== path.join(dir, files[files.length - 1]!) || revision) return;
      expect(bytes()[0]).not.toEqual(original[0]);
      db.write([{ op: 'active', family, id: null }, { op: 'patch', key, patch: { disabled: true } }]);
      expect(db.get(key)?.generation).toBe(2);
      db.write([{ op: 'patch', key, patch: { disabled: false } }]);
      expect(db.get(key)?.generation).toBe(3);
      revision = db.revision;
    });
    try {
      await wait(start(retry), 'failed');
    } finally {
      rename.mockRestore();
    }
    expect(db.revision).toBe(revision);
    expect(db.get(key)).toMatchObject({ generation: 3, disabled: false });
    expect(bytes()).toEqual(original);
    expect(fs.readdirSync(dir).some((name) => name.startsWith('.login-'))).toBe(false);
    running = 1;
    const release = acc instanceof PiAccounts ? acc.track(id) : undefined;
    expect((await wait(start(retry), 'failed')).error).toMatch(/任务/);
    release?.();
    running = 0;
    expect(await add(retry)).toBe(id);
    expect(db.get(key)?.generation).toBe(4);
    expect(bytes()[0]).not.toEqual(original[0]);
  });
});

describe('replaceAuthFiles', () => {
  it('四参数仍移动新凭据，保留缺失的可选文件，缺少必需文件时拒绝替换', async () => {
    const from = path.join(tmp, 'incoming');
    const dir = path.join(tmp, 'existing');
    fs.mkdirSync(from);
    fs.mkdirSync(dir);
    const names = ['auth', 'optional'];
    fs.writeFileSync(path.join(dir, 'auth'), 'old');
    fs.writeFileSync(path.join(dir, 'optional'), 'keep');
    await expect(replaceAuthFiles(from, dir, names, 'auth')).rejects.toThrow('未找到新的令牌文件');
    expect(fs.readFileSync(path.join(dir, 'auth'), 'utf8')).toBe('old');
    fs.writeFileSync(path.join(from, 'auth'), 'new');
    await replaceAuthFiles(from, dir, names, 'auth');
    expect(fs.readdirSync(from)).toEqual([]);
    expect(fs.readdirSync(dir).sort()).toEqual(names);
    expect(fs.readFileSync(path.join(dir, 'auth'), 'utf8')).toBe('new');
    expect(fs.readFileSync(path.join(dir, 'optional'), 'utf8')).toBe('keep');
  });

  it('同步 SQL 写入在换入后、清理前执行，事务报错后文件和数据库都回到提交前', async () => {
    const from = path.join(tmp, 'incoming');
    const dir = path.join(tmp, 'existing');
    fs.mkdirSync(from);
    fs.mkdirSync(dir);
    const key = { family: 'dsh' as const, id: 'mockaccount' };
    store.accountDb.write([{ op: 'add', family: key.family, account: { id: key.id, label: 'before', dir, createdAt: now } }]);
    await store.accountDb.directoriesReady();
    const revision = store.accountDb.revision;
    const target = path.join(dir, 'auth');
    fs.writeFileSync(target, 'old');
    fs.writeFileSync(path.join(from, 'auth'), 'new');
    const during: string[] = [];
    await expect(replaceAuthFiles(from, dir, ['auth'], 'auth', () => {
      const stage = fs.readdirSync(dir).find((name) => name.startsWith('.login-'))!;
      during.push(fs.readFileSync(target, 'utf8'), fs.readFileSync(path.join(dir, stage, 'old-auth'), 'utf8'));
      store.accountDb.write([
        { op: 'patch', key, patch: { label: 'changed' } },
        { op: 'active', family: key.family, id: 'missing' },
      ]);
    })).rejects.toThrow('账号事务失败');
    expect(during).toEqual(['new', 'old']);
    expect(store.accountDb.revision).toBe(revision);
    expect(store.accountDb.get(key)?.label).toBe('before');
    expect(fs.readFileSync(target, 'utf8')).toBe('old');
    expect(fs.readdirSync(dir)).toEqual(['auth']);
  });
});

describe('Dsh 单账号 SQL 观测和移除', () => {
  it('只返回尚未完成的已有授权，不重复启动或刷新', async () => {
    const url = 'https://mock.invalid/dsh/authorize?state=test';
    const fetch = vi.fn<DshFetch>(async () => Response.json({
      code: 0, data: { biz_data: { authorize_id: 'mock', authorize_url: url } },
    }));
    const acc = dshAccounts(fetch);
    const createServer = vi.spyOn(http, 'createServer');
    try {
      const { facade, start } = flows(acc);
      expect(facade.listLogins()).toEqual([]);
      const flowId = start({ method: 'account' });
      await vi.waitFor(() => expect(facade.getLogin(flowId)?.waiting?.url).toBe(url));
      const copy = facade.getLogin(flowId)!.waiting!;
      copy.url = 'changed';
      expect(facade.getLogin(flowId)).toMatchObject({ flowId, status: 'waiting', waiting: { url } });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(createServer).toHaveBeenCalledTimes(1);
      await facade.cancelLogin(flowId);
      expect(facade.listLogins()).toEqual([]);
    } finally {
      const server = createServer.mock.results[0]?.value as http.Server | undefined;
      createServer.mockRestore();
      if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('重登 SQL 失败恢复旧 Key、元信息和原先缺失的文件状态，短暂占用后可以重试', async () => {
    const acc = dshAccounts(vi.fn<DshFetch>());
    const login = { method: 'apiKey', apiKey: 'first', baseUrl: 'https://mock.invalid/v1' };
    const { start, wait, add } = flows(acc);
    const id = await add(login);
    const key = { family: 'dsh' as const, id };
    const previous = store.accountDb.get(key)!;
    const dir = previous.dir!;
    const cred = path.join(dir, DSH_CRED_FILE);
    const meta = path.join(dir, DSH_ACCOUNT_META_FILE);
    const old = fs.readFileSync(cred);
    const retry = { ...login, accountId: id, apiKey: 'second', baseUrl: 'https://second.invalid/v2' };
    for (const missing of [false, true]) {
      if (missing) fs.unlinkSync(meta);
      const original = missing ? null : fs.readFileSync(meta);
      const entries = fs.readdirSync(dir);
      let replaced = false;
      const write = vi.spyOn(store.accountDb, 'write').mockImplementationOnce(() => {
        replaced = !old.equals(fs.readFileSync(cred)) && fs.readFileSync(meta, 'utf8').includes(retry.baseUrl);
        throw new Error('mock-secret');
      });
      try {
        expect((await wait(start(retry), 'failed')).error).not.toContain('mock-secret');
      } finally {
        write.mockRestore();
      }
      expect(replaced).toBe(true);
      expect(fs.readFileSync(cred)).toEqual(old);
      expect(fs.existsSync(meta) ? fs.readFileSync(meta) : null).toEqual(original);
      expect(fs.readdirSync(dir)).toEqual(entries);
      expect(store.accountDb.get(key)).toEqual(previous);
    }
    const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(Object.assign(new Error(), { code: 'EBUSY' }));
    try {
      expect(await add(retry)).toBe(id);
      expect(rename.mock.calls.length).toBeGreaterThan(2);
    } finally {
      rename.mockRestore();
    }
    expect(store.accountDb.get(key)?.generation).toBe(previous.generation + 1);
    expect(fs.readdirSync(dir).some((name) => name.startsWith('.login-'))).toBe(false);
  });

  it('第二个文件换入失败时撤回第一个文件，不提交 SQL 或清理其他暂存目录', async () => {
    const acc = dshAccounts(vi.fn<DshFetch>());
    const login = { method: 'apiKey', apiKey: 'first', baseUrl: 'https://mock.invalid/v1' };
    const { start, wait, add } = flows(acc);
    const id = await add(login);
    const key = { family: 'dsh' as const, id };
    const before = store.accountDb.get(key)!;
    const dir = before.dir!;
    fs.mkdirSync(path.join(dir, '.login-another'));
    const entries = fs.readdirSync(dir);
    const original = fs.readFileSync(path.join(dir, DSH_CRED_FILE));
    const realRename = fs.promises.rename;
    const rename = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (to === path.join(dir, DSH_ACCOUNT_META_FILE)) throw Object.assign(new Error('mock'), { code: 'EIO' });
      return realRename(from, to);
    });
    try {
      await wait(start({ ...login, apiKey: 'second', accountId: id }), 'failed');
      expect(rename).toHaveBeenCalledTimes(3);
    } finally {
      rename.mockRestore();
    }
    expect(store.accountDb.get(key)).toEqual(before);
    expect(fs.readFileSync(path.join(dir, DSH_CRED_FILE))).toEqual(original);
    expect(fs.readdirSync(dir)).toEqual(entries);
  });

  it('反向恢复也失败时保留旧凭据备份并明确提示，不泄露凭据或路径', async () => {
    const acc = dshAccounts(vi.fn<DshFetch>());
    const login = { method: 'apiKey', apiKey: 'first', baseUrl: 'https://mock.invalid/v1' };
    const { start, wait, add } = flows(acc);
    const id = await add(login);
    const key = { family: 'dsh' as const, id };
    const previous = store.accountDb.get(key)!;
    const dir = previous.dir!;
    const cred = path.join(dir, DSH_CRED_FILE);
    const old = fs.readFileSync(cred);
    const meta = path.join(dir, DSH_ACCOUNT_META_FILE);
    const originalMeta = fs.readFileSync(meta);
    const realRename = fs.promises.rename;
    const rename = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (to === cred && path.basename(String(from)) === 'old-' + DSH_CRED_FILE) throw new Error('mock-private');
      return realRename(from, to);
    });
    const write = vi.spyOn(store.accountDb, 'write').mockImplementationOnce(() => { throw new Error('mock-private'); });
    try {
      const flow = start({ ...login, apiKey: 'second', accountId: id, baseUrl: 'https://second.invalid' });
      expect((await wait(flow, 'failed')).error).toBe('更新登录失败，无法确认原凭据已完整恢复，请检查账号目录');
    } finally {
      write.mockRestore();
      rename.mockRestore();
    }
    expect(fs.readFileSync(cred)).not.toEqual(old);
    expect(fs.readFileSync(meta)).toEqual(originalMeta);
    const stage = fs.readdirSync(dir).find((name) => name.startsWith('.login-'))!;
    expect(fs.readFileSync(path.join(dir, stage, 'old-' + DSH_CRED_FILE))).toEqual(old);
    expect(store.accountDb.get(key)).toEqual(previous);
  });

  it('验证失败不登记，成功复用余额；请求失败保留旧值，轮末更新单账号', async () => {
    const fetch = vi.fn<DshFetch>()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(balance(8))
      .mockRejectedValueOnce(new Error('mock offline'))
      .mockResolvedValueOnce(balance(6));
    const acc = dshAccounts(fetch);
    const login = { method: 'apiKey', apiKey: 'mock-key' };
    const { start, wait, add } = flows(acc);
    expect((await wait(start(login), 'failed')).error).toMatch(/无效/);
    expect(store.state.dshAccounts.list).toEqual([]);
    const id = await add(login);
    const key = { family: 'dsh' as const, id };
    const read = () => store.accountDb.get(key)!.observation!;
    expect(read().quota.value).toMatchObject({ wallets: [{ total: 8 }] });
    expect(fetch).toHaveBeenCalledTimes(2);
    now++;
    expect(await acc.refreshSnapshot(id, 1, new AbortController().signal)).toBe(false);
    expect(read().quota).toMatchObject({ status: 'failed', value: { wallets: [{ total: 8 }] } });
    expect(read().login.status).toBe('loggedIn');
    now++;
    acc.refreshAfterRun(id);
    await vi.waitFor(() => expect(read().quota.value).toMatchObject({ wallets: [{ total: 6 }] }));
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(read())).not.toContain(login.apiKey);
  });

  it.each(['apiKey', 'account'] as const)('旧账号 %s 捕获与复核都需要有效凭据，读失败后可重新捕获', (mode) => {
    const fetch = vi.fn<DshFetch>();
    const acc = dshAccounts(fetch);
    const db = store.accountDb;
    const key = { family: 'dsh' as const, id: 'legacyguard' };
    const other = { family: 'codebuddy' as const, id: key.id };
    const dir = path.join(tmp, 'dsh', key.id);
    fs.mkdirSync(dir, { recursive: true });
    const account = { id: key.id, dir, label: '', createdAt: now };
    db.write([
      { op: 'add', family: key.family, account },
      { op: 'add', family: other.family, account: { ...account, dir: path.join(tmp, 'codebuddy', key.id) } },
    ]);
    const file = path.join(dir, DSH_CRED_FILE);
    const save = () => fs.writeFileSync(file, mode === 'apiKey' ? renderApiKeyCredentials('mock')
      : renderAccountCredentials('mock', 'device', 'https://mock.invalid'));
    const capture = () => acc.captureAccount(key.id);
    const missing = capture();
    expect(missing()).toBe(false);
    save();
    expect(missing()).toBe(false);
    const current = capture();
    expect(current()).toBe(true);
    db.write([{ op: 'invalidate', key: other }]);
    expect(current()).toBe(true);
    const revision = db.revision;
    fs.unlinkSync(file);
    expect(current()).toBe(false);
    fs.writeFileSync(file, 'refs: {}');
    expect(capture()()).toBe(false);
    save();
    const restored = capture();
    expect(restored()).toBe(true);
    const fail = () => { throw new Error('mock read error'); };
    const read = vi.spyOn(fs, 'readFileSync');
    try {
      read.mockImplementationOnce(fail);
      expect(restored()).toBe(false);
      read.mockImplementationOnce(fail);
      const unreadable = capture();
      expect(unreadable()).toBe(false);
    } finally {
      read.mockRestore();
    }
    expect(capture()()).toBe(true);
    expect(db.revision).toBe(revision);
    expect(db.get(key)?.identityHash).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('轮末守卫与在途请求识别同长度同 mtime 的替换，过代不再接受旧回写', async () => {
    let finish!: (res: Response) => void;
    const fetch = vi.fn<DshFetch>().mockResolvedValueOnce(balance(3))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const acc = dshAccounts(fetch);
    const id = await flows(acc).add({ method: 'apiKey', apiKey: 'mock-one' });
    const db = store.accountDb;
    const key = { family: 'dsh' as const, id };
    const file = path.join(db.get(key)!.dir!, DSH_CRED_FILE);
    const time = new Date(Math.floor(now / 1000) * 1000);
    fs.utimesSync(file, time, time);
    const st = fs.statSync(file);
    const guard = acc.captureAccount(id);
    expect(guard()).toBe(true);
    expect(acc.captureAccount('unknown')()).toBe(false);
    const revision = db.revision;
    now++;
    const pending = acc.refreshSnapshot(id, 1, new AbortController().signal);
    fs.writeFileSync(file, renderApiKeyCredentials('mock-two'));
    fs.utimesSync(file, time, time);
    expect(fs.statSync(file)).toMatchObject({ size: st.size, mtimeMs: st.mtimeMs });
    expect(guard()).toBe(false);
    finish(balance(9));
    expect(await pending).toBe(false);
    acc.refreshAfterRun(id);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(db.revision).toBe(revision);
    expect(db.get(key)?.observation?.quota.value).toMatchObject({ wallets: [{ total: 3 }] });
    expect(acc.walletVisible(db.get(key)!, db.get(key)!.dir!)).toBe(false);
    fs.writeFileSync(file, renderApiKeyCredentials('mock-one'));
    const restored = acc.captureAccount(id);
    expect(restored()).toBe(true);
    db.write([{ op: 'invalidate', key }]);
    expect(restored()).toBe(false);
    expect(acc.captureAccount(id)()).toBe(true);
  });

  it('旧请求不能覆盖重登或取消后的观测', async () => {
    let finish!: (res: Response) => void;
    const fetch = vi.fn<DshFetch>()
      .mockResolvedValueOnce(balance(1))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { authorize = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    let authorize!: (res: Response) => void;
    const acc = dshAccounts(fetch);
    const login = { method: 'apiKey', apiKey: 'mock-key' };
    const { add } = flows(acc);
    const id = await add(login);
    const key = { family: 'dsh' as const, id };
    const ctrl = new AbortController();
    now++;
    const pending = acc.refreshSnapshot(id, 1, ctrl.signal);
    expect(accountUseCount(store.accountDb, key, 'collection')).toBe(1);
    now++;
    const relogin = add({ ...login, accountId: id });
    await vi.waitFor(() => expect(authorize).toBeDefined());
    expect(accountUseCount(store.accountDb, key, 'operation')).toBe(1);
    expect(acc.isLoggingIn(id)).toBe(true);
    await expect(acc.remove(id)).rejects.toMatchObject({ status: 409 });
    authorize(balance(2));
    expect(await relogin).toBe(id);
    expect(store.accountDb.get(key)?.generation).toBe(2);
    expect(accountUseCount(store.accountDb, key, 'operation')).toBe(0);
    finish(balance(9));
    expect(await pending).toBe(false);
    expect(accountUseCount(store.accountDb, key)).toBe(0);
    now++;
    const cancelled = acc.refreshSnapshot(id, 2, ctrl.signal);
    ctrl.abort();
    expect(accountUseCount(store.accountDb, key, 'collection')).toBe(1);
    finish(balance(10));
    expect(await cancelled).toBe(false);
    expect(accountUseCount(store.accountDb, key)).toBe(0);
    expect(store.accountDb.get(key)?.observation?.quota.value).toMatchObject({ wallets: [{ total: 2 }] });
  });

  it('切换和移除只变动目标与必要指针，回落跳过已停用账号', async () => {
    const fetch = vi.fn<DshFetch>();
    const acc = dshAccounts(fetch);
    const { add } = flows(acc);
    const login = (apiKey: string) => add({ method: 'apiKey', apiKey, baseUrl: 'https://mock.invalid/private' });
    const first = await login('first');
    const second = await login('second');
    const third = await login('third');
    await acc.switchTo(third);
    store.setAccountDisabled('dsh', first, true);
    expect(acc.supportsSnapshotRefresh(first)).toBe(false);
    await expect(acc.switchTo(first)).rejects.toMatchObject({ status: 400 });
    acc.setLabel(second, 'next');
    const next = store.accountDb.get({ family: 'dsh', id: second })!;
    expect(next).toMatchObject({ label: 'next', observation: { origin: 'https://mock.invalid' } });
    await acc.remove(third);
    expect(store.state.dshAccounts.active).toBe(second);
    expect(store.accountDb.get({ family: 'dsh', id: second })).toEqual(next);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('保护运行中、本机、历史绑定及墓碑目录，移除不调用 logout', async () => {
    let running = 1;
    const fetch = vi.fn<DshFetch>();
    const acc = dshAccounts(fetch, () => running);
    const id = 'dshaccount';
    const dir = path.join(tmp, 'dsh', id);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, DSH_CRED_FILE);
    const contents = renderAccountCredentials('mock-credential', 'mock-device', 'https://mock.invalid');
    fs.writeFileSync(file, contents);
    const key = { family: 'dsh' as const, id };
    store.accountDb.write([
      { op: 'add', family: 'dsh', account: { id, label: '', dir, createdAt: now } },
      { op: 'delegate', group: 'dsh', id },
    ]);
    await expect(acc.remove('default')).rejects.toMatchObject({ status: 409 });
    await expect(acc.remove(id, { force: true })).rejects.toMatchObject({ status: 409 });
    await expect(acc.remove(id)).rejects.toMatchObject({ status: 409 });
    running = 0;
    await acc.remove(id);
    expect(store.state.delegateDefaultAccounts.dsh).toBeUndefined();
    expect(store.accountDb.hasReservedId(key)).toBe(true);
    expect(store.accountDb.get(key)?.removedAt).toBe(now);
    expect(fs.readFileSync(file, 'utf8')).toBe(contents);
    expect(fetch).not.toHaveBeenCalled();
    // 模拟凭据已丢失，启动清理仍不能删掉保留的目录。
    fs.unlinkSync(file);
    fs.utimesSync(dir, 0, 0);
    acc.init();
    expect(fs.existsSync(dir)).toBe(true);
  });
});

describe.each(['codebuddy', 'dsh'] as const)('%s 本地登录观测', (family) => {
  function fixture() {
    const key = { family, id: 'seedlocal' };
    const dir = path.join(tmp, family, key.id);
    const db = store.accountDb;
    const file = family === 'dsh' ? path.join(dir, DSH_CRED_FILE) : credFileIn(dir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    db.write([{ op: 'add', family, account: { id: key.id, dir, label: '', createdAt: now } }]);
    const unused = vi.fn((): never => { throw new Error('不应触发外部操作'); });
    const acc = family === 'dsh'
      ? new DshAccounts({ store, now: () => now, resolveDsh: unused, fetch: unused })
      : new CodeBuddyAccounts({ store, now: () => now, resolveCodeBuddy: unused, spawnAcp: unused, collectBalance: unused });
    dispose.push(() => acc.dispose());
    vi.spyOn(acc, 'list').mockImplementation(unused);
    const observe = (generation = 1, signal = new AbortController().signal) => acc.observeLocalLogin(key.id, generation, signal);
    const row = () => db.get(key)!;
    return { key, db, file, unused, observe, row, acc };
  }

  it('只补旧账号的登录观测，保留额度、历史和文件，短令牌过期不注销', async () => {
    const { key, db, file, unused, observe, row } = fixture();
    fs.writeFileSync(file, family === 'dsh' ? renderAccountCredentials('mock', 'mock', 'https://mock.invalid')
      : JSON.stringify({ auth: { accessToken: 'mock', expiresAt: 1, refreshExpiresAt: now + 60_000 } }));
    const original = fs.readFileSync(file);
    const revision = db.revision;
    await observe();
    expect(row().observation).toMatchObject({
      login: { status: 'loggedIn', checkedAt: now, lastLoginAt: null }, quota: { status: 'unknown', checkedAt: null },
      ...(family === 'dsh' && { authMode: 'account' }),
    });
    expect(fs.readFileSync(file)).toEqual(original);
    now++;
    await observe();
    expect(db.revision).toBe(revision + 1);
    expect(accountUseCount(db, key)).toBe(0);
    expect(unused).not.toHaveBeenCalled();
  });

  it('读取异常、无法识别和过期 refresh 不冒充登录或退出，确证文件缺失才登出', async () => {
    const { db, file, unused, observe, row } = fixture();
    const revision = db.revision;
    fs.mkdirSync(file);
    await observe();
    fs.rmdirSync(file);
    fs.writeFileSync(file, '{');
    await observe();
    fs.writeFileSync(file, JSON.stringify({ auth: { accessToken: 'mock', refreshExpiresAt: 1 } }));
    await observe();
    expect(db.revision).toBe(revision);
    fs.unlinkSync(file);
    await observe();
    expect(row().observation?.login).toMatchObject({ status: 'loggedOut', lastLoginAt: null });
    expect(unused).not.toHaveBeenCalled();
  });

  it('取消、重登、过代、停用、迟到和移除都不能覆盖现有观测', async () => {
    const { db, file, key, unused, observe, row, acc } = fixture();
    fs.writeFileSync(file, family === 'dsh' ? renderApiKeyCredentials('mock') : JSON.stringify({ auth: { accessToken: 'mock' } }));
    const revision = db.revision;
    const controller = new AbortController();
    const cancelled = observe(1, controller.signal);
    controller.abort();
    await cancelled;
    const login = vi.spyOn(acc, 'isLoggingIn').mockReturnValue(true);
    await observe();
    login.mockRestore();
    await observe(2);
    expect(db.revision).toBe(revision);
    const old = observe();
    db.write([{ op: 'patch', key, patch: { disabled: true } }]);
    await observe(2);
    db.write([{ op: 'patch', key, patch: { disabled: false } }]);
    await old;
    expect(row().observation?.login.checkedAt ?? null).toBeNull();
    const late = observe(3);
    db.write([{ op: 'observe', key, generation: 3, value: { at: now + 1, login: { status: 'invalid' } } }]);
    await late;
    expect(row().observation?.login.status).toBe('invalid');
    db.write([{ op: 'remove', key, at: now + 2 }]);
    const after = db.revision;
    await observe(row().generation);
    expect(db.revision).toBe(after);
    expect(accountUseCount(db, key)).toBe(0);
    expect(unused).not.toHaveBeenCalled();
  });

  it('临时读取异常不写入，也不缓存读取失败', async () => {
    const { db, file, observe, row } = fixture();
    fs.writeFileSync(file, family === 'dsh' ? renderApiKeyCredentials('mock') :
      JSON.stringify({ account: { uid: 'local' }, auth: { accessToken: 'mock' } }));
    const revision = db.revision;
    const read = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => { throw new Error('mock'); });
    try { await observe(); } finally { read.mockRestore(); }
    expect(db.revision).toBe(revision);
    await observe();
    expect(row().observation?.login.status).toBe('loggedIn');
    expect(row().identityHash).toBe(family === 'dsh' ? undefined : hashUid('local'));
  });

  it('旧额度没有同身份依据时不与新登录混用', async () => {
    const { db, key, file, observe, row, unused } = fixture();
    const at = now - 100;
    const quota = family === 'dsh'
      ? { fetchedAt: at, available: true, wallets: [{ currency: 'CNY', total: 3, granted: null, toppedUp: null }] }
      : [{ model: 'mock', percent: 12, resetAt: null, at }];
    db.write([{ op: 'observe', key, generation: 1, value: { at, quota } }]);
    const before = row();
    expect(before.observation?.quota.value).toEqual(quota);
    fs.writeFileSync(file, family === 'dsh' ? renderApiKeyCredentials('mock') :
      JSON.stringify({ auth: { accessToken: 'mock' } }));
    await observe();
    expect(row()).toEqual(before);
    if (family === 'codebuddy') {
      fs.writeFileSync(file, JSON.stringify({ account: { uid: 'first' }, auth: { accessToken: 'mock' } }));
      await observe();
      expect(row()).toMatchObject({ generation: 2, identityHash: hashUid('first'),
        observation: { login: { status: 'loggedIn' }, quota: { value: null } } });
    }
    expect(unused).not.toHaveBeenCalled();
  });

  it('识别本族凭据状态及显式退出标记', async () => {
    const { file, observe, row, unused } = fixture();
    if (family === 'dsh') fs.writeFileSync(file, renderApiKeyCredentials('mock'));
    else {
      fs.writeFileSync(file, JSON.stringify({ auth: { accessToken: 'mock' } }));
      fs.writeFileSync(file + '.logged-out', '');
    }
    await observe();
    expect(row().observation).toMatchObject(family === 'dsh'
      ? { authMode: 'apiKey', login: { status: 'loggedIn' } } : { login: { status: 'loggedOut' } });
    expect(unused).not.toHaveBeenCalled();
  });
});

describe.each(['codebuddy', 'dsh', 'pi'] as const)('%s 同库跨经理占用', (family) => {
  function registered() {
    const db = store.accountDb;
    const id = 'manualtest';
    const key = { family, id };
    const dir = path.join(tmp, family, id);
    fs.mkdirSync(dir, { recursive: true });
    const account = { id, dir, label: '', createdAt: now };
    if (family === 'pi') {
      db.write([{ op: 'add', family, place: 'host', directoryPlace: 'host', account: { ...account, provider: 'anthropic', authType: 'apiKey' } }]);
      fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ anthropic: { type: 'api_key', key: 'mock' } }));
    } else if (family === 'dsh') {
      db.write([{ op: 'add', family, place: 'host', directoryPlace: 'host', account }]);
      fs.writeFileSync(path.join(dir, DSH_CRED_FILE), renderApiKeyCredentials('mock'));
    } else {
      db.write([{ op: 'add', family, place: 'host', directoryPlace: 'host', account }]);
      fs.mkdirSync(path.dirname(credFileIn(dir)), { recursive: true });
      fs.writeFileSync(credFileIn(dir), JSON.stringify({ auth: { accessToken: 'mock' } }));
    }
    return { db, key, id, account };
  }

  it('未注入新引擎 runTest 时不自建测试进程，直接返回不可用并立即释放占用', async () => {
    const { db, key, id } = registered();
    await db.directoriesReady();
    const mock = path.join(tmp, 'mock.js');
    const acc = family === 'pi' ? new PiAccounts({
      store, resolvePi: () => ({ rawPath: mock, cliJs: null, pkgRoot: path.join(tmp, 'pkg'), installKind: 'custom' }),
    }) : family === 'dsh' ? new DshAccounts({ store, resolveDsh: () => mock })
      : new CodeBuddyAccounts({ store, resolveCodeBuddy: () => mock });
    dispose.push(() => acc.dispose());
    const result = await acc.testAccount(id);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('账号连通性测试不可用');
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(accountUseCount(db, key, 'operation')).toBe(0);
    expect(accountUseCount(db, key)).toBe(0);
  });

  it.each([true, false])('手工诊断 disabled=%s 占用到测试结束，其他族同 ID 互不阻塞', async (disabled) => {
    const { db, key, id, account } = registered();
    const other = { family: family === 'codebuddy' ? 'dsh' as const : 'codebuddy' as const, id };
    db.write([{ op: 'add', family: other.family, account: { ...account, dir: path.join(tmp, other.family, id) } }]);
    let finish!: () => void;
    const runTest = vi.fn(async () => {
      await new Promise<void>((done) => { finish = done; });
      if (disabled) throw new Error('mock');
      return { ok: true, model: 'mock', ms: 1 };
    });
    let occupied = true;
    const manager = () => {
      const common = { store, runTest, now: () => now, occupied: () => occupied };
      const acc = family === 'pi' ? new PiAccounts({
        ...common, resolvePi: () => ({ rawPath: path.join(tmp, 'mock'), cliJs: null, pkgRoot: path.join(tmp, 'pkg'), installKind: 'custom' }),
      }) : family === 'dsh' ? new DshAccounts({ ...common, resolveDsh: () => 'mock' })
        : new CodeBuddyAccounts({ ...common, resolveCodeBuddy: () => 'mock' });
      dispose.push(() => acc.dispose());
      return acc;
    };
    const first = manager(), second = manager();
    const { start, wait } = flows(second);
    const blocked = async (reason = /任务/) => {
      const flow = start({ accountId: id, method: family === 'codebuddy' ? 'browser' : 'apiKey' });
      expect((await wait(flow, 'failed')).error).toMatch(reason);
    };
    await expect(second.remove(id)).rejects.toMatchObject({ status: 409 });
    await blocked();
    occupied = false;
    const operation = acquireAccountUse(db, key)!;
    await blocked();
    await expect(second.remove(id)).rejects.toMatchObject({ status: 409 });
    operation.release();
    if (disabled) {
      db.write([{ op: 'patch', key, patch: { disabled: true } }]);
      expect(acquireAccountUse(db, key)).toBeNull();
    }
    const result = first.testAccount(id);
    expect(first.testAccount(id)).toBe(result);
    expect(runTest).toHaveBeenCalledTimes(1);
    expect(accountUseCount(db, key, 'operation')).toBe(1);
    expect(accountUseCount(db, other)).toBe(0);
    const independent = acquireAccountUse(db, other)!;
    expect(independent).not.toBeNull();
    await blocked(disabled && family === 'dsh' ? /已停用/ : /任务/);
    await expect(second.remove(id)).rejects.toMatchObject({ status: 409 });
    await expect(createAccountPurge(db, { inspect: () => { throw new Error('不应开始清理'); } })(
      { ...key, confirm: 'purge' })).rejects.toThrow(/占用/);
    if (disabled) db.write([{ op: 'patch', key, patch: { disabled: false } }]);
    const revision = db.revision;
    finish();
    const completed = await result;
    expect(completed.ok).toBe(!disabled);
    if (disabled) expect(completed.error).toBe('账号连通性测试失败');
    expect(accountUseCount(db, key)).toBe(0);
    if (disabled) expect(db.revision).toBe(revision);
    else expect(db.get(key)?.observation?.lastTest?.ok).toBe(true);
    await second.remove(id);
    expect(db.get(key)?.removedAt).not.toBeNull();
    independent.release();
    expect(accountUseCount(db, other)).toBe(0);
  });
});

describe('Pi 本地登录观测', () => {
  async function fixture(authType: 'oauth' | 'apiKey' | 'custom' = 'apiKey', identityHash?: string) {
    const id = 'localpi';
    const key = { family: 'pi' as const, id };
    const dir = path.join(tmp, 'pi', id);
    const provider = authType === 'custom' ? PI_CUSTOM_PROVIDER : 'anthropic';
    const file = path.join(dir, 'auth.json');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(tmp, 'dsh', id), { recursive: true });
    store.accountDb.write([
      { op: 'add', family: 'pi', place: 'host', account: { id, label: '', createdAt: now, dir, provider, authType, identityHash } },
      { op: 'add', family: 'dsh', place: 'host', account: { id, label: '', createdAt: now, dir: path.join(tmp, 'dsh', id) } },
    ]);
    await store.accountDb.directoriesReady();
    const unused = vi.fn((): never => { throw new Error('unexpected operation'); });
    const acc = new PiAccounts({
      store, now: () => now, resolvePi: unused, spawnHelper: unused, fetchModels: unused, onChanged: unused,
    });
    dispose.push(() => acc.dispose());
    vi.spyOn(acc, 'list').mockImplementation(unused);
    const observe = (generation = 1, signal = new AbortController().signal) => acc.observeLocalLogin(id, generation, signal);
    const row = () => store.accountDb.get(key)!;
    return { acc, key, file, provider, unused, observe, row };
  }

  it.each(['oauth', 'apiKey', 'custom'] as const)('%s 原子登记可信身份和登录，不触发列表、授权、CLI、额度或跨族写', async (kind) => {
    const { acc, key, file, provider, unused, observe, row } = await fixture(kind);
    const credential = kind === 'oauth' ? { type: 'oauth', access: 'short', expires: now - 100 } : { type: 'api_key', key: 'private' };
    fs.writeFileSync(file, JSON.stringify({ [provider]: credential }));
    const db = store.accountDb;
    const revision = db.revision;
    const write = vi.spyOn(db, 'write');
    try {
      await observe();
      expect(write).toHaveBeenCalledTimes(1);
      const hash = piIdentity(provider, parseCredential(credential)).identity;
      expect(!!hash).toBe(kind !== 'oauth');
      expect(write).toHaveBeenCalledWith([
        ...(hash ? [{ op: 'patch', key, patch: { identityHash: hash } }] : []),
        { op: 'observe', key, generation: hash ? 2 : 1, value: { at: now, login: { status: 'loggedIn' } } },
      ], revision);
      expect(row().generation).toBe(hash ? 2 : 1);
    } finally {
      write.mockRestore();
    }
    expect(row().observation).toMatchObject({
      login: { status: 'loggedIn', checkedAt: now, lastLoginAt: null }, quota: { status: 'unavailable' },
    });
    expect(db.get({ family: 'dsh', id: key.id })?.observation).toBeUndefined();
    expect(acc.supportsSnapshotRefresh(key.id)).toBe(false);
    expect(await acc.refreshSnapshot(key.id, 1, new AbortController().signal)).toBe(false);
    await observe(row().generation);
    expect(db.revision).toBe(revision + 1);
    expect(unused).not.toHaveBeenCalled();
  });

  it.each(['apiKey', 'oauth', 'custom'] as const)('%s 同号保留历史，异号只换一代，迟到结果不能回写', async (kind) => {
    const { key, file, provider, observe, row } = await fixture(kind);
    const credential = (value: string) => kind === 'oauth' ? { type: 'oauth', accountId: value, access: 'mock' }
      : { type: 'api_key', key: value };
    const save = (value: string) => fs.writeFileSync(file, JSON.stringify({ [provider]: credential(value) }));
    const db = store.accountDb;
    save('one');
    await observe();
    expect(row().generation).toBe(2);
    now++;
    db.write([{ op: 'observe', key, generation: 2, value: { at: now, name: 'history' } }]);
    now++;
    await observe(2);
    expect(row()).toMatchObject({ generation: 2, observation: { name: 'history', login: { checkedAt: now } } });
    save('two');
    now++;
    const stale = observe(2);
    db.write([{ op: 'observe', key, generation: 2, value: { at: now + 1, name: 'newer' } }]);
    await stale;
    expect(row()).toMatchObject({ generation: 2, observation: { name: 'newer' } });
    now += 2;
    await observe(2);
    expect(row()).toMatchObject({ generation: 3, identityHash: piIdentity(provider, parseCredential(credential('two'))).identity,
      observation: { login: { status: 'loggedIn', lastLoginAt: null }, quota: { status: 'unavailable' } } });
    expect(row().observation?.name).toBeUndefined();
    const revision = db.revision;
    save('three');
    now++;
    await observe(2);
    expect(db.revision).toBe(revision);
  });

  it('无法确定凭据状态就保留原记录，只有确证缺失才登出，保留历史和额度', async () => {
    const identity = piIdentity('anthropic', parseCredential({ type: 'oauth', accountId: 'original', refresh: 'refresh' })).identity!;
    const { key, file, provider, unused, observe, row } = await fixture('oauth', identity);
    const db = store.accountDb;
    db.write([{ op: 'observe', key, generation: 1, value: { at: now, login: { status: 'loggedIn', lastLoginAt: now - 10 }, name: 'history' } }]);
    const before = row().observation!;
    const revision = db.revision;
    now++;
    for (const value of ['{', '[]', JSON.stringify({ [provider]: { type: 'oauth' } })]) {
      fs.writeFileSync(file, value);
      await observe();
    }
    fs.writeFileSync(file, '{}');
    const read = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => { throw new Error('mock-private'); });
    try { await observe(); } finally { read.mockRestore(); }
    expect(db.revision).toBe(revision);
    expect(row().observation).toEqual(before);
    await observe();
    expect(row().observation).toEqual({ ...before, login: { ...before.login, checkedAt: now, status: 'loggedOut' } });
    now++;
    const loggedOut = row();
    fs.writeFileSync(file, JSON.stringify({ [provider]: { type: 'oauth', accountId: 'other', access: 'expired', expires: 1 } }));
    await observe();
    expect(row()).toEqual(loggedOut);
    fs.writeFileSync(file, JSON.stringify({ [provider]: { type: 'oauth', refresh: 'refresh' } }));
    await observe();
    expect(row()).toEqual(loggedOut);
    fs.writeFileSync(file, JSON.stringify({ [provider]: { type: 'oauth', accountId: 'original', refresh: 'refresh' } }));
    await observe();
    expect(row().observation?.login.status).toBe('loggedIn');
    now++;
    fs.unlinkSync(file);
    await observe();
    expect(row().observation).toEqual({ ...before, login: { ...before.login, checkedAt: now, status: 'loggedOut' } });
    expect(unused).not.toHaveBeenCalled();
  });

  it('进入和提交都检查取消、重登、代次和较新观测，跳过停用与墓碑', async () => {
    const { acc, key, file, observe, row, unused } = await fixture();
    const db = store.accountDb;
    fs.writeFileSync(file, '{}');
    const initial = db.revision;
    const controller = new AbortController();
    const cancelled = observe(1, controller.signal);
    controller.abort();
    await cancelled;
    await observe(1, controller.signal);
    await observe(9);
    await acc.observeLocalLogin('missing', 1, new AbortController().signal);
    const inFlight = observe();
    const login = vi.spyOn(acc, 'isLoggingIn').mockReturnValue(true);
    try {
      await inFlight;
      await observe();
    } finally {
      login.mockRestore();
    }
    expect(db.revision).toBe(initial);
    const late = observe();
    db.write([{ op: 'patch', key, patch: { disabled: true } }]);
    await observe(2);
    db.write([{ op: 'patch', key, patch: { disabled: false } }]);
    await late;
    expect(row().generation).toBe(3);
    expect(row().observation).toBeUndefined();
    const older = observe(3);
    db.write([{ op: 'observe', key, generation: 3, value: { at: now + 1, login: { status: 'invalid' } } }]);
    const revision = db.revision;
    await older;
    await observe(3);
    expect(row().observation?.login.status).toBe('invalid');
    expect(db.revision).toBe(revision);
    now += 2;
    db.write([{ op: 'remove', key, at: now }]);
    await observe(4);
    expect(db.revision).toBe(revision + 1);
    expect(row().removedAt).toBe(now);
    expect(unused).not.toHaveBeenCalled();
  });
});

describe('Pi 私有地址和被动观测', () => {
  it('从订阅改为 API Key 时同批更新认证方式和观测，不启动外部登录', async () => {
    const key = { family: 'pi' as const, id: 'pimock' };
    const dir = path.join(tmp, 'pi', key.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'auth.json'), '{}');
    store.accountDb.write([{ op: 'add', family: key.family, place: 'host', directoryPlace: 'host', account: {
      id: key.id, dir, createdAt: now, label: '', provider: 'anthropic', authType: 'oauth',
    } }]);
    const spawnHelper = vi.fn();
    const acc = new PiAccounts({
      store, spawnHelper, now: () => now,
      resolvePi: () => ({ rawPath: path.join(tmp, 'mock'), cliJs: null, pkgRoot: null, installKind: 'custom' }),
    });
    dispose.push(() => acc.dispose());
    await store.accountDb.directoriesReady();
    const revision = store.accountDb.revision;
    await flows(acc).add({ method: 'apiKey', accountId: key.id, apiKey: 'mock-private-value' });
    expect(store.accountDb.revision).toBe(revision + 1);
    expect(store.accountDb.get(key)).toMatchObject({
      generation: 2, authType: 'apiKey', observation: { login: { status: 'loggedIn' } },
    });
    expect(JSON.stringify(store.accountDb.get(key))).not.toContain('mock-private-value');
    expect(spawnHelper).not.toHaveBeenCalled();
  });

  it('SQL 失败恢复 Pi 凭据和模型，成功只登记新 origin', async () => {
    const fetchModels = vi.fn(async () => ['sample']);
    const acc = new PiAccounts({
      store, fetchModels, now: () => now,
      resolvePi: () => ({ rawPath: path.join(tmp, 'mock'), cliJs: null, pkgRoot: null, installKind: 'custom' }),
    });
    dispose.push(() => acc.dispose());
    const { start, wait, facade, add } = flows(acc);
    const job = start({ method: 'custom', apiKey: 'first', baseUrl: 'https://mock.invalid/original' });
    expect(facade.getLogin(job)).toMatchObject({ flowId: job, status: 'waiting' });
    const id = (await wait(job, 'done')).accountId!;
    expect(fetchModels).toHaveBeenCalledTimes(1);
    expect(facade.listLogins()).toHaveLength(0);
    const key = { family: 'pi' as const, id };
    const previous = store.accountDb.get(key)!;
    const dir = previous.dir!;
    const entries = fs.readdirSync(dir);
    const files = () => ['auth.json', 'models.json'].map((file) => fs.readFileSync(path.join(dir, file)));
    const original = files();
    const retry = { method: 'custom', accountId: id, apiKey: 'second', baseUrl: 'https://second.invalid/private' };
    let replaced = false;
    const write = vi.spyOn(store.accountDb, 'write').mockImplementationOnce(() => {
      replaced = files().every((buf, i) => !buf.equals(original[i]));
      throw new Error('mock-secret');
    });
    try {
      expect((await wait(start(retry), 'failed')).error).not.toContain('mock-secret');
      expect(facade.listLogins()).toHaveLength(0);
    } finally {
      write.mockRestore();
    }
    expect(replaced).toBe(true);
    expect(files()).toEqual(original);
    expect(fs.readdirSync(dir)).toEqual(entries);
    expect(store.accountDb.get(key)).toEqual(previous);
    expect(await add(retry)).toBe(id);
    expect(store.accountDb.get(key)).toMatchObject({ generation: 2, baseUrl: 'https://second.invalid' });
    expect(readCustomModels(dir)?.baseUrl).toBe(retry.baseUrl);
    expect(JSON.stringify(store.accountDb.get(key))).not.toContain('/private');
    expect(fs.readdirSync(dir)).toEqual(entries);
  });

  it('重登沿用 models.json 完整地址，SQL 仅存 origin，无主动探测，移除保护运行状态与凭据', async () => {
    const baseUrl = 'https://mock.invalid/private/v1';
    const fetchModels = vi.fn(async () => ['sample']);
    const acc = new PiAccounts({
      store, fetchModels, now: () => now,
      resolvePi: () => ({ rawPath: path.join(tmp, 'mock'), cliJs: null, pkgRoot: null, installKind: 'custom' }),
    });
    dispose.push(() => acc.dispose());
    const login = { method: 'custom', apiKey: 'mock-key', baseUrl };
    const { start, wait, add } = flows(acc);
    const id = await add(login);
    const key = { family: 'pi' as const, id };
    const row = () => store.accountDb.get(key)!;
    expect(row().baseUrl).toBe('https://mock.invalid');
    expect(JSON.stringify(row())).not.toContain('/private');
    expect(readCustomModels(row().dir!)?.baseUrl).toBe(baseUrl);
    expect(acc.supportsSnapshotRefresh(id)).toBe(false);
    expect(await acc.refreshSnapshot(id, 1, new AbortController().signal)).toBe(false);
    expect(fetchModels).toHaveBeenCalledTimes(1);
    now++;
    acc.noteAuthError(id, 'mock-secret');
    expect(row().observation?.login.status).toBe('invalid');
    expect(JSON.stringify(row())).not.toContain('mock-secret');
    now++;
    acc.noteAuthOk(id);
    expect(acc.loggedIn(id)).toBe(true);
    const releaseOld = acc.track(id);
    const retry = { method: 'custom', accountId: id, apiKey: 'mock-key-2' };
    expect((await wait(start(retry), 'failed')).error).toMatch(/任务/);
    expect(fetchModels).toHaveBeenCalledTimes(1);
    store.accountDb.write([
      { op: 'invalidate', key },
      { op: 'observe', key, generation: 2, value: { at: now, login: { status: 'loggedIn' } } },
    ]);
    now++;
    acc.noteAuthError(id, 'late');
    expect(acc.loggedIn(id)).toBe(true);
    expect(row().observation?.login.status).toBe('loggedIn');
    releaseOld();
    let release!: () => void;
    fetchModels.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(['sample']); }));
    const again = start(retry);
    await wait(again, 'waiting');
    expect(acc.isLoggingIn(id)).toBe(true);
    await expect(acc.remove(id)).rejects.toMatchObject({ status: 409 });
    release();
    await wait(again, 'done');
    expect(fetchModels).toHaveBeenLastCalledWith(baseUrl, 'mock-key-2');
    expect(row().generation).toBe(3);
    expect(acc.loggedIn(id)).toBe(true);
    expect(row().observation?.login.status).toBe('loggedIn');
    expect(row().observation?.quota.status).toBe('unavailable');
    acc.setLabel(id, 'updated');
    expect(row().label).toBe('updated');
    const done = acc.track(id);
    await expect(acc.remove(id, { force: true })).rejects.toMatchObject({ status: 409 });
    await expect(acc.remove(id)).rejects.toMatchObject({ status: 409 });
    done();
    await acc.remove(id);
    expect(store.state.piAccounts.list).toHaveLength(0);
    expect(fs.existsSync(path.join(row().dir!, 'auth.json'))).toBe(true);
  });
});
