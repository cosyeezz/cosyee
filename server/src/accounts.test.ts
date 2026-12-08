// 多账号：共享链接、MCP 三方同步、切换 / 登录流程。全部用临时目录，不碰真实的 ~/.claude。
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Accounts, DEFAULT_ID, findLoginUrl, stripAnsi, type AccountsDeps } from './accounts/index.js';
import { readApiConfig } from './accounts/api-config.js';
import { DEFAULT_CODEBUDDY_MODEL_MAP } from './codebuddy/anthropic.js';
import { ensureLinks, unlinkShared } from './accounts/links.js';
import { syncMcp } from './accounts/mcp-sync.js';
import { claudeEnv } from './claude/bin.js';
import { createHandler } from './http.js';
import { activeConfigDir, projectsDir, setActiveConfigDir } from './paths.js';
import { StateStore, Workspaces } from './workspaces.js';

let tmp: string;
let base: string;
let root: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-acc-'));
  base = path.join(tmp, 'claude');
  root = path.join(tmp, 'accounts');
  fs.mkdirSync(base, { recursive: true });
  for (const k of ['CLAUDE_CONFIG_DIR', 'COSYEE_ACCOUNTS_DIR', 'COSYEE_SUBAGENT_ACCOUNTS_DIR']) saved[k] = process.env[k];
  process.env.CLAUDE_CONFIG_DIR = base;
  process.env.COSYEE_ACCOUNTS_DIR = root;
  process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR = path.join(tmp, 'subagents');
  setActiveConfigDir(null);
});

afterEach(() => {
  setActiveConfigDir(null);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const writeJson = (f: string, j: unknown) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(j));
};
const readJson = (f: string) => JSON.parse(fs.readFileSync(f, 'utf8'));

function loginFiles(dir: string, uuid: string, name: string, plan = 'pro') {
  writeJson(path.join(dir, '.credentials.json'), { claudeAiOauth: { accessToken: 'a', refreshToken: 'r', subscriptionType: plan } });
  writeJson(path.join(dir, '.claude.json'), { oauthAccount: { accountUuid: uuid, displayName: name, emailAddress: `${name}@x.test` } });
}

describe('links', () => {
  it('共享目录与文件链接到基础目录，私有文件不共享', () => {
    fs.mkdirSync(path.join(base, 'projects', 'p1'), { recursive: true });
    fs.writeFileSync(path.join(base, 'settings.json'), '{"a":1}');
    const dir = path.join(root, 'acc1');
    expect(ensureLinks(base, dir)).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'projects', 'p1'))).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).toBe('{"a":1}');
    // 写账号目录里的共享文件 = 写基础目录
    fs.appendFileSync(path.join(dir, 'history.jsonl'), 'x\n');
    expect(fs.readFileSync(path.join(base, 'history.jsonl'), 'utf8')).toBe('x\n');
    fs.writeFileSync(path.join(dir, '.credentials.json'), 'secret');
    expect(fs.existsSync(path.join(base, '.credentials.json'))).toBe(false);
    // 再调用一次不出错、不变
    expect(ensureLinks(base, dir)).toEqual([]);
  });

  it('链接被换成真实目录 / 文件时合并回基础目录并重新链接', () => {
    const dir = path.join(root, 'acc1');
    ensureLinks(base, dir);
    unlinkShared(dir);
    fs.mkdirSync(path.join(dir, 'skills', 'mine'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'skills', 'mine', 'SKILL.md'), 'hi');
    fs.writeFileSync(path.join(base, 'settings.json'), '{"old":1}');
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(base, 'settings.json'), past, past);
    fs.writeFileSync(path.join(dir, 'settings.json'), '{"new":1}');
    expect(ensureLinks(base, dir)).toEqual([]);
    expect(fs.readFileSync(path.join(base, 'skills', 'mine', 'SKILL.md'), 'utf8')).toBe('hi');
    expect(fs.lstatSync(path.join(dir, 'skills')).isSymbolicLink()).toBe(true);
    expect(readJson(path.join(base, 'settings.json'))).toEqual({ new: 1 });
    expect(fs.readdirSync(base).some((n) => n.startsWith('settings.json.cosyee-bak-'))).toBe(true);
  });

  it('解除链接后删除账号目录不影响基础目录', () => {
    fs.mkdirSync(path.join(base, 'projects', 'p1'), { recursive: true });
    const dir = path.join(root, 'acc1');
    ensureLinks(base, dir);
    expect(unlinkShared(dir)).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
    expect(fs.existsSync(path.join(base, 'projects', 'p1'))).toBe(true);
    expect(fs.existsSync(path.join(base, 'settings.json'))).toBe(true);
  });
});

describe('mcp sync', () => {
  it('第一次只拉；之后账号里的改动推回主文件，主文件的改动拉进账号', () => {
    const master = path.join(tmp, 'master.json');
    const acc = path.join(tmp, 'acc.json');
    const snap = path.join(tmp, 'snap.json');
    writeJson(master, { mcpServers: { a: { command: 'a' } }, projects: { P: { mcpServers: {}, disabledMcpServers: ['x'], lastCost: 1 } }, numStartups: 5 });
    writeJson(acc, { oauthAccount: { displayName: 'B' }, projects: { P: { lastCost: 9, allowedTools: ['local'] } } });
    syncMcp(master, acc, snap);
    let a = readJson(acc);
    expect(a.mcpServers).toEqual({ a: { command: 'a' } });
    expect(a.projects.P.disabledMcpServers).toEqual(['x']);
    expect(a.projects.P.allowedTools).toBeUndefined(); // 第一次以主文件为准
    expect(a.projects.P.lastCost).toBe(9); // 其它字段不动
    expect(a.oauthAccount).toEqual({ displayName: 'B' });

    // 账号期间：禁用了另一个服务器、加了用户级 MCP
    a.projects.P.disabledMcpServers = ['x', 'y'];
    a.mcpServers.b = { command: 'b' };
    writeJson(acc, a);
    // 主文件同时被别处改了另一个项目
    const m0 = readJson(master);
    m0.projects.Q = { hasTrustDialogAccepted: true };
    writeJson(master, m0);
    syncMcp(master, acc, snap);
    const m = readJson(master);
    expect(m.projects.P.disabledMcpServers).toEqual(['x', 'y']);
    expect(m.mcpServers.b).toEqual({ command: 'b' });
    expect(m.numStartups).toBe(5);
    expect(m.oauthAccount).toBeUndefined(); // 登录信息绝不进主文件
    a = readJson(acc);
    expect(a.projects.Q.hasTrustDialogAccepted).toBe(true);
  });

  it('文件不是合法 JSON 时什么都不做', () => {
    const master = path.join(tmp, 'master.json');
    const acc = path.join(tmp, 'acc.json');
    fs.writeFileSync(master, '{bad');
    writeJson(acc, { a: 1 });
    expect(syncMcp(master, acc, path.join(tmp, 'snap.json'))).toBeNull();
    expect(readJson(acc)).toEqual({ a: 1 });
  });
});

class FakeProc extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: string | null = null;
  pid = undefined;
  written = '';
  exit(code: number) {
    this.exitCode = code;
    this.emit('close', code);
  }
  kill() {
    this.exit(1);
    return true;
  }
  constructor() {
    super();
    this.stdin.on('data', (d: Buffer) => (this.written += d.toString()));
  }
}

