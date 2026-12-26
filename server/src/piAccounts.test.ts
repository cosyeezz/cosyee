import { type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { PI_CUSTOM_PROVIDER } from '@cosyee/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountSnapshotIndex } from './accounts/account-snapshot.js';
import { PiAccounts, type PiAccountsDeps } from './accounts/pi.js';
import { Manager } from './claude/manager.js';
import type { PiInfo } from './delegate/pi.js';
import { createHandler } from './http.js';
import { Pins } from './pins.js';
import { Previews } from './preview.js';
import { Sessions } from './sessions.js';
import { DotState } from './state.js';
import { Trash } from './trash.js';
import { StateStore, Workspaces } from './workspaces.js';
import { testDual, testSessionStore } from './engine/testing/testDual.js';

function makeFakeProc() {
  const ee = new EventEmitter() as any;
  ee.stdin = new PassThrough();
  ee.stdout = new PassThrough();
  ee.stderr = new PassThrough();
  ee.exitCode = null;
  ee.signalCode = null;
  ee.pid = 0;
  ee.kill = vi.fn(() => {
    if (ee.exitCode === null) {
      ee.exitCode = 1;
      ee.emit('close', 1);
    }
  });
  const stdinLines: any[] = [];
  let buf = '';
  ee.stdin.on('data', (c: Buffer | string) => {
    buf += c.toString('utf8');
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      stdinLines.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
  });
  return {
    proc: ee as ChildProcess,
    out: (o: unknown) => ee.stdout.write(`${JSON.stringify(o)}\n`),
    close: (code: number) => {
      if (ee.exitCode !== null) return;
      ee.exitCode = code;
      ee.emit('close', code);
    },
    stdinLines,
  };
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timeout');
    await tick(5);
  }
}

function fakeJwt(payload: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none' })}.${b64(payload)}.sig`;
}

