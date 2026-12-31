import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import childProcess from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DELEGATE_BACKEND_IDS, type AccountDeltaMessage, type AccountFamilyStates, type AccountSnapshot,
  type ServerMsg, type SubagentState } from '@cosyee/shared';
import { isolatedAccountsRoot } from './isolated.js';
import { AccountService } from './account-service.js';
import { AccountSnapshotIndex } from './account-snapshot.js';
import type { KiroRuntime } from './subagent-accounts.js';
import { emptyFields } from './account-migration.js';
import { accountUseCount, acquireAccountUse, purgeAccount } from './account-purge.js';
import { credFileIn, localCredFile } from './codebuddy-env.js';
import { fetchUsage } from '../usage.js';
import { AccountDatabase, type AccountKey } from './database.js';
import { Accounts } from './index.js';
import { AgyAccounts } from './agy.js';
import { CodexAccounts } from './codex.js';
import { hashApiKey } from './codex-status.js';
import { CodeBuddyAccounts, hashUid } from './codebuddy.js';
import { DshAccounts } from './dsh.js';
import { PiAccounts } from './pi.js';
import { StateStore } from '../workspaces.js';
import { Scheduler } from '../scheduler/engine.js';
import { setActiveConfigDir } from '../paths.js';

let home: string;
let port = 0;
const cleanup: Array<() => void | Promise<void>> = [];
const fake = 'synthetic-only-1234';
const sample = (at: number) => ({ at, limits: [{ kind: 'session' as const, percent: 20, severity: 'normal' as const, resetsAt: null }] });
const claude = { family: 'claude', id: 'default' } as const;
const codex = { family: 'codex', id: 'default' } as const;
const pi = { family: 'pi', id: 'same' } as const;
const put = (dir: string, file: string, value: unknown) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), JSON.stringify(value));
};

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'accounts-sim-'));
  for (const key of [
    'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'COSYEE_HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR',
    'CODEX_HOME', 'DSH_HOME', 'AGY_HOME', 'CODEBUDDY_HOME', 'KIRO_HOME', 'PI_CODING_AGENT_DIR', 'PI_HOME', 'GEMINI_CLI_HOME',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR', 'COSYEE_ACCOUNTS_DIR',
    'COSYEE_SUBAGENT_ACCOUNTS_DIR', 'COSYEE_AGY_ACCOUNTS_DIR', 'COSYEE_CODEX_ACCOUNTS_DIR', 'COSYEE_CODEBUDDY_ACCOUNTS_DIR',
    'COSYEE_DSH_ACCOUNTS_DIR', 'COSYEE_PI_ACCOUNTS_DIR', 'COSYEE_KIROCLI_DIR',
  ]) vi.stubEnv(key, path.join(home, key));
  vi.stubEnv('PATH', home);
  setActiveConfigDir(null);
  const reject = (): never => { throw new Error('禁止外部调用'); };
  for (const name of ['exec', 'execFile', 'execSync', 'execFileSync', 'spawn', 'spawnSync', 'fork'] as const) {
    vi.spyOn(childProcess, name).mockImplementation(reject);
  }
  syncBuiltinESMExports();
  const connect = net.Socket.prototype.connect;
  vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: net.Socket, ...args: unknown[]) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const target = first as { host?: string; port?: number };
    if (!port || target.host !== '127.0.0.1' || Number(target.port) !== port) reject();
    return Reflect.apply(connect, this, args);
  });
  const request = globalThis.fetch;
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    if (!port || new URL(url).origin !== `http://127.0.0.1:${port}`) reject();
    return request(url, { ...init, redirect: 'error' });
  });
});

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  port = 0;
  setActiveConfigDir(null);
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

function memory() {
  const db = new AccountDatabase({ file: ':memory:' });
  cleanup.push(() => db.close());
  return db;
}
function addPi(db: AccountDatabase, id: string) {
  const account = { id, label: 'Pi', dir: path.join(home, id), createdAt: 1, provider: 'mock', authType: 'apiKey' as const };
  fs.mkdirSync(account.dir, { recursive: true });
  db.write([{ op: 'add', family: 'pi', account, place: 'host', directoryPlace: 'host' }]);
  return account.dir;
}
async function addAgy(db: AccountDatabase, keys: AccountKey[]) {
  for (const { id } of keys) {
    const dir = path.join(home, id);
    fs.mkdirSync(dir, { recursive: true });
    db.write([{ op: 'add', family: 'agy', place: 'host', account: { id, dir, label: id, createdAt: 1 } }]);
  }
  await db.directoriesReady();
}
function fixture(db: AccountDatabase) {
  const scheduler = new Scheduler();
  cleanup.push(async () => { await scheduler.shutdown(); });
  const source = () => ({
    supportsSnapshotRefresh: vi.fn(() => false),
    refreshSnapshot: vi.fn(async (_id: string, _generation: number, _signal: AbortSignal) => false), isLoggingIn: () => false,
    observeLocalLogin: vi.fn(async (_id: string, _generation: number, _signal: AbortSignal) => {}),
  });
  const state = { installed: false, duplicates: 0 };
  const families: AccountFamilyStates = { claude: state, agy: state, codex: state, dsh: state, pi: state,
    codebuddy: { ...state, localImport: { available: false, added: false, nickname: null } } };
  const messages: AccountDeltaMessage[] = [];
  const sources = {
    claude: { isLoggingIn: () => false, currentUsageGeneration: (id: string) => db.get({ family: 'claude', id })?.generation, observeStatus: vi.fn(async () => false) },
    agy: source(), codex: source(), dsh: source(), pi: source(), codebuddy: source(),
  };
  const deps: ConstructorParameters<typeof AccountService>[0] = {
    db, scheduler, sources, families: () => families, running: () => 0, occupied: () => false,
    broadcast: message => messages.push(message), usage: vi.fn(async () => null), balance: vi.fn(async () => null),
    record: vi.fn(), cleanupKiro: async () => 'retry',
  };
  const open = () => {
    const service = new AccountService(deps);
    cleanup.push(() => service.stop());
    return service;
  };
  return { deps, sources, scheduler, messages, open };
}
const row = (snapshot: AccountSnapshot, key: AccountKey) => snapshot.rows.find(a => a.id === key.id && a.family === key.family);

it('代理与调度未启动也只读本地身份：两种 default、Pi 有无登录、隐藏保持和换号', async () => {
  const store = new StateStore(path.join(home, 'state.json'));
  await store.load();
  cleanup.push(() => store.closeAccounts());
  const db = store.accountDb;
  const cc = new Accounts({ store, running: () => 0, stop: async () => {}, onChanged: () => {}, resolveClaude: () => null });
  const cx = new CodexAccounts({ store, resolveCodex: () => null });
  const pp = new PiAccounts({ store, resolvePi: () => null });
  cleanup.push(() => { cc.dispose(); cx.dispose(); pp.dispose(); });
  const local = process.env.CLAUDE_CONFIG_DIR!;
  const cxDir = path.join(process.env.COSYEE_CODEX_ACCOUNTS_DIR!, 'default');
  put(local, '.credentials.json', { claudeAiOauth: { accessToken: fake } });
  put(local, '.claude.json', { oauthAccount: { accountUuid: 'first' } });
  put(cxDir, 'auth.json', { OPENAI_API_KEY: fake });
  put(addPi(db, pi.id), 'auth.json', { mock: { type: 'api_key', key: fake } });
  addPi(db, 'none');
  const { deps, open, messages } = fixture(db);
  Object.assign(deps.sources, { claude: cc, codex: cx, pi: pp });
  const service = open();
  await vi.waitFor(() => {
    const snapshot = service.snapshot();
    expect(row(snapshot, claude)?.login.status).toBe('loggedIn');
    expect(row(snapshot, codex)).toMatchObject({ authMode: 'apiKey', login: { status: 'loggedIn' } });
    expect(row(snapshot, pi)).toMatchObject({ login: { status: 'loggedIn' }, quota: { status: 'unavailable' } });
    expect(row(snapshot, { family: 'pi', id: 'none' })?.login.status).toBe('loggedOut');
  });
  expect(await service.refresh(pi)).toBe(false);
  expect(deps.usage).not.toHaveBeenCalled();
  expect(deps.balance).not.toHaveBeenCalled();
  expect(JSON.stringify([service.snapshot(), messages])).not.toMatch(/synthetic-only|accessToken|auth\.json|keyHint|loginId|USERPROFILE/);
  db.write([{ op: 'hideLocal', family: 'claude', identity: 'uuid:first' }, { op: 'hideLocal', family: 'codex', identity: hashApiKey(fake) }]);
  service.stop();
  const seen = vi.spyOn(pp, 'observeLocalLogin');
  const again = open();
  await vi.waitFor(() => expect(seen).toHaveBeenCalledTimes(2));
  for (const key of [claude, codex]) {
    expect(row(again.snapshot(), key)).toBeUndefined();
    expect(again.accountUsage(key)).toBeUndefined();
  }
  again.stop();
  put(local, '.claude.json', { oauthAccount: { accountUuid: 'second' } });
  put(cxDir, 'auth.json', { OPENAI_API_KEY: fake + '-changed' });
  const changed = open();
  await vi.waitFor(() => {
    for (const key of [claude, codex]) expect(row(changed.snapshot(), key)?.login.status).toBe('loggedIn');
  });
});

it('Claude 不能从本机联网时不查额度、不记失败并保留原值；放开后照常查询', async () => {
  const db = memory();
  const dir = path.join(home, 'sub1');
  put(dir, '.credentials.json', { claudeAiOauth: { accessToken: fake } });
  const key = { family: 'claude', id: 'sub1' } as const;
  db.write([{ op: 'add', family: 'claude', place: 'host', directoryPlace: 'host', account: { id: 'sub1', label: '', dir, createdAt: 1 } }]);
  const at = Date.now() - 600_000;
  db.write([{ op: 'observe', key, generation: 1, value: { at, login: { status: 'loggedIn' }, quota: { kind: 'claude', info: sample(at) } } }]);
  const before = db.get(key)?.observation?.quota;
  expect(before).toMatchObject({ status: 'ok' });
  const { deps, sources, scheduler, open } = fixture(db);
  sources.claude.observeStatus.mockResolvedValue(true);
  let blocked = true;
  const hostBlocked = vi.fn(() => blocked);
  deps.hostBlocked = hostBlocked;
  const service = open();
  await tick();
  service.start();
  scheduler.start();
  await service.refresh(key);
  expect(hostBlocked).toHaveBeenCalledWith('sub1');
  expect(deps.usage).not.toHaveBeenCalled();
  expect(db.get(key)?.observation?.quota).toEqual(before);
  blocked = false;
  await service.refresh(key);
  expect(deps.usage).toHaveBeenCalledTimes(1);
});

it('运行时只读本机：Pi 退出与恢复、Codex 同号隐藏与换号、Claude 退出换代均不探额度', async () => {
  const store = new StateStore(path.join(home, 'state.json'));
  await store.load();
  cleanup.push(() => store.closeAccounts());
  const db = store.accountDb;
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const { deps, open, scheduler } = fixture(db);
  const main = new Accounts({ store, running: () => 0, stop: async () => {}, onChanged: () => {}, resolveClaude: () => null });
  const cx = new CodexAccounts({ store, resolveCodex: () => null });
  const pp = new PiAccounts({ store, resolvePi: () => null });
  cleanup.push(() => { main.dispose(); cx.dispose(); pp.dispose(); });
  Object.assign(deps.sources, { claude: main, codex: cx, pi: pp });
  const changed = vi.fn();
  deps.onGenerationChange = changed;
  const local = process.env.CLAUDE_CONFIG_DIR!;
  const cxDir = db.get(codex)!.dir!;
  put(local, '.credentials.json', { claudeAiOauth: { accessToken: fake } });
  put(local, '.claude.json', { oauthAccount: { accountUuid: 'first' } });
  put(cxDir, 'auth.json', { OPENAI_API_KEY: fake });
  const dir = addPi(db, pi.id);
  const login = () => put(dir, 'auth.json', { mock: { type: 'api_key', key: fake } });
  login();
  const probes = [vi.spyOn(cx, 'refreshSnapshot'), vi.spyOn(pp, 'refreshSnapshot'), deps.usage, deps.balance];
  const service = open();
  await vi.waitFor(() => {
    for (const key of [pi, claude, codex]) expect(db.get(key)?.observation?.login.status).toBe('loggedIn');
  });
  service.start();
  scheduler.start();
  now += 100;
  fs.unlinkSync(path.join(dir, 'auth.json'));
  expect(await service.refresh(pi)).toBe(true);
  expect(row(service.snapshot(), pi)).toMatchObject({ login: { status: 'loggedOut' }, quota: { status: 'unavailable', fetchedAt: null } });
  login();
  now += 100;
  expect(await service.refresh(pi)).toBe(true);
  expect(row(service.snapshot(), pi)?.login.status).toBe('loggedIn');
  fs.unlinkSync(path.join(local, '.credentials.json'));
  fs.unlinkSync(path.join(local, '.claude.json'));
  const previous = db.get(claude)!.generation;
  expect(await service.refresh(claude)).toBe(true);
  expect(db.get(claude)).toMatchObject({ generation: previous + 1, observation: { login: { status: 'loggedOut' } } });
  db.write([{ op: 'hideLocal', family: 'codex', identity: hashApiKey(fake) }]);
  const hidden = db.get(codex)!.generation;
  expect(await service.refresh(codex)).toBe(false);
  expect(row(service.snapshot(), codex)).toBeUndefined();
  expect(acquireAccountUse(db, codex)).toBeNull();
  put(cxDir, 'auth.json', { OPENAI_API_KEY: fake + '-other' });
  now += 11 * 60_000;
  expect(await service.refresh(codex)).toBe(true);
  expect(db.get(codex)).toMatchObject({ generation: hidden + 1, observation: { login: { status: 'loggedIn' }, authMode: 'apiKey' } });
  expect(changed).toHaveBeenCalledWith(codex, true, false);
  expect(changed).toHaveBeenCalledWith(claude, true, false);
  expect(row(service.snapshot(), codex)?.quota.status).toBe('unavailable');
  for (const probe of probes) expect(probe).not.toHaveBeenCalled();
  expect(childProcess.spawn).not.toHaveBeenCalled();
  expect(childProcess.execFile).not.toHaveBeenCalled();
});

it('Agy、Dsh、CodeBuddy 实际本地入口补种；换号、无凭据和不可读都不使用旧登录启动探测', async () => {
  const store = new StateStore(path.join(home, 'state.json'));
  await store.load();
  cleanup.push(() => store.closeAccounts());
  const db = store.accountDb;
  const { deps, open, scheduler } = fixture(db);
  const agy = new AgyAccounts({ store });
  const dsh = new DshAccounts({ store });
  const codebuddy = new CodeBuddyAccounts({ store });
  cleanup.push(() => { agy.dispose(); dsh.dispose(); codebuddy.dispose(); });
  Object.assign(deps.sources, { agy, dsh, codebuddy });
  const keys = (['agy', 'dsh', 'codebuddy'] as const).map(family => ({ family, id: 'same' }));
  const probes = [agy, dsh, codebuddy].map(source => vi.spyOn(source, 'refreshSnapshot').mockResolvedValue(false));
  for (const { family, id } of keys) {
    const dir = path.join(home, family, id);
    fs.mkdirSync(dir, { recursive: true });
    db.write([{ op: 'add', family, place: 'host', account: { id, dir, label: '', createdAt: 1 } }]);
  }
  const token = (name: string) => put(db.get(keys[0])!.dir!, 'antigravity-oauth-token',
    { refresh_token: fake, id_token_email: `${name}@example.invalid` });
  token('first');
  const service = open();
  await vi.waitFor(() => expect(keys.map(key => db.get(key)?.observation?.login.status)).toEqual(['loggedIn', 'loggedOut', 'loggedOut']));
  service.start();
  scheduler.start();
  const previous = db.get(keys[0])!.generation;
  token('other');
  expect(await service.refresh(keys[0])).toBe(true);
  expect(db.get(keys[0])!.generation).toBe(previous + 1);
  const before = db.get(keys[0])!.observation;
  put(db.get(keys[0])!.dir!, 'antigravity-oauth-token', {});
  expect(await service.refresh(keys[0])).toBe(false);
  expect(db.get(keys[0])?.observation).toEqual(before);
  for (const key of keys.slice(1)) await service.refresh(key);
  for (const probe of probes) expect(probe).not.toHaveBeenCalled();
  expect(childProcess.spawn).not.toHaveBeenCalled();
  expect(childProcess.execFile).not.toHaveBeenCalled();
});

