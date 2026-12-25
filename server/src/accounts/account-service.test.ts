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
import { DELEGATE_BACKEND_IDS, type AccountDeltaMessage, type AccountFamilyStates, type AccountLogin, type AccountSnapshot,
  type ServerMsg, type SubagentState } from '@cosyee/shared';
import { isolatedAccountsRoot } from './isolated.js';
import { AccountService } from './account-service.js';
import { AccountSnapshotIndex } from './account-snapshot.js';
import type { KiroRuntime } from './subagent-accounts.js';
import { emptyFields } from './account-migration.js';
import { accountUseCount, acquireAccountUse, purgeAccount } from './account-purge.js';
import { credFileIn, localCredFile } from './codebuddy-env.js';
import { fetchAgyUsage, fetchUsage, UsageProvider } from '../usage.js';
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
  db.write([{ op: 'add', family: 'pi', account }]);
  return account.dir;
}
function fixture(db: AccountDatabase) {
  const scheduler = new Scheduler();
  cleanup.push(async () => { await scheduler.shutdown(); });
  const source = () => ({
    supportsSnapshotRefresh: vi.fn(() => false),
    refreshSnapshot: vi.fn(async (_id: string, _generation: number, _signal: AbortSignal) => false), isLoggingIn: () => false,
    observeLocalLogin: vi.fn(async (_id: string, _generation: number, _signal: AbortSignal) => {}),
  });
  const state = { installed: false, duplicates: 0, login: null };
  const families: AccountFamilyStates = { claude: state, agy: state, codex: state, dsh: state, pi: state,
    codebuddy: { ...state, localImport: { available: false, added: false, nickname: null } } };
  const messages: AccountDeltaMessage[] = [];
  const sources = {
    claude: { isLoggingIn: () => false, observeStatus: vi.fn(async () => false) },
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
  db.write([{ op: 'add', family: 'claude', account: { id: 'sub1', label: '', dir, createdAt: 1 } }]);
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
    db.write([{ op: 'add', family, account: { id, dir, label: '', createdAt: 1 } }]);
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
  db.write([{ op: 'add', family: other.family, account: { id: other.id, dir: path.join(home, 'cx'), label: 'Codex', createdAt: 1 } }]);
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
    db.write([{ op: 'add', family: key.family, account: { id: key.id, dir: path.join(home, 'cx', key.id),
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
  db.write([{ op: 'add', family: key.family, account: { id, dir, label: id, createdAt: 1 },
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
    const revision = db.revision;
    const before = messages.length;
    now += 10;
    const late = service.usage(key.id);
    const pending = waiting.at(-1)!;
    subscription(dir, 'second');
    expect(db.get(key)?.generation).toBe(2);
    pending.finish(ok);
    expect(await late).toBeNull();
    expect(await service.usage(key.id)).toBeNull();
    service.noteUsage(key.id, sample(++now), 2);
    service.noteUsage(key.id, sample(++now));
    expect(db.get(key)?.observation?.quota).toEqual(saved);
    expect(db.revision).toBe(revision);
    expect(messages).toHaveLength(before);
    expect(deps.record).not.toHaveBeenCalled();
    subscription(dir, 'first');
  }
  const old = service.usage(key.id);
  put(dir, '.claude.json', { oauthAccount: {} });
  expect(await service.usage(key.id)).toBeNull();
  expect(waiting[2].signal.aborted).toBe(true);
  subscription(dir, 'first');
  const fresh = service.usage(key.id);
  expect(accountUseCount(db, key, 'collection')).toBe(2);
  waiting[2].finish(true);
  expect(await old).toBeNull();
  expect(accountUseCount(db, key, 'collection')).toBe(1);
  expect(db.get(key)?.observation?.quota).toEqual(saved);
  waiting[3].finish(true);
  expect(await fresh).toEqual(sample(now));
  expect(deps.record).toHaveBeenCalledOnce();
  expect(deps.record).toHaveBeenCalledWith(key.id, { kind: 'claude', info: sample(now) }, now);
  expect(accountUseCount(db, key)).toBe(0);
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
  expect(deps.usage).toHaveBeenCalledTimes(4);
  now += 10;
  const duringLogin = service.usage(key.id);
  vi.spyOn(main, 'isLoggingIn').mockReturnValueOnce(true);
  expect(await service.usage(key.id)).toBeNull();
  expect(waiting[4].signal.aborted).toBe(true);
  waiting[4].finish(true);
  expect(await duringLogin).toBeNull();
  const prior = db.get(key)!.observation!.quota;
  const failed = service.usage(key.id);
  waiting[5].finish(false);
  expect(await failed).toBeNull();
  expect(db.get(key)?.observation?.quota).toEqual({ ...prior, status: 'failed', checkedAt: now });
  expect(deps.record).toHaveBeenCalledOnce();
  service.stop();
  check.mockClear();
  expect(await service.usage(key.id)).toBeNull();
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
  const service = open();
  await tick();
  const old = service.usage(key.id);
  expect(accountUseCount(peer, key, 'collection')).toBe(1);
  expect(accountUseCount(peer, key, 'operation')).toBe(0);
  db.write([{ op: 'invalidate', key }]);
  expect(waiting[0].signal.aborted).toBe(true);
  const next = service.usage(key.id);
  expect(accountUseCount(peer, key)).toBe(2);
  waiting[1].finish();
  expect(await next).not.toBeNull();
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
  expect(await old).toBeNull();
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
  const service = open();
  await tick();
  const answer = JSON.stringify({ type: 'control_response', response: { request_id: 'usage', subtype: 'success',
    response: { rate_limits: { five_hour: { utilization: 30 } } } } }) + '\n';
  const first = service.usage(claude.id);
  children[0].stdout.write(answer);
  await tick();
  expect(children[0].stdin.writableEnded).toBe(true);
  expect(accountUseCount(db, claude, 'collection')).toBe(1);
  children[0].emit('close', 0);
  expect((await first)?.limits[0].percent).toBe(30);
  expect(accountUseCount(db, claude)).toBe(0);
  const last = service.usage(claude.id);
  children[1].stdout.write(answer);
  const revision = db.revision;
  service.stop();
  expect(children[1].kill).toHaveBeenCalledWith('SIGKILL');
  expect(accountUseCount(db, claude)).toBe(1);
  children[1].emit('close', null, 'SIGKILL');
  expect(await last).toBeNull();
  expect(accountUseCount(db, claude)).toBe(0);
  expect(db.revision).toBe(revision);
  expect(deps.record).toHaveBeenCalledOnce();
});

it('Agy direct 取消强杀后仍等 close 才释放临时目录和 collection，错误回调不算退出', async () => {
  const db = memory();
  const key = { family: 'agy', id: 'test' } as const;
  const dir = path.join(home, key.id);
  put(dir, 'antigravity-oauth-token', { access_token: fake });
  db.write([{ op: 'add', family: key.family, account: { id: key.id, label: '', dir, createdAt: 1 } }]);
  vi.stubEnv('COSYEE_AGY', path.join(home, 'simulated'));
  const child = Object.assign(new childProcess.ChildProcess(), { kill: vi.fn(() => true) });
  const launch = vi.mocked(childProcess.execFile).mockReturnValueOnce(child);
  const service = fixture(db).open();
  await tick();
  const accept = vi.fn(() => null);
  const pending = service.directUsage(key, dir, signal => fetchAgyUsage(dir, signal), accept);
  await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
  const args: unknown[] = launch.mock.calls[0];
  expect(args[2]).toMatchObject({ timeout: 25_000, killSignal: 'SIGKILL' });
  const options = args[2];
  if (!options || typeof options !== 'object' || !('cwd' in options) || typeof options.cwd !== 'string') throw new Error('临时目录缺失');
  const done = args[3];
  if (typeof done !== 'function') throw new Error('回调缺失');
  service.stop();
  expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  done(new Error(fake), '');
  await tick();
  expect(accountUseCount(db, key, 'collection')).toBe(1);
  expect(fs.existsSync(options.cwd)).toBe(true);
  child.emit('close', null, 'SIGKILL');
  expect(await pending).toBeNull();
  expect(accountUseCount(db, key)).toBe(0);
  expect(fs.existsSync(options.cwd)).toBe(false);
  expect(accept).not.toHaveBeenCalled();
});

it('Codex direct 按代次和请求起点验收，旧代晚到不复用，新观测优先；展示设置不重置', async () => {
  const db = memory();
  const { deps, open } = fixture(db);
  const reset = vi.fn();
  deps.onGenerationChange = reset;
  const service = open();
  await tick();
  const at = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(at);
  const accept = vi.fn((_raw: string, _generation: number, started: number) => sample(started));
  let finish!: (raw: string) => void;
  const late = () => service.directUsage(codex, null, () => new Promise<string>(resolve => { finish = resolve; }), accept);
  const old = late();
  db.write([{ op: 'shown', key: codex, shown: false }]);
  expect(reset).not.toHaveBeenCalled();
  db.write([{ op: 'invalidate', key: codex }]);
  const next = service.directUsage(codex, null, async () => 'new', accept);
  expect(accountUseCount(db, codex, 'collection')).toBe(2);
  expect(await next).toEqual(sample(at));
  expect(accept).toHaveBeenCalledWith('new', 2, at);
  finish('old');
  expect(await old).toBeNull();
  const behind = late();
  db.write([{ op: 'observe', key: codex, generation: 2, value: { at: at + 1, quotaFailed: true } }]);
  finish('behind');
  expect(await behind).toBeNull();
  expect(accept).toHaveBeenCalledOnce();
  expect(reset.mock.calls).toEqual([[codex, true, false]]);
  for (const disabled of [true, false]) db.write([{ op: 'patch', key: codex, patch: { disabled } }]);
  expect(reset.mock.calls.slice(1)).toEqual([[codex, false, false], [codex, false, false]]);
  expect(accountUseCount(db, codex)).toBe(0);
});

it('Agy、Codex 直读期间原址发生变化，数据库尚未换代也拒绝旧回包和再次发起', async () => {
  const store = new StateStore(path.join(home, 'state.json'));
  await store.load();
  cleanup.push(() => store.closeAccounts());
  const db = store.accountDb;
  const { deps, open } = fixture(db);
  const agy = new AgyAccounts({ store });
  const cx = new CodexAccounts({ store, resolveCodex: () => null });
  cleanup.push(() => { agy.dispose(); cx.dispose(); });
  Object.assign(deps.sources, { agy, codex: cx });
  const service = open();
  for (const family of ['agy', 'codex'] as const) {
    const key = { family, id: 'same' };
    const dir = path.join(home, family, key.id);
    const change = (id: string) => family === 'agy'
      ? put(dir, 'antigravity-oauth-token', { refresh_token: fake, id_token_email: `${id}@example.invalid` })
      : put(dir, 'auth.json', { tokens: { account_id: id, access_token: fake } });
    change('first');
    db.write([{ op: 'add', family, account: { id: key.id, label: '', dir, createdAt: 1 } }]);
    await vi.waitFor(() => expect(db.get(key)?.observation?.login.status).toBe('loggedIn'));
    const generation = db.get(key)!.generation;
    const read = vi.fn(async () => { change('second'); return sample(Date.now()); });
    const accept = vi.fn((info: ReturnType<typeof sample>) => info);
    expect(await service.directUsage(key, dir, read, accept)).toBeNull();
    expect(await service.directUsage(key, dir, read, accept)).toBeNull();
    expect(read).toHaveBeenCalledOnce();
    expect(accept).not.toHaveBeenCalled();
    expect(db.get(key)?.generation).toBe(generation);
    expect(accountUseCount(db, key)).toBe(0);
  }
});

it('direct 失证通知只属于仍有效的直读：旧代、停用、登录、新观测和关停先于身份复核', async () => {
  const db = memory();
  const { deps, open } = fixture(db);
  const invalid = vi.fn();
  const accept = vi.fn(() => null);
  const check = vi.fn(() => true);
  const capture = vi.fn(() => check);
  deps.sources.codex.captureAccount = capture;
  let loggingIn = false;
  deps.sources.codex.isLoggingIn = () => loggingIn;
  const service = open();
  await tick();
  let at = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => at);
  const read = vi.fn(async () => 93);
  expect(await service.directUsage(codex, 'wrong', read, accept, invalid)).toBeNull();
  expect(capture).not.toHaveBeenCalled();
  check.mockReturnValue(false);
  db.write([{ op: 'observe', key: codex, generation: 1, value: { at, quotaFailed: true } }]);
  expect(await service.directUsage(codex, null, read, accept, invalid)).toBeNull();
  expect(invalid).not.toHaveBeenCalled();
  at++;
  expect(await service.directUsage(codex, null, read, accept, invalid)).toBeNull();
  expect(invalid).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
  expect(accountUseCount(db, codex)).toBe(0);
  invalid.mockClear();
  for (const reason of ['clock', 'login', 'generation', 'disabled', 'stop']) {
    at++;
    check.mockClear().mockReturnValueOnce(true);
    let release!: () => void;
    let signal!: AbortSignal;
    const task = service.directUsage(codex, null, s => {
      signal = s;
      return new Promise<void>(resolve => { release = resolve; });
    }, accept, invalid);
    if (reason === 'clock') db.write([{ op: 'observe', key: codex, generation: 1, value: { at: at + 1, quotaFailed: true } }]);
    if (reason === 'login') loggingIn = true;
    if (reason === 'generation') db.write([{ op: 'invalidate', key: codex }]);
    if (reason === 'disabled') for (const disabled of [true, false]) db.write([{ op: 'patch', key: codex, patch: { disabled } }]);
    if (reason === 'stop') service.stop();
    expect(signal.aborted).toBe(['generation', 'disabled', 'stop'].includes(reason));
    expect(accountUseCount(db, codex, 'collection')).toBe(1);
    release();
    expect(await task).toBeNull();
    expect(check).toHaveBeenCalledOnce();
    expect(invalid).not.toHaveBeenCalled();
    expect(accept).not.toHaveBeenCalled();
    loggingIn = false;
    await tick();
    expect(accountUseCount(db, codex)).toBe(0);
  }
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
  let finish!: () => void;
  const accept = vi.fn(() => null);
  const task = service.directUsage(key, dir, () => new Promise<void>(resolve => { finish = resolve; }), accept);
  expect(accountUseCount(db, key, 'collection')).toBe(1);
  await manager.remove(key.id);
  expect(db.get(key)?.removedAt).toBeGreaterThan(0);
  await expect(service.purge({ ...key, confirm: 'purge' })).rejects.toThrow('占用');
  finish();
  expect(await task).toBeNull();
  expect(accept).not.toHaveBeenCalled();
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
  expect(deps.usage).toHaveBeenCalledWith('default', null, expect.any(AbortSignal));
  expect(deps.record).toHaveBeenCalledOnce();
  expect(accountUseCount(db, claude)).toBe(0);
});

it('后台额度采集进行中手动查额度：本机账号共用同一请求，独立账号重新向虚拟机请求', async () => {
  const run = async (key: { family: 'claude'; id: string }, dir: string | null, db: AccountDatabase) => {
    const { deps, open, scheduler, sources } = fixture(db);
    db.write([{ op: 'observe', key, generation: db.get(key)!.generation, value: { at: Date.now() - 1000, login: { status: 'loggedIn' } } }]);
    sources.claude.observeStatus.mockResolvedValue(true);
    const waiting: Array<() => void> = [];
    const usage = vi.fn((..._args: unknown[]) => new Promise<ReturnType<typeof sample>>(done => {
      waiting.push(() => done(sample(Date.now())));
    }));
    deps.usage = usage;
    const service = open();
    await tick();
    service.start();
    scheduler.start();
    const background = Promise.all(scheduler.snapshot().map(job => scheduler.runNow(job.id)));
    await vi.waitFor(() => expect(usage).toHaveBeenCalledTimes(1));
    const manual = service.usage(key.id);
    await tick();
    const calls = usage.mock.calls.map(args => [args[0], args[1], ...args.slice(3)]);
    for (const finish of waiting) finish();
    expect(await manual).toMatchObject({ limits: [{ percent: 20 }] });
    await background;
    expect(calls.every(call => call[1] === dir)).toBe(true);
    return calls.map(call => call.slice(2));
  };
  expect(await run(claude, null, memory())).toEqual([[]]);

  const db = memory();
  db.write([{ op: 'patch', key: claude, patch: { disabled: true } }]);
  const dir = path.join(isolatedAccountsRoot('claude'), 'iso1');
  fs.mkdirSync(dir, { recursive: true });
  db.write([{ op: 'add', family: 'claude', account: { id: 'iso1', label: '', dir, createdAt: 1 } }]);
  expect(await run({ family: 'claude', id: 'iso1' }, dir, db)).toEqual([[false], [true]]);
});

it('本地观察没更新时不报刷新成功；API、未授权和无法确认的来源不能探额度', async () => {
  const db = memory();
  const { deps, open, scheduler, sources } = fixture(db);
  const dsh = { family: 'dsh', id: 'same' } as const;
  const buddy = { family: 'codebuddy', id: 'same' } as const;
  for (const key of [dsh, buddy]) db.write([{ op: 'add', family: key.family,
    account: { id: key.id, label: '', dir: path.join(home, key.family), createdAt: 1 } }]);
  const api = addMain(db, 'pureapi');
  db.write([{ op: 'api', key: api, config: { kind: 'api' } }]);
  const service = open();
  await tick();
  await tick();
  let at = Date.now();
  const observe = (key: AccountKey, generation: number) => db.write([{ op: 'observe', key, generation,
    value: { at: ++at, login: { status: 'loggedIn' }, ...(key.family === 'dsh' && { authMode: 'apiKey' as const }) } }]);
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
  expect(failed.deltas![1].upserts[0].quota).toEqual({ ...quota, checkedAt: at, status: 'failed' });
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
  const service = open();
  await tick();
  const task = service.usage(claude.id);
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
  expect(await task).toBeNull();
  expect(accountUseCount(db, claude)).toBe(0);
  expect(deps.record).not.toHaveBeenCalled();
});

it('手动刷新并发 2、同键单飞、失败退避；取消先应答，实际结束后释放 collection', async () => {
  const db = memory();
  const { sources, open, scheduler } = fixture(db);
  const keys = ['test', 'next', 'last'].map(id => ({ family: 'agy' as const, id }));
  for (const { id } of keys) db.write([{ op: 'add', family: 'agy', account: { id, dir: path.join(home, id), label: id, createdAt: 1 } }]);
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
  expect(await service.refresh(keys[0])).toBe(false);
  expect(waiting.map(w => w.id)).toEqual(['test', 'next', 'last']);
  db.write([{ op: 'patch', key: keys[1], patch: { disabled: true } }]);
  expect(await two).toBe(false);
  expect(waiting[1].signal.aborted).toBe(true);
  expect(accountUseCount(db, keys[1], 'collection')).toBe(1);
  service.stop();
  expect(await three).toBe(false);
  expect(waiting[2].signal.aborted).toBe(true);
  expect(accountUseCount(db, keys[2])).toBe(1);
  for (const item of waiting.slice(1)) item.finish(true);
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
    expect(await service.usage(k.id)).toBeNull();
    service.noteUsage(k.id, sample(at));
    expect(db.get(k)?.observation?.quota.fetchedAt ?? null).toBeNull();
  }
  expect(check).not.toHaveBeenCalled();
  db.write([{ op: 'observe', key: claude, generation: 1, value: { at, login: { status: 'loggedOut' } } }]);
  expect(await service.usage(claude.id)).toBeNull();
  service.noteUsage(claude.id, sample(at + 1));
  expect(db.get(claude)?.observation?.quota.fetchedAt).toBeNull();
  db.write([{ op: 'observe', key: claude, generation: 1, value: { at: at + 2, login: { status: 'loggedIn' },
    quota: { kind: 'claude', info: sample(at + 2) } } }]);
  const revision = db.revision;
  check.mockReturnValueOnce(2).mockImplementationOnce(() => { throw new Error(fake); }).mockReturnValue(undefined);
  expect(await service.usage(claude.id)).toBeNull();
  service.noteUsage(claude.id, sample(at + 3), 1);
  service.start();
  scheduler.start();
  for (const job of scheduler.snapshot()) await scheduler.runNow(job.id);
  expect(check.mock.calls).toEqual([[claude.id], [claude.id], [claude.id]]);
  // 失证不能按新鲜成功返回；真实调度器会让失败的目标进入退避。
  expect(await service.refresh(claude)).toBe(false);
  expect(check).toHaveBeenCalledTimes(3);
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
  const service = open();
  await tick();
  const a = service.balance(key.id);
  const b = service.balance(key.id);
  expect(accountUseCount(db, key)).toBe(1);
  expect(await Promise.all([a, b])).toEqual([amount, amount]);
  expect(deps.balance).toHaveBeenCalledOnce();
  await service.usage(claude.id);
  const ok = [key, claude].map(k => db.get(k)?.observation?.quota);
  expect(ok.map(q => q?.status)).toEqual(['ok', 'ok']);
  at += 10;
  deps.balance = async () => { throw new Error(fake); };
  deps.usage = async () => null;
  await service.balance(key.id);
  await service.usage(claude.id);
  for (const [i, k] of [key, claude].entries()) {
    expect(db.get(k)?.observation?.quota).toEqual({ ...ok[i], status: 'failed', checkedAt: at });
  }
  at += 10;
  deps.usage = async () => sample(at + 5);
  const late = service.usage(claude.id);
  service.noteUsage(claude.id, sample(++at));
  expect(await late).toBeNull();
  expect(db.get(claude)?.observation?.quota.fetchedAt).toBe(at);
  const accept = vi.fn(() => null);
  const cx = service.directUsage(codex, null, async () => true, accept);
  expect(accountUseCount(db, codex, 'collection')).toBe(1);
  const before = service.revision();
  db.write([{ op: 'patch', key, patch: { label: '改名' } }]);
  const revision = db.revision;
  openDb = false;
  expect(messages.at(-1)?.delta).toMatchObject({ baseRevision: before, revision });
  expect(service.result(before)).toEqual({ revision, delta: null });
  expect(() => service.snapshot()).toThrow('暂不可用');
  await expect(service.purge({ ...key, confirm: 'purge' })).rejects.toThrow('暂不可用');
  expect(await cx).toBeNull();
  expect(accept).not.toHaveBeenCalled();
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
  for (const { id } of keys) db.write([{ op: 'add', family: 'agy', account: { id, dir: path.join(home, id), label: id, createdAt: 1 } }]);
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
  expect(options.at(-1)).toEqual({ id: key.id, backend: 'agy', group: 'agy', label: '目标' });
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
  db.write([{ op: 'add', family: key.family, account: { id: key.id, dir: path.join(home, key.id), label: '原名', createdAt: 1 } }]);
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

