import { type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loginFacade } from './accounts/managerLoginTestHelper.js';
import { CodexAccounts, findCodexDeviceAuth } from './accounts/codex.js';
import { ensureCodexHome } from './accounts/codex-env.js';
import { AccountService } from './accounts/account-service.js';
import { Scheduler } from './scheduler/engine.js';
import { AccountSnapshotIndex } from './accounts/account-snapshot.js';
import * as purge from './accounts/account-purge.js';
import * as codexStatus from './accounts/codex-status.js';
import { computeCodexIdentityHash, mergeCodexQuota, parseCodexRateLimits, readAuthJsonMeta } from './accounts/codex-status.js';
import { Manager } from './claude/manager.js';
import type { DelegateBackend } from './delegate/backend.js';
import * as codexLedger from './ledger/collect/codex.js';
import { createHandler } from './http.js';
import { Pins } from './pins.js';
import { Previews } from './preview.js';
import { testSessions } from './session/sessionFixture.js';
import { DotState } from './state.js';
import { Trash } from './trash.js';
import { StateStore, Workspaces } from './workspaces.js';
import { testDual, testSessionStore } from './engine/testing/testDual.js';

function fakeJwt(payload: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(payload)}.sig`;
}

function writeChatgptAuth(dir: string, email: string, accountId: string, planType = 'plus'): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'auth.json'),
    JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        id_token: fakeJwt({ email, 'https://api.openai.com/auth': { chatgpt_account_id: accountId, chatgpt_plan_type: planType } }),
        access_token: 'secret-access-token',
        refresh_token: 'secret-refresh-token',
      },
    }),
  );
}

function writeApiKeyAuth(dir: string, apiKey: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: apiKey }));
}

function makeFakeProc() {
  const ee = new EventEmitter() as any;
  ee.stdin = new PassThrough();
  ee.stdout = new PassThrough();
  ee.stderr = new PassThrough();
  ee.exitCode = null;
  ee.signalCode = null;
  ee.pid = 0;
  ee.killed = false;
  ee.kill = vi.fn(() => {
    ee.killed = true;
    if (ee.exitCode === null) {
      ee.exitCode = 1;
      ee.emit('close', 1);
    }
  });
  let stdinText = '';
  ee.stdin.on('data', (c: Buffer | string) => {
    stdinText += c.toString('utf8');
  });
  return {
    proc: ee as ChildProcess,
    emitOut: (s: string) => ee.stdout.write(s),
    emitErr: (s: string) => ee.stderr.write(s),
    close: (code: number) => {
      if (ee.exitCode !== null) return;
      ee.exitCode = code;
      ee.emit('close', code);
    },
    getStdin: () => stdinText,
  };
}

let tmp: string;
let store: StateStore;
let flows: ReturnType<typeof loginFacade> | undefined;
async function begin(input: Parameters<NonNullable<typeof flows>['start']>[0]) {
  const id = flows!.start(input);
  await flows!.wait(id, 'waiting');
  return id;
}
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-codex-acc-'));
});
afterEach(async () => {
  await flows?.facade.dispose();
  flows = undefined;
  vi.unstubAllEnvs();
  store?.closeAccounts();
  if (path.dirname(tmp) !== os.tmpdir() || !path.basename(tmp).startsWith('cosyee-codex-acc-')) throw new Error('测试目录越界');
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('codex-status 解析', () => {
  it('parseCodexRateLimits 支持多组 rateLimitsByLimitId、秒→毫秒、windowDurationMins 透传；mergeCodexQuota 保留其它组', () => {
    const q = parseCodexRateLimits(
      {
        rateLimits: { limitId: 'codex', primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1760000000 }, planType: 'plus' },
        rateLimitsByLimitId: {
          codex: {
            limitId: 'codex',
            limitName: 'Codex',
            primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1760001000 },
            secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: 1760600000 },
            planType: 'pro',
          },
          spark: {
            limitId: 'spark',
            limitName: 'Spark',
            primary: { usedPercent: 5, windowDurationMins: 60, resetsAt: 1760002000 },
            secondary: null,
          },
        },
      },
      12345,
    );
    expect(q).toEqual({
      groups: [
        {
          limitId: 'codex',
          limitName: 'Codex',
          primary: { usedPercent: 25, windowMins: 300, resetsAt: 1760001000_000 },
          secondary: { usedPercent: 60, windowMins: 10080, resetsAt: 1760600000_000 },
        },
        {
          limitId: 'spark',
          limitName: 'Spark',
          primary: { usedPercent: 5, windowMins: 60, resetsAt: 1760002000_000 },
          secondary: null,
        },
      ],
      planType: 'pro',
      fetchedAt: 12345,
    });

    const merged = mergeCodexQuota(
      q,
      { rateLimits: { limitId: 'codex', primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1760001000 } } },
      22222,
    );
    expect(merged?.planType).toBe('pro');
    expect(merged?.groups).toHaveLength(2);
    expect(merged?.groups[0]?.primary?.usedPercent).toBe(30);
    expect(merged?.groups[0]?.secondary?.usedPercent).toBe(60);
    expect(merged?.fetchedAt).toBe(22222);
  });

  it('readAuthJsonMeta 解析 JWT email/accountId/planType 与 API Key 哈希，绝不返回 token 原文', () => {
    const d1 = path.join(tmp, 'a1');
    writeChatgptAuth(d1, 'alice@example.com', 'ws-1', 'plus');
    const m1 = readAuthJsonMeta(d1);
    expect(m1).toEqual({
      authMode: 'chatgpt',
      email: 'alice@example.com',
      accountId: 'ws-1',
      planType: 'plus',
      apiKeyHash: null,
    });
    expect(JSON.stringify(m1)).not.toContain('secret-access-token');

    const d2 = path.join(tmp, 'a2');
    writeApiKeyAuth(d2, 'sk-proj-secret1234567890');
    const m2 = readAuthJsonMeta(d2);
    expect(m2?.authMode).toBe('apiKey');
    expect(m2?.apiKeyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(m2)).not.toContain('sk-proj-secret');

    // 同邮箱不同 workspace 算不同账号
    const h1 = computeCodexIdentityHash({ authMode: 'chatgpt', email: 'alice@example.com', accountId: 'ws-1' });
    const h2 = computeCodexIdentityHash({ authMode: 'chatgpt', email: 'alice@example.com', accountId: 'ws-2' });
    expect(h1).not.toBe(h2);
  });

  it('findCodexDeviceAuth 准确解析真实格式的链接与一次性验证码', () => {
    const sample = `
Welcome to Codex [v0.144.6]
1. Open this link in your browser and sign in to your account
   https://auth.openai.com/codex/device

2. Enter this one-time code (expires in 15 minutes)
   692H-MMNA1
