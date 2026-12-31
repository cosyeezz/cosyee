// Antigravity（agy）多账号：只管理在 Cosyee 里登录的账号，没有默认账号、不探测登录态。
// 覆盖环境变量/参数隔离、登录/取消/超时/判重/重新登录、令牌文件邮箱、移除与 junction 安全、sanitize 兼容与 HTTP 路由。
// 全部使用假 spawn 与临时目录，绝不运行真实 agy 登录或触碰真实 ~/.gemini / 系统凭据库。
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgyAccounts, extractIdentityHash, findAgyLoginUrl, hashEmail, readTokenEmail } from './accounts/agy.js';
import { agyAccountArgs, agyAccountEnv, agyGeminiDir, agyLoginEnv } from './accounts/agy-env.js';
import { type AgyStatus, fetchAgyStatus, findLsCsrfToken, findLsPort, parseQuota, quotaGroupName } from './accounts/agy-status.js';
import type { AgyQuota } from '@cosyee/shared';
import { accountUseCount, acquireAccountUse, createAccountPurge } from './accounts/account-purge.js';
import * as accountFiles from './accounts/fs.js';
import { isolatedAccountsRoot } from './accounts/isolated.js';
import * as agyLedger from './ledger/collect/agy.js';
import { delegateQuota } from './delegate/quota.js';
import { loginFacade } from './accounts/managerLoginTestHelper.js';
import { sanitize, StateStore } from './workspaces.js';

let tmp: string;
let agyRoot: string;
const saved: Record<string, string | undefined> = {};
const activeHarnesses: Array<{ store: StateStore; accounts: AgyAccounts; facade: ReturnType<typeof loginFacade<'agy'>>['facade'] }> = [];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-agy-acc-'));
  agyRoot = path.join(tmp, 'agy-accounts');
  for (const k of ['COSYEE_HOME', 'COSYEE_AGY_ACCOUNTS_DIR']) saved[k] = process.env[k];
  process.env.COSYEE_HOME = path.join(tmp, 'home');
  process.env.COSYEE_AGY_ACCOUNTS_DIR = agyRoot;
});

afterEach(async () => {
  for (const h of activeHarnesses.splice(0)) {
    await h.facade.dispose();
    h.accounts.dispose();
    await h.accounts.waitCleanups().catch(() => {});
    await h.store.idle().catch(() => {});
    h.store.closeAccounts();
  }
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  expect(path.dirname(tmp)).toBe(path.resolve(os.tmpdir()));
  expect(path.basename(tmp)).toMatch(/^cosyee-agy-acc-/);
  if (path.dirname(tmp) !== os.tmpdir() || !path.basename(tmp).startsWith('cosyee-agy-acc-')) throw new Error('测试目录越界');
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

class FakeLoginProc extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: string | null = null;
  pid: number | undefined = undefined;
  written = '';
  stdinEnded = false;
  killed = false;

  constructor() {
    super();
    this.stdin.on('data', (d: Buffer) => (this.written += d.toString('utf8')));
    this.stdin.on('end', () => { this.stdinEnded = true; });
  }

  exit(code: number) {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.emit('close', code);
  }

  kill() {
    this.killed = true;
    this.exit(1);
    return true;
  }
}

const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 2000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('until 超时');
    await new Promise((r) => setTimeout(r, 5));
  }
}