it('同名跨族隔离，普通读取/改名不再播种；回执与广播同帧，软移除保留账本名', async () => {
  const db = memory();
  const { sources, open, messages } = fixture(db);
  const other = { family: 'codex', id: pi.id } as const;
  addPi(db, pi.id);
  fs.mkdirSync(path.join(home, 'cx'), { recursive: true });
  db.write([{ op: 'add', family: other.family, place: 'host', directoryPlace: 'host', account: { id: other.id, dir: path.join(home, 'cx'), label: 'Codex', createdAt: 1 } }]);
  const service = open();
  await vi.waitFor(() => expect(sources.pi.observeLocalLogin).toHaveBeenCalledOnce());
  const full = vi.spyOn(db, 'snapshot');
  const get = vi.spyOn(db, 'get');
  const before = service.snapshot().revision;
  db.write([{ op: 'patch', key: pi, patch: { label: '新备注' } }]);
  const result = service.result(before);
  expect(messages.at(-1)).toEqual({ t: 'accounts.delta', delta: result.delta });
  expect(result.delta?.upserts.map(r => [r.family, r.id])).toEqual([['pi', pi.id]]);
  expect(service.ledgerName(pi)).toBe('新备注');
  expect(service.ledgerName(other)).toBe('Codex');
  await tick();
  expect(sources.pi.observeLocalLogin).toHaveBeenCalledOnce();
  expect(full).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
  db.write([{ op: 'remove', key: pi, at: 10 }]);
  expect(service.result(before)).toEqual({ revision: before + 2, delta: null, deltas: messages.map(m => m.delta) });
  expect(service.accountUsage(pi)).toBeUndefined();
  expect(row(service.snapshot(), pi)).toBeUndefined();
  expect(service.ledgerName(pi)).toBe('新备注');
  expect(service.ledgerName(other)).toBe('Codex');
});

it('实际服务按族查生效默认和委派：跳过停用与未登录，同身份只开放胜者，停机拒读', () => {
  const db = memory();
  const { deps, open } = fixture(db);
  addPi(db, pi.id);
  const [first, disabled, unknown, last, duplicate] = ['same', 'skip', 'none', 'last', 'copy']
    .map(id => ({ family: 'codex' as const, id }));
  for (const key of [first, disabled, unknown, last, duplicate]) {
    db.write([{ op: 'add', family: key.family, place: 'host', directoryPlace: 'host', account: { id: key.id, dir: path.join(home, 'cx', key.id),
      label: '', createdAt: 1, ...((key === first || key === duplicate) && { identityHash: 'a'.repeat(64) }) } }]);
    if (key !== unknown) db.write([{ op: 'observe', key, generation: 1, value: { at: 1, login: { status: 'loggedIn' } } }]);
  }
  const k1 = addMain(db, 'kiro', true), k2 = addMain(db, 'next', true);
  db.write([{ op: 'delegate', group: 'kirocli', id: k2.id }, { op: 'delegate', group: 'codex', id: last.id }]);
  deps.running = key => key.family === 'codex' ? 2 : 3;
  const service = open();
  expect(service.accountUsage(first)?.nextDefault).toBe(disabled.id);
  db.write([{ op: 'patch', key: disabled, patch: { disabled: true } }]);
  expect(service.accountUsage(first)).toEqual({ running: 2, isDefault: true, nextDefault: last.id, delegateDefault: [] });
  expect(service.accountUsage(pi)).toEqual({ running: 3, isDefault: true, nextDefault: null, delegateDefault: ['pi'] });
  expect(service.accountUsage(last)).toEqual({ running: 2, isDefault: false, delegateDefault: ['codex'] });
  expect(service.accountUsage(duplicate)).toBeUndefined();
  expect(service.accountUsage({ ...first, id: 'gone' })).toBeUndefined();
  expect(service.accountUsage(k1)?.delegateDefault).toEqual(['kiro']);
  expect(service.accountUsage(k2)?.delegateDefault).toEqual(['kirocli']);
  db.write([{ op: 'delegate', group: 'kirocli', id: null }, { op: 'remove', key: last, at: 20 },
    { op: 'remove', key: duplicate, at: 20 }]);
  expect(service.accountUsage(k1)?.delegateDefault).toEqual(['kiro', 'kirocli']);
  expect(service.accountUsage(first)).toEqual({ running: 2, isDefault: true, nextDefault: null, delegateDefault: ['codex'] });
  expect(service.accountUsage(last)).toBeUndefined();
  service.stop();
  expect(() => service.accountUsage(first)).toThrow('暂不可用');
});

it('投影信号：只核目标当代，合并空族与纯候选变化，不读列表、快照或伪造观测', async () => {
  const db = memory();
  const { deps, open, messages } = fixture(db);
  const key = addMain(db, 'first', true), other = addMain(db, 'second', true);
  const target = { id: key.id, generation: 1 };
  for (const k of [key, other]) db.write([{ op: 'observe', key: k, generation: 1, value: { at: 1, login: { status: 'loggedIn' } } }]);
  const runtime: KiroRuntime = { proxy: 'starting', credential: 'unknown', kirocliInstalled: true };
  const peek = vi.fn((id: string, _generation: number) => ({ ...runtime, legacy: id === key.id ? runtime.legacy : true,
    error: fake, reason: fake, dir: fake }));
  deps.kiroRuntime = peek;
  const published = vi.fn();
  deps.onPublished = published;
  const service = open();
  // 初始 default 与合成账号共用两路本地播种，等它们退出后再统计投影路径。
  await vi.waitFor(() => expect(deps.sources.claude.observeStatus).toHaveBeenCalledWith(other.id, 1, expect.any(AbortSignal)));
  await tick();
  const baseline = db.revision;
  const observation = db.get(key)?.observation;
  const write = vi.spyOn(db, 'write');
  const forbidden = [vi.spyOn(db, 'snapshot'), vi.spyOn(db, 'get'), vi.spyOn(AccountSnapshotIndex.prototype, 'snapshot'),
    vi.spyOn(deps, 'running'), vi.spyOn(fs, 'readFileSync'), vi.spyOn(fs, 'readdirSync')];
  peek.mockClear();
  runtime.legacy = false;
  published.mockImplementationOnce(() => service.notifyProjection([], 'all'));
  service.notifyProjection([], [target, target]);
  await tick();
  expect(write).not.toHaveBeenCalled();
  expect(service.subagentAccounts(true).some(a => a.group === 'kirocli')).toBe(false);
  service.start();
  await tick();
  expect(write).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledWith([{ op: 'invalidateProjection', key, generation: 1 }]);
  expect(messages[0].delta).toEqual({ baseRevision: baseline, revision: baseline + 1, upserts: [], removals: [] });
  expect(published).toHaveBeenCalledOnce();
  const candidates = () => service.subagentAccounts(true).filter(a => a.group === 'kirocli').map(a => a.id);
  expect(candidates()).toEqual([key.id]);
  expect(peek.mock.calls).toEqual([[key.id, 1], [key.id, 1]]);
  peek.mockClear();
  service.notifyProjection([], [target]);
  service.notifyProjection([], [target, { ...target, generation: 100 }]);
  await tick();
  expect(peek.mock.calls).toEqual([[key.id, 1]]);
  expect(write).toHaveBeenCalledOnce();
  const families = deps.families();
  families.pi = { ...families.pi, installed: true };
  runtime.proxy = 'ready';
  runtime.credential = 'ok';
  service.notifyProjection(['pi', 'pi']);
  service.notifyProjection(['pi'], [target]);
  await tick();
  expect(write).toHaveBeenCalledTimes(2);
  expect(write.mock.calls[1][0]).toEqual([{ op: 'invalidateProjection', families: ['pi'] }, { op: 'invalidateProjection', key, generation: 1 }]);
  expect(messages[1].delta.families).toEqual({ pi: families.pi });
  expect(messages[1].delta.upserts).toMatchObject([{ id: key.id, kiro: { proxy: 'ready', credential: 'ok', kirocli: true } }]);
  runtime.credential = 'disabled';
  service.notifyProjection([], [target]);
  await tick();
  expect(candidates()).toEqual([]);
  expect(messages[2].delta.upserts).toMatchObject([{ id: key.id, kiro: { credential: 'disabled', kirocli: false } }]);
  runtime.proxy = 'stopped';
  runtime.kirocliInstalled = false;
  service.notifyProjection([], [target]);
  service.notifyProjection([], 'all');
  service.notifyProjection([], [target]);
  await tick();
  expect(write).toHaveBeenCalledTimes(4);
  expect(messages[3].delta.upserts.map(r => r.id).sort()).toEqual([key.id, other.id]);
  for (const r of messages[3].delta.upserts) expect(r).toMatchObject({ kiro: { proxy: 'stopped', credential: 'unknown', kirocli: false, kirocliReason: '未安装 Kiro CLI' } });
  runtime.kirocliInstalled = true;
  service.notifyProjection([], 'all');
  await tick();
  expect(messages[4].delta.upserts.find(r => r.id === other.id)).toMatchObject({ kiro: { kirocli: false, kirocliReason: expect.stringContaining('旧版') } });
  expect(candidates()).toEqual([key.id]);
  expect(service.result(baseline).deltas).toEqual(messages.map(m => m.delta));
  expect(JSON.stringify(messages)).not.toContain(fake);
  for (const spy of forbidden) { expect(spy.mock.calls.length, spy.getMockName()).toBe(0); spy.mockRestore(); }
  expect(db.get(key)?.observation).toEqual(observation);
});

it('投影信号：既有提交优先；换代、移除、恢复、关库与停机后丢弃旧批次', async () => {
  const db = memory();
  const { deps, open, messages } = fixture(db);
  const key = addMain(db, 'single', true);
  const target = { id: key.id, generation: 1 };
  const runtime: KiroRuntime = { proxy: 'ready', credential: 'ok', kirocliInstalled: true, legacy: false };
  const peek = vi.fn(() => runtime);
  deps.kiroRuntime = peek;
  let live = true;
  deps.isOpen = () => live;
  const service = open();
  service.start();
  await tick();
  const write = vi.spyOn(db, 'write');
  runtime.credential = 'missing';
  service.notifyProjection([], [target]);
  db.write([{ op: 'observe', key, generation: 1, value: { at: 1, login: { status: 'loggedIn' } } }]);
  await tick();
  expect(write).toHaveBeenCalledOnce();
  expect(messages[0].delta.upserts).toMatchObject([{ id: key.id, kiro: { credential: 'missing' } }]);
  expect(service.subagentAccounts(true).some(a => a.group === 'kirocli')).toBe(false);
  service.notifyProjection([], [target]);
  db.write([{ op: 'invalidate', key }]);
  peek.mockClear();
  runtime.credential = 'ok';
  service.notifyProjection([], [target]);
  await tick();
  expect(peek).not.toHaveBeenCalled();
  expect(write).toHaveBeenCalledTimes(2);
  const next = { ...target, generation: 2 };
  service.notifyProjection([], [next]);
  vi.spyOn(db, 'readCommit').mockImplementationOnce(() => { throw new Error(fake); });
  db.write([{ op: 'patch', key, patch: { label: '新名' } }]);
  expect(messages.at(-1)?.delta.baseRevision).toBe(0);
  peek.mockClear();
  await tick();
  expect(peek).not.toHaveBeenCalled();
  service.notifyProjection([], [next]);
  db.write([{ op: 'remove', key, at: 3 }]);
  service.notifyProjection([], [next]);
  await tick();
  expect(peek).not.toHaveBeenCalled();
  const states = deps.families();
  states.dsh = { ...states.dsh, installed: true };
  service.notifyProjection(['dsh']);
  live = false;
  await tick();
  live = true;
  service.notifyProjection(['dsh'], 'all');
  await tick();
  expect(write).toHaveBeenCalledTimes(4);
  expect(messages).toHaveLength(4);
});

it('播种限并发，启用只补目标，取消与代次阻止迟到写入，stop 后不再处理', async () => {
  const db = memory();
  const { sources, open } = fixture(db);
  const waiting: Array<{ id: string; signal: AbortSignal; finish(): void }> = [];
  sources.pi.observeLocalLogin.mockImplementation(async (id, generation, signal) => {
    await new Promise<void>(finish => waiting.push({ id, signal, finish }));
    if (!signal.aborted) db.write([{ op: 'observe', key: { family: 'pi', id }, generation, value: { at: 10, login: { status: 'loggedIn' } } }]);
  });
  const service = open();
  addPi(db, pi.id);
  addPi(db, 'twoo');
  addPi(db, 'last');
  expect(waiting).toHaveLength(0);
  await vi.waitFor(() => expect(waiting).toHaveLength(2));
  expect(accountUseCount(db, pi)).toBe(1);
  db.write([{ op: 'patch', key: pi, patch: { disabled: true } }]);
  expect(waiting[0].signal.aborted).toBe(true);
  db.write([{ op: 'patch', key: pi, patch: { disabled: false } }]);
  waiting[0].finish();
  waiting[1].finish();
  await vi.waitFor(() => expect(waiting.map(w => w.id)).toEqual(['same', 'twoo', 'last', 'same']));
  expect(db.get(pi)?.observation).toBeUndefined();
  expect(sources.pi.observeLocalLogin.mock.calls.at(-1)?.[1]).toBe(db.get(pi)?.generation);
  service.stop();
  for (const job of waiting.slice(2)) { expect(job.signal.aborted).toBe(true); job.finish(); }
  await tick();
  expect(accountUseCount(db, pi)).toBe(0);
  expect(db.get(pi)?.observation).toBeUndefined();
  expect(() => service.snapshot()).toThrow('账号快照暂不可用');
});

it('增量读取失败只通知补读，不返回旧帧或原始错误', () => {
  const db = memory();
  const { open, messages } = fixture(db);
  const service = open();
  const before = service.revision();
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(db, 'readCommit').mockImplementationOnce(() => { throw new Error(fake); });
  addPi(db, pi.id);
  expect(service.result(before)).toEqual({ revision: db.revision, delta: null });
  expect(messages.at(-1)?.delta.baseRevision).not.toBe(before);
  expect(row(service.snapshot(), pi)?.label).toBe('Pi');
  expect(JSON.stringify([messages, errors.mock.calls])).not.toContain(fake);
});

it('只保留 128 个连续白名单帧，读回与广播互不污染，越界或停止只给版本', () => {
  const db = memory();
  addPi(db, pi.id);
  const { open, messages } = fixture(db);
  const service = open();
  const before = service.revision();
  const full = vi.spyOn(db, 'snapshot');
  const snapshot = vi.spyOn(AccountSnapshotIndex.prototype, 'snapshot');
  expect(service.result(before)).toEqual({ revision: before, delta: null });
  for (let n = 1; n <= 129; n++) db.write([{ op: 'patch', key: pi, patch: { label: `版本${n}` } }]);
  const revision = before + 129;
  expect(messages).toHaveLength(129);
  for (const since of [before, revision, revision + 1, revision - 0.5, NaN]) {
    expect(service.result(since)).toEqual({ revision, delta: null });
  }
  const result = service.result(before + 1);
  expect(result).toEqual({ revision, delta: null, deltas: messages.slice(1).map(m => m.delta) });
  expect(JSON.stringify(result)).not.toMatch(/identityHash|hiddenIdentity|generation|"dir"|accounts-sim-|keyHint|accessToken/);
  expect(service.result(revision - 1)).toEqual({ revision, delta: messages.at(-1)!.delta });
  result.deltas![0].upserts[0].label = fake;
  messages.at(-1)!.delta.baseRevision = 0;
  const again = service.result(before + 1);
  expect(again.deltas![0].upserts[0].label).toBe('版本2');
  expect(again.deltas!.at(-1)!.baseRevision).toBe(revision - 1);
  service.stop();
  db.close();
  for (const since of [before + 1, revision - 1]) expect(service.result(since)).toEqual({ revision, delta: null });
  expect(full).not.toHaveBeenCalled();
  expect(snapshot).not.toHaveBeenCalled();
});

it('增量和全量同时失败后关停：仍只确认已提交版本，不使用旧帧或重试读库', () => {
  const db = memory();
  const service = fixture(db).open();
  const before = service.revision();
  addPi(db, pi.id);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(db, 'readCommit').mockImplementationOnce(() => { throw new Error(fake); });
  const full = vi.spyOn(db, 'snapshot').mockImplementationOnce(() => { throw new Error(fake); });
  addPi(db, 'next');
  expect(() => service.accountUsage(pi)).toThrow('暂不可用');
  service.stop();
  db.close();
  expect(service.result(before)).toEqual({ revision: before + 2, delta: null });
  expect(full).toHaveBeenCalledOnce();
});

