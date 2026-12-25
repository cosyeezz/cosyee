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

it('即时额度回环：同名 Codex/Agy 失证只作废本次缓存，普通失败保留原样本，新合并不受影响', async () => {
  await mockAutoWork();
  const runtime = await import('../proxy/runtime.js');
  const proxy = (await import('../proxy/service.js')).ProxyService.prototype;
  vi.spyOn(proxy, 'start').mockResolvedValue(undefined);
  vi.spyOn(proxy, 'stop').mockResolvedValue(undefined);
  vi.spyOn(runtime, 'waitProxyReady').mockReturnValue(new Promise<void>(() => {}));
  vi.spyOn((await import('../vault/index.js')).VaultService.prototype, 'start').mockResolvedValue(undefined);
  vi.spyOn((await import('../tailnet/watch.js')).NetworkService.prototype, 'start').mockImplementation(() => {});
  vi.spyOn((await import('../tailnet/transfer.js')).TransferService.prototype, 'start').mockImplementation(() => {});
  vi.spyOn((await import('../collab/peers.js')).CollabPeers.prototype, 'start').mockImplementation(() => {});
  vi.spyOn((await import('../collab/mailbox.js')).Mailbox.prototype, 'start').mockImplementation(() => {});
  vi.spyOn((await import('../delegate/codexCli.js')).CodexCli.prototype, 'prefetchVersion').mockImplementation(() => {});
  vi.spyOn((await import('../delegate/kirocliCli.js')).KiroCli.prototype, 'prefetchVersion').mockImplementation(() => {});
  vi.spyOn((await import('../kiro/index.js')).KiroService.prototype, 'init').mockImplementation(() => {});
  const { startServer } = await import('../server.js');
  const server = await startServer({ host: '127.0.0.1', port: 0, stateFile: path.join(home, 'state.json'), webDist: null,
    claudePath: path.join(home, 'absent'), cliModels: false, fetchCliModels: async () => null });
  cleanup.push(() => server.stop());
  port = server.port;
  const db = server.store.accountDb;
  const families = ['codex', 'agy'] as const;
  type Family = typeof families[number];
  const key = (family: Family) => ({ family, id: 'same' });
  const dir = (family: Family) => path.join(process.env[`COSYEE_${family.toUpperCase()}_ACCOUNTS_DIR`]!, 'same');
  const change = (family: Family, id: string) => family === 'agy'
    ? put(dir(family), 'antigravity-oauth-token', { refresh_token: fake, id_token_email: `${id}@example.invalid` })
    : put(dir(family), 'auth.json', { tokens: { account_id: id, access_token: fake } });
  for (const family of families) {
    change(family, 'first');
    db.write([{ op: 'add', family, account: { id: 'same', label: '', dir: dir(family), createdAt: 1 } }]);
  }
  await vi.waitFor(() => {
    for (const family of families) {
      expect(db.get(key(family))?.observation?.login.status).toBe('loggedIn');
      expect(accountUseCount(db, key(family))).toBe(0);
    }
  });
  const cli = await import('../delegate/codex.js');
  const { CodexPool } = await import('../delegate/codexAppServer.js');
  vi.spyOn(cli, 'resolveCodexInfo').mockReturnValue({ execPath: 'mock', rawPath: 'mock', installKind: 'npm' });
  const raw = (usedPercent: number) => ({ rateLimits: { primary: { usedPercent, windowDurationMins: 300 } } });
  const info = (percent: number) => ({ at: Date.now(), limits: [{ ...sample(0).limits[0], percent }] });
  const cx = vi.spyOn(CodexPool.prototype, 'readRateLimitsRaw').mockResolvedValue(raw(88));
  const agy = vi.spyOn(await import('../usage.js'), 'fetchAgyUsage').mockImplementation(async () => info(88));
  const note = vi.spyOn(CodexAccounts.prototype, 'noteRateLimits');
  const get = vi.spyOn(UsageProvider.prototype, 'get');
  const reset = vi.spyOn(UsageProvider.prototype, 'reset');
  const captures = [vi.spyOn(CodexAccounts.prototype, 'captureAccount'), vi.spyOn(AgyAccounts.prototype, 'captureAccount')];
  const files = vi.spyOn(fs, 'readFileSync');
  const usage = async (family: Family, mode: 'refresh' | 'cached', explicit = true) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/usage?engine=${family}&${mode}=1${explicit ? '&account=same' : ''}`);
    expect(response.status).toBe(200);
    return response.json();
  };
  const cached = (family: Family) => usage(family, 'cached');
  const refresh = (family: Family) => usage(family, 'refresh');
  const percent = (n: number) => ({ limits: [{ percent: n }] });
  for (const family of families) {
    expect(await cached(family)).toBeNull();
    expect(await usage(family, 'cached', false)).toBeNull();
  }
  for (const spy of [...captures, cx, agy]) expect(spy).not.toHaveBeenCalled();
  const privateReads = () => files.mock.calls.filter(([f]) => /auth\.json|antigravity-oauth-token/.test(String(f))).length;
  expect(privateReads()).toBe(0);
  for (const family of families) expect(await refresh(family)).toMatchObject(percent(88));
  for (const family of families) {
    const other = family === 'agy' ? 'codex' : 'agy';
    const untouched = await cached(other);
    const initial = await cached(family);
    const generation = db.get(key(family))!.generation;
    const read = family === 'agy' ? agy : cx;
    read.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('模拟失败'));
    for (let i = 0; i < 2; i++) expect(await refresh(family)).toEqual(initial);
    expect(await cached(family)).toEqual(initial);
    for (const stage of ['during', 'before', 'error']) {
      const checked = db.get(key(family))?.observation?.quota;
      const count = read.mock.calls.length;
      const writes = note.mock.calls.length;
      reset.mockClear();
      let release!: () => void;
      const wait = new Promise<void>(resolve => { release = resolve; });
      const late = async () => {
        await wait;
        if (stage === 'error') throw new Error('模拟失败');
      };
      if (stage === 'before') change(family, 'second');
      else if (family === 'agy') agy.mockImplementationOnce(async () => { await late(); return info(93); });
      else cx.mockImplementationOnce(async () => { await late(); return raw(93); });
      const pending = refresh(family);
      try {
        if (stage !== 'before') {
          await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(count + 1));
          expect(accountUseCount(db, key(family), 'collection')).toBe(1);
          expect(await cached(family)).toMatchObject(percent(88));
          change(family, 'second');
        }
      } finally { release(); }
      expect(await pending).toBeNull();
      expect(read).toHaveBeenCalledTimes(count + (stage === 'before' ? 0 : 1));
      expect(note).toHaveBeenCalledTimes(writes);
      expect(reset).toHaveBeenCalledOnce();
      expect(accountUseCount(db, key(family))).toBe(0);
      expect(db.get(key(family))!.generation).toBe(generation);
      expect(db.get(key(family))?.observation?.quota).toEqual(checked);
      const before = privateReads();
      for (const spy of captures) spy.mockClear();
      expect(await cached(family)).toBeNull();
      change(family, 'first');
      await tick();
      expect(await cached(family)).toBeNull();
      expect(await usage(family, 'cached', false)).toBeNull();
      expect(await cached(other)).toEqual(untouched);
      expect(privateReads()).toBe(before);
      for (const spy of captures) expect(spy).not.toHaveBeenCalled();
      if (stage !== 'error') expect(await refresh(family)).toMatchObject(percent(88));
    }
    if (family === 'agy') agy.mockResolvedValueOnce(info(94));
    else cx.mockResolvedValueOnce(raw(94));
    expect(await refresh(family)).toMatchObject(percent(94));
    expect(await cached(family)).toMatchObject(percent(94));
    expect(await cached(other)).toEqual(untouched);
  }
  const provider = get.mock.contexts.at(-1);
  if (!(provider instanceof UsageProvider)) throw new Error('缺少 Agy 即时来源');
  reset.mockClear();
  agy.mockImplementationOnce(async () => {
    provider.mergeEvent({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', utilization: 0.42 } }, Date.now() + 1);
    change('agy', 'second');
    return info(93);
  });
  expect(await refresh('agy')).toMatchObject(percent(42));
  expect(await cached('agy')).toMatchObject(percent(42));
  expect(reset).not.toHaveBeenCalled();
  expect(accountUseCount(db, key('agy'))).toBe(0);

  // 本实例已开始下一次拉取，旧失证不能打断新 pending，或让第三次拉取越过单飞。
  change('agy', 'first');
  let stale!: () => void;
  let fresh!: () => void;
  agy.mockClear().mockImplementationOnce(() => new Promise(resolve => { stale = () => resolve(info(93)); }))
    .mockImplementationOnce(() => new Promise(resolve => { fresh = () => resolve(info(94)); }));
  const old = provider.get(true);
  provider.reset();
  reset.mockClear();
  const next = provider.get(true);
  expect(accountUseCount(db, key('agy'), 'collection')).toBe(2);
  change('agy', 'second');
  stale();
  expect(await old).toBeNull();
  expect(accountUseCount(db, key('agy'), 'collection')).toBe(1);
  change('agy', 'first');
  const joined = provider.get(true);
  fresh();
  expect(await next).toMatchObject(percent(94));
  expect(await joined).toBe(await next);
  expect(agy).toHaveBeenCalledTimes(2);
  expect(reset).not.toHaveBeenCalled();
  expect(accountUseCount(db, key('agy'))).toBe(0);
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

// 保留生产构造器和运行器，只记录宿主注入的公开参数。
async function captureExecutionDeps() {
  const acp = await import('../translate/acpRunner.js');
  const { AcpTranslatePools } = acp;
  const kiro = await import('./kirocli-env.js');
  const { KirocliAccountSource } = kiro;
  const tokens = await import('../kiro/accessToken.js');
  const { KiroTokenSource } = tokens;
  const piBackend = await import('../delegate/piBackend.js');
  const { PiBackend } = piBackend;
  const piModule = await import('./pi.js');
  const { PiAccounts: Pi } = piModule;
  return {
    AcpTranslatePools,
    text: vi.spyOn(acp, 'AcpTranslatePools').mockImplementation(opts => new AcpTranslatePools(opts)),
    kiro: vi.spyOn(kiro, 'KirocliAccountSource').mockImplementation(opts => new KirocliAccountSource(opts)),
    tokens: vi.spyOn(tokens, 'KiroTokenSource').mockImplementation(opts => new KiroTokenSource(opts)),
    forget: vi.spyOn(KiroTokenSource.prototype, 'forget'),
    backend: vi.spyOn(piBackend, 'PiBackend').mockImplementation(opts => new PiBackend(opts)),
    pi: vi.spyOn(piModule, 'PiAccounts').mockImplementation(opts => {
      expect(opts.snapshotActiveId?.()).toBeNull();
      return new Pi(opts);
    }),
    Pi,
    oneShot: vi.spyOn(await import('../evolve/triggerEval.js'), 'createClaudeOneShot'),
    claude: vi.spyOn(await import('../translate/claudeRunner.js'), 'createClaudeRunner'),
  };
}

function exerciseAcpGeneration(db: AccountDatabase, execution: Awaited<ReturnType<typeof captureExecutionDeps>>,
  pools: Record<import('../translate/acpRunner.js').AcpTranslateBackend, import('../delegate/acpPool.js').AcpPoolBaseOptions>,
  main: typeof Accounts, agy: typeof AgyAccounts) {
  const texts = execution.text.mock.calls.map(([d]) => d);
  const id = 'same';
  for (const family of ['agy', 'dsh'] as const) {
    db.write([{ op: 'add', family, account: { id, label: '', createdAt: 1, dir: path.join(home, family, id) } }]);
  }
  const key = addMain(db, id, true);
  const dir = db.get(key)!.dir!;
  put(dir, 'cosyee-api.json', { apiKey: fake, kiro: { method: 'builderId', credentialId: 1, keyId: 2 } });
  const target = execution.kiro.mock.calls[0][0].runtimeTarget!;
  const token = execution.tokens.mock.calls[0][0];
  const get = vi.spyOn(db, 'get');
  const forbidden = [vi.spyOn(db, 'snapshot'), vi.spyOn(main.prototype, 'listKiroAccounts'),
    vi.spyOn(main.prototype, 'currentUsageGeneration'), vi.spyOn(fs, 'readFileSync'), vi.spyOn(fs, 'existsSync'),
    ...[main, agy, DshAccounts, CodeBuddyAccounts, CodexAccounts, execution.Pi].map(c => vi.spyOn(c.prototype, 'list'))];
  const checks: Array<() => boolean> = [];
  for (const [backend, proto] of [['agy', agy.prototype], ['dsh', DshAccounts.prototype],
    ['codebuddy', CodeBuddyAccounts.prototype], ['kirocli', main.prototype]] as const) {
    const family = backend === 'kirocli' ? 'claude' : backend;
    const gen = backend === 'codebuddy' ? 4 : 1;
    const logging = vi.spyOn(proto, 'isLoggingIn').mockClear();
    const pool = pools[backend];
    const readers = [pool.executionGeneration!, ...texts.map(d => (id: string) => d.executionGeneration!(backend, id))];
    if (backend === 'agy' || backend === 'codebuddy') readers.push(pool.modelGeneration!);
    for (const read of readers) {
      get.mockClear(); logging.mockClear();
      for (const bad of ['default', '', '../outside', 'a'.repeat(65)]) expect(read(bad)).toBeUndefined();
      expect(get).not.toHaveBeenCalled();
      expect(read(id)).toBe(gen);
      expect(get.mock.calls).toEqual([[{ family, id }]]);
      expect(logging.mock.calls).toEqual([[id]]);
      logging.mockReturnValueOnce(true);
      expect(read(id)).toBeUndefined();
      expect(read('absent')).toBeUndefined();
    }
    const row = db.get({ family, id })!;
    for (const change of [{ generation: 0 }, { generation: Number.MAX_SAFE_INTEGER + 1 }, { family: 'pi' as const },
      { id: 'other' }, { removedAt: 1 }, { disabled: true }, { hiddenIdentity: 'hidden' }, { dir: null }]) {
      get.mockReturnValueOnce({ ...row, ...change });
      expect(pool.executionGeneration!(id)).toBeUndefined();
    }
    get.mockImplementationOnce(() => { throw new Error('模拟读取失败'); });
    expect(pool.executionGeneration!(id)).toBeUndefined();
    if (backend === 'codebuddy' || backend === 'kirocli') {
      for (const capture of [pool.captureAccount!, ...texts.map(d => (id: string) => d.captureAccount!(backend, id))]) {
        logging.mockReturnValueOnce(true);
        const absent = capture(id);
        expect(absent()).toBe(false);
        const check = capture(id);
        expect(check()).toBe(true);
        logging.mockReturnValueOnce(true);
        expect(check()).toBe(false);
        expect(check()).toBe(false);
        const fresh = capture(id);
        expect(fresh()).toBe(true);
        checks.push(fresh);
      }
    }
    logging.mockRestore();
  }
  expect(target(id)).toEqual({ dir, generation: 1 });
  expect(token.accountDir(id)).toBe(dir);
  expect(token.generation!(id)).toBe(1);
  for (const spy of forbidden) { expect(spy.mock.calls.length, spy.getMockName()).toBe(0); spy.mockRestore(); }
  get.mockRestore();
  const list = vi.spyOn(main.prototype, 'listKiroAccounts');
  const credential = vi.spyOn(execution.kiro.mock.calls[0][0], 'credentialState').mockReturnValue('ok');
  for (const d of texts) expect(d.accountFor('kirocli', id)).toMatchObject({ id, generation: 1 });
  expect(list).not.toHaveBeenCalled();
  db.write([{ op: 'patch', key, patch: { disabled: true } }]);
  expect(target(id)).toBeUndefined();
  expect(token.accountDir(id)).toBeNull();
  expect(token.generation!(id)).toBeUndefined();
  for (const d of texts) expect(d.accountFor('kirocli', id)).toBeNull();
  expect(list).not.toHaveBeenCalled();
  expect(execution.kiro.mock.calls[0][0].listKiroAccounts().some(a => a.id === id)).toBe(true);
  list.mockRestore();
  credential.mockRestore();
  db.write([{ op: 'patch', key, patch: { disabled: false } }]);
  expect(target(id)?.generation).toBe(3);
  expect(checks.map(check => check())).toEqual([true, true, true, true, false, false, false, false]);
  db.write([{ op: 'api', key, config: { kind: 'codebuddy', codebuddyAccountId: id } }]);
  expect(target(id)).toBeUndefined();
  expect(token.accountDir(id)).toBeNull();
  expect(pools.codebuddy.executionGeneration!(id)).toBe(4);
  return checks;
}

// 保留实际 PiRpcProcess；管道响应、exit 和 close 分别由测试驱动。
function fakePiChild(pid: number) {
  const child = Object.assign(new childProcess.ChildProcess(), {
    pid, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const requests: string[] = [];
  const send = (message: object) => child.stdout.write(JSON.stringify(message) + '\n');
  child.stdin.on('data', data => {
    const { type, id } = JSON.parse(data.toString());
    requests.push(type);
    if (type === 'get_state') send({ type: 'response', id, success: true, data: { model: { id: 'mock' } } });
  });
  vi.mocked(childProcess.spawn).mockReturnValueOnce(child);
  const close = () => {
    if (child.stdout.destroyed) return;
    child.emit('close', 0, null);
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.destroy();
  };
  cleanup.push(close);
  return { pid, child, requests, send, close };
}

async function exercisePiHost(db: AccountDatabase, execution: Awaited<ReturnType<typeof captureExecutionDeps>>,
  engine: import('../translate/engine.js').TranslateEngine, factory: import('../translate/engine.js').TranslateRunnerFactory,
  engineAccount: NonNullable<import('../claude/manager.js').ManagerOptions['engineAccount']>) {
  const first = { ...pi, id: 'empty' };
  addPi(db, first.id);
  put(addPi(db, pi.id), 'auth.json', { mock: { type: 'api_key', key: fake } });
  await vi.waitFor(() => {
    expect(db.get(first)?.observation?.login.status).toBe('loggedOut');
    expect(db.get(pi)?.observation?.login.status).toBe('loggedIn');
  });
  const host = execution.pi.mock.results[0].value;
  if (!(host instanceof execution.Pi)) throw new Error('缺少 Pi 账号源');
  const snapshotId = execution.pi.mock.calls[0][0].snapshotActiveId!;
  const account = execution.backend.mock.calls[0][0]!.accounts!;
  const generation = db.get(pi)!.generation;
  const original = account.captureAccount!(pi.id);
  expect(original()).toBe(true);
  expect(engineAccount('pi')?.id).toBe(pi.id);
  expect(engineAccount('pi', first.id)).toBeNull();
  expect(snapshotId()).toBe(pi.id);
  const track = vi.spyOn(host, 'track');
  const held = () => accountUseCount(db, pi, 'operation');
  const release = account.track!(pi.id, generation, 'models');
  expect(track).toHaveBeenCalledWith(pi.id, generation, 'models');
  expect(host.running(pi.id)).toBe(0);
  expect(held()).toBe(1);
  release(); release();
  expect(held()).toBe(0);
  expect(() => account.track!(pi.id, generation + 1, 'run')).toThrow('已失效');
  const bin = path.join(home, 'synthetic-pi.js');
  const info = vi.spyOn(await import('../delegate/pi.js'), 'resolvePiInfo').mockReturnValue({ rawPath: bin, cliJs: bin, pkgRoot: null, installKind: 'custom' });
  const kill = vi.spyOn(await import('../claude/bin.js'), 'killTree').mockImplementation(async () => {});
  vi.spyOn(await import('../childRegistry.js'), 'recordChild').mockImplementation(() => {});
  const route = { backend: 'pi', group: 'pi', model: null, effort: null } as const;
  const config = { route, warm: true, target: 'zh', alt: 'en' } as const;
  const disabled = (disabled: boolean) => db.write([{ op: 'patch', key: pi, patch: { disabled } }]);
  const spawn = vi.mocked(childProcess.spawn).mockClear();
  const idle = fakePiChild(10001);
  engine.applyConfig(config);
  await tick();
  expect(engine.state().status).toBe('ready');
  expect(idle.requests).toEqual(['get_state']);
  expect(track).toHaveBeenLastCalledWith(pi.id, generation, 'run');
  expect(held()).toBe(1);
  const list = vi.spyOn(host, 'list');
  const get = vi.spyOn(db, 'get');
  db.write([{ op: 'patch', key: pi, patch: { label: '编辑' } }]);
  db.write([{ op: 'invalidate', key: { family: 'codebuddy', id: pi.id } }]);
  expect(kill).not.toHaveBeenCalled();
  expect(engine.state().status).toBe('ready');
  get.mockClear();
  disabled(true);
  expect(get.mock.calls).toEqual([[pi]]);
  get.mockRestore();
  expect(kill.mock.calls).toEqual([[idle.pid]]);
  expect(engine.state().status).toBe('off');
  expect(snapshotId()).toBe(first.id);
  expect(host.activeId()).toBe(first.id);
  expect(engineAccount('pi')).toBeNull();
  expect(original()).toBe(false);
  expect(list).not.toHaveBeenCalled();
  expect(spawn).toHaveBeenCalledOnce();
  idle.child.emit('exit', 0, null);
  await tick();
  expect(held()).toBe(1);
  expect(host.running(pi.id)).toBe(1);
  idle.close();
  await tick();
  expect(held()).toBe(0);
  expect(host.running(pi.id)).toBe(0);
  disabled(false);
  expect(original()).toBe(false);
  expect(list).not.toHaveBeenCalled();
  expect(spawn).toHaveBeenCalledOnce();
  list.mockRestore();
  const failed = fakePiChild(10002);
  track.mockImplementationOnce(() => { throw new Error('模拟占用冲突'); });
  expect(() => factory.create(route)).toThrow('模拟占用冲突');
  expect(kill).toHaveBeenLastCalledWith(failed.pid);
  expect(held()).toBe(0);
  failed.close();
  const busy = fakePiChild(10003);
  engine.applyConfig({ ...config, warm: false });
  engine.applyConfig(config);
  await tick();
  expect(engine.state().status).toBe('ready');
  expect(track).toHaveBeenLastCalledWith(pi.id, generation + 2, 'run');
  const result = engine.translate({ text: 'test', lang: 'zh', signal: new AbortController().signal, onDelta: () => {} });
  await tick();
  expect(busy.requests).toEqual(['get_state', 'prompt']);
  disabled(true);
  expect(kill).not.toHaveBeenCalledWith(busy.pid);
  busy.send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'ok' } });
  busy.send({ type: 'agent_settled' });
  await expect(result).resolves.toMatchObject({ text: 'ok' });
  expect(kill).toHaveBeenLastCalledWith(busy.pid);
  expect(held()).toBe(1);
  expect(spawn).toHaveBeenCalledTimes(3);
  busy.close();
  await tick();
  expect(held()).toBe(0);
  expect(host.running(pi.id)).toBe(0);
  engine.applyConfig({ ...config, route: null });
  disabled(false);
  // 已选中、尚未发出 prompt 的任务，即使等待期间同名账号恢复，也不能使用新代次。
  const queued = fakePiChild(10004);
  const waiting = factory.create(route);
  const controller = new AbortController();
  const input = { text: 'test', lang: 'zh', signal: controller.signal, onDelta: () => {} } as const;
  const pending = waiting.run(input);
  disabled(true);
  disabled(false);
  await expect(pending).rejects.toThrow('翻译账号已失效，请重新选择');
  expect(queued.requests).toEqual(['get_state']);
  expect(kill).toHaveBeenLastCalledWith(queued.pid);
  expect(held()).toBe(1);
  queued.close();
  await waiting.exited;
  expect(held()).toBe(0);
  const aborted = fakePiChild(10005);
  const runner = factory.create(route);
  const running = runner.run(input);
  await tick();
  controller.abort();
  await expect(running).rejects.toThrow('已取消');
  expect(aborted.requests).toEqual(['get_state', 'prompt', 'abort']);
  expect(held()).toBe(1);
  aborted.close();
  await runner.exited;
  expect(held()).toBe(0);
  expect(spawn).toHaveBeenCalledTimes(5);
  info.mockRestore();
  return account.captureAccount!(pi.id);
}

// 只放行宿主的启动顺序，不运行真实签到、定时器、预热、恢复或远端工作。
async function exerciseBusyRetirement(pool: import('../delegate/acpPool.js').AcpPool, key: AccountKey, dir: string,
  retire: () => void, occupied: (key: AccountKey) => boolean, killed: () => number) {
  const child = Object.assign(new childProcess.ChildProcess(), {
    pid: 817001, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const respond = (id: number, result: object) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  let prompt: number | undefined;
  child.stdin.on('data', raw => {
    const { id, method } = JSON.parse(raw.toString());
    if (method === 'session/prompt') prompt = id;
    else if (id != null) respond(id, method === 'session/new' ? { sessionId: 'busy' } : {});
  });
  const spawn = vi.mocked(childProcess.spawn).mockReturnValueOnce(child);
  const count = spawn.mock.calls.length;
  const before = killed();
  try {
    const running = pool.run({ account: { id: key.id, dir }, cwd: home, binPath: path.join(home, 'mock.exe'),
      prompt: 'mock', signal: new AbortController().signal });
    await tick();
    expect(prompt).toBeDefined();
    expect(pool.runningCount(key.id)).toBe(1);
    retire();
    expect(killed()).toBe(before);
    expect(pool.runningCount(key.id)).toBe(1);
    expect(occupied(key)).toBe(true);
    respond(prompt!, { stopReason: 'end_turn' });
    await expect(running).resolves.toMatchObject({ sessionId: 'busy', stopReason: 'end_turn' });
    expect(spawn.mock.calls.length).toBe(count + 1);
    expect(killed()).toBe(before + 1);
    expect(occupied(key)).toBe(true);
    child.emit('exit', 0, null);
    expect(occupied(key)).toBe(true);
  } finally {
    child.emit('close', 0, null);
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.destroy();
  }
  expect(occupied(key)).toBe(false);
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
  vi.spyOn(Manager.prototype, 'startRecovery').mockImplementation(() => {});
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

it('仅临时回环：六族登录只发瞬时阶段，HTTP 变更与 WS 一致，解析器拒绝失效或错目录，关停释放库', async () => {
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
  let clock = Date.now();
  const updater = vi.spyOn(components, 'ComponentUpdater').mockImplementation(opts => new ComponentUpdater({ ...opts, now: () => clock }));
  const componentStart = vi.spyOn(ComponentUpdater.prototype, 'start');
  const http = vi.spyOn(await import('../http.js'), 'createHandler');
  const kill = vi.spyOn(await import('../claude/bin.js'), 'killTree').mockImplementation(async () => {});
  vi.spyOn(await import('../childRegistry.js'), 'recordChild').mockImplementation(() => {});
  const engine = vi.spyOn(engines, 'TranslateEngine').mockImplementation(opts => new TranslateEngine(opts));
  const drop = vi.spyOn(TranslateEngine.prototype, 'dropIdle');
  const codexPools = await import('../delegate/codexAppServer.js');
  const acp = await import('../delegate/acp.js');
  const { AcpPool: GenericPool } = await import('../delegate/acpPool.js');
  const { accountCandidates } = await import('../delegate/routes.js');
  const gateway = await import('../codebuddy/gateway.js');
  const checkin = await import('../checkin/service.js');
  const services = await import('./account-service.js');
  const main = await import('./index.js');
  const agy = await import('./agy.js');
  const { AcpPool } = acp;
  const { CodexPool } = codexPools;
  const { CodeBuddyGateway } = gateway;
  const { CheckinService } = checkin;
  const { AccountService: Service } = services;
  const { Accounts: Main } = main;
  const { AgyAccounts: Agy } = agy;
  const serviceCtor = vi.spyOn(services, 'AccountService').mockImplementation(opts => new Service(opts));
  const mainCtor = vi.spyOn(main, 'Accounts').mockImplementation(opts => new Main(opts));
  const agyCtor = vi.spyOn(agy, 'AgyAccounts').mockImplementation(opts => new Agy(opts));
  const acpCtor = vi.spyOn(acp, 'AcpPool').mockImplementation(opts => new AcpPool(opts));
  const codexCtor = vi.spyOn(codexPools, 'CodexPool').mockImplementation(opts => new CodexPool(opts));
  const gatewayCtor = vi.spyOn(gateway, 'CodeBuddyGateway').mockImplementation(opts => new CodeBuddyGateway(opts));
  const checkinCtor = vi.spyOn(checkin, 'CheckinService').mockImplementation(opts => new CheckinService(opts));
  const codexCli = await import('../delegate/codex.js');
  const { codebuddyAcpFlavor } = await import('../delegate/codebuddyAcp.js');
  const { delegateQuota } = await import('../delegate/quota.js');
  const history = await import('../ledger/collect/codebuddy.js');
  const record = vi.spyOn(history, 'recordCodeBuddyQuotaSnapshot');
  const { captureClaudeGeneration, recordClaudeRateLimitEvent } = await import('../ledger/collect/claudeSnapshots.js');
  const { ledger } = await import('../ledger/sink.js');
  const managers = await import('../claude/manager.js');
  const backends = await import('../delegate/claudeBackend.js');
  const { Manager } = managers;
  const { ClaudeBackend } = backends;
  const managerCtor = vi.spyOn(managers, 'Manager').mockImplementation(opts => {
    expect(opts.subagentConfigDir?.()).toBeNull();
    expect(opts.subagentCachedModels?.('agy', 'absent')).toBeNull();
    expect(opts.subagentStateAccounts?.().accounts).toEqual([]);
    expect(opts.subagentStateAccounts?.().unavailableReason('agy')).toBeTruthy();
    return new Manager(opts);
  });
  const backendCtor = vi.spyOn(backends, 'ClaudeBackend').mockImplementation(opts => new ClaudeBackend(opts));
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
  const protocol = vi.spyOn(CodexPool.prototype, 'protocolIncompatible').mockReturnValue('协议不兼容');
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
    const hasProcess = vi.spyOn(GenericPool.prototype, 'hasAccountProcess');
    const live = vi.spyOn(GenericPool.prototype, 'livePids');
    const stopPool = vi.spyOn(GenericPool.prototype, 'stopAccount');
    const native = vi.spyOn(server.manager, 'processCount');
    for (const family of ['agy', 'dsh', 'codebuddy', 'claude'] as const) {
      const key = { family, id: 'same' };
      hasProcess.mockClear();
      expect(occupied(key)).toBe(false);
      const pools = new Set(hasProcess.mock.contexts);
      expect(pools.size).toBe(4);
      for (const pool of pools) {
        if (!(pool instanceof GenericPool)) throw new Error('缺少实际 ACP 池');
        expect(pool.flavor.id).toBe(family === 'claude' ? 'kirocli' : family);
        // 启动中或 stop 后未 close：既无可读 PID，也没有正在运行的会话。
        hasProcess.mockImplementation(function (this: InstanceType<typeof GenericPool>, id) { return this === pool && id === key.id; });
        expect(occupied(key)).toBe(true);
        expect(occupied({ ...key, id: 'other' })).toBe(false);
        expect(occupied({ ...key, family: family === 'agy' ? 'claude' : 'agy' })).toBe(false);
        expect(processes(key.id)).toBe(family === 'claude' ? 1 : 0);
        hasProcess.mockReturnValue(false);
        expect(occupied(key)).toBe(false);
      }
    }
    hasProcess.mockClear();
    expect(occupied({ family: 'claude', id: '' })).toBe(false);
    expect(processes('')).toBe(0);
    expect(hasProcess).not.toHaveBeenCalled();
    for (const family of ['agy', 'claude'] as const) {
      native.mockReturnValueOnce(1);
      expect(occupied({ family, id: 'same' })).toBe(true);
      expect(native).toHaveBeenLastCalledWith('same', family);
    }
    const refreshable = vi.spyOn(GenericPool.prototype, 'refreshablePids').mockReturnValueOnce([321]);
    expect(agyCtor.mock.calls[0][0].livePids?.('same')).toEqual([321]);
    expect(refreshable).toHaveBeenCalledWith('same');
    expect(live).not.toHaveBeenCalled();
    expect(stopPool).not.toHaveBeenCalled();
    hasProcess.mockRestore();
    refreshable.mockRestore();
    const agyOpts = acpCtor.mock.calls.find(([opts]) => opts?.onProcReady)?.[0];
    const dshOpts = acpCtor.mock.calls.find(([opts]) => opts?.flavor?.id === 'dsh')?.[0];
    expect(agyOpts?.onRunFinished).toBeTypeOf('function');
    expect(dshOpts?.onRunFinished).toBeTypeOf('function');
    expect(codexCtor.mock.calls).toHaveLength(2);
    const buddyOpts = acpCtor.mock.calls.find(([opts]) => opts?.flavor?.id === 'codebuddy')![0]!;
    const kiroOpts = acpCtor.mock.calls.find(([opts]) => opts?.flavor?.id === 'kirocli')![0]!;
    const kiroTarget = execution.kiro.mock.calls[0][0].runtimeTarget!;
    const tokenDeps = execution.tokens.mock.calls[0][0];
    const checks: Array<() => boolean> = [];
    const managerOptions = managerCtor.mock.calls[0][0];
    const engineAccount = managerOptions.engineAccount!;
    const cachedModels = managerOptions.subagentCachedModels!;
    const factory = engine.mock.calls[0][0].factory;
    const texts = execution.text.mock.calls.map(([opts]) => opts);
    expect(texts.map(d => d.purpose)).toEqual([undefined, 'mail', 'title']);
    for (const [backend, proto] of [['agy', Agy.prototype], ['dsh', DshAccounts.prototype]] as const) {
      const capture = vi.spyOn(proto, 'captureAccount');
      for (const deps of texts) {
        const current = vi.fn(() => true);
        capture.mockReturnValueOnce(current);
        const check = deps.captureAccount!(backend, 'same');
        expect(check()).toBe(true);
        current.mockReturnValue(false);
        expect(check()).toBe(false);
      }
      expect(capture.mock.calls).toEqual([['same'], ['same'], ['same']]);
      capture.mockRestore();
    }
    for (const [proto, options] of [[Agy.prototype, [agyOpts]], [DshAccounts.prototype, [dshOpts]],
      [CodexAccounts.prototype, codexCtor.mock.calls.map(([opts]) => opts)]] as const) {
      const current = vi.fn(() => true);
      const capture = vi.spyOn(proto, 'captureAccount').mockReturnValue(current);
      for (const opts of options) {
        const check = opts?.captureAccount?.('same');
        if (!check) throw new Error('未捕获原身份');
        expect(capture).toHaveBeenLastCalledWith('same');
        expect(check()).toBe(true);
        current.mockReturnValueOnce(false);
        expect(check()).toBe(false);
        checks.push(check);
      }
      capture.mockRestore();
    }
    const list = vi.spyOn(CodeBuddyAccounts.prototype, 'list').mockReturnValueOnce({ installed: false, list: [], login: null,
      localImport: { available: false, nickname: null, added: false } });
    accountCandidates('codebuddy');
    expect(list).toHaveBeenCalledWith({ probe: false });
    list.mockRestore();
    const base = `http://127.0.0.1:${port}/api/accounts`;
    const login: AccountLogin = { status: 'waiting', accountId: 'same', loginId: fake, url: fake, userCode: fake, error: fake };
    const prototypes = [Main, CodexAccounts, execution.Pi, CodeBuddyAccounts, Agy, DshAccounts];
    for (const clazz of prototypes) vi.spyOn(clazz.prototype, 'currentLogin').mockReturnValue(login);
    const agyLogin = vi.mocked(Agy.prototype.currentLogin);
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
    const retire = vi.spyOn(GenericPool.prototype, 'retireAll');
    const retireCodex = vi.spyOn(CodexPool.prototype, 'retireAll');
    const clear = vi.spyOn(CodexPool.prototype, 'clearIncompatible');
    const retireClaude = vi.spyOn(ClaudeBackend.prototype, 'retireAll');
    const textRetire = vi.spyOn(execution.AcpTranslatePools.prototype, 'retire');
    const createPool = vi.spyOn(execution.AcpTranslatePools.prototype, 'pool');
    const stops = [stopPool, vi.spyOn(GenericPool.prototype, 'stopAll'), vi.spyOn(CodexPool.prototype, 'stopAll')];
    const originalRuntime = runtime.getProxyRuntime();
    for (const id of DELEGATE_BACKEND_IDS) {
      const acpId = id !== 'claude' && id !== 'pi' && id !== 'codex';
      for (const event of ['update', 'direct', 'unchanged', 'proxy'] as const) {
        for (const spy of [retire, retireCodex, clear, retireClaude, textRetire]) spy.mockClear();
        if (event === 'update') update(id);
        else runtime.setProxyRuntime({ directBackends: event === 'proxy' ? [] : [id] });
        const changed = event !== 'unchanged';
        const count = acpId && changed ? 4 : 0;
        expect(retire).toHaveBeenCalledTimes(count);
        expect(new Set(retire.mock.contexts).size).toBe(count);
        for (const pool of retire.mock.contexts) {
          if (!(pool instanceof GenericPool)) throw new Error('退役目标不是 ACP 池');
          expect(pool.flavor.id).toBe(id);
        }
        expect(textRetire.mock.calls).toEqual(count ? [[id], [id], [id]] : []);
        expect(new Set(textRetire.mock.contexts).size).toBe(count ? 3 : 0);
        expect(retireCodex).toHaveBeenCalledTimes(changed && id === 'codex' ? 2 : 0);
        expect(new Set(retireCodex.mock.contexts).size).toBe(retireCodex.mock.calls.length);
        expect(clear).toHaveBeenCalledTimes(event === 'update' && id === 'codex' ? 2 : 0);
        expect(retireClaude).toHaveBeenCalledTimes(id === 'claude' && (event === 'direct' || event === 'proxy') ? 1 : 0);
      }
    }
    runtime.setProxyRuntime(originalRuntime);
    expect(createPool).not.toHaveBeenCalled();
    for (const spy of stops) expect(spy).not.toHaveBeenCalled();
    createPool.mockRestore();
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
      db.write([{ op: 'add', family: 'agy', account: { id, label: id, createdAt: 1, dir: path.join(home, id) } },
        { op: 'observe', key: { family: 'agy', id }, generation: 1, value: { at: 1, login: { status: 'loggedIn' } } }]);
    }
    await tick();
    // 默认账号的本地播种可能还在等待 lstat；其发布不属于下方改名的计数窗口。
    await vi.waitFor(() => expect([claude, codex].map(key => accountUseCount(db, key, 'collection'))).toEqual([0, 0]));
    const full = vi.spyOn(server.manager, 'notifySubagents');
    const partial = vi.spyOn(server.manager, 'notifySubagentAccounts');
    const patchFrames: Extract<ServerMsg, { t: 'subagents.changed' }>[] = [];
    const client: import('../claude/manager.js').Client = { send(msg) { if (msg.t === 'subagents.changed') patchFrames.push(msg); } };
    server.manager.addClient(client);
    // 先让 Node 加载首次 HTTP 请求依赖，不预热公共委派状态。
    await (await fetch(`${base}/snapshot`)).json();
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
      const res = await fetch(`http://127.0.0.1:${port}/api/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
      expect(res.status).toBe(200);
      await res.json();
      await tick();
    };
    const modelPeek = vi.spyOn(GenericPool.prototype, 'peekCachedModels');
    const publicReads = [vi.spyOn(db, 'get'), vi.spyOn(Main.prototype, 'currentUsageGeneration'), vi.spyOn(Agy.prototype, 'captureAccount')];
    const state: SubagentState = await (await fetch(`http://127.0.0.1:${port}/api/subagents`)).json();
    const models = { models: [], current: null, at: 1 };
    modelPeek.mockClear().mockReturnValueOnce(models);
    expect(cachedModels('agy', target.id)).toBe(models);
    expect(modelPeek.mock.calls).toEqual([[target.id, 1]]);
    expect(modelPeek.mock.contexts[0] === acpCtor.mock.results[acpCtor.mock.calls.findIndex(([opts]) => opts === agyOpts)].value).toBe(true);
    for (const backend of ['codebuddy', 'codex', 'dsh', 'pi', 'claude', 'kirocli'] as const) expect(cachedModels(backend, target.id)).toBeNull();
    expect(modelPeek).toHaveBeenCalledOnce();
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
    await post('delegate-default-account', { group: 'agy', accountId: target.id });
    expect(patchFrames[1]?.accountPatch?.routes?.defaultAccounts?.agy).toBe(target.id);
    await post('account-disabled', { ...target, disabled: true });
    expect(patchFrames[2]?.accountPatch?.removals).toEqual([{ group: 'agy', id: target.id }]);
    modelPeek.mockClear();
    expect(cachedModels('agy', target.id)).toBeNull();
    expect(modelPeek).not.toHaveBeenCalled();
    expect(engineAccount('agy', target.id)).toBeNull();
    await post('account-disabled', { ...target, disabled: false });
    expect(patchFrames[3]?.accountPatch?.upserts).toMatchObject([{ account: { group: 'agy', id: target.id } }]);
    expect(cachedModels('agy', target.id)).toBeNull();
    expect(modelPeek).toHaveBeenLastCalledWith(target.id, 3);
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
    for (const state of Object.values(families)) expect(state.login).toEqual({ status: 'waiting', accountId: null });
    login.status = 'done';
    for (const state of Object.values((await snapshot()).families)) expect(state.login).toBeNull();
    login.status = 'starting';
    const frames: AccountDeltaMessage[] = [];
    ws.on('message', raw => {
      const message = JSON.parse(raw.toString());
      if (message.t === 'accounts.delta') frames.push(message);
    });
    const response = await fetch(`${base}/display-group`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op: 'create', family: 'codex', name: '测试组' }) });
    expect(response.status).toBe(200);
    const result = await response.json();
    await vi.waitFor(() => expect(frames).toContainEqual({ t: 'accounts.delta', delta: result.delta }));
    expect(result.delta.families.claude.login).toEqual({ status: 'starting', accountId: null });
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
    db.write([{ op: 'add', family: key.family, account: { id: key.id, label: 'API', dir, createdAt: 1 }, api: { kind: 'api' } },
      { op: 'observe', key, generation: 1, value: { at: discoveryAt, login: { status: 'loggedIn' } } }]);
    await tick();
    expect(db.get(key)?.observation?.login.status).toBe('loggedIn');
    expect(row(await snapshot(), key)?.active).toBe(true);
    await verifyDiscovery(true); // 未显式指定，按内存登录观察自动选中。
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
        await server.manager.setSubagents(state.config);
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
    expect(getDir).not.toHaveBeenCalled();
    expect(oldDir).not.toHaveBeenCalled();
    expect(credentials).not.toHaveBeenCalled();
    readModels.mockRestore(); oldDir.mockRestore(); credentials.mockRestore(); getDir.mockRestore();
    expect(claudeEnv(dir).ANTHROPIC_API_KEY === fake).toBe(true);
    expect(execution.oneShot.mock.calls).toHaveLength(2);
    const oneShotText = execution.oneShot.mock.calls[0][0] as Extract<import('../evolve/triggerEval.js').ClaudeOneShotDeps, { factory: unknown }>;
    expect(Object.keys(oneShotText).sort()).toEqual(['candidates', 'factory']);
    expect(execution.oneShot.mock.calls[1][0] === oneShotText).toBe(true);
    // 工厂创建旧运行器时交出底层依赖，这里只截取依赖，不启动进程
    execution.claude.mockReturnValueOnce({ run: vi.fn() } as never);
    oneShotText.factory.create({ backend: 'claude', group: 'claude', model: null }, {});
    const mainText = execution.claude.mock.calls.at(-1)![0];
    expect(mainText.candidates === oneShotText.candidates).toBe(true);
    expect(mainText.executionGeneration!(key.id)).toBe(1);
    expect(mainText.executionGeneration!('default')).toBe(db.get(claude)!.generation);
    expect(kiroTarget(key.id)).toBeUndefined();
    expect(tokenDeps.accountDir(key.id)).toBeNull();
    expect(tokenDeps.generation!(key.id)).toBeUndefined();
    for (const backend of ['agy', 'pi', 'codex'] as const) {
      for (const id of ['', 'absent', '../outside']) expect(engineAccount(backend, id)).toBeNull();
      if (backend !== 'codex') expect(engineAccount(backend, 'default')).toBeNull();
    }
    expect(engineAccount('codex')?.id).toBe('default');
    expect(engineAccount('agy')?.id).toBe('first');
    vi.spyOn(Agy.prototype, 'isLoggingIn').mockReturnValueOnce(true);
    expect(engineAccount('agy', 'first')).toBeNull();
    for (const [opts] of codexCtor.mock.calls) expect(opts!.executionGeneration!('default')).toBe(db.get(codex)!.generation);
    db.write([{ op: 'hideLocal', family: 'codex', identity: hashApiKey(fake) }]);
    expect(engineAccount('codex', 'default')).toBeNull();
    for (const [opts] of codexCtor.mock.calls) expect(opts!.executionGeneration!('default')).toBeUndefined();
    db.write([{ op: 'hideLocal', family: 'codex', identity: null }]);
    expect(generation).toBeTypeOf('function');
    expect(backendCtor.mock.calls[0][0]?.claudeGeneration).toBe(generation);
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
    expect(mainText.executionGeneration!(key.id)).toBeUndefined();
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
    expect(mainText.executionGeneration!(key.id)).toBeUndefined();
    const routes = await import('../delegate/routes.js');
    const candidatesSpy = vi.spyOn(routes, 'accountCandidates');
    const prepareSpy = vi.spyOn(mainText, 'prepare');
    const originalSpawn = mainText.spawn;
    const spawnSpy = vi.fn((): never => { throw new Error('不可用账号不应投递'); });
    const spawnCount = vi.mocked(childProcess.spawn).mock.calls.length;
    const unavailable = '没有可用的 Claude 账号（未登录或已停用）';
    try {
      mainText.spawn = spawnSpy;
      // StaleTranslateAccountError 继承自 NoTranslateAccountError，必须区分实际错误类型。
      for (const [ids, exclude, errorType, message] of [
        [[key.id], undefined, engines.StaleTranslateAccountError, '翻译账号已失效，请重新选择'],
        [[], undefined, engines.NoTranslateAccountError, unavailable],
        [[key.id], [key.id], engines.NoTranslateAccountError, unavailable],
      ] as const) {
        candidatesSpy.mockReturnValueOnce([...ids]);
        let error: Error | undefined;
        try { factory.create({ backend: 'claude', group: 'api', model: null }, { exclude }); }
        catch (e) { if (!(e instanceof Error)) throw e; error = e; }
        expect(error?.constructor).toBe(errorType);
        expect(error?.message).toBe(message);
        expect(execution.claude.mock.calls.at(-1)?.[0] === mainText).toBe(true);
        expect(prepareSpy).not.toHaveBeenCalled();
        expect(spawnSpy).not.toHaveBeenCalled();
        expect(childProcess.spawn).toHaveBeenCalledTimes(spawnCount);
      }
    } finally {
      mainText.spawn = originalSpawn;
      prepareSpy.mockRestore();
      candidatesSpy.mockRestore();
    }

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
    const cached = async () => (await fetch(`http://127.0.0.1:${port}/api/usage?account=${sub.id}&cached=1`)).json();
    recordClaudeRateLimitEvent(event(0.31), sub.id, 'subscription', at, originalSub);
    expect(noteUsage).toHaveBeenCalledWith(sub.id, expect.objectContaining({ at }), 2);
    expect(await cached()).toMatchObject({ limits: [{ percent: 31 }] });
    const revisionBefore = db.revision;
    subscription(subDir, 'second');
    expect(db.get(sub)?.generation).toBe(2);
    recordClaudeRateLimitEvent(event(1), sub.id, 'subscription', at + 1, originalSub);
    expect(generation?.(sub.id)).toBeUndefined();
    expect(await cached()).toBeNull();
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
    // 这次先从 HTTP 创建 provider，旧进程发现失证后即使文件恢复，旧请求也不得续期。
    const fetchKey = addMain(db, 'sub2');
    const fetchDir = db.get(fetchKey)!.dir!;
    subscription(fetchDir, 'third');
    await vi.waitFor(() => expect(db.get(fetchKey)?.generation).toBe(2));
    const isCurrent = captureClaudeGeneration(fetchKey.id, generation);
    const getUsage = vi.spyOn(serviceCtor.mock.calls[0][0], 'usage');
    let complete!: () => void;
    getUsage.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { complete = resolve; });
      return sample(Date.now());
    });
    const readUsage = async (mode: 'refresh' | 'cached') =>
      (await fetch(`http://127.0.0.1:${port}/api/usage?account=${fetchKey.id}&${mode}=1`)).json();
    const pending = readUsage('refresh');
    try {
      await vi.waitFor(() => expect(getUsage).toHaveBeenCalledOnce());
      subscription(fetchDir, 'fourth');
      expect(isCurrent?.()).toBe(false);
      expect(getUsage.mock.calls[0][2].aborted).toBe(true);
      expect(accountUseCount(db, fetchKey, 'collection')).toBe(1);
      subscription(fetchDir, 'third');
    } finally { complete?.(); }
    expect(await pending).toBeNull();
    expect(accountUseCount(db, fetchKey)).toBe(0);
    expect(db.get(fetchKey)?.observation?.quota.checkedAt).toBeNull();
    expect(await readUsage('cached')).toBeNull();
    getUsage.mockImplementationOnce(async () => sample(Date.now()));
    expect(await readUsage('refresh')).toMatchObject({ limits: [{ percent: 20 }] });
    expect(snapshots).toHaveBeenCalledWith(expect.objectContaining({ account: fetchKey.id, source: 'probe', percent: 20 }));
    subscription(fetchDir, 'fourth');
    expect(await readUsage('cached')).toBeNull();
    expect(await readUsage('refresh')).toBeNull();
    expect(getUsage).toHaveBeenCalledTimes(2);
    expect(await cached()).toMatchObject({ limits: [{ percent: 42 }] });
    getUsage.mockRestore();
    snapshots.mockRestore();
    rate.mockRestore();
    noteUsage.mockRestore();

    // 无活跃池也接受带原代次的真实 usage_update；路由错误绝不合成额度。
    const buddy = { family: 'codebuddy', id: 'same' } as const;
    const buddyDir = path.join(process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR!, buddy.id);
    const file = credFileIn(buddyDir);
    put(path.dirname(file), path.basename(file), { account: { uid: 'first' }, auth: { accessToken: fake } });
    db.write([{ op: 'add', family: buddy.family, account: { id: buddy.id, label: '', dir: buddyDir, createdAt: 1,
      identityHash: hashUid('first')! } }]);
    const verify = gatewayCtor.mock.calls[0][0].verifySource!;
    expect(verify(buddy.id, 'first')).toBe(true);
    expect(verify(buddy.id, 'other')).toBe(false);
    const balanceGeneration = checkinCtor.mock.calls[0][0].balanceGeneration!;
    const readFile = vi.spyOn(fs, 'readFileSync');
    expect(balanceGeneration(buddy.id)).toBe(1);
    expect(balanceGeneration('absent')).toBeUndefined();
    expect(readFile).not.toHaveBeenCalled();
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
    const originalBuddy = [buddyOpts.captureAccount!(buddy.id), ...texts.map(d => d.captureAccount!('codebuddy', buddy.id))];
    expect(originalBuddy.every(check => check())).toBe(true);
    expect(buddyOpts.modelGeneration!(buddy.id)).toBe(1);
    modelPeek.mockClear().mockReturnValueOnce(models);
    expect(cachedModels('codebuddy', buddy.id)).toBe(models);
    expect(modelPeek.mock.calls).toEqual([[buddy.id, 1]]);
    expect(modelPeek.mock.contexts[0] === acpCtor.mock.results[acpCtor.mock.calls.findIndex(([opts]) => opts === buddyOpts)].value).toBe(true);
    const mainBuddyPool = acpCtor.mock.results[acpCtor.mock.calls.findIndex(([opts]) => opts === buddyOpts)].value;
    if (!(mainBuddyPool instanceof GenericPool)) throw new Error('缺少 CodeBuddy 主池');
    await exerciseBusyRetirement(mainBuddyPool, buddy, buddyDir, () => update('codebuddy'), occupied, () => kill.mock.calls.length);
    expect(kill.mock.calls).toEqual([[817001]]);
    kill.mockClear();
    const proxyKey = { family: 'claude', id: 'buddyproxy' } as const;
    const proxyDir = path.join(process.env.COSYEE_ACCOUNTS_DIR!, proxyKey.id);
    put(proxyDir, 'marker', {});
    db.write([{ op: 'add', family: 'claude', account: { id: proxyKey.id, dir: proxyDir, label: '', createdAt: 1 },
      api: { kind: 'codebuddy', codebuddyAccountId: buddy.id, models: apiModels } },
      { op: 'observe', key: buddy, generation: 1, value: { at: Date.now(), login: { status: 'loggedIn' } } }]);
    modelPeek.mockClear();
    expect(cachedModels('claude', proxyKey.id)).toMatchObject({ current: null, models: [{ value: 'extra-api' }] });
    expect(cachedModels('codebuddy', proxyKey.id)).toBeNull();
    expect(modelPeek).not.toHaveBeenCalled();
    db.write([{ op: 'remove', key: proxyKey, at: Date.now() }]);
    expect(cachedModels('claude', proxyKey.id)).toBeNull();
    const adapter = (generation?: number) => codebuddyAcpFlavor.createUsageAdapter!({
      sessionId: 'session', model: null, account: { id: buddy.id, dir: buddyDir, generation },
    });
    const frame = { sessionUpdate: 'usage_update', _meta: { usage: { quota: { model: 'mock', percent: 41 } } } };
    const active = adapter(1);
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
    active.push(frame);
    expect(note).toHaveBeenCalledWith(buddy.id, expect.objectContaining({ percent: 41 }), 1);
    expect(db.get(buddy)?.observation?.quota.value).toMatchObject([{ model: 'mock', percent: 41 }]);
    drop.mockClear();
    db.write([{ op: 'patch', key: buddy, patch: { label: '新名' } }]);
    expect(drop).not.toHaveBeenCalled();
    for (const disabled of [true, false]) {
      db.write([{ op: 'patch', key: buddy, patch: { disabled } }]);
      expect(balanceGeneration(buddy.id)).toBe(disabled ? undefined : 3);
      expect(buddyOpts.modelGeneration!(buddy.id)).toBe(disabled ? undefined : 3);
      expect(originalBuddy.every(check => !check())).toBe(true);
    }
    expect(drop.mock.calls).toEqual([[buddy], [buddy]]);
    const restricted = () => delegateQuota.list().filter(e => e.accountId === buddy.id).map(e => e.backend).sort();
    expect(restricted()).toEqual(['agy', 'codebuddy']);
    drop.mockImplementationOnce(() => { throw new Error('模拟待命清理失败'); });
    db.write([{ op: 'invalidate', key: buddy }]);
    expect(restricted()).toEqual(['agy']);
    active.push(frame);
    adapter().push(frame);
    expect(note).toHaveBeenCalledOnce();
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
        expect(kiroOpts.executionGeneration!(kiro.id)).toBeUndefined();
        expect(tokenDeps.accountDir(kiro.id)).toBeNull();
        expect(tokenDeps.generation!(kiro.id)).toBeUndefined();
        expect(get).not.toHaveBeenCalled();
        get.mockRestore();
        return null;
      },
      read: () => null, inspect: () => { throw new Error('不应进入清理'); }, completeAndReserveId: () => false,
    })).rejects.toThrow('该账号仍被占用');
    const prior = kiroOpts.captureAccount!(kiro.id);
    expect(prior()).toBe(true);
    execution.forget.mockClear();
    for (const backend of ['claude', 'kirocli']) delegateQuota.record({ backend, accountId: kiro.id });
    db.write([{ op: 'invalidate', key: kiro }]);
    expect(delegateQuota.list().some(e => e.accountId === kiro.id)).toBe(false);
    expect(execution.forget.mock.calls).toEqual([[kiro.id]]);
    expect(prior()).toBe(false);
    expect(kiroTarget(kiro.id)).toEqual({ ...beforeKiro, generation: 2 });
    expect(tokenDeps.accountDir(kiro.id)).toBe(beforeKiro.dir);
    expect(tokenDeps.generation!(kiro.id)).toBe(2);
    expect(restricted()).toEqual(['agy']);

    // 真实 UsageProvider + 模拟 app-server：新代不能拿旧 pending、旧 peek 或旧回包。
    const cx = { family: 'codex', id: buddy.id } as const;
    const cxDir = path.join(process.env.COSYEE_CODEX_ACCOUNTS_DIR!, cx.id);
    const observe = vi.spyOn(CodexAccounts.prototype, 'observeLocalLogin');
    put(cxDir, 'auth.json', { tokens: { account_id: 'first', access_token: fake } });
    db.write([{ op: 'add', family: cx.family, account: { id: cx.id, dir: cxDir, label: '', createdAt: 1 } }]);
    await vi.waitFor(() => expect(db.get(cx)?.observation?.login.status).toBe('loggedIn'));
    vi.spyOn(codexCli, 'resolveCodexInfo').mockReturnValue({ execPath: 'mock', rawPath: 'mock', installKind: 'npm' });
    const raw = (usedPercent: number) => ({ rateLimits: { primary: { usedPercent, windowDurationMins: 300 } } });
    let release!: (value: unknown) => void;
    const read = vi.spyOn(CodexPool.prototype, 'readRateLimitsRaw').mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValue(raw(26));
    const limits = vi.spyOn(CodexAccounts.prototype, 'noteRateLimits');
    const usage = async (mode: 'cached' | 'refresh') => (await fetch(`http://127.0.0.1:${port}/api/usage?engine=codex&account=same&${mode}=1`)).json();
    const late = usage('refresh');
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    try {
      put(cxDir, 'auth.json', { tokens: { account_id: 'second', access_token: fake } });
      const host = observe.mock.contexts.find(ctx => ctx instanceof CodexAccounts);
      if (!(host instanceof CodexAccounts)) throw new Error('未播种 Codex');
      await host.observeLocalLogin(cx.id, db.get(cx)!.generation, new AbortController().signal);
      expect(await usage('cached')).toBeNull();
      expect(await usage('refresh')).toMatchObject({ limits: [{ percent: 26 }] });
      expect(limits).toHaveBeenCalledWith(cx.id, raw(26), db.get(cx)!.generation, expect.any(Number));
    } finally { release(raw(98)); }
    expect(await late).toBeNull();
    expect(limits).toHaveBeenCalledOnce();
    expect(await usage('cached')).toMatchObject({ limits: [{ percent: 26 }] });
    db.write([{ op: 'invalidate', key: cx }]);
    expect(await usage('cached')).toBeNull();

    const gen = db.get(cx)!.generation;
    for (const [opts] of codexCtor.mock.calls) expect(opts!.executionGeneration!(cx.id)).toBe(gen);
    const warm = vi.spyOn(codexPools.CodexBackend.prototype, 'prewarm').mockImplementation(() => {});
    const run = vi.spyOn(codexPools.CodexBackend.prototype, 'run').mockResolvedValue({ response: 'ok', stopReason: 'stop', sessionId: 'sim', toolCalls: 0 });
    const candidates = vi.spyOn(routes, 'accountCandidates').mockReturnValueOnce([cx.id]);
    const text = factory.create({ backend: 'codex', group: 'codex', model: null }, { systemPrompt: 'test', rawMessage: true });
    candidates.mockRestore();
    const request = { lang: 'zh', text: 'test', signal: new AbortController().signal, onDelta: () => {} } as const;
    try {
      expect(text.accountGeneration).toBe(gen);
      expect(warm).toHaveBeenCalledWith(expect.any(String), cx.id, gen);
      await expect(text.run(request)).resolves.toMatchObject({ text: 'ok' });
      expect(run.mock.calls[0][0]).toMatchObject({ routeAccountId: cx.id, accountGeneration: gen });
      for (const disabled of [true, false]) {
        db.write([{ op: 'patch', key: cx, patch: { disabled } }]);
        for (const [opts] of codexCtor.mock.calls) expect(opts!.executionGeneration!(cx.id)).toBe(disabled ? undefined : gen + 2);
        await expect(text.run(request)).rejects.toBeInstanceOf(engines.StaleTranslateAccountError);
      }
      expect(run).toHaveBeenCalledOnce();
      expect(warm).toHaveBeenCalledOnce();
    } finally { text.dispose(); warm.mockRestore(); run.mockRestore(); }

    // 两池都按 id 统计；第二池的空闲进程保护 A，不得阻塞同族 B。
    const stats = vi.spyOn(CodexPool.prototype, 'stats');
    const purge = async (id: string) => fetch(`${base}/purge`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ family: 'codex', id, confirm: 'purge' }) });
    for (const id of ['alpha', 'beta']) {
      const dir = path.join(process.env.COSYEE_CODEX_ACCOUNTS_DIR!, id);
      put(dir, 'marker', {});
      db.write([{ op: 'add', family: 'codex', account: { id, dir, label: '', createdAt: 1 } },
        { op: 'remove', key: { family: 'codex', id }, at: 2 }]);
    }
    const empty = { processes: 0, sessions: 0, busy: 0 };
    stats.mockReturnValueOnce(empty).mockReturnValueOnce({ ...empty, processes: 1 });
    expect((await purge('alpha')).ok).toBe(false);
    expect(stats.mock.calls.slice(0, 2)).toEqual([['alpha'], ['alpha']]);
    expect((await purge('beta')).ok).toBe(true);
    expect(db.get({ family: 'codex', id: 'alpha' })?.removedAt).toBe(2);
    expect(db.get({ family: 'codex', id: 'beta' })).toBeUndefined();
    expect(new Set(stats.mock.contexts).size).toBe(2);
    expect(balanceGeneration(buddy.id)).toBe(4);
    const pools = { agy: agyOpts!, dsh: dshOpts!, codebuddy: buddyOpts, kirocli: kiroOpts };
    checks.push(...exerciseAcpGeneration(db, execution, pools, Main, Agy));
    const translate = engine.mock.results[0].value;
    if (!(translate instanceof TranslateEngine)) throw new Error('未装配翻译引擎');
    const currentPi = await exercisePiHost(db, execution, translate, factory, engineAccount);
    expect(currentPi()).toBe(true);
    checks.push(currentPi);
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
    agyLogin.mockReturnValue({ ...login, status: 'waiting' });
    agyCtor.mock.calls[0][0].onChanged?.();
    await tick();
    expect(lastDelta()?.families).toEqual({ agy: expect.objectContaining({ login: { status: 'waiting', accountId: null } }) });
    agyLogin.mockReturnValue(null);
    agyCtor.mock.calls[0][0].onChanged?.();
    await tick();
    expect(lastDelta()?.families).toEqual({ agy: expect.objectContaining({ login: null }) });
    expect(published).toHaveBeenCalledTimes(6);
    expect(JSON.stringify(published.mock.calls)).not.toMatch(/synthetic-only|userCode|loginId|keyHint/);
    for (const spy of unsafe) { expect(spy).not.toHaveBeenCalled(); spy.mockRestore(); }
    const beforeClose = await versions();
    partial.mockClear();
    runtimeChanged();
    agyCtor.mock.calls[0][0].onChanged?.();
    const closing = server.stop();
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
    expect(published).toHaveBeenCalledTimes(6);
    expect(balanceGeneration(buddy.id)).toBeUndefined();
    expect(execution.pi.mock.calls[0][0].snapshotActiveId!()).toBeNull();
    expect(() => execution.backend.mock.calls[0][0]!.accounts!.track!(pi.id)).toThrow('已失效');
    expect(engineAccount('codex')).toBeNull();
    expect(kiroTarget(kiro.id)).toBeUndefined();
    expect(tokenDeps.accountDir(kiro.id)).toBeNull();
    expect(tokenDeps.generation!(kiro.id)).toBeUndefined();
    expect(mainText.executionGeneration!(claude.id)).toBeUndefined();
    expect(cachedModels('agy', target.id)).toBeNull();
    for (const [opts] of codexCtor.mock.calls) expect(opts!.executionGeneration!(cx.id)).toBeUndefined();
    for (const [backend, id] of [['agy', target.id], ['dsh', buddy.id], ['kirocli', kiro.id], ['codebuddy', buddy.id]] as const) {
      expect(pools[backend].executionGeneration!(id)).toBeUndefined();
      for (const d of texts) expect(d.executionGeneration!(backend, id)).toBeUndefined();
    }
    for (const check of checks) expect(check()).toBe(false);
    active.push(frame);
    expect(record).toHaveBeenCalledTimes(3);
    expect(note).toHaveBeenCalledOnce();
    expect(generation?.(claude.id)).toBeUndefined();
    await closing;
  } finally {
    ws.terminate();
    await server.stop();
  }
  expect(generation?.(claude.id)).toBeUndefined();
  expect(() => server.store.accountDb).toThrow();
});