function makeHarness(opts: {
  agyPath?: string | null;
  running?: Record<string, number>;
  hostBlocked?: (id: string) => string | undefined;
  occupied?: (id: string) => boolean;
  livePids?: (id: string) => number[];
  stopAccount?: (id: string) => boolean;
  loginTimeoutMs?: number;
  probeTimeoutMs?: number;
  liveRetryDelaysMs?: readonly number[];
  now?: () => number;
  probeStatus?: (logDir: string, pid: number | undefined) => Promise<AgyStatus | null>;
  spawnProbe?: (agyPath: string, args: string[], env: NodeJS.ProcessEnv, cwd: string) => ChildProcess;
  runTest?: ConstructorParameters<typeof AgyAccounts>[0]['runTest'];
} = {}) {
  const store = new StateStore(path.join(tmp, 'state.json'));
  const changed = vi.fn();
  const resetAccount = vi.fn();
  const stopAccount = vi.fn(opts.stopAccount ?? (() => true));
  const loginSpawns: { proc: FakeLoginProc; args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const probeSpawns: { proc: FakeLoginProc; args: string[]; env: NodeJS.ProcessEnv; cwd: string }[] = [];
  const accounts = new AgyAccounts({
    store,
    running: (id) => opts.running?.[id] ?? 0,
    occupied: opts.occupied,
    hostBlocked: opts.hostBlocked,
    livePids: opts.livePids,
    stopAccount,
    resetAccount,
    onChanged: changed,
    resolveAgy: () => (opts.agyPath === undefined ? '/fake/agy' : opts.agyPath),
    probeTimeoutMs: opts.probeTimeoutMs,
    liveRetryDelaysMs: opts.liveRetryDelaysMs,
    now: opts.now,
    probeStatus: opts.probeStatus,
    runTest: opts.runTest,
    spawnLogin: (_agyPath, args, env) => {
      const proc = new FakeLoginProc();
      loginSpawns.push({ proc, args, env });
      return proc as unknown as ChildProcess;
    },
    spawnProbe: opts.spawnProbe ?? ((_agyPath, args, env, cwd) => {
      const proc = new FakeLoginProc();
      probeSpawns.push({ proc, args, env, cwd });
      queueMicrotask(() => proc.exit(1));
      return proc as unknown as ChildProcess;
    }),
  });
  const login = loginFacade('agy', accounts, store.accountDb, { loginTimeoutMs: opts.loginTimeoutMs });
  const launch = async (accountId?: string, label?: string) => {
    const count = loginSpawns.length;
    const flow = login.start({ accountId, label });
    await login.wait(flow, 'waiting');
    expect(loginSpawns).toHaveLength(count + 1);
    return flow;
  };
  activeHarnesses.push({ store, accounts, facade: login.facade });
  return { store, accounts, changed, resetAccount, stopAccount, loginSpawns, probeSpawns, ...login, launch };
}

/** 从 --gemini-dir / --app-data-dir 参数解析账号目录 */
function dirFromArgs(args: string[]): string | null {
  const gi = args.indexOf('--gemini-dir');
  const ai = args.indexOf('--app-data-dir');
  if (gi < 0 || ai < 0) return null;
  return path.join(args[gi + 1]!, args[ai + 1]!);
}

/** 与 agy 写出的令牌文件同结构 */
function tokenJson(email: string | null, access = 'secret-token'): string {
  return JSON.stringify({
    token: { access_token: access, token_type: 'Bearer', refresh_token: 'refresh-secret', expiry: '2026-12-01T00:00:00Z' },
    auth_method: 'oauth',
    ...(email ? { id_token_email: email } : {}),
  });
}

/** 完成一次假登录（写令牌文件 + 输出成功邮箱 + 退出码 0），返回登录状态与目录 */
async function completeLogin(
  h: ReturnType<typeof makeHarness>,
  opts: { label?: string; accountId?: string; email?: string; tokenContent?: string; printEmail?: boolean } = {},
) {
  const email = opts.email ?? 'User@Example.COM';
  const login = await h.launch(opts.accountId, opts.label);
  const spawned = h.loginSpawns[h.loginSpawns.length - 1]!;
  spawned.proc.stdout.write(
    'Open this link in a browser to log in with Google:\n\n  https://accounts.google.com/o/oauth2/auth?client_id=test&state=xyz\n\nThen paste the authorization code:\n',
  );
  await until(() => !!h.facade.getLogin(login)?.waiting);
  await h.facade.submitLoginCode(login, '4/test-auth-code-123456');
  const dir = dirFromArgs(spawned.args);
  if (dir) {
    fs.writeFileSync(path.join(dir, 'antigravity-oauth-token'), tokenJson(email.trim(), opts.tokenContent));
    fs.writeFileSync(path.join(dir, 'acp-auth-state.json'), JSON.stringify({ ok: true }));
  }
  if (opts.printEmail !== false) spawned.proc.stdout.write(`Successfully authenticated as ${email}.\n`);
  spawned.proc.exit(0);
  await until(() => {
    const s = h.facade.getLogin(login)?.status;
    return s === 'done' || s === 'failed';
  });
  return { login: h.facade.getLogin(login)!, dir, spawned };
}

/** 通过账号库登记历史账号，兼容视图由 StateStore 同步。 */
function addStored(
  h: ReturnType<typeof makeHarness>,
  id: string,
  createdAt: number,
  o: { identityHash?: string; token?: string | null } = {},
): string {
  const dir = path.join(agyRoot, id);
  fs.mkdirSync(dir, { recursive: true });
  if (o.token !== null) fs.writeFileSync(path.join(dir, 'antigravity-oauth-token'), o.token ?? tokenJson(null));
  h.store.accountDb.write([{ op: 'add', directoryPlace: 'host', family: 'agy', account: {
    id, label: id, dir, createdAt, ...(o.identityHash ? { identityHash: o.identityHash } : {}),
  } }]);
  return dir;
}

/** 在操作前记录凭据，操作后核验墓碑、占用和原始字节，不把凭据输出到断言。 */
function captureRemoval(h: ReturnType<typeof makeHarness>, id: string, dir: string) {
  const key = { family: 'agy', id } as const;
  const db = h.store.accountDb;
  const row = db.get(key)!;
  expect(row.removedAt).toBeNull();
  const files = ['antigravity-oauth-token', 'acp-auth-state.json'].map(name => path.join(dir, name));
  const originals = files.map(file => fs.existsSync(file) ? fs.readFileSync(file) : null);
  expect(originals[0] !== null).toBe(true);
  return () => {
    expect(h.accounts.has(id)).toBe(false);
    expect(db.get(key)).toMatchObject({ ...key, dir, removedAt: expect.any(Number), generation: row.generation + 1 });
    expect(db.hasReservedId(key)).toBe(true);
    expect(db.hasReservedDir(dir)).toBe(true);
    expect(fs.lstatSync(dir).isDirectory()).toBe(true);
    files.forEach((file, i) => {
      const original = originals[i];
      if (original) expect(fs.readFileSync(file).equals(original)).toBe(true);
      else expect(fs.existsSync(file)).toBe(false);
    });
  };
}

const hashOf = (email: string) => extractIdentityHash(`Successfully authenticated as ${email}`)!;

describe('agy-env', () => {
  it('不带目录时不加 FORCE_FILE 与参数；添加账号不改 USERPROFILE/HOME，只加 FORCE_FILE 与 --gemini-dir/--app-data-dir', () => {
    const base = { USERPROFILE: 'C:\\Users\\real', HOME: '/home/real', PATH: '/bin', CLAUDECODE: '1' };
    const defEnv = agyAccountEnv(null, base);
    expect(defEnv.USERPROFILE).toBe('C:\\Users\\real');
    expect(defEnv.HOME).toBe('/home/real');
    expect(defEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();
    expect(defEnv.SSH_CONNECTION).toBeUndefined();
    expect(defEnv.CLAUDECODE).toBeUndefined();
    expect(agyAccountArgs(null)).toEqual([]);

    const dir = path.join(agyRoot, 'abcd1234');
    const accEnv = agyAccountEnv(dir, base);
    expect(accEnv.USERPROFILE).toBe('C:\\Users\\real');
    expect(accEnv.HOME).toBe('/home/real');
    expect(accEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');
    expect(accEnv.SSH_CONNECTION).toBeUndefined();
    expect(agyAccountArgs(dir)).toEqual(['--gemini-dir', path.resolve(agyRoot), '--app-data-dir', 'abcd1234']);

    const accLogin = agyLoginEnv(dir, base);
    expect(accLogin.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');
    expect(accLogin.SSH_CONNECTION).toBe('127.0.0.1 54321 127.0.0.1 22');
    expect(agyGeminiDir(null)).toBe(path.join(os.homedir(), '.gemini'));
    expect(agyGeminiDir(dir)).toBe(path.resolve(agyRoot));
  });

  it('findAgyLoginUrl 与 extractIdentityHash（两种成功文案）', () => {
    expect(findAgyLoginUrl('  https://accounts.google.com/o/oauth2/auth?client_id=1&scope=a\n')).toBe(
      'https://accounts.google.com/o/oauth2/auth?client_id=1&scope=a',
    );
    const h1 = extractIdentityHash('Successfully authenticated as Foo@Bar.COM.');
    const h2 = extractIdentityHash('Successfully authenticated as foo@bar.com');
    const h3 = extractIdentityHash('✓ Authenticated successfully as foo@bar.com');
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).toBe(h2);
    expect(h3).toBe(h1);
    expect(hashEmail('FOO@bar.com')).toBe(h1);
    expect(extractIdentityHash('login cancelled: no authorization code was entered')).toBeNull();
  });

  it('readTokenEmail：只认合法 JSON 里的 id_token_email，其它情况返回 null', () => {
    const dir = path.join(tmp, 'tok');
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'antigravity-oauth-token');
    expect(readTokenEmail(dir)).toBeNull(); // 没有文件
    fs.writeFileSync(f, tokenJson('Me@Example.com'));
    expect(readTokenEmail(dir)).toBe('Me@Example.com');
    fs.writeFileSync(f, 'not json at all!');
    expect(readTokenEmail(dir)).toBeNull();
    fs.writeFileSync(f, tokenJson(null) + ' ');
    expect(readTokenEmail(dir)).toBeNull();
    fs.writeFileSync(f, JSON.stringify({ id_token_email: 'not an email' }));
    expect(readTokenEmail(dir)).toBeNull();
    fs.writeFileSync(f, JSON.stringify({ id_token_email: 'big@example.com', pad: 'x'.repeat(70 * 1024) }));
    expect(readTokenEmail(dir)).toBeNull();
    fs.rmSync(f);
    fs.mkdirSync(f); // 不是普通文件
    expect(readTokenEmail(dir)).toBeNull();
  });
});

describe('AgyAccounts 没有账号时', () => {
  it('列表为空、没有当前账号、未登录', () => {
    const h = makeHarness();
    h.accounts.init();
    expect(h.accounts.list()).toEqual({ installed: true, list: [] });
    expect(h.accounts.activeId()).toBeNull();
    expect(h.accounts.activeAccount()).toBeNull();
    expect(h.accounts.activeLoggedIn()).toBe(false);
    expect(h.accounts.accountFor('default')).toBeNull();
    h.accounts.dispose();
  });

  it('agy 未安装：installed=false、list=[]、句柄 503、流程明确失败', async () => {
    const h = makeHarness({ agyPath: null });
    expect(h.accounts.list()).toEqual({ installed: false, list: [] });
    await expect(h.accounts.beginAccountLogin({ kind: 'agy', mode: 'add', route: { place: 'host' }, flowId: 'missing',
      accountId: 'missing1', dir: agyRoot, signal: new AbortController().signal, onWaiting() {} })).rejects.toMatchObject({ status: 503 });
    expect((await h.wait(h.start(), 'failed')).error).toContain('没有安装');
    h.accounts.dispose();
  });
});

describe('AgyAccounts 登录、判重与重新登录', () => {
  it('登录成功：第一个账号自动成为当前账号；列表显示令牌里的邮箱；state.json 不含邮箱/授权码/令牌、只存哈希', async () => {
    const h = makeHarness();
    const r1 = await completeLogin(h, { email: 'Alice@Example.com' });
    expect(r1.login.status).toBe('done');
    const id1 = r1.login.accountId!;
    expect(id1).toBeTruthy();
    expect(r1.spawned.args).toEqual(['acp', '--login', '--gemini-dir', path.resolve(agyRoot), '--app-data-dir', id1]);
    expect(r1.spawned.env.SSH_CONNECTION).toBeTruthy();
    expect(r1.spawned.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');
    expect(h.accounts.activeId()).toBe(id1);
    expect(h.accounts.activeAccount()).toEqual({ id: id1, dir: r1.dir, label: '' });
    expect(h.accounts.activeLoggedIn()).toBe(true);

    const r2 = await completeLogin(h, { email: 'Bob@Example.com' });
    expect(r2.login.status).toBe('done');
    // 第二个账号不抢当前
    expect(h.accounts.activeId()).toBe(id1);

    const list = h.accounts.list();
    expect(list.installed).toBe(true);
    expect(list.list.map((a) => a.label)).toEqual(['', '']);
    expect(list.list.map((a) => a.email)).toEqual(['Alice@Example.com', 'Bob@Example.com']);
    expect(list.list.map((a) => a.active)).toEqual([true, false]);
    expect(list.list.every((a) => a.loggedIn === true && a.isDefault === false && a.plan === null && !('quota' in a))).toBe(true);

    await h.store.idle();
    const state = fs.readFileSync(path.join(tmp, 'state.json'), 'utf8');
    expect(state).not.toContain('Alice');
    expect(state).not.toContain('alice');
    expect(state).not.toContain('Example.com');
    const serialized = JSON.stringify(list) + state;
    expect(serialized).not.toContain('4/test-auth-code');
    expect(serialized).not.toContain('secret-token');
    expect(serialized).not.toContain('refresh-secret');
    expect(h.store.state.agyAccounts.list[0]!.identityHash).toBe(hashOf('alice@example.com'));
    h.accounts.dispose();
  });

  it('授权码错误退出码 1 -> failed 并给出提示、清理临时目录；submitCode 不可重复提交（409）', async () => {
    const h = makeHarness();
    const login = await h.launch();
    const spawned = h.loginSpawns[0]!;
    const dir = dirFromArgs(spawned.args)!;
    spawned.proc.stdout.write('https://accounts.google.com/o/oauth2/auth?x=1\n');
    await until(() => !!h.facade.getLogin(login)?.waiting);
    await h.facade.submitLoginCode(login, 'bad-code');
    await expect(h.facade.submitLoginCode(login, 'second-code')).rejects.toMatchObject({ code: 'CONFLICT' });

    spawned.proc.stdout.write(`couldn't log in: token exchange failed: oauth2: "invalid_grant" "Malformed auth code."\n`);
    spawned.proc.exit(1);
    expect((await h.wait(login, 'failed')).error).toBe('授权码无效或已过期，请重新登录');
    await until(() => !fs.existsSync(dir));
    h.accounts.dispose();
  });

  it('退出码 0 但没写出令牌：不登记账号；没填授权码给出明确提示', async () => {
    const h = makeHarness();
    // 1) agy 提示没填授权码就退出
    const l1 = await h.launch();
    const s1 = h.loginSpawns[0]!;
    const d1 = dirFromArgs(s1.args)!;
    s1.proc.stdout.write('https://accounts.google.com/o/oauth2/auth?x=1\n');
    await until(() => !!h.facade.getLogin(l1)?.waiting);
    s1.proc.stdout.write('login cancelled: no authorization code was entered\n');
    s1.proc.exit(0);
    expect((await h.wait(l1, 'failed')).error).toBe('没有填写授权码，登录已取消');
    await until(() => !fs.existsSync(d1));

    // 2) 其它原因没有令牌
    const l2 = await h.launch();
    const s2 = h.loginSpawns[1]!;
    s2.proc.exit(0);
    expect((await h.wait(l2, 'failed')).error).toBe('登录没有完成');

    expect(h.store.state.agyAccounts.list).toHaveLength(0);
    expect(h.accounts.activeId()).toBeNull();
    h.accounts.dispose();
  });

  it('取消登录：关闭 stdin，失败并清理未登记目录', async () => {
    const h = makeHarness();
    const login = await h.launch();
    const spawned = h.loginSpawns[0]!;
    const dir = dirFromArgs(spawned.args)!;
    expect(fs.existsSync(dir)).toBe(true);

    const stopping = h.facade.cancelLogin(login);
    expect(spawned.proc.stdin.writableEnded).toBe(true);
    expect(h.facade.getLogin(login)?.stopping).toBe(true);
    spawned.proc.exit(1);
    expect(await stopping).toMatchObject({ status: 'failed', error: '用户已取消登录' });
    await until(() => !fs.existsSync(dir));
    h.accounts.dispose();
  });

  it('登录超时：终止进程、failed 并清理目录', async () => {
    const h = makeHarness({ loginTimeoutMs: 120 });
    const login = await h.launch();
    const spawned = h.loginSpawns[0]!;
    const dir = dirFromArgs(spawned.args)!;
    expect((await h.wait(login, 'failed')).error).toBe('登录超时，已自动取消');
    expect(spawned.proc.killed).toBe(true);
    await until(() => !fs.existsSync(dir));
    h.accounts.dispose();
  });

  it('重新登录不存在的账号 404，accountId 类型不对 400', async () => {
    const h = makeHarness();
    expect(() => h.start({ accountId: 'default' })).toThrow(/不支持本机默认账号目录/);
    expect(() => h.start({ accountId: 'missing1' })).toThrow(expect.objectContaining({ code: 'ACCOUNT_NOT_FOUND' }));
    await expect(h.accounts.beginAccountLogin({ kind: 'agy', mode: 'relogin', route: { place: 'host' }, flowId: 'invalid',
      accountId: 123 as never, dir: agyRoot, signal: new AbortController().signal, onWaiting() {} })).rejects.toMatchObject({ status: 400 });
    expect(h.loginSpawns).toHaveLength(0);
    h.accounts.dispose();
  });

  it('重复账号：相同邮箱（忽略大小写）拒绝添加并清理新目录', async () => {
    const h = makeHarness();
    const r1 = await completeLogin(h, { email: 'dup@example.com' });
    expect(r1.login.status).toBe('done');

    const r2 = await completeLogin(h, { email: '  DUP@EXAMPLE.COM ' });
    expect(r2.login.status).toBe('failed');
    expect(r2.login.error).toBe('这个账号已经添加过了');
    expect(h.store.state.agyAccounts.list).toHaveLength(1);
    await until(() => !fs.existsSync(r2.dir!));
    h.accounts.dispose();
  });

  it('登录输出没有邮箱时用令牌文件里的邮箱算哈希并拦截重复添加', async () => {
    const h = makeHarness();
    const r1 = await completeLogin(h, { email: 'Fallback@Example.com', printEmail: false });
    expect(r1.login.status).toBe('done');
    expect(h.store.state.agyAccounts.list[0]!.identityHash).toBe(hashOf('fallback@example.com'));

    const r2 = await completeLogin(h, { email: 'fallback@example.com', printEmail: false });
    expect(r2.login.status).toBe('failed');
    expect(r2.login.error).toBe('这个账号已经添加过了');
    expect(h.store.state.agyAccounts.list).toHaveLength(1);
    await until(() => !fs.existsSync(r2.dir!));
    h.accounts.dispose();
  });

  it('重新登录：成功只替换令牌与认证状态文件，保留 conversations/ 且更新哈希；失败不破坏原目录', async () => {
    const h = makeHarness();
    const r1 = await completeLogin(h, { email: 'a@example.com', tokenContent: 'old-token' });
    const id = r1.login.accountId!;
    const accDir = r1.dir!;
    const convFile = path.join(accDir, 'conversations', 'c1.json');
    fs.mkdirSync(path.dirname(convFile), { recursive: true });
    fs.writeFileSync(convFile, '{"keep":true}');

    // 添加第二个账号用于测试重复冲突
    await completeLogin(h, { email: 'b@example.com' });

    // 1) 重新登录成另一个已添加的账号 -> 失败且不破坏原目录
    const failDup = await completeLogin(h, { accountId: id, email: 'b@example.com', tokenContent: 'bad-token' });
    expect(failDup.login.status).toBe('failed');
    expect(failDup.login.code).toBe('ACCOUNT_ALREADY_AUTHORIZED');
    expect(fs.readFileSync(path.join(accDir, 'antigravity-oauth-token'), 'utf8')).toBe(tokenJson('a@example.com', 'old-token'));
    expect(fs.readFileSync(convFile, 'utf8')).toBe('{"keep":true}');
    await until(() => !fs.existsSync(failDup.dir!));

    // 2) 未登记的新身份也不能覆盖原账号；同身份轮换令牌才允许提交。
    const key = { family: 'agy', id } as const;
    const generation = h.store.accountDb.get(key)!.generation;
    const mismatch = await completeLogin(h, { accountId: id, email: 'c@example.com' });
    expect(mismatch.login).toMatchObject({ status: 'failed', error: '登录的不是同一个账号' });
    expect(h.store.accountDb.get(key)?.generation).toBe(generation);
    expect(fs.existsSync(mismatch.dir!)).toBe(false);
    const ok = await completeLogin(h, { accountId: id, email: 'a@example.com', tokenContent: 'new-token' });
    expect(ok.login.accountId).toBe(id);
    expect(h.store.accountDb.get(key)?.generation).toBe(generation + 1);
    expect(ok.login.status).toBe('done');
    expect(h.resetAccount).toHaveBeenCalledWith(id);
    expect(fs.readFileSync(path.join(accDir, 'antigravity-oauth-token'), 'utf8')).toBe(tokenJson('a@example.com', 'new-token'));
    expect(fs.readFileSync(convFile, 'utf8')).toBe('{"keep":true}');
    expect(h.store.state.agyAccounts.list.find((x) => x.id === id)!.identityHash).toBe(hashOf('a@example.com'));
    await until(() => !fs.existsSync(ok.dir!));
    h.accounts.dispose();
  });

  it.each(['第二文件失败', 'SQL 失败', '回滚失败', '停用再启用', '移除', '运行中', '常驻池占用', '取消', '超时', '进程报错'])(
    '重登双文件换入期间%s，保护原代次和凭据', async (mode) => {
      const running: Record<string, number> = {};
      let occupied = false;
      const h = makeHarness({ running, occupied: () => occupied, loginTimeoutMs: mode === '超时' ? 200 : undefined });
      const first = await completeLogin(h, { email: 'before@example.com', tokenContent: 'first' });
      const id = first.login.accountId!;
      const dir = first.dir!;
      const db = h.store.accountDb;
      const key = { family: 'agy', id } as const;
      db.write([{ op: 'active', family: 'agy', id: null }]);
      const token = 'antigravity-oauth-token';
      const state = 'acp-auth-state.json';
      fs.writeFileSync(path.join(dir, state), 'original');
      const job = await h.launch(id);
      const committed = mode === '取消' || mode === '超时';
      let cancel: ReturnType<typeof h.facade.cancelLogin> | undefined;
      const generation = db.get(key)!.generation;
      const { proc, args } = h.loginSpawns.at(-1)!;
      const temp = dirFromArgs(args)!;
      fs.writeFileSync(path.join(temp, token), tokenJson('before@example.com'));
      fs.writeFileSync(path.join(temp, state), 'replacement');
      const rename = fs.promises.rename;
      const restored: string[] = [];
      let changed = false;
      let locked = false;
      let rejected = false;
      let revision = db.revision;
      const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dest) => {
        const name = path.basename(String(src));
        if (name === 'new-' + state && mode === '第二文件失败') throw new Error('private-failure');
        if (name.startsWith('old-')) {
          restored.push(name.slice(4));
          if (mode === '回滚失败' && name === 'old-' + token) throw new Error('private-failure');
        }
        await rename(src, dest);
        if (name !== 'new-' + token) return;
        changed = true;
        if (mode === '停用再启用') {
          h.store.setAccountDisabled('agy', id, true);
          h.store.setAccountDisabled('agy', id, false);
        } else if (mode === '移除') {
          db.write([{ op: 'remove', key, at: 100 }]);
        } else if (mode === '运行中') {
          running[id] = 1;
        } else if (mode === '常驻池占用') {
          occupied = true;
        } else if (mode === '取消') {
          cancel = h.facade.cancelLogin(job);
        } else if (mode === '超时') {
          await tick(250);
        } else if (mode === '进程报错') {
          proc.emit('error', new Error('private-failure'));
        }
        locked = h.accounts.isLoggingIn(id);
        try {
          await h.accounts.beginAccountLogin({ kind: 'agy', mode: 'add', route: { place: 'host' }, flowId: 'other',
            accountId: 'other001', dir: temp, signal: new AbortController().signal, onWaiting() {} });
        } catch (e) {
          rejected = (e as { code?: string }).code === 'CONFLICT';
        }
        revision = db.revision;
      });
      const write = vi.spyOn(db, 'write');
      if (mode === 'SQL 失败' || mode === '回滚失败') {
        write.mockImplementationOnce(() => { throw new Error('private-failure'); });
      }
      try {
        proc.exit(0);
        const result = await h.wait(job, committed ? 'done' : 'failed');
        expect(changed).toBe(true);
        expect(locked).toBe(true);
        expect(rejected).toBe(true);
        expect(accountUseCount(db, key)).toBe(0);
        if (committed) {
          if (mode === '取消') expect((await cancel)?.status).toBe('done');
          expect(restored).toEqual([]);
          expect(fs.readFileSync(path.join(dir, state), 'utf8')).toBe('replacement');
          expect(fs.readFileSync(path.join(dir, token), 'utf8')).toBe(tokenJson('before@example.com'));
          expect(db.get(key)?.generation).toBe(generation + 1);
          expect(write).toHaveBeenCalledTimes(1);
          expect(fs.readdirSync(dir).filter(name => name.startsWith('.login-'))).toEqual([]);
          revision = db.revision;
        } else {
          if (mode === '运行中' || mode === '常驻池占用') expect(h.resetAccount).toHaveBeenCalledTimes(1);
          expect(restored).toEqual(mode === '第二文件失败' ? [token] : [state, token]);
          expect(fs.readFileSync(path.join(dir, state), 'utf8')).toBe('original');
          expect(db.revision).toBe(revision);
          const error = result.error;
          expect(error).not.toMatch(/private-failure|[\\/]|@|token|loginId|keyHint/);
          const backups = fs.readdirSync(dir).filter(name => name.startsWith('.login-'));
          if (mode === '回滚失败') {
            expect(error).toContain('无法确认原凭据已完整恢复');
            expect(backups).toHaveLength(1);
            expect(fs.readFileSync(path.join(dir, backups[0]!, 'old-' + token), 'utf8')).toBe(tokenJson('before@example.com', 'first'));
          } else {
            expect(backups).toEqual([]);
            expect(fs.readFileSync(path.join(dir, token), 'utf8')).toBe(tokenJson('before@example.com', 'first'));
          }
          if (mode === 'SQL 失败' || mode === '回滚失败') expect(write).toHaveBeenCalledTimes(1);
        }
        proc.stdout.write('https://accounts.google.com/o/oauth2/auth?late=1\n');
        proc.emit('close', 0);
        expect(h.facade.listLogins()).toEqual([]);
        expect(db.revision).toBe(revision);
      } finally {
        spy.mockRestore();
        write.mockRestore();
      }
    },
  );

  it.each(['取消', '超时'])('重登提交前%s，等进程退出后清暂存且原凭据不变', async mode => {
    const h = makeHarness({ loginTimeoutMs: mode === '超时' ? 300 : undefined });
    const first = await completeLogin(h);
    const id = first.login.accountId!;
    const files = ['antigravity-oauth-token', 'acp-auth-state.json'];
    const read = () => files.map(file => fs.readFileSync(path.join(first.dir!, file)));
    const before = read();
    const revision = h.store.accountDb.revision;
    const flow = await h.launch(id);
    const { proc, args } = h.loginSpawns.at(-1)!;
    const dir = dirFromArgs(args)!;
    for (const file of files) fs.writeFileSync(path.join(dir, file), 'partial');
    const cancel = mode === '取消' ? h.facade.cancelLogin(flow) : undefined;
    await until(() => !!h.facade.getLogin(flow)?.stopping);
    expect(h.accounts.isLoggingIn(id)).toBe(true);
    expect(fs.existsSync(dir)).toBe(true);
    proc.exit(0);
    await cancel;
    expect((await h.wait(flow, 'failed')).error).toBe(mode === '取消' ? '用户已取消登录' : '登录超时，已自动取消');
    expect(fs.existsSync(dir)).toBe(false);
    expect(read()).toEqual(before);
    expect(h.store.accountDb.revision).toBe(revision);
    expect(accountUseCount(h.store.accountDb, { family: 'agy', id })).toBe(0);
  });

  it('重登开始时拒绝运行和停用，停用再启用后旧任务不能开始换入', async () => {
    const running: Record<string, number> = {};
    const h = makeHarness({ running });
    const first = await completeLogin(h, { email: 'before@example.com' });
    const id = first.login.accountId!;
    const db = h.store.accountDb;
    db.write([{ op: 'active', family: 'agy', id: null }]);
    running[id] = 1;
    expect((await h.wait(h.start({ accountId: id }), 'failed')).error).toContain('正在执行');
    running[id] = 0;
    h.store.setAccountDisabled('agy', id, true);
    expect((await h.wait(h.start({ accountId: id }), 'failed')).error).toContain('停用');
    expect(h.loginSpawns).toHaveLength(1);
    h.store.setAccountDisabled('agy', id, false);
    const job = await h.launch(id);
    const { proc, args } = h.loginSpawns.at(-1)!;
    fs.writeFileSync(path.join(dirFromArgs(args)!, 'antigravity-oauth-token'), tokenJson('before@example.com', 'changed'));
    h.store.setAccountDisabled('agy', id, true);
    h.store.setAccountDisabled('agy', id, false);
    const revision = db.revision;
    proc.exit(0);
    await h.wait(job, 'failed');
    expect(h.resetAccount).not.toHaveBeenCalled();
    expect(db.revision).toBe(revision);
    expect(readTokenEmail(first.dir!)).toBe('before@example.com');
  });

  it('仅换入令牌后 SQL 失败，旧认证状态与令牌一起恢复', async () => {
    const h = makeHarness();
    const first = await completeLogin(h, { email: 'before@example.com' });
    const id = first.login.accountId!;
    const state = path.join(first.dir!, 'acp-auth-state.json');
    const original = fs.readFileSync(state);
    const token = path.join(first.dir!, 'antigravity-oauth-token');
    const originalToken = fs.readFileSync(token);
    const job = await h.launch(id);
    const { proc, args } = h.loginSpawns.at(-1)!;
    fs.writeFileSync(path.join(dirFromArgs(args)!, 'antigravity-oauth-token'), tokenJson('before@example.com', 'changed'));
    const db = h.store.accountDb;
    const revision = db.revision;
    let cleared = false;
    const write = vi.spyOn(db, 'write').mockImplementationOnce(() => {
      cleared = !fs.existsSync(state);
      throw new Error('private-failure');
    });
    try {
      proc.exit(0);
      const result = await h.wait(job, 'failed');
      expect(cleared).toBe(true);
      expect(result.error).toBe('更新登录凭据失败');
      expect(db.revision).toBe(revision);
      expect(fs.readFileSync(state).equals(original)).toBe(true);
      expect(fs.readFileSync(token).equals(originalToken)).toBe(true);
      expect(readTokenEmail(first.dir!)).toBe('before@example.com');
    } finally {
      write.mockRestore();
    }
  });

  it('重登未产生认证状态文件时撤下旧状态，取消旧任务的迟到输出不影响新任务', async () => {
    const h = makeHarness();
    const first = await completeLogin(h, { email: 'before@example.com' });
    const id = first.login.accountId!;
    const old = await h.launch(id);
    const late = h.loginSpawns.at(-1)!;
    const stopping = h.facade.cancelLogin(old);
    expect(h.facade.getLogin(old)?.stopping).toBe(true);
    expect(h.accounts.isLoggingIn(id)).toBe(true);
    fs.writeFileSync(path.join(dirFromArgs(late.args)!, 'antigravity-oauth-token'), tokenJson('late@example.com'));
    late.proc.exit(0);
    expect((await stopping).status).toBe('failed');
    const next = await h.launch(id);
    const current = h.loginSpawns.at(-1)!;
    late.proc.emit('close', 0);
    expect(h.facade.listLogins().map(item => item.flowId)).toEqual([next]);
    const replacement = tokenJson('before@example.com', 'changed');
    fs.writeFileSync(path.join(dirFromArgs(current.args)!, 'antigravity-oauth-token'), replacement);
    current.proc.exit(0);
    await h.wait(next, 'done');
    expect(fs.readFileSync(path.join(first.dir!, 'antigravity-oauth-token'), 'utf8')).toBe(replacement);
    expect(readTokenEmail(first.dir!)).toBe('before@example.com');
    expect(fs.existsSync(path.join(first.dir!, 'acp-auth-state.json'))).toBe(false);
    expect(h.store.accountDb.get({ family: 'agy', id })?.generation).toBe(2);
  });

  it('已有账号重新登录：replaceAuthFiles 成功前后各调用一次 resetAccount', async () => {
    const h = makeHarness();
    const r1 = await completeLogin(h, { email: 'reset@example.com', tokenContent: 'old-tok' });
    const id = r1.login.accountId!;
    h.resetAccount.mockClear();

    const r2 = await completeLogin(h, { accountId: id, email: 'reset@example.com', tokenContent: 'new-tok' });
    expect(r2.login.status).toBe('done');
    const callsForId = h.resetAccount.mock.calls.filter(([arg]) => arg === id);
    expect(callsForId).toHaveLength(2);
    h.accounts.dispose();
  });

  it('错误文案不自带「登录失败：」前缀，有无 CLI 末行均返回固定中文原因且不回显私密信息', async () => {
    const h = makeHarness();

    const l1 = await h.launch();
    const s1 = h.loginSpawns[0]!;
    s1.proc.stderr.write('https://example.invalid/private loginId=private keyHint=private token=private\n');
    s1.proc.stdout.write('some unexpected cli error\n');
    s1.proc.exit(1);
    const err1 = (await h.wait(l1, 'failed')).error!;
    expect(err1).toBe('登录进程异常退出');
    expect(err1).not.toMatch(/some unexpected cli error|example\.invalid|private|loginId|keyHint|token/);
    expect(err1).not.toMatch(/^登录失败/);

    const l2 = await h.launch();
    const s2 = h.loginSpawns[1]!;
    s2.proc.exit(1);
    const err2 = (await h.wait(l2, 'failed')).error!;
    expect(err2).toBe('登录进程异常退出');
    expect(err2).not.toMatch(/^登录失败/);
    expect(err2.length).toBeGreaterThan(0);
    h.accounts.dispose();
  });
});

describe('AgyAccounts 切换、移除与启动整理', () => {
  it('switchTo：不存在 404、目录没了 410、没有令牌 400', async () => {
    const h = makeHarness();
    const ok = addStored(h, 'aaaa1111', 1);
    addStored(h, 'bbbb2222', 2, { token: null });
    const gone = addStored(h, 'cccc3333', 3);
    fs.rmSync(gone, { recursive: true, force: true });

    await expect(h.accounts.switchTo('nope0000')).rejects.toMatchObject({ status: 404 });
    await expect(h.accounts.switchTo('cccc3333')).rejects.toMatchObject({ status: 410 });
    await expect(h.accounts.switchTo('bbbb2222')).rejects.toMatchObject({ status: 400, message: '该账号还没有登录' });
    await h.accounts.switchTo('aaaa1111');
    expect(h.accounts.activeAccount()).toMatchObject({ id: 'aaaa1111', dir: ok });
    expect(h.accounts.list().list.find((a) => a.id === 'bbbb2222')!.loggedIn).toBe(false);
    h.accounts.dispose();
  });

  it('停用：list 带 disabled 且不当委派默认，switchTo 拒绝 400，移除时清掉停用记录', async () => {
    const h = makeHarness();
    addStored(h, 'aaaa1111', 1);
    addStored(h, 'bbbb2222', 2);
    h.store.accountDb.write([
      { op: 'active', family: 'agy', id: 'bbbb2222' },
      { op: 'delegate', group: 'agy', id: 'aaaa1111' },
    ]);
    expect(h.store.state.delegateDefaultAccounts.agy).toBe('aaaa1111');
    h.store.setAccountDisabled('agy', 'aaaa1111', true);

    const l = h.accounts.list({ probe: false }).list;
    const a = l.find((x) => x.id === 'aaaa1111')!;
    expect(a.disabled).toBe(true);
    expect(a.delegateDefault).toBeUndefined();
    // 停用清除委派默认指针，显示回落到第一个未停用的账号。
    expect(h.store.state.delegateDefaultAccounts.agy).toBeUndefined();
    expect(l.find((x) => x.id === 'bbbb2222')!.delegateDefault).toBe(true);
    expect(l.find((x) => x.id === 'bbbb2222')!.disabled).toBeUndefined();

    await expect(h.accounts.switchTo('aaaa1111')).rejects.toMatchObject({ status: 400, message: '该账号已停用，先启用再切换' });
    expect(h.store.state.agyAccounts.active).toBe('bbbb2222');

    await h.accounts.remove('aaaa1111');
    expect(h.store.isAccountDisabled('agy', 'aaaa1111')).toBe(false);
    expect(h.store.state.disabledAccounts.agy).toBeUndefined();
    h.accounts.dispose();
  });

  it('init()：当前账号为空或已移除时取第一个可用账号，拒绝写入不存在的 ID', () => {
    const h = makeHarness();
    addStored(h, 'aaaa1111', 1);
    addStored(h, 'bbbb2222', 2);
    const db = h.store.accountDb;
    db.write([{ op: 'active', family: 'agy', id: null }]);
    h.accounts.init();
    expect(h.store.state.agyAccounts.active).toBe('aaaa1111');
    expect(h.accounts.activeId()).toBe('aaaa1111');

    expect(() => db.write([{ op: 'active', family: 'agy', id: 'gone0000' }])).toThrow();
    expect(h.store.state.agyAccounts.active).toBe('aaaa1111');
    db.write([{ op: 'active', family: 'agy', id: 'bbbb2222' }]);
    expect(h.accounts.activeId()).toBe('bbbb2222');
    db.write([{ op: 'remove', key: { family: 'agy', id: 'bbbb2222' }, at: 100 }]);
    expect(h.store.state.agyAccounts.active).toBeNull();
    expect(h.accounts.activeId()).toBe('aaaa1111');
    h.accounts.init();
    expect(h.store.state.agyAccounts.active).toBe('aaaa1111');
    h.accounts.dispose();
  });

  it('init() 清理遗留的超过 1 小时的未登记目录，不碰 1 小时内、已登记目录与 symlink', async () => {
    const now = 10_000_000;
    const h = makeHarness({ now: () => now });
    fs.mkdirSync(agyRoot, { recursive: true });
    const oldOrphan = path.join(agyRoot, 'aaaa1111');
    const freshOrphan = path.join(agyRoot, 'bbbb2222');
    const nonIdDir = path.join(agyRoot, 'not_an_id!');
    const outside = path.join(tmp, 'outside-target');
    fs.mkdirSync(oldOrphan);
    fs.mkdirSync(freshOrphan);
    fs.mkdirSync(nonIdDir);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'safe');
    const linkDir = path.join(agyRoot, 'cccc3333');
    fs.symlinkSync(outside, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    const registered = addStored(h, 'dddd4444', 1);
    // 未登记但有令牌：是别的 state 里的真实账号（例如测试只换了 stateFile），不能删
    const tokened = path.join(agyRoot, 'eeee5555');
    fs.mkdirSync(tokened);
    fs.writeFileSync(path.join(tokened, 'antigravity-oauth-token'), '{}');

    const oldTime = new Date(now - 2 * 60 * 60_000);
    const freshTime = new Date(now - 10 * 60_000);
    fs.utimesSync(oldOrphan, oldTime, oldTime);
    fs.utimesSync(freshOrphan, freshTime, freshTime);
    fs.utimesSync(registered, oldTime, oldTime);
    fs.utimesSync(tokened, oldTime, oldTime);

    h.accounts.init();
    await until(() => !fs.existsSync(oldOrphan));
    expect(fs.existsSync(freshOrphan)).toBe(true);
    expect(fs.existsSync(path.join(tokened, 'antigravity-oauth-token'))).toBe(true);
    expect(fs.existsSync(nonIdDir)).toBe(true);
    expect(fs.existsSync(registered)).toBe(true);
    expect(h.store.accountDb.get({ family: 'agy', id: 'dddd4444' })?.removedAt).toBeNull();
    expect(h.store.state.agyAccounts.active).toBe('dddd4444');
    expect(fs.lstatSync(linkDir).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(outside, 'keep.txt'))).toBe(true);
    h.accounts.dispose();
  });

  it('移除：登录中 / 执行中 409；当前账号移除后切到下一个，保留凭据和 junction/symlink', async () => {
    const running: Record<string, number> = {};
    const h = makeHarness({ running });
    const r = await completeLogin(h, { email: 'rem@example.com' });
    const id = r.login.accountId!;
    const accDir = r.dir!;
    const r2 = await completeLogin(h, { email: 'next@example.com' });
    const id2 = r2.login.accountId!;
    expect(h.accounts.activeId()).toBe(id);

    await expect(h.accounts.remove('nope0000')).rejects.toMatchObject({ status: 404 });

    // 执行中任务 409
    running[id] = 1;
    await expect(h.accounts.remove(id)).rejects.toMatchObject({ status: 409 });
    running[id] = 0;

    // 正在重新登录 409
    const relogin = await h.launch(id);
    expect(accountUseCount(h.store.accountDb, { family: 'agy', id }, 'operation')).toBe(1);
    await expect(h.accounts.remove(id)).rejects.toMatchObject({ status: 409 });
    const stopping = h.facade.cancelLogin(relogin);
    h.loginSpawns[h.loginSpawns.length - 1]!.proc.exit(1);
    await stopping;

    expect(accountUseCount(h.store.accountDb, { family: 'agy', id })).toBe(0);
    // 普通移除不动账号内的链接，也绝不跟进链接触碰目标内容。
    const external = path.join(tmp, 'external-precious');
    fs.mkdirSync(external, { recursive: true });
    fs.writeFileSync(path.join(external, 'secret.txt'), 'do-not-delete');
    fs.symlinkSync(external, path.join(accDir, 'linked-dir'), process.platform === 'win32' ? 'junction' : 'dir');

    const checkFirst = captureRemoval(h, id, accDir);
    const checkSecond = captureRemoval(h, id2, r2.dir!);
    h.changed.mockClear();
    await h.accounts.remove(id);
    expect(h.stopAccount).toHaveBeenCalledWith(id);
    expect(h.changed).toHaveBeenCalledTimes(1);
    checkFirst();
    expect(fs.lstatSync(path.join(accDir, 'linked-dir')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(external, 'secret.txt'), 'utf8')).toBe('do-not-delete');
    expect(h.accounts.activeId()).toBe(id2);
    expect(h.store.state.agyAccounts.active).toBe(id2);

    // 移除最后一个：列表为空、没有当前账号
    await h.accounts.remove(id2);
    checkSecond();
    expect(h.accounts.list().list).toEqual([]);
    expect(h.accounts.activeId()).toBeNull();
    expect(h.store.state.agyAccounts.active).toBeNull();
    h.accounts.dispose();
  });
});