it('真实跨连接版本缺口只通知补读；广播异常清空历史，全量重建失败拒读，恢复后从新基线计', () => {
  const file = path.join(home, 'gap.db');
  const db = new AccountDatabase({ file, legacy: { raw: {}, sanitized: emptyFields(), groupsFile: null } });
  cleanup.push(() => db.close());
  const other = new AccountDatabase({ file });
  cleanup.push(() => other.close());
  const { deps, open, messages } = fixture(db);
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const service = open();
  const before = service.revision();
  addPi(db, pi.id);
  addPi(other, 'next');
  const rename = (label: string) => db.write([{ op: 'patch', key: pi, patch: { label } }]);
  rename('缺口');
  expect(messages.at(-1)?.delta).toEqual({ baseRevision: 0, revision: before + 3, upserts: [], removals: [] });
  expect(service.result(before)).toEqual({ revision: before + 3, delta: null });
  expect(service.accountUsage(pi)?.nextDefault).toBe('next');
  rename('恢复');
  const failed = service.revision();
  vi.spyOn(deps, 'broadcast').mockImplementationOnce(() => { throw new Error(fake); });
  rename('广播失败');
  expect(service.result(failed - 1)).toEqual({ revision: failed + 1, delta: null });
  expect(service.result(failed)).toEqual({ revision: failed + 1, delta: null });
  expect(messages.at(-1)?.delta.baseRevision).toBe(0);
  vi.spyOn(db, 'snapshot').mockImplementationOnce(() => { throw new Error(fake); });
  vi.spyOn(db, 'readCommit').mockImplementationOnce(() => { throw new Error(fake); });
  rename('故障');
  for (const read of [() => service.snapshot(), () => service.accountUsage(pi), () => service.result(failed)]) {
    expect(read).toThrow('账号快照暂不可用');
  }
  rename('重建');
  const baseline = service.revision();
  rename('新一');
  rename('新二');
  expect(service.result(baseline - 1)).toEqual({ revision: baseline + 2, delta: null });
  expect(service.result(baseline)).toEqual({ revision: baseline + 2, delta: null, deltas: messages.slice(-2).map(m => m.delta) });
  expect(JSON.stringify([messages, errors.mock.calls])).not.toContain(fake);
});

function addMain(db: AccountDatabase, id: string, kiro = false) {
  const key = { family: 'claude', id } as const;
  const dir = path.join(process.env.COSYEE_ACCOUNTS_DIR!, id);
  put(dir, 'marker', {});
  db.write([{ op: 'add', family: key.family, place: 'host', directoryPlace: 'host', account: { id, dir, label: id, createdAt: 1 },
    ...(kiro && { api: { kind: 'kiro' as const } }) }]);
  return key;
}

function subscription(dir: string, identity: string) {
  put(dir, '.credentials.json', { claudeAiOauth: { accessToken: fake } });
  put(dir, '.claude.json', { oauthAccount: { accountUuid: identity, emailAddress: `${identity}@example.invalid` } });
}

it('Claude 订阅：SQL 尚未换代时换号、失证及恢复均不能接收旧事件或迟到的 get_usage', async () => {
  const store = new StateStore(path.join(home, 'state.json'));
  await store.load();
  cleanup.push(() => store.closeAccounts());
  const db = store.accountDb;
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const main = new Accounts({ store, running: () => 0, stop: async () => {}, onChanged: () => {}, resolveClaude: () => null });
  cleanup.push(() => main.dispose());
  const key = addMain(db, 'primary');
  const dir = db.get(key)!.dir!;
  subscription(dir, 'first');
  const local = process.env.CLAUDE_CONFIG_DIR!;
  subscription(local, 'other');
  const { deps, open, messages } = fixture(db);
  deps.sources.claude = main;
  const check = vi.spyOn(main, 'currentUsageGeneration');
  const service = open();
  await vi.waitFor(() => {
    for (const k of [key, claude]) expect(db.get(k)).toMatchObject({ generation: 2, observation: { login: { status: 'loggedIn' } } });
  });
  await tick();
  service.snapshot();
  service.accountUsage(key);
  service.ledgerName(key);
  service.subagentAccounts(false);
  db.write([{ op: 'patch', key, patch: { label: '改名' } }]);
  expect(check).not.toHaveBeenCalled();
  service.noteUsage(key.id, sample(++now), 2);
  const saved = db.get(key)!.observation!.quota;
  expect(saved).toMatchObject({ status: 'ok', fetchedAt: now });
  const waiting: Array<{ signal: AbortSignal; finish(ok: boolean): void }> = [];
  deps.usage = vi.fn(async (_id, _dir, signal) => {
    const ok = await new Promise<boolean>(finish => waiting.push({ signal, finish }));
    return ok ? sample(now) : null;
  });
  for (const ok of [true, false]) {
    now += 10;
    const late = service.collectQuota(key, 2, true);
    await vi.waitFor(() => expect(waiting.length).toBeGreaterThan(0));
    const pending = waiting.shift()!;
    const revision = db.revision;
    const before = messages.length;
    subscription(dir, 'second');
    expect(db.get(key)?.generation).toBe(2);
    service.noteUsage(key.id, sample(++now), 2);
    expect(pending.signal.aborted).toBe(true);
    subscription(dir, 'first');
    pending.finish(ok);
    expect(await late).toBe(false);
    await tick();
    expect(db.get(key)?.observation?.quota).toEqual(saved);
    expect(db.revision).toBe(revision);
    expect(messages).toHaveLength(before);
    expect(deps.record).not.toHaveBeenCalled();
    expect(accountUseCount(db, key)).toBe(0);
  }
  subscription(dir, 'second');
  service.noteUsage(claude.id, sample(++now), 2);
  expect(db.get(claude)?.observation?.quota.fetchedAt).toBe(now);
  expect(await main.observeStatus(key.id, 2, new AbortController().signal)).toBe(true);
  expect(db.get(key)?.generation).toBe(3);
  const revision = db.revision;
  service.noteUsage(key.id, sample(++now), 2);
  expect(db.revision).toBe(revision);
  service.noteUsage(key.id, sample(++now), 3);
  expect(db.get(key)?.observation?.quota.fetchedAt).toBe(now);
  expect(deps.usage).toHaveBeenCalledTimes(2);
  now += 10;
  const duringLogin = service.collectQuota(key, 3, true);
  await vi.waitFor(() => expect(waiting.length).toBe(1));
  const logging = vi.spyOn(main, 'isLoggingIn').mockReturnValue(true);
  waiting.shift()!.finish(true);
  expect(await duringLogin).toBe(false);
  logging.mockRestore();
  const prior = db.get(key)!.observation!.quota;
  now += 10;
  const failed = service.collectQuota(key, 3, true);
  await vi.waitFor(() => expect(waiting.length).toBe(1));
  waiting.shift()!.finish(false);
  expect(await failed).toBe(false);
  expect(db.get(key)?.observation?.quota).toEqual({ ...prior, status: 'failed', checkedAt: now });
  expect(deps.record).not.toHaveBeenCalled();
  service.stop();
  check.mockClear();
  service.noteUsage(key.id, sample(++now), 3);
  expect(check).not.toHaveBeenCalled();
});

it('CodeBuddy 反向引用含墓碑；代理与导入副本只删各自目录，保留本机文件；Kiro 需确认远端', async () => {
  const db = memory();
  const { deps, open } = fixture(db);
  const source = { family: 'codebuddy', id: 'same' } as const;
  const proxy = { family: 'claude', id: 'same' } as const;
  const dir = path.join(process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR!, source.id);
  const main = path.join(process.env.COSYEE_ACCOUNTS_DIR!, proxy.id);
  put(dir, 'marker', {});
  put(main, 'marker', {});
  const local = localCredFile();
  expect(path.relative(home, local)).not.toMatch(/^\.\./);
  put(path.dirname(local), path.basename(local), {});
  db.write([{ op: 'add', family: source.family, account: { id: source.id, dir, source: 'importLocal', label: '', createdAt: 1 } },
    { op: 'add', family: proxy.family, account: { id: proxy.id, dir: main, label: '', createdAt: 1 },
      api: { kind: 'codebuddy', codebuddyAccountId: source.id } }, { op: 'remove', key: source, at: 3 }]);
  const cleanupKiro = vi.fn(deps.cleanupKiro);
  deps.cleanupKiro = cleanupKiro;
  const service = open();
  const purge = (key: AccountKey) => service.purge({ ...key, confirm: 'purge' });
  await expect(purge(source)).rejects.toThrow('引用');
  db.write([{ op: 'remove', key: proxy, at: 4 }]);
  await expect(purge(source)).rejects.toThrow('引用');
  await purge(proxy);
  expect(fs.existsSync(main)).toBe(false);
  expect(fs.existsSync(dir)).toBe(true);
  expect(db.get(source)?.removedAt).toBe(3);
  await purge(source);
  expect(fs.existsSync(dir)).toBe(false);
  expect(fs.existsSync(local)).toBe(true);
  expect(cleanupKiro).not.toHaveBeenCalled();
  const key = addMain(db, 'kiro', true);
  const original = db.get(key)!.dir!;
  db.write([{ op: 'remove', key, at: 5 }]);
  await expect(purge(key)).rejects.toThrow();
  expect(cleanupKiro).toHaveBeenCalledWith(key.id, original, expect.any(Function));
  expect(fs.existsSync(original)).toBe(true);
  expect(db.get(key)?.removedAt).toBe(5);
  cleanupKiro.mockImplementationOnce(async (_id, _dir, recheck) => { recheck(); return 'clean'; });
  await purge(key);
  expect(fs.existsSync(original)).toBe(false);
  expect(db.hasReservedId(key)).toBe(true);
});

it('旧代未退、新代先结束：同库跨连接仍阻止清理，迟到不写入或记账', async () => {
  const file = path.join(home, 'test.sqlite');
  const db = new AccountDatabase({ file, legacy: { raw: {}, sanitized: emptyFields(), groupsFile: null } });
  cleanup.push(() => db.close());
  const key = addMain(db, 'old1');
  const peer = new AccountDatabase({ file });
  cleanup.push(() => peer.close());
  const { deps, open } = fixture(db);
  const waiting: Array<{ signal: AbortSignal; finish(): void }> = [];
  deps.usage = async (_id, _dir, signal) => {
    await new Promise<void>(finish => waiting.push({ signal, finish }));
    return sample(Date.now());
  };
  deps.sources.claude.observeStatus = async () => true;
  const login = () => db.write([{ op: 'observe', key: key, generation: db.get(key)!.generation,
    value: { at: Date.now() - 1, login: { status: 'loggedIn' } } }]);
  login();
  const service = open();
  await tick();
  const old = service.collectQuota(key, db.get(key)!.generation, true);
  await tick();
  expect(accountUseCount(peer, key, 'collection')).toBe(1);
  expect(accountUseCount(peer, key, 'operation')).toBe(0);
  db.write([{ op: 'invalidate', key }]);
  expect(waiting[0].signal.aborted).toBe(true);
  login();
  const next = service.collectQuota(key, db.get(key)!.generation, true);
  await tick();
  expect(accountUseCount(peer, key)).toBe(2);
  waiting[1].finish();
  expect(await next).toBe(true);
  await tick();
  expect(accountUseCount(peer, key)).toBe(1);
  const op = acquireAccountUse(peer, key)!;
  expect(accountUseCount(db, key, 'operation')).toBe(1);
  expect(accountUseCount(peer, { ...key, family: 'codex' })).toBe(0);
  db.write([{ op: 'remove', key, at: 5 }]);
  const purge = () => service.purge({ ...key, confirm: 'purge' });
  await expect(purge()).rejects.toThrow('占用');
  op.release();
  await expect(purge()).rejects.toThrow('占用');
  const before = db.revision;
  waiting[0].finish();
  expect(await old).toBe(false);
  await tick(); // 取消先应答，底层请求退出后才归还占用。
  expect(db.revision).toBe(before);
  expect(deps.record).toHaveBeenCalledOnce();
  expect(accountUseCount(peer, key)).toBe(0);
  await purge();
  expect(db.hasReservedId(key)).toBe(true);
});

it('真实 get_usage 协议模拟：收到回复、abort、kill 都不提前归还，close 后才释放，停机不等慢退出', async () => {
  const db = memory();
  const { deps, open } = fixture(db);
  const children = Array.from({ length: 2 }, () => Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn(() => true),
  }));
  const bin = await import('../claude/bin.js');
  vi.spyOn(bin, 'resolveClaude').mockReturnValue(path.join(home, 'simulated'));
  const spawn = vi.mocked(childProcess.spawn);
  for (const child of children) spawn.mockReturnValueOnce(child as unknown as ReturnType<typeof childProcess.spawn>);
  deps.usage = (_id, dir, signal) => fetchUsage(dir, signal);
  deps.sources.claude.observeStatus = async () => true;
  const login = () => db.write([{ op: 'observe', key: claude, generation: db.get(claude)!.generation,
    value: { at: Date.now() - 1, login: { status: 'loggedIn' } } }]);
  login();
  const service = open();
  await tick();
  const answer = JSON.stringify({ type: 'control_response', response: { request_id: 'usage', subtype: 'success',
    response: { rate_limits: { five_hour: { utilization: 30 } } } } }) + '\n';
  const first = service.collectQuota(claude, db.get(claude)!.generation, true);
  await tick();
  children[0].stdout.write(answer);
  await tick();
  expect(children[0].stdin.writableEnded).toBe(true);
  expect(accountUseCount(db, claude, 'collection')).toBe(1);
  children[0].emit('close', 0);
  expect(await first).toBe(true);
  expect(db.get(claude)?.observation?.quota.value).toMatchObject({ info: { limits: [{ percent: 30 }] } });
  expect(accountUseCount(db, claude)).toBe(0);
  const last = service.collectQuota(claude, db.get(claude)!.generation, true);
  await tick();
  children[1].stdout.write(answer);
  const revision = db.revision;
  service.stop();
  expect(children[1].kill).toHaveBeenCalledWith('SIGKILL');
  expect(accountUseCount(db, claude)).toBe(1);
  children[1].emit('close', null, 'SIGKILL');
  expect(await last).toBe(false);
  await vi.waitFor(() => expect(accountUseCount(db, claude)).toBe(0));
  expect(db.revision).toBe(revision);
  expect(deps.record).toHaveBeenCalledOnce();
});

it('实际 Codex 经理拒绝 operation 下的普通移除；collection 不挡软移除但挡清理，跨库同名隔离', async () => {
  const store = new StateStore(path.join(home, 'state.json'));
  await store.load();
  cleanup.push(() => store.closeAccounts());
  const db = store.accountDb;
  const other = memory();
  const key = { family: 'codex', id: 'safe' } as const;
  const dir = path.join(process.env.COSYEE_CODEX_ACCOUNTS_DIR!, key.id);
  put(dir, 'marker', {});
  for (const database of [db, other]) database.write([{ op: 'add', family: key.family, account: { id: key.id, dir, label: '', createdAt: 1 } }]);
  const manager = new CodexAccounts({ store, resolveCodex: () => null });
  cleanup.push(() => manager.dispose());
  const { open } = fixture(db);
  const service = open();
  await tick();
  const use = acquireAccountUse(db, key)!;
  expect(accountUseCount(other, key)).toBe(0);
  await expect(manager.remove(key.id, { force: true })).rejects.toThrow('任务');
  expect(db.get(key)?.removedAt).toBeNull();
  use.release();
  const collection = acquireAccountUse(db, key, 'collection')!;
  expect(accountUseCount(db, key, 'collection')).toBe(1);
  await manager.remove(key.id);
  expect(db.get(key)?.removedAt).toBeGreaterThan(0);
  await expect(service.purge({ ...key, confirm: 'purge' })).rejects.toThrow('占用');
  collection.release();
  expect(accountUseCount(db, key)).toBe(0);
  await service.purge({ ...key, confirm: 'purge' });
  expect(fs.existsSync(dir)).toBe(false);
});

it('虚拟机里登录的 Kiro 账号：不查余额也不记失败，彻底删除只清自己的目录', async () => {
  const db = memory();
  const { deps, open, scheduler } = fixture(db);
  deps.cleanupKiro = async () => 'clean';
  const root = isolatedAccountsRoot('kirocli');
  const key = { family: 'claude', id: 'kirovm01' } as const;
  const dirs = [key.id, 'kirovm02'].map(id => path.join(root, id));
  dirs.forEach((dir, i) => {
    put(dir, 'cosyee-api.json', { apiKey: '', kiro: { method: 'google', cli: true } });
    put(dir, 'data.sqlite3', {});
    put(path.join(dir, 'sessions'), 'a.json', {});
    db.write([{ op: 'add', family: 'claude', account: { id: path.basename(dir), label: '', dir, createdAt: 1 + i }, api: { kind: 'kiro' } }]);
  });
  db.write([{ op: 'observe', key, generation: db.get(key)!.generation, value: { at: Date.now() - 1000, login: { status: 'loggedIn' } } }]);
  const service = open();
  await tick();
  service.start();
  scheduler.start();
  await service.refresh(key);
  expect(deps.balance).not.toHaveBeenCalled();
  expect(deps.usage).not.toHaveBeenCalled();
  expect(db.get(key)?.observation?.quota.checkedAt).toBeNull();
  db.write([{ op: 'remove', key, at: Date.now() }]);
  await service.purge({ ...key, confirm: 'purge' });
  expect(fs.existsSync(dirs[0])).toBe(false);
  expect(fs.readdirSync(dirs[1]).sort()).toEqual(['cosyee-api.json', 'data.sqlite3', 'sessions']);
});