function makeAccounts(opts: { running?: number | Record<string, number>; extraDeps?: Partial<AccountsDeps> } = {}) {
  const store = new StateStore(path.join(tmp, 'state.json'));
  const events: string[] = [];
  /** 最近一次部分停止的匹配函数 */
  let stopMatch: ((id: string | null) => boolean) | null = null;
  let proc: FakeProc | null = null;
  let env: NodeJS.ProcessEnv | null = null;
  const running = (id?: string) => {
    const r = opts.running ?? 0;
    if (typeof r === 'number') return id === undefined ? r : 0;
    return id === undefined ? Object.values(r).reduce((a, b) => a + b, 0) : (r[id] ?? 0);
  };
  const accounts = new Accounts({
    store,
    running,
    processes: (id) => running(id),
    stop: async (match) => {
      events.push(match ? 'stop-some' : 'stop');
      stopMatch = match ?? null;
    },
    onChanged: (e) => {
      if (e.reset) events.push(`reset:${e.reset}`);
      if (e.notify) events.push(e.notify);
    },
    spawnLogin: (e) => {
      env = e;
      proc = new FakeProc();
      return proc as unknown as ChildProcess;
    },
    ...opts.extraDeps,
  });
  accounts.init();
  return { store, accounts, events, proc: () => proc!, env: () => env!, stopMatch: () => stopMatch };
}

/** 添加一个已登录的账号，返回 id 和目录 */
function addAccount(a: ReturnType<typeof makeAccounts>, uuid: string, name: string, label = ''): { id: string; dir: string } {
  const login = a.accounts.startLogin({ label });
  const dir = a.env().CLAUDE_CONFIG_DIR!;
  loginFiles(dir, uuid, name);
  a.proc().exit(0);
  return { id: a.accounts.getLogin(login.loginId).accountId!, dir };
}