describe('StateStore sanitize 兼容旧 state.json', () => {
  it('旧 state.json 无 agyAccounts 正常加载', async () => {
    const file = path.join(tmp, 'old-state.json');
    fs.writeFileSync(file, JSON.stringify({ workspaces: [], current: null }));
    const store = new StateStore(file);
    try {
      await store.load();
      expect(store.state.agyAccounts).toEqual({ list: [], active: null });
    } finally {
      store.closeAccounts();
    }
  });

  it('清洗过滤非法 id、相对路径、重复目录、无效 active 与非法哈希，严格迁移拒绝丢失原数据', async () => {
    const dir1 = path.join(agyRoot, 'aaaa1111');
    const dir2 = path.join(agyRoot, 'bbbb2222');
    const raw = {
      agyAccounts: {
        active: 'nonexistent',
        list: [
          { id: 'bad/id', label: 'x', dir: dir1, createdAt: 1 },
          { id: 'aaaa1111', label: 'A', dir: 'relative/path', createdAt: 1 },
          { id: 'aaaa1111', label: 'A', dir: dir1, createdAt: 10, identityHash: 'a'.repeat(64) },
          { id: 'cccc3333', label: 'dup-dir', dir: dir1, createdAt: 20 },
          { id: 'bbbb2222', label: 'B', dir: dir2, createdAt: 30, identityHash: 'not-a-hash' },
        ],
      },
    };
    const file = path.join(tmp, 'old-state.json');
    const original = JSON.stringify(raw);
    fs.writeFileSync(file, original);
    const cleaned = sanitize(raw).agyAccounts;
    expect(cleaned.active).toBeNull();
    expect(cleaned.list).toEqual([
      { id: 'aaaa1111', label: 'A', dir: dir1, createdAt: 10, identityHash: 'a'.repeat(64) },
      { id: 'bbbb2222', label: 'B', dir: dir2, createdAt: 30 },
    ]);
    const store = new StateStore(file);
    try {
      await expect(store.load()).rejects.toThrow();
      expect(fs.readFileSync(file, 'utf8') === original).toBe(true);
    } finally {
      store.closeAccounts();
    }
  });

  it('合法旧状态迁移后独立重开，账号、切换和墓碑从 SQLite 恢复', async () => {
    const file = path.join(tmp, 'state.json');
    const first = { id: 'aaaa1111', label: 'A', dir: path.join(agyRoot, 'aaaa1111'), createdAt: 10, identityHash: 'a'.repeat(64) };
    const second = { id: 'bbbb2222', label: 'B', dir: path.join(agyRoot, 'bbbb2222'), createdAt: 30 };
    fs.writeFileSync(file, JSON.stringify({ agyAccounts: { active: first.id, list: [first, second] } }));
    const store = new StateStore(file);
    const key = { family: 'agy', id: first.id } as const;
    try {
      await store.load();
      expect(store.state.agyAccounts).toEqual({ active: first.id, list: [first, second] });
      store.accountDb.write([
        { op: 'active', family: 'agy', id: second.id },
        { op: 'remove', key, at: 50 },
      ]);
      await store.idle();
    } finally {
      store.closeAccounts();
    }
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).not.toHaveProperty('agyAccounts');
    const reopened = new StateStore(file);
    try {
      await reopened.load();
      expect(reopened.state.agyAccounts).toEqual({ active: second.id, list: [second] });
      expect(reopened.accountDb.get(key)).toMatchObject({ ...first, removedAt: 50, generation: 2 });
      expect(reopened.accountDb.hasReservedId(key)).toBe(true);
      expect(reopened.accountDb.hasReservedDir(first.dir)).toBe(true);
    } finally {
      reopened.closeAccounts();
    }
  });
});