it('真实调度入口区分后台和手动刷新：新鲜窗口仅跳过后台，手动走真实单账号来源', async () => {
  const db = memory();
  const { deps, open, scheduler, sources } = fixture(db);
  const at = Date.now() - 1000;
  db.write([{ op: 'observe', key: claude, generation: 1, value: { at, login: { status: 'loggedIn' },
    quota: { kind: 'claude', info: sample(at) } } }]);
  sources.claude.observeStatus.mockResolvedValue(true);
  deps.usage = vi.fn(async () => sample(Date.now()));
  const service = open();
  await tick();
  service.start();
  scheduler.start();
  const [job] = scheduler.snapshot();
  await scheduler.runNow(job.id);
  expect(deps.usage).not.toHaveBeenCalled();
  expect(await service.refresh(claude)).toBe(true);
  expect(deps.usage).toHaveBeenCalledWith('default', null, expect.any(AbortSignal), true);
  expect(deps.record).toHaveBeenCalledOnce();
  expect(accountUseCount(db, claude)).toBe(0);
});

it('本地观察没更新时不报刷新成功；API、未授权和无法确认的来源不能探额度', async () => {
  const db = memory();
  const { deps, open, scheduler, sources } = fixture(db);
  const dsh = { family: 'dsh', id: 'same' } as const;
  const buddy = { family: 'codebuddy', id: 'same' } as const;
  for (const key of [dsh, buddy]) {
    const dir = path.join(home, key.family);
    fs.mkdirSync(dir, { recursive: true });
    db.write([{ op: 'add', family: key.family, place: 'host', account: { id: key.id, label: '', dir, createdAt: 1 } }]);
  }
  await db.directoriesReady();
  const api = addMain(db, 'pureapi');
  db.write([{ op: 'api', key: api, config: { kind: 'api' } }]);
  const service = open();
  await tick();
  await tick();
  let at = Date.now();
  const observe = (key: AccountKey, generation: number) => db.write([{ op: 'observe', key, generation,
    value: { at: ++at, login: { status: 'loggedIn' }, ...(key.family === 'dsh' && { authMode: 'apiKey' as const, origin: 'https://example.invalid' }) } }]);
  deps.sources.claude.observeStatus = async (id, generation) => !!observe({ family: 'claude', id }, generation);
  sources.dsh.observeLocalLogin.mockImplementation(async (_id, generation) => { observe(dsh, generation); });
  sources.codebuddy.observeLocalLogin.mockImplementation(async (_id, generation) => {
    db.write([{ op: 'observe', key: buddy, generation, value: { at: ++at, login: { status: 'invalid' } } }]);
  });
  observe(codex, 1);
  service.start();
  scheduler.start();
  for (const key of [dsh, buddy, api]) expect(await service.refresh(key)).toBe(true);
  expect(await service.refresh(codex)).toBe(false);
  for (const key of [dsh, buddy, api, codex]) expect(db.get(key)?.observation?.quota.fetchedAt).toBeNull();
  for (const source of [sources.dsh, sources.codebuddy, sources.codex]) {
    expect(source.supportsSnapshotRefresh).not.toHaveBeenCalled();
    expect(source.refreshSnapshot).not.toHaveBeenCalled();
  }
  expect(deps.usage).not.toHaveBeenCalled();
  expect(deps.balance).not.toHaveBeenCalled();
});

it('一次真实刷新两次提交：登录和额度均按 WS 原序回执，失败帧保留旧值和抓取时间', async () => {
  const db = memory();
  const { deps, open, messages, scheduler } = fixture(db);
  const service = open();
  await tick();
  let at = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => at);
  deps.sources.claude.observeStatus = async (id, generation) => {
    db.write([{ op: 'observe', key: { family: 'claude', id }, generation, value: { at, login: { status: 'loggedIn' } } }]);
    return true;
  };
  deps.usage = async () => sample(at);
  service.start();
  scheduler.start();
  const before = service.revision();
  expect(await service.refresh(claude)).toBe(true);
  const ok = service.result(before);
  expect(ok).toEqual({ revision: before + 2, delta: null, deltas: messages.map(m => m.delta) });
  expect(ok.deltas![0].upserts[0].login.checkedAt).toBe(at);
  const quota = ok.deltas![1].upserts[0].quota;
  expect(quota).toMatchObject({ status: 'ok', fetchedAt: at });
  at += 20;
  deps.usage = async () => { throw new Error(fake); };
  expect(await service.refresh(claude)).toBe(false);
  const failed = service.result(ok.revision);
  expect(failed).toEqual({ revision: before + 4, delta: null, deltas: messages.slice(2).map(m => m.delta) });
  expect(failed.deltas![1].upserts[0].quota).toEqual({ ...quota, checkedAt: at, fullFailureAt: at, status: 'failed' });
  expect(JSON.stringify(failed)).not.toContain(fake);
  expect(await service.refresh(claude)).toBe(false);
  expect(service.result(failed.revision)).toEqual({ revision: failed.revision, delta: null });
});

it('StateStore 同步失败在提交栈内取消慢请求，退出前仍持有租约且不再写账本', async () => {
  const store = new StateStore(path.join(home, 'state.json'));
  await store.load();
  cleanup.push(() => store.closeAccounts());
  const db = store.accountDb;
  const { deps, open } = fixture(db);
  deps.isOpen = () => { try { return store.accountDb === db; } catch { return false; } };
  deps.onUnavailable = vi.fn();
  let finish!: () => void;
  let pending!: AbortSignal;
  deps.usage = async (_id, _dir, signal) => {
    pending = signal;
    await new Promise<void>(resolve => { finish = resolve; });
    return sample(Date.now());
  };
  deps.sources.claude.observeStatus = async () => true;
  const login = () => db.write([{ op: 'observe', key: claude, generation: db.get(claude)!.generation,
    value: { at: Date.now() - 1, login: { status: 'loggedIn' } } }]);
  login();
  const service = open();
  await tick();
  const task = service.collectQuota(claude, db.get(claude)!.generation, true);
  await tick();
  vi.spyOn(db, 'readCommit').mockImplementationOnce(() => { throw new Error(fake); });
  const before = service.revision();
  db.write([{ op: 'invalidate', key: claude }]);
  expect(service.result(before)).toEqual({ revision: before + 1, delta: null });
  expect(pending.aborted).toBe(true);
  expect(deps.onUnavailable).toHaveBeenCalledOnce();
  expect(() => store.accountDb).toThrow();
  expect(() => service.snapshot()).toThrow('暂不可用');
  expect(accountUseCount(db, claude)).toBe(1);
  finish();
  expect(await task).toBe(false);
  await tick(); // 取消先应答，底层请求退出后才归还占用。
  expect(accountUseCount(db, claude)).toBe(0);
  expect(deps.record).not.toHaveBeenCalled();
});

it('手动刷新并发 2、同键单飞、失败后再点照常排队；取消先应答，实际结束后释放 collection', async () => {
  const db = memory();
  const { sources, open, scheduler } = fixture(db);
  const keys = ['test', 'next', 'last'].map(id => ({ family: 'agy' as const, id }));
  await addAgy(db, keys);
  const waiting: Array<{ id: string; signal: AbortSignal; finish(ok: boolean): void }> = [];
  let clock = Date.now();
  sources.agy.observeLocalLogin.mockImplementation(async (id, generation) => {
    db.write([{ op: 'observe', key: { family: 'agy', id }, generation, value: { at: ++clock, login: { status: 'loggedIn' } } }]);
  });
  sources.agy.supportsSnapshotRefresh.mockReturnValue(true);
  sources.agy.refreshSnapshot.mockImplementation((id, _generation, signal) => new Promise(finish => waiting.push({ id, signal, finish })));
  const service = open();
  await tick();
  expect(await service.refresh(keys[0])).toBe(false);
  service.start();
  scheduler.start();
  const [one, two, three] = keys.map(key => service.refresh(key));
  expect(service.refresh(keys[0])).toBe(one);
  await tick(); // 先完成本地身份核对，再进入单账号刷新。
  expect(waiting.map(w => w.id)).toEqual(['test', 'next']);
  waiting[0].finish(false);
  expect(await one).toBe(false);
  await tick();
  const again = service.refresh(keys[0]); // 名额占满，排着等。
  expect(waiting.map(w => w.id)).toEqual(['test', 'next', 'last']);
  db.write([{ op: 'patch', key: keys[1], patch: { disabled: true } }]);
  expect(await two).toBe(false);
  expect(waiting[1].signal.aborted).toBe(true);
  await tick();
  // 取消已经应答，但底层没退出，名额和占用都还在，后面的继续等。
  expect(accountUseCount(db, keys[1], 'collection')).toBe(1);
  expect(waiting).toHaveLength(3);
  waiting[1].finish(true);
  await tick();
  await tick();
  expect(accountUseCount(db, keys[1], 'collection')).toBe(0);
  expect(waiting.map(w => w.id)).toEqual(['test', 'next', 'last', 'test']);
  service.stop();
  expect(await three).toBe(false);
  expect(await again).toBe(false);
  expect(waiting[2].signal.aborted).toBe(true);
  expect(accountUseCount(db, keys[2])).toBe(1);
  for (const item of waiting.slice(2)) item.finish(true);
  await tick();
  for (const key of keys) expect(accountUseCount(db, key)).toBe(0);
});

it('Claude 订阅：显式身份检查失败不探额度、不复用新鲜成功；未登录和代理不冒充订阅', async () => {
  const db = memory();
  const { deps, sources, scheduler, open } = fixture(db);
  const at = Date.now() - 100;
  const api = addMain(db, 'api1');
  const kiro = addMain(db, 'kiro', true);
  const buddy = addMain(db, 'buddy');
  db.write([{ op: 'api', key: api, config: { kind: 'api' } },
    { op: 'api', key: buddy, config: { kind: 'codebuddy', codebuddyAccountId: 'source' } }]);
  const check = vi.fn((_id: string): number | undefined => 1);
  deps.sources.claude.currentUsageGeneration = check;
  sources.claude.observeStatus.mockResolvedValue(true);
  const service = open();
  await tick();
  await tick();
  for (const k of [claude, api, kiro, buddy]) {
    expect(await service.collectQuota(k, db.get(k)!.generation, true)).toBe(false);
    service.noteUsage(k.id, sample(at));
    expect(db.get(k)?.observation?.quota.fetchedAt ?? null).toBeNull();
  }
  expect(check).not.toHaveBeenCalled();
  db.write([{ op: 'observe', key: claude, generation: 1, value: { at, login: { status: 'loggedOut' } } }]);
  expect(await service.collectQuota(claude, db.get(claude)!.generation, true)).toBe(false);
  service.noteUsage(claude.id, sample(at + 1));
  expect(db.get(claude)?.observation?.quota.fetchedAt).toBeNull();
  db.write([{ op: 'observe', key: claude, generation: 1, value: { at: at + 2, login: { status: 'loggedIn' },
    quota: { kind: 'claude', info: sample(at + 2) } } }]);
  const revision = db.revision;
  check.mockReturnValueOnce(2).mockImplementationOnce(() => { throw new Error(fake); }).mockReturnValue(undefined);
  expect(await service.collectQuota(claude, db.get(claude)!.generation, true)).toBe(false);
  service.noteUsage(claude.id, sample(at + 3), 1);
  service.start();
  scheduler.start();
  for (const job of scheduler.snapshot()) await scheduler.runNow(job.id);
  expect(check.mock.calls).toEqual([[claude.id], [claude.id], [claude.id]]);
  // 失证不能按新鲜成功返回；手动刷新不受退避限制，仍要重新核对身份。
  expect(await service.refresh(claude)).toBe(false);
  expect(check).toHaveBeenCalledTimes(4);
  expect(db.revision).toBe(revision);
  expect(deps.usage).not.toHaveBeenCalled();
  expect(deps.balance).not.toHaveBeenCalled();
  expect(deps.record).not.toHaveBeenCalled();
});

it('Claude 与 Kiro 失败保留成功值和抓取时间，真实事件优先；关闭时停止直读回写并允许完成已有回执', async () => {
  const db = memory();
  const key = addMain(db, 'kiro', true);
  const { deps, open, messages } = fixture(db);
  let openDb = true;
  deps.isOpen = () => openDb;
  let at = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => at);
  const amount = { used: 2, limit: 8, subscription: null, resetsAt: null };
  deps.balance = vi.fn(async () => amount);
  deps.usage = vi.fn(async () => sample(at));
  deps.sources.claude.observeStatus = async () => true;
  const login = () => db.write([{ op: 'observe', key: claude, generation: db.get(claude)!.generation,
    value: { at: Date.now() - 1, login: { status: 'loggedIn' } } }]);
  login();
  const service = open();
  await tick();
  const generation = db.get(key)!.generation;
  db.write([{ op: 'observe', key, generation, value: { at: at - 1, login: { status: 'loggedIn' } } }]);
  const a = service.collectQuota(key, generation, true);
  const b = service.collectQuota(key, generation, true);
  await Promise.resolve();
  expect(accountUseCount(db, key)).toBe(1);
  expect(await Promise.all([a, b])).toEqual([true, true]);
  expect(db.get(key)?.observation?.quota.value).toEqual({ kind: 'kiro', info: amount });
  expect(deps.balance).toHaveBeenCalledOnce();
  await service.collectQuota(claude, db.get(claude)!.generation, true);
  const ok = [key, claude].map(k => db.get(k)?.observation?.quota);
  expect(ok.map(q => q?.status)).toEqual(['ok', 'ok']);
  at += 10;
  deps.balance = async () => { throw new Error(fake); };
  deps.usage = async () => null;
  await service.collectQuota(key, generation, true);
  await service.collectQuota(claude, db.get(claude)!.generation, true);
  for (const [i, k] of [key, claude].entries()) {
    expect(db.get(k)?.observation?.quota).toEqual({ ...ok[i], status: 'failed', checkedAt: at });
  }
  at += 10;
  let finish!: () => void;
  deps.usage = async () => { await new Promise<void>(resolve => { finish = resolve; }); return sample(at + 5); };
  const late = service.collectQuota(claude, db.get(claude)!.generation, true);
  await tick();
  service.noteUsage(claude.id, sample(++at));
  finish();
  expect(await late).toBe(false);
  expect(db.get(claude)?.observation?.quota.fetchedAt).toBe(at);
  const cx = service.collectQuota(codex, db.get(codex)!.generation, true);
  expect(accountUseCount(db, codex, 'collection')).toBe(1);
  const before = service.revision();
  db.write([{ op: 'patch', key, patch: { label: '改名' } }]);
  const revision = db.revision;
  openDb = false;
  expect(messages.at(-1)?.delta).toMatchObject({ baseRevision: before, revision });
  expect(service.result(before)).toEqual({ revision, delta: null });
  expect(() => service.snapshot()).toThrow('暂不可用');
  await expect(service.purge({ ...key, confirm: 'purge' })).rejects.toThrow('暂不可用');
  expect(await cx).toBe(false);
  expect(accountUseCount(db, codex)).toBe(0);
  service.noteUsage(claude.id, sample(++at));
  expect(db.revision).toBe(revision);
  expect(deps.record).toHaveBeenCalledTimes(2);
});

it.each([4, 100])('%i 个账号：单键改名、读取和账本不重扫、不查文件、不调用 CLI 或旧列表', async count => {
  const db = memory();
  const { deps, open, messages, sources } = fixture(db);
  const running = vi.fn((_key: AccountKey) => 2);
  deps.running = running;
  const keys = Array.from({ length: count }, (_, i) => ({ family: 'agy' as const, id: `agy${i}` }));
  await addAgy(db, keys);
  const service = open();
  await tick();
  const full = vi.spyOn(db, 'snapshot');
  const read = vi.spyOn(db, 'readCommit');
  const list = [Accounts, AgyAccounts, CodexAccounts, DshAccounts, PiAccounts, CodeBuddyAccounts].map(c => vi.spyOn(c.prototype, 'list'));
  const io = [vi.spyOn(fs, 'readFileSync'), vi.spyOn(fs, 'readdirSync'), vi.spyOn(fs, 'existsSync'), vi.spyOn(fs.promises, 'readFile')];
  const before = service.revision();
  const key = keys[count - 1];
  db.write([{ op: 'patch', key, patch: { label: '目标' } }]);
  const snapshot = service.snapshot();
  const name = service.ledgerName(key);
  const result = service.result(before);
  const allRows = vi.spyOn(AccountSnapshotIndex.prototype, 'snapshot');
  const get = vi.spyOn(db, 'get');
  running.mockClear();
  expect(service.activeId('agy')).toBe(keys[0].id);
  expect(service.subagentModelSource(key)).toMatchObject({ generation: 1, row: { id: key.id, label: '目标' } });
  expect(service.subagentModelSource({ family: 'codebuddy', id: key.id })).toBeUndefined();
  const options = service.subagentAccounts(false);
  expect(options).toHaveLength(count);
  expect(options.at(-1)).toEqual({ id: key.id, backend: 'agy', group: 'agy', label: '目标', subscription: true });
  options[0].label = '修改副本';
  expect(service.subagentAccounts(true)[0].label).toBe(keys[0].id);
  const usage = service.accountUsage(keys[0]);
  const calls = [...io, ...list, full, allRows, get, sources.agy.supportsSnapshotRefresh, sources.agy.refreshSnapshot, childProcess.spawn, childProcess.execFile]
    .map(spy => vi.mocked(spy).mock.calls.length);
  expect(calls.every(n => n === 0)).toBe(true);
  expect(usage).toEqual({ running: 2, isDefault: true, nextDefault: keys[1].id, delegateDefault: ['agy'] });
  expect(running.mock.calls).toEqual([[keys[0]]]);
  expect(read).toHaveBeenCalledOnce();
  expect(read.mock.calls[0][0].keys).toEqual([key]);
  expect(name).toBe('目标');
  expect(row(snapshot, key)?.label).toBe(name);
  expect(messages).toEqual([{ t: 'accounts.delta', delta: result.delta }]);
  expect(result.delta?.upserts.map(r => r.id)).toEqual([key.id]);
});