describe('Accounts', () => {
  it('登录添加账号、列表不含邮箱、设为默认账号后子进程带 CLAUDE_CONFIG_DIR，会话目录仍是基础目录', async () => {
    loginFiles(base, 'u-default', 'Main');
    const { accounts, events, proc, env, store } = makeAccounts();
    const login = accounts.startLogin({ label: '工作' });
    expect(login.status).toBe('starting');
    const dir = env().CLAUDE_CONFIG_DIR!;
    expect(path.dirname(dir)).toBe(root);
    proc().stdout.write('Opening browser...\n\x1b]8;;https://claude.com/cai/oauth/authorize?code=true&state=s\x07here\x1b]8;;\x07\n');
    await new Promise((r) => setImmediate(r));
    const st = accounts.getLogin(login.loginId);
    expect(st.status).toBe('waiting');
    expect(st.url).toBe('https://claude.com/cai/oauth/authorize?code=true&state=s');
    accounts.submitCode(login.loginId, 'abc#def');
    expect(proc().written).toBe('abc#def\n');
    loginFiles(dir, 'u-work', 'Work', 'max');
    proc().exit(0);
    const done = accounts.getLogin(login.loginId);
    expect(done.status).toBe('done');
    const id = done.accountId!;

    const list = accounts.list();
    expect(JSON.stringify(list)).not.toContain('@');
    expect(JSON.stringify(list)).not.toContain('u-work');
    expect(list.list.map((a) => [a.id, a.name, a.plan, a.active])).toEqual([
      [DEFAULT_ID, 'Main', 'Pro', true],
      [id, 'Work', 'Max', false],
    ]);
    expect(list.list[1]!.label).toBe('工作');

    accounts.setDefaultAccount(id);
    expect(events).toEqual(['refresh']); // 不整页刷新
    expect(activeConfigDir()).toBe(dir);
    expect(claudeEnv().CLAUDE_CONFIG_DIR).toBe(dir);
    expect(projectsDir()).toBe(path.join(base, 'projects'));
    expect(store.state.accounts.active).toBe(id);

    // 当前账号可以直接移除并回落到剩余可用账号；切回默认账号后再移除也正常
    accounts.setDefaultAccount(DEFAULT_ID);
    expect(activeConfigDir()).toBeNull();
    expect(claudeEnv().CLAUDE_CONFIG_DIR).toBe(base); // 默认账号沿用外部环境
    await accounts.remove(id);
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(path.join(base, 'projects'))).toBe(true);
    expect(fs.existsSync(path.join(base, 'settings.json'))).toBe(true);
  });

  it('设为默认账号：有执行中的会话也不排空、不停进程，只写 active 并通知刷新；已是默认账号什么都不做', async () => {
    loginFiles(base, 'u-default', 'Main');
    const a = makeAccounts({ running: { [DEFAULT_ID]: 2 } });
    const { accounts, events, store } = a;
    const work = addAccount(a, 'u-work', 'Work', '工作');
    events.length = 0;

    accounts.setDefaultAccount(work.id);
    expect(events).toEqual(['refresh']); // 没有 stop / reload
    expect(store.state.accounts.active).toBe(work.id);
    expect(activeConfigDir()).toBe(work.dir);
    events.length = 0;
    accounts.setDefaultAccount(work.id);
    expect(events).toEqual([]);
    expect(() => accounts.setDefaultAccount('nope')).toThrow(/不存在/);
    // list() 不再带 mode / autoSwitch
    const l = accounts.list() as unknown as Record<string, unknown>;
    expect('mode' in l).toBe(false);
    expect('autoSwitch' in l).toBe(false);
  });

  it('会话绑定账号：绑定的会话不随默认账号变；没绑定的跟默认账号；绑定失效回落默认', async () => {
    loginFiles(base, 'u-default', 'Main');
    const a = makeAccounts({ running: { [DEFAULT_ID]: 1 } });
    const { accounts, events, store } = a;
    const work = addAccount(a, 'u-work', 'Work', '工作');

    accounts.bind('s-old', DEFAULT_ID);
    accounts.setDefaultAccount(work.id); // 默认账号有会话在跑也不拦
    expect(events).toEqual(['refresh']);
    expect(activeConfigDir()).toBe(work.dir);
    expect(accounts.resolve('s-old')).toEqual({ id: DEFAULT_ID, dir: null });
    expect(accounts.resolve('s-new')).toEqual({ id: work.id, dir: work.dir });
    expect(accounts.displayName(work.id)).toBe('工作');
    expect(accounts.displayName(DEFAULT_ID)).toBe('Main');
    expect(accounts.boundAccount('s-old')).toBe(DEFAULT_ID);
    expect(accounts.boundAccount('s-new')).toBeNull();

    // 去掉绑定后跟默认账号
    accounts.unbind('s-old');
    expect(accounts.resolve('s-old')).toEqual({ id: work.id, dir: work.dir });
    expect(store.state.accounts.sessions['s-old']).toBeUndefined();
  });

  it('resolve：绑定账号停用 / 未登录 / 目录没了都回落默认账号，不改绑定', async () => {
    loginFiles(base, 'u-default', 'Main');
    const a = makeAccounts();
    const { accounts, store } = a;
    const w1 = addAccount(a, 'u-w1', 'W1');
    const w2 = addAccount(a, 'u-w2', 'W2');
    accounts.setDefaultAccount(w2.id);
    accounts.bind('s1', w1.id);
    expect(accounts.resolve('s1')).toEqual({ id: w1.id, dir: w1.dir });

    store.setAccountDisabled('claude', w1.id, true);
    expect(accounts.resolve('s1')).toEqual({ id: w2.id, dir: w2.dir });
    store.setAccountDisabled('claude', w1.id, false);
    expect(accounts.resolve('s1').id).toBe(w1.id);

    accounts.invalidateLoginCache();
    fs.rmSync(path.join(w1.dir, '.credentials.json'));
    accounts.invalidateLoginCache();
    expect(accounts.resolve('s1').id).toBe(w2.id);
    loginFiles(w1.dir, 'u-w1', 'W1');
    accounts.invalidateLoginCache();
    expect(accounts.resolve('s1').id).toBe(w1.id);
    expect(store.state.accounts.sessions.s1).toBe(w1.id);

    fs.rmSync(w1.dir, { recursive: true, force: true });
    accounts.invalidateLoginCache();
    expect(accounts.resolve('s1').id).toBe(w2.id);
  });

  it('有执行中会话的账号不能移除；移除后绑定它的会话改用当前账号', async () => {
    loginFiles(base, 'u-default', 'Main');
    const running: Record<string, number> = {};
    const a = makeAccounts({ running });
    const { accounts, events, store } = a;
    const two = addAccount(a, 'u-2', 'Two');
    accounts.bind('s1', two.id);
    expect(accounts.resolve('s1').id).toBe(two.id);
    running[two.id] = 1;
    await expect(accounts.remove(two.id)).rejects.toThrow(/正在执行/);
    running[two.id] = 0;
    events.length = 0;
    await accounts.remove(two.id);
    expect(events).toEqual([`reset:${two.id}`, 'refresh']);
    // 保留会话绑定以供前端提示 accountMissing，同时 resolve 回落当前账号
    expect(store.state.accounts.sessions).toEqual({ s1: two.id });
    expect(accounts.sessionAccountState('s1')).toEqual({ id: two.id, missing: true });
    expect(accounts.resolve('s1')).toEqual({ id: DEFAULT_ID, dir: null });
  });

  it('重复添加同一账号失败并清理目录；取消登录也清理目录', async () => {
    loginFiles(base, 'u-default', 'Main');
    const { accounts, proc, env } = makeAccounts();
    const l1 = accounts.startLogin({});
    const d1 = env().CLAUDE_CONFIG_DIR!;
    loginFiles(d1, 'u-default', 'Main');
    proc().exit(0);
    expect(accounts.getLogin(l1.loginId)).toMatchObject({ status: 'failed', error: '该账号已经添加过了' });
    expect(fs.existsSync(d1)).toBe(false);
    expect(fs.existsSync(path.join(base, 'projects'))).toBe(true);

    const l2 = accounts.startLogin({});
    const d2 = env().CLAUDE_CONFIG_DIR!;
    expect(() => accounts.startLogin({})).toThrow(/已有一个登录/);
    accounts.cancelLogin(l2.loginId);
    expect(accounts.getLogin(l2.loginId).status).toBe('failed');
    expect(fs.existsSync(d2)).toBe(false);
    expect(accounts.list().list).toHaveLength(1);
  });

  it('未登录的账号不能设为默认', async () => {
    const { accounts } = makeAccounts();
    expect(() => accounts.setDefaultAccount('nope')).toThrow(/不存在/);
  });

  it('API 账号：添加后列表不含密钥、切换后子进程带 API Key / Base URL，修改时留空密钥沿用原来的', async () => {
    loginFiles(base, 'u-default', 'Main');
    const saved = { key: process.env.ANTHROPIC_API_KEY, url: process.env.ANTHROPIC_BASE_URL };
    process.env.ANTHROPIC_API_KEY = 'outer-key';
    process.env.ANTHROPIC_BASE_URL = 'https://outer.test';
    try {
      const { accounts, events } = makeAccounts();
      await expect(accounts.saveApi({ baseUrl: 'ftp://x', apiKey: 'k' })).rejects.toThrow(/Base URL/);
      await expect(accounts.saveApi({ baseUrl: '' })).rejects.toThrow(/API Key/);
      const id = await accounts.saveApi({ label: '代理', baseUrl: ' https://proxy.test/api/ ', apiKey: 'sk-secret-123456', authType: 'authToken' });
      await expect(accounts.saveApi({ baseUrl: 'https://proxy.test/api', apiKey: 'sk-secret-123456' })).rejects.toThrow(/已经添加过/);

      const list = accounts.list();
      expect(JSON.stringify(list)).not.toContain('sk-secret');
      const e = list.list.find((a) => a.id === id)!;
      expect(e).toMatchObject({ name: '代理', plan: 'API', loggedIn: true, api: { baseUrl: 'https://proxy.test/api', authType: 'authToken', keyHint: '3456' } });
      expect(accounts.displayName(id)).toBe('代理');
      expect(() => accounts.startLogin({ accountId: id })).toThrow(/不需要登录/);

      accounts.setDefaultAccount(id);
      let env = claudeEnv();
      expect(env.ANTHROPIC_AUTH_TOKEN).toBe('sk-secret-123456');
      expect(env.ANTHROPIC_API_KEY).toBeUndefined(); // 外部环境的同名变量被去掉
      expect(env.ANTHROPIC_BASE_URL).toBe('https://proxy.test/api');

      // 修改：密钥留空沿用，Base URL 留空 = 官方地址
      events.length = 0;
      await accounts.saveApi({ id, baseUrl: '', apiKey: '', authType: 'apiKey' });
      expect(events).toEqual([`reset:${id}`, 'refresh']);
      env = claudeEnv();
      expect(env.ANTHROPIC_API_KEY).toBe('sk-secret-123456');
      expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(accounts.list().list.find((a) => a.id === id)!.name).toBe('代理');

      // 默认账号 / OAuth 账号不受影响，也不能改成 API 账号
      accounts.setDefaultAccount(DEFAULT_ID);
      expect(claudeEnv().ANTHROPIC_API_KEY).toBe('outer-key');
      await expect(accounts.saveApi({ id: DEFAULT_ID, apiKey: 'x' })).rejects.toThrow(/默认账号/);
      await accounts.remove(id);
      expect(accounts.list().list).toHaveLength(1);
    } finally {
      if (saved.key === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = saved.key;
      if (saved.url === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = saved.url;
    }
  });

  it('API 账号：有执行中的会话时不能修改', async () => {
    const running: Record<string, number> = {};
    const { accounts } = makeAccounts({ running });
    const id = await accounts.saveApi({ apiKey: 'sk-1' });
    running[id] = 1;
    await expect(accounts.saveApi({ id, apiKey: 'sk-2' })).rejects.toThrow(/正在执行/);
  });

  it('uuid 缺失时用邮箱哈希兜底判重，且不泄露邮箱', () => {
    // 默认账号只有 emailAddress，没有 accountUuid
    writeJson(path.join(base, '.credentials.json'), { claudeAiOauth: { accessToken: 'a', refreshToken: 'r', subscriptionType: 'pro' } });
    writeJson(path.join(base, '.claude.json'), { oauthAccount: { displayName: 'Main', emailAddress: 'Alice@Example.COM' } });

    const { accounts, proc, env } = makeAccounts();
    // 新登录的账号带 accountUuid 且邮箱大小写/空格不同，仍应命中邮箱兜底判重
    const l1 = accounts.startLogin({});
    const d1 = env().CLAUDE_CONFIG_DIR!;
    writeJson(path.join(d1, '.credentials.json'), { claudeAiOauth: { accessToken: 'b', refreshToken: 'r2', subscriptionType: 'pro' } });
    writeJson(path.join(d1, '.claude.json'), { oauthAccount: { accountUuid: 'u-alice', displayName: 'Alice', emailAddress: ' alice@example.com ' } });
    proc().exit(0);

    const st1 = accounts.getLogin(l1.loginId);
    expect(st1).toMatchObject({ status: 'failed', error: '该账号已经添加过了' });
    expect(JSON.stringify(st1)).not.toContain('alice');
    expect(fs.existsSync(d1)).toBe(false);
    expect(accounts.list().list).toHaveLength(1);
  });

  it('重新登录成另一个已存在账号时拒绝并回滚恢复原凭据，不产生重复条目', () => {
    loginFiles(base, 'u-default', 'Main');
    const a = makeAccounts();
    const { accounts, proc, env, events } = a;
    const work = addAccount(a, 'u-work', 'Work', '工作');
    // 在工作账号的 .claude.json 里放入自定义字段，验证回滚不破坏其它配置
    const workJsonPath = path.join(work.dir, '.claude.json');
    const workJson = readJson(workJsonPath);
    workJson.customKeep = 'stay';
    writeJson(workJsonPath, workJson);

    // 1) 非默认账号重新登录成了默认账号 -> 失败并恢复原凭据
    events.length = 0;
    const relogin = accounts.startLogin({ accountId: work.id });
    expect(env().CLAUDE_CONFIG_DIR).toBe(work.dir);
    // 模拟 CLI 覆盖了目录里的凭据与 oauthAccount
    writeJson(path.join(work.dir, '.credentials.json'), { claudeAiOauth: { accessToken: 'new-dup', refreshToken: 'r-dup', subscriptionType: 'max' } });
    writeJson(workJsonPath, { ...readJson(workJsonPath), oauthAccount: { accountUuid: 'u-default', displayName: 'Main', emailAddress: 'Main@x.test' } });
    proc().exit(0);

    const st = accounts.getLogin(relogin.loginId);
    expect(st.status).toBe('failed');
    expect(st.error).toContain('已经添加过');
    // 原凭据与 oauthAccount 均已恢复，customKeep 保留
    expect(readJson(path.join(work.dir, '.credentials.json')).claudeAiOauth.accessToken).toBe('a');
    expect(readJson(workJsonPath).oauthAccount.accountUuid).toBe('u-work');
    expect(readJson(workJsonPath).customKeep).toBe('stay');
    expect(events).toEqual([]);
    expect(accounts.list().list).toHaveLength(2);

    // 2) 默认账号重新登录成了工作账号 -> 同样失败并恢复默认账号原凭据
    const defRelogin = accounts.startLogin({ accountId: DEFAULT_ID });
    writeJson(path.join(base, '.credentials.json'), { claudeAiOauth: { accessToken: 'hijack', refreshToken: 'r', subscriptionType: 'max' } });
    writeJson(path.join(base, '.claude.json'), { oauthAccount: { accountUuid: 'u-work', displayName: 'Work', emailAddress: 'Work@x.test' } });
    proc().exit(0);

    expect(accounts.getLogin(defRelogin.loginId).status).toBe('failed');
    expect(readJson(path.join(base, '.credentials.json')).claudeAiOauth.accessToken).toBe('a');
    expect(readJson(path.join(base, '.claude.json')).oauthAccount.accountUuid).toBe('u-default');
    expect(accounts.list().list).toHaveLength(2);
  });

  it('历史重复条目在 list() 去重显示（当前 > 默认 > 最早），不静默删除目录且仍可移除', async () => {
    loginFiles(base, 'u-default', 'Main');
    const a = makeAccounts();
    const { accounts, store } = a;

    // 构造历史遗留的重复条目：dupDef 与默认账号同 uuid；dup1/dup2 互为重复；unauth1/unauth2 未登录
    const mkHist = (id: string, createdAt: number, label: string, uuid?: string) => {
      const dir = path.join(root, id);
      fs.mkdirSync(dir, { recursive: true });
      if (uuid) loginFiles(dir, uuid, label);
      store.state.accounts.list.push({ id, label, dir, createdAt });
      return dir;
    };
    const dirDupDef = mkHist('dupdef01', 100, '重复默认', 'u-default');
    const dirOld = mkHist('dupold01', 200, '早号', 'u-same');
    const dirNew = mkHist('dupnew01', 300, '晚号', 'u-same');
    mkHist('unauth01', 400, '未登1');
    mkHist('unauth02', 500, '未登2');

    // 默认账号是当前：保留 default（隐藏 dupdef01），保留最早的 dupold01（隐藏 dupnew01），两个未登录都保留
    expect(accounts.list().list.map((x) => x.id)).toEqual([DEFAULT_ID, 'dupold01', 'unauth01', 'unauth02']);
    // 不静默删除磁盘目录或底层列表
    expect(fs.existsSync(dirDupDef)).toBe(true);
    expect(fs.existsSync(dirNew)).toBe(true);
    expect(store.state.accounts.list).toHaveLength(5);

    // 若当前活跃账号切换到了 dupnew01：优先显示当前活跃的 dupnew01（隐藏 dupold01）
    accounts.setDefaultAccount('dupnew01');
    expect(accounts.list().list.map((x) => x.id)).toEqual([DEFAULT_ID, 'dupnew01', 'unauth01', 'unauth02']);
    expect(accounts.list().list.find((x) => x.id === 'dupnew01')?.active).toBe(true);

    // 隐藏的重复条目仍允许通过 remove 显式清理
    await accounts.remove('dupdef01');
    expect(fs.existsSync(dirDupDef)).toBe(false);
    expect(fs.existsSync(dirOld)).toBe(true);
  });

  it('API 账号：修改为与其它 API 账号相同的 Base URL + Key 时拒绝（409）', async () => {
    const { accounts } = makeAccounts();
    const id1 = await accounts.saveApi({ label: 'A', baseUrl: 'https://a.test', apiKey: 'sk-aaa' });
    const id2 = await accounts.saveApi({ label: 'B', baseUrl: 'https://b.test', apiKey: 'sk-bbb' });
    await expect(accounts.saveApi({ id: id2, baseUrl: 'https://a.test', apiKey: 'sk-aaa' })).rejects.toThrow(/已经添加过/);
    // 改自己的备注名不受影响
    await expect(accounts.saveApi({ id: id1, label: 'A2', baseUrl: 'https://a.test', apiKey: '' })).resolves.toBe(id1);
  });

  it('stripAnsi / findLoginUrl', () => {
    expect(stripAnsi('\x1b[1mA\x1b[0m')).toBe('A');
    expect(findLoginUrl('go http://evil/oauth/authorize?x')).toBeNull();
    expect(findLoginUrl('url: https://claude.com/cai/oauth/authorize?a=1&b=2 then')).toBe('https://claude.com/cai/oauth/authorize?a=1&b=2');
  });

  it('subscribedAt / loginExpiresAt：正常读取并下发，非法值 / API / 未登录不下发，不泄露令牌', async () => {
    const subIso = '2026-11-09T08:30:00.000Z';
    const expMs = 1_800_000_000_000;
    writeJson(path.join(base, '.credentials.json'), {
      claudeAiOauth: { accessToken: 'tok-secret-a', refreshToken: 'tok-secret-r', subscriptionType: 'pro', refreshTokenExpiresAt: expMs },
    });
    writeJson(path.join(base, '.claude.json'), {
      oauthAccount: { accountUuid: 'u-default', displayName: 'Main', emailAddress: 'main@x.test', subscriptionCreatedAt: subIso },
    });

    const a = makeAccounts();
    const { accounts, store } = a;

    // 非法时间值的已登录账号
    const badDir = path.join(root, 'bad01');
    fs.mkdirSync(badDir, { recursive: true });
    writeJson(path.join(badDir, '.credentials.json'), {
      claudeAiOauth: { accessToken: 'tok-b', refreshToken: 'tok-r', subscriptionType: 'max', refreshTokenExpiresAt: -5 },
    });
    writeJson(path.join(badDir, '.claude.json'), {
      oauthAccount: { accountUuid: 'u-bad', displayName: 'BadTime', subscriptionCreatedAt: 'not-a-date' },
    });
    store.state.accounts.list.push({ id: 'bad01', label: '', dir: badDir, createdAt: 100 });

    // 未登录但 .claude.json 里残留 subscriptionCreatedAt 的账号
    const unauthDir = path.join(root, 'unauth01');
    fs.mkdirSync(unauthDir, { recursive: true });
    writeJson(path.join(unauthDir, '.credentials.json'), { claudeAiOauth: { refreshTokenExpiresAt: expMs } });
    writeJson(path.join(unauthDir, '.claude.json'), { oauthAccount: { displayName: 'LoggedOut', subscriptionCreatedAt: subIso } });
    store.state.accounts.list.push({ id: 'unauth01', label: '未登录', dir: unauthDir, createdAt: 200 });

    // API 账号
    const apiId = await accounts.saveApi({ label: '代理', baseUrl: 'https://api.test', apiKey: 'sk-key-1234' });

    const res = accounts.list();
    expect(JSON.stringify(res)).not.toContain('tok-secret');
    const def = res.list.find((x) => x.id === DEFAULT_ID)!;
    expect(def.subscribedAt).toBe(Date.parse(subIso));
    expect(def.loginExpiresAt).toBe(expMs);

    const bad = res.list.find((x) => x.id === 'bad01')!;
    expect(bad.subscribedAt).toBeUndefined();
    expect(bad.loginExpiresAt).toBeUndefined();

    const unauth = res.list.find((x) => x.id === 'unauth01')!;
    expect(unauth.loggedIn).toBe(false);
    expect(unauth.subscribedAt).toBeUndefined();
    expect(unauth.loginExpiresAt).toBeUndefined();

    const apiAcc = res.list.find((x) => x.id === apiId)!;
    expect(apiAcc.subscribedAt).toBeUndefined();
    expect(apiAcc.loginExpiresAt).toBeUndefined();
  });

  it('duplicates 计数与 dedupe()：清理隐藏重复项（含会话解绑）、跳过默认/登录中/有执行中会话，且不碰保留项', async () => {
    loginFiles(base, 'u-default', 'Main');
    const running: Record<string, number> = {};
    const a = makeAccounts({ running });
    const { accounts, store, events } = a;

    // 无重复时省略 duplicates，dedupe 返回 0/0
    expect(accounts.list().duplicates).toBeUndefined();
    expect(await accounts.dedupe()).toEqual({ removed: 0, skipped: 0 });
    expect(events).toEqual([]);

    const mkHist = (id: string, createdAt: number, label: string, uuid: string) => {
      const dir = path.join(root, id);
      fs.mkdirSync(dir, { recursive: true });
      loginFiles(dir, uuid, label);
      store.state.accounts.list.push({ id, label, dir, createdAt });
      return dir;
    };
    // 1) 与默认账号重复的 dupdef01（设为当前活跃 -> 此时默认账号 default 被隐藏，dedupe 时默认账号不可删应计入 skipped）
    const dirDupDef = mkHist('dupdef01', 100, '同默认', 'u-default');
    // 2) u-same 组：保留最早的 keep0001；隐藏可删的 rm000001、执行中的 busy0001、登录中的 login001
    const dirKeep = mkHist('keep0001', 200, '保留早号', 'u-same');
    const dirRm = mkHist('rm000001', 300, '可删重复', 'u-same');
    const dirBusy = mkHist('busy0001', 400, '执行中重复', 'u-same');
    const dirLogin = mkHist('login001', 500, '登录中重复', 'u-same');

    accounts.setDefaultAccount('dupdef01');
    accounts.bind('s-bound', 'rm000001');
    running['busy0001'] = 1;
    const loginJob = accounts.startLogin({ accountId: 'login001' });

    // 隐藏项：default、rm000001、busy0001、login001 共 4 个
    const before = accounts.list();
    expect(before.list.map((x) => x.id)).toEqual(['dupdef01', 'keep0001']);
    expect(before.duplicates).toBe(4);

    events.length = 0;
    const r1 = await accounts.dedupe();
    expect(r1).toEqual({ removed: 1, skipped: 3 });
    // 可删重复项目录被删、绑定保留（accountMissing=true）且 resolve 回落当前账号、触发 reset + refresh
    expect(fs.existsSync(dirRm)).toBe(false);
    expect(store.state.accounts.sessions['s-bound']).toBe('rm000001');
    expect(accounts.sessionAccountState('s-bound')).toEqual({ id: 'rm000001', missing: true });
    expect(accounts.resolve('s-bound').id).toBe('dupdef01');
    expect(events).toEqual(['reset:rm000001', 'refresh']);
    // 保留显示的条目和被跳过的条目毫发无损
    expect(fs.existsSync(dirDupDef)).toBe(true);
    expect(fs.existsSync(dirKeep)).toBe(true);
    expect(fs.existsSync(dirBusy)).toBe(true);
    expect(fs.existsSync(dirLogin)).toBe(true);
    expect(accounts.list().duplicates).toBe(3);

    // 解除执行中与登录中，再切回默认账号后，剩余 3 个重复项（dupdef01 / busy0001 / login001）均可清掉
    running['busy0001'] = 0;
    accounts.cancelLogin(loginJob.loginId);
    accounts.setDefaultAccount(DEFAULT_ID);
    expect(accounts.list().duplicates).toBe(3);

    const r2 = await accounts.dedupe();
    expect(r2).toEqual({ removed: 3, skipped: 0 });
    expect(accounts.list().duplicates).toBeUndefined();
    expect(accounts.list().list.map((x) => x.id)).toEqual([DEFAULT_ID, 'keep0001']);
    expect(fs.existsSync(dirKeep)).toBe(true);
  });

  it('HTTP POST /api/accounts/dedupe 返回 AccountDedupeResult 并同步更新 GET /api/accounts 的 duplicates', async () => {
    loginFiles(base, 'u-default', 'Main');
    const a = makeAccounts();
    const { accounts, store } = a;
    const dirDup = path.join(root, 'httpdup1');
    fs.mkdirSync(dirDup, { recursive: true });
    loginFiles(dirDup, 'u-default', '重复');
    store.state.accounts.list.push({ id: 'httpdup1', label: '重复', dir: dirDup, createdAt: 100 });

    const token = 'test-token-claude';
    let port = 0;
    const handler = createHandler({
      port: () => port,
      version: '0.0.0',
      webDist: null,
      workspaces: new Workspaces(store),
      sessions: {} as any,
      manager: { runningCount: () => 0 } as any,
      account: { get: async () => null },
      usage: { get: async () => null },
      store,
      previews: {} as any,
      pins: {} as any,
      trash: {} as any,
      pricing: { table: () => ({}) as any },
      accounts,
      authToken: token,
    });
    const srv = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    port = (srv.address() as AddressInfo).port;
    const req = async (method: string, urlPath: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
        method,
        headers: { 'x-cosyee-token': token, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: r.status, json: await r.json() };
    };
    try {
      const l0 = await req('GET', '/api/accounts');
      expect(l0.status).toBe(200);
      expect(l0.json.duplicates).toBe(1);

      const d = await req('POST', '/api/accounts/dedupe', {});
      expect(d.status).toBe(200);
      expect(d.json).toEqual({ removed: 1, skipped: 0 });

      const l1 = await req('GET', '/api/accounts');
      expect(l1.status).toBe(200);
      expect(l1.json.duplicates).toBeUndefined();
      expect(fs.existsSync(dirDup)).toBe(false);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('\u8fc1\u79fb\uff1a\u65e7 pins / mode \u5e76\u5165\u4f1a\u8bdd\u7ed1\u5b9a\uff08pin \u8986\u76d6\u3001once \u53ea\u8865\u7a7a\u7f3a\uff09\uff0c\u4e4b\u540e\u4e22\u5f03\u5b57\u6bb5\uff1b\u91cd\u590d\u8fc1\u79fb\u7ed3\u679c\u4e0d\u53d8\uff0c\u574f\u6570\u636e\u8fc7\u6ee4', () => {
    const accDir = path.join(root, 'acc1');
    fs.mkdirSync(accDir, { recursive: true });
    const stateFile = path.join(tmp, 'pins-state.json');
    const S = (n: number) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
    writeJson(stateFile, {
      autoSwitchAccount: false,
      accounts: {
        list: [{ id: 'acc1', label: 'A1', dir: accDir, createdAt: 100 }],
        active: null,
        mode: 'parallel',
        sessions: { [S(1)]: 'default', [S(2)]: 'default', [S(3)]: 'acc1' },
        pins: {
          [S(1)]: { account: 'acc1', kind: 'pin' }, // pin \u8986\u76d6\u5df2\u6709\u7ed1\u5b9a
          [S(2)]: { account: 'acc1', kind: 'once' }, // once \u4e0d\u8986\u76d6\u5df2\u6709\u7ed1\u5b9a
          [S(4)]: { account: 'acc1', kind: 'once' }, // once \u6ca1\u6709\u7ed1\u5b9a\u65f6\u5199\u5165
          [S(5)]: { account: 'default', kind: 'pin' },
          'bad-missing-acc': { account: 'nope', kind: 'pin' },
          'bad-kind': { account: 'acc1', kind: 'invalid' },
          'bad/id': { account: 'acc1', kind: 'pin' },
          'bad-val': 'not-an-object',
        },
      },
    });
    const store = new StateStore(stateFile);
    const expected = { [S(1)]: 'acc1', [S(2)]: 'default', [S(3)]: 'acc1', [S(4)]: 'acc1', [S(5)]: 'default' };
    expect(store.state.accounts.sessions).toEqual(expected);
    const acc = store.state.accounts as unknown as Record<string, unknown>;
    expect('pins' in acc).toBe(false);
    expect('mode' in acc).toBe(false);
    expect('autoSwitchAccount' in (store.state as unknown as Record<string, unknown>)).toBe(false);

    // \u5e42\u7b49\uff1a\u628a\u8fc1\u79fb\u540e\u7684\u72b6\u6001\u518d\u8bfb\u4e00\u904d\u7ed3\u679c\u4e0d\u53d8
    const again = path.join(tmp, 'pins-state2.json');
    writeJson(again, { accounts: store.state.accounts });
    expect(new StateStore(again).state.accounts).toEqual(store.state.accounts);
  });

  it('MCP \u540c\u6b65\uff1a\u9ed8\u8ba4\u8d26\u53f7\u6709\u8fdb\u7a0b\u65f6\u63a8\u8fdf\uff0c\u8fdb\u7a0b\u6570\u5f52\u96f6\u65f6\u8865\u505a\uff1b\u5176\u5b83\u8d26\u53f7\u5f52\u96f6\u65f6\u540c\u6b65\u81ea\u5df1', async () => {
    loginFiles(base, 'u-default', 'Main');
    const masterFile = path.join(base, '.claude.json');
    writeJson(masterFile, { oauthAccount: { accountUuid: 'u-default', displayName: 'Main' }, mcpServers: { a: { command: 'a' } } });
    const running: Record<string, number> = { [DEFAULT_ID]: 1 };
    const a = makeAccounts({ running });
    const { accounts } = a;
    const w = addAccount(a, 'u-w', 'W'); // \u6dfb\u52a0\u65f6\u9ed8\u8ba4\u8d26\u53f7\u6709\u8fdb\u7a0b\uff1a\u540c\u6b65\u88ab\u63a8\u8fdf
    expect(readJson(path.join(w.dir, '.claude.json')).mcpServers).toBeUndefined();

    // \u9ed8\u8ba4\u8d26\u53f7\u8fd8\u6709\u8fdb\u7a0b\uff1a\u4ecd\u7136\u4e0d\u540c\u6b65
    accounts.onProcessesIdle(DEFAULT_ID);
    expect(readJson(path.join(w.dir, '.claude.json')).mcpServers).toBeUndefined();

    // \u9ed8\u8ba4\u8d26\u53f7\u8fdb\u7a0b\u6570\u5f52\u96f6\uff1a\u8865\u505a
    running[DEFAULT_ID] = 0;
    accounts.onProcessesIdle(DEFAULT_ID);
    expect(readJson(path.join(w.dir, '.claude.json')).mcpServers).toEqual({ a: { command: 'a' } });

    // \u5176\u5b83\u8d26\u53f7\uff1a\u4e3b\u6587\u4ef6\u6539\u4e86 MCP\uff0c\u8be5\u8d26\u53f7\u8fd8\u6709\u8fdb\u7a0b\u65f6\u4e0d\u540c\u6b65\uff0c\u5f52\u96f6\u540e\u540c\u6b65
    writeJson(masterFile, { ...readJson(masterFile), mcpServers: { a: { command: 'a' }, b: { command: 'b' } } });
    running[w.id] = 1;
    accounts.onProcessesIdle(w.id);
    expect(readJson(path.join(w.dir, '.claude.json')).mcpServers.b).toBeUndefined();
    running[w.id] = 0;
    accounts.onProcessesIdle(w.id);
    expect(readJson(path.join(w.dir, '.claude.json')).mcpServers.b).toEqual({ command: 'b' });
    // \u5f52\u96f6\u901a\u77e5\u4e0d\u8ba4\u8bc6\u7684\u8d26\u53f7\u4e0d\u62a5\u9519
    expect(() => accounts.onProcessesIdle('nope')).not.toThrow();
  });

  it('init\uff1a\u542f\u52a8\u65f6\u5bf9\u6240\u6709\u5f53\u524d\u6ca1\u6709\u8fdb\u7a0b\u7684\u8d26\u53f7\u8865\u94fe\u63a5\u5e76\u540c\u6b65 MCP\uff08\u4e0d\u53ea\u5f53\u524d\u8d26\u53f7\uff09\uff0c\u76ee\u5f55\u6ca1\u4e86\u7684\u8d26\u53f7\u4e0d\u91cd\u5efa', () => {
    loginFiles(base, 'u-default', 'Main');
    writeJson(path.join(base, '.claude.json'), { oauthAccount: { accountUuid: 'u-default', displayName: 'Main' }, mcpServers: { a: { command: 'a' } } });
    const w1 = path.join(root, 'w1');
    const w2 = path.join(root, 'w2');
    const gone = path.join(root, 'gone');
    for (const [d, n] of [[w1, 'W1'], [w2, 'W2']] as const) loginFiles(d, `u-${n}`, n);
    writeJson(path.join(tmp, 'state.json'), {
      accounts: {
        list: [
          { id: 'ww01', label: '', dir: w1, createdAt: 1 },
          { id: 'ww02', label: '', dir: w2, createdAt: 2 },
          { id: 'gone', label: '', dir: gone, createdAt: 3 },
        ],
        active: null,
        sessions: {},
      },
    });
    makeAccounts();
    expect(readJson(path.join(w1, '.claude.json')).mcpServers).toEqual({ a: { command: 'a' } });
    expect(readJson(path.join(w2, '.claude.json')).mcpServers).toEqual({ a: { command: 'a' } });
    expect(fs.existsSync(gone)).toBe(false);
  });

  it('通用模型映射：CodeBuddy 主账号保存后 modelsCustom 读回 true、恢复默认写回常量；路由 404 / 400 / 200', async () => {
    loginFiles(base, 'u-default', 'Main');
    const a = makeAccounts({ extraDeps: { codebuddyBaseUrl: () => 'http://127.0.0.1:1/codebuddy' } });
    const { accounts, store } = a;
    const plain = addAccount(a, 'u-plain', 'Plain');
    const cbId = await accounts.addCodeBuddyMain('cb1', '', 'cbk_test', DEFAULT_CODEBUDDY_MODEL_MAP);
    const cbDir = store.state.accounts.list.find((x) => x.id === cbId)!.dir;
    let listed: string[] = ['glm-5.2', 'kimi-k2'];
    accounts.registerModelMapSource({
      id: 'codebuddy',
      label: 'CodeBuddy 网关',
      autoUpdates: false,
      match: (c) => !!c.codebuddy,
      list: async () => listed,
      restore: (id) => accounts.replaceModelMap(id, DEFAULT_CODEBUDDY_MODEL_MAP),
    });
    expect(accounts.list().list.find((x) => x.id === cbId)!.modelMap).toEqual({ custom: false, autoUpdates: false, source: 'codebuddy' });
    expect(accounts.list().list.find((x) => x.id === plain.id)!.modelMap).toBeUndefined();

    const custom = { alias: { opus: { id: 'kimi-k2' } } };
    await accounts.saveModelMap(cbId, custom);
    expect(readApiConfig(cbDir)).toMatchObject({ models: custom, modelsCustom: true });
    expect(accounts.list().list.find((x) => x.id === cbId)!.modelMap).toEqual({ custom: true, autoUpdates: false, source: 'codebuddy' });
    await expect(accounts.saveModelMap(cbId, {})).rejects.toMatchObject({ status: 400 });
    await expect(accounts.saveModelMap(plain.id, custom)).rejects.toMatchObject({ status: 400 });
    await expect(accounts.saveModelMap('nope', custom)).rejects.toMatchObject({ status: 404 });

    await accounts.saveModelMap(cbId, null);
    const back = readApiConfig(cbDir)!;
    expect(back.modelsCustom).toBeUndefined();
    expect(back.models).toEqual(DEFAULT_CODEBUDDY_MODEL_MAP);

    const token = 'tok';
    let port = 0;
    const handler = createHandler({
      port: () => port, version: '0.0.0', webDist: null, workspaces: new Workspaces(store), sessions: {} as any,
      manager: { runningCount: () => 0 } as any, account: { get: async () => null }, usage: { get: async () => null },
      store, previews: {} as any, pins: {} as any, trash: {} as any, pricing: { table: () => ({}) as any }, accounts, authToken: token,
    });
    const srv = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    port = (srv.address() as AddressInfo).port;
    const req = async (method: string, urlPath: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
        method,
        headers: { 'x-cosyee-token': token, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: r.status, json: await r.json() };
    };
    try {
      expect((await req('GET', '/api/accounts/model-map')).status).toBe(400);
      expect((await req('GET', '/api/accounts/model-map?account=nope')).status).toBe(404);
      expect((await req('GET', `/api/accounts/model-map?account=${plain.id}`)).status).toBe(400);
      const ok = await req('GET', `/api/accounts/model-map?account=${cbId}`);
      expect(ok.status).toBe(200);
      expect(ok.json).toEqual({ source: { label: 'CodeBuddy 网关', autoUpdates: false }, models: listed });
      expect((await req('POST', '/api/accounts/model-map', { account: cbId })).status).toBe(400);
      expect((await req('POST', '/api/accounts/model-map', { account: cbId, models: custom })).status).toBe(200);
      expect(readApiConfig(cbDir)!.modelsCustom).toBe(true);
      expect((await req('POST', '/api/accounts/model-map', { account: cbId, models: null })).status).toBe(200);
      expect(readApiConfig(cbDir)!.models).toEqual(DEFAULT_CODEBUDDY_MODEL_MAP);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
  it('API 类型标签：旧数据按来源推断、手动改写、清空后不再推断、apiTagOf 与保存', async () => {
    loginFiles(base, 'u-default', 'Main');
    const a = makeAccounts({ extraDeps: { codebuddyBaseUrl: () => 'http://127.0.0.1:1/codebuddy', codebuddyInfo: () => ({ name: '我的 CB', loggedIn: true }) } });
    const { accounts, store } = a;
    const apiId = await accounts.saveApi({ baseUrl: 'https://x.test', apiKey: 'sk-aaaaaaaaaa', label: 'A' });
    const tagged = await accounts.saveApi({ baseUrl: 'https://y.test', apiKey: 'sk-bbbbbbbbbb', tag: ' WB ' });
    const cbId = await accounts.addCodeBuddyMain('cb1', '', 'cbk_test', DEFAULT_CODEBUDDY_MODEL_MAP);
    const cbEntry = store.state.accounts.list.find((x) => x.id === cbId)!;
    // 主账号：备注取 CodeBuddy 账号名，tag = wb
    expect(cbEntry.label).toBe('我的 CB');
    expect(readApiConfig(cbEntry.dir)!.tag).toBe('wb');
    expect(accounts.apiTagOf(apiId)).toBeNull();
    expect(accounts.apiTagOf(tagged)).toBe('wb');
    expect(accounts.apiTagOf(cbId)).toBe('wb');
    expect(accounts.apiTagOf('nope')).toBeNull();
    // 旧数据（没有 tag 字段）推断
    const raw = JSON.parse(fs.readFileSync(path.join(cbEntry.dir, 'cosyee-api.json'), 'utf8'));
    delete raw.tag;
    fs.writeFileSync(path.join(cbEntry.dir, 'cosyee-api.json'), JSON.stringify(raw));
    expect(accounts.apiTagOf(cbId)).toBe('wb');
    // 只改类型：托管账号也行；空 = 清空且不再推断
    accounts.setApiTag(cbId, 'Team-1');
    expect(accounts.list().list.find((x) => x.id === cbId)!.apiTag).toBe('team-1');
    accounts.setApiTag(cbId, '');
    expect(accounts.apiTagOf(cbId)).toBeNull();
    expect(accounts.list().list.find((x) => x.id === cbId)!.apiTag).toBeUndefined();
    expect(() => accounts.setApiTag(cbId, 'bad tag!')).toThrow();
    expect(() => accounts.setApiTag(cbId, 'x'.repeat(17))).toThrow();
    expect(() => accounts.setApiTag('nope', 'a')).toThrow();
    // 重复生成主账号复用原账号，不覆盖用户改过的类型
    expect(await accounts.addCodeBuddyMain('cb1', '', 'cbk_other', DEFAULT_CODEBUDDY_MODEL_MAP)).toBe(cbId);
    expect(accounts.apiTagOf(cbId)).toBeNull();
    // 普通 API 改配置不丢 tag，显式清空生效
    await accounts.saveApi({ id: tagged, baseUrl: 'https://y.test', label: 'B' });
    expect(accounts.apiTagOf(tagged)).toBe('wb');
    await accounts.saveApi({ id: tagged, baseUrl: 'https://y.test', tag: '' });
    expect(accounts.apiTagOf(tagged)).toBeNull();
  });

  it('类型组映射：账号单独配置 > 组映射 > 账号自身默认映射；env 与列表下发同一份，改组映射 / 改类型会停空闲进程、有执行中会话则拒绝', async () => {
    loginFiles(base, 'u-default', 'Main');
    const a = makeAccounts({ extraDeps: { codebuddyBaseUrl: () => 'http://127.0.0.1:1/codebuddy', codebuddyInfo: () => ({ name: 'CB', loggedIn: true }) } });
    const { accounts, store, events } = a;
    const own = { alias: { opus: { id: 'own-opus' } } };
    const grp = { alias: { opus: { id: 'group-opus' }, sonnet: { id: 'group-sonnet' } } };
    const dirOf = (id: string) => store.state.accounts.list.find((x) => x.id === id)!.dir;
    const plainFollow = await accounts.saveApi({ baseUrl: 'https://a.test', apiKey: 'sk-aaaaaaaaaa', tag: 'wb' });
    const plainOwn = await accounts.saveApi({ baseUrl: 'https://b.test', apiKey: 'sk-bbbbbbbbbb', tag: 'wb', models: own });
    const plainOther = await accounts.saveApi({ baseUrl: 'https://c.test', apiKey: 'sk-cccccccccc', tag: 'other' });
    const cbId = await accounts.addCodeBuddyMain('cb1', '', 'cbk_test', DEFAULT_CODEBUDDY_MODEL_MAP);
    accounts.registerModelMapSource({
      id: 'codebuddy', label: 'CodeBuddy 网关', autoUpdates: false, match: (c) => !!c.codebuddy, list: async () => ['m1'],
      restore: (id) => accounts.replaceModelMap(id, DEFAULT_CODEBUDDY_MODEL_MAP),
    });
    const modelsOf = (id: string) => accounts.list().list.find((x) => x.id === id)!.api!.models;
    const envOf = (id: string) => claudeEnv(dirOf(id));

    // 没有组映射：各用各的；普通 API 自己配的映射视为单独配置
    expect(modelsOf(plainFollow)).toBeUndefined();
    expect(modelsOf(plainOwn)).toEqual(own);
    expect(modelsOf(cbId)).toEqual(DEFAULT_CODEBUDDY_MODEL_MAP);
    expect(readApiConfig(dirOf(plainOwn))!.modelsCustom).toBe(true);

    events.length = 0;
    await accounts.saveApiGroupModelMap('wb', grp);
    expect(events).toContain('refresh');
    expect(accounts.list().list.find((x) => x.id === plainFollow)!.api!.models).toEqual(grp);
    expect(modelsOf(plainOwn)).toEqual(own);
    expect(modelsOf(plainOther)).toBeUndefined();
    expect(modelsOf(cbId)).toEqual(grp);
    expect(accounts.list().list.find((x) => x.id === cbId)!.modelMap).toMatchObject({ custom: false, followsGroup: true });
    expect(accounts.list().apiGroups).toEqual({ wb: { models: grp } });
    // env 与下发是同一份：组内跟随的用组映射，单独配置的用自己的，账号文件没被改写
    expect(envOf(plainFollow).ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('group-opus');
    expect(envOf(plainFollow).ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('group-sonnet');
    expect(envOf(cbId).ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('group-opus');
    expect(envOf(plainOwn).ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('own-opus');
    expect(envOf(plainOwn).ANTHROPIC_DEFAULT_SONNET_MODEL).toBeUndefined();
    expect(envOf(plainOther).ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
    expect(readApiConfig(dirOf(plainFollow))!.models).toBeUndefined();
    expect(readApiConfig(dirOf(cbId))!.models).toEqual(DEFAULT_CODEBUDDY_MODEL_MAP);

    // CodeBuddy 主账号单独配置后优先于组映射；恢复默认（清单独配置）后重新跟随组
    await accounts.saveModelMap(cbId, own);
    expect(modelsOf(cbId)).toEqual(own);
    expect(envOf(cbId).ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('own-opus');
    await accounts.saveModelMap(cbId, null);
    expect(modelsOf(cbId)).toEqual(grp);

    // 改类型：换到没有组映射的类型 → 回到自身映射；有执行中的会话拒绝
    accounts.setApiTag(plainFollow, 'other');
    expect(modelsOf(plainFollow)).toBeUndefined();
    accounts.setApiTag(plainFollow, 'wb');
    expect(modelsOf(plainFollow)).toEqual(grp);

    // 清除组映射
    await accounts.saveApiGroupModelMap('wb', null);
    expect(accounts.list().apiGroups).toBeUndefined();
    expect(modelsOf(plainFollow)).toBeUndefined();
    expect(envOf(plainFollow).ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
    await expect(accounts.saveApiGroupModelMap('wb', {})).rejects.toMatchObject({ status: 400 });
    await expect(accounts.saveApiGroupModelMap('Bad Tag', grp)).rejects.toMatchObject({ status: 400 });
  });

  it('类型组映射：组内跟随的账号有执行中会话时拒绝修改；单独配置的账号不受影响', async () => {
    loginFiles(base, 'u-default', 'Main');
    const runningMap: Record<string, number> = {};
    const { accounts } = makeAccounts({ running: runningMap });
    const follow = await accounts.saveApi({ baseUrl: 'https://a.test', apiKey: 'sk-aaaaaaaaaa', tag: 'g1' });
    const own = await accounts.saveApi({ baseUrl: 'https://b.test', apiKey: 'sk-bbbbbbbbbb', tag: 'g1', models: { alias: { opus: { id: 'own' } } } });
    const grp = { alias: { opus: { id: 'x' } } };
    await accounts.saveApiGroupModelMap('g1', grp);
    expect(accounts.list().list.find((x) => x.id === follow)!.api!.models).toEqual(grp);
    runningMap[own] = 1; // 单独配置的账号不受组映射影响，运行中也不拦
    await accounts.saveApiGroupModelMap('g1', { alias: { opus: { id: 'y' } } });
    runningMap[follow] = 2;
    await expect(accounts.saveApiGroupModelMap('g1', null)).rejects.toMatchObject({ status: 409 });
    expect(() => accounts.setApiTag(follow, 'g2')).toThrow(/正在执行/);
  });

  it('占位默认账号：本机未登录时不插入 default；存在可用账号时 active 与 resolve 自动回落', async () => {
    const a = makeAccounts();
    const { accounts } = a;
    // 本机未登录且无其他账号：列表为空，但内部仍回落 default（由 CLI 自己提示登录）
    expect(accounts.list().list).toEqual([]);
    expect(accounts.has(DEFAULT_ID)).toBe(false);
    expect(accounts.activeId()).toBe(DEFAULT_ID);

    // 添加一个已登录账号后，active / resolve / subagent 自动回落到它
    const w1 = addAccount(a, 'u-w1', 'Work1');
    expect(accounts.list().list.map((x) => [x.id, x.active])).toEqual([[w1.id, true]]);
    expect(accounts.activeId()).toBe(w1.id);
    expect(accounts.resolve('s-new')).toEqual({ id: w1.id, dir: w1.dir });
    expect(accounts.subagentClaudeId()).toBe(w1.id);
  });

  it('移除 default：不碰本机凭据，记入 hiddenLocalAccounts；token 刷新不复现，本机换号后自动重现；移除当前账号自动回落', async () => {
    loginFiles(base, 'u-local-1', 'Local1');
    const credPath = path.join(base, '.credentials.json');
    const metaPath = path.join(base, '.claude.json');
    const a = makeAccounts();
    const { accounts, store } = a;
    const w1 = addAccount(a, 'u-w1', 'Work1');
    accounts.bind('s-def', DEFAULT_ID);

    expect(accounts.list().list.map((x) => x.id)).toEqual([DEFAULT_ID, w1.id]);
    await accounts.remove(DEFAULT_ID);

    // 本机凭据完好无损
    expect(fs.existsSync(credPath)).toBe(true);
    expect(fs.existsSync(metaPath)).toBe(true);
    expect(store.getHiddenLocalAccount('claude')).toBe('uuid:u-local-1');
    // 列表中不再出现 default，且 active 自动回落到 w1
    expect(accounts.list().list.map((x) => [x.id, x.active])).toEqual([[w1.id, true]]);
    expect(accounts.activeId()).toBe(w1.id);
    expect(accounts.has(DEFAULT_ID)).toBe(false);
    // 绑定到 default 的会话标 accountMissing=true，resolve 回落 w1
    expect(accounts.sessionAccountState('s-def')).toEqual({ id: DEFAULT_ID, missing: true });
    expect(accounts.resolve('s-def').id).toBe(w1.id);

    // 同一账号 token 刷新不能导致重新出现
    writeJson(credPath, { claudeAiOauth: { accessToken: 'tok-refreshed-2', refreshToken: 'ref-2', subscriptionType: 'pro' } });
    expect(accounts.list().list.map((x) => x.id)).toEqual([w1.id]);

    // 本机登录换成另一个账号后，hidden 自动失效、default 重新出现
    loginFiles(base, 'u-local-2', 'Local2');
    expect(accounts.list().list.map((x) => x.id)).toEqual([DEFAULT_ID, w1.id]);
    expect(accounts.has(DEFAULT_ID)).toBe(true);
  });

  it('移除运行中账号：不带 force 409；带 force:true 先停会话与委派再移除，并切换 active', async () => {
    loginFiles(base, 'u-default', 'Main');
    const running: Record<string, number> = {};
    const stoppedDelegate: string[] = [];
    const stoppedMain: string[] = [];
    const store = new StateStore(path.join(tmp, 'state-force.json'));
    const accounts = new Accounts({
      store,
      running: (id) => (id ? running[id] ?? 0 : 0),
      stop: async (pred) => {
        for (const id of Object.keys(running)) {
          if (!pred || pred(id)) {
            stoppedMain.push(id);
            running[id] = 0;
          }
        }
      },
      stopDelegate: (id) => {
        stoppedDelegate.push(id);
      },
      onChanged: () => {},
    });
    const dirW1 = path.join(root, 'w1force01');
    fs.mkdirSync(dirW1, { recursive: true });
    loginFiles(dirW1, 'u-w1', 'Work1');
    store.state.accounts.list.push({ id: 'w1force01', label: 'Work1', dir: dirW1, createdAt: 100 });
    accounts.setDefaultAccount('w1force01');
    running['w1force01'] = 2;

    await expect(accounts.remove('w1force01')).rejects.toMatchObject({ status: 409 });
    await accounts.remove('w1force01', { force: true });

    expect(stoppedDelegate).toEqual(['w1force01']);
    expect(stoppedMain).toEqual(['w1force01']);
    expect(accounts.list().list.map((x) => x.id)).toEqual([DEFAULT_ID]);
    expect(accounts.activeId()).toBe(DEFAULT_ID);
  });
});