describe('历史重复条目', () => {
  it('list() 去重显示（当前 > 最早），没有哈希的按令牌邮箱判断，不静默删目录', async () => {
    const h = makeHarness();
    const dupHash = hashOf('same@example.com');
    addStored(h, 'early001', 200, { identityHash: dupHash });
    const dirLate = addStored(h, 'late0001', 300, { token: tokenJson('Same@Example.com') }); // 旧数据：没有 identityHash
    addStored(h, 'other001', 400, { token: tokenJson('other@example.com') });
    h.accounts.init();

    // 当前是 early001：隐藏 late0001
    expect(h.accounts.list().list.map((x) => x.id)).toEqual(['early001', 'other001']);
    expect(h.accounts.list().duplicates).toBe(1);
    expect(fs.existsSync(dirLate)).toBe(true);
    expect(h.store.state.agyAccounts.list).toHaveLength(3);

    // 切到 late0001 后，当前账号优先显示（隐藏 early001）
    await h.accounts.switchTo('late0001');
    expect(h.accounts.list().list.map((x) => x.id)).toEqual(['late0001', 'other001']);
    expect(h.accounts.list().list.find((x) => x.id === 'late0001')?.active).toBe(true);

    // 隐藏的重复条目仍可显式移除
    await h.accounts.remove('early001');
    expect(h.accounts.list().duplicates).toBeUndefined();
    h.accounts.dispose();
  });

  it('dedupe()：软移除可清理的重复项，跳过登录中 / 有执行中委派任务的，绝不碰保留项', async () => {
    const running: Record<string, number> = {};
    const h = makeHarness({ running });
    expect(h.accounts.list().duplicates).toBeUndefined();
    expect(await h.accounts.dedupe()).toEqual({ removed: 0, skipped: 0 });

    const dupHash = hashOf('same@example.com');
    const dirKeep = addStored(h, 'keep0001', 200, { identityHash: dupHash });
    const dirRm = addStored(h, 'rm000001', 300, { identityHash: dupHash });
    const dirBusy = addStored(h, 'busy0001', 400, { identityHash: dupHash });
    const dirLogin = addStored(h, 'login001', 500, { identityHash: dupHash });
    const checkRm = captureRemoval(h, 'rm000001', dirRm);
    const checkBusy = captureRemoval(h, 'busy0001', dirBusy);
    const checkLogin = captureRemoval(h, 'login001', dirLogin);
    h.accounts.init();
    running['busy0001'] = 1;
    const loginJob = await h.launch('login001');

    const before = h.accounts.list();
    expect(before.list.map((x) => x.id)).toEqual(['keep0001']);
    expect(before.duplicates).toBe(3);

    h.changed.mockClear();
    const r1 = await h.accounts.dedupe();
    expect(r1).toEqual({ removed: 1, skipped: 2 });
    expect(h.changed).toHaveBeenCalledTimes(1);
    checkRm();
    for (const id of ['keep0001', 'busy0001', 'login001']) {
      expect(h.store.accountDb.get({ family: 'agy', id })?.removedAt).toBeNull();
    }
    expect(fs.existsSync(dirKeep)).toBe(true);
    expect(fs.existsSync(dirBusy)).toBe(true);
    expect(fs.existsSync(dirLogin)).toBe(true);

    running['busy0001'] = 0;
    const stopping = h.facade.cancelLogin(loginJob);
    h.loginSpawns[h.loginSpawns.length - 1]!.proc.exit(1);
    await stopping;
    await tick();
    const r2 = await h.accounts.dedupe();
    expect(r2).toEqual({ removed: 2, skipped: 0 });
    checkBusy();
    checkLogin();
    expect(h.store.accountDb.get({ family: 'agy', id: 'keep0001' })?.removedAt).toBeNull();
    expect(h.accounts.list().duplicates).toBeUndefined();
    expect(h.accounts.list().list.map((x) => x.id)).toEqual(['keep0001']);
    expect(fs.existsSync(dirKeep)).toBe(true);
    h.accounts.dispose();
  });
});