it('候选通知在广播后发布，重建恢复只发布一次，停机不再发布', () => {
  const db = memory();
  const { deps, open, messages } = fixture(db);
  const published = vi.fn(() => messages.at(-1)?.delta.revision);
  deps.onPublished = published;
  const service = open();
  const key = { family: 'agy', id: 'target' } as const;
  db.write([{ op: 'add', family: key.family, place: 'host', directoryPlace: 'host', account: { id: key.id, dir: path.join(home, key.id), label: '原名', createdAt: 1 } }]);
  expect(published).toHaveReturnedWith(db.revision);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(db, 'readCommit').mockImplementationOnce(() => { throw new Error('模拟缺口'); });
  db.write([{ op: 'patch', key, patch: { label: '新名' } }]);
  expect(messages.at(-1)?.delta).toMatchObject({ baseRevision: 0, revision: db.revision });
  expect(published).toHaveLastReturnedWith(db.revision);
  expect(service.subagentAccounts(false)[0].label).toBe('新名');
  published.mockImplementationOnce(() => { throw new Error('模拟委派通知异常'); });
  const before = db.revision;
  db.write([{ op: 'patch', key, patch: { label: '保留回执' } }]);
  expect(service.result(before).delta).toEqual(messages.at(-1)?.delta);
  expect(messages).toHaveLength(3);
  service.stop();
  db.write([{ op: 'patch', key, patch: { label: '停机' } }]);
  expect(published).toHaveBeenCalledTimes(3);
  expect(() => service.subagentAccounts(true)).toThrow('账号快照暂不可用');
});

it('内存默认和模型来源：Pi 未绑定优先登录项，显式选择优先，停用后回落，不探测执行资格', async () => {
  const db = memory();
  const { open, sources } = fixture(db);
  const service = open();
  const other = { ...pi, id: 'second' };
  expect(service.activeId('pi')).toBeNull();
  for (const key of [pi, other]) {
    addPi(db, key.id);
    db.write([{ op: 'observe', key, generation: 1, value: { at: 1, login: { status: key === pi ? 'loggedOut' : 'loggedIn' } } }]);
  }
  await vi.waitFor(() => expect(sources.pi.observeLocalLogin).toHaveBeenCalledTimes(2));
  await tick();
  const probes = [vi.spyOn(db, 'get'), vi.spyOn(db, 'snapshot'), vi.spyOn(AccountSnapshotIndex.prototype, 'snapshot'),
    vi.spyOn(PiAccounts.prototype, 'accountFor'), vi.spyOn(PiAccounts.prototype, 'list'), vi.spyOn(fs, 'readFileSync')];
  expect(service.activeId('pi')).toBe(other.id);
  expect(service.subagentModelSource(pi)).toBeUndefined();
  expect(service.subagentModelSource(other)?.generation).toBe(1);
  db.write([{ op: 'active', family: 'pi', id: pi.id }]);
  expect(service.activeId('pi')).toBe(pi.id);
  db.write([{ op: 'active', family: 'pi', id: null }]);
  expect(service.activeId('pi')).toBe(other.id);
  db.write([{ op: 'patch', key: other, patch: { disabled: true } }]);
  expect(service.activeId('pi')).toBe(pi.id);
  expect(service.subagentModelSource(other)).toBeUndefined();
  db.write([{ op: 'patch', key: pi, patch: { disabled: true } }]);
  expect(service.activeId('pi')).toBeNull();
  service.stop();
  expect(() => service.activeId('pi')).toThrow('账号快照暂不可用');
  expect(() => service.subagentModelSource(other)).toThrow('账号快照暂不可用');
  for (const spy of [...probes, childProcess.spawn]) expect(spy).not.toHaveBeenCalled();
});

// 保留生产构造器和运行器，只记录宿主注入的公开参数。
async function captureExecutionDeps() {
  const kiro = await import('./kirocli-env.js');
  const { KirocliAccountSource } = kiro;
  const tokens = await import('../kiro/accessToken.js');
  const { KiroTokenSource } = tokens;
  const piModule = await import('./pi.js');
  const { PiAccounts: Pi } = piModule;
  return {
    kiro: vi.spyOn(kiro, 'KirocliAccountSource').mockImplementation(opts => new KirocliAccountSource(opts)),
    tokens: vi.spyOn(tokens, 'KiroTokenSource').mockImplementation(opts => new KiroTokenSource(opts)),
    forget: vi.spyOn(KiroTokenSource.prototype, 'forget'),
    pi: vi.spyOn(piModule, 'PiAccounts').mockImplementation(opts => {
      expect(opts.snapshotActiveId?.()).toBeNull();
      return new Pi(opts);
    }),
    Pi,
    oneShot: vi.spyOn(await import('../evolve/triggerEval.js'), 'createClaudeOneShot'),
  };
}

async function mockAutoWork() {
  const { CheckinService } = await import('../checkin/service.js');
  const { TranslateService } = await import('../translate/service.js');
  const { Manager } = await import('../claude/manager.js');
  const { scheduler } = await import('../scheduler/index.js');
  const snapshots = await import('../vault/snapshotService.js');
  const create = snapshots.createSnapshotService;
  vi.spyOn(snapshots, 'createSnapshotService').mockImplementation((...args) => {
    const service = create(...args);
    vi.spyOn(service, 'start').mockImplementation(() => {});
    return service;
  });
  // 账号回环不复制或监听完整的出厂技能目录。
  vi.spyOn(await import('../evolve/userAssets.js'), 'syncUserAssets').mockReturnValue({ copied: [], updated: [], pending: [], removed: [] });
  vi.spyOn(await import('../evolve/skill.js'), 'watchSkillAssets').mockReturnValue(() => {});
  vi.spyOn((await import('../evolve/service.js')).EvolveService.prototype, 'startUpstreamCheck').mockImplementation(() => {});
  vi.spyOn((await import('../session/coordinator/startup.js')).Startup.prototype, 'startRecovery').mockResolvedValue(undefined);
  vi.spyOn(Manager.prototype, 'recoverInterruptedDelegates').mockImplementation(() => {});
  vi.spyOn((await import('../pricing.js')).PricingService.prototype, 'start').mockImplementation(() => {});
  // 保留组件正式排程；scheduler.start 被隔离，测试只执行 agent-cli 预热。
  vi.spyOn((await import('../browser/keepLogin.js')).KeepLoginService.prototype, 'start').mockImplementation(() => {});
  vi.spyOn((await import('../twofa/index.js')).TwoFaService.prototype, 'start').mockImplementation(() => {});
  vi.spyOn(TranslateService.prototype, 'start').mockImplementation(function (this: InstanceType<typeof TranslateService>) { return this.state(); });
  vi.spyOn((await import('../mail/service.js')).MailService.prototype, 'start').mockImplementation(() => {});
  vi.spyOn((await import('../scheduler/tasks.js')).ScheduleService.prototype, 'start').mockImplementation(() => {});
  vi.spyOn((await import('../collab/executor.js')).CollabExecutor.prototype, 'scanOnStartup').mockResolvedValue(undefined);
  vi.spyOn((await import('../rebuild/index.js')).RebuildOrchestrator.prototype, 'deliverStartupNoticeIfNotResuming').mockResolvedValue(undefined);
  vi.spyOn((await import('./account-collector.js')).AccountCollector.prototype, 'start').mockImplementation(() => {});
  return {
    checkin: vi.spyOn(CheckinService.prototype, 'start').mockImplementation(() => {}),
    collect: vi.spyOn(AccountService.prototype, 'start'),
    schedule: vi.spyOn(scheduler, 'start').mockImplementation(() => {}),
  };
}

