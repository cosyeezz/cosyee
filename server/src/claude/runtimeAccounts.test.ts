import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { StopStore } from '../stops.js';
import type { StateStore } from '../workspaces.js';
import { withEffectiveModels, writeApiConfig, type ApiConfig } from '../accounts/api-config.js';
import type { PersistedJob } from '../delegate/record.js';
import { accountCandidates, modelForAccount, setDefaultRouteDeps, type RouteDeps } from '../delegate/routes.js';
import { apiFlagEnv, claudeEnv, setBeforeClaudeEnv, setClaudeApiResolver } from './bin.js';
import { Manager, type ManagerOptions, type SessionAccounts } from './manager.js';
import { testDual } from '../engine/testing/testDual.js';

const alias = (id: string) => ({ alias: { sonnet: { id } } });
const base: ApiConfig = { apiKey: 'fixture-key', authType: 'apiKey', baseUrl: 'https://example.invalid/private', models: alias('own') };
const job: PersistedJob = {
  conversationId: 'job', toolUseId: 'tool', description: 'test', agent: 'test', background: true, state: 'running', startedAt: 1,
};
let dir: string;
let manager: Manager | undefined;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-account-'));
});

afterEach(async () => {
  setDefaultRouteDeps(null);
  setBeforeClaudeEnv(null);
  setClaudeApiResolver(null);
  await manager?.shutdown();
  manager = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

function session(options: Partial<SessionAccounts>, extra: Partial<ManagerOptions> = {}) {
  const accounts: SessionAccounts = {
    resolve: vi.fn(() => ({ id: 'other', dir: null })), prepare: vi.fn(),
    ...options,
  };
  const sessionStore = {
    bind: vi.fn(),
    unbind: vi.fn(),
    binding: vi.fn(() => ({ engine: 'claude' as const })),
    resolveExistingBinding: vi.fn(() => ({ engine: 'claude' as const })),
    knownEngineId: vi.fn(() => 'claude' as const),
    hasEngineBinding: vi.fn(() => false),
    isRebuilt: vi.fn(() => false),
    configOf: vi.fn(() => null),
    setConfig: vi.fn(),
  };
  manager = new Manager({
    dual: testDual(),
    dots: { markUnread: vi.fn(), setBackground: vi.fn(), isRunning: () => false, getInflight: () => undefined } as unknown as ManagerOptions['dots'],
    sessions: {} as ManagerOptions['sessions'], deferRecover: true, accounts, sessionStore: sessionStore as never, ...extra,
  });
  return { manager, accounts, sessionStore };
}

it.each([
  [undefined, false, 'group'], ['', false, 'own'], [undefined, true, 'custom'],
] as const)('主进程、子空间、settings 和对齐共用账号映射 tag=%s custom=%s', (tag, custom, expected) => {
  const id = path.basename(dir);
  let url = base.baseUrl;
  const resolveApi = vi.fn((accountId: string, main: string | null) => {
    if (accountId !== id || main !== dir) return null;
    return withEffectiveModels({
      ...base, baseUrl: url, codebuddy: { accountId: 'upstream' }, tag,
      ...(custom ? { modelsCustom: true, models: alias('custom') } : {}),
    }, { wb: { models: alias('group') } });
  });
  setClaudeApiResolver(resolveApi);
  setBeforeClaudeEnv(() => { url = 'http://127.0.0.1:1234'; });
  const env = claudeEnv(path.join(dir, 'child'), dir, dir);
  expect(env.ANTHROPIC_BASE_URL).toBe(url);
  expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe(expected);
  expect(claudeEnv(dir).ANTHROPIC_DEFAULT_SONNET_MODEL).toBe(expected);
  expect(apiFlagEnv(dir, false)?.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe(expected);
  const { manager } = session({ resolveApi, validateTarget: () => ({ ok: true, dir }) });
  expect(manager.modelAvailableOnAccount('sid', id, 'opus')).toBe(false);
  expect(manager.modelAvailableOnAccount('sid', id, 'sonnet')).toBe(true);
});

it('解析返回空时不能重新读文件，解析异常不回显地址与凭据', () => {
  writeApiConfig(dir, base);
  setClaudeApiResolver(() => null);
  expect(claudeEnv(dir).ANTHROPIC_API_KEY).toBeUndefined();
  expect(apiFlagEnv(dir, false)).toBeNull();
  setClaudeApiResolver(() => { throw new Error(base.baseUrl + base.apiKey); });
  expect(() => claudeEnv(dir)).toThrow(/^Claude 账号配置不可用$/);
});

function routes(id: string): RouteDeps {
  return {
    backendFor: () => ({
      id: 'claude', label: 'Claude', available: () => true,
      models: async () => ({ models: [], current: null, at: 0 }),
      run: async () => { throw new Error('不应运行'); },
    }),
    accountsForGroup: () => [id], quota: () => null,
    cachedModels: () => ({ models: [{ value: id, displayName: id, efforts: [] }], current: null, at: 0 }),
  };
}

it.each([true, false])('宿主按注册撤销路线、解析器与环境钩子，先停旧实例=%s', oldFirst => {
  const install = (id: string) => {
    const hook = vi.fn();
    const offRoute = setDefaultRouteDeps(routes(id));
    const offApi = setClaudeApiResolver(() => ({ ...base, models: alias(id), codebuddy: { accountId: id } }));
    const offHook = setBeforeClaudeEnv(hook);
    return { hook, stop: () => { offRoute(); offApi(); offHook(); } };
  };
  const old = install('old');
  const current = install('current');
  const route = { backend: 'claude', group: 'claude', model: 'current', effort: null } as const;
  expect(accountCandidates('claude')).toEqual(['current']);
  expect(accountCandidates('claude', { deps: routes('explicit') })).toEqual(['explicit']);
  expect(modelForAccount(route, 'current')).toBe('current');
  expect(modelForAccount(route, 'current', routes('explicit'))).toBeNull();
  const [first, last] = oldFirst ? [old, current] : [current, old];
  first.stop();
  first.stop();
  const remaining = oldFirst ? 'current' : 'old';
  expect(accountCandidates('claude')).toEqual([remaining]);
  expect(modelForAccount(route, remaining)).toBe(oldFirst ? 'current' : null);
  expect(claudeEnv(dir).ANTHROPIC_DEFAULT_SONNET_MODEL).toBe(remaining);
  expect(last.hook).toHaveBeenCalledOnce();
  expect(first.hook).not.toHaveBeenCalled();
  last.stop();
  last.stop();
  expect(accountCandidates('claude')).toEqual([]);
  expect(modelForAccount(route, remaining)).toBe('current');
  expect(apiFlagEnv(dir, false)).toBeNull();
});

it('同一对象重复注册各自独立，清空后的旧注销不能影响新注册或复活旧项', () => {
  const deps = routes('shared');
  const resolve = () => base;
  const offRoute = setDefaultRouteDeps(deps);
  const offApi = setClaudeApiResolver(resolve);
  const offOtherRoute = setDefaultRouteDeps(deps);
  const offOtherApi = setClaudeApiResolver(resolve);
  offRoute(); offRoute(); offApi(); offApi();
  expect(accountCandidates('claude')).toEqual(['shared']);
  expect(apiFlagEnv(dir, false)?.ANTHROPIC_API_KEY).toBe(base.apiKey);
  setDefaultRouteDeps(null); setClaudeApiResolver(null);
  const offNewRoute = setDefaultRouteDeps(deps);
  const offNewApi = setClaudeApiResolver(resolve);
  offOtherRoute(); offOtherApi();
  expect(accountCandidates('claude')).toEqual(['shared']);
  expect(apiFlagEnv(dir, false)?.ANTHROPIC_API_KEY).toBe(base.apiKey);
  offNewRoute(); offNewApi();
  expect(accountCandidates('claude')).toEqual([]);
  expect(apiFlagEnv(dir, false)).toBeNull();
});

it('当前宿主拒绝或返回空时不回退到之前的解析器', () => {
  const prior = vi.fn(() => base);
  const off = setClaudeApiResolver(prior);
  const empty = setClaudeApiResolver(() => null);
  const reject = setClaudeApiResolver(() => { throw new Error('private'); });
  expect(() => apiFlagEnv(dir, false)).toThrow(/^Claude 账号配置不可用$/);
  reject();
  expect(apiFlagEnv(dir, false)).toBeNull();
  expect(prior).not.toHaveBeenCalled();
  empty();
  expect(apiFlagEnv(dir, false)?.ANTHROPIC_API_KEY).toBe(base.apiKey);
  off();
});

it('显式空标签不推断，桥接不改动解析结果', () => {
  const id = path.basename(dir);
  const api = Object.freeze({ ...base, tag: '', kiro: { method: 'apiKey' as const, credentialId: 1, keyId: 2 } });
  const resolveApi = vi.fn((): ApiConfig | null => withEffectiveModels(api, { kiro: { models: alias('wrong') } }));
  const bridge = vi.fn();
  setClaudeApiResolver(resolveApi);
  setBeforeClaudeEnv(bridge);
  expect(claudeEnv(dir).ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('own');
  expect(bridge).toHaveBeenCalledWith(dir);
  expect(resolveApi).toHaveBeenCalledWith(id, dir);
  expect(resolveApi).toHaveBeenCalledTimes(2);
  expect(api.baseUrl).toBe(base.baseUrl);
  resolveApi.mockReturnValue(null);
  expect(claudeEnv(dir).ANTHROPIC_API_KEY).toBeUndefined();
  const { manager, accounts } = session({
    boundAccount: () => id, sessionAccountState: () => ({ id, missing: true }), resolveApi,
  });
  expect(() => manager['createRunner']('old', dir, false, { model: 'sonnet', effort: 'medium' }, true))
    .toThrow('会话账号不可用');
  expect(accounts.prepare).not.toHaveBeenCalled();
});

it('升级核验中不改用其他委派账号，发送可重试，恢复等待同一绑定', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let pending = true;
  const deps = { ...routes('other'), defaultAccountForGroup: () => 'old', directoryReady: () => pending ? gate : undefined };
  const { manager, sessionStore } = session({ boundAccount: () => 'old',
    sessionAccountState: () => ({ id: 'old', missing: false }), directoryReady: deps.directoryReady });
  try {
    expect(accountCandidates('claude', { deps })).toEqual([]);
    const failure = await manager['sendInternal']('old', dir, 'test', { model: 'sonnet', effort: 'medium' })
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({ status: 409, message: expect.stringMatching(/正在核验.*重试/) });
    const done = vi.fn();
    const resume = manager.coordinator.recovery.resumeSession('old', 'deliver-only', 'restart', { cwd: dir }).then(done);
    await new Promise(resolve => setImmediate(resolve));
    expect(done).not.toHaveBeenCalled();
    pending = false; release();
    await resume;
    expect(done).toHaveBeenCalledOnce();
    expect(sessionStore.bind).not.toHaveBeenCalled();
  } finally { release(); }
});

it('失效绑定拦截启动、队列和委派恢复，不改绑或清理历史', async () => {
  const stops = new StopStore({ state: { stops: {} }, save: vi.fn() } as unknown as StateStore);
  const locateSync = vi.fn();
  const { manager, accounts } = session({
    sessionAccountState: () => ({ id: 'gone', missing: true }), boundAccount: () => 'gone',
  }, {
    stops,
    sessions: { locateSync } as unknown as ManagerOptions['sessions'],
    store: { state: { stops: { old: {} }, autoPinned: {}, deleted: {} } } as unknown as ManagerOptions['store'],
    delegateBackends: {},
  });
  const config = { model: 'sonnet', effort: 'medium' } as const;
  expect(() => manager['createRunner']('old', dir, false, config, true)).toThrow('会话账号不可用');
  await expect(manager['sendInternal']('old', dir, 'test', config)).rejects.toThrow('会话账号不可用');
  await manager.coordinator.recovery.resumeSession('old', 'deliver-only', 'restart', { cwd: dir });
  expect(stops.get('old')).toMatchObject({ state: 'stopped', reason: expect.stringContaining('账号不可用') });
  await expect(manager['buildResumeCtx']('old', { ...job, cwd: dir })).resolves.toBeNull();
  manager.coordinator.recovery['reconcileGhostSessions']();
  expect(locateSync).not.toHaveBeenCalled();
  expect(accounts.resolve).not.toHaveBeenCalled();
  expect(accounts.prepare).not.toHaveBeenCalled();
  expect(manager['sessionStore']!.bind).not.toHaveBeenCalled();
});

it('旧解析器回落到其他账号时，准备目录和对齐之前拒绝执行', () => {
  const { manager, accounts } = session({ boundAccount: () => 'original', resolveApi: vi.fn() });
  const config = { model: 'sonnet', effort: 'medium' } as const;
  expect(() => manager['createRunner']('old', dir, false, config, true)).toThrow('会话账号不可用');
  expect(() => manager['alignedForSend']('old', config)).toThrow('会话账号不可用');
  expect(accounts.prepare).not.toHaveBeenCalled();
  expect(accounts.resolveApi).not.toHaveBeenCalled();
});

it('已发送的会话不能通过新建标记或草稿入口换绑，迟到的旧实例也不能覆盖绑定', async () => {
  const { manager, sessionStore } = session({ boundAccount: () => 'original' }, {
    sessions: { locate: vi.fn(async () => null) } as unknown as ManagerOptions['sessions'],
  });
  manager['profiles'].bind('old', manager['profiles'].current().id);
  const config = { model: 'sonnet', effort: 'medium' } as const;
  expect(() => manager['newSessionConfig']('old', { account: 'next', config })).toThrow('会话已开始');
  await expect(manager.setDraftAccount('old', dir, 'next')).rejects.toThrow('会话已开始');
  manager['bindRunnerAccount']('old', { accountId: 'late' } as Parameters<Manager['bindRunnerAccount']>[1]);
  expect(sessionStore.bind).not.toHaveBeenCalled();
});

it('委派恢复按账号族读取宿主的实时停用状态', () => {
  const isAccountDisabled = vi.fn(() => true);
  const { manager } = session({}, {
    store: { isAccountDisabled } as unknown as ManagerOptions['store'],
  });
  const jobs = manager['jobsFor']('old');
  const backend = { id: 'kirocli', available: () => true, run: vi.fn(), label: 'fake', models: vi.fn() };
  expect(() => jobs['routing'].checkResumeAccount(backend, 'disabled')).toThrow('已停用');
  expect(isAccountDisabled).toHaveBeenCalledWith('claude', 'disabled');
  isAccountDisabled.mockReturnValue(false);
  expect(() => jobs['routing'].checkResumeAccount(backend, 'disabled')).not.toThrow();
});