`;
    expect(findCodexDeviceAuth(sample)).toEqual({
      url: 'https://auth.openai.com/codex/device',
      userCode: '692H-MMNA1',
    });
  });
});

describe('CodexAccounts 管理、缓存与三种登录', () => {
  function setup(opts: Partial<ConstructorParameters<typeof CodexAccounts>[0]> = {}, unbound = false) {
    const baseHome = path.join(tmp, 'default-codex');
    const root = path.join(tmp, 'codex-accounts');
    const home = 'baseHome' in opts ? opts.baseHome?.() ?? path.join(root, 'default') : baseHome;
    store = new StateStore(path.join(tmp, 'state.json'), { defaultDirs: { codex: home } });
    store.accountDb.seedPlaces([{ key: { family: 'codex', id: 'default' }, place: 'host' }]);
    fs.mkdirSync(baseHome, { recursive: true });
    fs.mkdirSync(root, { recursive: true });
    let clock = 1_700_000_000_000;
    const acc = new CodexAccounts({
      store,
      resolveCodex: () => ({ execPath: 'C:\\codex.exe', rawPath: 'C:\\codex.exe', installKind: 'npm' }),
      baseHome: () => baseHome,
      accountsRoot: () => root,
      now: () => clock,
      baseEnv: { PATH: process.env.PATH ?? '', OPENAI_API_KEY: 'sk-host-leak', CODEX_API_KEY: 'sk-codex-leak' },
      ...opts,
    });
    vi.stubEnv('COSYEE_CODEX_ACCOUNTS_DIR', root);
    if (!unbound) acc.bindQuotaRunner((_id, _generation, _manual, run) => run(new AbortController().signal));
    flows = loginFacade('codex', acc, store.accountDb);
    return { acc, store, baseHome, root, advance: (ms: number) => (clock += ms) };
  }

  it('init() 校验活跃目录并清理超 1 小时的孤儿目录', async () => {
    const { acc, store, root } = setup();
    const orphanOld = path.join(root, 'abcd1234');
    const orphanNew = path.join(root, 'efab5678');
    fs.mkdirSync(orphanOld, { recursive: true });
    fs.mkdirSync(orphanNew, { recursive: true });
    const oldTime = new Date(1_700_000_000_000 - 2 * 60 * 60_000);
    fs.utimesSync(orphanOld, oldTime, oldTime);
    const newTime = new Date(1_700_000_000_000 - 10 * 60_000);
    fs.utimesSync(orphanNew, newTime, newTime);
    // 未登记但有 auth.json：是别的 state 里的真实账号，不能删
    const orphanAuthed = path.join(root, 'cdef9012');
    fs.mkdirSync(orphanAuthed, { recursive: true });
    fs.writeFileSync(path.join(orphanAuthed, 'auth.json'), '{}');
    fs.utimesSync(orphanAuthed, oldTime, oldTime);
    store.accountDb.write([
      { op: 'add', family: 'codex', account: { id: 'missing1', dir: path.join(root, 'missing1'), createdAt: 1, label: '' } },
      { op: 'active', family: 'codex', id: 'missing1' },
    ]);
    acc.init();
    await new Promise((r) => setTimeout(r, 30));
    expect(store.state.codexAccounts.active).toBeNull();
    expect(fs.existsSync(orphanOld)).toBe(false);
    expect(fs.existsSync(orphanNew)).toBe(true);
    expect(fs.existsSync(path.join(orphanAuthed, 'auth.json'))).toBe(true);
  });

  it('deviceAuth 登录：不泄漏宿主 API Key、解析 url/userCode、完成落盘；设备码未开启给中文提示', async () => {
    let capturedEnv: NodeJS.ProcessEnv = {};
    let capturedArgs: string[] = [];
    let procRef = makeFakeProc();
    const { acc } = setup({
      spawnLogin: (_exe, args, env) => {
        capturedArgs = args;
        capturedEnv = env;
        procRef = makeFakeProc();
        return procRef.proc;
      },
    });
    const st = await begin({ method: 'deviceAuth', label: '工作号' });
    expect(capturedArgs).toEqual(['-c', 'cli_auth_credentials_store="file"', 'login', '--device-auth']);
    expect(capturedEnv.OPENAI_API_KEY).toBeUndefined();
    expect(capturedEnv.CODEX_API_KEY).toBeUndefined();
    expect(capturedEnv.CODEX_HOME).toBeTruthy();

    procRef.emitOut('1. Open:\n   https://auth.openai.com/codex/device\n2. Enter this one-time code\n   ABCD-12345\n');
    const mid = (await flows!.wait(st, 'waiting')).waiting!;
    expect(mid.method).toBe('deviceAuth');
    expect(mid.url).toBe('https://auth.openai.com/codex/device');
    expect(mid.userCode).toBe('ABCD-12345');

    writeChatgptAuth(capturedEnv.CODEX_HOME!, 'work@example.com', 'ws-work', 'team');
    procRef.close(0);
    await new Promise((r) => setTimeout(r, 20));
    const done = await flows!.wait(st, 'done');
    expect(done.status).toBe('done');
    expect(done.accountId).toBeTruthy();
    const list = acc.list();
    expect(list.list.some((a) => a.id === done.accountId && a.email === 'work@example.com' && a.label === '工作号')).toBe(true);

    // 设备码未开启错误提示
    const st2 = await begin({ method: 'deviceAuth' });
    procRef.emitErr('Error: device code login is not enabled for this workspace\n');
    procRef.close(1);
    await new Promise((r) => setTimeout(r, 20));
    expect((await flows!.wait(st2, 'failed')).error).toContain('未开启设备码登录');
  });

  it('chatgpt 登录：通过 app-server 拿 authUrl，completed 落盘；取消发 account/login/cancel；1455 端口占用中文提示', async () => {
    let lastProc = makeFakeProc();
    let lastHome = '';
    const rpcMsgs: any[] = [];
    const { acc } = setup({
      spawnLogin: (_exe, _args, env) => {
        lastHome = env.CODEX_HOME!;
        lastProc = makeFakeProc();
        lastProc.proc.stdin!.on('data', (d: Buffer | string) => {
          for (const line of d.toString('utf8').split('\n').filter(Boolean)) {
            const m = JSON.parse(line);
            rpcMsgs.push(m);
            if (m.method === 'initialize') {
              lastProc.emitOut(JSON.stringify({ id: m.id, result: {} }) + '\n');
            } else if (m.method === 'account/login/start') {
              lastProc.emitOut(JSON.stringify({ id: m.id, result: { type: 'chatgpt', loginId: 'rpc-1', authUrl: 'https://auth.openai.com/oauth/authorize?x=1' } }) + '\n');
            } else if (m.method === 'account/login/cancel') {
              lastProc.emitOut(JSON.stringify({ id: m.id, result: { status: 'canceled' } }) + '\n');
            }
          }
        });
        return lastProc.proc;
      },
    });

    const st = await begin({ method: 'chatgpt', label: '浏览器号' });
    await vi.waitFor(() => expect(flows!.facade.getLogin(st)?.waiting?.url).toBe('https://auth.openai.com/oauth/authorize?x=1'));

    // 取消登录：发 account/login/cancel
    await flows!.facade.cancelLogin(st);
    expect(rpcMsgs.some((m) => m.method === 'account/login/cancel' && m.params?.loginId === 'rpc-1')).toBe(true);
    await flows!.wait(st, 'failed');

    // 再次登录并完成
    const st2 = await begin({ method: 'chatgpt' });
    await new Promise((r) => setTimeout(r, 20));
    writeChatgptAuth(lastHome, 'oauth@example.com', 'ws-oauth', 'plus');
    lastProc.emitOut(JSON.stringify({ method: 'account/login/completed', params: { loginId: 'rpc-1', success: true, error: null } }) + '\n');
    await new Promise((r) => setTimeout(r, 30));
    await flows!.wait(st2, 'done');

    // 1455 端口占用
    const st3 = await begin({ method: 'chatgpt' });
    await new Promise((r) => setTimeout(r, 20));
    lastProc.emitOut(JSON.stringify({ method: 'account/login/completed', params: { loginId: 'rpc-1', success: false, error: 'bind 127.0.0.1:1455 EADDRINUSE' } }) + '\n');
    await new Promise((r) => setTimeout(r, 20));
    expect((await flows!.wait(st3, 'failed')).error).toContain('1455');
  });

  it('apiKey 登录：key 只进 stdin，不进命令行与状态；相同密钥可重复添加', async () => {
    let capturedArgs: string[] = [];
    let procRef = makeFakeProc();
    let lastHome = '';
    const { acc, store } = setup({
      spawnLogin: (_exe, args, env) => {
        capturedArgs = args;
        lastHome = env.CODEX_HOME!;
        procRef = makeFakeProc();
        return procRef.proc;
      },
    });
    const secret = 'sk-proj-myverysecretkey1234567890';
    const st = await begin({ method: 'apiKey', apiKey: secret, label: 'API 号' });
    expect(capturedArgs.join(' ')).not.toContain(secret);
    expect(procRef.getStdin()).toContain(secret);
    writeApiKeyAuth(lastHome, secret);
    procRef.close(0);
    await new Promise((r) => setTimeout(r, 20));
    await flows!.wait(st, 'done');
    expect(JSON.stringify(store.state.codexAccounts)).not.toContain(secret);

    // 相同 API Key 独立登记
    const st2 = await begin({ method: 'apiKey', apiKey: secret });
    writeApiKeyAuth(lastHome, secret);
    procRef.close(0);
    await new Promise((r) => setTimeout(r, 20));
    expect(await flows!.wait(st2, 'done')).toMatchObject({ authClass: 'api' });
  });

  it('重登原子替换 auth.json（保留 sessions 等文件），并在前后调用 resetAccount', async () => {
    let procRef = makeFakeProc();
    let lastHome = '';
    const resetAccount = vi.fn();
    const { acc, store, root } = setup({
      resetAccount,
      spawnLogin: (_exe, _args, env) => {
        lastHome = env.CODEX_HOME!;
        procRef = makeFakeProc();
        return procRef.proc;
      },
    });
    const existingDir = path.join(root, 'aaaa1111');
    writeChatgptAuth(existingDir, 'old@example.com', 'ws-1', 'plus');
    fs.writeFileSync(path.join(existingDir, 'sessions.txt'), 'keep-me');
    const key = { family: 'codex', id: 'aaaa1111' } as const;
    store.accountDb.write([{ op: 'add', family: 'codex', account: {
      id: key.id, label: '旧号', dir: existingDir, createdAt: 1,
      identityHash: computeCodexIdentityHash(readAuthJsonMeta(existingDir)!)!,
    } }]);
    const generation = store.accountDb.get(key)!.generation;

    const st = await begin({ method: 'deviceAuth', accountId: 'aaaa1111' });
    expect(acc.isLoggingIn(key.id)).toBe(true);
    expect(purge.accountUseCount(store.accountDb, key, 'operation')).toBe(1);
    await expect(acc.remove(key.id, { force: true })).rejects.toMatchObject({ status: 409 });
    writeChatgptAuth(lastHome, 'old@example.com', 'ws-1', 'pro');
    procRef.close(0);
    expect((await flows!.wait(st, 'done')).accountId).toBe(key.id);
    expect(acc.isLoggingIn(key.id)).toBe(false);
    expect(purge.accountUseCount(store.accountDb, key)).toBe(0);
    expect(store.accountDb.get(key)).toMatchObject({ generation: generation + 1, observation: { planType: 'pro' } });
    expect(resetAccount).toHaveBeenCalledTimes(2);
    expect(fs.readFileSync(path.join(existingDir, 'sessions.txt'), 'utf8')).toBe('keep-me');
    expect(readAuthJsonMeta(existingDir)?.planType).toBe('pro');
  });

  it.each(['停用再启用', '移除', '运行中', '常驻池占用', '取消', '进程报错', 'SQL 失败', '提交前换代', '回滚失败'])('重登换入后%s，原子提交或回滚且迟到事件不能重复提交', async (mode) => {
    const proc = makeFakeProc();
    let temp = '';
    let running = 0;
    let switched = false;
    const key = { family: 'codex', id: 'relogin1' } as const;
    const resetAccount = vi.fn();
    const { acc, root, store } = setup({
      running: () => running, occupied: () => mode === '常驻池占用' && switched, resetAccount,
      spawnLogin: (_exe, _args, env) => { temp = env.CODEX_HOME!; return proc.proc; },
    });
    const db = store.accountDb;
    const dir = path.join(root, key.id);
    writeChatgptAuth(dir, 'before@example.com', 'first');
    const file = path.join(dir, 'auth.json');
    const original = fs.readFileSync(file);
    db.write([{ op: 'add', family: 'codex', account: { id: key.id, dir, label: '', createdAt: 1 } }]);
    const job = await begin({ method: 'deviceAuth', accountId: key.id });
    writeChatgptAuth(temp, 'before@example.com', 'first', 'pro');
    let cancelled: ReturnType<NonNullable<typeof flows>['facade']['cancelLogin']> | undefined;
    let revision = db.revision;
    let locked = false;
    const rename = fs.promises.rename;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dest) => {
      if (mode === '回滚失败' && path.basename(String(src)) === 'old-auth.json') throw new Error('private-failure');
      await rename(src, dest);
      if (dest !== file || switched) return;
      switched = true;
      if (mode === '停用再启用') {
        store.setAccountDisabled('codex', key.id, true);
        store.setAccountDisabled('codex', key.id, false);
      } else if (mode === '移除') {
        db.write([{ op: 'remove', key, at: 100 }]);
      } else if (mode === '运行中') {
        running = 1;
      } else if (mode === '取消') {
        cancelled = flows!.facade.cancelLogin(job);
      } else if (mode === '进程报错') {
        proc.proc.emit('error', new Error('private-failure'));
      }
      locked = acc.isLoggingIn(key.id);
      revision = db.revision;
    });
    const commit = db.write.bind(db);
    const write = vi.spyOn(db, 'write');
    if (mode === 'SQL 失败' || mode === '回滚失败') {
      // 在实际事务末尾触发约束错误，前面的身份及观测写入也必须回滚。
      write.mockImplementationOnce((changes, expected) => commit([
        ...changes, { op: 'invalidate', key: { family: 'codex', id: 'missing1' } },
      ], expected));
    } else if (mode === '提交前换代') {
      write.mockImplementationOnce((changes, expected) => {
        commit([{ op: 'invalidate', key }]);
        revision = db.revision;
        return commit(changes, expected);
      });
    }
    try {
      proc.close(0);
      const result = await flows!.wait(job, mode === '取消' ? 'done' : 'failed');
      proc.proc.emit('close', 0);
      expect(switched).toBe(true);
      expect(locked).toBe(true);
      expect(purge.accountUseCount(db, key)).toBe(0);
      if (mode === '取消') {
        // 已进入原子提交，门面等待提交完成，不在凭据换入中途撤销。
        expect((await cancelled)?.status).toBe('done');
        expect(db.get(key)?.generation).toBe(2);
        expect(readAuthJsonMeta(dir)?.planType).toBe('pro');
        expect(fs.readdirSync(dir).filter(name => name.startsWith('.login-'))).toEqual([]);
        return;
      }
      if (mode === '运行中' || mode === '常驻池占用') expect(resetAccount).toHaveBeenCalledTimes(1);
      if (['SQL 失败', '提交前换代', '回滚失败'].includes(mode)) {
        expect(write).toHaveBeenCalledTimes(1);
        expect(db.get(key)?.generation).toBe(mode === '提交前换代' ? 2 : 1);
      }
      expect(db.revision).toBe(revision);
      expect(db.get(key)?.observation).toBeUndefined();
      const backups = fs.readdirSync(dir).filter(name => name.startsWith('.login-'));
      const error = result.error;
      if (mode === '回滚失败') {
        expect(error).toBe('更新登录失败，无法确认原凭据已完整恢复，请检查账号目录');
        expect(backups).toHaveLength(1);
        expect(fs.readFileSync(path.join(dir, backups[0]!, 'old-auth.json')).equals(original)).toBe(true);
      } else {
        expect(backups).toEqual([]);
        expect(fs.readFileSync(file).equals(original)).toBe(true);
        expect(error).toBe(mode === '进程报错' ? '启动登录进程失败' : '更新登录凭据失败');
      }
      expect(flows!.facade.listLogins()).toEqual([]);
    } finally {
      write.mockRestore();
      spy.mockRestore();
      acc.dispose();
    }
  });

  it('重登开始时拒绝运行和停用，代次已变时换入前拒绝', async () => {
    const proc = makeFakeProc();
    let temp = '';
    let running = 1;
    const spawnLogin = vi.fn((_exe: string, _args: string[], env: NodeJS.ProcessEnv) => {
      temp = env.CODEX_HOME!;
      return proc.proc;
    });
    const { acc, root, store } = setup({ running: () => running, spawnLogin });
    const key = { family: 'codex', id: 'relogin2' } as const;
    const dir = path.join(root, key.id);
    writeChatgptAuth(dir, 'before@example.com', 'first');
    store.accountDb.write([{ op: 'add', family: 'codex', account: { id: key.id, dir, label: '', createdAt: 1 } }]);
    const input = { method: 'deviceAuth', accountId: key.id };
    expect((await flows!.wait(flows!.start(input), 'failed')).error).toContain('任务正在执行');
    running = 0;
    store.setAccountDisabled('codex', key.id, true);
    expect((await flows!.wait(flows!.start(input), 'failed')).error).toContain('停用');
    expect(spawnLogin).not.toHaveBeenCalled();
    store.setAccountDisabled('codex', key.id, false);
    const job = await begin(input);
    writeChatgptAuth(temp, 'before@example.com', 'first', 'pro');
    store.setAccountDisabled('codex', key.id, true);
    store.setAccountDisabled('codex', key.id, false);
    const rename = vi.spyOn(fs.promises, 'rename');
    try {
      proc.close(0);
      await flows!.wait(job, 'failed');
      expect(rename).not.toHaveBeenCalled();
      expect(readAuthJsonMeta(dir)?.email).toBe('before@example.com');
    } finally {
      rename.mockRestore();
      acc.dispose();
    }
  });

  it.each(['关停', '换代', '关闭开关'])('重启登记后%s，绑定时不得恢复旧计划', async mode => {
    const readRateLimits = vi.fn(async () => null);
    const { acc, store, baseHome } = setup({ readRateLimits, setTimer: vi.fn() }, true);
    writeChatgptAuth(baseHome, 'def@example.com', 'ws-def');
    fs.writeFileSync(path.join(baseHome, 'cosyee-reset-probe.json'), JSON.stringify({ enabled: true }));
    try {
      acc.init();
      if (mode === '关停') acc.dispose();
      if (mode === '换代') store.accountDb.write([{ op: 'invalidate', key: { family: 'codex', id: 'default' } }]);
      if (mode === '关闭开关') acc.setResetProbe('default', false);
      const run = vi.fn(async () => false);
      acc.bindQuotaRunner(run);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(run).not.toHaveBeenCalled();
      expect(readRateLimits).not.toHaveBeenCalled();
    } finally { acc.dispose(); }
  });

  it.each(['合并失败', '自己失败', '合并时取消'])('Codex 重置复查：%s', async mode => {
    const readRateLimits = vi.fn(async () => null);
    const { acc, baseHome } = setup({ readRateLimits }, true);
    writeChatgptAuth(baseHome, 'def@example.com', 'ws-def');
    let alive = true;
    let calls = 0;
    acc.bindQuotaRunner(async (_id, _generation, _manual, run) => {
      if (++calls === 1 && mode !== '自己失败') {
        if (mode === '合并时取消') alive = false;
        return false;
      }
      return run(new AbortController().signal);
    });
    try {
      expect(await acc['refreshQuotaNow']('default', false, undefined, () => alive)).toBeNull();
      expect(calls).toBe(mode === '合并失败' ? 2 : 1);
      expect(readRateLimits).toHaveBeenCalledTimes(mode === '合并时取消' ? 0 : 1);
    } finally { acc.dispose(); }
  });

  function bindService(acc: CodexAccounts) {
    const db = store.accountDb;
    const scheduler = new Scheduler();
    const source = { isLoggingIn: () => false, supportsSnapshotRefresh: () => false, refreshSnapshot: async () => false };
    const service = new AccountService({ db, scheduler, running: () => 0, occupied: () => false, broadcast: () => {},
      families: () => new AccountSnapshotIndex(db.snapshot()).snapshot().families,
      sources: { claude: { isLoggingIn: () => false, currentUsageGeneration: () => undefined, observeStatus: async () => false }, agy: source, codex: acc, pi: source, codebuddy: source, dsh: source },
      usage: async () => null, record: vi.fn(), balance: async () => null, cleanupKiro: async () => 'retry' });
    return { service, scheduler };
  }

  it.each(['仅推送', '旧完整后推送', '仅登录检查'])('回拨越过%s：单调限流且完整结果可入库', async mode => {
    const limits = (usedPercent: number) => ({ rateLimits: { limitId: 'codex', primary: { usedPercent } } });
    const readRateLimits = vi.fn(async () => limits(43));
    const readAccount = vi.fn(async () => ({ account: { type: 'chatgpt' as const, email: 'def@example.com', planType: 'plus' }, requiresOpenaiAuth: true }));
    const { acc, baseHome, advance, store } = setup({ readRateLimits, readAccount }, true);
    writeChatgptAuth(baseHome, 'def@example.com', 'ws-def');
    const { service, scheduler } = bindService(acc);
    const key = { family: 'codex', id: 'default' } as const;
    const list = async () => { acc.list(); await acc.waitForProbes(); await new Promise<void>(r => setImmediate(r)); };
    if (mode === '旧完整后推送') await list();
    readRateLimits.mockClear();
    readAccount.mockClear();
    const at = advance(600_000);
    if (mode === '仅登录检查') await acc.observeLocalLogin(key.id, 1, new AbortController().signal);
    else acc.noteRateLimits(key.id, limits(11));
    advance(-300_000);
    const tick = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      await list(); await list();
      tick.mockReturnValue(59_999);
      await list();
      expect(readRateLimits).not.toHaveBeenCalled();
      expect(readAccount).not.toHaveBeenCalled();
      tick.mockReturnValue(60_000);
      await list(); await list();
      expect(readRateLimits).toHaveBeenCalledOnce();
      const quota = store.accountDb.get(key)?.observation?.quota;
      expect(quota?.fullAt).toBeGreaterThan(at);
      expect(quota?.value).toMatchObject({ groups: [{ primary: { usedPercent: 43 } }] });
      tick.mockReturnValue(120_000);
      await list();
      expect(readRateLimits).toHaveBeenCalledTimes(2);
    } finally { tick.mockRestore(); acc.dispose(); service.stop(); await scheduler.shutdown(); }
  });

  it('取消最后一人后立即重试不复用中止中的底层查询', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const readRateLimits = vi.fn(async () => { await gate; return { rateLimits: { primary: { usedPercent: 42 } } }; });
    const { acc, baseHome } = setup({ readRateLimits }, true);
    writeChatgptAuth(baseHome, 'def@example.com', 'ws-def');
    const { service, scheduler } = bindService(acc);
    const caller = new AbortController();
    try {
      const first = acc['refreshQuotaNow']('default', true, caller.signal);
      expect(readRateLimits).toHaveBeenCalledOnce();
      caller.abort();
      const next = acc['refreshQuotaNow']('default', true);
      await expect(first).rejects.toMatchObject({ name: 'AbortError' });
      await new Promise<void>(r => setImmediate(r));
      release();
      expect(await next).toMatchObject({ groups: [{ primary: { usedPercent: 42 } }] });
      expect(readRateLimits).toHaveBeenCalledTimes(2);
    } finally { release(); acc.dispose(); service.stop(); await scheduler.shutdown(); }
  });

  it('恢复计划写库失败不阻断服务和其他账号，失败账号自动重试', async () => {
    const timers: (() => void)[] = [];
    const readRateLimits = vi.fn(async () => ({ rateLimits: { primary: { usedPercent: 42 } } }));
    const { acc, baseHome, store, root } = setup({ readRateLimits, setTimer: fn => timers.push(fn), clearTimer: () => {},
      runTest: async () => ({ ok: true, model: 'mock', ms: 1 }) }, true);
    const dir = path.join(root, 'extra001');
    writeChatgptAuth(baseHome, 'def@example.com', 'ws-def');
    writeChatgptAuth(dir, 'extra@example.com', 'ws-extra');
    const db = store.accountDb;
    db.write([{ op: 'add', family: 'codex', directoryPlace: 'host', account: { id: 'extra001', dir, label: '', createdAt: 1 } }]);
    for (const home of [baseHome, dir]) fs.writeFileSync(path.join(home, 'cosyee-reset-probe.json'), JSON.stringify({ enabled: true }));
    acc.init();
    const write = db.write.bind(db);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const spy = vi.spyOn(db, 'write').mockImplementation((changes, ...rest) => {
      if (changes.some(c => c.op === 'observe' && c.key.id === 'default' && c.value.resetProbe)) throw Error('private-detail');
      return write(changes, ...rest);
    });
    try {
      const { service, scheduler } = bindService(acc);
      try {
        expect(warn).toHaveBeenCalled();
        expect(JSON.stringify(warn.mock.calls)).not.toContain('private-detail');
        expect(db.get({ family: 'codex', id: 'extra001' })?.observation?.resetProbe?.enabled).toBe(true);
        spy.mockRestore();
        timers[0]();
        expect(db.get({ family: 'codex', id: 'default' })?.observation?.resetProbe?.enabled).toBe(true);
        await acc.waitForProbes();
      } finally { service.stop(); await scheduler.shutdown(); }
    } finally { spy.mockRestore(); warn.mockRestore(); acc.dispose(); }
  });

  it('重启恢复等服务绑定后只执行一次完整回读', async () => {
    const readRateLimits = vi.fn(async () => ({ rateLimits: { limitId: 'codex', primary: { usedPercent: 23 } } }));
    const { acc, store, baseHome } = setup({ readRateLimits, setTimer: vi.fn() }, true);
    writeChatgptAuth(baseHome, 'def@example.com', 'ws-def');
    fs.writeFileSync(path.join(baseHome, 'cosyee-reset-probe.json'), JSON.stringify({ enabled: true }));
    const enabled = vi.spyOn(acc['resetProbe'], 'setEnabled');
    acc.init();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(enabled).not.toHaveBeenCalled();
    expect(readRateLimits).not.toHaveBeenCalled();
    const { service, scheduler } = bindService(acc);
    try {
      await vi.waitFor(() => expect(acc['observedQuota']('default'))
        .toMatchObject({ groups: [{ primary: { usedPercent: 23 } }] }));
      expect(readRateLimits).toHaveBeenCalledOnce();
      expect(enabled).toHaveBeenCalledOnce();
    } finally { acc.dispose(); service.stop(); await scheduler.shutdown(); }
  });

  it('回拨未追平时按单调时间恢复，不因列表重入多发', async () => {
    const readRateLimits = vi.fn(async () => ({ rateLimits: { limitId: 'codex', primary: { usedPercent: 15 } } }));
    const { acc, advance, baseHome } = setup({ readRateLimits });
    writeChatgptAuth(baseHome, 'def@example.com', 'ws-def');
    const list = async () => { acc.list(); await acc.waitForProbes(); };
    await list();
    advance(-3600_000);
    const tick = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      await list();
      tick.mockReturnValue(59_999);
      await list();
      expect(readRateLimits).toHaveBeenCalledOnce();
      tick.mockReturnValue(60_000);
      await list();
      await list();
      expect(readRateLimits).toHaveBeenCalledTimes(2);
    } finally { tick.mockRestore(); }
  });

  it.each(['成功', '失败', '失败后推送', '回拨'])('完整查询边界：%s', async mode => {
    const limits = { rateLimits: { limitId: 'codex', primary: { usedPercent: 12 } } };
    const failed = mode.startsWith('失败');
    const readRateLimits = vi.fn(async () => failed ? null : limits);
    const { acc, advance, baseHome } = setup({ readRateLimits });
    writeChatgptAuth(baseHome, 'def@example.com', 'ws-def');
    const list = async () => { acc.list(); await acc.waitForProbes(); };
    await list();
    const delta = mode === '回拨' ? -1000 : 1;
    advance(delta);
    if (mode === '失败后推送') acc.noteRateLimits('default', limits);
    await list();
    expect(readRateLimits).toHaveBeenCalledOnce();
    advance((failed ? 30_000 : 60_000) - delta - 1);
    await list();
    expect(readRateLimits).toHaveBeenCalledOnce();
    advance(1);
    await list();
    expect(readRateLimits).toHaveBeenCalledTimes(2);
  });

  it('探测缓存 TTL（成功 30min、失败 60s、完整额度 60s）与 noteRateLimits', async () => {
    let accountCalls = 0;
    let limitCalls = 0;
    const { acc, baseHome, advance } = setup({
      readAccount: async () => {
        accountCalls++;
        return { account: { type: 'chatgpt', email: 'def@example.com', planType: 'plus' }, requiresOpenaiAuth: true };
      },
      readRateLimits: async () => {
        limitCalls++;
        return { rateLimits: { limitId: 'codex', primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1760000000 }, planType: 'plus' } };
      },
    });
    writeChatgptAuth(baseHome, 'def@example.com', 'ws-def', 'plus');

    acc.list();
    await acc.waitForProbes();
    expect(accountCalls).toBe(1);
    expect(limitCalls).toBe(1);

    // 30 秒内再次 list：命中缓存
    advance(30_000);
    acc.list();
    await acc.waitForProbes();
    expect(accountCalls).toBe(1);
    expect(limitCalls).toBe(1);

    // 超过 60 秒：只刷额度，不重查 account/read
    advance(70_000);
    acc.list();
    await acc.waitForProbes();
    expect(accountCalls).toBe(1);
    expect(limitCalls).toBe(2);

    // 同刻首个观测保留，列表直接读下一次较新的推送。
    acc.noteRateLimits('default', { rateLimits: { limitId: 'codex', primary: { usedPercent: 60 } } });
    expect(acc['observedQuota']('default')?.groups[0]?.primary?.usedPercent).toBe(12);
    advance(1);
    acc.noteRateLimits('default', { rateLimits: { limitId: 'codex', primary: { usedPercent: 55, windowDurationMins: 300, resetsAt: 1760000000 } } });
    expect(acc['observedQuota']('default')?.groups[0]?.primary?.usedPercent).toBe(55);

    // 缓存新鲜时：list({ refresh: true }) 强制重新探测账号与额度
    advance(1_000);
    acc.list({ refresh: true });
    await acc.waitForProbes();
    expect(accountCalls).toBe(2);
    expect(limitCalls).toBe(3);

    // list({ probe: false }) 即使缓存过期也不触发探测
    advance(40 * 60_000);
    acc.list({ probe: false });
    await acc.waitForProbes();
    expect(accountCalls).toBe(2);
    expect(limitCalls).toBe(3);
  });

  it('额度推送只更新带到的窗口，不推进完整采集时间；完整查询才推进', async () => {
    const { acc, store, baseHome, advance } = setup();
    const db = store.accountDb;
    const key = { family: 'codex', id: 'default' } as const;
    writeChatgptAuth(baseHome, 'def@example.com', 'ws-def', 'plus');
    await acc.observeLocalLogin(key.id, 1, new AbortController().signal);
    const { generation } = db.get(key)!;
    const quota = () => db.get(key)!.observation!.quota;
    const limits = (usedPercent: number) => ({ rateLimits: { limitId: 'codex', primary: { usedPercent } } });
    advance(10);
    acc.noteRateLimits(key.id, limits(10), generation);
    expect(quota().status).toBe('ok');
    expect(quota().fullAt).toBeUndefined();
    const queriedAt = quota().fetchedAt! + 5;
    advance(10);
    acc.noteRateLimits(key.id, limits(20), generation, queriedAt);
    expect(quota().fullAt).toBe(queriedAt);
    advance(200_000);
    acc.noteRateLimits(key.id, limits(30), generation);
    expect(quota().fetchedAt).toBeGreaterThan(queriedAt);
    expect(quota().fullAt).toBe(queriedAt);
  });

  it('额度推送不延长列表后台补采的有效期，只收到过推送时照样要查一次', async () => {
    let limitCalls = 0;
    const limits = (usedPercent: number) => ({ rateLimits: { limitId: 'codex', primary: { usedPercent } } });
    const { acc, baseHome, advance } = setup({
      readAccount: async () => ({ account: { type: 'chatgpt', email: 'def@example.com', planType: 'plus' }, requiresOpenaiAuth: true }),
      readRateLimits: async () => { limitCalls++; return limits(20); },
    });
    writeChatgptAuth(baseHome, 'def@example.com', 'ws-def', 'plus');
    acc.noteRateLimits('default', limits(10));
    advance(10);
    acc.list();
    await acc.waitForProbes();
    expect(limitCalls).toBe(1);
    advance(55_000);
    acc.noteRateLimits('default', limits(30));
    acc.list();
    await acc.waitForProbes();
    expect(limitCalls).toBe(1);
    advance(15_000);
    acc.list();
    await acc.waitForProbes();
    expect(limitCalls).toBe(2);
  });

  it('loggedIn 触发默认账号探测时只查登录态，不顺带查额度', async () => {
    let accountCalls = 0;
    let limitCalls = 0;
    const { acc, baseHome } = setup({
      readAccount: async () => {
        accountCalls++;
        return { account: { type: 'chatgpt', email: 'def@example.com', planType: 'plus' }, requiresOpenaiAuth: true };
      },
      readRateLimits: async () => {
        limitCalls++;
        return { rateLimits: { limitId: 'codex', primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1760000000 }, planType: 'plus' } };
      },
    });
    writeChatgptAuth(baseHome, 'def@example.com', 'ws-def', 'plus');

    acc.loggedIn('default');
    await acc.waitForProbes();
    expect(accountCalls).toBe(1);
    expect(limitCalls).toBe(0);
  });

  it('账号引用与登录状态区分账号不存在、未登录、凭据状态未知', () => {
    const { acc, baseHome } = setup({ resolveCodex: () => null });
    expect(acc.accountFor('missing')).toBeNull();
    expect(acc.loggedIn('missing')).toBeNull();
    expect(acc.loggedIn('default')).toBe(false);
    fs.writeFileSync(path.join(baseHome, 'auth.json'), '{}');
    expect(acc.loggedIn('default')).toBe('unknown');
  });

  it('默认账号用账号根目录下的 default，不碰 ~/.codex；未登录也不被当孤儿清理；重登写进该目录', async () => {
    let procRef = makeFakeProc();
    let lastHome = '';
    const { acc, root, advance } = setup({
      baseHome: undefined,
      spawnLogin: (_exe, _args, env) => {
        lastHome = env.CODEX_HOME!;
        procRef = makeFakeProc();
        return procRef.proc;
      },
    });
    const defaultHome = path.join(root, 'default');
    expect(acc.active()).toEqual({ id: 'default', dir: defaultHome });
    expect(acc.accountFor('default')).toEqual({ id: 'default', dir: defaultHome });
    expect(acc.loggedIn('default')).toBe(false);
    // 无 auth 文件时不插入占位默认行
    expect(acc.list().list).toEqual([]);

    fs.mkdirSync(defaultHome, { recursive: true });
    advance(Date.now() - 1_700_000_000_000 + 2 * 60 * 60_000);
    acc.init();
    await new Promise((r) => setTimeout(r, 30));
    expect(fs.existsSync(defaultHome)).toBe(true);

    // 默认目录还不存在时登录：先建目录和最小配置，再放入凭据
    fs.rmSync(defaultHome, { recursive: true, force: true });
    const st = await begin({ method: 'deviceAuth', accountId: 'default' });
    expect(lastHome).not.toBe(defaultHome);
    writeChatgptAuth(lastHome, 'main@example.com', 'ws-main');
    procRef.close(0);
    expect((await flows!.wait(st, 'done')).accountId).toBe('default');
    expect(readAuthJsonMeta(defaultHome)?.email).toBe('main@example.com');
    expect(fs.existsSync(path.join(defaultHome, 'config.toml'))).toBe(true);
    expect(acc.loggedIn('default')).toBe(true);
  });

  it.each(['同号', '换号', '隐藏后换号', 'API Key', '无效凭据'])('默认重登 %s：身份和登录同批提交，补种不再换代', async mode => {
    const proc = makeFakeProc();
    let home = '';
    const { acc, store, baseHome, advance } = setup({
      spawnLogin: (_exe, _args, env) => { home = env.CODEX_HOME!; return proc.proc; },
    });
    const db = store.accountDb;
    const key = { family: 'codex', id: 'default' } as const;
    const signal = new AbortController().signal;
    writeChatgptAuth(baseHome, 'first@example.com', 'ws-first');
    await acc.observeLocalLogin(key.id, 1, signal);
    if (mode === '隐藏后换号') await acc.remove(key.id);
    const before = db.get(key)!;
    const revision = db.revision;
    const at = advance(10);
    if (mode === '隐藏后换号') {
      expect(() => flows!.start({ method: 'deviceAuth', accountId: key.id })).toThrow('账号不存在');
      expect(db.get(key)).toEqual(before);
      expect(db.revision).toBe(revision);
      expect(readAuthJsonMeta(baseHome)?.accountId).toBe('ws-first');
      expect(home).toBe('');
      return;
    }
    const job = mode === 'API Key'
      ? await begin({ method: 'apiKey', accountId: key.id, apiKey: 'synthetic-private-key' })
      : await begin({ method: 'deviceAuth', accountId: key.id });
    await expect(acc.switchTo(key.id)).rejects.toThrow('正在登录');
    if (mode === '无效凭据') fs.writeFileSync(path.join(home, 'auth.json'), '{');
    else if (mode === 'API Key') writeApiKeyAuth(home, 'synthetic-private-key');
    else if (mode === '同号') writeChatgptAuth(home, 'first@example.com', 'ws-first', 'pro');
    else writeChatgptAuth(home, 'second@example.com', 'ws-second', 'pro');
    proc.close(0);
    const rejected = mode === '无效凭据' || mode === '换号';
    const result = await flows!.wait(job, rejected ? 'failed' : 'done');
    if (rejected) {
      if (mode !== '无效凭据') expect(result.error).toBe('登录的不是同一个账号');
      expect(db.revision).toBe(revision);
      expect(db.get(key)).toEqual(before);
      expect(computeCodexIdentityHash(readAuthJsonMeta(baseHome)!) === before.identityHash).toBe(true);
      acc.dispose();
      return;
    }
    expect(db.revision).toBe(revision + 1);
    const saved = db.get(key)!;
    expect(saved.generation).toBe(before.generation + 1);
    expect(saved.hiddenIdentity).toBeUndefined();
    expect(saved.identityHash === computeCodexIdentityHash(readAuthJsonMeta(baseHome)!)).toBe(true);
    expect(saved.identityHash === before.identityHash).toBe(mode === '同号');
    expect(saved.observation?.login.lastLoginAt).toBe(at);
    const checkedAt = advance(10);
    await acc.observeLocalLogin(key.id, saved.generation, signal);
    expect(db.get(key)).toMatchObject({
      generation: saved.generation,
      observation: { planType: mode === 'API Key' ? null : 'pro', login: { status: 'loggedIn', checkedAt, lastLoginAt: at } },
    });
    expect(JSON.stringify(db.get(key)?.observation)).not.toMatch(/ws-first|ws-second|synthetic|secret-|loginId|keyHint|[a-f0-9]{64}/);
    acc.dispose();
  });

  it.each(['首次登记', '可见换号', '隐藏换号'])('显式切回默认账号 %s：校验原址身份，切换与观测只换一代', async mode => {
    const { acc, store, root, baseHome, advance } = setup();
    const db = store.accountDb;
    const key = { family: 'codex', id: 'default' } as const;
    const signal = new AbortController().signal;
    const limits = { rateLimits: { limitId: 'codex', primary: { usedPercent: 45 } } };
    if (mode !== '首次登记') {
      writeChatgptAuth(baseHome, 'old@example.com', 'ws-old');
      await acc.observeLocalLogin(key.id, 1, signal);
      advance(10);
      acc.noteRateLimits(key.id, limits, db.get(key)!.generation);
      expect(db.get(key)?.observation?.quota.status).toBe('ok');
      if (mode === '隐藏换号') await acc.remove(key.id);
    }
    db.write([
      { op: 'add', family: 'codex', account: { id: 'other123', dir: path.join(root, 'other123'), label: '', createdAt: 1 } },
      { op: 'active', family: 'codex', id: 'other123' },
    ]);
    const before = db.get(key)!;
    const revision = db.revision;
    if (mode === '隐藏换号') await expect(acc.switchTo(key.id)).rejects.toThrow('账号不存在');
    for (const invalid of ['{', '{"auth_mode":"chatgpt"}']) {
      fs.writeFileSync(path.join(baseHome, 'auth.json'), invalid);
      await expect(acc.switchTo(key.id)).rejects.toThrow('还没有登录');
    }
    expect(db.revision).toBe(revision);
    expect(db.get(key)).toEqual(before);
    writeChatgptAuth(baseHome, 'new@example.com', 'ws-new');
    advance(10);
    await acc.switchTo(key.id);
    expect(db.revision).toBe(revision + 1);
    const saved = db.get(key)!;
    expect(saved.hiddenIdentity).toBeUndefined();
    expect(saved.identityHash === computeCodexIdentityHash(readAuthJsonMeta(baseHome)!)).toBe(true);
    expect(saved.generation).toBe(before.generation + 1);
    const row = new AccountSnapshotIndex(db.snapshot()).snapshot().rows.find(r => r.family === key.family && r.id === key.id);
    expect(row).toMatchObject({
      active: true, email: 'new@example.com', login: { status: 'loggedIn', lastLoginAt: null }, unifiedQuota: { windows: [] },
    });
    expect(JSON.stringify(row)).not.toMatch(/ws-new|secret-|loginId|keyHint|[a-f0-9]{64}/);
    const checkedAt = advance(10);
    acc.noteRateLimits(key.id, limits, before.generation);
    await acc.observeLocalLogin(key.id, before.generation, signal);
    await acc.switchTo(key.id);
    expect(db.revision).toBe(revision + 1);
    await acc.observeLocalLogin(key.id, saved.generation, signal);
    expect(db.get(key)).toMatchObject({
      generation: saved.generation, observation: { login: { checkedAt, lastLoginAt: null }, quota: { value: null } },
    });
    acc.dispose();
  });

  it('本地登录观测让迁移后无观测的 API Key 默认账号进入快照，不探测、不扫描、不带出凭据', async () => {
    const resolveCodex = vi.fn(() => null);
    const readAccount = vi.fn();
    const readRateLimits = vi.fn();
    const spawnLogin = vi.fn();
    const runTest = vi.fn();
    const { acc, baseHome, store, advance } = setup({ resolveCodex, readAccount, readRateLimits, spawnLogin, runTest });
    const db = store.accountDb;
    const key = { family: 'codex', id: 'default' } as const;
    const signal = new AbortController().signal;
    const visible = () => new AccountSnapshotIndex(db.snapshot()).snapshot().rows.find(
      row => row.family === key.family && row.id === key.id,
    );
    expect(db.get(key)?.observation).toBeUndefined();
    expect(visible()).toBeUndefined();
    writeApiKeyAuth(baseHome, 'synthetic-private-value');
    const list = vi.spyOn(acc, 'list');
    const scan = vi.spyOn(fs, 'readdirSync');
    const snapshot = vi.spyOn(db, 'snapshot');
    try {
      await acc.observeLocalLogin(key.id, 1, signal);
      expect(acc.supportsSnapshotRefresh(key.id)).toBe(false);
      expect(await acc.refreshSnapshot(key.id, 1, signal)).toBe(false);
      for (const spy of [list, scan, snapshot, resolveCodex, readAccount, readRateLimits, spawnLogin, runTest]) {
        expect(spy).not.toHaveBeenCalled();
      }
    } finally {
      snapshot.mockRestore();
      scan.mockRestore();
      list.mockRestore();
    }
    const row = visible();
    expect(db.get(key)?.observation?.quota).toEqual({ status: 'unknown', checkedAt: null, fetchedAt: null, value: null });
    expect(row).toMatchObject({
      authMode: 'apiKey', login: { status: 'loggedIn', lastLoginAt: null },
      quota: { status: 'unavailable', checkedAt: null, fetchedAt: null }, unifiedQuota: { windows: [] },
    });
    expect(db.get(key)?.generation).toBe(2);
    expect(db.get(key)?.identityHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify([row, db.get(key)?.observation])).not.toMatch(/synthetic|private|auth\.json|apiKeyHash|keyHint|loginId|[a-f0-9]{64}/i);
    advance(1);
    fs.unlinkSync(path.join(baseHome, 'auth.json'));
    await acc.observeLocalLogin(key.id, 2, signal);
    expect(db.get(key)?.generation).toBe(3);
    expect(db.get(key)?.identityHash).toBeUndefined();
    expect(db.get(key)?.observation?.login.status).toBe('loggedOut');
    expect(visible()).toBeUndefined();
    acc.dispose();
  });

  it.each(['ChatGPT', 'API Key', '退出'])('本机已有额度后切换为%s，只换一代且旧事件不污染新身份', async mode => {
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const limits = (usedPercent: number) => ({ rateLimits: { limitId: 'codex', primary: { usedPercent } } });
    const readRateLimits = vi.fn(async () => { await gate; return limits(90); });
    const { acc, store, baseHome, advance } = setup({ readRateLimits });
    const key = { family: 'codex', id: 'default' } as const;
    const db = store.accountDb;
    const signal = new AbortController().signal;
    const observe = () => acc.observeLocalLogin(key.id, db.get(key)!.generation, signal);
    writeChatgptAuth(baseHome, 'previous@example.com', 'ws-a', 'plus');
    await observe();
    const first = db.get(key)!;
    advance(10);
    acc.noteRateLimits(key.id, limits(32), first.generation);
    expect(acc['observedQuota'](key.id)?.groups[0]?.primary?.usedPercent).toBe(32);
    advance(10);
    db.write([{ op: 'observe', key, generation: first.generation, value: {
      at: 1_700_000_000_020, login: { status: 'loggedIn', lastLoginAt: 300, expiresAt: 500 }, name: 'previous',
    } }]);
    advance(10);
    const pending = acc.refreshSnapshot(key.id, first.generation, signal);
    expect(readRateLimits).toHaveBeenCalledTimes(1);
    try {
      if (mode === '退出') fs.unlinkSync(path.join(baseHome, 'auth.json'));
      else if (mode === 'API Key') writeApiKeyAuth(baseHome, 'private-new');
      else writeChatgptAuth(baseHome, 'next@example.com', 'ws-b', 'pro');
      advance(10);
      const revision = db.revision;
      await observe();
      expect(db.revision).toBe(revision + 1);
      const next = db.get(key)!;
      expect(next.generation).toBe(first.generation + 1);
      expect(next.identityHash !== first.identityHash).toBe(true);
      expect(next.observation?.login).toMatchObject({
        status: mode === '退出' ? 'loggedOut' : 'loggedIn', lastLoginAt: null, expiresAt: null,
      });
      expect(next.observation?.quota).toMatchObject({ status: 'unknown', value: null, checkedAt: null, fetchedAt: null });
      expect(next.observation?.name).toBeUndefined();
      expect(JSON.stringify(next.observation)).not.toMatch(/previous|private-new|ws-a|ws-b|[a-f0-9]{64}/);
      if (mode === 'ChatGPT') expect(next.observation).toMatchObject({ email: 'next@example.com', planType: 'pro' });
      if (mode === 'API Key') expect(next.observation).toMatchObject({ authMode: 'apiKey', email: null, planType: null });
      expect(acc.supportsSnapshotRefresh(key.id)).toBe(mode === 'ChatGPT');
      resume();
      expect(await pending).toBe(false);
      advance(10);
      acc.noteRateLimits(key.id, limits(77), first.generation);
      expect(db.revision).toBe(revision + 1);
      const entry = acc.list({ probe: false }).list[0];
      if (mode === '退出') expect(entry).toBeUndefined();
      else expect(acc['observedQuota'](key.id)).toBeNull();
      await observe();
      expect(db.get(key)?.generation).toBe(next.generation);
    } finally {
      resume();
      await pending;
      acc.dispose();
    }
  });

  it('本机相同身份复查保留有效额度和真实登录时间，旧时间推送不写数据库与缓存', async () => {
    const { acc, baseHome, store, advance } = setup();
    const db = store.accountDb;
    const key = { family: 'codex', id: 'default' } as const;
    writeChatgptAuth(baseHome, 'same@example.com', 'workspace');
    const signal = new AbortController().signal;
    await acc.observeLocalLogin(key.id, 1, signal);
    const gen = db.get(key)!.generation;
    const limits = (usedPercent: number) => ({ rateLimits: { limitId: 'codex', primary: { usedPercent } } });
    advance(10);
    acc.noteRateLimits(key.id, limits(14), gen);
    const saved = db.get(key)!.observation!.quota;
    expect(saved.status).toBe('ok');
    db.write([{ op: 'observe', key, generation: gen, value: {
      at: 1_700_000_000_020, login: { status: 'loggedIn', lastLoginAt: 100, expiresAt: 101 },
    } }]);
    advance(20);
    await acc.observeLocalLogin(key.id, gen, signal);
    expect(db.get(key)).toMatchObject({
      generation: gen, observation: { quota: saved, login: { status: 'loggedIn', lastLoginAt: 100, expiresAt: 101 } },
    });
    const revision = db.revision;
    acc.noteRateLimits(key.id, limits(44), gen, 1_700_000_000_025);
    expect(db.revision).toBe(revision);
    expect(acc['observedQuota'](key.id)?.groups[0]?.primary?.usedPercent).toBe(14);
    acc.dispose();
  });

  it('本机旧观测无可比身份时不沿用额度，运行期间及读取错误不作废', async () => {
    let running = 1;
    const { acc, store, baseHome } = setup({ running: () => running });
    const db = store.accountDb;
    const key = { family: 'codex', id: 'default' } as const;
    const observe = () => acc.observeLocalLogin(key.id, 1, new AbortController().signal);
    db.write([{ op: 'observe', key, generation: 1, value: {
      at: 100, login: { status: 'loggedIn', lastLoginAt: 80 }, authMode: 'chatgpt',
      quota: parseCodexRateLimits({ rateLimits: { limitId: 'codex', primary: { usedPercent: 23 } } }, 100),
    } }]);
    expect(db.get(key)?.observation?.quota.status).toBe('ok');
    writeApiKeyAuth(baseHome, 'synthetic');
    const revision = db.revision;
    await observe();
    running = 0;
    const read = vi.spyOn(codexStatus, 'readAuthJsonMeta').mockImplementationOnce(() => { throw new Error('private'); });
    try { await observe(); } finally { read.mockRestore(); }
    expect(db.revision).toBe(revision);
    await observe();
    expect(db.revision).toBe(revision + 1);
    expect(db.get(key)).toMatchObject({ generation: 2, observation: {
      authMode: 'apiKey', login: { lastLoginAt: null }, quota: { value: null, checkedAt: null },
    } });
    acc.dispose();
  });

  it('本机 API Key 换为另一把时原子登记新身份，同一把重复观察代次不变', async () => {
    const { acc, store, baseHome, advance } = setup();
    const key = { family: 'codex', id: 'default' } as const;
    const db = store.accountDb;
    const observe = () => acc.observeLocalLogin(key.id, db.get(key)!.generation, new AbortController().signal);
    writeApiKeyAuth(baseHome, 'synthetic-first');
    await observe();
    const first = db.get(key)!;
    advance(1);
    writeApiKeyAuth(baseHome, 'synthetic-second');
    await observe();
    const second = db.get(key)!;
    expect(second.identityHash !== first.identityHash).toBe(true);
    expect(second.identityHash).toMatch(/^[0-9a-f]{64}$/);
    expect(second.generation).toBe(first.generation + 1);
    advance(1);
    await observe();
    expect(db.get(key)?.generation).toBe(second.generation);
    expect(acc.supportsSnapshotRefresh(key.id)).toBe(false);
    acc.dispose();
  });

  it.each([true, false])('非本机短令牌过期，只有已确认同身份才继承时间和额度（匹配 %s）', async matched => {
    const readAccount = vi.fn();
    const readRateLimits = vi.fn();
    const spawnLogin = vi.fn();
    const { acc, store, root, advance } = setup({ readAccount, readRateLimits, spawnLogin });
    const db = store.accountDb;
    const key = { family: 'codex', id: 'local123' } as const;
    const dir = path.join(root, 'original');
    const other = { family: 'agy', id: key.id } as const;
    const signal = new AbortController().signal;
    const identityHash = computeCodexIdentityHash({ email: 'test@example.com', accountId: 'workspace-private' })!;
    const quota = parseCodexRateLimits({ rateLimits: { limitId: 'codex', primary: { usedPercent: 32 } } }, 100);
    db.write([
      { op: 'add', directoryPlace: 'host', family: 'agy', account: { id: key.id, dir: path.join(tmp, 'other'), label: '', createdAt: 1 } },
      { op: 'add', directoryPlace: 'host', family: 'codex', account: { id: key.id, dir, label: '原名', createdAt: 1,
        ...(matched ? { identityHash } : {}) } },
      { op: 'observe', key, generation: 1, value: {
        at: 100, login: { status: 'loggedOut', lastLoginAt: 60, expiresAt: 90 }, quota, planType: 'plus',
      } },
    ]);
    const before = db.get(key)!;
    expect(before.observation?.quota.status).toBe('ok');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'history'), 'keep');
    fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt', tokens: { id_token: fakeJwt({ exp: 1, email: 'test@example.com' }), account_id: 'workspace-private' },
    }));
    await acc.observeLocalLogin(key.id, 1, signal);
    const gen = matched ? 1 : 2;
    expect(db.get(key)?.identityHash === identityHash).toBe(true);
    expect(db.get(key)).toMatchObject({
      generation: gen, label: '原名', observation: {
        authMode: 'chatgpt', email: 'test@example.com',
        login: { status: 'loggedIn', lastLoginAt: matched ? 60 : null, expiresAt: matched ? 90 : null },
      },
    });
    if (matched) {
      expect(db.get(key)?.observation?.planType).toBe('plus');
      expect(db.get(key)?.observation?.quota).toEqual(before.observation?.quota);
    } else {
      expect(db.get(key)?.observation?.planType).toBeUndefined();
      expect(db.get(key)?.observation?.quota.value).toBeNull();
    }
    expect(JSON.stringify(db.get(key)?.observation)).not.toMatch(/workspace-private|id_token|auth\.json/);
    expect(acc.supportsSnapshotRefresh(key.id)).toBe(true);
    const limits = { rateLimits: { limitId: 'codex', primary: { usedPercent: 41 } } };
    advance(1);
    acc.noteRateLimits(key.id, limits, gen);
    const visible = () => new AccountSnapshotIndex(db.snapshot(), { now: () => advance(0) })
      .snapshot().rows.find(r => r.family === key.family && r.id === key.id);
    expect(visible()).toMatchObject({ quota: { status: 'ok' }, unifiedQuota: { windows: [{ usedPercent: 41 }] } });
    const revision = db.revision;
    for (const raw of ['{', '{"auth_mode":"apikey"}', '{"auth_mode":"chatgpt","tokens":{"id_token":"bad"}}']) {
      fs.writeFileSync(path.join(dir, 'auth.json'), raw);
      advance(1);
      await acc.observeLocalLogin(key.id, gen, signal);
      expect(db.revision).toBe(revision);
    }
    advance(1);
    writeApiKeyAuth(dir, 'private-key');
    await acc.observeLocalLogin(key.id, gen, signal);
    expect(db.get(key)?.generation).toBe(gen + 1);
    expect(db.get(key)?.observation).toMatchObject({ authMode: 'apiKey', email: null, planType: null });
    expect(acc.supportsSnapshotRefresh(key.id)).toBe(false);
    expect(db.get(key)?.observation?.quota).toEqual({ status: 'unknown', checkedAt: null, fetchedAt: null, value: null });
    expect(visible()).toMatchObject({
      authMode: 'apiKey', quota: { status: 'unavailable', checkedAt: null, fetchedAt: null }, unifiedQuota: { windows: [] },
    });
    advance(1);
    writeChatgptAuth(dir, 'another@example.com', 'ws-next');
    await acc.observeLocalLogin(key.id, gen + 1, signal);
    expect(db.get(key)?.generation).toBe(gen + 2);
    acc.noteRateLimits(key.id, limits, gen);
    expect(visible()).toMatchObject({ email: 'another@example.com', quota: { status: 'unknown' }, unifiedQuota: { windows: [] } });
    expect(acc['observedQuota'](key.id)).toBeNull();
    advance(1);
    acc.noteRateLimits(key.id, limits, gen + 2);
    expect(visible()?.quota.status).toBe('ok');
    fs.unlinkSync(path.join(dir, 'auth.json'));
    advance(1);
    await acc.observeLocalLogin(key.id, gen + 2, signal);
    expect(db.get(key)).toMatchObject({ generation: gen + 3, observation: {
      login: { status: 'loggedOut', lastLoginAt: null }, quota: { value: null },
    } });
    expect(visible()?.quota.status).toBe('unavailable');
    advance(1);
    await acc.observeLocalLogin(key.id, gen + 3, signal);
    expect(db.get(key)?.generation).toBe(gen + 3);
    expect(db.get(other)?.observation).toBeUndefined();
    expect(fs.readFileSync(path.join(dir, 'history'), 'utf8')).toBe('keep');
    for (const spy of [readAccount, readRateLimits, spawnLogin]) expect(spy).not.toHaveBeenCalled();
    acc.dispose();
  });

  it.each(['空行', '旧观测', '先到推送'])('非本机无登记身份的首次探测：%s', async mode => {
    const limits = (usedPercent: number) => ({ rateLimits: { limitId: 'codex', primary: { usedPercent } } });
    const readRateLimits = vi.fn(async () => limits(19));
    const { acc, store, root, advance } = setup({ readRateLimits });
    const db = store.accountDb;
    const key = { family: 'codex', id: 'legacy01' } as const;
    const dir = path.join(root, key.id);
    writeChatgptAuth(dir, 'current@example.com', 'ws-now');
    db.write([{ op: 'add', family: key.family, directoryPlace: 'host', account: { id: key.id, dir, label: '', createdAt: 1 } }]);
    const note = () => db.write([{ op: 'observe', key, generation: 1, value: {
      at: advance(1), login: { status: 'loggedIn', lastLoginAt: 100 }, email: 'old@example.com',
      quota: parseCodexRateLimits(limits(78), advance(0)),
    } }]);
    if (mode === '旧观测') note();
    advance(1);
    const pending = acc.refreshSnapshot(key.id, 1, new AbortController().signal);
    if (mode === '先到推送') note();
    expect(await pending).toBe(mode === '空行');
    expect(readRateLimits).toHaveBeenCalledTimes(mode === '旧观测' ? 0 : 1);
    expect(purge.accountUseCount(db, key)).toBe(0);
    const saved = db.get(key)!;
    if (mode === '先到推送') {
      expect(saved.generation).toBe(1);
      expect(saved.observation?.quota.value).toMatchObject({ groups: [{ primary: { usedPercent: 78 } }] });
    } else {
      expect(saved.identityHash === computeCodexIdentityHash(readAuthJsonMeta(dir)!)).toBe(true);
      expect(saved.generation).toBe(2);
      expect(saved.observation?.email).toBe('current@example.com');
      expect(saved.observation?.login.lastLoginAt).toBeNull();
      if (mode === '空行') expect(saved.observation?.quota.value).toMatchObject({ groups: [{ primary: { usedPercent: 19 } }] });
      else expect(saved.observation?.quota.value).toBeNull();
    }
    acc.dispose();
  });

  it.each(['换号', '本地观察先提交', '读取失败', '取消', '原账号'])('非本机探测提交前复核凭据与代次：%s', async mode => {
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const limits = (usedPercent: number) => ({ rateLimits: { limitId: 'codex', primary: { usedPercent } } });
    const readRateLimits = vi.fn(async () => { await gate; return limits(81); });
    const { acc, store, root, advance } = setup({ readRateLimits });
    const db = store.accountDb;
    const key = { family: 'codex', id: 'probe001' } as const;
    const dir = path.join(root, key.id);
    const ac = new AbortController();
    writeChatgptAuth(dir, 'first@example.com', 'ws-first');
    const identityHash = computeCodexIdentityHash(readAuthJsonMeta(dir)!)!;
    db.write([{ op: 'add', family: key.family, directoryPlace: 'host', account: { id: key.id, dir, label: '', createdAt: 1, identityHash } }]);
    acc.noteRateLimits(key.id, limits(21), 1);
    const before = db.get(key)!;
    expect(before.observation?.quota.status).toBe('ok');
    advance(10);
    const pending = acc.refreshSnapshot(key.id, 1, ac.signal);
    try {
      expect(readRateLimits).toHaveBeenCalledTimes(1);
      if (mode === '取消') ac.abort();
      if (mode === '读取失败') fs.writeFileSync(path.join(dir, 'auth.json'), '{');
      if (mode === '换号' || mode === '本地观察先提交') writeChatgptAuth(dir, 'second@example.com', 'ws-second');
      if (mode === '本地观察先提交') {
        advance(1);
        await acc.observeLocalLogin(key.id, 1, ac.signal);
      }
      const revision = db.revision;
      resume();
      expect(await pending).toBe(mode === '原账号');
      if (mode === '原账号') {
        expect(db.get(key)).toMatchObject({ generation: 1, observation: { quota: {
          value: { groups: [{ primary: { usedPercent: 81 } }] },
        } } });
      } else {
        expect(db.revision).toBe(revision);
        if (mode !== '本地观察先提交') expect(db.get(key)).toEqual(before);
        if (mode === '换号') {
          advance(1);
          expect(await acc.refreshSnapshot(key.id, 1, ac.signal)).toBe(false);
          expect(readRateLimits).toHaveBeenCalledTimes(1);
        }
        if (mode === '换号' || mode === '本地观察先提交') {
          expect(db.get(key)).toMatchObject({ generation: 2, observation: { email: 'second@example.com', quota: { value: null } } });
          expect(acc['observedQuota'](key.id)).toBeNull();
        }
      }
    } finally {
      resume();
      await pending;
      acc.dispose();
    }
  });

  it('本地登录观测遇到损坏、空凭据、非普通文件或读取异常时不改旧值', async () => {
    const { acc, store, baseHome } = setup();
    const db = store.accountDb;
    const key = { family: 'codex', id: 'default' } as const;
    const observe = () => acc.observeLocalLogin(key.id, 1, new AbortController().signal);
    db.write([{ op: 'observe', key, generation: 1, value: { at: 1, login: { status: 'loggedIn' }, authMode: 'apiKey' } }]);
    const revision = db.revision;
    const file = path.join(baseHome, 'auth.json');
    for (const content of ['{', '{}', '{"auth_mode":"apikey"}', '{"auth_mode":"chatgpt"}']) {
      fs.writeFileSync(file, content);
      await observe();
    }
    fs.unlinkSync(file);
    fs.mkdirSync(file);
    await observe();
    const stat = vi.spyOn(fs.promises, 'lstat').mockRejectedValueOnce(Object.assign(new Error('private'), { code: 'EACCES' }));
    try {
      await observe();
      expect(stat).toHaveBeenCalledTimes(1);
    } finally {
      stat.mockRestore();
    }
    expect(db.revision).toBe(revision);
    expect(db.get(key)?.observation?.login.status).toBe('loggedIn');
    acc.dispose();
  });

  it('本地登录观测保持同身份与无法确认的隐藏状态，确认换号后解除隐藏和新代次登录只提交一次', async () => {
    const { acc, store, baseHome } = setup();
    const db = store.accountDb;
    const key = { family: 'codex', id: 'default' } as const;
    const signal = new AbortController().signal;
    writeApiKeyAuth(baseHome, 'private-original');
    await acc.remove(key.id);
    const hidden = db.get(key)!;
    const revision = db.revision;
    const observe = () => acc.observeLocalLogin(key.id, hidden.generation, signal);
    await observe();
    fs.writeFileSync(path.join(baseHome, 'auth.json'), '{');
    expect(acc.isDefaultVisible()).toBe(false);
    await observe();
    fs.unlinkSync(path.join(baseHome, 'auth.json'));
    await observe();
    expect(db.revision).toBe(revision);
    expect(db.get(key)?.hiddenIdentity).toBeTruthy();
    writeChatgptAuth(baseHome, 'different@example.com', 'workspace');
    await observe();
    expect(db.revision).toBe(revision + 1);
    expect(db.get(key)?.hiddenIdentity).toBeUndefined();
    expect(db.get(key)?.identityHash === computeCodexIdentityHash(readAuthJsonMeta(baseHome)!)).toBe(true);
    expect(db.get(key)).toMatchObject({
      generation: hidden.generation + 1,
      observation: { login: { status: 'loggedIn', lastLoginAt: null }, authMode: 'chatgpt' },
    });
    expect(new AccountSnapshotIndex(db.snapshot()).snapshot().rows.some(r => r.family === key.family && r.id === key.id)).toBe(true);
    acc.dispose();
  });

  it('本地登录观测进入和提交时都拒绝清理占用，不能提前解除隐藏', async () => {
    const { acc, baseHome, store } = setup();
    const db = store.accountDb;
    const key = { family: 'codex', id: 'default' } as const;
    writeApiKeyAuth(baseHome, 'private-before');
    await acc.remove(key.id);
    writeApiKeyAuth(baseHome, 'private-after');
    const hidden = db.get(key)!;
    const revision = db.revision;
    const observe = () => acc.observeLocalLogin(key.id, hidden.generation, new AbortController().signal);
    const read = codexStatus.readAuthJsonMeta;
    const guard = vi.spyOn(purge, 'assertAccountAvailable');
    const block = () => { throw new Error('正在清理'); };
    const metadata = vi.spyOn(codexStatus, 'readAuthJsonMeta').mockImplementationOnce(dir => {
      const meta = read(dir);
      guard.mockImplementation(block);
      return meta;
    });
    try {
      guard.mockImplementationOnce(block);
      await observe();
      expect(metadata).not.toHaveBeenCalled();
      await observe();
      expect(metadata).toHaveBeenCalledTimes(1);
      expect(guard).toHaveBeenLastCalledWith(db, key);
      expect(db.revision).toBe(revision);
      expect(db.get(key)?.hiddenIdentity === hidden.hiddenIdentity).toBe(true);
      expect(db.get(key)?.observation).toBeUndefined();
    } finally {
      metadata.mockRestore();
      guard.mockRestore();
    }
    acc.dispose();
  });

  it.each(['取消', '停用', '停用再启用', '移除', '更新观测', '重登', '关闭'])(
    '本地登录观测期间%s，不写迟到结果', async (mode) => {
      const proc = makeFakeProc();
      const { acc, root, store } = setup({ spawnLogin: () => proc.proc });
      const key = { family: 'codex', id: 'local456' } as const;
      const dir = path.join(root, key.id);
      writeApiKeyAuth(dir, 'private-key');
      const db = store.accountDb;
      db.write([{ op: 'add', directoryPlace: 'host', family: 'codex', account: { id: key.id, dir, label: '', createdAt: 1 } }]);
      const ac = new AbortController();
      const pending = acc.observeLocalLogin(key.id, 1, ac.signal);
      if (mode === '取消') ac.abort();
      if (mode === '停用' || mode === '停用再启用') store.setAccountDisabled('codex', key.id, true);
      if (mode === '停用再启用') store.setAccountDisabled('codex', key.id, false);
      if (mode === '移除') db.write([{ op: 'remove', key, at: 90 }]);
      if (mode === '更新观测') db.write([{ op: 'observe', key, generation: 1, value: {
        at: 1_700_000_000_001, login: { status: 'loggedOut' }, authMode: 'chatgpt',
      } }]);
      if (mode === '重登') await begin({ method: 'deviceAuth', accountId: key.id });
      if (mode === '关闭') acc.dispose();
      const revision = db.revision;
      await pending;
      const stat = vi.spyOn(fs.promises, 'lstat');
      try {
        await acc.observeLocalLogin(key.id, 1, ac.signal);
        await acc.observeLocalLogin('missing1', 1, ac.signal);
        if (mode === '移除' || mode === '停用') {
          await acc.observeLocalLogin(key.id, db.get(key)!.generation, ac.signal);
        }
        expect(stat).not.toHaveBeenCalled();
      } finally {
        stat.mockRestore();
      }
      expect(db.revision).toBe(revision);
      expect(db.get(key)?.observation?.login.status).toBe(mode === '更新观测' ? 'loggedOut' : undefined);
      if (mode === '停用再启用') {
        await acc.observeLocalLogin(key.id, db.get(key)!.generation, ac.signal);
        expect(db.get(key)?.observation?.login.status).toBe('loggedIn');
      }
      acc.dispose();
      proc.close(1);
    },
  );

  it.each([false, true])('非本机凭据变化后拒绝旧窗口混入新身份，有缓存 %s', cached => {
    const { acc, root, store, advance } = setup();
    const db = store.accountDb;
    const key = { family: 'codex', id: 'push0001' } as const;
    const dir = path.join(root, key.id);
    writeChatgptAuth(dir, 'first@example.com', 'ws-first');
    const identityHash = computeCodexIdentityHash(readAuthJsonMeta(dir)!)!;
    const at = advance(0);
    const initial = { rateLimits: { limitId: 'codex', primary: { usedPercent: 25 }, secondary: { usedPercent: 37 } } };
    db.write([{ op: 'add', family: key.family, directoryPlace: 'host', account: { id: key.id, dir, label: '', createdAt: 1, identityHash } }]);
    if (cached) acc.noteRateLimits(key.id, initial, 1);
    else db.write([{ op: 'observe', key, generation: 1, value: {
      at, login: { status: 'loggedIn' }, quota: parseCodexRateLimits(initial, at),
    } }]);
    const before = db.get(key)!;
    expect(before.observation?.quota.status).toBe('ok');
    const revision = db.revision;
    const current = acc.captureAccount(key.id);
    expect(current()).toBe(true);
    const record = vi.spyOn(codexLedger, 'recordCodexRateLimits');
    const update = { rateLimits: { limitId: 'codex', primary: { usedPercent: 65 } } };
    try {
      writeChatgptAuth(dir, 'second@example.com', 'ws-next');
      expect(current()).toBe(false);
      expect(acc.captureAccount(key.id)()).toBe(false);
      for (const change of [
        () => writeChatgptAuth(dir, 'second@example.com', 'ws-next'),
        () => writeApiKeyAuth(dir, 'synthetic'),
        () => fs.writeFileSync(path.join(dir, 'auth.json'), '{'),
        () => fs.unlinkSync(path.join(dir, 'auth.json')),
      ]) {
        change();
        advance(10);
        acc.noteRateLimits(key.id, update, 1);
        expect(db.revision).toBe(revision);
        expect(db.get(key)).toEqual(before);
        expect(record).not.toHaveBeenCalled();
      }
      writeChatgptAuth(dir, 'first@example.com', 'ws-first', 'pro');
      const same = acc.captureAccount(key.id);
      expect(same()).toBe(true);
      const entry = acc.list({ probe: false }).list.find(r => r.id === key.id);
      // 换回原身份后，只要库中仍有同身份观测，重启后也应可见。
      expect(entry).not.toHaveProperty('quota');
      expect(acc['observedQuota'](key.id)?.groups[0]?.primary?.usedPercent).toBe(25);
      advance(10);
      acc.noteRateLimits(key.id, update, 1);
      expect(record).toHaveBeenCalledTimes(1);
      expect(db.get(key)?.observation?.quota.value).toMatchObject({
        groups: [{ primary: { usedPercent: 65 }, secondary: { usedPercent: 37 } }],
      });
      db.write([{ op: 'invalidate', key }]);
      expect(same()).toBe(false);
      acc.noteRateLimits(key.id, initial, 1);
      expect(record).toHaveBeenCalledTimes(1);
    } finally {
      record.mockRestore();
      acc.dispose();
    }
  });

  it('未登记身份的旧行收到首次推送后，同邮箱换工作区不能继承原窗口', () => {
    const { acc, store, root, advance } = setup();
    const key = { family: 'codex', id: 'push0002' } as const;
    const dir = path.join(root, key.id);
    const db = store.accountDb;
    writeChatgptAuth(dir, 'same@example.com', 'first');
    db.write([{ op: 'add', family: key.family, directoryPlace: 'host', account: { id: key.id, dir, label: '', createdAt: 1 } }]);
    const current = acc.captureAccount(key.id);
    acc.noteRateLimits(key.id, { rateLimits: { limitId: 'codex', secondary: { usedPercent: 30 } } });
    expect(current()).toBe(true);
    const before = db.get(key);
    expect(before?.observation?.quota.status).toBe('ok');
    const revision = db.revision;
    advance(1);
    writeChatgptAuth(dir, 'same@example.com', 'second');
    expect(current()).toBe(false);
    acc.noteRateLimits(key.id, { rateLimits: { limitId: 'codex', primary: { usedPercent: 45 } } });
    expect(db.revision).toBe(revision);
    expect(db.get(key)).toEqual(before);
    acc.dispose();
  });

  it.each(['关库', '关停'])('Codex 任务凭据复核只读目标，未知身份不能接手新登录，读异常和%s均安全失效', mode => {
    const { acc, store, baseHome } = setup();
    const id = 'default';
    const unknown = acc.captureAccount(id);
    expect(unknown()).toBe(true);
    writeChatgptAuth(baseHome, 'one@example.com', 'one');
    expect(unknown()).toBe(false);
    const first = acc.captureAccount(id);
    writeChatgptAuth(baseHome, 'ONE@example.com', 'one', 'pro');
    expect(first()).toBe(true);
    const read = vi.spyOn(codexStatus, 'readAuthJsonMeta').mockImplementationOnce(() => { throw new Error('private'); });
    try { expect(first()).toBe(false); } finally { read.mockRestore(); }
    expect(first()).toBe(false);
    const valid = acc.captureAccount(id);
    expect(valid()).toBe(true);
    if (mode === '关库') store.closeAccounts();
    else acc.dispose();
    expect(valid()).toBe(false);
    expect(acc.captureAccount(id)()).toBe(false);
    acc.dispose();
    expect(valid()).toBe(false);
  });

  it('Codex 重置回执按需生成一次，状态同刻单调，跨族同名和实测时间不受影响', async () => {
    let check: (() => void) | undefined;
    const runTest = vi.fn(async () => ({ ok: true, model: 'test', ms: 2 }));
    const { acc, store, root, advance } = setup({
      runTest, setTimer: fn => { check = fn; }, clearTimer: () => { check = undefined; },
    });
    const db = store.accountDb;
    const key = { family: 'codex', id: 'probe101' } as const;
    const other = { family: 'agy', id: key.id } as const;
    const dir = path.join(root, key.id);
    writeChatgptAuth(dir, 'one@example.com', 'first');
    db.write([key, other].map(k => ({ op: 'add', family: k.family, directoryPlace: 'host', account: {
      id: k.id, label: '', dir: k === key ? dir : path.join(tmp, 'other'), createdAt: 1,
    } })));
    const list = vi.spyOn(acc, 'list');
    const snapshot = vi.spyOn(db, 'snapshot');
    const at = advance(0);
    try {
      const receipt = acc.setResetProbe(key.id, false);
      const revision = db.revision;
      acc.setResetProbe(key.id, false);
      expect(db.revision).toBe(revision);
      expect(acc.runResetProbe(key.id).state).toBe('sending');
      const sending = db.get(key)!.observation!;
      expect(sending.resetProbe?.state).toBe('sending');
      const sent = db.revision;
      expect(acc.runResetProbe(key.id).state).toBe('sending');
      expect(db.revision).toBe(sent);
      await vi.waitFor(() => expect(check).toBeTypeOf('function'));
      const checking = db.get(key)!.observation!;
      expect(checking.resetProbe).toMatchObject({ state: 'checking', checks: 0, lastTest: { at } });
      expect(checking.resetProbeAt).toBe(sending.resetProbeAt! + 1);
      expect(checking.lastTest?.at).toBe(at);
      expect(checking.login.checkedAt).toBeNull();
      expect(checking.quota.checkedAt).toBeNull();
      expect(db.get(other)?.observation).toBeUndefined();
      expect(runTest).toHaveBeenCalledTimes(1);
      expect(list).not.toHaveBeenCalled();
      expect(snapshot).not.toHaveBeenCalled();
      expect(JSON.parse(JSON.stringify(receipt)).list[0].id).toBe(key.id);
      expect(receipt.installed).toBe(true);
      expect(list).toHaveBeenCalledTimes(1);
      expect(list).toHaveBeenCalledWith({ probe: false });
    } finally { acc.dispose(); }
  });

  it('Codex 重复开启只评估一次，关闭后迟到的评估不能重新发起计划', async () => {
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const readRateLimits = vi.fn(async () => { await gate; return null; });
    const runTest = vi.fn(async () => ({ ok: true, model: 'test', ms: 1 }));
    const setTimer = vi.fn();
    const { acc, store, baseHome } = setup({ readRateLimits, runTest, setTimer });
    const key = { family: 'codex', id: 'default' } as const;
    writeChatgptAuth(baseHome, 'one@example.com', 'first');
    const db = store.accountDb;
    try {
      acc.setResetProbe(key.id, true);
      const revision = db.revision;
      acc.setResetProbe(key.id, true);
      expect(db.revision).toBe(revision);
      expect(readRateLimits).toHaveBeenCalledTimes(1);
      expect(db.get(key)?.observation?.resetProbe).toMatchObject({ enabled: true, state: 'waiting' });
      acc.setResetProbe(key.id, false);
      const stopped = db.get(key)!.observation!;
      expect(stopped.resetProbe).toMatchObject({ enabled: false, state: 'idle' });
      resume();
      await vi.waitFor(() => expect(purge.accountUseCount(db, key)).toBe(0));
      // 关闭计划不撤销已发出的共享查询；失败只记入额度，不能重启计划。
      expect(db.get(key)?.observation?.resetProbe).toEqual(stopped.resetProbe);
      expect(db.get(key)?.observation?.quota.status).toBe('failed');
      expect(setTimer).not.toHaveBeenCalled();
      expect(runTest).not.toHaveBeenCalled();
    } finally { resume(); acc.dispose(); }
  });

  it('Codex 开关保存失败时不启动计划或发布假状态', () => {
    const readRateLimits = vi.fn(async () => null);
    const { acc, store, baseHome } = setup({ readRateLimits });
    writeChatgptAuth(baseHome, 'one@example.com', 'first');
    fs.mkdirSync(path.join(baseHome, 'cosyee-reset-probe.json'));
    const revision = store.accountDb.revision;
    try {
      expect(() => acc.setResetProbe('default', true)).toThrow(/^无法保存重置探测开关$/);
      expect(store.accountDb.revision).toBe(revision);
      expect(readRateLimits).not.toHaveBeenCalled();
    } finally { acc.dispose(); }
  });

  it.each([false, true])('Codex 重启只读播种清除遗留发送状态，保留磁盘开关 %s，不执行调度', async enabled => {
    const runTest = vi.fn(async () => ({ ok: true, model: 'test', ms: 1 }));
    const readRateLimits = vi.fn(async () => null);
    const setTimer = vi.fn();
    const { acc, store, baseHome, advance } = setup({ runTest, readRateLimits, setTimer });
    const key = { family: 'codex', id: 'default' } as const;
    const db = store.accountDb;
    writeChatgptAuth(baseHome, 'one@example.com', 'first');
    const identityHash = computeCodexIdentityHash(readAuthJsonMeta(baseHome)!)!;
    const at = advance(0);
    db.write([{ op: 'patch', key, patch: { identityHash } }, { op: 'observe', key, generation: 2,
      value: { at, resetProbe: { enabled: !enabled, state: 'sending', window: '5h', nextAt: at + 10 } } }]);
    if (enabled) fs.writeFileSync(path.join(baseHome, 'cosyee-reset-probe.json'), '{"enabled":true}');
    await acc.observeLocalLogin(key.id, 2, new AbortController().signal);
    const saved = db.get(key)!.observation!;
    expect(saved.resetProbe).toEqual({ enabled, state: 'idle', window: '5h' });
    expect(saved.resetProbeAt).toBe(at + 1);
    expect(saved.login.checkedAt).toBe(at);
    advance(10);
    await acc.observeLocalLogin(key.id, 2, new AbortController().signal);
    expect(db.get(key)?.observation?.resetProbeAt).toBe(at + 1);
    expect(setTimer).not.toHaveBeenCalled();
    expect(runTest).not.toHaveBeenCalled();
    expect(readRateLimits).not.toHaveBeenCalled();
    acc.dispose();
  });

  it.each(['停启', '关停'])('Codex 发送中%s，旧任务不可回写或再排检查', async mode => {
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const runTest = vi.fn(async () => { await gate; return { ok: true, model: 'test', ms: 1 }; });
    const setTimer = vi.fn();
    const { acc, root, store } = setup({ runTest, setTimer });
    const key = { family: 'codex', id: 'probe102' } as const;
    const dir = path.join(root, key.id);
    writeChatgptAuth(dir, 'one@example.com', 'first');
    const db = store.accountDb;
    db.write([{ op: 'add', directoryPlace: 'host', family: key.family, account: { id: key.id, label: '', dir, createdAt: 1 } }]);
    try {
      acc.runResetProbe(key.id);
      expect(db.get(key)?.observation?.resetProbe?.state).toBe('sending');
      if (mode === '停启') store.setAccountDisabled('codex', key.id, true);
      else acc.dispose();
      expect(() => acc.runResetProbe(key.id)).toThrow();
      expect(() => acc.setResetProbe(key.id, true)).toThrow();
      if (mode === '停启') store.setAccountDisabled('codex', key.id, false);
      const revision = db.revision;
      resume();
      await vi.waitFor(() => expect(purge.accountUseCount(db, key)).toBe(0));
      expect(db.revision).toBe(revision);
      expect(runTest).toHaveBeenCalledTimes(1);
      expect(setTimer).not.toHaveBeenCalled();
    } finally { resume(); acc.dispose(); }
  });

  it('重置评估与手动测试后补采走同一入口；外部额度更新直接反映在列表', async () => {
    const limits = (usedPercent: number) => ({ rateLimits: { limitId: 'codex', primary: { usedPercent } } });
    const readRateLimits = vi.fn(async () => limits(30));
    const { acc, store, baseHome, advance } = setup({ readRateLimits, setTimer: vi.fn(),
      runTest: async () => ({ ok: true, model: 'test', ms: 1 }) });
    const key = { family: 'codex', id: 'default' } as const;
    writeChatgptAuth(baseHome, 'def@example.com', 'ws-def');
    const calls: boolean[] = [];
    acc.bindQuotaRunner((id, generation, manual, run) => {
      expect(id).toBe(key.id);
      expect(generation).toBe(store.accountDb.get(key)!.generation);
      calls.push(manual);
      return run(new AbortController().signal);
    });
    try {
      acc.setResetProbe(key.id, true);
      await acc.waitForProbes();
      acc.setResetProbe(key.id, false);
      advance(10);
      expect((await acc.testAccount(key.id)).ok).toBe(true);
      expect(calls).toEqual([false, true]);
      expect(readRateLimits).toHaveBeenCalledTimes(2);
      advance(10);
      expect(await acc['refreshQuotaNow'](key.id)).toMatchObject({ groups: [{ primary: { usedPercent: 30 } }] });
      const row = store.accountDb.get(key)!;
      const at = row.observation!.quota.checkedAt! + 1;
      store.accountDb.write([{ op: 'observe', key, generation: row.generation,
        value: { at, quota: parseCodexRateLimits(limits(77), at) } }]);
      expect(acc['observedQuota'](key.id)?.groups[0]?.primary?.usedPercent).toBe(77);
      expect(readRateLimits).toHaveBeenCalledTimes(3);
    } finally { acc.dispose(); }
  });

  it('Codex 重置检测回读额度时本地换号，不提交迟到窗口', async () => {
    let check: (() => void) | undefined;
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const readRateLimits = vi.fn(async () => {
      await gate;
      return { rateLimits: { limitId: 'codex', primary: { usedPercent: 73 } } };
    });
    const { acc, store, baseHome, advance } = setup({
      readRateLimits, runTest: async () => ({ ok: true, model: 'test', ms: 1 }),
      setTimer: fn => { check = fn; }, clearTimer: () => { check = undefined; },
    });
    const key = { family: 'codex', id: 'default' } as const;
    writeChatgptAuth(baseHome, 'first@example.com', 'first');
    const db = store.accountDb;
    try {
      acc.runResetProbe(key.id);
      await vi.waitFor(() => expect(check).toBeTypeOf('function'));
      advance(60_000);
      check!();
      expect(readRateLimits).toHaveBeenCalledTimes(1);
      expect(purge.accountUseCount(db, key, 'collection')).toBe(1);
      const revision = db.revision;
      writeChatgptAuth(baseHome, 'other@example.com', 'other');
      resume();
      await vi.waitFor(() => expect(purge.accountUseCount(db, key)).toBe(0));
      expect(db.revision).toBe(revision);
      expect(db.get(key)?.observation?.quota.value).toBeNull();
      expect(acc['observedQuota'](key.id)).toBeNull();
    } finally {
      resume();
      acc.dispose();
    }
  });

  it('Codex 手工诊断在原代次换人后不写测试结果、额度或缓存', async () => {
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const runTest = vi.fn(async () => {
      await gate;
      return { ok: true, model: 'test', ms: 1, quota: parseCodexRateLimits({
        rateLimits: { limitId: 'codex', primary: { usedPercent: 40 } },
      }, 100) };
    });
    const { acc, store, baseHome } = setup({ runTest });
    const key = { family: 'codex', id: 'default' } as const;
    writeChatgptAuth(baseHome, 'first@example.com', 'old');
    const db = store.accountDb;
    const revision = db.revision;
    const pending = acc.testAccount(key.id);
    writeChatgptAuth(baseHome, 'second@example.com', 'new');
    resume();
    expect(await pending).toMatchObject({ ok: false, error: '测试已失效' });
    expect(runTest).toHaveBeenCalledTimes(1);
    expect(db.revision).toBe(revision);
    expect(db.get(key)?.observation).toBeUndefined();
    expect(acc.list({ probe: false }).list[0]?.lastTest).toBeUndefined();
    expect(purge.accountUseCount(db, key)).toBe(0);
    acc.dispose();
  });

  it('不能从本机联网时：后台不发请求也不记失败，手动测试、重置探测和重新登录报原因，新增账号不受影响', async () => {
    let blocked: string | undefined = '这个账号选了节点';
    const readRateLimits = vi.fn(async (): Promise<unknown> => ({ rateLimits: { limitId: 'codex', primary: { usedPercent: 10 } } }));
    const runTest = vi.fn(async () => ({ ok: true, model: 'test', ms: 1 }));
    const spawnLogin = vi.fn(() => makeFakeProc().proc);
    const gate = (id: string) => id === 'default' || id === 'codex001' ? blocked : undefined;
    const { acc, store, baseHome, root } = setup({ readRateLimits, runTest, spawnLogin, hostBlocked: gate, loginBlocked: gate });
    writeChatgptAuth(baseHome, 'unit@example.com', 'ws');
    const dir = path.join(root, 'codex001');
    writeChatgptAuth(dir, 'two@example.com', 'ws2');
    store.accountDb.write([{ op: 'add', family: 'codex', account: { id: 'codex001', dir, label: '', createdAt: 1 } }]);
    const signal = new AbortController().signal;
    expect(await acc.refreshSnapshot('default', 1, signal)).toBe(false);
    expect(store.accountDb.get({ family: 'codex', id: 'default' })?.observation?.quota.status).not.toBe('failed');
    const denied = { status: 409, message: blocked };
    await expect(acc.testAccount('default')).rejects.toMatchObject(denied);
    expect(() => acc.runResetProbe('default')).toThrow(blocked);
    expect(() => acc.setResetProbe('default', true)).toThrow(blocked);
    expect((await flows!.wait(flows!.start({ method: 'deviceAuth', accountId: 'codex001' }), 'failed')).error).toBe(blocked);
    expect([readRateLimits, runTest, spawnLogin].map(f => f.mock.calls.length)).toEqual([0, 0, 0]);

    await flows!.facade.cancelLogin(await begin({ method: 'deviceAuth' }));
    expect(spawnLogin).toHaveBeenCalledTimes(1);
    blocked = undefined;
    expect(await acc.refreshSnapshot('default', 1, signal)).toBe(true);
    expect(await acc.testAccount('default')).toMatchObject({ ok: true });
    expect(readRateLimits).toHaveBeenCalled();
    acc.dispose();
  });

  it('虚拟机 Codex 账号不受 hostBlocked 与本机未装 CLI 阻断，本机绑节点账号仍拒绝', async () => {
    const readRateLimits = vi.fn(async (): Promise<unknown> => ({ rateLimits: { limitId: 'codex', primary: { usedPercent: 25 } } }));
    const runTest = vi.fn(async () => ({ ok: true, model: 'gpt-5.4-mini', ms: 1, reply: 'OK' }));
    const gate = () => '这个账号在虚拟机里运行，不能从本机联网';
    const { acc, store, baseHome, root } = setup({
      resolveCodex: () => null,
      readRateLimits,
      runTest,
      hostBlocked: gate,
      isVmAccount: (id) => id === 'codex001',
    });
    writeChatgptAuth(baseHome, 'host@example.com', 'ws');
    const dir = path.join(root, 'codex001');
    writeChatgptAuth(dir, 'vm@example.com', 'ws2');
    store.accountDb.write([{ op: 'add', family: 'codex', directoryPlace: 'vm', account: { id: 'codex001', dir, label: '', createdAt: 1 } }]);
    const signal = new AbortController().signal;

    // 本机账号仍被 hostBlocked 拒绝
    expect(acc.supportsSnapshotRefresh('default')).toBe(false);
    expect(await acc.refreshSnapshot('default', 1, signal)).toBe(false);
    await expect(acc.testAccount('default')).rejects.toMatchObject({ status: 409 });

    // 虚拟机账号放行自动采集与连通性测试（即使本机 resolveCodex 返回 null）
    expect(acc.supportsSnapshotRefresh('codex001')).toBe(true);
    expect(await acc.refreshSnapshot('codex001', 1, signal)).toBe(true);
    expect(await acc.testAccount('codex001')).toMatchObject({ ok: true, reply: 'OK' });
    expect(readRateLimits).toHaveBeenCalled();
    expect(runTest).toHaveBeenCalledTimes(1);
    acc.dispose();
  });

  it('单账号刷新合并并发，推送优先于迟到结果，失败保留旧值，停用和取消隔离', async () => {
    const limits = (usedPercent: number) => ({ rateLimits: { limitId: 'codex', primary: { usedPercent } } });
    const readRateLimits = vi.fn(async (): Promise<unknown> => limits(10));
    const { acc, store, root, baseHome, advance } = setup({ readRateLimits });
    const key = { family: 'codex', id: 'default' } as const;
    const apiDir = path.join(root, 'api001');
    writeApiKeyAuth(apiDir, 'sk-test');
    writeChatgptAuth(baseHome, 'unit@example.com', 'ws');
    const db = store.accountDb;
    db.write([{ op: 'add', family: 'codex', account: { id: 'api001', dir: apiDir, label: '', createdAt: 1 } }]);
    const list = vi.spyOn(acc, 'list');
    const ac = new AbortController();
    const refresh = (generation = 1) => acc.refreshSnapshot(key.id, generation, ac.signal);
    expect(acc.supportsSnapshotRefresh('api001')).toBe(false);
    expect(await acc.refreshSnapshot('api001', 1, ac.signal)).toBe(false);
    acc.setLabel('api001', '备用');
    expect(readRateLimits).not.toHaveBeenCalled();
    expect(await Promise.all([refresh(), refresh()])).toEqual([true, true]);
    expect(readRateLimits).toHaveBeenCalledTimes(1);
    expect(db.get(key)?.observation?.quota.status).toBe('ok');
    advance(10);
    const pending = refresh();
    advance(10);
    acc.noteRateLimits(key.id, limits(70));
    expect(await pending).toBe(false);
    advance(10);
    readRateLimits.mockRejectedValueOnce(new Error('https://example.invalid/private?token=secret'));
    expect(await refresh()).toBe(false);
    const before = db.get(key)?.observation;
    expect(before?.quota).toMatchObject({ status: 'failed', value: { groups: [{ primary: { usedPercent: 70 } }] } });
    expect(JSON.stringify(before)).not.toMatch(/secret|private|access_token|auth\.json/);
    advance(10);
    const late = refresh();
    db.write([{ op: 'patch', key, patch: { disabled: true } }]);
    expect(await late).toBe(false);
    expect(acc.supportsSnapshotRefresh(key.id)).toBe(false);
    db.write([{ op: 'patch', key, patch: { disabled: false } }]);
    expect(await refresh()).toBe(false);
    const cancelled = refresh(db.get(key)!.generation);
    ac.abort();
    expect(await cancelled).toBe(false);
    expect(db.get(key)?.observation).toEqual(before);
    expect(list).not.toHaveBeenCalled();
    acc.dispose();
  });

  it('跨连接操作占用与常驻池都阻止移除、去重和重登，其他族同名不受影响', async () => {
    const key = { family: 'codex', id: 'abcd1001' } as const;
    let occupied = true;
    const stopAccount = vi.fn(() => true);
    const spawnLogin = vi.fn(() => makeFakeProc().proc);
    const { acc, store, root, baseHome } = setup({ occupied: id => occupied && id === key.id, stopAccount, spawnLogin });
    const db = store.accountDb;
    const dir = path.join(root, key.id);
    writeChatgptAuth(baseHome, 'same@example.com', 'same');
    writeChatgptAuth(dir, 'same@example.com', 'same');
    db.write([
      { op: 'add', family: 'codex', directoryPlace: 'host', account: { id: key.id, label: '', dir, createdAt: 1 } },
      { op: 'add', family: 'agy', account: { id: key.id, label: '', dir: path.join(tmp, 'other', key.id), createdAt: 1 } },
    ]);
    const peer = new StateStore(path.join(tmp, 'state.json'), { defaultDirs: { codex: baseHome } });
    const other = purge.acquireAccountUse(peer.accountDb, { family: 'agy', id: key.id });
    const check = async () => {
      await expect(acc.remove(key.id, { force: true })).rejects.toMatchObject({ status: 409 });
      expect((await flows!.wait(flows!.start({ method: 'deviceAuth', accountId: key.id }), 'failed')).error).toMatch(/正在执行/);
      expect(await acc.dedupe()).toEqual({ removed: 0, skipped: 1 });
      expect(db.get(key)?.removedAt).toBeNull();
      expect(stopAccount).not.toHaveBeenCalled();
      expect(spawnLogin).not.toHaveBeenCalled();
    };
    try {
      expect(other).toBeTruthy();
      await check();
      occupied = false;
      const use = purge.acquireAccountUse(peer.accountDb, key);
      try {
        expect(purge.accountUseCount(db, key, 'operation')).toBe(1);
        await check();
      } finally { use?.release(); }
      expect(await acc.dedupe()).toEqual({ removed: 1, skipped: 0 });
      expect(db.get(key)?.removedAt).toBeTypeOf('number');
      expect(db.get({ family: 'agy', id: key.id })?.removedAt).toBeNull();
    } finally {
      other?.release();
      peer.closeAccounts();
      acc.dispose();
    }
  });

  it.each([false, true])('连通性测试期间跨经理保护，不建旧 CodexPool，停用状态 %s', async disabled => {
    const key = { family: 'codex', id: 'abcd1003' } as const;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const runTest = vi.fn(async () => {
      await gate;
      return { ok: true, model: 'gpt-5.4-mini', ms: 1, reply: 'OK' };
    });
    const { acc, root, store } = setup({ runTest });
    const db = store.accountDb;
    const dir = path.join(root, key.id);
    writeApiKeyAuth(dir, 'synthetic');
    db.write([{ op: 'add', family: 'codex', directoryPlace: 'host', account: { id: key.id, dir, label: '', createdAt: 1 } }]);
    if (disabled) store.setAccountDisabled('codex', key.id, true);
    const peer = new CodexAccounts({ store, resolveCodex: () => null, baseHome: () => path.join(tmp, 'default-codex') });
    try {
      const test = acc.testAccount(key.id);
      expect(purge.accountUseCount(db, key, 'operation')).toBe(1);
      if (disabled) {
        expect(purge.acquireAccountUse(db, key, 'collection')).toBeNull();
        await expect(peer.remove(key.id, { force: true })).rejects.toMatchObject({ status: 409 });
      }
      release();
      expect((await test).ok).toBe(true);
      expect(runTest).toHaveBeenCalledTimes(1);
      expect(purge.accountUseCount(db, key)).toBe(0);
      await peer.remove(key.id);
      expect(db.get(key)?.removedAt).toBeTypeOf('number');
    } finally {
      release();
      peer.dispose();
      acc.dispose();
    }
  });

  it('采集合并仅占用一次，取消可软移除，底层读取返回后才可清理且不写旧代次', async () => {
    const key = { family: 'codex', id: 'abcd1002' } as const;
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const readRateLimits = vi.fn(async () => {
      await gate;
      return { rateLimits: { limitId: 'codex', primary: { usedPercent: 15 } } };
    });
    const { acc, store, root } = setup({ readRateLimits });
    const db = store.accountDb;
    const dir = path.join(root, key.id);
    writeChatgptAuth(dir, 'unit@example.com', 'test');
    db.write([{ op: 'add', family: 'codex', directoryPlace: 'host', account: { id: key.id, dir, label: '', createdAt: 1 } }]);
    const cleanup = purge.createAccountPurge(db, { inspect: () => ({
      running: false, loggingIn: false, shared: false, sourceBound: false, ownsDirectory: true,
      root, protectedDirs: [], external: 'none',
    }) });
    const request = { ...key, confirm: 'purge' };
    const ac = new AbortController();
    const refresh = () => acc.refreshSnapshot(key.id, 1, ac.signal);
    const pending = Promise.all([refresh(), refresh()]);
    try {
      expect(readRateLimits).toHaveBeenCalledTimes(1);
      expect(purge.accountUseCount(db, key, 'collection')).toBe(1);
      ac.abort();
      await acc.remove(key.id);
      const revision = db.revision;
      await expect(cleanup(request)).rejects.toThrow(/占用/);
      expect(fs.existsSync(dir)).toBe(true);
      resume();
      expect(await pending).toEqual([false, false]);
      expect(purge.accountUseCount(db, key)).toBe(0);
      expect(db.revision).toBe(revision);
      await cleanup(request);
      expect(db.hasReservedId(key)).toBe(true);
      expect(await acc.refreshSnapshot(key.id, 1, new AbortController().signal)).toBe(false);
      expect(readRateLimits).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(dir)).toBe(false);
    } finally {
      resume();
      await pending;
      acc.dispose();
    }
  });

  it('remove：运行中 force 也返回 409，默认账号隐藏且换号重现，dedupe 只软移除重复项', async () => {
    let busy = 1;
    const stopped: Array<[string, boolean | undefined]> = [];
    const { acc, store, baseHome, root } = setup({
      running: (id) => (id === 'aaaa1111' ? busy : 0),
      stopAccount: (id, force) => {
        stopped.push([id, force]);
        if (force && id === 'aaaa1111') busy = 0;
        return force || id !== 'aaaa1111' || busy === 0;
      },
    });
    writeChatgptAuth(baseHome, 'dup@example.com', 'ws-dup', 'plus');
    const dir1 = path.join(root, 'aaaa1111');
    const dir2 = path.join(root, 'bbbb2222');
    writeChatgptAuth(dir1, 'dup@example.com', 'ws-dup', 'plus');
    writeChatgptAuth(dir2, 'other@example.com', 'ws-other', 'plus');
    const key = { family: 'codex', id: 'aaaa1111' } as const;
    store.accountDb.write([
      { op: 'add', family: 'codex', directoryPlace: 'host', account: { id: key.id, label: '重复', dir: dir1, createdAt: 1 } },
      { op: 'add', family: 'codex', directoryPlace: 'host', account: { id: 'bbbb2222', label: '独立', dir: dir2, createdAt: 2 } },
      { op: 'delegate', group: 'codex', id: key.id },
    ]);

    await expect(acc.remove('aaaa1111')).rejects.toMatchObject({ status: 409 });

    // aaaa1111 与 default 身份相同被去重隐藏，但正在执行中被 dedupe 跳过
    expect(acc.list().duplicates).toBe(1);
    expect(await acc.dedupe()).toEqual({ removed: 0, skipped: 1 });
    await expect(acc.remove(key.id, { force: true })).rejects.toMatchObject({ status: 409 });
    expect(stopped).toEqual([]);
    busy = 0;
    expect(await acc.dedupe()).toEqual({ removed: 1, skipped: 0 });
    expect(stopped).toEqual([[key.id, undefined]]);
    expect(store.accountDb.get(key)?.removedAt).toBeTypeOf('number');
    expect(store.state.delegateDefaultAccounts.codex).toBeUndefined();
    expect(fs.existsSync(path.join(dir1, 'auth.json'))).toBe(true);
    expect(acc.list().duplicates).toBeUndefined();

    // 移除 default：不删除本机 auth.json，记入 hiddenLocalAccounts，active 回落到 bbbb2222
    const authPath = path.join(baseHome, 'auth.json');
    await acc.remove('default');
    expect(fs.existsSync(authPath)).toBe(true);
    expect(store.getHiddenLocalAccount('codex')).toBeTruthy();
    expect(acc.list().list.map((x) => [x.id, x.active])).toEqual([['bbbb2222', true]]);
    expect(acc.activeId()).toBe('bbbb2222');

    // 同账号刷新 token 不复现；换成另一个本机账号后自动重现
    writeChatgptAuth(baseHome, 'dup@example.com', 'ws-dup', 'plus');
    expect(acc.list().list.map((x) => x.id)).toEqual(['bbbb2222']);
    writeChatgptAuth(baseHome, 'newlocal@example.com', 'ws-new', 'plus');
    expect(acc.list().list.map((x) => x.id)).toEqual(['default', 'bbbb2222']);

    // 没指定当前账号时默认落到本机账号；它被停用后改用下一个可用的。
    store.state.codexAccounts.active = null;
    expect(acc.activeId()).toBe('default');
    store.setAccountDisabled('codex', 'default', true);
    expect(acc.activeId()).toBe('bbbb2222');
  });
});

describe('HTTP 路由与 Manager codex 路线选择', () => {
  it('/api/delegate/models?backend=codex 路由及 Manager routeStatus', async () => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const workspaces = new Workspaces(store);
    const dots = new DotState(store);
    const sessions = testSessions(dots);
    const pins = new Pins(store);
    const trash = new Trash(store, dots, pins);
    const baseHome = path.join(tmp, 'def');
    const root = path.join(tmp, 'accs');
    fs.mkdirSync(baseHome, { recursive: true });
    fs.mkdirSync(root, { recursive: true });
    writeChatgptAuth(baseHome, 'u@example.com', 'ws-1', 'plus');
    const codexAccounts = new CodexAccounts({
      store,
      resolveCodex: () => ({ execPath: 'C:\\codex.exe', rawPath: 'C:\\codex.exe', installKind: 'npm' }),
      baseHome: () => baseHome,
      accountsRoot: () => root,
    });

    let codexAvail = { ok: true } as { ok: boolean; reason?: string };
    const fakeCodexBackend: DelegateBackend = {
      id: 'codex',
      label: 'Codex',
      available: () => codexAvail.ok,
      availability: () => codexAvail,
      accountAvailability: () => codexAvail,
      models: async () => ({
        models: [{ value: 'gpt-5', displayName: 'GPT-5', efforts: ['none', 'low', 'medium', 'high', 'ultra'] }],
        current: { model: 'gpt-5', effort: 'medium' },
        at: 1,
      }),
      run: async () => ({ stopReason: 'end_turn', response: 'ok', sessionId: 's1', toolCalls: 0 }),
    };

    const manager = new Manager({ sessionStore: testSessionStore(),
      dual: testDual(),
      dots,
      sessions,
      pins,
      delegateBackends: { codex: fakeCodexBackend },
      delegateAccounts: () => [{ backend: 'codex', id: 'default', label: '默认账号', group: 'codex' }],
      subagents: {
        get: () => store.state.subagents,
        set: (c) => {
          store.state.subagents = structuredClone(c);
          store.save();
        },
      },
    });

    let port = 0;
    const handler = createHandler({
      port: () => port,
      version: '0.0.0',
      webDist: null,
      workspaces,
      sessions,
      manager,
      delegateModels: async (_cwd, _refresh, backend) => {
        if (backend === 'codex') return fakeCodexBackend.models({ cwd: _cwd });
        throw new Error('not configured');
      },
      store,
      previews: new Previews(),
      pins,
      trash,
      pricing: { table: () => ({ source: 'builtin', fetchedAt: 0, models: [] }) },
    });

    const srv = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    port = (srv.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const models = (await (await fetch(`${base}/api/delegate/models?backend=codex`)).json()) as any;
      expect(models.models[0].efforts).toContain('ultra');

      // 设置 codex 委派路线（含 ultra）
      const postRes = await fetch(`${base}/api/tool-profile`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          apply: 'live',
          patch: { subagents: { delegate: { default: { backend: 'codex', group: 'codex', model: 'gpt-5', effort: 'ultra' } } } },
        }),
      });
      expect(postRes.status).toBe(200);
      const postJson = (await postRes.json()) as any;
      expect('effective' in postJson.state).toBe(false);
      expect(postJson.state.routeStatus?.default?.ok).toBe(true);
      expect(postJson.state.accounts).toEqual([{ backend: 'codex', id: 'default', label: '默认账号', group: 'codex', delegateDefault: true }]);
      expect(postJson.state.defaultAccounts).toEqual({ codex: 'default' });

      // codex 不可用时仍固定委派，routeStatus 报告原因
      codexAvail = { ok: false, reason: 'Codex 账号未登录' };
      const st2 = (await (await fetch(`${base}/api/subagents`)).json()) as any;
      expect('effective' in st2).toBe(false);
      expect('fallbackReason' in st2).toBe(false);
      expect(st2.routeStatus?.default).toMatchObject({ ok: false, reason: 'Codex 账号未登录' });
    } finally {
      codexAccounts.dispose();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('ensureCodexHome 首次生成最小 config.toml，已存在时不覆盖', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-codex-home-'));
    const dir = path.join(root, 'default');
    const file = path.join(dir, 'config.toml');
    ensureCodexHome(dir);
    const settings = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('#'));
    expect(settings).toEqual(['cli_auth_credentials_store = "file"']);
    fs.writeFileSync(file, 'model = "mine"\n');
    ensureCodexHome(dir);
    expect(fs.readFileSync(file, 'utf8')).toBe('model = "mine"\n');
    fs.rmSync(root, { recursive: true, force: true });
  });
});