it('仅临时回环：六族快照不含登录进度，HTTP 变更与 WS 一致，解析器拒绝失效或错目录，关停释放库', async () => {
  const { ProxyService } = await import('../proxy/service.js');
  const runtime = await import('../proxy/runtime.js');
  const { VaultService } = await import('../vault/index.js');
  const { NetworkService } = await import('../tailnet/watch.js');
  const { TransferService } = await import('../tailnet/transfer.js');
  const { CollabPeers } = await import('../collab/peers.js');
  const { Mailbox } = await import('../collab/mailbox.js');
  const cliModule = await import('../delegate/codexCli.js');
  const { CodexCli } = cliModule;
  const cliCtor = vi.spyOn(cliModule, 'CodexCli').mockImplementation(opts => new CodexCli(opts));
  const { KiroCli } = await import('../delegate/kirocliCli.js');
  const kiroModule = await import('../kiro/index.js');
  const { KiroService } = kiroModule;
  const kiroCtor = vi.spyOn(kiroModule, 'KiroService').mockImplementation(opts => new KiroService(opts));
  const components = await import('../components/updater.js');
  const { ComponentUpdater } = components;
  const engines = await import('../translate/engine.js');
  const { TranslateEngine } = engines;
  const auto = await mockAutoWork();
  // 保留真实后端和首轮绑定，隔离账号变化触发的后台模型预热，避免混入公开状态的读探针。
  const delegates = await import('../engine/host/bindLocalDelegates.js');
  const bind = delegates.bindLocalDelegates;
  vi.spyOn(delegates, 'bindLocalDelegates').mockImplementation((registry, table, options) => {
    const watch = vi.spyOn(registry, 'watch').mockReturnValueOnce(() => {});
    try { return bind(registry, table, options); } finally { watch.mockRestore(); }
  });
  let clock = Date.now();
  const updater = vi.spyOn(components, 'ComponentUpdater').mockImplementation(opts => new ComponentUpdater({ ...opts, now: () => clock }));
  const componentStart = vi.spyOn(ComponentUpdater.prototype, 'start');
  const http = vi.spyOn(await import('../http.js'), 'createHandler');
  vi.spyOn(await import('../cli/process.js'), 'killTree').mockImplementation(async () => {});
  vi.spyOn(await import('../childRegistry.js'), 'recordChild').mockImplementation(() => {});
  const engine = vi.spyOn(engines, 'TranslateEngine').mockImplementation(opts => new TranslateEngine(opts));
  const drop = vi.spyOn(TranslateEngine.prototype, 'dropIdle');
  const dualAppModule = await import('../engine/host/application.js');
  const { DualApplication } = dualAppModule;
  let dualInstance: InstanceType<typeof DualApplication> | undefined;
  vi.spyOn(dualAppModule, 'DualApplication').mockImplementation((...args) => {
    dualInstance = new DualApplication(...args);
    return dualInstance;
  });
  const assemble = await import('../engine/host/assemble.js');
  const createDual = assemble.createLocalDualRuntime;
  let capturedDualOpts: import('../engine/host/localTypes.js').LocalDualOptions | undefined;
  let capturedLocalDual: import('../engine/host/localTypes.js').LocalDualRuntime | undefined;
  vi.spyOn(assemble, 'createLocalDualRuntime').mockImplementation(opts => {
    capturedDualOpts = opts;
    capturedLocalDual = createDual(opts);
    return capturedLocalDual;
  });
  const { createCodeBuddyHost } = await import('../engine/host/assemble.js');
  const { accountCandidates } = await import('../delegate/routes.js');
  const gateway = await import('../codebuddy/gateway.js');
  const checkin = await import('../checkin/service.js');
  const services = await import('./account-service.js');
  const main = await import('./index.js');
  const agy = await import('./agy.js');
  const { CodeBuddyGateway } = gateway;
  const { CheckinService } = checkin;
  const { AccountService: Service } = services;
  const { Accounts: Main } = main;
  const { AgyAccounts: Agy } = agy;
  const serviceCtor = vi.spyOn(services, 'AccountService').mockImplementation(opts => new Service(opts));
  const mainCtor = vi.spyOn(main, 'Accounts').mockImplementation(opts => new Main(opts));
  const agyCtor = vi.spyOn(agy, 'AgyAccounts').mockImplementation(opts => new Agy(opts));
  const gatewayCtor = vi.spyOn(gateway, 'CodeBuddyGateway').mockImplementation(opts => new CodeBuddyGateway(opts));
  const checkinCtor = vi.spyOn(checkin, 'CheckinService').mockImplementation(opts => new CheckinService(opts));
  const { delegateQuota } = await import('../delegate/quota.js');
  const history = await import('../ledger/collect/codebuddy.js');
  const record = vi.spyOn(history, 'recordCodeBuddyQuotaSnapshot');
  const { captureClaudeGeneration, recordClaudeRateLimitEvent } = await import('../ledger/collect/claudeSnapshots.js');
  const { ledger } = await import('../ledger/sink.js');
  const managers = await import('../claude/manager.js');
  const { Manager } = managers;
  const managerCtor = vi.spyOn(managers, 'Manager').mockImplementation(opts => {
    expect(opts.subagentConfigDir?.()).toBeNull();
    expect(opts.subagentCachedModels?.('agy', 'absent')).toBeNull();
    expect(opts.subagentStateAccounts?.().accounts).toEqual([]);
    expect(opts.subagentStateAccounts?.().unavailableReason('agy')).toBeTruthy();
    return new Manager(opts);
  });
  cleanup.push(() => delegateQuota.reset());
  const { startServer } = await import('../server.js');
  const execution = await captureExecutionDeps();
  const { claudeEnv } = await import('../claude/bin.js');
  vi.spyOn(ProxyService.prototype, 'start').mockResolvedValue(undefined);
  vi.spyOn(ProxyService.prototype, 'stop').mockResolvedValue(undefined);
  let ready!: () => void;
  vi.spyOn(runtime, 'waitProxyReady').mockReturnValue(new Promise<void>(resolve => { ready = resolve; }));
  vi.spyOn(VaultService.prototype, 'start').mockResolvedValue(undefined);
  vi.spyOn(NetworkService.prototype, 'start').mockImplementation(() => {});
  vi.spyOn(TransferService.prototype, 'start').mockImplementation(() => {});
  vi.spyOn(CollabPeers.prototype, 'start').mockImplementation(() => {});
  vi.spyOn(Mailbox.prototype, 'start').mockImplementation(() => {});
  vi.spyOn(CodexCli.prototype, 'prefetchVersion').mockImplementation(() => {});
  vi.spyOn(KiroCli.prototype, 'prefetchVersion').mockImplementation(() => {});
  vi.spyOn(KiroService.prototype, 'init').mockImplementation(() => {});
  const componentList = vi.spyOn(ComponentUpdater.prototype, 'list').mockResolvedValue({ list: [] });
  const originalStatus = ComponentUpdater.prototype.status;
  const componentStatus = vi.spyOn(ComponentUpdater.prototype, 'status').mockRejectedValue(new Error('模拟未知版本'));
  const installedAgy = vi.spyOn(Agy.prototype, 'installed').mockReturnValue(true);
  const installedCodex = vi.spyOn(CodexAccounts.prototype, 'installed').mockReturnValue(false);
  const { DshCli } = await import('../delegate/dshCli.js');
  const { CodeBuddyCli } = await import('../delegate/codebuddyCli.js');
  const versionReads = [CodexCli, DshCli, CodeBuddyCli, KiroCli].map(c => vi.spyOn(c.prototype, 'cachedVersion').mockReturnValue(null));
  const dsh = await import('../delegate/dsh.js');
  const nodeError = vi.spyOn(dsh, 'dshNodeError').mockReturnValue('DeepSeek Harness 需要 Node.js 22 以上');
  const installedDsh = vi.spyOn(DshAccounts.prototype, 'installed').mockReturnValue(true);
  const bin = path.join(home, 'bin.js');
  vi.spyOn(dsh, 'resolveDshInfo').mockReturnValue({ binJs: bin, rawPath: bin, installKind: 'npm' });
  vi.spyOn(dsh, 'readDshVersion').mockReturnValue('1.0.0');
  const kiroInstalled = vi.spyOn(KiroCli.prototype, 'installed').mockReturnValue(false);
  const agents = await import('../delegate/agents.js');
  const listDefinitions = agents.listAllAgentsAsync;
  const definitions = vi.spyOn(agents, 'listAllAgentsAsync').mockResolvedValue([]);
  put(home, 'state.json', { subagents: { mode: 'delegate', delegate: {
    default: { backend: 'agy', group: 'agy', model: null, effort: null },
  } } });
  const server = await startServer({ host: '127.0.0.1', port: 0, stateFile: path.join(home, 'state.json'), webDist: null,
    claudePath: path.join(home, 'absent'), cliModels: false, fetchCliModels: async () => null });
  port = server.port;
  const localDual = dualInstance!.local;
  const protocol = vi.spyOn(localDual, 'codexProtocolIncompatible').mockReturnValue('协议不兼容');
  const generation = managerCtor.mock.calls[0]?.[0]?.claudeGeneration;
  const revision = vi.spyOn(Service.prototype, 'revision');
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  try {
    const db = server.store.accountDb;
    const [first] = await once(ws, 'message');
    const handshake = JSON.parse(first.toString());
    expect(handshake).toEqual({ t: 'proxy.state', readiness: runtime.getProxyReadiness(), accountRevision: expect.any(Number) });
    expect(handshake.accountRevision).toBe(revision.mock.results[0].value);
    expect(auto.checkin).not.toHaveBeenCalled();
    const occupied = serviceCtor.mock.calls[0][0].occupied;
    const processes = mainCtor.mock.calls[0][0].processes!;
    const dualRunning = vi.spyOn(localDual, 'running');
    const dualPids = vi.spyOn(localDual, 'pids');
    const dualStop = vi.spyOn(localDual, 'stop');
    const native = vi.spyOn(server.manager, 'processCount');
    for (const family of ['agy', 'dsh', 'codebuddy', 'claude'] as const) {
      const key = { family, id: 'same' };
      dualRunning.mockClear();
      expect(occupied(key)).toBe(false);
      const targetType = family === 'claude' ? 'kirocli' : family;
      dualRunning.mockImplementation((type, id) => (type === targetType && id === key.id ? 1 : 0));
      expect(occupied(key)).toBe(true);
      expect(occupied({ ...key, id: 'other' })).toBe(false);
      expect(occupied({ ...key, family: family === 'agy' ? 'claude' : 'agy' })).toBe(false);
      expect(processes(key.id)).toBe(family === 'claude' ? 1 : 0);
      dualRunning.mockReturnValue(0);
      expect(occupied(key)).toBe(false);
    }
    dualRunning.mockClear();
    expect(occupied({ family: 'claude', id: '' })).toBe(false);
    expect(processes('')).toBe(0);
    expect(dualRunning).not.toHaveBeenCalled();
    for (const family of ['agy', 'claude'] as const) {
      native.mockClear();
      native.mockReturnValueOnce(1);
      expect(occupied({ family, id: 'same' })).toBe(true);
      expect(native).toHaveBeenCalledWith('same', family);
      if (family === 'claude') {
        expect(native).toHaveBeenLastCalledWith('same', 'kirocli');
      }
    }
    dualPids.mockReturnValueOnce([321]);
    expect(agyCtor.mock.calls[0][0].livePids?.('same')).toEqual([321]);
    expect(dualPids).toHaveBeenCalledWith('agy', 'same');
    expect(dualStop).not.toHaveBeenCalled();
    dualRunning.mockRestore();
    dualPids.mockRestore();
    const kiroTarget = execution.kiro.mock.calls[0][0].runtimeTarget!;
    const tokenDeps = execution.tokens.mock.calls[0][0];
    const managerOptions = managerCtor.mock.calls[0][0];
    const engineAccount = managerOptions.engineAccount!;
    const cachedModels = managerOptions.subagentCachedModels!;
    const list = vi.spyOn(CodeBuddyAccounts.prototype, 'list').mockReturnValueOnce({ installed: false, list: [],
      localImport: { available: false, nickname: null, added: false } });
    accountCandidates('codebuddy');
    expect(list).toHaveBeenCalledWith({ probe: false });
    list.mockRestore();
    const base = `http://127.0.0.1:${port}/api/accounts`;
    const prototypes = [Main, CodexAccounts, execution.Pi, CodeBuddyAccounts, Agy, DshAccounts];
    const sourceAccounts = managerCtor.mock.calls[0][0].subagentStateAccounts!;
    const { onUpdated: updateHook, onProbed, adapters } = updater.mock.calls[0][0];
    const update = updateHook!;
    const component = updater.mock.results[0].value;
    if (!(component instanceof ComponentUpdater)) throw new Error('缺少组件调度器');
    const versions = http.mock.calls[0][0].delegateVersions!;
    expect(await versions()).toEqual(Object.fromEntries(DELEGATE_BACKEND_IDS.map(id => [id, null])));
    expect(componentStatus).not.toHaveBeenCalled();
    expect(nodeError).not.toHaveBeenCalled();
    for (const spy of versionReads) expect(spy).not.toHaveBeenCalled();
    const info = (version: string | null, installed = true): import('../components/common.js').AdapterInfo => ({
      installed, version, custom: false, latest: null, updateAvailable: false, checkedAt: null, checkError: null, busy: 0, job: null,
    });
    const peekInfo = vi.spyOn(component, 'peekInfo');
    const probe = (id: typeof DELEGATE_BACKEND_IDS[number], value: ReturnType<typeof info>) => {
      peekInfo.mockReturnValueOnce(structuredClone(value));
      onProbed!(id, value);
    };
    const retire = vi.spyOn(localDual, 'retire');
    const clear = vi.spyOn(localDual, 'clearCodexIncompatible');
    const stops = [dualStop, vi.spyOn(localDual, 'stopAll')];
    const originalRuntime = runtime.getProxyRuntime();
    for (const id of DELEGATE_BACKEND_IDS) {
      for (const event of ['update', 'direct', 'unchanged', 'proxy'] as const) {
        retire.mockClear();
        clear.mockClear();
        if (event === 'update') update(id);
        else runtime.setProxyRuntime({ directBackends: event === 'proxy' ? [] : [id] });
        const changed = event !== 'unchanged';
        const shouldRetire = changed && (event !== 'update' || id !== 'claude');
        expect(retire.mock.calls).toEqual(shouldRetire ? [[id]] : []);
        expect(clear).toHaveBeenCalledTimes(event === 'update' && id === 'codex' ? 1 : 0);
      }
    }
    runtime.setProxyRuntime(originalRuntime);
    for (const spy of stops) expect(spy).not.toHaveBeenCalled();
    expect(sourceAccounts().unavailableReason('codex')).toBe('未安装 Codex CLI');
    expect(sourceAccounts().unavailableReason('kirocli')).toBe('未安装 Kiro CLI');
    installedCodex.mockReturnValue(true);
    update('codex');
    expect(sourceAccounts().unavailableReason('codex')).toBe('协议不兼容');
    probe('codex', info('0.100.0'));
    expect(sourceAccounts().unavailableReason('codex')).toContain('版本过低');
    const cliChanged = cliCtor.mock.calls[0][0]!.onChanged!;
    installedCodex.mockClear().mockImplementationOnce(() => { cliChanged(); return true; });
    cliChanged();
    expect(installedCodex).toHaveBeenCalledOnce();
    expect(sourceAccounts().unavailableReason('codex')).toContain('版本过低');
    probe('codex', info('0.200.0'));
    expect(sourceAccounts().unavailableReason('codex')).toBe('协议不兼容');
    protocol.mockReturnValue(null);
    update('codex');
    expect(sourceAccounts().unavailableReason('codex')).toBeUndefined();
    onProbed!('codex', info('0.100.0')); // 更新已失效的旧回调
    expect((await versions()).codex).toBeNull();
    probe('codex', info('0.200.0'));
    peekInfo.mockReturnValueOnce(info('0.200.0'));
    onProbed!('codex', info('0.100.0'));
    expect((await versions()).codex).toBe('0.200.0');
    probe('claude', info(null, false));
    expect(sourceAccounts().unavailableReason('claude')).toBeUndefined();
    probe('agy', info(null));
    expect(sourceAccounts().unavailableReason('agy')).toBeUndefined();
    const dshAdapter = adapters.find(a => a.id === 'dsh')!;
    expect(nodeError).not.toHaveBeenCalled();
    probe('dsh', await dshAdapter.info());
    expect(nodeError).toHaveBeenCalledOnce();
    expect(sourceAccounts().unavailableReason('dsh')).toBe('DeepSeek Harness 需要 Node.js 22 以上');
    expect(componentStatus).not.toHaveBeenCalled();
    for (const spy of versionReads) expect(spy).not.toHaveBeenCalled();
    server.store.recordDelegateProbe('codex', '0.190.0');
    const target = { family: 'agy', id: 'second' } as const;
    for (const id of ['first', target.id]) {
      db.write([{ op: 'add', family: 'agy', place: 'host', directoryPlace: 'host', account: { id, label: id, createdAt: 1, dir: path.join(home, id) } },
        { op: 'observe', key: { family: 'agy', id }, generation: 1, value: { at: 1, login: { status: 'loggedIn' } } }]);
    }
    await tick();
    // 默认账号的本地播种可能还在等待 lstat；其发布不属于下方改名的计数窗口。
    await vi.waitFor(() => expect([claude, codex].map(key => accountUseCount(db, key, 'collection'))).toEqual([0, 0]));
    expect(sourceAccounts().accounts.filter(a => a.group === 'agy').map(a => a.id)).toEqual(['first', target.id]);
    const full = vi.spyOn(server.manager, 'notifySubagents');
    const partial = vi.spyOn(server.manager, 'notifySubagentAccounts');
    const patchFrames: Extract<ServerMsg, { t: 'subagents.changed' }>[] = [];
    const client: import('../claude/manager.js').Client = { send(msg) { if (msg.t === 'subagents.changed') patchFrames.push(msg); } };
    server.manager.addClient(client);
    // 预热 GET 和 POST 的 HTTP/1 依赖，不预热公共委派状态。
    await (await fetch(`${base}/snapshot`)).json();
    await (await fetch(`${base}/snapshot`, { method: 'POST', body: '{}' })).arrayBuffer();
    const cliCalls = [childProcess.spawn, childProcess.execFile, childProcess.spawnSync, childProcess.execFileSync].map(fn => vi.mocked(fn).mockClear());
    const backendCalls = DELEGATE_BACKEND_IDS.flatMap(id => {
      const backend = managerCtor.mock.calls[0][0].delegateBackends![id]!;
      return [vi.spyOn(backend, 'models'), vi.spyOn(backend, 'available'),
        ...(backend.accountAvailability ? [vi.spyOn(backend, 'accountAvailability')] : []),
        ...(backend.availability ? [vi.spyOn(backend, 'availability')] : []),
        ...(backend.cachedModels ? [vi.spyOn(backend, 'cachedModels')] : [])];
    });
    const probes = [protocol, installedAgy, installedCodex, installedDsh, kiroInstalled, vi.spyOn(Main.prototype, 'activeDir'),
      ...prototypes.map(c => vi.spyOn(c.prototype, 'list')), vi.spyOn(Main.prototype, 'listKiroAccounts'),
      vi.spyOn(db, 'snapshot'), vi.spyOn(AccountSnapshotIndex.prototype, 'snapshot'), ...backendCalls,
      vi.spyOn(Agy.prototype, 'probeDir'), vi.spyOn(DshAccounts.prototype, 'probeDir'), vi.spyOn(CodeBuddyAccounts.prototype, 'probeDir'),
      vi.spyOn(fs, 'readFileSync'), vi.spyOn(fs, 'readdirSync'), vi.spyOn(fs.promises, 'readFile')];
    const cliProbes = [componentList, componentStatus, ...versionReads, nodeError, peekInfo];
    for (const spy of [...probes, ...cliProbes]) spy.mockClear();
    const post = async (path: string, data: object) => {
      // 写门面返回默认配置读一次快照，停启用前后查活动记录并生成回执共三次。
      expect(db.snapshot).not.toHaveBeenCalled();
      const res = await fetch(`http://127.0.0.1:${port}/api/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
      expect(res.status).toBe(200);
      await res.json();
      expect(db.snapshot).toHaveBeenCalledTimes(path === 'manage/delegate-default' ? 1 : 3);
      vi.mocked(db.snapshot).mockClear();
      await tick();
    };
    const generationRead = vi.spyOn(db, 'get');
    const publicReads = [vi.spyOn(Main.prototype, 'currentUsageGeneration'), vi.spyOn(Agy.prototype, 'captureAccount')];
    const state: SubagentState = await (await fetch(`http://127.0.0.1:${port}/api/subagents`)).json();
    const models = { models: [], current: null, at: 1 };
    expect(generationRead).not.toHaveBeenCalled();
    const agyCachedSpy = vi.spyOn(db, 'modelCatalog').mockReturnValueOnce(models);
    expect(cachedModels('agy', target.id)).toBe(models);
    expect(agyCachedSpy.mock.calls).toEqual([[target, 'agy']]);
    for (const backend of ['codebuddy', 'codex', 'dsh', 'pi', 'claude', 'kirocli'] as const) expect(cachedModels(backend, target.id)).toBeNull();
    expect(agyCachedSpy).toHaveBeenCalledOnce();
    expect(generationRead.mock.calls).toEqual([[target]]);
    generationRead.mockRestore();
    for (const spy of publicReads) { expect(spy.mock.calls.length, spy.getMockName()).toBe(0); spy.mockRestore(); }
    expect(state.accountOptionsRevision).toBe(0);
    expect(state.accounts.filter(a => a.group === 'agy').map(a => a.id)).toEqual(['first', target.id]);
    expect(state.probeStale).toContainEqual({ backend: 'codex', from: '0.190.0', to: '0.200.0' });
    expect(patchFrames).toEqual([]);
    db.write([{ op: 'patch', key: target, patch: { label: '新标签' } }]);
    agyCtor.mock.calls[0][0].onChanged?.();
    await tick();
    expect(engine.mock.calls[0][0].accountLabel?.('agy', target.id)).toBe('新标签');
    expect(partial).toHaveBeenCalledOnce();
    expect(patchFrames).toHaveLength(1);
    expect(patchFrames[0].accountPatch).toMatchObject({ baseRevision: 0, revision: 1, removals: [],
      upserts: [{ account: { group: 'agy', id: target.id, label: '新标签' } }] });
    await post('manage/delegate-default', { group: 'agy', accountId: target.id });
    expect(patchFrames[1]?.accountPatch?.routes?.defaultAccounts?.agy).toBe(target.id);
    await post(`manage/accounts/agy/${target.id}/disabled`, { disabled: true });
    expect(patchFrames[2]?.accountPatch?.removals).toEqual([{ group: 'agy', id: target.id }]);
    agyCachedSpy.mockClear();
    expect(cachedModels('agy', target.id)).toBeNull();
    expect(agyCachedSpy).not.toHaveBeenCalled();
    expect(engineAccount('agy', target.id)).toBeNull();
    await post(`manage/accounts/agy/${target.id}/disabled`, { disabled: false });
    expect(patchFrames[3]?.accountPatch?.upserts).toMatchObject([{ account: { group: 'agy', id: target.id } }]);
    expect(cachedModels('agy', target.id)).toBeNull();
    expect(agyCachedSpy).toHaveBeenLastCalledWith(target, 'agy');
    agyCachedSpy.mockRestore();
    db.write([{ op: 'observe', key: target, generation: db.get(target)!.generation,
      value: { at: Date.now(), resetProbe: { enabled: false, state: 'idle', window: '5h' } } }]);
    await tick();
    expect(db.get(target)?.observation?.resetProbe?.state).toBe('idle');
    expect(patchFrames.map(m => m.accountPatch?.revision)).toEqual([1, 2, 3, 4]);
    expect(state.routeStatus?.default.ok).toBe(true);
    for (const id of ['first', target.id]) delegateQuota.record({ backend: 'agy', accountId: id });
    await vi.waitFor(() => expect(patchFrames).toHaveLength(5), { timeout: 2500 });
    expect(patchFrames[4].accountPatch).toMatchObject({ baseRevision: 4, revision: 5, upserts: [], removals: [],
      routes: { routeStatus: { default: { ok: false } } } });
    expect(full).not.toHaveBeenCalled();
    expect(definitions).toHaveBeenCalledOnce();
    for (const spy of [...probes, ...cliCalls, ...cliProbes]) expect(spy.mock.calls.length, spy.getMockName()).toBe(0);
    for (const spy of probes) spy.mockRestore();
    server.manager.removeClient(client);
    const snapshot = async () => (await (await fetch(`${base}/snapshot`)).json()) as AccountSnapshot;
    const families = (await snapshot()).families;
    expect(Object.keys(families)).toHaveLength(6);
    for (const state of Object.values(families)) expect(state).not.toHaveProperty('login');
    const frames: AccountDeltaMessage[] = [];
    ws.on('message', raw => {
      const message = JSON.parse(raw.toString());
      if (message.t === 'accounts.delta') frames.push(message);
    });
    const response = await fetch(`http://127.0.0.1:${port}/api/manage/groups`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op: 'create', family: 'codex', name: '测试组' }) });
    expect(response.status).toBe(200);
    const result = await response.json();
    await vi.waitFor(() => expect(frames).toContainEqual({ t: 'accounts.delta', delta: result.delta }));
    expect(result.delta.families).toBeUndefined();
    expect(JSON.stringify([frames, families])).not.toMatch(/synthetic-only|userCode|loginId|keyHint/);
    const dir = path.join(process.env.COSYEE_ACCOUNTS_DIR!, 'test');
    put(dir, 'cosyee-api.json', { apiKey: fake });
    const key = { family: 'claude', id: 'test' } as const;
    const configDir = managerOptions.subagentConfigDir!;
    const baseDir = process.env.CLAUDE_CONFIG_DIR!;
    const peers = http.mock.calls[0][0].collabPeers!;
    const selfName = vi.spyOn(peers, 'selfName').mockReturnValue('mock');
    const selfPeer = vi.spyOn(peers, 'selfPeer');
    const localNames = vi.spyOn(agents, 'listLocalAgentNames');
    // 恢复真实发现链，使用同名的合成磁盘定义验证本机协作代理避让。
    definitions.mockImplementation(listDefinitions);
    fs.mkdirSync(path.join(dir, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'agents', 'mock.md'), '---\nname: mock\ndescription: local mock\n---\nmock body');
    const oldDir = vi.spyOn(Main.prototype, 'activeDir');
    const credentials = vi.spyOn(Main.prototype, 'resolveApi');
    const dirProbes = [...prototypes.map(c => vi.spyOn(c.prototype, 'list')), vi.spyOn(Main.prototype, 'listKiroAccounts'),
      vi.spyOn(Agy.prototype, 'probeDir'), vi.spyOn(DshAccounts.prototype, 'probeDir'), vi.spyOn(CodeBuddyAccounts.prototype, 'probeDir'),
      vi.spyOn(db, 'snapshot'), vi.spyOn(Main.prototype, 'currentUsageGeneration')];
    const reads = vi.spyOn(fs, 'readFileSync');
    const asyncReads = vi.spyOn(fs.promises, 'readFile');
    const getDir = vi.spyOn(db, 'get');
    const checkDiscovery = (expected: string) => {
      expect(definitions.mock.calls).toEqual([[{ configDir: expected, cwd: '' }]]);
      expect(localNames.mock.calls).toEqual([[{ configDir: expected, cwd: '' }]]);
      expect(selfPeer).toHaveBeenCalledOnce();
      expect(getDir).not.toHaveBeenCalled();
      for (const [file] of [...reads.mock.calls, ...asyncReads.mock.calls]) expect([
        path.join(expected, 'plugins', 'installed_plugins.json'), path.join(expected, 'agents', 'mock.md'),
      ].includes(String(file))).toBe(true);
    };
    const verifyDiscovery = async (personal: boolean) => {
      const expected = personal ? dir : baseDir;
      getDir.mockClear(); reads.mockClear(); asyncReads.mockClear(); localNames.mockClear(); selfPeer.mockClear(); definitions.mockClear();
      expect(configDir()).toBe(personal ? dir : null);
      const response = await fetch(`http://127.0.0.1:${port}/api/subagents`);
      expect(response.status).toBe(200);
      const data: SubagentState = await response.json();
      checkDiscovery(expected);
      expect(data.agents?.map(a => a.name)).toContain(personal ? 'remote-mock' : 'mock');
      expect(data.agents?.some(a => a.description === 'local mock')).toBe(personal);
      expect(JSON.stringify(data)).not.toMatch(/COSYEE_ACCOUNTS_DIR|CLAUDE_CONFIG_DIR|identityHash|hiddenIdentity|"dir":/);
    };
    for (let i = 0; i < 3; i++) await verifyDiscovery(false);
    const discoveryAt = Date.now();
    db.write([{ op: 'add', family: key.family, place: 'host', directoryPlace: 'host', account: { id: key.id, label: 'API', dir, createdAt: 1 }, api: { kind: 'api' } },
      { op: 'observe', key, generation: 1, value: { at: discoveryAt, login: { status: 'loggedIn' } } }]);
    await tick();
    expect(db.get(key)?.observation?.login.status).toBe('loggedIn');
    expect(row(await snapshot(), key)?.active).toBe(true);
    await verifyDiscovery(true); // 未显式指定，按内存登录观察自动选中。
    db.write([{ op: 'place', key: claude, place: 'host' }, { op: 'place', key: codex, place: 'host' }]);
    const localGeneration = db.get(claude)!.generation;
    db.write([{ op: 'observe', key: claude, generation: localGeneration, value: { at: discoveryAt + 1, login: { status: 'loggedIn' } } }]);
    expect(row(await snapshot(), claude)?.active).toBe(true);
    await verifyDiscovery(false);
    db.write([{ op: 'active', family: 'claude', id: key.id }]);
    await verifyDiscovery(true);
    db.write([{ op: 'active', family: 'claude', id: 'default' }]);
    await verifyDiscovery(false);
    db.write([{ op: 'active', family: 'claude', id: key.id },
      { op: 'observe', key: claude, generation: localGeneration, value: { at: discoveryAt + 2, login: { status: 'loggedOut' } } }]);
    await tick();
    const dirLookup = vi.spyOn(AccountSnapshotIndex.prototype, 'activeClaudeDir');
    dirLookup.mockImplementationOnce(() => { throw new Error('模拟索引不可用'); });
    expect(configDir()).toBeNull();
    expect(configDir()).toBe(dir);
    expect(JSON.stringify([await snapshot(), frames])).not.toMatch(/COSYEE_ACCOUNTS_DIR|CLAUDE_CONFIG_DIR|identityHash|hiddenIdentity|"dir":/);
    for (const route of ['get', 'save', 'prompt']) {
      definitions.mockClear(); getDir.mockClear(); reads.mockClear(); asyncReads.mockClear(); localNames.mockClear(); selfPeer.mockClear();
      if (route === 'get') await server.manager.subagentStateAsync();
      if (route === 'save') {
        expect(full).not.toHaveBeenCalled();
        await server.manager.applyToolProfile({ subagents: state.config }, 'live');
        expect(full).toHaveBeenCalledOnce(); // 显式保存才发完整设置通知。
        full.mockClear();
      }
      if (route === 'prompt') expect((await server.manager.subagentAgentPrompt('mock'))?.prompt.trim()).toBe('mock body');
      checkDiscovery(dir);
    }
    for (const spy of [...cliCalls, ...cliProbes, ...dirProbes]) expect(spy.mock.calls.length, spy.getMockName()).toBe(0);
    for (const spy of dirProbes) spy.mockRestore();
    reads.mockRestore(); asyncReads.mockRestore();
    definitions.mockClear(); getDir.mockClear(); dirLookup.mockClear();
    const activeId = vi.spyOn(Service.prototype, 'activeId');
    const apiModels = { extra: [{ id: 'extra-api', label: 'API 模型' }] };
    expect(cachedModels('claude', key.id)).toBeNull();
    db.write([{ op: 'api', key, config: { kind: 'api', models: apiModels } }]);
    await tick();
    expect(definitions).not.toHaveBeenCalled();
    expect(dirLookup).not.toHaveBeenCalled();
    dirLookup.mockRestore();
    expect(activeId).not.toHaveBeenCalled();
    activeId.mockRestore();
    getDir.mockClear();
    const readModels = vi.spyOn(fs, 'readFileSync');
    expect(cachedModels('claude', key.id)).toMatchObject({ at: 0, current: null, models: [{ value: 'extra-api', displayName: 'API 模型' }] });
    expect(cachedModels('agy', key.id)).toBeNull();
    expect(readModels).not.toHaveBeenCalled();
    expect(getDir.mock.calls).toEqual([[key]]);
    expect(oldDir).not.toHaveBeenCalled();
    expect(credentials).not.toHaveBeenCalled();
    readModels.mockRestore(); oldDir.mockRestore(); credentials.mockRestore(); getDir.mockRestore();
    expect(claudeEnv(dir).ANTHROPIC_API_KEY === fake).toBe(true);
    expect(execution.oneShot.mock.calls).toHaveLength(2);
    const oneShotText = execution.oneShot.mock.calls[0][0] as Extract<import('../evolve/triggerEval.js').ClaudeOneShotDeps, { factory: unknown }>;
    expect(Object.keys(oneShotText).sort()).toEqual(['candidates', 'factory']);
    expect(execution.oneShot.mock.calls[1][0] === oneShotText).toBe(true);
    expect(kiroTarget(key.id)).toBeUndefined();
    expect(tokenDeps.accountDir(key.id)).toBeNull();
    expect(tokenDeps.generation!(key.id)).toBeUndefined();
    for (const backend of ['agy', 'pi', 'codex'] as const) {
      for (const id of ['', 'absent', '../outside']) expect(engineAccount(backend, id)).toBeNull();
      if (backend !== 'codex') expect(engineAccount(backend, 'default')).toBeNull();
    }
    put(path.join(process.env.COSYEE_CODEX_ACCOUNTS_DIR!, 'default'), 'auth.json', { OPENAI_API_KEY: fake });
    expect(engineAccount('codex')?.id).toBe('default');
    expect(engineAccount('agy')?.id).toBe('first');
    vi.spyOn(Agy.prototype, 'isLoggingIn').mockReturnValueOnce(true);
    expect(engineAccount('agy', 'first')).toBeNull();
    db.write([{ op: 'hideLocal', family: 'codex', identity: hashApiKey(fake) }]);
    expect(engineAccount('codex', 'default')).toBeNull();
    db.write([{ op: 'hideLocal', family: 'codex', identity: null }]);
    expect(generation).toBeTypeOf('function');
    const guestId = 'vmtestmodels';
    const guestRow = { ...db.get(key)!, id: guestId, dir: null, place: 'vm' as const, vmId: 'legacy',
      guest: { engine: 'claude' as const, vmId: 'legacy', accountId: guestId, generation: 1 } };
    const getAccount = db.get.bind(db);
    const guestRead = vi.spyOn(db, 'get').mockImplementation(k => k.id === guestId ? guestRow : getAccount(k));
    const guestModels = vi.spyOn(managerCtor.mock.calls[0][0].delegateBackends!.claude!, 'models').mockResolvedValueOnce(models);
    expect(generation?.(guestId)).toBe(guestRow.generation);
    expect(kiroTarget(guestId)).toBeUndefined();
    const guestResponse = await fetch(`http://127.0.0.1:${port}/api/models?account=${guestId}`);
    expect(guestResponse.status).toBe(200);
    expect(await guestResponse.json()).toEqual({ models: [], at: 1 });
    expect(guestModels).toHaveBeenCalledWith(expect.objectContaining({ accountId: guestId }));
    guestRow.guest.accountId = 'other';
    expect(generation?.(guestId)).toBeUndefined();
    guestModels.mockRestore(); guestRead.mockRestore();
    const original = captureClaudeGeneration(key.id, generation);
    expect(original?.()).toBe(true);
    expect(generation?.('absent')).toBeUndefined();
    const loginCheck = vi.spyOn(Main.prototype, 'isLoggingIn').mockReturnValueOnce(true);
    expect(generation?.(key.id)).toBeUndefined();
    loginCheck.mockRestore();
    db.write([{ op: 'invalidate', key }]);
    expect(original?.()).toBe(false);
    expect(generation?.(key.id)).toBe(2);
    expect(() => claudeEnv(path.join(home, 'wrong', key.id))).toThrow('Claude 账号配置不可用');
    db.write([{ op: 'active', family: 'claude', id: null }, { op: 'patch', key, patch: { disabled: true } }]);
    expect(() => claudeEnv(dir)).toThrow('Claude 账号配置不可用');
    const fallbackGet = vi.spyOn(db, 'get');
    expect(configDir()).toBeNull();
    expect(peers.selfPeer().agent).toBe('mock');
    expect(localNames).toHaveBeenLastCalledWith({ configDir: baseDir, cwd: '' });
    expect(fallbackGet).not.toHaveBeenCalled();
    fallbackGet.mockRestore();
    expect(cachedModels('claude', key.id)).toBeNull();
    expect(generation?.(key.id)).toBeUndefined();
    db.write([{ op: 'remove', key, at: 15 }]);
    expect(generation?.(key.id)).toBeUndefined();
    expect(() => claudeEnv(dir)).toThrow('Claude 账号配置不可用');
    expect(fs.existsSync(dir)).toBe(true);
    expect(configDir()).toBeNull();
    expect(peers.selfPeer().agent).toBe('mock');
    expect(localNames).toHaveBeenLastCalledWith({ configDir: baseDir, cwd: '' });
    selfName.mockRestore(); selfPeer.mockRestore(); localNames.mockRestore();
    definitions.mockResolvedValue([]);
    expect(cachedModels('claude', key.id)).toBeNull();

    // 主会话与委派共用启动代次。只换本地公开身份、不推进 SQL 时，旧事件只保留历史。
    const sub = addMain(db, 'sub1');
    const subDir = db.get(sub)!.dir!;
    subscription(subDir, 'first');
    const unverified = captureClaudeGeneration(sub.id, generation);
    await vi.waitFor(() => expect(db.get(sub)?.generation).toBe(2));
    expect(unverified?.()).toBe(false);
    const originalSub = captureClaudeGeneration(sub.id, generation);
    expect(originalSub?.()).toBe(true);
    const event = (utilization: number) => ({ type: 'rate_limit_event', rate_limit_info: {
      rateLimitType: 'five_hour', utilization, status: utilization === 1 ? 'rejected' : 'allowed',
    } });
    const at = Date.now();
    const snapshots = vi.spyOn(ledger, 'snapshot');
    const rate = vi.spyOn(delegateQuota, 'noteClaudeRateLimitEvent');
    const noteUsage = vi.spyOn(Service.prototype, 'noteUsage');
    const cached = () => {
      const value = db.get(sub)?.observation?.quota.value;
      return value && 'kind' in value && value.kind === 'claude' ? value.info : null;
    };
    recordClaudeRateLimitEvent(event(0.31), sub.id, 'subscription', at, originalSub);
    expect(noteUsage).toHaveBeenCalledWith(sub.id, expect.objectContaining({ at }), 2);
    expect(await cached()).toMatchObject({ limits: [{ percent: 31 }] });
    const revisionBefore = db.revision;
    subscription(subDir, 'second');
    expect(db.get(sub)?.generation).toBe(2);
    recordClaudeRateLimitEvent(event(1), sub.id, 'subscription', at + 1, originalSub);
    expect(generation?.(sub.id)).toBeUndefined();
    expect(cached()).toMatchObject({ limits: [{ percent: 31 }] });
    expect(db.revision).toBe(revisionBefore);
    expect(noteUsage).toHaveBeenCalledOnce();
    expect(rate).toHaveBeenCalledOnce();
    expect(snapshots).toHaveBeenCalledWith(expect.objectContaining({ account: sub.id, at: at + 1, percent: 100, source: 'event' }));
    expect(delegateQuota.list().some(e => e.accountId === sub.id)).toBe(false);
    expect(await serviceCtor.mock.calls[0][0].sources.claude.observeStatus(sub.id, 2, new AbortController().signal)).toBe(true);
    expect(generation?.(sub.id)).toBe(3);
    expect(originalSub?.()).toBe(false);
    expect(await cached()).toBeNull();
    recordClaudeRateLimitEvent(event(0.42), sub.id, 'subscription', at + 2, captureClaudeGeneration(sub.id, generation));
    expect(await cached()).toMatchObject({ limits: [{ percent: 42 }] });
    expect(noteUsage).toHaveBeenLastCalledWith(sub.id, expect.objectContaining({ at: at + 2 }), 3);
    snapshots.mockRestore();
    rate.mockRestore();
    noteUsage.mockRestore();

    // 新引擎 CodeBuddy 宿主也接受带原代次的真实额度回写；路由错误绝不合成额度。
    const buddy = { family: 'codebuddy', id: 'same' } as const;
    const buddyDir = path.join(process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR!, buddy.id);
    const file = credFileIn(buddyDir);
    put(path.dirname(file), path.basename(file), { account: { uid: 'first' }, auth: { accessToken: fake } });
    db.write([{ op: 'add', family: buddy.family, place: 'host', directoryPlace: 'host', account: { id: buddy.id, label: '', dir: buddyDir, createdAt: 1,
      identityHash: hashUid('first')! } }]);
    const verify = gatewayCtor.mock.calls[0][0].verifySource!;
    expect(verify(buddy.id, 'first')).toBe(true);
    expect(verify(buddy.id, 'other')).toBe(false);
    const balanceGeneration = checkinCtor.mock.calls[0][0].balanceGeneration!;
    const readFile = vi.spyOn(fs, 'readFileSync');
    expect(balanceGeneration('absent')).toBeUndefined();
    expect(readFile).not.toHaveBeenCalled();
    // 余额代次必须与当前凭据身份一致，只核对目标账号的合成凭据。
    expect(balanceGeneration(buddy.id)).toBe(1);
    expect(readFile.mock.calls.map(([path]) => path)).toEqual([file]);
    readFile.mockRestore();
    vi.spyOn(CodeBuddyAccounts.prototype, 'isLoggingIn').mockReturnValueOnce(true);
    expect(balanceGeneration(buddy.id)).toBeUndefined();
    const source = db.get(buddy)!;
    const getRow = vi.spyOn(db, 'get');
    getRow.mockReturnValueOnce({ ...source, removedAt: 12 });
    expect(balanceGeneration(buddy.id)).toBeUndefined();
    getRow.mockReturnValueOnce({ ...source, hiddenIdentity: 'hidden' });
    expect(balanceGeneration(buddy.id)).toBeUndefined();
    getRow.mockImplementationOnce(() => { throw new Error('模拟读取失败'); });
    expect(balanceGeneration(buddy.id)).toBeUndefined();
    getRow.mockRestore();
    const buddyCachedSpy = vi.spyOn(db, 'modelCatalog').mockReturnValueOnce(models);
    expect(cachedModels('codebuddy', buddy.id)).toBe(models);
    expect(buddyCachedSpy.mock.calls).toEqual([[buddy, 'codebuddy']]);
    buddyCachedSpy.mockRestore();
    const proxyKey = { family: 'claude', id: 'buddyproxy' } as const;
    const proxyDir = path.join(process.env.COSYEE_ACCOUNTS_DIR!, proxyKey.id);
    put(proxyDir, 'marker', {});
    db.write([{ op: 'add', family: 'claude', place: 'host', directoryPlace: 'host', account: { id: proxyKey.id, dir: proxyDir, label: '', createdAt: 1 },
      api: { kind: 'codebuddy', codebuddyAccountId: buddy.id, models: apiModels } },
      { op: 'observe', key: buddy, generation: 1, value: { at: Date.now(), login: { status: 'loggedIn' } } }]);
    expect(cachedModels('claude', proxyKey.id)).toMatchObject({ current: null, models: [{ value: 'extra-api' }] });
    expect(cachedModels('codebuddy', proxyKey.id)).toBeNull();
    db.write([{ op: 'remove', key: proxyKey, at: Date.now() }]);
    expect(cachedModels('claude', proxyKey.id)).toBeNull();
    const buddyHost = createCodeBuddyHost({ ...capturedDualOpts!.codebuddy!, machine: 'local' });
    const buddyRef = { machine: 'local', type: 'codebuddy', accountId: buddy.id } as const;
    const buddyWindow = { id: 'mock', label: 'mock', usedPercent: 41 } as const;
    const note = vi.spyOn(CodeBuddyAccounts.prototype, 'noteQuota');
    await tick();
    partial.mockClear();
    const oldLists = prototypes.map(c => vi.spyOn(c.prototype, 'list'));
    delegateQuota.record({ backend: buddy.family, accountId: buddy.id });
    delegateQuota.record({ backend: 'agy', accountId: buddy.id });
    await vi.waitFor(() => expect(partial).toHaveBeenCalled(), { timeout: 2500 });
    expect(full).not.toHaveBeenCalled();
    for (const spy of oldLists) { expect(spy).not.toHaveBeenCalled(); spy.mockRestore(); }
    expect(note).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    buddyHost.observeQuota!(buddyRef, buddyWindow, 1);
    expect(note).toHaveBeenCalledWith(buddy.id, expect.objectContaining({ percent: 41 }), 1);
    expect(db.get(buddy)?.observation?.quota.value).toMatchObject([{ model: 'mock', percent: 41 }]);
    drop.mockClear();
    db.write([{ op: 'patch', key: buddy, patch: { label: '新名' } }]);
    expect(drop).not.toHaveBeenCalled();
    for (const disabled of [true, false]) {
      db.write([{ op: 'patch', key: buddy, patch: { disabled } }]);
      expect(balanceGeneration(buddy.id)).toBe(disabled ? undefined : 3);
    }
    expect(drop.mock.calls).toEqual([[buddy], [buddy]]);
    const restricted = () => delegateQuota.list().filter(e => e.accountId === buddy.id).map(e => e.backend).sort();
    expect(restricted()).toEqual(['agy', 'codebuddy']);
    drop.mockImplementationOnce(() => { throw new Error('模拟待命清理失败'); });
    db.write([{ op: 'invalidate', key: buddy }]);
    expect(restricted()).toEqual(['agy']);
    buddyHost.observeQuota!(buddyRef, buddyWindow, 1);
    buddyHost.observeQuota!(buddyRef, buddyWindow, undefined);
    expect(note).toHaveBeenCalledTimes(2);
    expect(record).toHaveBeenCalledTimes(3);
    expect(db.get(buddy)?.observation?.quota.value ?? null).toBeNull();

    const kiro = addMain(db, 'kiro', true);
    const mapped = { alias: { opus: { id: 'mapped-opus' }, sonnet: { id: 'mapped-sonnet' } }, extra: [{ id: 'extra' }] };
    db.write([{ op: 'api', key: kiro, config: { kind: 'kiro', models: mapped } },
      { op: 'observe', key: kiro, generation: 1, value: { at: Date.now(), login: { status: 'loggedIn' } } },
      { op: 'active', family: 'claude', id: kiro.id }]);
    expect(configDir()).toBe(db.get(kiro)!.dir);
    expect(cachedModels('claude', kiro.id)).toMatchObject({ at: 0, current: { model: 'sonnet', effort: null } });
    expect(cachedModels('kirocli', kiro.id)).toBeNull();
    db.write([{ op: 'groupModels', tag: 'kiro', models: { ...apiModels, fallback: 'extra-api' } }]);
    expect(cachedModels('claude', kiro.id)).toMatchObject({ at: 0, current: null, models: [{ value: 'extra-api' }] });
    db.write([{ op: 'groupModels', tag: 'kiro', models: null }]);
    expect(cachedModels('claude', kiro.id)?.current?.model).toBe('sonnet');
    const beforeKiro = kiroTarget(kiro.id)!;
    expect(beforeKiro).toEqual({ dir: db.get(kiro)!.dir, generation: 1 });
    // 取得正式清理互斥后拒绝所有运行入口；模拟占用冲突，不进入任何外部清理。
    await expect(purgeAccount({ ...kiro, confirm: 'purge' }, {
      db,
      tryAcquire: () => {
        const get = vi.spyOn(db, 'get').mockClear();
        expect(kiroTarget(kiro.id)).toBeUndefined();
        expect(tokenDeps.accountDir(kiro.id)).toBeNull();
        expect(tokenDeps.generation!(kiro.id)).toBeUndefined();
        expect(get).not.toHaveBeenCalled();
        get.mockRestore();
        return null;
      },
      read: () => null, inspect: () => { throw new Error('不应进入清理'); }, completeAndReserveId: () => false,
    })).rejects.toThrow('该账号仍被占用');
    execution.forget.mockClear();
    for (const backend of ['claude', 'kirocli']) delegateQuota.record({ backend, accountId: kiro.id });
    db.write([{ op: 'invalidate', key: kiro }]);
    expect(delegateQuota.list().some(e => e.accountId === kiro.id)).toBe(false);
    expect(execution.forget.mock.calls).toEqual([[kiro.id]]);
    expect(kiroTarget(kiro.id)).toEqual({ ...beforeKiro, generation: 2 });
    expect(tokenDeps.accountDir(kiro.id)).toBe(beforeKiro.dir);
    expect(tokenDeps.generation!(kiro.id)).toBe(2);
    expect(restricted()).toEqual(['agy']);

    // 新引擎按 id 统计占用；alpha 有运行进程被保护，不得阻塞同族 beta 清理。
    const purgeRunning = vi.spyOn(localDual, 'running');
    const purge = async (id: string) => fetch(`http://127.0.0.1:${port}/api/manage/accounts/codex/${id}/purge`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: 'purge' }) });
    for (const id of ['alpha', 'beta']) {
      const dir = path.join(process.env.COSYEE_CODEX_ACCOUNTS_DIR!, id);
      put(dir, 'marker', {});
      db.write([{ op: 'add', family: 'codex', place: 'host', directoryPlace: 'host', account: { id, dir, label: '', createdAt: 1 } },
        { op: 'remove', key: { family: 'codex', id }, at: 2 }]);
    }
    purgeRunning.mockImplementation((type, id) => (type === 'codex' && id === 'alpha' ? 1 : 0));
    expect((await purge('alpha')).ok).toBe(false);
    expect((await purge('beta')).ok).toBe(true);
    expect(db.get({ family: 'codex', id: 'alpha' })?.removedAt).toBe(2);
    expect(db.get({ family: 'codex', id: 'beta' })).toBeUndefined();
    purgeRunning.mockRestore();
    expect(balanceGeneration(buddy.id)).toBe(4);
    expect(auto.checkin).not.toHaveBeenCalled();
    expect(auto.schedule).not.toHaveBeenCalled();
    const agentAdapters = DELEGATE_BACKEND_IDS.map(id => adapters.find(a => a.id === id)!);
    const probesById = agentAdapters.map(a => vi.spyOn(a, 'info').mockResolvedValue(
      a.id === 'kirocli' ? info(null, false) : info(a.id === 'codex' ? '0.200.0' : '1.0.0')));
    expect(componentStart).not.toHaveBeenCalled();
    expect(componentStatus).not.toHaveBeenCalled();
    for (const spy of versionReads) expect(spy).not.toHaveBeenCalled();
    ready();
    await tick();
    expect(componentStart).toHaveBeenCalledOnce();
    await component.warmup('agent-cli');
    await component.warmup('agent-cli');
    for (const spy of probesById) expect(spy).toHaveBeenCalledOnce();
    expect(await versions()).toEqual({ claude: '1.0.0', codex: '0.200.0', agy: '1.0.0', codebuddy: '1.0.0',
      dsh: '1.0.0', pi: '1.0.0', kirocli: null });
    expect(componentStatus).not.toHaveBeenCalled();
    for (const spy of versionReads) expect(spy).not.toHaveBeenCalled();
    await tick();
    partial.mockClear();
    const sameRevision = db.revision;
    clock += components.LIST_CACHE_TTL_MS;
    await component.warmup('agent-cli');
    await tick();
    expect(db.revision).toBe(sameRevision);
    expect(partial).not.toHaveBeenCalled();
    const previous = await versions();
    const agyIndex = DELEGATE_BACKEND_IDS.indexOf('agy');
    const agyProbe = probesById[agyIndex];
    const upgrade = vi.spyOn(agentAdapters[agyIndex], 'update').mockResolvedValue(undefined);
    let finishOld!: (value: ReturnType<typeof info>) => void;
    agyProbe.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
    clock += components.LIST_CACHE_TTL_MS;
    const oldWarmup = component.warmup('agent-cli');
    await tick();
    expect(finishOld).toBeTypeOf('function');
    // 正式升级接口本身返回一次 status；展示不应再发起 status 或版本读取。
    componentStatus.mockImplementationOnce(originalStatus.bind(component));
    await expect(component.update('agy')).resolves.toMatchObject({ id: 'agy' });
    expect(componentStatus.mock.calls).toEqual([['agy']]);
    componentStatus.mockClear();
    expect(upgrade).toHaveBeenCalledOnce();
    expect(await versions()).toEqual({ ...previous, agy: null });
    agyProbe.mockResolvedValueOnce(info('2.0.0'));
    await component.warmup('agent-cli');
    finishOld(info('0.1.0'));
    await oldWarmup;
    expect(await versions()).toEqual({ ...previous, agy: '2.0.0' });
    expect(auto.checkin).toHaveBeenCalledOnce();
    expect(auto.collect).toHaveBeenCalledOnce();
    expect(auto.schedule).toHaveBeenCalledOnce();
    expect(auto.checkin.mock.invocationCallOrder[0]).toBeLessThan(auto.schedule.mock.invocationCallOrder[0]);
    await snapshot();
    expect(auto.checkin).toHaveBeenCalledOnce();
    const runtimeChanged = kiroCtor.mock.calls[0][0].accounts.runtimeChanged!;
    const noteConfig = vi.spyOn(KiroService.prototype, 'noteAccountConfig').mockImplementation(() => {});
    const originalDir = db.get(kiro)!.dir!;
    mainCtor.mock.calls[0][0].noteKiroConfig!(kiro.id, originalDir, 2, false);
    expect(noteConfig).toHaveBeenCalledWith(kiro.id, originalDir, 2, false);
    const peek = vi.spyOn(KiroService.prototype, 'peekAccountState').mockReturnValue({ proxy: 'ready', credential: 'ok', legacy: false });
    const unsafe = [vi.spyOn(KiroService.prototype, 'accountState'), vi.spyOn(Main.prototype, 'listKiroAccounts'),
      vi.spyOn(db, 'snapshot'), ...prototypes.map(c => vi.spyOn(c.prototype, 'list'))];
    const installed = vi.spyOn(KiroCli.prototype, 'installed').mockReturnValue(true);
    const published = vi.spyOn(serviceCtor.mock.calls[0][0], 'broadcast');
    const lastDelta = () => published.mock.calls.at(-1)?.[0].delta;
    runtimeChanged([{ id: kiro.id, generation: 1 }]);
    await tick();
    expect(peek).not.toHaveBeenCalled();
    runtimeChanged([{ id: kiro.id, generation: 2 }]);
    await tick();
    expect(lastDelta()?.upserts).toMatchObject([{ id: kiro.id, kiro: { proxy: 'ready', credential: 'ok', kirocli: false } }]);
    expect(installed).not.toHaveBeenCalled();
    update('kirocli');
    await tick();
    expect(lastDelta()?.upserts).toMatchObject([{ id: kiro.id, kiro: { kirocli: true } }]);
    peek.mockClear().mockReturnValue({ proxy: 'stopped', credential: 'unknown', legacy: false });
    update('kirocli');
    await tick();
    expect(peek).not.toHaveBeenCalled();
    runtimeChanged();
    await tick();
    expect(lastDelta()?.upserts).toMatchObject([{ id: kiro.id, kiro: { proxy: 'stopped', credential: 'unknown' } }]);
    vi.spyOn(DshAccounts.prototype, 'installed').mockReturnValue(false);
    update('dsh');
    await tick();
    expect(lastDelta()?.upserts).toEqual([]);
    expect(lastDelta()?.families).toEqual({ dsh: expect.objectContaining({ installed: false }) });
    agyCtor.mock.calls[0][0].onChanged?.();
    await tick();
    expect(published).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(published.mock.calls)).not.toMatch(/synthetic-only|userCode|loginId|keyHint/);
    for (const spy of unsafe) { expect(spy).not.toHaveBeenCalled(); spy.mockRestore(); }
    const beforeClose = await versions();
    partial.mockClear();
    // stop 先异步排空管家和账号门面；在快照服务真正停止时验证排队通知与迟到回调。
    const stopSnapshots = Service.prototype.stop;
    let detached!: () => void;
    const stopped = new Promise<void>(resolve => { detached = resolve; });
    vi.spyOn(Service.prototype, 'stop').mockImplementationOnce(function (this: InstanceType<typeof Service>) {
      runtimeChanged();
      agyCtor.mock.calls[0][0].onChanged?.();
      stopSnapshots.call(this);
      detached();
    });
    const closing = server.stop();
    await Promise.race([stopped, closing.then(() => { throw new Error('关停未停止账号快照'); })]);
    update('claude');
    peekInfo.mockClear();
    onProbed!('agy', info('3.0.0'));
    expect(peekInfo).not.toHaveBeenCalled();
    expect(configDir()).toBeNull();
    expect(cachedModels('claude', kiro.id)).toBeNull();
    runtimeChanged();
    mainCtor.mock.calls[0][0].noteKiroConfig!(kiro.id, originalDir, 2, undefined);
    expect(noteConfig).toHaveBeenCalledOnce();
    expect(componentStatus).not.toHaveBeenCalled();
    for (const spy of versionReads) expect(spy).not.toHaveBeenCalled();
    expect(await versions()).toEqual(beforeClose);
    expect(sourceAccounts().accounts).toEqual([]);
    await tick();
    expect(partial).not.toHaveBeenCalled();
    expect(published).toHaveBeenCalledTimes(4);
    expect(balanceGeneration(buddy.id)).toBeUndefined();
    expect(execution.pi.mock.calls[0][0].snapshotActiveId!()).toBeNull();
    expect(engineAccount('codex')).toBeNull();
    expect(kiroTarget(kiro.id)).toBeUndefined();
    expect(tokenDeps.accountDir(kiro.id)).toBeNull();
    expect(tokenDeps.generation!(kiro.id)).toBeUndefined();
    expect(cachedModels('agy', target.id)).toBeNull();
    expect(note).toHaveBeenCalledTimes(2);
    buddyHost.observeQuota!(buddyRef, buddyWindow, 1);
    expect(record).toHaveBeenCalledTimes(3);
    expect(note).toHaveBeenCalledTimes(2);
    expect(generation?.(claude.id)).toBeUndefined();
    await closing;
  } finally {
    ws.terminate();
    await server.stop();
  }
  expect(generation?.(claude.id)).toBeUndefined();
  expect(() => server.store.accountDb).toThrow();
}, 60_000);