describe('agy-status 解析', () => {
  it('findLsPort：只认该 pid 的 acp-server 日志里的 HTTP 端口（不是 HTTPS）', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'log-'));
    fs.writeFileSync(path.join(dir, 'acp-server-20261124_170404-111.log'),
      'I1124 server.go:1308] Language server listening on random port at 53867 for HTTPS (gRPC)\n'
      + 'I1124 server.go:1316] Language server listening on random port at 53868 for HTTP\n');
    fs.writeFileSync(path.join(dir, 'acp-server-20261124_170404-222.log'), 'listening on random port at 1 for HTTP\n');
    expect(findLsPort(dir, 111)).toBe(53868);
    expect(findLsPort(dir, 333)).toBeNull();
    expect(findLsPort(dir, undefined)).toBeNull();
    expect(findLsPort(path.join(dir, 'missing'), 111)).toBeNull();
  });

  it('findLsCsrfToken：校验 daemon/cli_<httpPort>.json 的 pid 与 httpPort，忽略残留旧文件', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'daemon-'));
    fs.writeFileSync(path.join(dir, 'cli_53868.json'), JSON.stringify({
      pid: 111, httpsPort: 53867, httpPort: 53868, lsVersion: '1.6.5', csrfToken: 'csrf-ok', subclientType: 1,
    }));
    fs.writeFileSync(path.join(dir, 'cli_53869.json'), JSON.stringify({
      pid: 111, httpsPort: 53867, httpPort: 99999, csrfToken: 'csrf-bad-port',
    }));
    fs.writeFileSync(path.join(dir, 'cli_53870.json'), JSON.stringify({
      pid: 111, httpPort: 53870, csrfToken: '   ',
    }));
    fs.writeFileSync(path.join(dir, 'cli_53871.json'), '{broken');
    expect(findLsCsrfToken(dir, 53868, 111)).toBe('csrf-ok');
    expect(findLsCsrfToken(dir, 53868, 222)).toBeNull();
    expect(findLsCsrfToken(dir, 53869, 111)).toBeNull();
    expect(findLsCsrfToken(dir, 53870, 111)).toBeNull();
    expect(findLsCsrfToken(dir, 53871, 111)).toBeNull();
    expect(findLsCsrfToken(dir, 53999, 111)).toBeNull();
    expect(findLsCsrfToken(dir, 53868, undefined)).toBeNull();
  });

  it('fetchAgyStatus 与真实 readStatus 链路携带 x-codeium-csrf-token，缺少有效 daemon 文件时不发请求', async () => {
    let requests = 0;
    const srv = http.createServer((req, res) => {
      requests++;
      if (req.headers['x-codeium-csrf-token'] !== 'csrf-live-77') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'unauthenticated', message: 'unauthenticated: missing CSRF token' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url?.endsWith('/GetUserStatus')) {
        res.end(JSON.stringify({ userStatus: { email: 'csrf@example.com' } }));
      } else {
        res.end(JSON.stringify({ response: { groups: [
          { displayName: 'Gemini Models', buckets: [{ window: '5h', remainingFraction: 0.6, resetTime: '2026-12-30T00:00:00Z' }] },
        ] } }));
      }
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    try {
      const port = (srv.address() as { port: number }).port;
      expect(await fetchAgyStatus(port, '', 2000, 100)).toEqual({ email: null, quota: null });
      expect(requests).toBe(0);

      const direct = await fetchAgyStatus(port, 'csrf-live-77', 2000, 100);
      expect(direct.email).toBe('csrf@example.com');
      expect(direct.quota?.groups[0]?.buckets[0]?.percent).toBe(40);
      expect(requests).toBe(2);

      const h = makeHarness({ livePids: () => [77] });
      const dir = addStored(h, 'csrf0001', 1, { token: tokenJson('csrf@example.com') });
      fs.mkdirSync(path.join(dir, 'log'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'daemon'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'log', 'acp-server-20261229_010101-77.log'),
        `Language server listening on random port at ${port} for HTTP\n`);

      // 无 daemon 文件时不发起未鉴权请求
      requests = 0;
      await h.accounts.refreshFromLiveProc('csrf0001', 77);
      expect(requests).toBe(0);

      // 残留旧进程 pid 不匹配时不发起请求
      fs.writeFileSync(path.join(dir, 'daemon', `cli_${port}.json`), JSON.stringify({
        pid: 88, httpPort: port, csrfToken: 'csrf-live-77',
      }));
      await h.accounts.refreshFromLiveProc('csrf0001', 77);
      expect(requests).toBe(0);

      // pid 与 httpPort 匹配后携带 x-codeium-csrf-token 成功读取额度与邮箱
      fs.writeFileSync(path.join(dir, 'daemon', `cli_${port}.json`), JSON.stringify({
        pid: 77, httpsPort: port - 1, httpPort: port, lsVersion: '1.6.5', csrfToken: 'csrf-live-77', subclientType: 1,
      }));
      await h.accounts.refreshFromLiveProc('csrf0001', 77);
      expect(requests).toBe(2);
      const entry = h.accounts.list().list.find((x) => x.id === 'csrf0001');
      expect(entry?.email).toBe('csrf@example.com');
      expect(h.accounts['observedQuota']('csrf0001')?.groups[0]?.buckets[0]?.percent).toBe(40);
      h.accounts.dispose();
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('parseQuota：剩余比例换成已用百分比，5 小时在前，省略的 remainingFraction 视为用完', () => {
    const q = parseQuota({ response: { groups: [
      { displayName: 'Gemini Models', buckets: [
        { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.75, resetTime: '2026-12-02T02:17:08Z' },
        { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.12, resetTime: '2026-11-25T07:17:08Z' },
      ] },
      { displayName: 'Claude and GPT models', buckets: [{ bucketId: '3p-5h', window: '5h' }] },
      { displayName: 'empty', buckets: [] },
    ] } }, 42)!;
    expect(q.at).toBe(42);
    expect(q.groups.map((g) => g.name)).toEqual(['Gemini', 'Claude · GPT']);
    expect(q.groups[0]!.buckets).toEqual([
      { window: '5h', percent: 88, severity: 'warning', resetsAt: Date.parse('2026-11-25T07:17:08Z') },
      { window: 'weekly', percent: 25, severity: 'normal', resetsAt: Date.parse('2026-12-02T02:17:08Z') },
    ]);
    expect(q.groups[1]!.buckets[0]).toMatchObject({ percent: 100, severity: 'critical', resetsAt: null });
    expect(parseQuota({}, 1)).toBeNull();
    expect(quotaGroupName('Gemini Models')).toBe('Gemini');
  });
});

function sampleQuota(percent: number, at: number): AgyQuota {
  return {
    at,
    groups: [{ name: 'Gemini', buckets: [{ window: '5h', percent, severity: percent >= 80 ? 'warning' : 'normal', resetsAt: at + 3_600_000 }] }],
  };
}

/** 构造自动响应 initialize + session/new 的假探测进程 */
function makeAutoProbeProc(opts: {
  sessionId?: string;
  tierName?: string | null;
  hang?: boolean;
  onSessionNew?: () => void;
} = {}): FakeLoginProc {
  const proc = new FakeLoginProc();
  let buf = '';
  proc.stdin.on('data', (d: Buffer) => {
    buf += d.toString('utf8');
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line || opts.hang) continue;
      const m = JSON.parse(line) as { id?: number; method?: string };
      if (m.method === 'initialize') {
        proc.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }) + '\n');
      } else if (m.method === 'session/new') {
        opts.onSessionNew?.();
        proc.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: m.id,
            result: {
              sessionId: opts.sessionId ?? '11111111-2222-4333-8444-555555555555',
              ...(opts.tierName !== undefined ? { _meta: { antigravity: { tier: { name: opts.tierName } } } } : {}),
            },
          }) + '\n',
        );
      }
    }
  });
  return proc;
}