let tmp: string;
let store: StateStore;
const instances: PiAccounts[] = [];
beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-pi-acc-'));
  for (const key of [
    'HOME', 'USERPROFILE', 'COSYEE_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'DSH_HOME', 'PI_CODING_AGENT_DIR',
    'APPDATA', 'LOCALAPPDATA', 'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'AGY_HOME', 'GEMINI_CLI_HOME', 'ANTIGRAVITY_HOME',
    'CODEBUDDY_HOME', 'CODEBUDDY_CONFIG_DIR', 'KIRO_HOME', 'KIRO_CLI_HOME', 'PI_HOME',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
    'COSYEE_ACCOUNTS_DIR', 'COSYEE_SUBAGENT_ACCOUNTS_DIR', 'COSYEE_AGY_ACCOUNTS_DIR', 'COSYEE_CODEX_ACCOUNTS_DIR',
    'COSYEE_CODEBUDDY_ACCOUNTS_DIR', 'COSYEE_DSH_ACCOUNTS_DIR', 'COSYEE_KIROCLI_DIR',
  ]) vi.stubEnv(key, path.join(tmp, key));
  vi.stubEnv('COSYEE_PI_ACCOUNTS_DIR', path.join(tmp, 'pi-accounts'));
  store = new StateStore(path.join(tmp, 'state.json'));
  await store.load();
});
afterEach(async () => {
  for (const acc of instances.splice(0)) acc.dispose();
  try { await store.idle(); } finally {
    store.closeAccounts();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function expectRemoved(id: string, dir: string, credential: Buffer) {
  const key = { family: 'pi' as const, id };
  const db = store.accountDb;
  expect(db.get(key)).toMatchObject({ id, dir, removedAt: expect.any(Number) });
  expect(db.hasReservedId(key)).toBe(true);
  expect(db.hasReservedDir(dir)).toBe(true);
  expect(fs.readFileSync(path.join(dir, 'auth.json')).equals(credential)).toBe(true);
}

function expectPublicOrigin(store: StateStore, id: string, origin: string) {
  const row = store.accountDb.get({ family: 'pi', id });
  expect(row).toMatchObject({ baseUrl: origin, observation: { origin } });
  const mirror = store.state.piAccounts.list.find(a => a.id === id);
  expect(mirror).toMatchObject({ provider: PI_CUSTOM_PROVIDER, baseUrl: origin, authType: 'custom' });
  const snapshot = new AccountSnapshotIndex(store.accountDb.snapshot()).snapshot();
  expect(snapshot.rows).toContainEqual(expect.objectContaining({ family: 'pi', id, provider: PI_CUSTOM_PROVIDER }));
  expect(JSON.stringify([row, mirror, snapshot])).not.toContain('/v1');
}

function setup(o: Partial<PiAccountsDeps> = {}) {
  const root = path.join(tmp, 'pi-accounts');
  fs.mkdirSync(root, { recursive: true });
  // 假的 Pi 安装：pi-ai 的 providers 目录里放登录模块
  const pkgRoot = path.join(tmp, 'g', 'node_modules', '@earendil-works', 'pi-coding-agent');
  const provDir = path.join(pkgRoot, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers');
  fs.mkdirSync(provDir, { recursive: true });
  fs.writeFileSync(path.join(provDir, 'anthropic.js'), 'export const anthropicProvider = {};');
  fs.writeFileSync(path.join(provDir, 'openai-codex.js'), 'export const openaiCodexProvider = {};');
  const info: PiInfo = { rawPath: '/g/pi', cliJs: path.join(pkgRoot, 'dist', 'cli.js'), pkgRoot, installKind: 'npm' };
  let installed = true;
  const procs: ReturnType<typeof makeFakeProc>[] = [];
  const spawnEnvs: NodeJS.ProcessEnv[] = [];
  const spawnArgs: string[][] = [];
  const onChanged = vi.fn();
  const resetAccount = vi.fn();
  const fetchModels = vi.fn(async (_url: string, _key: string) => ['m-a', 'm-b']);
  const acc = new PiAccounts({
    store,
    accountsRoot: () => root,
    resolvePi: () => (installed ? info : null),
    spawnHelper: (args, env) => {
      const p = makeFakeProc();
      procs.push(p);
      spawnEnvs.push(env);
      spawnArgs.push(args);
      return p.proc;
    },
    fetchModels,
    onChanged,
    resetAccount,
    baseEnv: { PATH: process.env.PATH ?? '', ANTHROPIC_API_KEY: 'sk-host-leak', PI_CODING_AGENT_DIR: '/host/.pi' },
    ...o,
  });
  instances.push(acc);
  acc.init();
  return { acc, store, root, procs, spawnEnvs, spawnArgs, onChanged, resetAccount, fetchModels, setInstalled: (v: boolean) => (installed = v) };
}

async function addKey(acc: PiAccounts, provider: string, apiKey: string, label?: string) {
  const s = acc.startLogin({ method: 'apiKey', provider, apiKey, label });
  await until(() => {
    const st = acc.list().login?.status;
    return st === 'done' || st === 'failed';
  });
  return { s, login: acc.getLogin(s.loginId) };
}

describe('PiAccounts', () => {
  it('没装 Pi：列表为空，不能登录', () => {
    const { acc, setInstalled } = setup();
    setInstalled(false);
    expect(acc.list()).toEqual({ installed: false, list: [], login: null });
    expect(acc.installed()).toBe(false);
    expect(() => acc.startLogin({ method: 'apiKey', provider: 'anthropic', apiKey: 'k' })).toThrow('没有安装 Pi');
  });

  it('不能从本机联网时：测试和重新登录报原因、不起进程，新增账号不受影响', async () => {
    let blocked: string | undefined;
    const runTest = vi.fn(async () => ({ ok: true, model: 'm', ms: 1 }));
    const { acc, store, procs } = setup({ hostBlocked: () => blocked, loginBlocked: () => blocked, runTest });
    await addKey(acc, 'anthropic', 'mock-first');
    const { id } = store.state.piAccounts.list[0]!;
    blocked = '这个账号选了节点';
    const before = procs.length;
    await expect(acc.testAccount(id)).rejects.toMatchObject({ status: 409, message: blocked });
    expect(() => acc.startLogin({ method: 'apiKey', accountId: id, apiKey: 'mock-new' })).toThrow(blocked);
    expect(procs).toHaveLength(before);
    expect(runTest).not.toHaveBeenCalled();
    expect((await addKey(acc, 'openai', 'mock-second')).login.status).toBe('done');
    blocked = undefined;
    expect(await acc.testAccount(id)).toMatchObject({ ok: true });
  });

  it('自定义接口不能从本机联网时：只拦需要联网的模型操作，读取照常', async () => {
    let blocked: string | undefined;
    const { acc, store, fetchModels } = setup({ hostBlocked: () => blocked });
    const s = acc.startLogin({ method: 'custom', baseUrl: 'https://api.example.com/v1', apiKey: 'mock-key', api: 'openai-completions' } as Parameters<PiAccounts['startLogin']>[0]);
    await until(() => ['done', 'failed'].includes(acc.getLogin(s.loginId).status));
    expect(acc.getLogin(s.loginId)).toMatchObject({ status: 'done' });
    const { id } = store.state.piAccounts.list[0]!;
    blocked = '这个账号选了节点';
    const calls = fetchModels.mock.calls.length;
    await expect(acc.manageModels(id, { action: 'preview' } as never)).rejects.toMatchObject({ status: 409, message: blocked });
    await expect(acc.manageModels(id, { action: 'save', range: 'auto' } as never)).rejects.toMatchObject({ status: 409 });
    expect(fetchModels).toHaveBeenCalledTimes(calls);
    await acc.manageModels(id, { action: 'read' } as never);
  });

  it('没有账号时没有默认账号：activeId 为 null', () => {
    const { acc } = setup();
    expect(acc.list().list).toEqual([]);
    expect(acc.activeId()).toBeNull();
    expect(acc.active()).toBeNull();
  });

  it('无显式默认时按快照优先选择登录项，只在执行时读取选中目录', async () => {
    let index: AccountSnapshotIndex | undefined;
    const snapshotActiveId = vi.fn(() => index?.activeId('pi') ?? null);
    const { acc, procs } = setup({ snapshotActiveId });
    await addKey(acc, 'anthropic', 'mock-first');
    await addKey(acc, 'openai', 'mock-second');
    const first = store.state.piAccounts.list[0]!;
    const second = store.state.piAccounts.list[1]!;
    const db = store.accountDb;
    fs.unlinkSync(path.join(first.dir, 'auth.json'));
    db.write([
      { op: 'active', family: 'pi', id: null },
      { op: 'observe', key: { family: 'pi', id: first.id }, generation: 1,
        value: { at: Date.now() + 1, login: { status: 'loggedOut' } } },
    ]);
    index = new AccountSnapshotIndex(db.snapshot());
    expect(index.activeId('pi')).toBe(second.id);
    const read = vi.spyOn(fs, 'readFileSync');
    const scan = vi.spyOn(fs, 'readdirSync');
    const get = vi.spyOn(db, 'get');
    const snapshot = vi.spyOn(db, 'snapshot');
    try {
      expect(acc.activeId()).toBe(second.id);
      expect(get).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(acc.active()?.id).toBe(second.id);
      expect(get.mock.calls.map(([key]) => key.id)).toEqual([second.id]);
      expect(read.mock.calls.map(([file]) => String(file))).toEqual([path.join(second.dir, 'auth.json')]);
      expect(scan).not.toHaveBeenCalled();
      expect(snapshot).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      scan.mockRestore();
      get.mockRestore();
      snapshot.mockRestore();
    }
    expect(acc.list().list.map(a => a.active)).toEqual([false, true]);
    expect(procs).toHaveLength(0);

    // 显式指针优先于尚未更新的快照，缺凭据也不能改投另一个账号。
    db.write([{ op: 'active', family: 'pi', id: first.id }]);
    snapshotActiveId.mockClear();
    expect(acc.activeId()).toBe(first.id);
    expect(acc.active()).toBeNull();
    expect(snapshotActiveId).not.toHaveBeenCalled();

    db.write([{ op: 'active', family: 'pi', id: null }]);
    const current = acc.captureAccount(second.id);
    const login = acc.startLogin({ method: 'apiKey', accountId: second.id, apiKey: 'mock-replaced' });
    expect(acc.activeId()).toBe(second.id);
    expect(acc.active()).toBeNull();
    await until(() => acc.getLogin(login.loginId).status === 'done');
    expect(current()).toBe(false);
    expect(acc.active()).toMatchObject({ id: second.id, generation: 2 });
  });

  it('快照尚未就绪、返回停用或已移除账号时，仅在 Pi 镜像内选启用项', async () => {
    const snapshotActiveId = vi.fn<() => string | null>(() => null);
    const { acc } = setup({ snapshotActiveId });
    await addKey(acc, 'anthropic', 'mock-first');
    await addKey(acc, 'openai', 'mock-second');
    const first = store.state.piAccounts.list[0]!;
    const second = store.state.piAccounts.list[1]!;
    const db = store.accountDb;
    const key = { family: 'pi' as const, id: second.id };
    db.write([
      { op: 'active', family: 'pi', id: null },
      { op: 'add', family: 'dsh', account: { id: second.id, label: '', dir: path.join(tmp, 'dsh-other'), createdAt: Date.now() } },
    ]);
    expect(acc.activeId()).toBe(first.id);
    snapshotActiveId.mockImplementationOnce(() => acc.activeId());
    expect(acc.activeId()).toBe(first.id);
    snapshotActiveId.mockReturnValue(second.id);
    expect(acc.activeId()).toBe(second.id);
    db.write([{ op: 'patch', key, patch: { disabled: true } }]);
    expect(acc.activeId()).toBe(first.id);
    expect(acc.accountFor(second.id)).toBeNull();
    db.write([{ op: 'remove', key, at: Date.now() }]);
    expect(db.get({ family: 'dsh', id: second.id })?.removedAt).toBeNull();
    expect(acc.activeId()).toBe(first.id);
    db.write([{ op: 'patch', key: { family: 'pi', id: first.id }, patch: { disabled: true } }]);
    expect(acc.activeId()).toBeNull();
    expect(acc.active()).toBeNull();
  });

  it('API Key 登录：Key 只写账号目录 auth.json，不进 state.json；成为当前账号', async () => {
    const { acc, store, root } = setup();
    const { login } = await addKey(acc, 'anthropic', 'sk-ant-secret-12345', '工作');
    expect(login.status).toBe('done');
    const list = acc.list();
    expect(list.list).toHaveLength(1);
    const e = list.list[0]!;
    expect(e).toMatchObject({ label: '工作', provider: 'anthropic', providerName: 'Anthropic', authType: 'apiKey', plan: null, loggedIn: true, authError: null, active: true, running: 0, quota: null });
    expect(acc.activeId()).toBe(e.id);
    expect(acc.accountKind(e.id)).toBe('api');
    const stored = store.state.piAccounts.list[0]!;
    expect(path.dirname(stored.dir)).toBe(root);
    expect(stored.identityHash).toMatch(/^[0-9a-f]{64}$/);
    const auth = JSON.parse(fs.readFileSync(path.join(stored.dir, 'auth.json'), 'utf8'));
    expect(auth.anthropic).toEqual({ type: 'api_key', key: 'sk-ant-secret-12345' });
    store.save();
    await store.idle();
    expect(fs.readFileSync(path.join(tmp, 'state.json'), 'utf8')).not.toContain('sk-ant-secret');
    expect(JSON.stringify(acc.list())).not.toContain('sk-ant-secret');
  });

  it('同一个 Key 不能重复添加；不同 Key 同提供方自动编号', async () => {
    const { acc } = setup();
    await addKey(acc, 'deepseek', 'sk-d1');
    const dup = await addKey(acc, 'deepseek', 'sk-d1');
    expect(dup.login).toMatchObject({ status: 'failed', error: '这个账号已经添加过了' });
    await addKey(acc, 'deepseek', 'sk-d2');
    const labels = acc.list().list.map((a) => a.label);
    expect(labels).toEqual(['', 'DeepSeek 2']);
    // 失败的临时目录被清掉
    await tick(50);
    expect(fs.readdirSync(path.join(tmp, 'pi-accounts'))).toHaveLength(2);
  });

  it('参数校验：登录方式 / 提供方 / 订阅支持 / Key 格式', () => {
    const { acc } = setup();
    expect(() => acc.startLogin({ method: 'pwd' })).toThrow('登录方式必须是');
    expect(() => acc.startLogin({ method: 'apiKey', provider: 'nope', apiKey: 'k' })).toThrow('不支持这个模型提供方');
    expect(() => acc.startLogin({ method: 'apiKey', provider: '../x', apiKey: 'k' })).toThrow('请选择模型提供方');
    expect(() => acc.startLogin({ method: 'oauth', provider: 'deepseek' })).toThrow('不支持订阅登录');
    expect(() => acc.startLogin({ method: 'apiKey', provider: 'openai-codex', apiKey: 'k' })).toThrow('只支持订阅登录');
    expect(() => acc.startLogin({ method: 'apiKey', provider: 'anthropic', apiKey: 'a b' })).toThrow('API Key 格式不合法');
    expect(() => acc.startLogin({ method: 'apiKey', provider: PI_CUSTOM_PROVIDER, apiKey: 'k' })).toThrow('自定义接口账号请用 custom');
    expect(() => acc.startLogin({ method: 'custom', baseUrl: 'ftp://x', apiKey: 'k' })).toThrow('http(s)://');
    expect(() => acc.startLogin({ method: 'oauth', provider: 'github-copilot' })).toThrow('找不到 Pi 的登录模块');
  });

  it('自定义接口：没填模型就读 /models，写 models.json；填了就不读', async () => {
    const { acc, store, fetchModels } = setup();
    const s = acc.startLogin({ method: 'custom', baseUrl: 'http://127.0.0.1:4399/v1/', apiKey: 'sk-custom' });
    expect(s.progress).toBe('正在读取接口的模型列表…');
    await until(() => acc.list().login?.status === 'done');
    expect(fetchModels).toHaveBeenCalledWith('http://127.0.0.1:4399/v1', 'sk-custom');
    const a = store.state.piAccounts.list[0]!;
    expect(a).toMatchObject({ provider: PI_CUSTOM_PROVIDER, authType: 'custom', baseUrl: 'http://127.0.0.1:4399' });
    expectPublicOrigin(store, a.id, 'http://127.0.0.1:4399');
    const models = JSON.parse(fs.readFileSync(path.join(a.dir, 'models.json'), 'utf8'));
    expect(models.providers[PI_CUSTOM_PROVIDER].baseUrl).toBe('http://127.0.0.1:4399/v1');
    expect(models.providers[PI_CUSTOM_PROVIDER].models.map((m: any) => m.id)).toEqual(['m-a', 'm-b']);
    expect(acc.list().list[0]).toMatchObject({ providerName: '127.0.0.1:4399', authType: 'custom' });

    fetchModels.mockClear();
    acc.startLogin({ method: 'custom', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-c2', models: 'x1, x2\nx3' });
    await until(() => acc.list().login?.status === 'done');
    expect(fetchModels).not.toHaveBeenCalled();
    const b = store.state.piAccounts.list[1]!;
    const m2 = JSON.parse(fs.readFileSync(path.join(b.dir, 'models.json'), 'utf8'));
    expect(b.baseUrl).toBe('https://api.example.com');
    expectPublicOrigin(store, b.id, 'https://api.example.com');
    expect(m2.providers[PI_CUSTOM_PROVIDER].baseUrl).toBe('https://api.example.com/v1');
    expect(m2.providers[PI_CUSTOM_PROVIDER].models.map((m: any) => m.id)).toEqual(['x1', 'x2', 'x3']);
  });

  it('自定义接口原址重登仅公开 origin，提交失败同时恢复原凭据和模型表', async () => {
    const { acc, store, fetchModels } = setup();
    const origin = 'https://gw.example.com';
    const baseUrl = `${origin}/v1`;
    const first = acc.startLogin({ method: 'custom', baseUrl, apiKey: 'mock-first', models: ['old'] });
    await until(() => acc.getLogin(first.loginId).status === 'done');
    const { id, dir } = store.state.piAccounts.list[0]!;
    expectPublicOrigin(store, id, origin);
    const next = acc.startLogin({ method: 'custom', accountId: id, apiKey: 'mock-next' });
    await until(() => acc.getLogin(next.loginId).status === 'done');
    expect(fetchModels).toHaveBeenCalledWith(baseUrl, 'mock-next');
    expect(acc.accountFor(id)).toMatchObject({ id, dir, generation: 2 });
    expectPublicOrigin(store, id, origin);
    const files = () => ['auth.json', 'models.json'].map(name => fs.readFileSync(path.join(dir, name)));
    const saved = files();
    const write = vi.spyOn(store.accountDb, 'write').mockImplementationOnce(() => { throw new Error('mock commit'); });
    const failed = acc.startLogin({ method: 'custom', accountId: id, apiKey: 'mock-failed', models: ['changed'] });
    await until(() => acc.getLogin(failed.loginId).status === 'failed');
    expect(write).toHaveBeenCalledOnce();
    expect(acc.getLogin(failed.loginId).error).toBe('更新登录凭据失败');
    expect(files()).toEqual(saved);
    expect(acc.accountFor(id)).toMatchObject({ id, dir, generation: 2 });
    expectPublicOrigin(store, id, origin);
  });

  it('自定义接口读模型失败：登录失败带原因', async () => {
    const list = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('refused'));
    const { acc } = setup({ fetchModels: undefined });
    acc.startLogin({ method: 'custom', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k' });
    await until(() => acc.list().login?.status === 'failed');
    expect(list).toHaveBeenCalledOnce();
    expect(list).toHaveBeenCalledWith('http://127.0.0.1:1/v1/models', expect.objectContaining({ redirect: 'error' }));
    expect(acc.list().login?.error).toBe('连接接口失败，请检查地址，或手动填写模型');
    expect(acc.list().list).toEqual([]);
  });

  it('自定义接口读模型时的原始异常不透传', async () => {
    const { acc } = setup({ fetchModels: async () => { throw new Error('连接接口失败（refused）'); } });
    const login = acc.startLogin({ method: 'custom', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k' });
    await until(() => acc.getLogin(login.loginId).status === 'failed');
    expect(acc.getLogin(login.loginId).error).toBe('保存登录失败');
    expect(acc.list().list).toEqual([]);
  });

  it('订阅登录：助手进程隔离环境；问题 → 回答 → 链接 → 完成，邮箱进列表', async () => {
    const { acc, procs, spawnEnvs, spawnArgs, store } = setup();
    const s = acc.startLogin({ method: 'oauth', provider: 'openai-codex' });
    expect(s.status).toBe('starting');
    expect(() => acc.startLogin({ method: 'apiKey', provider: 'anthropic', apiKey: 'k' })).toThrow('已有一个登录正在进行');
    const env = spawnEnvs[0]!;
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.PI_CODING_AGENT_DIR).not.toBe('/host/.pi');
    expect(path.dirname(env.PI_CODING_AGENT_DIR!)).toBe(path.join(tmp, 'pi-accounts'));
    expect(env.COSYEE_PI_LOGIN_PROVIDER).toBe('openai-codex');
    expect(env.COSYEE_PI_LOGIN_EXPORT).toBe('openaiCodexProvider');
    expect(env.COSYEE_PI_LOGIN_MODULE).toMatch(/openai-codex\.js$/);
    expect(spawnArgs[0]!.slice(0, 2)).toEqual(['--input-type=module', '-e']);

    const p = procs[0]!;
    p.out({ t: 'prompt', id: 'p1', kind: 'select', message: '选择登录方式', options: [{ id: 'browser', label: '浏览器' }, { id: 'device', label: '设备码' }] });
    await until(() => acc.getLogin(s.loginId).prompt !== null);
    expect(acc.getLogin(s.loginId)).toMatchObject({ status: 'waiting', prompt: { id: 'p1', kind: 'select', options: [{ id: 'browser' }, { id: 'device' }] } });
    expect(() => acc.answer(s.loginId, 'p0', 'browser')).toThrow('过期');
    expect(() => acc.answer(s.loginId, 'p1', 'other')).toThrow('请选择一个选项');
    acc.answer(s.loginId, 'p1', 'device');
    await until(() => p.stdinLines.length > 0);
    expect(p.stdinLines[0]).toEqual({ t: 'answer', id: 'p1', value: 'device' });
    expect(acc.getLogin(s.loginId).prompt).toBeNull();

    p.out({ t: 'device', userCode: 'ABCD-1234', url: 'https://auth.openai.com/codex/device' });
    p.out({ t: 'url', url: 'javascript:alert(1)' });
    await until(() => acc.getLogin(s.loginId).userCode !== null);
    expect(acc.getLogin(s.loginId)).toMatchObject({ userCode: 'ABCD-1234', url: 'https://auth.openai.com/codex/device' });

    const access = fakeJwt({ 'https://api.openai.com/profile': { email: 'me@example.com' }, 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1' } });
    fs.writeFileSync(env.COSYEE_PI_LOGIN_AUTH!, JSON.stringify({ 'openai-codex': { type: 'oauth', access, refresh: 'r-secret', expires: Date.now() + 3600_000 } }));
    p.out({ t: 'done' });
    p.close(0);
    await until(() => acc.getLogin(s.loginId).status === 'done');
    const e = acc.list().list[0]!;
    expect(e).toMatchObject({ authType: 'oauth', plan: 'ChatGPT Plus / Pro', email: 'me@example.com', loggedIn: true, label: '' });
    expect(acc.accountKind(e.id)).toBe('subscription');
    expect(store.state.piAccounts.list[0]!.identityHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(acc.list())).not.toContain('r-secret');
  });

  it('订阅登录：取消 → 给助手发 cancel，状态已取消，临时目录被清', async () => {
    const { acc, procs, spawnEnvs } = setup();
    const s = acc.startLogin({ method: 'oauth', provider: 'anthropic' });
    const dir = spawnEnvs[0]!.PI_CODING_AGENT_DIR!;
    expect(fs.existsSync(dir)).toBe(true);
    acc.cancelLogin(s.loginId);
    await until(() => acc.getLogin(s.loginId).status === 'failed');
    expect(acc.getLogin(s.loginId).error).toBe('已取消');
    expect(procs[0]!.stdinLines).toContainEqual({ t: 'cancel' });
    procs[0]!.close(2);
    await until(() => !fs.existsSync(dir));
    expect(acc.list().list).toEqual([]);
  });

  it('订阅登录：助手报错 / 异常退出 / 没拿到凭据 / 超时', async () => {
    const a = setup();
    const s1 = a.acc.startLogin({ method: 'oauth', provider: 'anthropic' });
    a.procs[0]!.out({ t: 'error', message: 'invalid_grant' });
    await tick();
    a.procs[0]!.close(1);
    await until(() => a.acc.getLogin(s1.loginId).status === 'failed');
    expect(a.acc.getLogin(s1.loginId).error).toBe('登录失败');
    expect(JSON.stringify(a.acc.getLogin(s1.loginId))).not.toContain('invalid_grant');

    const s2 = a.acc.startLogin({ method: 'oauth', provider: 'anthropic' });
    a.procs[1]!.close(0);
    await until(() => a.acc.getLogin(s2.loginId).status === 'failed');
    expect(a.acc.getLogin(s2.loginId).error).toBe('登录没有完成（没有拿到凭据）');

    const crashed = a.acc.startLogin({ method: 'oauth', provider: 'anthropic' });
    a.procs[2]!.close(7);
    await until(() => a.acc.getLogin(crashed.loginId).status === 'failed');
    expect(a.acc.getLogin(crashed.loginId).error).toBe('登录进程异常退出（7）');

    const b = setup({ loginTimeoutMs: 30 });
    const s3 = b.acc.startLogin({ method: 'oauth', provider: 'anthropic' });
    await until(() => b.acc.getLogin(s3.loginId).status === 'failed');
    expect(b.acc.getLogin(s3.loginId).error).toBe('登录超时');
    b.procs[0]!.close(2);
    await until(() => !fs.existsSync(b.spawnEnvs[0]!.PI_CODING_AGENT_DIR!));
  });

  it('重新登录：沿用提供方，替换凭据，清认证错误与模型缓存', async () => {
    const { acc, resetAccount, store } = setup();
    await addKey(acc, 'anthropic', 'sk-old');
    const id = acc.list().list[0]!.id;
    acc.noteAuthError(id, 'HTTP 401 invalid x-api-key');
    expect(acc.loggedIn(id)).toBe(false);
    expect(acc.list().list[0]).toMatchObject({ loggedIn: false, authError: 'HTTP 401 invalid x-api-key' });
    const previous = acc.accountFor(id)!;
    const current = acc.captureAccount(id);
    const s = acc.startLogin({ method: 'apiKey', accountId: id, provider: 'openai', apiKey: 'sk-new' });
    expect(acc.accountFor(id)).toBeNull();
    expect(current()).toBe(false);
    expect(s.provider).toBe('anthropic');
    await until(() => acc.getLogin(s.loginId).status === 'done');
    expect(resetAccount).toHaveBeenCalledWith(id);
    expect(previous.generation).toBe(1);
    expect(acc.accountFor(id)).toEqual({ ...previous, generation: 2 });
    expect(current()).toBe(false);
    expect(acc.list().list).toHaveLength(1);
    expect(acc.list().list[0]).toMatchObject({ id, loggedIn: true, authError: null });
    const auth = JSON.parse(fs.readFileSync(path.join(store.state.piAccounts.list[0]!.dir, 'auth.json'), 'utf8'));
    expect(auth.anthropic.key).toBe('sk-new');
    expect(() => acc.startLogin({ method: 'custom', accountId: id, baseUrl: 'http://x/v1', apiKey: 'k' })).toThrow('不是自定义接口账号');
    expect(() => acc.startLogin({ method: 'apiKey', accountId: 'nope', apiKey: 'k' })).toThrow('账号不存在');
  });

  it.each([true, false])('已知身份=%s，外部替换后旧运行的认证成功和失败都不能写回', async (known) => {
    const { acc, store, onChanged } = setup();
    await addKey(acc, 'anthropic', 'mock-one');
    const { id, dir } = store.state.piAccounts.list[0]!;
    const db = store.accountDb;
    const key = { family: 'pi' as const, id };
    if (!known) db.write([{ op: 'patch', key, patch: { identityHash: null } }]);
    const current = acc.captureAccount(id);
    expect(current()).toBe(true);
    const release = acc.track(id);
    const revision = db.revision;
    const file = path.join(dir, 'auth.json');
    const bytes = fs.readFileSync(file);
    fs.writeFileSync(file, JSON.stringify({ anthropic: { type: 'api_key', key: 'mock-two' } }));
    expect(current()).toBe(false);
    if (known) expect(acc.accountFor(id)).toBeNull();
    onChanged.mockClear();
    acc.noteAuthError(id, 'invalid');
    acc.noteAuthOk(id);
    expect(db.revision).toBe(revision);
    expect(onChanged).not.toHaveBeenCalled();
    fs.writeFileSync(file, bytes);
    acc.noteAuthError(id, 'invalid');
    expect(acc.loggedIn(id)).toBe(false);
    acc.noteAuthOk(id);
    expect(acc.loggedIn(id)).toBe(true);
    release();
  });

  it('停用保留登录事实；重新启用不恢复旧代次，显式选择只读本账号目录', async () => {
    const { acc } = setup();
    await addKey(acc, 'anthropic', 'mock-main');
    await addKey(acc, 'openai', 'mock-other');
    const { id, dir } = store.state.piAccounts.list[1]!;
    const key = { family: 'pi' as const, id };
    const read = vi.spyOn(fs, 'readFileSync');
    const current = acc.captureAccount(id);
    expect(current()).toBe(true);
    expect(acc.accountFor(id)?.generation).toBe(1);
    expect(acc.accountFor('unknown')).toBeNull();
    expect(acc.accountFor('')).toBeNull();
    const files = read.mock.calls.map(([file]) => String(file)).filter(f => path.basename(f) === 'auth.json');
    read.mockRestore();
    expect([...new Set(files)]).toEqual([path.join(dir, 'auth.json')]);
    store.accountDb.write([{ op: 'patch', key, patch: { disabled: true } }]);
    expect(acc.accountFor(id)).toBeNull();
    expect(current()).toBe(false);
    expect(acc.loggedIn(id)).toBe(true);
    expect(acc.list().list.find(a => a.id === id)).toMatchObject({ disabled: true, loggedIn: true });
    store.accountDb.write([{ op: 'patch', key, patch: { disabled: false } }]);
    expect(current()).toBe(false);
    expect(() => acc.track(id, 1)).toThrow(/失效/);
    expect(acc.accountFor(id)?.generation).toBe(3);
    expect(acc.captureAccount(id)()).toBe(true);
    expect(acc.running(id)).toBe(0);
  });

  it('切换 / 改名 / 运行计数 / 移除', async () => {
    const { acc, onChanged, resetAccount } = setup();
    await addKey(acc, 'anthropic', 'sk-1');
    await addKey(acc, 'openai', 'sk-2');
    const [a, b] = acc.list().list;
    expect(a!.active).toBe(true);
    await acc.switchTo(b!.id);
    expect(acc.activeId()).toBe(b!.id);
    await expect(acc.switchTo('nope')).rejects.toMatchObject({ status: 404 });

    acc.setLabel(a!.id, '  个人\n账号  ');
    expect(acc.list().list[0]!.label).toBe('个人 账号');
    expect(acc.accountInfo(a!.id)).toEqual({ label: '个人 账号', provider: 'anthropic' });
    expect(acc.accountFor(b!.id)).toMatchObject({ provider: 'openai', label: 'OpenAI' });

    onChanged.mockClear();
    const done = acc.track(b!.id);
    expect(acc.running(b!.id)).toBe(1);
    expect(onChanged).toHaveBeenCalled();
    await expect(acc.remove(b!.id)).rejects.toMatchObject({ status: 409 });
    done();
    done();
    expect(acc.running(b!.id)).toBe(0);
    const dir = acc.accountFor(b!.id)!.dir;
    const credential = fs.readFileSync(path.join(dir, 'auth.json'));
    await acc.remove(b!.id);
    expectRemoved(b!.id, dir, credential);
    expect(acc.accountFor(b!.id)).toBeNull();
    expect(resetAccount).toHaveBeenCalledWith(b!.id);
    expect(acc.activeId()).toBe(a!.id);
  });

  it('凭据文件被删：显示未登录并提示重新登录；切换被拒', async () => {
    const { acc } = setup();
    await addKey(acc, 'anthropic', 'sk-1');
    const e = acc.list().list[0]!;
    fs.rmSync(path.join(acc.accountFor(e.id)!.dir, 'auth.json'));
    expect(acc.list().list[0]).toMatchObject({ loggedIn: false, authError: '凭据文件不见了，请重新登录' });
    await expect(acc.switchTo(e.id)).rejects.toMatchObject({ status: 400 });
  });

  it('冷启动沿用首启用项，登录观测到达后同身份账号按快照决定展示和执行资格', async () => {
    let index: AccountSnapshotIndex | undefined;
    const { acc, root } = setup({ snapshotActiveId: () => index?.activeId('pi') ?? null });
    await addKey(acc, 'anthropic', 'mock-duplicate');
    const first = store.state.piAccounts.list[0]!;
    const id = 'dupdup02';
    const dir = path.join(root, id);
    fs.mkdirSync(dir);
    fs.copyFileSync(path.join(first.dir, 'auth.json'), path.join(dir, 'auth.json'));
    const db = store.accountDb;
    db.write([
      { op: 'active', family: 'pi', id: null },
      { op: 'invalidate', key: { family: 'pi', id: first.id } },
      { op: 'add', family: 'pi', account: { ...first, id, dir, createdAt: first.createdAt + 1 } },
    ]);
    index = new AccountSnapshotIndex(db.snapshot());
    expect(acc.activeId()).toBe(first.id);
    expect(acc.accountFor(id)).toBeNull();
    db.write([{ op: 'observe', key: { family: 'pi', id }, generation: 1,
      value: { at: Date.now(), login: { status: 'loggedIn' } } }]);
    index = new AccountSnapshotIndex(db.snapshot());
    expect(acc.activeId()).toBe(id);
    const get = vi.spyOn(db, 'get');
    const read = vi.spyOn(fs, 'readFileSync');
    try {
      expect(acc.accountFor(id)?.id).toBe(id);
      expect(get.mock.calls.map(([key]) => key.id)).toEqual([id]);
      expect(read.mock.calls.map(([file]) => String(file))).toEqual([path.join(dir, 'auth.json')]);
    } finally {
      get.mockRestore();
      read.mockRestore();
    }
    expect(acc.accountFor(first.id)).toBeNull();
    expect(acc.list().list.map(a => a.id)).toEqual([id]);
  });

  it('去重：同身份的重复账号隐藏并可一键清理', async () => {
    const { acc, store } = setup();
    await addKey(acc, 'anthropic', 'sk-1');
    await addKey(acc, 'openai', 'sk-2');
    // 模拟历史遗留的重复记录（同身份哈希）
    const first = store.state.piAccounts.list[0]!;
    const dupDir = path.join(tmp, 'pi-accounts', 'dupdup01');
    fs.mkdirSync(dupDir, { recursive: true });
    fs.copyFileSync(path.join(first.dir, 'auth.json'), path.join(dupDir, 'auth.json'));
    const credential = fs.readFileSync(path.join(dupDir, 'auth.json'));
    store.accountDb.write([{ op: 'add', family: 'pi', account: { ...first, id: 'dupdup01', dir: dupDir, createdAt: first.createdAt + 1 } }]);
    expect(acc.list().list).toHaveLength(2);
    expect(acc.list().duplicates).toBe(1);
    expect(acc.accountFor('dupdup01')).toBeNull();
    expect(acc.captureAccount('dupdup01')()).toBe(false);
    expect(acc.accountFor(first.id)?.id).toBe(first.id);
    store.accountDb.write([{ op: 'active', family: 'pi', id: null }]);
    expect(acc.activeId()).toBe(first.id);
    store.accountDb.write([{ op: 'active', family: 'pi', id: first.id }]);
    expect(await acc.dedupe()).toEqual({ removed: 1, skipped: 0 });
    expect(store.state.piAccounts.list.map((a) => a.id)).not.toContain('dupdup01');
    expectRemoved('dupdup01', dupDir, credential);
    expect(store.accountDb.get({ family: 'pi', id: first.id })?.removedAt).toBeNull();
    expect(fs.readFileSync(path.join(first.dir, 'auth.json')).equals(credential)).toBe(true);
  });

  it('启动清理：超过 1 小时、未登记的临时目录被删，新目录和有凭据的旧目录保留', async () => {
    const { acc, root } = setup();
    fs.mkdirSync(path.join(root, 'orphan01'), { recursive: true });
    fs.mkdirSync(path.join(root, 'fresh001'), { recursive: true });
    // 未登记但有 auth.json：是别的 state 里的真实账号，不能删
    fs.mkdirSync(path.join(root, 'authed01'), { recursive: true });
    fs.writeFileSync(path.join(root, 'authed01', 'auth.json'), '{}');
    const old = new Date(Date.now() - 2 * 3600_000);
    fs.utimesSync(path.join(root, 'orphan01'), old, old);
    fs.utimesSync(path.join(root, 'authed01'), old, old);
    acc.init();
    await until(() => !fs.existsSync(path.join(root, 'orphan01')));
    expect(fs.existsSync(path.join(root, 'fresh001'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'authed01', 'auth.json'))).toBe(true);
  });
});

describe('HTTP /api/pi-accounts*', () => {
  it('列表 / API Key 登录 / 轮询 / 回答 / 取消 / 改名 / 切换 / 去重 / 移除', async () => {
    const { acc, store, procs, resetAccount } = setup();
    const workspaces = new Workspaces(store);
    const dots = new DotState(store);
    const sessions = new Sessions(dots);
    const pins = new Pins(store);
    const trash = new Trash(store, dots, pins);
    const manager = new Manager({ sessionStore: testSessionStore(),
      dual: testDual(),
      dots,
      sessions,
      pins,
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
      account: { get: async () => null },
      piAccounts: acc,
      delegateModels: async () => { throw new Error('拒绝的强刷不得调用后端'); },
      usage: { get: async () => null },
      store,
      previews: new Previews(),
      pins,
      trash,
      pricing: { table: () => ({ source: 'builtin', fetchedAt: 0, models: [] }) },
    });
    const upstream = Array.from({ length: 81 }, (_, i) => `remote-${i}`);
    const srv = http.createServer((req, res) => {
      if (req.url?.startsWith('/v1/models') && req.headers.authorization === 'Bearer test-pi-custom') {
        res.end(JSON.stringify({ data: upstream.map(id => ({ id })) }));
        return;
      }
      void handler(req, res);
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    port = (srv.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const post = (p: string, body: unknown = {}) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    try {
      expect(await (await fetch(`${base}/api/pi-accounts`)).json()).toEqual({ installed: true, list: [], login: null });

      const bad = await post('/api/pi-accounts/login', { method: 'apiKey', provider: 'anthropic' });
      expect(bad.status).toBe(400);

      const started = (await (await post('/api/pi-accounts/login', { method: 'apiKey', provider: 'anthropic', apiKey: 'sk-http-secret', label: 'A' })).json()) as any;
      expect(started.loginId).toMatch(/^[a-z0-9]+$/);
      await until(() => acc.list().login?.status === 'done');
      const polled = (await (await fetch(`${base}/api/pi-accounts/login/${started.loginId}`)).json()) as any;
      expect(polled.status).toBe('done');
      expect((await fetch(`${base}/api/pi-accounts/login/zzzz9999`)).status).toBe(404);

      const list = (await (await fetch(`${base}/api/pi-accounts`)).json()) as any;
      expect(list.list).toHaveLength(1);
      expect(JSON.stringify(list)).not.toContain('sk-http-secret');
      const id = list.list[0].id;

      expect((await post('/api/pi-accounts/label', { id, label: '新名字' })).status).toBe(200);
      expect(acc.list().list[0]!.label).toBe('新名字');
      expect((await post('/api/pi-accounts/switch', { id })).status).toBe(200);
      expect((await post('/api/pi-accounts/switch', {})).status).toBe(400);
      expect(await (await post('/api/pi-accounts/dedupe')).json()).toEqual({ removed: 0, skipped: 0 });

      // 订阅登录：回答问题 + 取消
      const o = (await (await post('/api/pi-accounts/login', { method: 'oauth', provider: 'anthropic' })).json()) as any;
      procs[0]!.out({ t: 'prompt', id: 'q1', kind: 'manual_code', message: '粘贴授权码' });
      await until(() => acc.getLogin(o.loginId).prompt !== null);
      expect(acc.getLogin(o.loginId).prompt?.kind).toBe('code');
      expect((await post(`/api/pi-accounts/login/${o.loginId}/answer`, { promptId: 'q1', value: ' code123 ' })).status).toBe(200);
      await until(() => procs[0]!.stdinLines.length > 0);
      expect(procs[0]!.stdinLines[0]).toEqual({ t: 'answer', id: 'q1', value: 'code123' });
      expect((await post(`/api/pi-accounts/login/${o.loginId}/cancel`)).status).toBe(200);
      await until(() => acc.getLogin(o.loginId).status === 'failed');
      procs[0]!.close(2);

      const route = '/api/pi-accounts/models';
      expect((await post(route, { id, action: 'read' })).status).toBe(400);
      expect((await post('/api/pi-accounts/remove', { id })).status).toBe(200);
      expect(acc.list().list).toEqual([]);

      acc.startLogin({ method: 'custom', baseUrl: `${base}/v1`, apiKey: 'test-pi-custom', models: 'original' });
      await until(() => acc.list().login?.status === 'done');
      const custom = acc.list().list[0]!.id;
      const request = (action: string, options = {}) => post(route, { id: custom, action, ...options });
      expect((await request('delete')).status).toBe(400);
      // 会改写账号目录，只接受界面会话：带 Agent 令牌的请求拒绝
      const agent = await fetch(`${base}${route}`, { method: 'POST',
        headers: { 'content-type': 'application/json', 'x-cosyee-agent-token': 'x' },
        body: JSON.stringify({ id: custom, action: 'save', range: 'specified', models: ['agent'] }) });
      expect(agent.status).toBe(403);
      for (const url of ['/api/engines?engine=pi', '/api/engines?account=' + custom, '/api/delegate/models?backend=pi']) {
        const denied = await fetch(`${base}${url}&refresh=1`, { headers: { 'x-cosyee-agent-token': 'x' } });
        expect(denied.status, url).toBe(403);
      }
      expect((await request('save', { range: 'specified', models: [] })).status).toBe(400);
      expect((await request('save', { range: 'specified', models: ['valid', 'x'.repeat(201)] })).status).toBe(400);
      expect(await (await request('preview')).json()).toMatchObject({ models: upstream });
      expect(await (await request('read')).json()).toEqual({ range: 'specified', models: ['original'] });
      resetAccount.mockClear();
      expect(await (await request('save', { range: 'auto' })).json()).toEqual({ range: 'auto', models: upstream });
      expect(resetAccount).toHaveBeenCalledWith(custom);
      const selected = { range: 'specified', models: ['remote-80', 'manual'] };
      expect(await (await request('save', selected)).json()).toEqual(selected);
      expect(await (await request('read')).json()).toEqual(selected);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      pins.dispose();
      sessions.titles.close();
    }
  });
});