describe('AgyAccounts 额度与账号信息刷新', () => {
  it('仅在已登记原址读取一次本地 OAuth 证据，短令牌过期仍可登录，不采集额度', async () => {
    let now = 1_900_000_000_000;
    const probeStatus = vi.fn();
    const h = makeHarness({ now: () => now, agyPath: null, probeStatus });
    const db = h.store.accountDb;
    const key = { family: 'agy', id: 'local001' } as const;
    const raw = tokenJson('local@example.com');
    const dir = addStored(h, key.id, 1, { token: raw, identityHash: hashOf('LOCAL@example.com') });
    const file = path.join(dir, 'antigravity-oauth-token');
    const observe = () => h.accounts.observeLocalLogin(key.id, 1, new AbortController().signal);
    const list = vi.spyOn(h.accounts, 'list');
    const scan = vi.spyOn(fs, 'readdirSync');
    const all = vi.spyOn(db, 'snapshot');
    const read = vi.spyOn(fs, 'readFileSync');
    try {
      await observe();
      expect(read.mock.calls.filter(([f]) => f === file)).toHaveLength(1);
      expect(list).not.toHaveBeenCalled();
      expect(scan).not.toHaveBeenCalled();
      expect(all).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      scan.mockRestore();
      all.mockRestore();
      list.mockRestore();
    }
    const first = db.get(key)!;
    expect(first.generation).toBe(1);
    expect(first.observation).toMatchObject({
      login: { status: 'loggedIn', lastLoginAt: null }, email: 'local@example.com',
      quota: { status: 'unknown', checkedAt: null, value: null },
    });
    expect(JSON.stringify(first.observation)).not.toMatch(/secret|token|expiry|oauth/i);
    expect(fs.readFileSync(file, 'utf8') === raw).toBe(true);
    now++;
    db.write([{ op: 'observe', key, generation: 1, value: {
      at: now, login: { status: 'loggedIn', lastLoginAt: 100 }, quota: sampleQuota(43, now),
    } }]);
    const quota = db.get(key)?.observation?.quota;
    expect(quota?.status).toBe('ok');
    now++;
    await observe();
    expect(db.get(key)?.observation?.login.lastLoginAt).toBe(100);
    expect(db.get(key)?.generation).toBe(1);
    expect(db.get(key)?.observation?.quota).toEqual(quota);
    const revision = db.revision;
    for (const invalid of ['{', tokenJson(null), '{"id_token_email":"other@example.com"}']) {
      fs.writeFileSync(file, invalid);
      now++;
      await observe();
      expect(db.revision).toBe(revision);
    }
    fs.unlinkSync(file);
    now++;
    await observe();
    expect(db.get(key)?.observation?.login).toMatchObject({ status: 'loggedOut', lastLoginAt: 100 });
    expect(db.get(key)?.observation?.quota).toEqual(quota);
    expect(accountUseCount(db, key)).toBe(0);
    expect(probeStatus).not.toHaveBeenCalled();
    expect(h.probeSpawns).toHaveLength(0);
    expect(h.loginSpawns).toHaveLength(0);
  });

  it.each(['无登记身份', '更换身份', '退出后换号'])('本地观察%s后只换一代，旧额度与迟到请求不进入新身份', async mode => {
    let now = 1_900_000_000_000;
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    let wait = false;
    const h = makeHarness({
      now: () => now, livePids: () => [11],
      probeStatus: async () => {
        if (wait) await gate;
        return { email: 'first@example.com', quota: sampleQuota(wait ? 85 : 43, now) };
      },
    });
    const db = h.store.accountDb;
    const key = { family: 'agy', id: 'local005' } as const;
    const signal = new AbortController().signal;
    const dir = addStored(h, key.id, 1, {
      token: tokenJson('first@example.com'),
      ...(mode === '无登记身份' ? {} : { identityHash: hashOf('first@example.com') }),
    });
    const file = path.join(dir, 'antigravity-oauth-token');
    db.write([{ op: 'observe', key, generation: 1, value: {
      at: now++, login: { status: 'loggedIn', lastLoginAt: 100 }, plan: 'old',
    } }]);
    expect(await h.accounts.refreshSnapshot(key.id, 1, signal)).toBe(true);
    expect(db.get(key)?.observation?.quota.status).toBe('ok');
    if (mode === '退出后换号') {
      fs.writeFileSync(file, '{"logged_out":true}');
      now++;
      await h.accounts.observeLocalLogin(key.id, 1, signal);
      expect(db.get(key)).toMatchObject({ generation: 1, observation: {
        login: { status: 'loggedOut', lastLoginAt: 100 }, quota: { status: 'ok' },
      } });
    }
    wait = true;
    now++;
    const pending = h.accounts.refreshSnapshot(key.id, 1, signal);
    const revision = db.revision;
    try {
      expect(accountUseCount(db, key, 'collection')).toBe(1);
      fs.writeFileSync(file, tokenJson('second@example.com'));
      now++;
      await h.accounts.observeLocalLogin(key.id, 1, signal);
      expect(db.revision).toBe(revision + 1);
      expect(db.get(key)?.identityHash === hashOf('second@example.com')).toBe(true);
      expect(db.get(key)).toMatchObject({ generation: 2, observation: {
        email: 'second@example.com', login: { status: 'loggedIn', lastLoginAt: null },
        quota: { status: 'unknown', value: null, checkedAt: null },
      } });
      expect(h.accounts.list({ probe: false }).list[0]).toMatchObject({ email: 'second@example.com', plan: null });
    } finally {
      resume();
      await pending;
    }
    expect(await pending).toBe(false);
    expect(accountUseCount(db, key)).toBe(0);
    expect(db.revision).toBe(revision + 1);
    now++;
    await h.accounts.observeLocalLogin(key.id, 2, signal);
    expect(db.get(key)?.generation).toBe(2);
    expect(JSON.stringify(db.get(key)?.observation)).not.toMatch(/first|old|secret|token|[a-f0-9]{64}/);
  });

  it('本地凭据损坏、缺证据或读取失败时保持未知与旧观测，明确退出才登记退出', async () => {
    let now = 100;
    const h = makeHarness({ now: () => now });
    const key = { family: 'agy', id: 'local002' } as const;
    const db = h.store.accountDb;
    const file = path.join(addStored(h, key.id, 1), 'antigravity-oauth-token');
    const observe = () => h.accounts.observeLocalLogin(key.id, 1, new AbortController().signal);
    for (const raw of ['', '{', '{}', '{"id_token_email":"only@example.com"}', '{"token":{"access_token":" "}}']) {
      fs.writeFileSync(file, raw);
      await observe();
      expect(db.get(key)?.observation).toBeUndefined();
    }
    fs.writeFileSync(file, '{"token":{"refresh_token":"synthetic"}}');
    await observe();
    expect(db.get(key)?.observation?.login.status).toBe('loggedIn');
    now++;
    const revision = db.revision;
    const read = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => { throw new Error('private'); });
    try { await observe(); } finally { read.mockRestore(); }
    fs.writeFileSync(file, '{');
    await observe();
    expect(db.revision).toBe(revision);
    fs.writeFileSync(file, '{"logged_out":true}');
    await observe();
    expect(db.get(key)?.observation?.login.status).toBe('loggedOut');
    expect(accountUseCount(db, key)).toBe(0);
  });

  it.each(['取消', '停用', '停用再启用', '移除', '重登', '较新观测'])('本地观察期间%s，拒绝迟到写入并释放占用', async mode => {
    let clock = 100;
    const h = makeHarness({ now: () => clock });
    const key = { family: 'agy', id: 'local003' } as const;
    addStored(h, key.id, 1);
    const db = h.store.accountDb;
    const ac = new AbortController();
    const pending = h.accounts.observeLocalLogin(key.id, 1, ac.signal);
    expect(accountUseCount(db, key, 'collection')).toBe(1);
    if (mode === '取消') ac.abort();
    if (mode.startsWith('停用')) h.store.setAccountDisabled('agy', key.id, true);
    if (mode === '停用再启用') h.store.setAccountDisabled('agy', key.id, false);
    if (mode === '移除') db.write([{ op: 'remove', key, at: 100 }]);
    if (mode === '较新观测') db.write([{ op: 'observe', key, generation: 1, value: {
      at: 110, login: { status: 'loggedOut' },
    } }]);
    if (mode === '重登') expect((await h.wait(h.start({ accountId: key.id }), 'failed')).error).toContain('正在执行');
    const revision = db.revision;
    await pending;
    expect(accountUseCount(db, key)).toBe(0);
    if (mode === '重登') {
      clock++;
      const job = await h.launch(key.id);
      const before = db.revision;
      await h.accounts.observeLocalLogin(key.id, 1, ac.signal);
      expect(db.revision).toBe(before);
      const stopping = h.facade.cancelLogin(job);
      h.loginSpawns[0]!.proc.exit(1);
      await stopping;
    } else {
      await h.accounts.observeLocalLogin(key.id, 1, ac.signal);
      await h.accounts.observeLocalLogin('default', 1, ac.signal);
      await h.accounts.observeLocalLogin('missing1', 1, ac.signal);
      expect(db.revision).toBe(revision);
      expect(db.get(key)?.observation?.login.status).toBe(mode === '较新观测' ? 'loggedOut' : undefined);
    }
    expect(accountUseCount(db, key)).toBe(0);
  });

  it('不能从本机联网时：额度、测试、重置探测和重新登录都不起进程，新增账号不受影响', async () => {
    let blocked: string | undefined = '这个账号选了节点';
    const spawnProbe = vi.fn((): ChildProcess => { throw new Error('private'); });
    const h = makeHarness({ spawnProbe, hostBlocked: () => blocked });
    const id = 'local005';
    const dir = addStored(h, id, 1);
    const signal = new AbortController().signal;
    expect(h.accounts.supportsSnapshotRefresh(id)).toBe(false);
    expect(await h.accounts.refreshSnapshot(id, 1, signal)).toBe(false);
    await h.accounts.triggerRefresh(id, dir);
    await h.accounts.refreshFromLiveProc(id, 1);
    expect(h.store.accountDb.get({ family: 'agy', id })?.observation?.quota.status).not.toBe('failed');
    await expect(h.accounts.testAccount(id)).rejects.toMatchObject({ status: 409, message: blocked });
    expect(() => h.accounts.runResetProbe(id)).toThrow(blocked);
    expect((await h.wait(h.start({ accountId: id }), 'failed')).error).toBe(blocked);
    expect(spawnProbe).not.toHaveBeenCalled();
    expect(h.loginSpawns).toHaveLength(0);
    const stopping = h.facade.cancelLogin(await h.launch());
    h.loginSpawns[0]!.proc.exit(1);
    await stopping;
    expect(h.loginSpawns).toHaveLength(1);
    blocked = undefined;
    expect(h.accounts.supportsSnapshotRefresh(id)).toBe(true);
    await h.accounts.refreshSnapshot(id, 1, signal);
    expect(spawnProbe).toHaveBeenCalledTimes(1);
  });

  it('停用账号只允许手动诊断，测试失败后释放操作占用，自动刷新仍不触发', async () => {
    const spawnProbe = vi.fn((): ChildProcess => { throw new Error('private'); });
    const runTest = vi.fn(async () => ({ ok: false, error: '模拟连通性失败', ms: 1, model: '' }));
    const h = makeHarness({ spawnProbe, runTest });
    const key = { family: 'agy', id: 'local004' } as const;
    addStored(h, key.id, 1);
    h.store.setAccountDisabled('agy', key.id, true);
    const db = h.store.accountDb;
    const signal = new AbortController().signal;
    const generation = db.get(key)!.generation;
    await h.accounts.observeLocalLogin(key.id, generation, signal);
    expect(await h.accounts.refreshSnapshot(key.id, generation, signal)).toBe(false);
    expect(db.get(key)?.observation).toBeUndefined();
    expect(spawnProbe).not.toHaveBeenCalled();
    expect(runTest).not.toHaveBeenCalled();
    expect(await h.accounts.testAccount(key.id)).toMatchObject({ ok: false, error: '模拟连通性失败' });
    expect(runTest).toHaveBeenCalledTimes(1);
    expect(spawnProbe).not.toHaveBeenCalled();
    expect(accountUseCount(db, key)).toBe(0);
  });

  it('操作占用和常驻池都阻止强制移除、去重及重登，其他族同名占用不阻止', async () => {
    const key = { family: 'agy', id: 'busy0002' } as const;
    let occupied = true;
    const h = makeHarness({ occupied: id => occupied && id === key.id });
    const db = h.store.accountDb;
    const identityHash = hashOf('same@example.com');
    addStored(h, 'keep0001', 1, { identityHash });
    addStored(h, key.id, 2, { identityHash });
    db.write([{ op: 'add', family: 'codex', account: {
      id: key.id, label: '', dir: path.join(tmp, 'other', key.id), createdAt: 1,
    } }]);
    const other = acquireAccountUse(db, { family: 'codex', id: key.id });
    expect(other).toBeTruthy();
    const checkBusy = async () => {
      await expect(h.accounts.remove(key.id, { force: true })).rejects.toMatchObject({ status: 409 });
      expect((await h.wait(h.start({ accountId: key.id }), 'failed')).error).toContain('正在执行');
      expect(await h.accounts.dedupe()).toEqual({ removed: 0, skipped: 1 });
      expect(h.stopAccount).not.toHaveBeenCalled();
      expect(db.get(key)?.removedAt).toBeNull();
    };
    try {
      await checkBusy();
      occupied = false;
      const use = acquireAccountUse(db, key);
      expect(use).toBeTruthy();
      try { await checkBusy(); } finally { use?.release(); }
      expect(await h.accounts.dedupe()).toEqual({ removed: 1, skipped: 0 });
      expect(db.get(key)?.removedAt).toBeTypeOf('number');
    } finally {
      other?.release();
    }
  });

  it('探测结果先返回，进程退出和异步清理都结束后才能彻底清理，迟到事件不重建目录', async () => {
    const key = { family: 'agy', id: 'abcd0012' } as const;
    const sessionId = '11111111-2222-4333-8444-555555555555';
    const proc = makeAutoProbeProc({ sessionId });
    proc.kill = vi.fn(() => true);
    const spawnProbe = vi.fn(() => proc as unknown as ChildProcess);
    const probeStatus = vi.fn(async () => ({ email: null, quota: sampleQuota(55, Date.now()) }));
    const h = makeHarness({ spawnProbe, probeStatus });
    const dir = addStored(h, key.id, 1);
    const file = path.join(dir, 'conversations', sessionId + '.db');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, 'test');
    const db = h.store.accountDb;
    const purge = createAccountPurge(db, { inspect: () => ({
      running: false, loggingIn: false, shared: false, sourceBound: false, ownsDirectory: true,
      root: agyRoot, protectedDirs: [], external: 'none',
    }) });
    const request = { ...key, confirm: 'purge' };
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const cleanup = vi.spyOn(accountFiles, 'retrySilently').mockImplementationOnce(async fn => {
      await gate;
      fn();
    });
    try {
      expect(await h.accounts.refreshSnapshot(key.id, 1, new AbortController().signal)).toBe(true);
      expect(proc.kill).toHaveBeenCalledTimes(1);
      expect(accountUseCount(db, key, 'collection')).toBe(1);
      expect(accountUseCount(db, key, 'operation')).toBe(0);
      expect((await h.wait(h.start({ accountId: key.id }), 'failed')).error).toContain('正在执行');
      await h.accounts.remove(key.id);
      await expect(purge(request)).rejects.toThrow(/占用/);
      expect(cleanup).not.toHaveBeenCalled();
      proc.exit(0);
      await until(() => cleanup.mock.calls.length === 1);
      expect(fs.existsSync(file)).toBe(true);
      await expect(purge(request)).rejects.toThrow(/占用/);
      resume();
      await h.accounts.waitCleanups();
      expect(fs.existsSync(file)).toBe(false);
      expect(accountUseCount(db, key)).toBe(0);
      await purge(request);
      expect(db.hasReservedId(key)).toBe(true);
      expect(acquireAccountUse(db, key, 'collection')).toBeNull();
      const revision = db.revision;
      proc.stdout.write('{"id":2,"result":{}}\n');
      expect(await h.accounts.probeDir(dir)).toEqual({ kind: 'error' });
      expect(await h.accounts.refreshSnapshot(key.id, 1, new AbortController().signal)).toBe(false);
      expect(spawnProbe).toHaveBeenCalledTimes(1);
      expect(probeStatus).toHaveBeenCalledTimes(1);
      expect(db.revision).toBe(revision);
      expect(fs.existsSync(dir)).toBe(false);
    } finally {
      proc.exit(1);
      resume();
      await h.accounts.waitCleanups();
      cleanup.mockRestore();
    }
  });

  it.each([true, false])('取消探测仍等真实退出和未完成的状态读取，尚无会话 ID %s', async hang => {
    const key = { family: 'agy', id: 'abcd0013' } as const;
    const proc = makeAutoProbeProc({ hang });
    proc.kill = vi.fn(() => true);
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const probeStatus = vi.fn(async () => {
      await gate;
      return { email: null, quota: sampleQuota(55, Date.now()) };
    });
    const h = makeHarness({ spawnProbe: () => proc as unknown as ChildProcess, probeStatus });
    addStored(h, key.id, 1);
    const db = h.store.accountDb;
    const ac = new AbortController();
    try {
      const p = h.accounts.refreshSnapshot(key.id, 1, ac.signal);
      if (!hang) await until(() => probeStatus.mock.calls.length > 0);
      ac.abort();
      expect(await p).toBe(false);
      expect(accountUseCount(db, key, 'collection')).toBe(1);
      await h.accounts.remove(key.id);
      const revision = db.revision;
      proc.stdout.write('{"id":1,"result":{}}\n{"id":2,"result":{}}\n');
      proc.exit(1);
      await tick();
      expect(accountUseCount(db, key)).toBe(hang ? 0 : 1);
      resume();
      await h.accounts.waitCleanups();
      expect(accountUseCount(db, key)).toBe(0);
      expect(probeStatus).toHaveBeenCalledTimes(hang ? 0 : 1);
      expect(db.revision).toBe(revision);
      expect(db.get(key)?.observation).toBeUndefined();
    } finally {
      resume();
      proc.exit(1);
    }
  });

  it('存活进程读取跨停启时不再读取下一个进程，旧代次不写入', async () => {
    const key = { family: 'agy', id: 'abcd0014' } as const;
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const probeStatus = vi.fn(async () => { await gate; return null; });
    const h = makeHarness({ livePids: () => [11, 12], probeStatus });
    addStored(h, key.id, 1);
    const db = h.store.accountDb;
    const p = h.accounts.refreshSnapshot(key.id, 1, new AbortController().signal);
    expect(accountUseCount(db, key, 'collection')).toBe(1);
    h.store.setAccountDisabled('agy', key.id, true);
    h.store.setAccountDisabled('agy', key.id, false);
    const revision = db.revision;
    resume();
    expect(await p).toBe(false);
    expect(probeStatus).toHaveBeenCalledTimes(1);
    expect(accountUseCount(db, key)).toBe(0);
    expect(db.revision).toBe(revision);
  });

  it('有存活委派进程时：list 优先直接读其 language server（不起探测进程），更新额度并触发 onChanged；90 秒内不重复刷新，超时后再刷', async () => {
    let clock = 1_000_000;
    let pct = 20;
    const probeStatus = vi.fn(async (_logDir: string, pid: number | undefined): Promise<AgyStatus | null> => {
      if (pid !== 7777) return null;
      return { email: 'live@example.com', quota: sampleQuota(pct, clock) };
    });
    const spawnProbe = vi.fn(() => makeAutoProbeProc() as unknown as ChildProcess);
    const h = makeHarness({
      now: () => clock,
      livePids: (id) => (id === 'acc00001' ? [7777] : []),
      probeStatus,
      spawnProbe,
    });
    const dir = addStored(h, 'acc00001', 1, { token: tokenJson('tok@example.com') });

    // 首次 list 不阻塞，立即返回 quota=null，后台异步刷新
    const l0 = h.accounts.list();
    expect(l0.list[0]).not.toHaveProperty('quota');
    expect(h.accounts['observedQuota']('acc00001')).toBeNull();
    expect(l0.list[0]!.email).toBe('tok@example.com');
    await until(() => h.accounts['observedQuota']('acc00001') !== null);

    expect(spawnProbe).not.toHaveBeenCalled();
    expect(probeStatus).toHaveBeenCalledTimes(1);
    expect(probeStatus).toHaveBeenCalledWith(path.join(dir, 'log'), 7777);
    expect(h.changed).toHaveBeenCalledTimes(1);
    const l1 = h.accounts.list();
    // 邮箱仍以令牌文件为准
    expect(l1.list[0]!.email).toBe('tok@example.com');
    expect(h.accounts['observedQuota'](l1.list[0]!.id)?.groups[0]!.buckets[0]!.percent).toBe(20);

    // 90 秒内再调用 list() 不重复刷新
    clock += 89_000;
    h.accounts.list();
    await tick();
    expect(probeStatus).toHaveBeenCalledTimes(1);

    // 超过 90 秒后再次刷新，额度变化触发 onChanged
    clock += 2_000;
    pct = 45;
    h.accounts.list();
    await until(() => h.accounts['observedQuota']('acc00001')?.groups[0]!.buckets[0]!.percent === 45);
    expect(probeStatus).toHaveBeenCalledTimes(2);
    expect(h.changed).toHaveBeenCalledTimes(2);
    expect(spawnProbe).not.toHaveBeenCalled();

    // 缓存新鲜时：list({ probe: false }) 不触发探测；list({ refresh: true }) 强制刷新
    clock += 1_000;
    h.accounts.list({ probe: false });
    await tick();
    expect(probeStatus).toHaveBeenCalledTimes(2);

    pct = 55;
    h.accounts.list({ refresh: true });
    await until(() => h.accounts['observedQuota']('acc00001')?.groups[0]!.buckets[0]!.percent === 55);
    expect(probeStatus).toHaveBeenCalledTimes(3);
    h.accounts.dispose();
  });

  it('无存活委派进程时：后台起探测进程拿到 plan/email/quota 并清理探测空会话；同账号并发去重；未登录/未安装不探测', async () => {
    let clock = 2_000_000;
    const sid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    let accDir = '';
    const spawnProbe = vi.fn(() => {
      const p = makeAutoProbeProc({
        sessionId: sid,
        tierName: 'Google AI Pro',
        onSessionNew: () => {
          fs.mkdirSync(path.join(accDir, 'conversations'), { recursive: true });
          fs.writeFileSync(path.join(accDir, 'conversations', `${sid}.db`), 'x');
          fs.writeFileSync(path.join(accDir, 'conversations', `${sid}.db-wal`), 'x');
          fs.mkdirSync(path.join(accDir, 'brain', sid), { recursive: true });
          fs.writeFileSync(path.join(accDir, 'brain', sid, 'meta.json'), '{}');
        },
      });
      return p as unknown as ChildProcess;
    });
    const probeStatus = vi.fn(async () => ({ email: 'probed@example.com', quota: sampleQuota(60, clock) }));
    const h = makeHarness({
      now: () => clock,
      livePids: () => [],
      spawnProbe,
      probeStatus,
    });
    // 无令牌邮箱的已登录账号 + 未登录账号
    accDir = addStored(h, 'acc00002', 1, { token: tokenJson(null) });
    addStored(h, 'off00001', 2, { token: null });

    // 连续多次并发 list 只启动 1 次探测，且不探测未登录账号
    h.accounts.list();
    h.accounts.list({ refresh: true });
    await until(() => h.accounts['observedQuota']('acc00002') !== null);
    await h.accounts.waitCleanups();

    expect(spawnProbe).toHaveBeenCalledTimes(1);
    const entry = h.accounts.list().list.find((a) => a.id === 'acc00002')!;
    expect(entry.plan).toBe('Google AI Pro');
    expect(entry.email).toBe('probed@example.com');
    expect(h.accounts['observedQuota'](entry.id)?.groups[0]!.buckets[0]!.percent).toBe(60);
    expect(entry.loggedIn).toBe(true);
    expect(h.accounts.list().list.find((a) => a.id === 'off00001')!.loggedIn).toBe(false);
    // 探测空会话已清理
    expect(fs.existsSync(path.join(accDir, 'conversations', `${sid}.db`))).toBe(false);
    expect(fs.existsSync(path.join(accDir, 'conversations', `${sid}.db-wal`))).toBe(false);
    expect(fs.existsSync(path.join(accDir, 'brain', sid))).toBe(false);

    // 90 秒后：不带 refresh 不重新探测（走 30 分钟 TTL）；带 refresh=true 才重探
    clock += 95_000;
    h.accounts.list();
    await tick();
    expect(spawnProbe).toHaveBeenCalledTimes(1);

    h.accounts.list({ refresh: true });
    await until(() => spawnProbe.mock.calls.length === 2);
    await h.accounts.waitCleanups();

    // 未安装 agy 时不探测
    const hNoAgy = makeHarness({ agyPath: null, spawnProbe, probeStatus });
    addStored(hNoAgy, 'acc00003', 1);
    expect(hNoAgy.accounts.list()).toEqual({ installed: false, list: [] });
    await tick();
    expect(spawnProbe).toHaveBeenCalledTimes(2);

    h.accounts.dispose();
    hNoAgy.accounts.dispose();
  });

  it('读取失败保留旧缓存不报错；移除账号清缓存且 ID 不可复用', async () => {
    let clock = 3_000_000;
    let shouldFail = false;
    const probeStatus = vi.fn(async () => {
      if (shouldFail) return null;
      return { email: null, quota: sampleQuota(35, clock) };
    });
    const h = makeHarness({
      now: () => clock,
      livePids: (id) => (id === 'acc00004' ? [8888] : []),
      probeStatus,
    });
    const dir = addStored(h, 'acc00004', 1);

    h.accounts.list();
    await until(() => h.accounts['observedQuota'](h.accounts.list().list[0]!.id)?.groups[0]!.buckets[0]!.percent === 35);

    // 下次刷新失败：保留旧缓存，不报错，不触发 onChanged
    h.changed.mockClear();
    shouldFail = true;
    clock += 100_000;
    h.accounts.list({ refresh: true });
    await until(() => probeStatus.mock.calls.length === 2);
    await tick();
    expect(h.accounts['observedQuota'](h.accounts.list().list[0]!.id)?.groups[0]!.buckets[0]!.percent).toBe(35);
    expect(h.changed).not.toHaveBeenCalled();

    // 墓碑禁止复用 ID。直接核实旧缓存已清，换一个 ID 添加也不能继承旧额度。
    const checkRemoval = captureRemoval(h, 'acc00004', dir);
    expect(h.accounts['cache'].has('acc00004')).toBe(true);
    await h.accounts.remove('acc00004');
    checkRemoval();
    expect(h.accounts['cache'].has('acc00004')).toBe(false);
    expect(() => h.store.accountDb.write([{ op: 'add', family: 'agy', account: {
      id: 'acc00004', label: '', dir: path.join(agyRoot, 'another1'), createdAt: 2,
    } }])).toThrow();
    addStored(h, 'acc00008', 2);
    expect(h.accounts['observedQuota'](h.accounts.list().list[0]!.id)).toBeNull();
    h.accounts.dispose();
  });

  it('VM 账号无本地邮箱且未登记身份时，列表仍按已有额度显示周窗口', () => {
    const h = makeHarness();
    const key = { family: 'agy', id: 'quota021' } as const;
    const dir = path.join(isolatedAccountsRoot('agy'), key.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'antigravity-oauth-token'), tokenJson(null));
    const db = h.store.accountDb;
    db.write([{ op: 'add', directoryPlace: 'vm', family: key.family, account: { id: key.id, label: '', dir, createdAt: 1 } }]);
    expect(db.get(key)?.place).toBe('vm');
    expect(db.get(key)?.identityHash).toBeFalsy();
    const at = Date.now();
    const quota = sampleQuota(42, at);
    quota.groups[0]!.buckets[0]!.window = 'weekly';
    db.write([{ op: 'observe', key, generation: 1, value: { at, quota, login: { status: 'loggedIn' } } }]);
    expect(h.accounts.list({ probe: false }).list).toMatchObject([
      { id: key.id, loggedIn: true, resetProbe: { window: 'weekly' } },
    ]);
  });

  it('列表令牌写入未满两秒逐次读取，满两秒才缓存身份', () => {
    const h = makeHarness();
    const dir = addStored(h, 'quota022', 1, { token: tokenJson(['cache', 'example.invalid'].join('@')) });
    const file = path.join(dir, 'antigravity-oauth-token');
    const st = fs.lstatSync(file, { bigint: true });
    const latest = st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs;
    const written = Number((latest + 999_999n) / 1_000_000n);
    const clock = vi.spyOn(Date, 'now');
    const read = vi.spyOn(fs, 'readFileSync');
    try {
      const listAt = (age: number) => {
        clock.mockReturnValue(written + age);
        h.accounts.list({ probe: false });
        return read.mock.calls.filter(([name]) => name === file).length;
      };
      expect(listAt(1500)).toBe(1);
      expect(listAt(1999)).toBe(2);
      expect(listAt(2000)).toBe(3);
      expect(listAt(2001)).toBe(3);
    } finally {
      read.mockRestore();
      clock.mockRestore();
    }
  });

  it('dispose 终止进行中的探测进程', async () => {
    const hangingProc = makeAutoProbeProc({ hang: true });
    const spawnProbe = vi.fn(() => hangingProc as unknown as ChildProcess);
    const h = makeHarness({ livePids: () => [], spawnProbe });
    addStored(h, 'acc00005', 1);
    h.accounts.list();
    await until(() => spawnProbe.mock.calls.length > 0);
    expect(spawnProbe).toHaveBeenCalledTimes(1);
    expect(hangingProc.killed).toBe(false);
    h.accounts.dispose();
    expect(hangingProc.killed).toBe(true);
  });

  it.each(['snapshot', 'live', 'probe', 'directory'])('Agy %s 采集中原址换号且代次未变，拒绝旧数据及全部副作用', async mode => {
    let now = 100;
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const probeStatus = vi.fn(async () => {
      await gate;
      return { email: 'first@example.com', quota: sampleQuota(47, now) };
    });
    const h = makeHarness({
      now: () => now, livePids: () => mode === 'probe' ? [] : [11],
      spawnProbe: () => makeAutoProbeProc() as unknown as ChildProcess, probeStatus,
    });
    const key = { family: 'agy', id: 'guard001' } as const;
    const db = h.store.accountDb;
    const dir = addStored(h, key.id, 1, { token: tokenJson('first@example.com'), identityHash: hashOf('first@example.com') });
    const file = path.join(dir, 'antigravity-oauth-token');
    const fixed = new Date(1_700_000_000_000);
    fs.utimesSync(file, fixed, fixed);
    expect(readTokenEmail(dir)).toBe('first@example.com');
    db.write([{ op: 'observe', key, generation: 1, value: {
      at: now, login: { status: 'loggedIn' }, email: 'first@example.com', quota: sampleQuota(10, now),
    } }]);
    const before = db.get(key);
    expect(h.accounts['observedQuota'](key.id)).toEqual(before?.observation?.quota.value);
    const revision = db.revision;
    const current = h.accounts.captureAccount(key.id);
    const record = vi.spyOn(agyLedger, 'recordAgyQuotaSnapshot');
    const note = vi.spyOn(delegateQuota, 'noteAgyQuota');
    now++;
    const pending = mode === 'directory' ? h.accounts.probeDir(dir)
      : mode === 'live' ? h.accounts.refreshFromLiveProc(key.id, 11)
      : h.accounts.refreshSnapshot(key.id, 1, new AbortController().signal);
    try {
      await until(() => probeStatus.mock.calls.length === 1);
      expect(current()).toBe(true);
      // 大小、修改时间均不变，不能从邮箱缓存判定还是同一人。
      fs.writeFileSync(file, tokenJson('other@example.com'));
      fs.utimesSync(file, fixed, fixed);
      expect(current()).toBe(false);
      expect(h.accounts.captureAccount(key.id)()).toBe(false);
      resume();
      const result = await pending;
      if (mode === 'directory') expect(result).toEqual({ kind: 'error' });
      else if (mode !== 'live') expect(result).toBe(false);
      await h.accounts.waitCleanups();
      expect(db.revision).toBe(revision);
      expect(db.get(key)).toEqual(before);
      expect(h.accounts['observedQuota'](key.id)).toBeNull();
      expect(h.changed).not.toHaveBeenCalled();
      expect(accountUseCount(db, key)).toBe(0);
      expect(record).not.toHaveBeenCalled();
      expect(note).not.toHaveBeenCalled();
    } finally {
      resume();
      await pending;
      record.mockRestore();
      note.mockRestore();
    }
  });

  it('一次性探测回读时凭据仅失败一次，外层也不能更新时间或写入失败观测', async () => {
    const key = { family: 'agy', id: 'guard004' } as const;
    const probeStatus = vi.fn(async () => {
      read.mockImplementationOnce(() => { throw new Error('synthetic read error'); });
      return { email: null, quota: sampleQuota(55, Date.now()) };
    });
    const h = makeHarness({ spawnProbe: () => makeAutoProbeProc() as unknown as ChildProcess, probeStatus });
    addStored(h, key.id, 1, { token: tokenJson('first@example.com') });
    const db = h.store.accountDb;
    const revision = db.revision;
    const read = vi.spyOn(fs, 'readFileSync');
    try {
      expect(await h.accounts.refreshSnapshot(key.id, 1, new AbortController().signal)).toBe(false);
      expect(probeStatus).toHaveBeenCalledTimes(1);
      expect(h.accounts.captureAccount(key.id)()).toBe(true);
      expect(db.revision).toBe(revision);
      expect(db.get(key)?.observation).toBeUndefined();
      expect(h.changed).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      await h.accounts.waitCleanups();
    }
    expect(accountUseCount(db, key)).toBe(0);
  });

  it.each(['已知', '未知'])('Agy 首次采集的本地身份%s，完成时才出现的另一邮箱不能接收样本', async mode => {
    const key = { family: 'agy', id: 'guard003' } as const;
    const probeStatus = vi.fn(async () => ({ email: null, quota: sampleQuota(51, Date.now()) }));
    const h = makeHarness({ livePids: () => [11], probeStatus });
    const dir = addStored(h, key.id, 1, { token: tokenJson(mode === '已知' ? 'first@example.com' : null) });
    const db = h.store.accountDb;
    const revision = db.revision;
    const current = h.accounts.captureAccount(key.id);
    expect(current()).toBe(true);
    const pending = h.accounts.refreshFromLiveProc(key.id, 11);
    expect(probeStatus).toHaveBeenCalledTimes(1);
    fs.writeFileSync(path.join(dir, 'antigravity-oauth-token'), tokenJson('other@example.com'));
    await pending;
    expect(current()).toBe(false);
    expect(h.accounts.captureAccount(key.id)()).toBe(true);
    expect(db.revision).toBe(revision);
    expect(db.get(key)?.observation).toBeUndefined();
    expect(h.accounts['observedQuota'](key.id)).toBeNull();
    expect(h.changed).not.toHaveBeenCalled();
    expect(accountUseCount(db, key)).toBe(0);
  });

  it.each(['关库', '关停'])('Agy 任务只接受原身份与原代次，兼容无邮箱，短期读失败、停用、%s均失效', mode => {
    const h = makeHarness();
    const key = { family: 'agy', id: 'guard002' } as const;
    const dir = addStored(h, key.id, 1);
    const file = path.join(dir, 'antigravity-oauth-token');
    const unknown = h.accounts.captureAccount(key.id);
    expect(unknown()).toBe(true);
    fs.writeFileSync(file, tokenJson('first@example.com'));
    expect(unknown()).toBe(false);
    const first = h.accounts.captureAccount(key.id);
    fs.writeFileSync(file, tokenJson('FIRST@example.com', 'rotated'));
    expect(first()).toBe(true);
    fs.writeFileSync(file, '{');
    expect(first()).toBe(false);
    const broken = h.accounts.captureAccount(key.id);
    fs.writeFileSync(file, tokenJson('first@example.com'));
    expect(broken()).toBe(false);
    expect(first()).toBe(false);
    const valid = h.accounts.captureAccount(key.id);
    expect(valid()).toBe(true);
    h.store.setAccountDisabled(key.family, key.id, true);
    expect(h.accounts.captureAccount(key.id)()).toBe(false);
    h.store.setAccountDisabled(key.family, key.id, false);
    expect(valid()).toBe(false);
    const after = h.accounts.captureAccount(key.id);
    expect(after()).toBe(true);
    if (mode === '关库') h.store.closeAccounts();
    else h.accounts.dispose();
    expect(after()).toBe(false);
    expect(h.accounts.captureAccount(key.id)()).toBe(false);
  });

  it('refreshFromLiveProc：进程刚就绪端口未写出时短延迟重试成功，委派结束时无视 90s TTL 立即刷新', async () => {
    let clock = 4_000_000;
    let attempt = 0;
    const probeStatus = vi.fn(async () => {
      attempt++;
      if (attempt === 1) return null; // 模拟日志里还没写出 language server 端口
      return { email: null, quota: sampleQuota(attempt === 2 ? 15 : 55, clock) };
    });
    const h = makeHarness({
      now: () => clock,
      livePids: () => [9999],
      liveRetryDelaysMs: [10, 20],
      probeStatus,
    });
    addStored(h, 'acc00006', 1);

    await h.accounts.refreshFromLiveProc('acc00006', 9999, { retry: true });
    expect(probeStatus).toHaveBeenCalledTimes(2);
    expect(h.accounts['observedQuota'](h.accounts.list().list[0]!.id)?.groups[0]!.buckets[0]!.percent).toBe(15);

    // 紧接着一轮委派结束（未满 90s），立即刷新到最新额度
    clock += 5_000;
    await h.accounts.refreshFromLiveProc('acc00006');
    expect(probeStatus).toHaveBeenCalledTimes(3);
    expect(h.accounts['observedQuota'](h.accounts.list().list[0]!.id)?.groups[0]!.buckets[0]!.percent).toBe(55);
    h.accounts.dispose();
  });
});
